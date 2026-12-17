import { cancelPendingJobs, cancelPendingRecontact, scheduleRecontact } from '@/lib/scheduler/re-engagement'
import { handlePhase1 } from './phases/phase-1'
import { handleOutOfFlow } from './faq-handler'
import { isTerminal } from '@/lib/state-machine/transitions'
import { transitionLead } from '@/lib/state-machine'
import {
  handleRegistrationChoice,
  isRegistrationCallback,
  sendRegistrationConfirmReminder,
} from '@/lib/onboarding/registration-choice'
import { handleAppDownloaded, isAppDownloadedCallback } from '@/lib/onboarding/app-downloaded'
import { handleReengageChoice, isReengageCallback } from './reengage-choice'
import { handleCorrectionFlow, tryHandleCorrectionRequest } from './correction'
import { resolveSurveyQuestions } from './survey-plan'
import { resetLeadConversation, recordConsentEvent, hasOptedOut, getLeadById } from '@/lib/db/leads'
import { withLeadLock } from '@/lib/concurrency/lead-lock'
import { hasSentOutboundMessage, getLastOutboundMessage } from '@/lib/db/conversation-messages'
import { sendText } from '@/lib/messaging/send'
import { supportRedirect, agentHandoffReply, OPT_OUT_ACK_TEXT, OPT_OUT_REENTRY_TEXT } from './exit-messages'
import { mightBeAgenteTypo } from './agent-typo'
import { mightBeOptOutIntent } from './opt-out-heuristic'
import type { Lead, LeadStatus } from '@/types/lead'
import type { ChannelInbound } from '@/types/channel'

const BUTTON_PREFIXES = [
  'optin:', 'd1:', 'reengagement_consent:', 'd3:', 'country:', 'gender:', 'educationPsh:', 'cars:',
  'domesticHelp:', 'shoppingFrequency:', 'contactChannel:', 'contactSchedule:',
  'isPregnant:', 'hasBabyUnder3:', 'householdSize:', 'bedrooms:',
  'correct:',
  // Email domain-suggestion buttons ("email:juan@gmail.com") — see email-answer.ts.
  'email:',
  // Ecuador NSE button questions (spec 014 / flujo_kantar_ecuador.md)
  'conflictOfInterest:', 'healthInsurancePsh:', 'monthlyIncome:', 'dwellingFinishes:',
  'floorMaterial:', 'vehicleCount:', 'occupationPsh:', 'internetAccess:',
  // México NSE button questions (spec 015)
  'educationHoh:', 'fullBathrooms:', 'homeInternet:', 'internetServiceType:', 'workers14Plus:',
]

// The accept side of every decision gate whose decline can land a lead in
// not_qualified/quota_exhausted (opt-in, D1 T&C, D3 shopper) — see the terminal-state
// branch in routeMessage below.
const ACCEPT_CALLBACKS = new Set(['optin:accept', 'd1:accept', 'd3:yes'])

/** A bare greeting and nothing else ("hola", "buenas!"). Restarts the flow for an
 *  ordinary lead, but is NOT treated as one for a lead who opted out: saying hello is
 *  not consent to be re-enrolled — see the hasOptedOut branch in routeMessageLocked. */
function isGreetingOnly(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (!t) return false
  return /^(hola|buenas|buen[oa]s)\b[!?.]*$/.test(t)
}

/** An unambiguous "start this over" ("/start", "reiniciar", "empezar de nuevo"). Unlike
 *  a bare greeting this does express intent about the process itself, so for an
 *  opted-out lead it's a candidate re-entry (still gated by the AI confirmation). */
function isExplicitRestartRequest(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (!t) return false
  if (/^\/start\b/.test(t)) return true
  if (/^(reiniciar|reset|restart)\b/.test(t)) return true
  if (/^(empezar|comenzar)(\s+de\s+nuevo)?(\s+(el\s+)?flujo)?\b/.test(t)) return true
  if (/^(de\s+nuevo|otra\s+vez)\b/.test(t)) return true
  return false
}

