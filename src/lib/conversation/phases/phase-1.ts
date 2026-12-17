import { eq } from 'drizzle-orm'
import { db } from '@/lib/db/client'
import { leads, surveyProfiles, flowStates } from '@/lib/db/schema'
import { transitionLead } from '@/lib/state-machine'
import { sendText, sendInlineKeyboard } from '@/lib/messaging/send'
import { extractField } from '@/lib/ai/extract-survey-fields'
import { checkQuotaAvailability } from '@/lib/scoring/quota'
import { hasSentOutboundMessage, hadRecentGeoReject } from '@/lib/db/conversation-messages'
import { recordConsentEvent } from '@/lib/db/leads'
import { resolveSurveyQuestions, surveyQuestionCount, nextQuestionForCountry } from '../survey-plan'
import { getCountryConfig } from '@/lib/countries/registry'
import { EXIT_A, EXIT_B, EXIT_B_THANKS, withRetryPrefix } from '../exit-messages'
import { isStalePassedGateCallback } from './stale-gate'
import {
  validateGuatemalaGeoField,
} from '@/lib/geo/guatemala'
import { validateCountryGeoField, isSupportedGeoCountry } from '@/lib/geo/country-catalog'
import { sendSurveyQuestion } from '../send-survey-question'
import { matchButtonChoice } from '../match-button-choice'
import {
  resolveEmail,
  isNoEmailAnswer,
  NO_EMAIL_HELP,
  bareEmailLocalPart,
  buildEmailDomainSuggestion,
  emailFromCallback,
} from '../email-answer'
import { interpretButtonAnswer } from '../interpret-button-answer'
import { proceedAfterShopperYes, handlePhoneCapture, needsPhoneCapture } from '../phone-capture'
import { isMinorAge } from '../age-eligibility'
import type { Lead } from '@/types/lead'
import { NON_COLUMN_SCORING_FIELDS as NON_COLUMN_SCORING_FIELDS_LIST } from '@/types/lead'
import { fallbackFullName } from '../full-name-fallback'

import type { ChannelRecipient } from '@/types/channel'
import type { InlineKeyboardButton } from '@/types/telegram'

const GREETING_TEXT =
  '¡Hola! Soy el asistente virtual de PanelSmart 🙂\n\nTe invitamos a unirte a nuestro panel de encuestas y ganar premios por compartir tu opinión.\n\nAl responder SÍ, aceptás recibir encuestas y notificaciones de PanelSmart por este canal. Podés darte de baja en cualquier momento respondiendo STOP.\n\n¿Querés inscribirte?'
const OPT_IN_TEXT = '¿Querés inscribirte?'

/**
 * D1 (T&C gate) fires before the "¿En qué país…?" survey question, so the lead's country
 * isn't always answered yet — but it IS already known for a country-scoped WhatsApp number
 * or web room (spec 017/016 pre-set `survey_profiles.country` on first contact, before
 * routeMessage). Falls back to the CAM link (getCountryConfig(null)) for a generic
 * number/room, same as the pre-existing single hardcoded link.
 */
async function resolveKnownCountry(leadId: string): Promise<string | null> {
  const [row] = await db
    .select({ country: surveyProfiles.country })
    .from(surveyProfiles)
    .where(eq(surveyProfiles.leadId, leadId))
    .limit(1)
  return row?.country ?? null
}

function buildD1Text(country: string | null): string {
  const { terms } = getCountryConfig(country).legalLinks
  return `✅ Antes de continuar, revisá nuestros Términos y Condiciones del programa:\n\n${terms}\n\n¿Confirmás que los leíste y aceptás participar?`
}

const REENGAGEMENT_CONSENT_TEXT =
  '📋 Para mejorar tu experiencia, nos gustaría poder contactarte si dejás el registro a mitad del proceso.\n\n¿Autorizás que te contactemos en ese caso?\n\nPodés revocar este permiso en cualquier momento respondiendo STOP.'
const D3_TEXT = '¿Eres quién administra y organiza las compras del hogar?'

