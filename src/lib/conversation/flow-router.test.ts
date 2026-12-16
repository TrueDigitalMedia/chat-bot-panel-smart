import { describe, it, expect, vi, beforeEach } from 'vitest'

const {
  cancelPendingJobs,
  cancelPendingRecontact,
  scheduleRecontact,
  handlePhase1,
  handleOutOfFlow,
  handleAppDownloaded,
  isAppDownloadedCallback,
  handleCorrectionFlow,
  tryHandleCorrectionRequest,
  resetLeadConversation,
  sendText,
  sendInlineKeyboard,
  handleFichaHogarCorrectionFlow,
  tryHandleFichaHogarCorrectionRequest,
  handleFichaHogar,
  hasSentOutboundMessage,
  getLastOutboundMessage,
  sendRegistrationConfirmReminder,
  transitionLead,
  detectRegistrationRetryIntent,
  detectOptOutIntent,
  generateFreeTextReply,
  recordConsentEvent,
  reviveDeclinedLead,
  detectDeclineReversalIntent,
  reviveAbandonedLinkSent,
  isMissingPhoneForRegistration,
  handleMissingPhoneRecovery,
  hasOptedOut,
  detectOptOutReversalIntent,
  getLeadById,
} = vi.hoisted(() => ({
  cancelPendingJobs: vi.fn(),
  cancelPendingRecontact: vi.fn(),
  scheduleRecontact: vi.fn(),
  handlePhase1: vi.fn(),
  handleOutOfFlow: vi.fn(),
  handleAppDownloaded: vi.fn(),
  isAppDownloadedCallback: vi.fn(),
  handleCorrectionFlow: vi.fn(),
  tryHandleCorrectionRequest: vi.fn(),
  resetLeadConversation: vi.fn(),
  sendText: vi.fn(),
  sendInlineKeyboard: vi.fn(),
  handleFichaHogarCorrectionFlow: vi.fn(),
  tryHandleFichaHogarCorrectionRequest: vi.fn(),
  handleFichaHogar: vi.fn(),
  hasSentOutboundMessage: vi.fn(),
  getLastOutboundMessage: vi.fn(),
  sendRegistrationConfirmReminder: vi.fn(),
  transitionLead: vi.fn(),
  detectRegistrationRetryIntent: vi.fn(),
  detectOptOutIntent: vi.fn(),
  generateFreeTextReply: vi.fn(),
  recordConsentEvent: vi.fn(),
  reviveDeclinedLead: vi.fn(),
  detectDeclineReversalIntent: vi.fn().mockResolvedValue(false),
  reviveAbandonedLinkSent: vi.fn(),
  isMissingPhoneForRegistration: vi.fn().mockReturnValue(false),
  handleMissingPhoneRecovery: vi.fn(),
  hasOptedOut: vi.fn().mockReturnValue(false),
  detectOptOutReversalIntent: vi.fn().mockResolvedValue(false),
  // null so routeMessage's re-fetch-after-lock falls back to the exact `lead` object
  // each test passes in, instead of needing a real DB round trip.
  getLeadById: vi.fn().mockResolvedValue(null),
}))

