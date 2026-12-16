import { describe, it, expect, vi, beforeEach } from 'vitest'

const { envMock, sendWhatsAppTemplateOrText, logCall, selectResult } = vi.hoisted(() => ({
  envMock: {} as Record<string, string | undefined>,
  sendWhatsAppTemplateOrText: vi.fn(),
  logCall: vi.fn(),
  selectResult: { rows: [] as { key: string }[] },
}))

vi.mock('@/lib/env', () => ({ env: envMock }))
vi.mock('@/lib/whatsapp/send', () => ({
  sendWhatsAppTemplateOrText,
  WHATSAPP_SEND_CALL_TYPE: 'whatsapp_send',
  WHATSAPP_OPT_OUT_ERROR_PREFIX: 'opt_out',
}))
vi.mock('@/lib/db/call-log', () => ({ logCall }))
vi.mock('@/lib/db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => selectResult.rows }) }),
  },
}))

import { parseAlertRecipients, filterRecentlySent, sendOpsAlerts, pingHealthchecks } from './notify'

const AI = { key: 'ai_error_rate', message: '⚠️ IA: 60 de 300 llamadas fallaron' }
const WA = { key: 'whatsapp_inbound_silence', message: '⚠️ WhatsApp: no entra ningún mensaje' }

beforeEach(() => {
  vi.resetAllMocks()
  for (const k of Object.keys(envMock)) delete envMock[k]
  selectResult.rows = []
  logCall.mockResolvedValue(undefined)
})

describe('parseAlertRecipients', () => {
  it('normalizes a comma-separated list to E.164', () => {
    expect(parseAlertRecipients('+34 600 00 00 01, +1 (555) 010-0002,573000000003')).toEqual([
      '+34600000001',
      '+15550100002',
      '+573000000003',
    ])
  })

  it('ignores blanks and junk', () => {
    expect(parseAlertRecipients(undefined)).toEqual([])
    expect(parseAlertRecipients(' , 123 ,')).toEqual([])
  })
})

describe('filterRecentlySent', () => {
  it('drops alerts already sent within the repeat window', async () => {
    selectResult.rows = [{ key: 'ai_error_rate' }]
    expect(await filterRecentlySent([AI, WA])).toEqual([WA])
  })

  it('skips the query when there is nothing to send', async () => {
    expect(await filterRecentlySent([])).toEqual([])
  })
})

describe('sendOpsAlerts', () => {
  it('sends one message per recipient with every alert, and records each key', async () => {
    envMock.ALERT_WHATSAPP_TO = '+34600000001,+15550100002'

    const result = await sendOpsAlerts([AI, WA])

    expect(sendWhatsAppTemplateOrText).toHaveBeenCalledTimes(2)
    const [to, template, text, vars] = sendWhatsAppTemplateOrText.mock.calls[0]
    expect(to).toBe('+34600000001')
    expect(template).toBe('ops_alert')
    expect(text).toContain(AI.message)
    expect(text).toContain(WA.message)
    expect(vars['1']).not.toContain('\n')
    expect(logCall).toHaveBeenCalledTimes(2)
    expect(logCall.mock.calls.map((c) => c[0].error)).toEqual(['ai_error_rate', 'whatsapp_inbound_silence'])
    expect(result).toEqual({ sent: ['ai_error_rate', 'whatsapp_inbound_silence'], recipients: 2 })
  })

  it('does nothing when there are no alerts', async () => {
    envMock.ALERT_WHATSAPP_TO = '+34600000001'
    await sendOpsAlerts([])
    expect(sendWhatsAppTemplateOrText).not.toHaveBeenCalled()
    expect(logCall).not.toHaveBeenCalled()
  })
})

describe('pingHealthchecks', () => {
  it('pings the success URL when healthy and /fail with the alert text otherwise', async () => {
    envMock.HEALTHCHECKS_PING_URL = 'https://hc-ping.com/abc'
    const fetchImpl = vi.fn().mockResolvedValue({ status: 200 })

    await pingHealthchecks([], fetchImpl as unknown as typeof fetch)
    await pingHealthchecks([AI], fetchImpl as unknown as typeof fetch)

    expect(fetchImpl.mock.calls[0][0]).toBe('https://hc-ping.com/abc')
    expect(fetchImpl.mock.calls[1][0]).toBe('https://hc-ping.com/abc/fail')
    expect(fetchImpl.mock.calls[1][1].body).toContain(AI.message)
  })

  it('is a no-op without HEALTHCHECKS_PING_URL and never throws', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('down'))
    await pingHealthchecks([AI], fetchImpl as unknown as typeof fetch)
    expect(fetchImpl).not.toHaveBeenCalled()

    envMock.HEALTHCHECKS_PING_URL = 'https://hc-ping.com/abc'
    await expect(pingHealthchecks([AI], fetchImpl as unknown as typeof fetch)).resolves.toBeUndefined()
  })
})
