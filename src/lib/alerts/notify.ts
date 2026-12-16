import { and, eq, gt, inArray } from 'drizzle-orm'
import { db } from '@/lib/db/client'
import { systemCallLogs } from '@/lib/db/schema'
import { logCall } from '@/lib/db/call-log'
import { generateCorrelationId } from '@/lib/correlation'
import { env } from '@/lib/env'
import { sendWhatsAppTemplateOrText } from '@/lib/whatsapp/send'
import { OPS_ALERT_CALL_TYPE, OPS_HEALTH_CONFIG, type OpsAlert } from './ops-health'

/** Twilio Content template for alerts — needed to reach an admin outside the 24h window. */
export const OPS_ALERT_TEMPLATE = 'ops_alert'

/** ALERT_WHATSAPP_TO → E.164 numbers ("+34 600 00 00 01, 573000000003" → ["+34600000001", "+573000000003"]). */
export function parseAlertRecipients(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((n) => n.replace(/[^\d+]/g, ''))
    .filter((n) => n.replace(/\D/g, '').length >= 8)
    .map((n) => (n.startsWith('+') ? n : `+${n}`))
}

/** Alerts not already sent within OPS_HEALTH_CONFIG.repeatAfterMinutes. */
export async function filterRecentlySent(alerts: OpsAlert[], now = new Date()): Promise<OpsAlert[]> {
  if (!alerts.length) return []
  const since = new Date(now.getTime() - OPS_HEALTH_CONFIG.repeatAfterMinutes * 60000)
  const sent = await db
    .select({ key: systemCallLogs.error })
    .from(systemCallLogs)
    .where(
      and(
        eq(systemCallLogs.callType, OPS_ALERT_CALL_TYPE),
        gt(systemCallLogs.calledAt, since),
        inArray(
          systemCallLogs.error,
          alerts.map((a) => a.key),
        ),
      ),
    )
  const recent = new Set(sent.map((r) => r.key))
  return alerts.filter((a) => !recent.has(a.key))
}

function alertText(alerts: OpsAlert[]): string {
  return `PanelSmart bot — alerta\n\n${alerts.map((a) => a.message).join('\n\n')}`
}

/**
 * Sends the alerts to every ALERT_WHATSAPP_TO number and records each key, so the same
 * alert is not repeated within the hour. Uses the ops_alert template when it is approved
 * (reaches the admin outside the 24h window); otherwise plain text, which only arrives if
 * that admin wrote to the bot in the last 24h. The email backup is healthchecks.io.
 */
export async function sendOpsAlerts(alerts: OpsAlert[]): Promise<{ sent: string[]; recipients: number }> {
  const recipients = parseAlertRecipients(env.ALERT_WHATSAPP_TO)
  if (!alerts.length) return { sent: [], recipients: recipients.length }

  const text = alertText(alerts)
  for (const to of recipients) {
    // Template variables can't hold newlines — flatten for the template, keep the text as-is.
    await sendWhatsAppTemplateOrText(to, OPS_ALERT_TEMPLATE, text, { '1': text.replace(/\s*\n+\s*/g, ' · ') })
  }
  for (const a of alerts) {
    await logCall({ callType: OPS_ALERT_CALL_TYPE, correlationId: generateCorrelationId(), error: a.key }).catch(
      () => {},
    )
  }
  return { sent: alerts.map((a) => a.key), recipients: recipients.length }
}

/**
 * Pings healthchecks.io on every run: success when everything is fine, `/fail` with the
 * alert text when something is wrong. healthchecks.io emails on each up↔down change, and
 * also when the pings stop (the job itself, Vercel or the database is down) — the backup
 * channel that doesn't depend on WhatsApp.
 */
export async function pingHealthchecks(alerts: OpsAlert[], fetchImpl: typeof fetch = fetch): Promise<void> {
  const url = env.HEALTHCHECKS_PING_URL
  if (!url) return
  try {
    await fetchImpl(alerts.length ? `${url.replace(/\/$/, '')}/fail` : url, {
      method: 'POST',
      body: alerts.length ? alertText(alerts) : 'ok',
      signal: AbortSignal.timeout(5000),
    })
  } catch (err) {
    console.error('[ops-health] healthchecks ping failed', { error: String(err) })
  }
}