vi.mock('@/lib/scheduler/re-engagement', () => ({ cancelPendingJobs, cancelPendingRecontact, scheduleRecontact }))
vi.mock('./phases/phase-1', () => ({ handlePhase1 }))
vi.mock('./faq-handler', () => ({ handleOutOfFlow }))
vi.mock('@/lib/onboarding/registration-choice', () => ({
  handleRegistrationChoice: vi.fn(),
  isRegistrationCallback: vi.fn().mockReturnValue(false),
  sendRegistrationConfirmReminder,
}))
vi.mock('@/lib/state-machine', () => ({ transitionLead }))
vi.mock('./detect-registration-retry', () => ({ detectRegistrationRetryIntent }))
vi.mock('./detect-opt-out', () => ({ detectOptOutIntent }))
vi.mock('./free-text-reply', () => ({ generateFreeTextReply }))
vi.mock('@/lib/onboarding/app-downloaded', () => ({ handleAppDownloaded, isAppDownloadedCallback }))
vi.mock('./reengage-choice', () => ({
  handleReengageChoice: vi.fn(),
  isReengageCallback: vi.fn().mockReturnValue(false),
  REENGAGE_CALLBACK_CONTINUE: 'reengage:continue',
  REENGAGE_CALLBACK_STOP: 'reengage:stop',
}))
vi.mock('./correction', () => ({ handleCorrectionFlow, tryHandleCorrectionRequest }))
vi.mock('@/lib/db/leads', () => ({
  resetLeadConversation,
  reviveDeclinedLead,
  recordConsentEvent,
  reviveAbandonedLinkSent,
  hasOptedOut,
  getLeadById,
}))
vi.mock('@/lib/concurrency/lead-lock', () => ({
  // No real lock/DB in unit tests — just run the turn.
  withLeadLock: (_leadId: string, fn: () => Promise<unknown>) => fn(),
}))
vi.mock('./detect-opt-out-reversal', () => ({ detectOptOutReversalIntent }))
vi.mock('./missing-phone-recovery', () => ({ isMissingPhoneForRegistration, handleMissingPhoneRecovery }))
vi.mock('@/lib/db/conversation-messages', () => ({ hasSentOutboundMessage, getLastOutboundMessage }))
vi.mock('@/lib/db/suppressions', () => ({ unsuppressRecipient: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/messaging/send', () => ({ sendText, sendInlineKeyboard }))
vi.mock('./exit-messages', () => ({
  supportRedirect: () => 'support redirect',
  agentHandoffReply: () => 'agent handoff',
  OPT_OUT_ACK_TEXT: 'opt-out ack',
  OPT_OUT_REENTRY_TEXT: 'opt-out reentry',
}))
vi.mock('./ficha-hogar-correction', () => ({
  handleFichaHogarCorrectionFlow,
  tryHandleFichaHogarCorrectionRequest,
}))
vi.mock('./phases/phase-4', () => ({ handleFichaHogar }))
vi.mock('./detect-decline-reversal', () => ({ detectDeclineReversalIntent }))
vi.mock('@/lib/geo/handle-confirm', () => ({ handleGeoConfirmCallback: vi.fn().mockResolvedValue(false) }))

import { routeMessage } from './flow-router'
import type { Lead } from '@/types/lead'
import type { ChannelInbound } from '@/types/channel'

function makeLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 'lead-1',
    leadStatus: 'incomplete',
    currentPhase: 1,
    d3IsShopper: false,
    ...overrides,
  } as unknown as Lead
}

function makeInbound(overrides: Partial<ChannelInbound> = {}): ChannelInbound {
  return { text: '', callbackData: undefined, ...overrides } as ChannelInbound
}

beforeEach(() => {
  vi.resetAllMocks()
  cancelPendingJobs.mockResolvedValue(undefined)
  cancelPendingRecontact.mockResolvedValue(undefined)
  scheduleRecontact.mockResolvedValue(undefined)
  handleCorrectionFlow.mockResolvedValue(false)
  tryHandleCorrectionRequest.mockResolvedValue(false)
  tryHandleFichaHogarCorrectionRequest.mockResolvedValue(false)
  isAppDownloadedCallback.mockReturnValue(false)
  isMissingPhoneForRegistration.mockReturnValue(false)
  hasSentOutboundMessage.mockResolvedValue(true)
  detectRegistrationRetryIntent.mockResolvedValue(false)
  detectOptOutIntent.mockResolvedValue(false)
  detectOptOutReversalIntent.mockResolvedValue(false)
  hasOptedOut.mockReturnValue(false)
  generateFreeTextReply.mockResolvedValue({ intent: 'needs_reply', reply: 'support redirect' })
  getLastOutboundMessage.mockResolvedValue(null)
  transitionLead.mockResolvedValue(undefined)
})

describe('routeMessage — Ecuador/México survey button callbacks route to phase-1 (spec 014/015)', () => {
  it.each([
    'conflictOfInterest:false',
    'conflictOfInterest:true',
    'healthInsurancePsh:Sí',
    'monthlyIncome:Menos de 400',
    'dwellingFinishes:Ladrillo',
    'floorMaterial:Cerámica',
    'vehicleCount:0',
    'occupationPsh:Profesional',
    'internetAccess:Internet Hogar contratado (Fibra Op)',
    'educationHoh:Universidad',
    'fullBathrooms:2 o más',
    'homeInternet:Sí tiene',
    'workers14Plus:1',
  ])('%s → handlePhase1, not the AI out-of-flow handler', async (callbackData) => {
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })
    await routeMessage(lead, makeInbound({ callbackData }), 'corr-1')
    expect(handlePhase1).toHaveBeenCalledWith(lead, '', callbackData, 'corr-1')
    expect(handleOutOfFlow).not.toHaveBeenCalled()
  })
})