// Decision-gate button layouts — shared between the send* helpers below and
// resolveGateDecision, which needs the actual button labels to fuzzy-match free text.
const OPT_IN_BUTTONS: InlineKeyboardButton[][] = [
  [
    { text: 'Inscribirme', callback_data: 'optin:accept' },
    { text: 'No', callback_data: 'optin:decline' },
  ],
]
const D1_BUTTONS: InlineKeyboardButton[][] = [
  [
    { text: 'Confirmo y acepto', callback_data: 'd1:accept' },
    { text: 'No, gracias', callback_data: 'd1:decline' },
  ],
]
const REENGAGEMENT_CONSENT_BUTTONS: InlineKeyboardButton[][] = [
  [
    { text: 'Sí, autorizo', callback_data: 'reengagement_consent:accept' },
    { text: 'No, gracias', callback_data: 'reengagement_consent:decline' },
  ],
]
const D3_BUTTONS: InlineKeyboardButton[][] = [
  [
    { text: 'Sí', callback_data: 'd3:yes' },
    { text: 'No', callback_data: 'd3:no' },
  ],
]

/**
 * These two show quick-pick number buttons (1-6) but the underlying columns are
 * plain integers with no real upper bound (household size, bedroom count), so a
 * typed number outside the button range still has to work.
 */
const NUMERIC_BUTTON_FIELDS = new Set(['householdSize', 'bedrooms'])
// Yes/No button questions whose callback payload is `<field>:true` / `<field>:false` —
// the value must be parsed to a real boolean, not left as the string "true"/"false".
const BOOLEAN_BUTTON_FIELDS = new Set(['domesticHelp', 'isPregnant', 'hasBabyUnder3'])

/**
 * Non-CAM NSE variables with no dedicated survey_profiles column — persisted into
 * scoring_answers_json instead (spec 014 R6). educationPsh/householdSize are real columns
 * shared across countries, so they're NOT in this set. Field list lives in @/types/lead so
 * the TDM sync (panel-smart/sync.ts) stays in lockstep with what actually gets persisted here.
 */
const NON_COLUMN_SCORING_FIELDS = new Set<string>(NON_COLUMN_SCORING_FIELDS_LIST)

/**
 * Decision-point gates (opt-in/D1/D2/D3) only ever expect a button tap — free text
 * that doesn't match one might be a question ("¿de qué sirve esto?") rather than
 * junk. Checks FAQ before the caller re-shows the same gate; no-ops on empty text
 * (e.g. the very first bootstrap message, which has none to check).
 */
async function maybeAnswerFaq(
  lead: Lead,
  messageText: string,
  correlationId: string,
  pendingQuestionText: string,
): Promise<boolean> {
  if (!messageText.trim()) return false
  const { tryAnswerFaqOnExtractionFailure } = await import('../faq-handler')
  return tryAnswerFaqOnExtractionFailure(lead, messageText, correlationId, pendingQuestionText)
}

/**
 * Resolves a decision-gate turn to 'accept'/'decline' when the tap itself didn't
 * already say so — matchButtonChoice first (cheap, handles "1"/"2" or an exact/short
 * label like "sí"/"no"), then interpretButtonAnswer (AI) for everything else (e.g.
 * "acepto", "no quiero", "dale"), since these buttons' labels are multi-word phrases
 * ("Confirmo y acepto") that free text rarely repeats verbatim. Returns null — no
 * accept/decline signal found — for empty text, real questions, or noise, so the
 * caller falls through to its existing FAQ-then-reask behavior.
 */
async function resolveGateDecision(
  buttons: InlineKeyboardButton[][],
  messageText: string,
  callbackData: string | undefined,
  acceptCallback: string,
  declineCallback: string,
  pendingQuestionText: string,
  correlationId: string,
  leadId: string,
): Promise<'accept' | 'decline' | null> {
  if (callbackData === acceptCallback) return 'accept'
  if (callbackData === declineCallback) return 'decline'
  if (!messageText.trim()) return null

  const matched = matchButtonChoice(buttons, messageText)
  if (matched === acceptCallback) return 'accept'
  if (matched === declineCallback) return 'decline'

  const interpreted = await interpretButtonAnswer(buttons, messageText, pendingQuestionText, { leadId, correlationId })
  if (interpreted === acceptCallback) return 'accept'
  if (interpreted === declineCallback) return 'decline'
  return null
}

