import { NextRequest, NextResponse } from 'next/server'
import { env } from '@/lib/env'
import { collectOpsSignals, evaluateOpsHealth } from '@/lib/alerts/ops-health'
import { filterRecentlySent, sendOpsAlerts, pingHealthchecks } from '@/lib/alerts/notify'

/**
 * Ops health check — QStash recurring schedule every 10 minutes (see ./SETUP.md).
 * Alerts by WhatsApp (ALERT_WHATSAPP_TO) when AI calls or WhatsApp sends start failing,
 * when an OpenAI model is retired, or when inbound WhatsApp goes silent; pings
 * healthchecks.io on every run as the email backup and dead-man's switch.
 *
 * Auth: same as jobs/panel-smart-abandoned-sync — `Authorization: Bearer $CRON_SECRET`.
 * Read-only against the database except for the alert bookkeeping rows.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const authHeader = request.headers.get('authorization')
  if (!env.CRON_SECRET || authHeader !== `Bearer ${env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const signals = await collectOpsSignals()
  const alerts = evaluateOpsHealth(signals)
  // healthchecks.io sees the full state on every run; WhatsApp only gets what's new this hour.
  await pingHealthchecks(alerts)
  const fresh = await filterRecentlySent(alerts)
  const result = await sendOpsAlerts(fresh)

  return NextResponse.json({
    alerts: alerts.map((a) => a.key),
    notified: result.sent,
    recipients: result.recipients,
    signals: {
      aiCalls: signals.aiCalls,
      aiErrors: signals.aiErrors,
      missingModels: signals.missingModels,
      waOutbound: signals.waOutbound,
      waFailures: signals.waFailures,
      lastInboundAt: signals.lastInboundAt,
    },
  })
}