describe('routeMessage — recontact scheduling', () => {
  it('phase-1 turn: cancels any stray recontact job up front, then schedules exactly once after dispatching', async () => {
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'Guatemala' }), 'corr-1')

    expect(cancelPendingRecontact).toHaveBeenCalledWith('lead-1')
    expect(handlePhase1).toHaveBeenCalledWith(lead, 'Guatemala', undefined, 'corr-1')
    expect(scheduleRecontact).toHaveBeenCalledTimes(1)
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
  })

  it('phase-1 turn: also schedules recontact when the correction menu callback is handled', async () => {
    handleCorrectionFlow.mockResolvedValue(true)
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    // No callbackData here — a truthy one would also exercise the (unmocked in this
    // file) handle-confirm geo-callback branch ahead of handleCorrectionFlow, which
    // isn't what this test is about.
    await routeMessage(lead, makeInbound({ text: '' }), 'corr-1')

    expect(handleCorrectionFlow).toHaveBeenCalledWith(lead, '', undefined)
    expect(handlePhase1).not.toHaveBeenCalled()
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
  })

  it('phase-1 turn: also schedules recontact when a correction request is detected', async () => {
    tryHandleCorrectionRequest.mockResolvedValue(true)
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'quiero corregir mi email' }), 'corr-1')

    expect(tryHandleCorrectionRequest).toHaveBeenCalledWith(lead, 'quiero corregir mi email', 'corr-1', '', {
      useAIFallback: false,
    })
    expect(handlePhase1).not.toHaveBeenCalled()
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
  })

  it('link_sent branch (no app-downloaded tap): schedules recontact after the fallback message', async () => {
    const lead = makeLead({ leadStatus: 'link_sent', currentPhase: 2 })

    // Not "hola"/"reiniciar"/etc — those match isRestartRequest and short-circuit before
    // this branch is ever reached.
    await routeMessage(lead, makeInbound({ text: 'aún no la he descargado' }), 'corr-1')

    expect(sendText).toHaveBeenCalled()
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
    expect(handleAppDownloaded).not.toHaveBeenCalled()
  })

  it('link_sent branch with an app-downloaded tap: delegates entirely, does not schedule recontact itself', async () => {
    isAppDownloadedCallback.mockReturnValue(true)
    const lead = makeLead({ leadStatus: 'link_sent', currentPhase: 2 })

    await routeMessage(lead, makeInbound({ callbackData: 'app_downloaded' }), 'corr-1')

    expect(handleAppDownloaded).toHaveBeenCalledWith(lead, 'corr-1')
    expect(scheduleRecontact).not.toHaveBeenCalled()
  })

  it('link_sent branch: a plain "Ok" right after the reminder was already sent gets no reply at all (the reported loop)', async () => {
    getLastOutboundMessage.mockResolvedValue({
      body: 'Aún no hemos podido confirmar tu código de registro...',
      meta: { closing: true },
    })
    const lead = makeLead({ leadStatus: 'link_sent', currentPhase: 2 })

    await routeMessage(lead, makeInbound({ text: 'Ok' }), 'corr-1')

    expect(sendText).not.toHaveBeenCalled()
    // Still re-arms the recontact timer — silence here isn't the same as ending the flow.
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
  })

  it('link_sent branch: the first reminder still goes out tagged closing, so a follow-up "Ok" can be suppressed', async () => {
    getLastOutboundMessage.mockResolvedValue(null)
    const lead = makeLead({ leadStatus: 'link_sent', currentPhase: 2 })

    await routeMessage(lead, makeInbound({ text: 'aún no la he descargado' }), 'corr-1')

    expect(sendText).toHaveBeenCalledWith(lead, expect.stringContaining('Aún no hemos podido confirmar'), {
      closing: true,
    })
  })

  it('code_delivered_registered branch (normal Ficha Hogar turn): schedules recontact after handleFichaHogar', async () => {
    handleFichaHogarCorrectionFlow.mockResolvedValue(false)
    tryHandleFichaHogarCorrectionRequest.mockResolvedValue(false)
    const lead = makeLead({ leadStatus: 'code_delivered_registered', currentPhase: 4 })

    await routeMessage(lead, makeInbound({ text: 'sí' }), 'corr-1')

    expect(handleFichaHogar).toHaveBeenCalledWith(lead, 'sí', undefined, 'corr-1')
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
  })

  it('code_delivered_registered branch: also schedules recontact when a correction menu is shown instead', async () => {
    handleFichaHogarCorrectionFlow.mockResolvedValue(false)
    tryHandleFichaHogarCorrectionRequest.mockResolvedValue(true)
    const lead = makeLead({ leadStatus: 'code_delivered_registered', currentPhase: 4 })

    await routeMessage(lead, makeInbound({ text: 'quiero corregir' }), 'corr-1')

    expect(tryHandleFichaHogarCorrectionRequest).toHaveBeenCalledWith(lead, 'quiero corregir', 'corr-1', '', {
      useAIFallback: false,
    })
    expect(handleFichaHogar).not.toHaveBeenCalled()
    expect(scheduleRecontact).toHaveBeenCalledWith('lead-1', 'corr-1')
  })

  it('restart request: cancels both the phase-scoped and the action-scoped recontact schedule', async () => {
    const lead = makeLead({ leadStatus: 'not_qualified', currentPhase: 1 })
    resetLeadConversation.mockResolvedValue(lead)

    await routeMessage(lead, makeInbound({ text: 'hola' }), 'corr-1')

    expect(cancelPendingJobs).toHaveBeenCalledWith('lead-1', 1)
    expect(cancelPendingRecontact).toHaveBeenCalledWith('lead-1')
  })

  it('a brand new lead\'s first "hola" is not treated as a restart — the bot never spoke to them yet', async () => {
    hasSentOutboundMessage.mockResolvedValue(false)
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'hola' }), 'corr-1')

    expect(resetLeadConversation).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
    expect(handlePhase1).toHaveBeenCalledWith(lead, 'hola', undefined, 'corr-1')
  })
})

