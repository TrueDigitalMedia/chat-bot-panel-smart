import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  sendText: vi.fn(async () => undefined),
  transitionLead: vi.fn(async () => undefined),
  cancelPendingRecontact: vi.fn(async () => undefined),
  routeMessageLocked: vi.fn(async () => undefined),
  reviveIdleAbandonedPhase1: vi.fn(),
  markIdleAbandonedPhase1Declined: vi.fn(),
}))

vi.mock('@/lib/messaging/send', () => ({ sendText: mocks.sendText }))
vi.mock('@/lib/state-machine', () => ({ transitionLead: mocks.transitionLead }))
vi.mock('@/lib/scheduler/re-engagement', () => ({ cancelPendingRecontact: mocks.cancelPendingRecontact }))
vi.mock('./flow-router', () => ({ routeMessageLocked: mocks.routeMessageLocked }))
vi.mock('@/lib/db/leads', () => ({
  reviveIdleAbandonedPhase1: mocks.reviveIdleAbandonedPhase1,
  markIdleAbandonedPhase1Declined: mocks.markIdleAbandonedPhase1Declined,
}))
vi.mock('./exit-messages', () => ({ supportRedirect: () => 'SUPPORT_REDIRECT' }))

import { handleReengageChoice, REENGAGE_CALLBACK_CONTINUE, REENGAGE_CALLBACK_STOP } from './reengage-choice'
import type { Lead } from '@/types/lead'

function lead(overrides: Partial<Lead>): Lead {
  return {
    id: 'lead-1',
    channel: 'whatsapp',
    channelUserId: '+5215550000000',
    phoneNumber: '+5215550000000',
    leadStatus: 'incomplete',
    statusReason: null,
    currentPhase: 1,
    reEngagementCount: 1,
    ...overrides,
  } as Lead
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.reviveIdleAbandonedPhase1.mockResolvedValue(null)
  mocks.markIdleAbandonedPhase1Declined.mockResolvedValue(false)
})

describe('handleReengageChoice — Continuar', () => {
  it('revives a silently abandoned phase-1 lead and resumes its pending question', async () => {
    const abandoned = lead({ leadStatus: 'abandono', statusReason: 'idle_no_recontact' })
    const revived = lead({ leadStatus: 'incomplete', statusReason: null })
    mocks.reviveIdleAbandonedPhase1.mockResolvedValue(revived)

    await handleReengageChoice(abandoned, REENGAGE_CALLBACK_CONTINUE, 'corr')

    expect(mocks.sendText).toHaveBeenCalledWith(revived, '¡Genial! Sigamos donde lo dejamos 👉')
    expect(mocks.sendText).not.toHaveBeenCalledWith(expect.anything(), 'SUPPORT_REDIRECT')
    expect(mocks.routeMessageLocked).toHaveBeenCalledWith(
      revived,
      expect.objectContaining({ text: '', callbackData: undefined }),
      'corr',
    )
  })

  it('still resumes an incomplete lead (revive not applicable)', async () => {
    const active = lead({})
    await handleReengageChoice(active, REENGAGE_CALLBACK_CONTINUE, 'corr')
    expect(mocks.routeMessageLocked).toHaveBeenCalledWith(active, expect.anything(), 'corr')
  })

  it('keeps the support redirect for a terminal lead that cannot be revived (e.g. opted out)', async () => {
    const optedOut = lead({ leadStatus: 'abandono', statusReason: 'user_freetext_opt_out' })
    await handleReengageChoice(optedOut, REENGAGE_CALLBACK_CONTINUE, 'corr')
    expect(mocks.sendText).toHaveBeenCalledWith(optedOut, 'SUPPORT_REDIRECT')
    expect(mocks.routeMessageLocked).not.toHaveBeenCalled()
  })
})

describe('handleReengageChoice — No, gracias', () => {
  it('records a silently abandoned lead as declined and confirms, without a transition', async () => {
    const abandoned = lead({ leadStatus: 'abandono', statusReason: 'idle_no_recontact' })
    mocks.markIdleAbandonedPhase1Declined.mockResolvedValue(true)

    await handleReengageChoice(abandoned, REENGAGE_CALLBACK_STOP, 'corr')

    expect(mocks.cancelPendingRecontact).toHaveBeenCalledWith('lead-1')
    expect(mocks.transitionLead).not.toHaveBeenCalled()
    expect(mocks.sendText).toHaveBeenCalledWith(
      abandoned,
      expect.stringContaining('No te seguiremos contactando'),
      { bypassSuppression: true },
    )
  })

  it('still transitions an incomplete lead to abandono with the attempt reason', async () => {
    const active = lead({ reEngagementCount: 1 })
    await handleReengageChoice(active, REENGAGE_CALLBACK_STOP, 'corr')
    expect(mocks.transitionLead).toHaveBeenCalledWith('lead-1', 'abandono', 're_engagement_declined_1st_attempt', 'corr')
  })
})
