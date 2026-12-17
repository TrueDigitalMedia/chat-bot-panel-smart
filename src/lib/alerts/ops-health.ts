import { sql } from 'drizzle-orm'
import { db } from '@/lib/db/client'
import { env } from '@/lib/env'
import { CHAT_MODEL_ID, CHAT_MODEL_PRECISE_ID, EMBEDDING_MODEL_ID } from '@/lib/ai/models'
import { WHATSAPP_SEND_CALL_TYPE, WHATSAPP_OPT_OUT_ERROR_PREFIX } from '@/lib/whatsapp/send'

/**
 * Ops health checks behind the ops-health job (api/jobs/ops-health). Built after
 * 2026-12-11, when OpenAI shut down gpt-5-nano/mini: every extraction and intent call
 * failed with "model has been deprecated" for three days (up to 97% of calls in an hour)
 * and nobody found out until leads complained. Each check reads data the app already
 * writes — system_call_logs and conversation_messages — so nothing new is stored per
 * message except the WhatsApp send failures (whatsapp/send.ts).
 */

export const OPS_ALERT_CALL_TYPE = 'ops_alert'

export const OPS_HEALTH_CONFIG = {
  /** How far back each run looks. Twice the 10-minute schedule, so a run never misses a window. */
  windowMinutes: 20,
  /** AI: alert when at least this many calls ran in the window and this share of them failed. */
  aiMinCalls: 20,
  aiMaxErrorRate: 0.2,
  /** WhatsApp sends: same shape — failed sends over outbound messages in the window. */
  waMinFailures: 10,
  waMaxFailureRate: 0.2,
  /** No inbound WhatsApp message for this long, inside the active hours below. */
  inboundSilenceMinutes: 120,
  /**
   * UTC hours (inclusive start, exclusive end, may wrap past midnight) when inbound silence
   * means something is broken. 13→03 UTC = 08:00→22:00 Bogotá / 07:00→21:00 CDMX. The
   * quietest real hour in prod still has ~7 inbound messages; outside this range traffic
   * can legitimately drop to zero.
   */
  activeHoursUtc: { start: 13, end: 3 },
  /** Don't repeat the same alert more often than this. */
  repeatAfterMinutes: 60,
} as const

// Calls that are not model calls: Panel Smart sync failures are a separate problem with
// their own volume, and the alert/send rows are written by this feature itself.
const NON_AI_CALL_TYPES = ['panel_smart_sync', OPS_ALERT_CALL_TYPE, WHATSAPP_SEND_CALL_TYPE]

/** Error text OpenAI returns when a model has been retired or doesn't exist. */
const RETIRED_MODEL_PATTERN = /deprecated|model_not_found|does not exist|no longer available|has been shut ?down/i

export interface OpsSignals {
  now: Date
  aiCalls: number
  aiErrors: number
  /** One sample of a retired/missing-model error in the window, if any. */
  aiRetiredModelError: string | null
  /** Configured model ids OpenAI answered 404 for (checked directly, independent of traffic). */
  missingModels: string[]
  waOutbound: number
  waFailures: number
  waFailureSample: string | null
  lastInboundAt: Date | null
}

export interface OpsAlert {
  /** Stable id for de-duplication, e.g. "ai_error_rate". */
  key: string
  message: string
}

function inActiveHours(now: Date): boolean {
  const h = now.getUTCHours()
  const { start, end } = OPS_HEALTH_CONFIG.activeHoursUtc
  return start <= end ? h >= start && h < end : h >= start || h < end
}

function pct(n: number): string {
  return `${Math.round(n * 100)}%`
}