describe('routeMessage — mistaken decline followed by an accept tap', () => {
  it('d1:accept right after a d1 decline revives the lead and replays the tap, without the AI reversal check', async () => {
    const lead = makeLead({ leadStatus: 'not_qualified', currentPhase: 1, d1Accepted: false })
    const revived = { ...lead, leadStatus: 'incomplete' }
    reviveDeclinedLead.mockResolvedValue(revived)

    await routeMessage(lead, makeInbound({ callbackData: 'd1:accept' }), 'corr-1')

    expect(detectDeclineReversalIntent).not.toHaveBeenCalled()
    expect(reviveDeclinedLead).toHaveBeenCalledWith(lead)
    expect(handlePhase1).toHaveBeenCalledWith(revived, '', 'd1:accept', 'corr-1')
  })

  it('d3:yes right after a d3 decline (quota_exhausted) also revives and replays the tap', async () => {
    const lead = makeLead({ leadStatus: 'quota_exhausted', currentPhase: 1, d3IsShopper: false })
    const revived = { ...lead, leadStatus: 'incomplete', d3IsShopper: null }
    reviveDeclinedLead.mockResolvedValue(revived)

    await routeMessage(lead, makeInbound({ callbackData: 'd3:yes' }), 'corr-1')

    expect(reviveDeclinedLead).toHaveBeenCalledWith(lead)
    expect(handlePhase1).toHaveBeenCalledWith(revived, '', 'd3:yes', 'corr-1')
  })

  it('an unrelated callback after a decline does not revive — falls through to the support/AI redirect', async () => {
    const lead = makeLead({ leadStatus: 'not_qualified', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ callbackData: 'correct:age' }), 'corr-1')

    expect(reviveDeclinedLead).not.toHaveBeenCalled()
    expect(handlePhase1).not.toHaveBeenCalled()
  })
})

describe('routeMessage — missing-phone recovery routing', () => {
  it('delegates to handleMissingPhoneRecovery and stops, for any turn from an eligible lead', async () => {
    isMissingPhoneForRegistration.mockReturnValue(true)
    const lead = makeLead({ leadStatus: 'abandono', currentPhase: 2, statusReason: 'tdm_registration_request_timeout' })

    await routeMessage(lead, makeInbound({ text: '¿cuál es mi código?' }), 'corr-1')

    expect(isMissingPhoneForRegistration).toHaveBeenCalledWith(lead)
    expect(handleMissingPhoneRecovery).toHaveBeenCalledWith(lead, '¿cuál es mi código?', 'corr-1')
    expect(handleAppDownloaded).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
  })

  it('a non-eligible lead falls through to the normal routing untouched', async () => {
    isMissingPhoneForRegistration.mockReturnValue(false)
    const lead = makeLead({ leadStatus: 'abandono', currentPhase: 2, statusReason: 'tdm_registration_request_timeout' })

    await routeMessage(lead, makeInbound({ text: '¿cuál es mi código?' }), 'corr-1')

    expect(handleMissingPhoneRecovery).not.toHaveBeenCalled()
  })
})

describe('routeMessage — late "Ya la descargué" tap after a link_sent -> abandono TDM timeout', () => {
  it('revives to link_sent and retries the registration code request instead of the generic abandono message', async () => {
    isAppDownloadedCallback.mockReturnValue(true)
    const lead = makeLead({ leadStatus: 'abandono', currentPhase: 2, statusReason: 'tdm_registration_request_timeout' })
    const revived = { ...lead, leadStatus: 'link_sent' }
    reviveAbandonedLinkSent.mockResolvedValue(revived)

    await routeMessage(lead, makeInbound({ callbackData: 'app_downloaded' }), 'corr-1')

    expect(reviveAbandonedLinkSent).toHaveBeenCalledWith(lead)
    expect(handleAppDownloaded).toHaveBeenCalledWith(revived, 'corr-1')
    expect(sendText).not.toHaveBeenCalled()
  })

  it('an abandono not caused by the TDM timeout (e.g. a real opt-out) is not revived by an app-downloaded tap', async () => {
    isAppDownloadedCallback.mockReturnValue(true)
    const lead = makeLead({ leadStatus: 'abandono', currentPhase: 2, statusReason: 'user_freetext_opt_out' })
    reviveAbandonedLinkSent.mockResolvedValue(null)

    await routeMessage(lead, makeInbound({ callbackData: 'app_downloaded' }), 'corr-1')

    expect(handleAppDownloaded).not.toHaveBeenCalled()
  })
})