/** WhatsApp-friendly: /start, hola, reiniciar, empezar de nuevo, reiniciar flujo, etc. */
function isRestartRequest(text: string): boolean {
  return isGreetingOnly(text) || isExplicitRestartRequest(text)
}

/** Free-text opt-out ("ya no me escriban", "STOP", etc.) — deliberately multi-word/
 *  specific phrases, never bare "no" (a legitimate answer to several yes/no survey
 *  questions), so a real survey answer is never misread as an opt-out. */
function isOptOutRequest(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (!t) return false
  if (/^(stop|unsubscribe|baja)$/.test(t)) return true
  if (/no\s+me\s+(vuelvan?\s+a\s+)?escrib/.test(t)) return true
  if (/no\s+quiero\s+que\s+me\s+(contact|escrib|mensaje)/.test(t)) return true
  if (/ya\s+no\s+(me\s+)?(escriban|contacten|mensajeen)/.test(t)) return true
  if (/dej(a|en)\s+de\s+(escribirme|contactarme|mensajearme)/.test(t)) return true
  if (/no\s+molest(en|es)\s*(m[aá]s)?/.test(t)) return true
  return false
}

/** code_delivered_no_response can't transition straight to abandono (transitions.ts) —
 *  its only valid exits are code_delivered_registered/code_delivered_not_registered, so
 *  an opt-out from that state maps onto "declined", the closest equivalent. */
function optOutTargetStatus(status: LeadStatus): LeadStatus {
  return status === 'code_delivered_no_response' ? 'code_delivered_not_registered' : 'abandono'
}

/** Exact ask, no typo — the common case, handled without an AI call. */
function isExactAgentHandoffRequest(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (!t) return false
  return /^agente\b/.test(t)
}

function isExpectedAnswer(
  _lead: Lead,
  messageText: string,
  callbackData: string | undefined,
): boolean {
  if (callbackData) {
    return BUTTON_PREFIXES.some((p) => callbackData.startsWith(p))
  }
  return messageText.trim().length > 0
}

// Matches a bare thanks/farewell/acknowledgment ("ok", "gracias", "igualmente!", "cuídate")
// and nothing that reads like an actual question — used to stop the closing-reply loop
// below rather than to detect opt-outs or intents.
const CLOSING_ACK_KEYWORDS =
  /\b(ok(?:ay|ey)?|listo|vale|dale|perfecto|gracias|thanks?|thank\s*you|chau|chao|adi[oó]s|bye|cu[ií]date|igualmente|tu?\s+igual|buen[ao]?\s+d[ií]a|excelente\s+d[ií]a|hasta\s+luego|nos\s+vemos)\b/i
const QUESTION_INDICATORS = /[?¿]|por\s+qu[eé]|qu[eé]\s|c[oó]mo\s|cu[aá]ndo\s|d[oó]nde\s|qui[eé]n\s/i

/** True for a short closing pleasantry with nothing substantive to react to (see
 *  declineFollowupOrSupportRedirect below) — false for anything that might be a real
 *  question or comment, so those still get an actual reply. */
function isClosingAcknowledgment(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > 160) return false
  if (QUESTION_INDICATORS.test(t)) return false
  return CLOSING_ACK_KEYWORDS.test(t)
}

/**
 * True when the previous outbound message already delivered one of the static "still
 * waiting"/status reminders below (tagged `meta.closing` by the caller) and the user's
 * reply is just a bare acknowledgment ("ok", "gracias") — the caller should send nothing
 * at all instead of repeating the same reminder on every turn. These are plain status
 * notices, not conversational replies, so a full AI call isn't warranted here — same
 * suppression pattern as declineFollowupOrSupportRedirect below, without the AI cost.
 * A real log showed "Aún no hemos podido confirmar tu código..." repeating on every
 * "Ok" for 10+ minutes because this branch had never been wired into any closing logic.
 */
