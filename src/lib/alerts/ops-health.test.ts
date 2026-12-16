import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/db/client', () => ({ db: {} }))
vi.mock('@/lib/env', () => ({ env: { OPENAI_API_KEY: 'test-key' } }))
vi.mock('@/lib/whatsapp/send', () => ({
  WHATSAPP_SEND_CALL_TYPE: 'whatsapp_send',
  WHATSAPP_OPT_OUT_ERROR_PREFIX: 'opt_out',
}))

import { evaluateOpsHealth, findMissingModels, type OpsSignals } from './ops-health'

// 18:00 UTC — inside the active hours (13→03 UTC).
const DAYTIME = new Date('2026-12-16T18:00:00Z')
// 07:00 UTC — the overnight lull, outside the active hours.
const NIGHT = new Date('2026-12-16T07:00:00Z')

function healthy(overrides: Partial<OpsSignals> = {}): OpsSignals {
  return {
    now: DAYTIME,
    aiCalls: 300,
    aiErrors: 0,
    aiRetiredModelError: null,
    missingModels: [],
    waOutbound: 200,
    waFailures: 0,
    waFailureSample: null,
    lastInboundAt: new Date(DAYTIME.getTime() - 5 * 60000),
    ...overrides,
  }
}

const keys = (s: OpsSignals) => evaluateOpsHealth(s).map((a) => a.key)

describe('evaluateOpsHealth', () => {
  it('stays quiet on a healthy window', () => {
    expect(keys(healthy())).toEqual([])
  })

  it('reproduces 2026-12-12 18:00 UTC (334 of 342 calls failed on a retired model)', () => {
    const alerts = evaluateOpsHealth(
      healthy({
        aiCalls: 342,
        aiErrors: 334,
        aiRetiredModelError: 'AI_APICallError: The model `gpt-5-mini` has been deprecated, learn more here',
      }),
    )
    expect(alerts.map((a) => a.key)).toEqual(['ai_model_retired', 'ai_error_rate'])
    expect(alerts[0].message).toContain('gpt-5-mini')
    expect(alerts[1].message).toContain('334 de 342')
  })

  it('flags a retired model even with no traffic, from the direct OpenAI check', () => {
    const alerts = evaluateOpsHealth(healthy({ aiCalls: 0, missingModels: ['gpt-6-luna'] }))
    expect(alerts.map((a) => a.key)).toEqual(['ai_model_retired'])
    expect(alerts[0].message).toContain('gpt-6-luna')
  })

  it('needs both enough calls and a high enough error rate', () => {
    expect(keys(healthy({ aiCalls: 10, aiErrors: 10 }))).toEqual([]) // too few calls
    expect(keys(healthy({ aiCalls: 300, aiErrors: 30 }))).toEqual([]) // 10%
    expect(keys(healthy({ aiCalls: 300, aiErrors: 60 }))).toEqual(['ai_error_rate']) // 20%
  })

  it('alerts on WhatsApp send failures above the threshold', () => {
    expect(keys(healthy({ waOutbound: 200, waFailures: 5 }))).toEqual([])
    const alerts = evaluateOpsHealth(
      healthy({ waOutbound: 50, waFailures: 50, waFailureSample: 'sendWhatsAppText: Authenticate' }),
    )
    expect(alerts.map((a) => a.key)).toEqual(['whatsapp_send_failures'])
    expect(alerts[0].message).toContain('Authenticate')
  })

  it('alerts when inbound WhatsApp goes silent during active hours only', () => {
    const silent = { lastInboundAt: new Date(DAYTIME.getTime() - 150 * 60000) }
    expect(keys(healthy(silent))).toEqual(['whatsapp_inbound_silence'])
    expect(keys(healthy({ ...silent, now: NIGHT, lastInboundAt: new Date(NIGHT.getTime() - 150 * 60000) }))).toEqual(
      [],
    )
    expect(keys(healthy({ lastInboundAt: null }))).toEqual(['whatsapp_inbound_silence'])
  })

  it('active hours wrap past midnight UTC (01:00 UTC is still evening in LatAm)', () => {
    const late = new Date('2026-12-17T01:00:00Z')
    expect(keys(healthy({ now: late, lastInboundAt: new Date(late.getTime() - 180 * 60000) }))).toEqual([
      'whatsapp_inbound_silence',
    ])
  })
})

describe('findMissingModels', () => {
  it('reports only the models OpenAI answers 404 for', async () => {
    const fetchImpl = vi.fn(async (url: string) => ({ status: url.includes('gpt-6-luna') ? 404 : 200 }))
    const missing = await findMissingModels(fetchImpl as unknown as typeof fetch)
    expect(missing).toEqual(['gpt-6-luna'])
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('treats a network error as unknown, not missing', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNRESET')
    })
    expect(await findMissingModels(fetchImpl as unknown as typeof fetch)).toEqual([])
  })
})