describe('routeMessage — static status reminders stop repeating once acknowledged', () => {
  it('waiting_for_code: a plain "Ok" after the reminder was already sent gets no reply', async () => {
    getLastOutboundMessage.mockResolvedValue({ body: 'reminder', meta: { closing: true } })
    const lead = makeLead({ leadStatus: 'waiting_for_code' })

    await routeMessage(lead, makeInbound({ text: 'ok' }), 'corr-1')

    expect(sendRegistrationConfirmReminder).not.toHaveBeenCalled()
  })

  it('waiting_for_code: the reminder is tagged closing so a later "Ok" can be suppressed', async () => {
    getLastOutboundMessage.mockResolvedValue(null)
    const lead = makeLead({ leadStatus: 'waiting_for_code' })

    await routeMessage(lead, makeInbound({ text: 'algo' }), 'corr-1')

    expect(sendRegistrationConfirmReminder).toHaveBeenCalledWith(lead, { closing: true })
  })

  it('code_delivered_no_response: a plain "Ok" after the support redirect was already sent gets no reply', async () => {
    getLastOutboundMessage.mockResolvedValue({ body: 'support redirect', meta: { closing: true } })
    const lead = makeLead({ leadStatus: 'code_delivered_no_response' })

    await routeMessage(lead, makeInbound({ text: 'gracias' }), 'corr-1')

    expect(sendText).not.toHaveBeenCalled()
  })

  it('code_delivered_no_response: the support redirect is tagged closing', async () => {
    getLastOutboundMessage.mockResolvedValue(null)
    const lead = makeLead({ leadStatus: 'code_delivered_no_response' })

    await routeMessage(lead, makeInbound({ text: 'algo' }), 'corr-1')

    expect(sendText).toHaveBeenCalledWith(lead, 'support redirect', { closing: true })
  })
})

describe('routeMessage — declined registration (code_delivered_not_registered)', () => {
  it('a mistaken "No pude registrarme" tap is reversed when the user still sounds mid-registration', async () => {
    detectRegistrationRetryIntent.mockResolvedValue(true)
    const lead = makeLead({
      leadStatus: 'code_delivered_not_registered',
      statusReason: 'registration_user_decline',
    })

    await routeMessage(lead, makeInbound({ text: 'me pide una contraseña' }), 'corr-1')

    expect(detectRegistrationRetryIntent).toHaveBeenCalledWith('me pide una contraseña', {
      leadId: 'lead-1',
      correlationId: 'corr-1',
    })
    expect(transitionLead).toHaveBeenCalledWith(
      'lead-1',
      'waiting_for_code',
      'registration_decline_reversed',
      'corr-1',
    )
    expect(sendRegistrationConfirmReminder).toHaveBeenCalledWith(lead)
    expect(handleOutOfFlow).not.toHaveBeenCalled()
  })

  it('unrelated free text after a decline gets the plain support redirect, not the FAQ engine', async () => {
    const lead = makeLead({
      leadStatus: 'code_delivered_not_registered',
      statusReason: 'registration_user_decline',
    })

    // Not "hola"/"reiniciar"/etc — those match isRestartRequest and short-circuit
    // before this branch is ever reached (same caveat as the link_sent test above).
    await routeMessage(lead, makeInbound({ text: '¿cuánto tarda esto?' }), 'corr-1')

    expect(detectRegistrationRetryIntent).toHaveBeenCalled()
    expect(transitionLead).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'support redirect', { closing: true })
    expect(handleOutOfFlow).not.toHaveBeenCalled()
  })

  it('a real TDM webhook failure never attempts the AI reversal check', async () => {
    const lead = makeLead({
      leadStatus: 'code_delivered_not_registered',
      statusReason: 'registration_mock_webhook_failure',
    })

    await routeMessage(lead, makeInbound({ text: 'me pide una contraseña' }), 'corr-1')

    expect(detectRegistrationRetryIntent).not.toHaveBeenCalled()
    expect(transitionLead).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'support redirect', { closing: true })
  })
})