/** Pure: turns the collected signals into the alerts to send. */
export function evaluateOpsHealth(s: OpsSignals): OpsAlert[] {
  const c = OPS_HEALTH_CONFIG
  const alerts: OpsAlert[] = []

  if (s.missingModels.length || s.aiRetiredModelError) {
    alerts.push({
      key: 'ai_model_retired',
      message:
        '🚨 Modelo de OpenAI retirado o inexistente. ' +
        (s.missingModels.length ? `OpenAI no reconoce: ${s.missingModels.join(', ')}. ` : '') +
        (s.aiRetiredModelError ? `Error: ${s.aiRetiredModelError.slice(0, 160)}. ` : '') +
        'Actualizar src/lib/ai/models.ts.',
    })
  }

  const aiRate = s.aiCalls ? s.aiErrors / s.aiCalls : 0
  if (s.aiCalls >= c.aiMinCalls && aiRate >= c.aiMaxErrorRate) {
    alerts.push({
      key: 'ai_error_rate',
      message: `⚠️ IA: ${s.aiErrors} de ${s.aiCalls} llamadas fallaron (${pct(aiRate)}) en los últimos ${c.windowMinutes} min.`,
    })
  }

  const waRate = s.waOutbound ? s.waFailures / s.waOutbound : s.waFailures ? 1 : 0
  if (s.waFailures >= c.waMinFailures && waRate >= c.waMaxFailureRate) {
    alerts.push({
      key: 'whatsapp_send_failures',
      message:
        `⚠️ WhatsApp: ${s.waFailures} envíos fallaron (${pct(waRate)} de ${s.waOutbound}) en los últimos ${c.windowMinutes} min.` +
        (s.waFailureSample ? ` Error: ${s.waFailureSample.slice(0, 160)}` : ''),
    })
  }

  if (inActiveHours(s.now)) {
    const silentFor = s.lastInboundAt ? (s.now.getTime() - s.lastInboundAt.getTime()) / 60000 : Infinity
    if (silentFor >= c.inboundSilenceMinutes) {
      alerts.push({
        key: 'whatsapp_inbound_silence',
        message:
          `⚠️ WhatsApp: no entra ningún mensaje desde ` +
          (s.lastInboundAt ? `hace ${Math.round(silentFor)} min` : 'hace más de un día') +
          '. Revisar el webhook y el número en Twilio/Meta.',
      })
    }
  }

  return alerts
}

/** Asks OpenAI whether each configured model still exists. Network errors count as "unknown", not missing. */
export async function findMissingModels(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const ids = [...new Set([CHAT_MODEL_ID, CHAT_MODEL_PRECISE_ID, EMBEDDING_MODEL_ID])]
  const missing: string[] = []
  for (const id of ids) {
    try {
      const res = await fetchImpl(`https://api.openai.com/v1/models/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        signal: AbortSignal.timeout(5000),
      })
      if (res.status === 404) missing.push(id)
    } catch {
      // Unreachable is not "retired" — the error-rate check covers a real outage.
    }
  }
  return missing
}

function rows<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (result as T[])) as T[]
}

/** Reads the signals from the database (read-only queries) plus the OpenAI model check. */
export async function collectOpsSignals(now = new Date()): Promise<OpsSignals> {
  const since = new Date(now.getTime() - OPS_HEALTH_CONFIG.windowMinutes * 60000).toISOString()
  const dayAgo = new Date(now.getTime() - 24 * 3600000).toISOString()
  const nonAi = sql.join(NON_AI_CALL_TYPES.map((t) => sql`${t}`), sql`, `)

  const [ai] = rows<{ calls: string; errors: string; retired: string | null }>(
    await db.execute(sql`
      SELECT count(*) AS calls,
             count(*) FILTER (WHERE error IS NOT NULL) AS errors,
             (array_agg(error) FILTER (WHERE error ~* ${RETIRED_MODEL_PATTERN.source}))[1] AS retired
      FROM system_call_logs
      WHERE called_at > ${since}::timestamptz
        AND call_type NOT IN (${nonAi})
        AND model IS DISTINCT FROM 'deterministic'`),
  )

  const [waFail] = rows<{ failures: string; sample: string | null }>(
    await db.execute(sql`
      SELECT count(*) AS failures, (array_agg(error))[1] AS sample
      FROM system_call_logs
      WHERE called_at > ${since}::timestamptz
        AND call_type = ${WHATSAPP_SEND_CALL_TYPE}
        AND error NOT LIKE ${`${WHATSAPP_OPT_OUT_ERROR_PREFIX}%`}`),
  )

  const [wa] = rows<{ outbound: string; last_inbound: string | Date | null }>(
    await db.execute(sql`
      SELECT count(*) FILTER (WHERE direction = 'out' AND created_at > ${since}::timestamptz) AS outbound,
             max(created_at) FILTER (WHERE direction = 'in') AS last_inbound
      FROM conversation_messages
      WHERE channel = 'whatsapp' AND created_at > ${dayAgo}::timestamptz`),
  )

  return {
    now,
    aiCalls: Number(ai?.calls ?? 0),
    aiErrors: Number(ai?.errors ?? 0),
    aiRetiredModelError: ai?.retired ?? null,
    missingModels: await findMissingModels(),
    waOutbound: Number(wa?.outbound ?? 0),
    waFailures: Number(waFail?.failures ?? 0),
    waFailureSample: waFail?.sample ?? null,
    lastInboundAt: wa?.last_inbound ? new Date(wa.last_inbound) : null,
  }
}