async function alreadyAcknowledgedReminder(leadId: string, messageText: string): Promise<boolean> {
  if (!messageText || !isClosingAcknowledgment(messageText)) return false
  const last = await getLastOutboundMessage(leadId)
  return last?.meta?.closing === true
}

/** True once the fixed opt-out acknowledgment (OPT_OUT_ACK_TEXT, tagged meta.optOutAck)
 *  has already been the last thing we sent — so an opted-out lead who keeps writing gets
 *  it exactly once and then silence, never a repeat and never an AI reply. */
async function alreadySentOptOutAck(leadId: string): Promise<boolean> {
  const last = await getLastOutboundMessage(leadId)
  return last?.meta?.optOutAck === true
}

/** Cheap pre-filter for "I changed my mind, let me back in" — only a match here spends an
 *  AI call (detectOptOutReversalIntent). Deliberately broad; the AI check is the gate. */
const OPT_OUT_REENTRY_HINT =
  /\b(volver|retomar|reactiv|reanud|particip|continuar|seguir|inscrib|s[ií]\s+quiero)\b/i

/**
 * Sends the closing reply for a "¿ya me registré?"-style question and actually ends the
 * conversation: cancels every pending job for the lead (recontact + any functional job)
 * and, unless already terminal, moves the lead to a status that's permanently excluded
 * from automated re-engagement — reusing the existing blocking mechanism
 * (NEVER_REENGAGE_STATUSES/isTerminal) instead of inventing a new status. Job
 * cancellation itself is now centralized in transitionLead (state-machine/index.ts), so
 * this only needs to trigger the transition.
 */
export async function closeConversationForRegistrationStatusCheck(
  lead: Lead,
  reply: string,
  correlationId: string,
): Promise<void> {
  await sendText(lead, reply, { closing: true })
  const status = lead.leadStatus as LeadStatus
  if (!isTerminal(status)) {
    const target: LeadStatus = status === 'code_delivered_no_response' ? 'code_delivered_not_registered' : 'abandono'
    await transitionLead(lead.id, target, 'user_confirmed_registration_closed', correlationId).catch(() => {})
  }
}

/**
 * Replaces the static supportRedirect() text with an AI-generated, context-aware reply
 * (./free-text-reply) whenever there's an actual message to react to — without this, a
 * declined lead who keeps writing gets the identical canned message every time (see the
 * 8d6d9907 case). Sends the plain supportRedirect() for a bare button tap with no text,
 * where there's nothing for the AI to react to.
 *
 * The cheap isClosingAcknowledgment + last-outbound-closing-tag check short-circuits the
 * obvious "gracias" right after a closing reply without spending an AI call — but it's
 * no longer the only thing standing between a bare acknowledgment and a fresh reply:
 * generateFreeTextReply looks at the actual recent conversation history and can return
 * "acknowledgment" (no reply) even when this fast path doesn't fire, e.g. after a
 * duplicate webhook delivery or a missed tag.
 */
async function declineFollowupOrSupportRedirect(
  lead: Lead,
  messageText: string,
  correlationId: string,
): Promise<void> {
  if (!messageText.trim()) {
    await sendText(lead, supportRedirect())
    return
  }
  if (isClosingAcknowledgment(messageText)) {
    const last = await getLastOutboundMessage(lead.id)
    if (last?.meta?.closing === true) return
  }
  const { generateFreeTextReply } = await import('./free-text-reply')
  const result = await generateFreeTextReply(lead.id, messageText, correlationId, {
    leadStatus: lead.leadStatus as LeadStatus,
    isDeclined: true,
  })
  if (result.intent === 'acknowledgment') return
  if (result.intent === 'registration_status_check' && result.reply) {
    await closeConversationForRegistrationStatusCheck(lead, result.reply, correlationId)
    return
  }
  await sendText(lead, result.reply ?? supportRedirect(), { closing: true })
}