describe('routeMessage — free-text opt-out', () => {
  it('cancels pending jobs, transitions to abandono, and confirms — without dispatching to any phase handler', async () => {
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'Ya no me escriban más por favor' }), 'corr-1')

    expect(cancelPendingJobs).toHaveBeenCalledWith('lead-1', 1)
    expect(cancelPendingRecontact).toHaveBeenCalledWith('lead-1')
    expect(transitionLead).toHaveBeenCalledWith('lead-1', 'abandono', 'user_freetext_opt_out', 'corr-1')
    expect(sendText).toHaveBeenCalledWith(
      lead,
      expect.stringContaining('No te seguiremos contactando'),
      { bypassSuppression: true },
    )
    expect(handlePhase1).not.toHaveBeenCalled()
    expect(scheduleRecontact).not.toHaveBeenCalled()
  })

  it('maps code_delivered_no_response to code_delivered_not_registered instead of abandono (invalid transition otherwise)', async () => {
    const lead = makeLead({ leadStatus: 'code_delivered_no_response', currentPhase: 2 })

    await routeMessage(lead, makeInbound({ text: 'no quiero que me contacten más' }), 'corr-1')

    expect(transitionLead).toHaveBeenCalledWith(
      'lead-1',
      'code_delivered_not_registered',
      'user_freetext_opt_out',
      'corr-1',
    )
  })

  it('does not misfire on a bare "no" — a legitimate yes/no survey answer', async () => {
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'no' }), 'corr-1')

    expect(transitionLead).not.toHaveBeenCalled()
    expect(handlePhase1).toHaveBeenCalledWith(lead, 'no', undefined, 'corr-1')
  })

  it('is not re-triggered from an already-terminal state with no opt-out reason (falls through to the generic support redirect)', async () => {
    const lead = makeLead({ leadStatus: 'abandono', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'ya no me escriban' }), 'corr-1')

    expect(transitionLead).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'support redirect', { closing: true })
  })

  it('atypical phrasing that the regex misses but the AI check confirms still opts the lead out', async () => {
    detectOptOutIntent.mockResolvedValue(true)
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'me tienen asfixiada con tantos mensajes, ya paren' }), 'corr-1')

    expect(detectOptOutIntent).toHaveBeenCalledWith(
      'me tienen asfixiada con tantos mensajes, ya paren',
      { leadId: 'lead-1', correlationId: 'corr-1' },
    )
    expect(cancelPendingJobs).toHaveBeenCalledWith('lead-1', 1)
    expect(transitionLead).toHaveBeenCalledWith('lead-1', 'abandono', 'user_freetext_opt_out', 'corr-1')
    expect(handlePhase1).not.toHaveBeenCalled()
  })

  it('a message that only coincidentally matches the AI pre-filter keywords is not opted out when the AI says no', async () => {
    detectOptOutIntent.mockResolvedValue(false)
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'mi email es contacto@empresa.com' }), 'corr-1')

    expect(detectOptOutIntent).toHaveBeenCalled()
    expect(transitionLead).not.toHaveBeenCalled()
    expect(handlePhase1).toHaveBeenCalledWith(lead, 'mi email es contacto@empresa.com', undefined, 'corr-1')
  })

  it('routes an email domain-suggestion tap to phase 1 as a button answer', async () => {
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ callbackData: 'email:juanperez@gmail.com' }), 'corr-1')

    expect(handlePhase1).toHaveBeenCalledWith(lead, '', 'email:juanperez@gmail.com', 'corr-1')
  })

  it('never spends an AI call on ordinary text with no opt-out-adjacent keywords', async () => {
    const lead = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'Guatemala' }), 'corr-1')

    expect(detectOptOutIntent).not.toHaveBeenCalled()
    expect(transitionLead).not.toHaveBeenCalled()
  })
})