// Handle Phase 1: opt-in gate, decision points D1→D3, then the survey (SURVEY_QUESTION_COUNT questions)
export async function handlePhase1(
  lead: Lead,
  messageText: string,
  callbackData: string | undefined,
  correlationId: string,
): Promise<void> {
  const to = lead

  if (callbackData && isStalePassedGateCallback(lead, callbackData)) {
    console.info('[phase-1] ignoring stale tap on an already-cleared gate', { leadId: lead.id, callbackData })
    return
  }

  // --- DECISION POINTS ---

  // Opt-in: initial enrollment gate, before D1 (spec 007)
  if (!lead.optInAccepted) {
    if (!(await hasSentOutboundMessage(lead.id))) {
      // Very first turn ever for this lead — always show the greeting/consent message
      // before interpreting anything, even if the opening text itself reads like
      // consent ("quiero participar"). The whole point of this gate is that the user
      // explicitly agrees to the specific consent copy shown, not that the bot infers
      // agreement from an unrelated opening message and skips showing it entirely.
      await sendInlineKeyboard(to, GREETING_TEXT, OPT_IN_BUTTONS)
      return
    }
    const decision = await resolveGateDecision(
      OPT_IN_BUTTONS,
      messageText,
      callbackData,
      'optin:accept',
      'optin:decline',
      OPT_IN_TEXT,
      correlationId,
      lead.id,
    )
    if (decision === 'accept') {
      await db.update(leads).set({ optInAccepted: true, updatedAt: new Date() }).where(eq(leads.id, lead.id))
      await recordConsentEvent(lead.id, 'opt_in', lead.channel, true, GREETING_TEXT, messageText)
      await sendD1(to, buildD1Text(await resolveKnownCountry(lead.id)))
    } else if (decision === 'decline') {
      await recordConsentEvent(lead.id, 'opt_in', lead.channel, false, GREETING_TEXT, messageText)
      await transitionLead(lead.id, 'not_qualified', 'opt_in_decline', correlationId)
      await sendText(to, EXIT_A)
    } else {
      // Free text that isn't a button tap might be a question ("¿de qué sirve esto?")
      // rather than junk — answer it via FAQ before re-showing the same gate.
      const answered = await maybeAnswerFaq(lead, messageText, correlationId, OPT_IN_TEXT)
      await sendOptIn(to, !answered)
    }
    return
  }

  // D1: T&C
  if (!lead.d1Accepted) {
    const d1Text = buildD1Text(await resolveKnownCountry(lead.id))
    const decision = await resolveGateDecision(
      D1_BUTTONS,
      messageText,
      callbackData,
      'd1:accept',
      'd1:decline',
      d1Text,
      correlationId,
      lead.id,
    )
    if (decision === 'accept') {
      await db.update(leads).set({ d1Accepted: true, updatedAt: new Date() }).where(eq(leads.id, lead.id))
      await recordConsentEvent(lead.id, 'terms', lead.channel, true, d1Text, messageText)
      await sendReEngagementConsent(to)
    } else if (decision === 'decline') {
      await recordConsentEvent(lead.id, 'terms', lead.channel, false, d1Text, messageText)
      await transitionLead(lead.id, 'not_qualified', 'd1_decline', correlationId)
      await sendText(to, EXIT_A)
    } else {
      const answered = await maybeAnswerFaq(lead, messageText, correlationId, d1Text)
      await sendD1(to, d1Text, !answered)
    }
    return
  }

  // Re-engagement consent: ask for permission to contact if abandons
  if (lead.reEngagementConsentAccepted === null) {
    const decision = await resolveGateDecision(
      REENGAGEMENT_CONSENT_BUTTONS,
      messageText,
      callbackData,
      'reengagement_consent:accept',
      'reengagement_consent:decline',
      REENGAGEMENT_CONSENT_TEXT,
      correlationId,
      lead.id,
    )
    if (decision === 'accept') {
      await db.update(leads).set({ reEngagementConsentAccepted: true, updatedAt: new Date() }).where(eq(leads.id, lead.id))
      await recordConsentEvent(lead.id, 're_engagement', lead.channel, true, REENGAGEMENT_CONSENT_TEXT, messageText)
      await sendD3(to)
    } else if (decision === 'decline') {
      await db.update(leads).set({ reEngagementConsentAccepted: false, updatedAt: new Date() }).where(eq(leads.id, lead.id))
      await recordConsentEvent(lead.id, 're_engagement', lead.channel, false, REENGAGEMENT_CONSENT_TEXT, messageText)
      await sendD3(to)
    } else {
      const answered = await maybeAnswerFaq(lead, messageText, correlationId, REENGAGEMENT_CONSENT_TEXT)
      await sendReEngagementConsent(to, !answered)
    }
    return
  }

  // D3: Is shopper
  if (lead.d3IsShopper === null) {
    const decision = await resolveGateDecision(
      D3_BUTTONS,
      messageText,
      callbackData,
      'd3:yes',
      'd3:no',
      D3_TEXT,
      correlationId,
      lead.id,
    )
    if (decision === 'accept') {
      await db
        .update(leads)
        .set({ d3IsShopper: true, surveyQuestionIndex: 0, updatedAt: new Date() })
        .where(eq(leads.id, lead.id))
      const updated = { ...lead, d3IsShopper: true, surveyQuestionIndex: 0 }
      await proceedAfterShopperYes(updated)
    } else if (decision === 'decline') {
      await db.update(leads).set({ d3IsShopper: false, updatedAt: new Date() }).where(eq(leads.id, lead.id))
      await transitionLead(lead.id, 'quota_exhausted', 'd3_no', correlationId)
      await sendText(to, EXIT_B)
    } else {
      const answered = await maybeAnswerFaq(lead, messageText, correlationId, D3_TEXT)
      await sendD3(to, !answered)
    }
    return
  }

  // Phone gate (telegram / web) before survey Q1
  if (needsPhoneCapture(lead)) {
    await handlePhoneCapture(lead, { text: messageText, correlationId })
    return
  }

  // --- SURVEY QUESTIONS ---
  // Defensive: D3 passed but index never synced on leads (legacy stuck sessions)
  let idx = lead.surveyQuestionIndex
  if (lead.d3IsShopper === true && idx < 1) {
    idx = 1
    await db
      .update(leads)
      .set({ surveyQuestionIndex: 1, updatedAt: new Date() })
      .where(eq(leads.id, lead.id))
  }

  const [surveyCountryRow] = await db
    .select({ country: surveyProfiles.country, gender: surveyProfiles.gender })
    .from(surveyProfiles)
    .where(eq(surveyProfiles.leadId, lead.id))
    .limit(1)
  const surveyCountry = surveyCountryRow?.country ?? null
  const questionCount = surveyQuestionCount(surveyCountry)

  if (idx < 1 || idx > questionCount) {
    console.warn('[phase-1] survey index out of range', { leadId: lead.id, idx })
    return
  }

  const question = resolveSurveyQuestions(surveyCountry)[idx - 1]
  if (!question) return

  let fieldValue: unknown = null

  if (question.inputType === 'button') {
    // Extract value from callback data: format "fieldName:value"
    let resolvedCallback = callbackData
    if (!resolvedCallback?.startsWith(`${question.fieldName}:`) && messageText.trim() && question.buttons) {
      // User typed instead of tapping (e.g. "si" for "Sí") — best-effort match against
      // this question's own button labels before giving up.
      const matched = matchButtonChoice(question.buttons, messageText)
      if (matched) resolvedCallback = matched
    }
    // householdSize/bedrooms only offer quick-pick buttons up to 6 — a typed answer
    // outside that range (digits or spelled out, e.g. "siete") still needs to go
    // through the same AI extraction path free-text fields use, so it skips the
    // button-interpretation step below (which can only ever resolve to one of the
    // 1-6 button values anyway, never a number outside that range).
    const isUnresolvedNumericTyped =
      !resolvedCallback?.startsWith(`${question.fieldName}:`) &&
      NUMERIC_BUTTON_FIELDS.has(question.fieldName)
    if (
      !resolvedCallback?.startsWith(`${question.fieldName}:`) &&
      messageText.trim() &&
      question.buttons &&
      !isUnresolvedNumericTyped
    ) {
      const interpreted = await interpretButtonAnswer(question.buttons, messageText, question.text, {
        leadId: lead.id,
        correlationId,
      })
      if (interpreted) resolvedCallback = interpreted
    }
    if (!resolvedCallback?.startsWith(`${question.fieldName}:`)) {
      if (isUnresolvedNumericTyped) {
        const result = await extractField(
          question.fieldName as 'householdSize' | 'bedrooms',
          messageText,
          { leadId: lead.id },
        )
        if (!result.ok) {
          await sendSurveyQuestion(to, idx, lead.id, { retry: true })
          return
        }
        fieldValue = result.value
      } else {
        const { tryHandleCorrectionRequest } = await import('../correction')
        if (await tryHandleCorrectionRequest(lead, messageText, correlationId, question.text)) {
          return
        }
        const answered = await maybeAnswerFaq(lead, messageText, correlationId, question.text)
        await sendSurveyQuestion(to, idx, lead.id, { retry: !answered })
        return
      }
    } else {
      const raw = resolvedCallback.split(':').slice(1).join(':')
      fieldValue =
        BOOLEAN_BUTTON_FIELDS.has(question.fieldName)
          ? raw === 'true'
          : NUMERIC_BUTTON_FIELDS.has(question.fieldName)
            ? Number(raw)
            : raw
    }
  } else {
    // A tap on one of the domain-suggestion buttons ("email:juan@gmail.com") answers the
    // email question directly — it arrives with empty text, so it must be read before the
    // empty-text re-ask below.
    const tappedEmail = question.fieldName === 'email' ? emailFromCallback(callbackData) : null

    // Free-text: ignore empty / stray button callbacks — just re-ask
    if (!tappedEmail && !messageText.trim()) {
      await sendSurveyQuestion(to, idx, lead.id, { retry: true })
      return
    }

    // Email: repair near-miss addresses locally before the AI, and answer "no tengo
    // correo" with a how-to-get-one message instead of looping "no te entendí". A real
    // address is required — email is never stored null.
    let emailResolved = false
    if (tappedEmail) {
      fieldValue = tappedEmail
      emailResolved = true
    } else if (question.fieldName === 'email') {
      if (isNoEmailAnswer(messageText)) {
        await sendText(to, NO_EMAIL_HELP)
        await sendSurveyQuestion(to, idx, lead.id)
        return
      }
      const salvaged = resolveEmail(messageText)
      if (salvaged) {
        fieldValue = salvaged
        emailResolved = true
      } else {
        // Only the part before the "@" ("juanperez"): offer the common domains instead
        // of "no te entendí". The suggestion itself asks for the full address if it's
        // another provider, so the question is not re-sent.
        const local = bareEmailLocalPart(messageText)
        if (local) {
          const suggestion = buildEmailDomainSuggestion(local)
          if (suggestion.buttons.length) {
            await sendInlineKeyboard(to, suggestion.text, suggestion.buttons)
          } else {
            await sendText(to, suggestion.text)
          }
          return
        }
      }
    }

    // If AI fails on geo fields with real validation data, fall back to raw text
    // and let geo validation decide.
    const isGeoField =
      question.fieldName === 'stateProvince' ||
      question.fieldName === 'municipality' ||
      question.fieldName === 'neighborhood'
    const isDeptOrMuni = question.fieldName === 'stateProvince' || question.fieldName === 'municipality'

    const [profileForCountry] = await db
      .select()
      .from(surveyProfiles)
      .where(eq(surveyProfiles.leadId, lead.id))
      .limit(1)
    const country = profileForCountry?.country ?? null
    const isGuatemala = country === 'Guatemala'
    // Guatemala validates all 3 geo fields (incl. zona/barrio); the other 6 countries
    // only have department/municipality data (data/geo/cam-nse-regions.json) — no
    // barrio-level catalog exists, so neighborhood there stays unvalidated free text.
    const hasGenericGeoValidation = isDeptOrMuni && country !== null && isSupportedGeoCountry(country)
    const hasGeoValidation = (isGeoField && isGuatemala) || hasGenericGeoValidation

    // Skip AI extraction when the email special-case above already resolved a value
    // (a repaired address, or an accepted "no tengo correo").
    if (!emailResolved) {
      console.info('[phase-1] extracting field', {
        leadId: lead.id,
        field: question.fieldName,
        text: messageText.slice(0, 80),
      })
      const result = await extractField(
        question.fieldName as Parameters<typeof extractField>[0],
        messageText,
        { leadId: lead.id },
      )

      if (!result.ok) {
        // Check for a correction request BEFORE the geo raw-text fallback below — otherwise
        // something like "seleccione mal el pais, puedo corregirlo" typed at a geo question
        // would get forced through fuzzy department/municipality matching instead of ever
        // being recognized as wanting to fix an earlier answer.
        const { tryHandleCorrectionRequest } = await import('../correction')
        if (await tryHandleCorrectionRequest(lead, messageText, correlationId, question.text)) {
          return
        }
        if (hasGeoValidation && messageText.trim().length >= 2) {
          console.warn('[phase-1] extraction failed — using raw text for geo', {
            leadId: lead.id,
            field: question.fieldName,
          })
          fieldValue = messageText.trim()
        } else if (
          question.fieldName === 'fullName' &&
          result.modelError &&
          fallbackFullName(messageText) !== null
        ) {
          // The model call failed (outage / retired model) — not a "no name here" verdict.
          // A plain name must not get "No te entendí": on 2026-12-11 a retired model made
          // every lead stall at this question. Questions/complaints still fall through.
          console.warn('[phase-1] extraction failed — using raw text for fullName', { leadId: lead.id })
          fieldValue = fallbackFullName(messageText) as string
        } else if (question.fieldName === 'email' && /.+@.+\..+/.test(messageText.trim())) {
          // A transient model failure (e.g. AI_NoObjectGeneratedError) must not reject a
          // well-formed email — the schema's own check is z.string().email(), so a basic
          // shape match here is enough to accept the raw text. Mirrors survey-capture.ts.
          console.warn('[phase-1] extraction failed — using raw text for email', { leadId: lead.id })
          fieldValue = messageText.trim()
        } else {
          console.warn('[phase-1] extraction failed', {
            leadId: lead.id,
            field: question.fieldName,
            correlationId,
            text: messageText.slice(0, 120),
          })
          const { tryAnswerFaqOnExtractionFailure } = await import('../faq-handler')
          const answered = await tryAnswerFaqOnExtractionFailure(lead, messageText, correlationId, question.text)
          await sendSurveyQuestion(to, idx, lead.id, { retry: !answered })
          return
        }
      } else {
        fieldValue = result.value
      }
    }

    // Geo validation (departamento/provincia → municipio, + zona/barrio for Guatemala)
    if (hasGeoValidation) {
      const geo = isGuatemala
        ? validateGuatemalaGeoField(
            question.fieldName as 'stateProvince' | 'municipality' | 'neighborhood',
            String(fieldValue ?? ''),
            {
              stateProvince: profileForCountry?.stateProvince,
              municipality:
                question.fieldName === 'municipality'
                  ? String(fieldValue)
                  : profileForCountry?.municipality,
            },
          )
        : validateCountryGeoField(
            country!,
            question.fieldName as 'stateProvince' | 'municipality',
            String(fieldValue ?? ''),
            { stateProvince: profileForCountry?.stateProvince },
          )
      if (!geo.ok) {
        // Second consecutive miss on this field → the location is likely just outside our
        // sample catalog (spec 014: out-of-catalog is a valid "out of geo quota", the
        // survey must continue). Accept the raw text and advance rather than hard-loop.
        if (await hadRecentGeoReject(lead.id, question.fieldName)) {
          console.warn('[phase-1] geo not in catalog after retry — accepting raw text', {
            leadId: lead.id,
            field: question.fieldName,
          })
          // fieldValue keeps its raw value; fall through to persist/advance.
        } else {
          await sendText(
            to,
            geo.message ?? 'No pude validar esa ubicación. ¿Puedes intentar de nuevo?',
            { geoReject: question.fieldName },
          )
          await sendSurveyQuestion(to, idx, lead.id)
          return
        }
      } else {
        fieldValue = geo.canonical ?? fieldValue

        // Fuzzy/typo match → ask before saving (exact names skip confirmation)
        if (geo.needsConfirmation && geo.canonical) {
          const { askGeoConfirmation } = await import('@/lib/geo/confirm')
          await askGeoConfirmation(
            to,
            question.fieldName as 'stateProvince' | 'municipality' | 'neighborhood',
            geo.canonical,
          )
          return
        }
      }
    }

  }

  // Persist field and advance index. Non-CAM NSE variables that have no dedicated
  // survey_profiles column (Ecuador's healthInsurancePsh, monthlyIncome, ...) are merged
  // into scoring_answers_json instead — see NON_COLUMN_SCORING_FIELDS.
  if (NON_COLUMN_SCORING_FIELDS.has(question.fieldName)) {
    const [existing] = await db
      .select({ scoringAnswersJson: surveyProfiles.scoringAnswersJson })
      .from(surveyProfiles)
      .where(eq(surveyProfiles.leadId, lead.id))
      .limit(1)
    await db
      .update(surveyProfiles)
      .set({ scoringAnswersJson: { ...(existing?.scoringAnswersJson ?? {}), [question.fieldName]: fieldValue } })
      .where(eq(surveyProfiles.leadId, lead.id))
  } else {
    await db
      .update(surveyProfiles)
      .set({ [question.fieldName]: fieldValue } as Record<string, unknown>)
      .where(eq(surveyProfiles.leadId, lead.id))
  }

  // T021: phone capture (phone-capture.ts) runs before country is known, so it can only
  // apply the generic normalizePhone. Once country is answered, re-validate the
  // already-captured phone through that country's own CountryConfig.validatePhone (e.g.
  // Ecuador strips a 593/leading-0 prefix and requires a 9-digit national number) and
  // rewrite only if it produces a different E.164 string. Every config's validatePhone
  // returns normalizePhone-compatible "+<digits>" output, so a CAM lead whose phone is
  // already correct re-validates to the same value and nothing is rewritten
  // (regression-guarded — see tests/regression). Principle V: no country-name branch —
  // this goes through the config like every other per-country behavior.
  if (question.fieldName === 'country' && typeof fieldValue === 'string' && lead.phoneNumber) {
    const revalidated = getCountryConfig(fieldValue).validatePhone(lead.phoneNumber)
    if (revalidated.ok && revalidated.normalized && revalidated.normalized !== lead.phoneNumber) {
      await db
        .update(leads)
        .set({ phoneNumber: revalidated.normalized, updatedAt: new Date() })
        .where(eq(leads.id, lead.id))
    } else if (!revalidated.ok) {
      // Invalid for this country — leave it as originally captured rather than blocking a
      // lead that's already well into the survey (no re-ask flow exists here).
      console.warn('[phase-1] phone failed country-specific re-validation', {
        leadId: lead.id,
        country: fieldValue,
      })
    }
  }

  // Minors don't qualify as panelists — checked right after age is captured, before
  // advancing to the next question.
  if (question.fieldName === 'age' && typeof fieldValue === 'number' && isMinorAge(fieldValue)) {
    await transitionLead(lead.id, 'not_qualified', 'age_minor', correlationId)
    await sendText(to, EXIT_A)
    return
  }

  // Manual path: NSE allowlist after municipality (before neighborhood is known), and
  // again after neighborhood — Quito/Guayaquil (Ecuador) resolve to different regions
  // depending on the parroquia, so the municipality-only lookup above can miss even
  // though the neighborhood answered a moment later would have matched.
  if (question.fieldName === 'municipality' || question.fieldName === 'neighborhood') {
    const [profile] = await db
      .select()
      .from(surveyProfiles)
      .where(eq(surveyProfiles.leadId, lead.id))
      .limit(1)
    if (profile?.country && profile.stateProvince && profile.municipality) {
      const { applyManualMunicipalityAllowlist } = await import('../gps-capture')
      const fuzzyUsed = false // exact path here; fuzzy goes through geo confirm
      // A miss (no allowlist match) just means no NSE cell for quota attribution —
      // checkQuotaAvailability decides at survey end (still qualifies via the
      // pregnancy/baby exception, if it applies). But a resolved region that's already
      // closed ends the conversation right here (see rejectIfRegionClosed) instead of
      // asking the remaining questions only to reject at the very end.
      const { rejected } = await applyManualMunicipalityAllowlist(lead, {
        country: profile.country,
        stateProvince: profile.stateProvince,
        municipality: question.fieldName === 'municipality' ? String(fieldValue) : profile.municipality,
        geoSource: fuzzyUsed ? 'text_fuzzy' : 'text_exact',
        correlationId,
        neighborhoodOverride: question.fieldName === 'neighborhood' ? String(fieldValue) : undefined,
      })
      if (rejected) return
    }
  }

  const nextIdx = idx + 1
  await db
    .update(leads)
    .set({ surveyQuestionIndex: nextIdx, updatedAt: new Date() })
    .where(eq(leads.id, lead.id))
  await db
    .update(flowStates)
    .set({ surveyQuestionIndex: nextIdx, updatedAt: new Date() })
    .where(eq(flowStates.leadId, lead.id))

  // If this answer was part of correcting an earlier field, skip re-asking any question
  // already answered before, resuming exactly where the user was instead of redoing the
  // rest of the survey.
  const { resumeAfterCorrection } = await import('../correction')
  const finalIdx = await resumeAfterCorrection(lead.id, nextIdx)

  // Resolve any skips (a room-pre-answered `country`, or a geo question this country
  // doesn't ask — spec 016 T007) once, up front, so the GPS-gate / survey-complete
  // branches below see the real next index. sendSurveyQuestion re-resolves + persists.
  const genderForSkip =
    question.fieldName === 'gender' ? fieldValue : (surveyCountryRow?.gender ?? null)
  const { index: realIdx } = nextQuestionForCountry(surveyCountry, finalIdx, {
    country: surveyCountry,
    gender: genderForSkip,
  })

  // Enter GPS gate before the manual country questions — but not for a room lead whose
  // country is already pre-answered (realIdx has skipped past 2; needsGpsCapture also
  // returns false once country is set — gps-capture.ts).
  if (realIdx === 2) {
    const { requestGps } = await import('../gps-capture')
    await requestGps({ ...lead, surveyQuestionIndex: realIdx })
    return
  }

  if (realIdx <= questionCount) {
    await sendSurveyQuestion(to, finalIdx, lead.id)
    return
  }

  // Survey complete — mark completed_at and score
  await db
    .update(surveyProfiles)
    .set({ completedAt: new Date() })
    .where(eq(surveyProfiles.leadId, lead.id))

  // Load scoring fields
  const [profile] = await db.select().from(surveyProfiles).where(eq(surveyProfiles.leadId, lead.id))
  const cfg = getCountryConfig(profile.country)
  const answers: Record<string, unknown> = {
    educationPsh: profile.educationPsh,
    cars: profile.cars,
    domesticHelp: profile.domesticHelp,
    householdSize: profile.householdSize,
    bedrooms: profile.bedrooms,
    ...(profile.scoringAnswersJson ?? {}),
  }
  const { points, level } = cfg.computeNse(answers)
  const segment = level
  // `score`/`quotaSegment` keep their CAM meaning (SCL-CAM score, Nivel 1-4) for CAM
  // leads; non-CAM leads (Ecuador) leave `score` null and use `nsePoints` instead.
  const isCam = cfg.nseLevels[0]?.startsWith('Nivel') ?? false

  await db
    .update(leads)
    .set({
      score: isCam ? points : null,
      quotaSegment: segment,
      updatedAt: new Date(),
    })
    .where(eq(leads.id, lead.id))
  await db
    .update(surveyProfiles)
    .set({ nsePoints: points })
    .where(eq(surveyProfiles.leadId, lead.id))
  console.info(
    JSON.stringify({
      event: 'nse_score_recorded',
      lead_id: lead.id,
      country: profile.country,
      points,
      level,
    }),
  )

  const quotaDecision = await checkQuotaAvailability({
    country: profile.country ?? '',
    nseRegion: profile.nseRegion ?? '',
    segment,
    age: profile.age,
    householdSize: profile.householdSize,
    isPregnant: profile.isPregnant,
    hasBabyUnder3: profile.hasBabyUnder3,
    leadId: lead.id,
  })
  if (!quotaDecision.qualifies) {
    // 'no_open_quota_period' distingue "el país no tiene periodo abierto" de "la cuota se agotó":
    // ambos terminan en el mismo leadStatus, y statusReason existe justamente para eso.
    const reason =
      quotaDecision.deniedReason === 'periodo_cerrado' ? 'no_open_quota_period' : 'survey_complete_no_quota'
    await transitionLead(lead.id, 'quota_exhausted', reason, correlationId)
    await sendText(to, EXIT_B)
    await sendText(to, EXIT_B_THANKS)
    return
  }

  await db
    .update(leads)
    .set({
      quotaMatchedDimension: quotaDecision.matchedDimension,
      quotaMatchedValue: quotaDecision.matchedValue,
      // El periodo (Q) contra cuya cuota calificó — es la única fuente del "conseguidos" por
      // periodo y el registro per-lead del corte (spec 018). Misma escritura, sin query extra.
      quotaPeriodId: quotaDecision.periodId,
      updatedAt: new Date(),
    })
    .where(eq(leads.id, lead.id))

  // Advance to Phase 2
  await transitionLead(lead.id, 'link_sent', 'survey_complete_quota_available', correlationId)
  // Phase 2 handler will be called by the router on next tick
  const { handlePhase2 } = await import('./phase-2')
  await handlePhase2(lead, correlationId)
}

// --- Helpers ---

async function sendOptIn(to: ChannelRecipient, retry?: boolean): Promise<void> {
  await sendInlineKeyboard(to, withRetryPrefix(OPT_IN_TEXT, retry), OPT_IN_BUTTONS)
}

async function sendD1(to: ChannelRecipient, text: string, retry?: boolean): Promise<void> {
  await sendInlineKeyboard(to, withRetryPrefix(text, retry), D1_BUTTONS)
}

async function sendReEngagementConsent(to: ChannelRecipient, retry?: boolean): Promise<void> {
  await sendInlineKeyboard(to, withRetryPrefix(REENGAGEMENT_CONSENT_TEXT, retry), REENGAGEMENT_CONSENT_BUTTONS)
}

async function sendD3(to: ChannelRecipient, retry?: boolean): Promise<void> {
  await sendInlineKeyboard(to, withRetryPrefix(D3_TEXT, retry), D3_BUTTONS)
}

// Re-export for callers that still import from phase-1
export { sendSurveyQuestion } from '../send-survey-question'