/**
 * Serializes turns per lead (src/lib/concurrency/lead-lock.ts) — near-simultaneous
 * webhook deliveries for the same lead otherwise race through routeMessageLocked
 * concurrently, each starting from the same stale `lead` snapshot and taking
 * independent "first turn" branches (duplicate opt-in/T&C sends, skipped state
 * transitions — see the 2026-09 conversation audit). Re-fetches the lead once the lock
 * is held so a turn queued behind another sees that turn's committed status, not the
 * possibly-stale object the caller passed in.
 */
export async function routeMessage(lead: Lead, inbound: ChannelInbound, correlationId: string): Promise<void> {
  await withLeadLock(lead.id, async () => {
    const fresh = (await getLeadById(lead.id)) ?? lead
    await routeMessageLocked(fresh, inbound, correlationId)
  })
}

/**
 * Same as routeMessage but without acquiring the per-lead lock — for a caller that is
 * itself already running inside a locked routeMessage turn (handleReengageChoice's
 * "resume the flow" re-entry) and would otherwise deadlock/self-block waiting on a
 * lock it already holds.
 */
export async function routeMessageLocked(lead: Lead, inbound: ChannelInbound, correlationId: string): Promise<void> {
  const status = lead.leadStatus as LeadStatus
  const messageText = inbound.text
  const callbackData = inbound.callbackData

  // Cancel any pending recontact job for the phase-1 flow at the top of each turn —
  // action-scoped (not phase-scoped) so it also catches a recontact job left archived
  // under a stale phase from a prior turn, not just ones filed under the current one.
  if (status === 'incomplete') {
    await cancelPendingRecontact(lead.id).catch(() => {})
  }

  // A lead who already opted out (explicit "STOP" / "No, gracias" on a nudge — see
  // OPT_OUT_STATUS_REASONS) keeps their terminal status, but every later message from
  // them fell through to the terminal / NEVER_REENGAGE branches below, which reply with
  // an AI-generated message (declineFollowupOrSupportRedirect -> generateFreeTextReply).
  // That can read as reopening the conversation — a direct Meta-policy violation after an
  // explicit STOP, and in one real case the AI even phrased it as confirming fresh
  // consent. Handled here, ahead of every other branch: an explicit re-entry request
  // restarts the flow; anything else gets one fixed acknowledgment, once, then silence.
  //
  // Deliberately checked BEFORE the restart branch below: that branch restarts "from any
  // state (including terminal)" and isRestartRequest counts a bare "hola" as a restart,
  // so an opted-out lead saying hello was getting the whole onboarding (greeting, T&C,
  // contact permission) replayed at them with no re-consent whatsoever — 5 real cases
  // over 3 leads in the 2026-09-16 audit window, the one clear policy violation it found.
  // The re-entry path here does everything the restart branch does *plus* lifting the
  // send-suppression and recording the consent event, so nothing is lost by shadowing it.
  // Still checked before the free-text opt-out block below so the *first* opt-out runs
  // through there (hasOptedOut is only true once the transition has already happened).
  if (hasOptedOut(lead)) {
    // A greeting is not consent, so it never reaches the AI gate — only wording that says
    // something about the process itself does ("quiero volver", "reiniciar", "/start").
    // The AI confirmation is the actual gate, and it fails closed: anything it can't
    // confirm as an explicit return leaves the lead opted out with the fixed ack.
    const mightBeReEntry =
      !isGreetingOnly(messageText) &&
      (OPT_OUT_REENTRY_HINT.test(messageText) || isExplicitRestartRequest(messageText))
    if (messageText.trim() && mightBeReEntry) {
      const { detectOptOutReversalIntent } = await import('./detect-opt-out-reversal')
      if (await detectOptOutReversalIntent(messageText, { leadId: lead.id, correlationId })) {
        const fresh = await resetLeadConversation(lead.id)
        await cancelPendingJobs(lead.id, lead.currentPhase).catch(() => {})
        await cancelPendingRecontact(lead.id).catch(() => {})
        // Confirmed re-entry — lift the persistent send-suppression (audit §3.2) so the
        // resumed flow can actually message them again.
        await import('@/lib/db/suppressions')
          .then(({ unsuppressRecipient }) =>
            unsuppressRecipient({
              channel: lead.channel,
              channelUserId: lead.channelUserId,
              phoneNumber: lead.phoneNumber,
            }),
          )
          .catch((err) => console.error('[suppressions] reversal unsuppress failed', { leadId: lead.id, err: String(err) }))
        await recordConsentEvent(lead.id, 'opt_out', lead.channel, true, OPT_OUT_REENTRY_TEXT, messageText)
        await sendText(fresh, OPT_OUT_REENTRY_TEXT)
        await handlePhase1(fresh, '', undefined, correlationId)
        return
      }
    }
    if (!(await alreadySentOptOutAck(lead.id))) {
      await sendText(lead, OPT_OUT_ACK_TEXT, { closing: true, optOutAck: true })
    }
    return
  }

  // Allow restart from any state (including terminal) — avoids support-message loop.
  // Unreachable for an opted-out lead: the branch above owns those, and re-entry there
  // goes through an explicit consent check instead of this unconditional reset.
  // Only applies once the bot has actually said something to this lead before — a brand
  // new lead's first "hola" is a greeting, not a restart request, and routing it through
  // here would send the restart ack before handlePhase1 runs, which would make its own
  // hasSentOutboundMessage check (the one gating the bootstrap GREETING_TEXT) see a
  // message that was never really part of the conversation.
  if (messageText && isRestartRequest(messageText) && (await hasSentOutboundMessage(lead.id))) {
    const fresh = await resetLeadConversation(lead.id)
    // cancelPendingJobs (phase-scoped) also cancels functional jobs (e.g.
    // request_registration_code) the lead may have had pending mid-registration;
    // cancelPendingRecontact (action-scoped, cross-phase) is defense-in-depth so no
    // stray recontact job survives a restart regardless of which phase it was filed under.
    await cancelPendingJobs(lead.id, lead.currentPhase).catch(() => {})
    await cancelPendingRecontact(lead.id).catch(() => {})
    await sendText(fresh, '¡Listo! Empezamos de nuevo 🚀')
    await handlePhase1(fresh, '', undefined, correlationId)
    return
  }

  // Free-text opt-out from any non-terminal state — the only previously-honored opt-outs
  // were structured (opt-in/D1/re-engagement-consent button declines); a user typing
  // "ya no me escriban" instead of tapping a button had no dedicated handler and fell
  // through to FAQ/AI interpretation, so nothing guaranteed the bot would actually stop
  // messaging them. Checked ahead of every other branch below, same reasoning as restart.
  // Two-tier detection, same shape as the agent-handoff typo check below: isOptOutRequest
  // is free (regex, common phrasings only); mightBeOptOutIntent is a broader but still
  // cheap keyword pre-filter, and only messages that pass it spend an AI call
  // (detectOptOutIntent) confirming genuine intent — covers atypical phrasing/typos the
  // regex alone would miss, without running an AI check on every ordinary survey answer.
  if (messageText && !isTerminal(status)) {
    let isOptOut = isOptOutRequest(messageText)
    if (!isOptOut && mightBeOptOutIntent(messageText)) {
      const { detectOptOutIntent } = await import('./detect-opt-out')
      isOptOut = await detectOptOutIntent(messageText, { leadId: lead.id, correlationId })
    }
    if (isOptOut) {
      const optOutConfirmation =
        'Entendido, no hay problema 🙏. No te seguiremos contactando por este proceso. Si cambias de opinión, escríbenos aquí para retomarlo.'
      await cancelPendingJobs(lead.id, lead.currentPhase).catch(() => {})
      await cancelPendingRecontact(lead.id).catch(() => {})
      await transitionLead(lead.id, optOutTargetStatus(status), 'user_freetext_opt_out', correlationId)
      await recordConsentEvent(lead.id, 'opt_out', lead.channel, false, optOutConfirmation, messageText)
      // bypassSuppression: transitionLead just added this contact to messaging_suppressions
      // (§3.2) — the one-time confirmation of their own opt-out still needs to go through.
      await sendText(lead, optOutConfirmation, { bypassSuppression: true })
      return
    }
  }

  // Allow agent handoff from any state — purely informational, doesn't change lead status/phase.
  // Exact "agente" is handled with no AI cost; anything typo-close to it (mightBeAgenteTypo)
  // is confirmed with an AI call before treating it as a handoff request, so an unrelated
  // short survey answer that happens to resemble "agente" isn't misrouted.
  if (messageText) {
    if (isExactAgentHandoffRequest(messageText)) {
      await sendText(lead, agentHandoffReply())
      return
    }
    if (mightBeAgenteTypo(messageText)) {
      const { detectAgentHandoffIntent } = await import('./detect-agent-handoff')
      if (await detectAgentHandoffIntent(messageText, { leadId: lead.id, correlationId })) {
        await sendText(lead, agentHandoffReply())
        return
      }
    }
  }

  // code_delivered_no_response means the inactivity freeze fired before the user
  // replied (routinely 20h, or as little as RE_ENGAGEMENT_TIMEOUT_OVERRIDE_SECONDS in
  // tests) — a late tap on the real buttons should still be honored, not discarded.
  if (
    (status === 'waiting_for_code' || status === 'code_delivered_no_response') &&
    isRegistrationCallback(callbackData)
  ) {
    await handleRegistrationChoice(lead, callbackData!, correlationId)
    return
  }

  // Continue/stop buttons attached to the 2nd re-engagement nudge (jobs/re-engage) —
  // checked before any status branch since it can arrive while the lead is in any of
  // the 3 recontact pools (phase 1, link_sent, code_delivered_registered).
  if (isReengageCallback(callbackData)) {
    await handleReengageChoice(lead, callbackData!, correlationId)
    return
  }

  // Freeze already fired and this wasn't a registration button tap — same generic
  // support message isTerminal() would have given (code_delivered_no_response has a
  // real transition out now, so it no longer routes through that branch below).
  if (status === 'code_delivered_no_response') {
    if (!(await alreadyAcknowledgedReminder(lead.id, messageText))) {
      await sendText(lead, supportRedirect(), { closing: true })
    }
    return
  }

  // Waiting for mock registration confirmation — remind buttons, don't dump to support FAQ
  if (status === 'waiting_for_code') {
    if (!(await alreadyAcknowledgedReminder(lead.id, messageText))) {
      await sendRegistrationConfirmReminder(lead, { closing: true })
    }
    return
  }

  // Declined registration — a mistaken "No pude registrarme" tap isn't necessarily
  // final: free text that reads like the user is still mid-registration ("me pide una
  // contraseña", "me equivoqué") means take them back to the confirm-buttons step
  // instead of dead-ending, same idea as the not_qualified/quota_exhausted reversal
  // below. Only tried when the decline was the user's own tap — a real TDM webhook
  // failure (registration_mock_webhook_failure) has nothing to "regret". Handled here,
  // ahead of the generic isTerminal/handleOutOfFlow fallbacks below, so a declined
  // registration never surfaces an unrelated FAQ answer.
  if (status === 'code_delivered_not_registered') {
    if (lead.statusReason === 'registration_user_decline' && messageText.trim()) {
      const { detectRegistrationRetryIntent } = await import('./detect-registration-retry')
      if (await detectRegistrationRetryIntent(messageText, { leadId: lead.id, correlationId })) {
        await transitionLead(lead.id, 'waiting_for_code', 'registration_decline_reversed', correlationId)
        await sendText(lead, '¡No hay problema! Confirmemos de nuevo:')
        await sendRegistrationConfirmReminder(lead)
        return
      }
    }
    await declineFollowupOrSupportRedirect(lead, messageText, correlationId)
    return
  }

  // Fase 4 — Ficha Hogar interactive questionnaire (spec 008). No FAQ digression
  // check here (research.md R7) — same simplicity as the waiting_for_code branch above.
  if (status === 'code_delivered_registered') {
    const { handleFichaHogarCorrectionFlow, tryHandleFichaHogarCorrectionRequest } = await import(
      './ficha-hogar-correction'
    )
    if (await handleFichaHogarCorrectionFlow(lead, callbackData)) {
      await scheduleRecontact(lead.id, correlationId).catch(() => {})
      return
    }
    // Cheap regex-only pass here (no AI) — same reasoning as the survey's pre-check
    // above; the AI fallback runs later from phase-4.ts's own failure branches.
    if (
      messageText &&
      (await tryHandleFichaHogarCorrectionRequest(lead, messageText, correlationId, '', { useAIFallback: false }))
    ) {
      await scheduleRecontact(lead.id, correlationId).catch(() => {})
      return
    }
    const { handleFichaHogar } = await import('./phases/phase-4')
    await handleFichaHogar(lead, messageText, callbackData, correlationId)
    await scheduleRecontact(lead.id, correlationId).catch(() => {})
    return
  }

  // A WhatsApp lead stuck at link_sent/abandono purely because it never had a real phone
  // number for TDM (the BSUID case — see missing-phone-recovery.ts) needs to be asked for
  // it directly, not given the generic "still processing" reminder or a decline-flavored
  // reply. Checked ahead of both the app-downloaded-tap revival and the plain link_sent
  // reminder below, so any turn from one of these leads — a tap, "¿cuál es mi código?",
  // anything — leads with the actual fix instead of a message that can't help them.
  const { isMissingPhoneForRegistration, handleMissingPhoneRecovery } = await import('./missing-phone-recovery')
  if (isMissingPhoneForRegistration(lead)) {
    await handleMissingPhoneRecovery(lead, messageText, correlationId)
    return
  }

  // A late "Ya la descargué" tap can arrive after request-registration-code.ts's own
  // timeout already gave up and moved the lead to abandono (TDM never configured/
  // responded) — that's a backend delay, not a user decline, so retry the code request
  // instead of leaving a qualified lead with the generic "can't continue" message.
  if (status === 'abandono' && isAppDownloadedCallback(callbackData)) {
    const { reviveAbandonedLinkSent } = await import('@/lib/db/leads')
    const revived = await reviveAbandonedLinkSent(lead)
    if (revived) {
      await handleAppDownloaded(revived, correlationId)
      return
    }
  }

  if (status === 'link_sent') {
    if (isAppDownloadedCallback(callbackData)) {
      await handleAppDownloaded(lead, correlationId)
      return
    }
    if (!(await alreadyAcknowledgedReminder(lead.id, messageText))) {
      await sendText(
        lead,
        `Aún no hemos podido confirmar tu código de registro — puede tardar unos minutos después de descargar la app. Te lo enviaremos apenas esté listo.\n\nSi ya pasó un rato largo y no llega, nuestro equipo se pondrá en contacto contigo en un plazo de 24 a 72 horas.`,
        { closing: true },
      )
    }
    await scheduleRecontact(lead.id, correlationId).catch(() => {})
    return
  }

  if (status === 'incomplete' && lead.currentPhase === 1) {
    // Phone capture (telegram/web contact share or typed number)
    if (lead.d3IsShopper === true) {
      const { handlePhoneCapture, needsPhoneCapture } = await import('./phone-capture')
      if (needsPhoneCapture(lead)) {
        if (
          await handlePhoneCapture(lead, {
            text: messageText,
            contactPhone: inbound.contactPhone,
            correlationId,
          })
        ) {
          return
        }
      }
    }

    // GPS gate before manual country (NSE CAM quota)
    if (lead.d3IsShopper === true) {
      const { handleGpsCapture, needsGpsCapture } = await import('./gps-capture')
      if (await needsGpsCapture(lead)) {
        if (
          await handleGpsCapture(lead, {
            text: messageText,
            location: inbound.location,
            callbackData,
            correlationId,
          })
        ) {
          return
        }
      }
    }

    // Fuzzy geo confirmation (¿Quisiste decir Mixco?)
    if (callbackData) {
      const { handleGeoConfirmCallback } = await import('@/lib/geo/handle-confirm')
      if (await handleGeoConfirmCallback(lead, callbackData, correlationId)) {
        return
      }
    }

    if (await handleCorrectionFlow(lead, messageText, callbackData)) {
      await scheduleRecontact(lead.id, correlationId).catch(() => {})
      return
    }

    if (messageText) {
      // Best-effort hint text for the AI correction/FAQ prompt, not authoritative state —
      // CAM ordering is close enough even for a non-CAM lead (rare edge case: the
      // question shown and this hint text briefly disagree for Ecuador leads until the
      // survey's own country-aware lookups run). TODO(016): thread country through here.
      const pendingQuestionText = resolveSurveyQuestions(null)[lead.surveyQuestionIndex - 1]?.text ?? ''
      // Cheap regex-only pass here (no AI) — this runs ahead of every answer attempt, so
      // the AI fallback only kicks in later, from phase-1.ts's own "couldn't resolve this
      // answer" branches, once normal answer-resolution has already failed.
      if (
        await tryHandleCorrectionRequest(lead, messageText, correlationId, pendingQuestionText, {
          useAIFallback: false,
        })
      ) {
        await scheduleRecontact(lead.id, correlationId).catch(() => {})
        return
      }
    }

    if (isExpectedAnswer(lead, messageText, callbackData)) {
      await handlePhase1(lead, messageText, callbackData, correlationId)
    } else {
      await handleOutOfFlow(lead, messageText || callbackData || '', correlationId)
    }

    // scheduleRecontact re-reads the lead's fresh status/phase from the DB rather than
    // trusting `status`/`lead.currentPhase` above — handlePhase1 can transition the lead
    // out of phase 1 synchronously within this same call (e.g. completing the survey and
    // advancing into phase 2), and a stale pre-turn snapshot here previously caused a
    // phase-1-flavored recontact job to be scheduled even after the lead had moved on.
    await scheduleRecontact(lead.id, correlationId).catch(() => {})
    return
  }

  // Terminal (or other leftover statuses): short message + restart hint — don't loop the long support blurb alone
  if (isTerminal(status)) {
    // not_qualified/quota_exhausted reached via an opt-in/D1/D2/D3 decline aren't
    // necessarily final — "me equivoqué", "sí quiero inscribirme" etc. mean the user
    // regrets saying no. Resume right at the declined gate instead of dead-ending them.
    if (status === 'not_qualified' || status === 'quota_exhausted') {
      // A same-gate accept tap right after the decline (e.g. tapped "No, gracias" by
      // mistake, then immediately tapped "Confirmo y acepto") is an unambiguous signal —
      // no need for the AI reversal check below. Revive and replay the tap itself
      // (messageText/callbackData, not blank) so handlePhase1 processes the accept in
      // this same turn instead of just re-showing the gate for a second tap.
      const isExplicitAcceptTap = !!callbackData && ACCEPT_CALLBACKS.has(callbackData)
      if (isExplicitAcceptTap) {
        const { reviveDeclinedLead } = await import('@/lib/db/leads')
        const revived = await reviveDeclinedLead(lead)
        if (revived) {
          await handlePhase1(revived, messageText, callbackData, correlationId)
          return
        }
      } else if (messageText.trim()) {
        const { detectDeclineReversalIntent } = await import('./detect-decline-reversal')
        if (await detectDeclineReversalIntent(messageText, { leadId: lead.id, correlationId })) {
          const { reviveDeclinedLead } = await import('@/lib/db/leads')
          const revived = await reviveDeclinedLead(lead)
          if (revived) {
            await handlePhase1(revived, '', undefined, correlationId)
            return
          }
        }
      }
    }
    await declineFollowupOrSupportRedirect(lead, messageText, correlationId)
    return
  }

  await handleOutOfFlow(lead, messageText || callbackData || '', correlationId)
}