describe('routeMessage — lead who has already opted out keeps writing', () => {
  beforeEach(() => {
    hasOptedOut.mockReturnValue(true)
  })

  it('sends the fixed opt-out acknowledgment once, never an AI-generated reply', async () => {
    const lead = makeLead({ leadStatus: 'abandono', statusReason: 'user_freetext_opt_out', currentPhase: 1 })
    getLastOutboundMessage.mockResolvedValue(null)

    await routeMessage(lead, makeInbound({ text: 'hola? por qué no me responden' }), 'corr-1')

    expect(sendText).toHaveBeenCalledWith(lead, 'opt-out ack', { closing: true, optOutAck: true })
    expect(generateFreeTextReply).not.toHaveBeenCalled()
    expect(transitionLead).not.toHaveBeenCalled()
  })

  it('stays silent on the next message once the fixed acknowledgment was already the last thing sent', async () => {
    const lead = makeLead({ leadStatus: 'abandono', statusReason: 'user_freetext_opt_out', currentPhase: 1 })
    getLastOutboundMessage.mockResolvedValue({ meta: { optOutAck: true } })

    await routeMessage(lead, makeInbound({ text: 'sigo esperando' }), 'corr-1')

    expect(sendText).not.toHaveBeenCalled()
  })

  it('an explicit "quiero volver" re-entry restarts the flow and re-consents', async () => {
    detectOptOutReversalIntent.mockResolvedValue(true)
    const fresh = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })
    resetLeadConversation.mockResolvedValue(fresh)
    const lead = makeLead({ leadStatus: 'abandono', statusReason: 'user_freetext_opt_out', currentPhase: 1, channel: 'whatsapp' })

    await routeMessage(lead, makeInbound({ text: 'cambié de opinión, sí quiero participar' }), 'corr-1')

    expect(resetLeadConversation).toHaveBeenCalledWith('lead-1')
    expect(recordConsentEvent).toHaveBeenCalledWith('lead-1', 'opt_out', 'whatsapp', true, 'opt-out reentry', 'cambié de opinión, sí quiero participar')
    expect(sendText).toHaveBeenCalledWith(fresh, 'opt-out reentry')
    expect(handlePhase1).toHaveBeenCalledWith(fresh, '', undefined, 'corr-1')
  })

  it('a complaint (not a re-entry request) just gets the fixed acknowledgment, no restart', async () => {
    detectOptOutReversalIntent.mockResolvedValue(false)
    getLastOutboundMessage.mockResolvedValue(null)
    const lead = makeLead({ leadStatus: 'abandono', statusReason: 'user_freetext_opt_out', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'esto estuvo muy mal, quiero seguir quejándome' }), 'corr-1')

    expect(resetLeadConversation).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'opt-out ack', { closing: true, optOutAck: true })
  })

  // Regression — audit 2026-09-16 §3: the restart branch ran ahead of this one and
  // isRestartRequest counts a bare "hola" as a restart, so an opted-out lead saying hello
  // got the entire onboarding replayed (greeting, T&C, contact permission) with no
  // re-consent. Real case: +57 301 776 9002, opted out 2026-08-24, restarted twice on
  // 2026-09-14 after writing "Hola".
  it('a bare "hola" from an opted-out lead never restarts the flow — saying hello is not consent', async () => {
    getLastOutboundMessage.mockResolvedValue(null)
    const lead = makeLead({ leadStatus: 'incomplete', statusReason: 'user_freetext_opt_out', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'Hola' }), 'corr-1')

    expect(resetLeadConversation).not.toHaveBeenCalled()
    expect(handlePhase1).not.toHaveBeenCalled()
    expect(detectOptOutReversalIntent).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'opt-out ack', { closing: true, optOutAck: true })
  })

  it('a second "hola" after the ack gets silence, not another restart', async () => {
    getLastOutboundMessage.mockResolvedValue({ meta: { optOutAck: true } })
    const lead = makeLead({ leadStatus: 'incomplete', statusReason: 'user_freetext_opt_out', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'hola' }), 'corr-1')

    expect(sendText).not.toHaveBeenCalled()
    expect(resetLeadConversation).not.toHaveBeenCalled()
  })

  it('an explicit "reiniciar" is a re-entry candidate, but still gated by the AI confirmation', async () => {
    detectOptOutReversalIntent.mockResolvedValue(false)
    getLastOutboundMessage.mockResolvedValue(null)
    const lead = makeLead({ leadStatus: 'incomplete', statusReason: 'user_freetext_opt_out', currentPhase: 1 })

    await routeMessage(lead, makeInbound({ text: 'reiniciar' }), 'corr-1')

    expect(detectOptOutReversalIntent).toHaveBeenCalled()
    expect(resetLeadConversation).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'opt-out ack', { closing: true, optOutAck: true })
  })

  it('an explicit "reiniciar" the AI confirms goes through the consented re-entry path', async () => {
    detectOptOutReversalIntent.mockResolvedValue(true)
    const fresh = makeLead({ leadStatus: 'incomplete', currentPhase: 1 })
    resetLeadConversation.mockResolvedValue(fresh)
    const lead = makeLead({
      leadStatus: 'incomplete',
      statusReason: 'user_freetext_opt_out',
      currentPhase: 1,
      channel: 'whatsapp',
    })

    await routeMessage(lead, makeInbound({ text: 'empezar de nuevo' }), 'corr-1')

    expect(recordConsentEvent).toHaveBeenCalledWith(
      'lead-1',
      'opt_out',
      'whatsapp',
      true,
      'opt-out reentry',
      'empezar de nuevo',
    )
    expect(sendText).toHaveBeenCalledWith(fresh, 'opt-out reentry')
    expect(sendText).not.toHaveBeenCalledWith(fresh, '¡Listo! Empezamos de nuevo 🚀')
  })

  it('treats a re-engagement decline reason the same as a free-text opt-out', async () => {
    const lead = makeLead({ leadStatus: 'abandono', statusReason: 're_engagement_declined_2nd_attempt', currentPhase: 1 })
    getLastOutboundMessage.mockResolvedValue(null)

    await routeMessage(lead, makeInbound({ text: 'ok y ahora qué' }), 'corr-1')

    expect(sendText).toHaveBeenCalledWith(lead, 'opt-out ack', { closing: true, optOutAck: true })
    expect(generateFreeTextReply).not.toHaveBeenCalled()
  })
})

describe('routeMessage — declined lead follow-up replies (AI, not the static canned message)', () => {
  it('code_delivered_not_registered: sends the AI-generated reply instead of the static supportRedirect() text', async () => {
    generateFreeTextReply.mockResolvedValue({
      intent: 'needs_reply',
      reply: 'Gracias por contarme — igual no podemos continuar con tu registro esta vez 🙏',
    })
    const lead = makeLead({
      leadStatus: 'code_delivered_not_registered',
      statusReason: 'registration_mock_webhook_failure',
    })

    await routeMessage(lead, makeInbound({ text: '¿por qué ya no puedo seguir?' }), 'corr-1')

    expect(generateFreeTextReply).toHaveBeenCalledWith('lead-1', '¿por qué ya no puedo seguir?', 'corr-1', {
      leadStatus: 'code_delivered_not_registered',
      isDeclined: true,
    })
    expect(sendText).toHaveBeenCalledWith(
      lead,
      'Gracias por contarme — igual no podemos continuar con tu registro esta vez 🙏',
      { closing: true },
    )
  })

  it('generic terminal fallback (e.g. ficha_hogar_descartado): also uses the AI-generated reply', async () => {
    generateFreeTextReply.mockResolvedValue({ intent: 'needs_reply', reply: 'Entendido, gracias por avisarme 🙏' })
    const lead = makeLead({ leadStatus: 'ficha_hogar_descartado' })

    await routeMessage(lead, makeInbound({ text: 'algo distinto que no calza con nada' }), 'corr-1')

    expect(generateFreeTextReply).toHaveBeenCalledWith('lead-1', 'algo distinto que no calza con nada', 'corr-1', {
      leadStatus: 'ficha_hogar_descartado',
      isDeclined: true,
    })
    expect(sendText).toHaveBeenCalledWith(lead, 'Entendido, gracias por avisarme 🙏', { closing: true })
  })

  it('a bare button tap with no text still falls back to the static supportRedirect() — nothing for the AI to react to', async () => {
    const lead = makeLead({
      leadStatus: 'code_delivered_not_registered',
      statusReason: 'registration_mock_webhook_failure',
    })

    await routeMessage(lead, makeInbound({ text: '', callbackData: 'some:unhandled' }), 'corr-1')

    expect(generateFreeTextReply).not.toHaveBeenCalled()
    expect(sendText).toHaveBeenCalledWith(lead, 'support redirect')
  })

  it('a plain "ok" right after a closing reply gets no response at all — cheap regex fast path, no AI call', async () => {
    getLastOutboundMessage.mockResolvedValue({ body: 'Entendido, gracias 🙏', meta: { closing: true } })
    const lead = makeLead({ leadStatus: 'ficha_hogar_descartado' })

    await routeMessage(lead, makeInbound({ text: 'ok' }), 'corr-1')

    expect(generateFreeTextReply).not.toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
  })

  it('the AI itself can recognize a closed-out exchange (no meta flag involved) and stays silent', async () => {
    generateFreeTextReply.mockResolvedValue({ intent: 'acknowledgment', reply: null })
    const lead = makeLead({ leadStatus: 'ficha_hogar_descartado' })

    await routeMessage(lead, makeInbound({ text: 'listo, entendido' }), 'corr-1')

    expect(generateFreeTextReply).toHaveBeenCalled()
    expect(sendText).not.toHaveBeenCalled()
  })

  it('registration_status_check closes the conversation: sends the reply, does not schedule recontact, and blocks future re-engagement via the existing mechanism', async () => {
    generateFreeTextReply.mockResolvedValue({
      intent: 'registration_status_check',
      reply: 'Gracias por tu tiempo, seguimos en contacto 🙏',
    })
    const lead = makeLead({ leadStatus: 'code_delivered_not_registered', statusReason: 'registration_user_decline' })

    await routeMessage(lead, makeInbound({ text: '¿ya quedé registrado?' }), 'corr-1')

    expect(sendText).toHaveBeenCalledWith(lead, 'Gracias por tu tiempo, seguimos en contacto 🙏', { closing: true })
    expect(transitionLead).toHaveBeenCalledWith(
      'lead-1',
      'abandono',
      'user_confirmed_registration_closed',
      'corr-1',
    )
    expect(scheduleRecontact).not.toHaveBeenCalled()
  })
})
