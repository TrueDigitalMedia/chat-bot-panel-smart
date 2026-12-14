/**
 * One-off (2026-12): recontact the leads stuck at "Escribe tu nombre y apellido" while
 * gpt-5-nano/gpt-5-mini were retired (2026-12-11 ~12:09 Bogotá -> fix deployed
 * 2026-12-14 10:23 Bogotá) with the approved Utility template `recontacto_leads_nombre`.
 * Its quick-reply buttons carry `reengage:continue` / `reengage:stop`, handled by
 * conversation/reengage-choice.ts (needs the revive for idle `abandono` leads, PR #31).
 *
 * Safe by default:
 *  - Without --send it is a dry run: it only lists who would get the message. No send,
 *    no DB write.
 *  - Eligibility is re-checked live for every lead right before sending (still at the
 *    name question with no name, not opted out, not suppressed, not already sent this
 *    campaign), so re-running it never double-sends.
 *  - It only INSERTs the outbound message into conversation_messages. Nothing is deleted
 *    or updated.
 *
 * Usage (with the production .env — POSTGRES_URL + TWILIO_*):
 *   npx tsx scripts/send-recontacto-nombre.ts                         # dry run, all
 *   npx tsx scripts/send-recontacto-nombre.ts --only +5215550000000   # dry run, one
 *   npx tsx scripts/send-recontacto-nombre.ts --only +5215550000000 --send   # test send
 *   npx tsx scripts/send-recontacto-nombre.ts --send --limit 50       # first 50
 *   npx tsx scripts/send-recontacto-nombre.ts --send                  # everyone left
 */
export {}

for (const file of ['.env', '.env.local']) {
  try {
    process.loadEnvFile(file)
  } catch {
    // optional
  }
}

const CAMPAIGN = 'recontacto_nombre_2026_12'
const CONTENT_SID = 'HXf16758862bc27e8ea258eb297f1c4ea1'
const TEMPLATE_NAME = 'recontacto_leads_nombre'
const TEMPLATE_TEXT =
  'Hola 👋 Si intentaste registrarte en PanelSmart este fin de semana y te respondimos "No te entendí" al escribir tu nombre, no fue tu culpa: tuvimos una falla técnica que ya solucionamos. Disculpa las molestias. ¿Retomamos tu registro donde lo dejaste?'
const BUTTONS = [
  { text: 'Continuar registro', callback_data: 'reengage:continue' },
  { text: 'No, gracias', callback_data: 'reengage:stop' },
]
// Outage window (UTC): first failed extraction -> fix deployed.
const WINDOW_START = '2026-12-11T17:09:00Z'
const WINDOW_END = '2026-12-14T15:24:00Z'
const OPT_OUT_REASONS = [
  'user_freetext_opt_out',
  're_engagement_declined_1st_attempt',
  're_engagement_declined_2nd_attempt',
  're_engagement_declined_3rd_attempt',
  're_engagement_declined',
  'twilio_stop',
]
const IDLE_ABANDON_REASONS = ['idle_no_recontact', 're_engagement_exhausted']

interface Candidate {
  id: string
  channel_user_id: string
  phone_number: string | null
  whatsapp_phone_number_id: string | null
  lead_status: string
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main(): Promise<void> {
  const send = process.argv.includes('--send')
  const only = arg('--only')
  const limit = arg('--limit') ? Number(arg('--limit')) : undefined
  const delayMs = arg('--delay-ms') ? Number(arg('--delay-ms')) : 1000

  const { sql } = await import('@/lib/db/client')

  // One query, re-run on every send for the single lead (see stillEligible) so the
  // decision is never based on a stale list.
  const eligibleQuery = (leadId: string | null) => sql`
    SELECT l.id, l.channel_user_id, l.phone_number, l.whatsapp_phone_number_id, l.lead_status
    FROM leads l
    JOIN survey_profiles sp ON sp.lead_id = l.id
    WHERE l.channel = 'whatsapp'
      AND l.current_phase = 1
      AND l.survey_question_index = 1
      AND l.d3_is_shopper IS TRUE
      AND sp.full_name IS NULL
      AND l.last_activity_at >= ${WINDOW_START} AND l.last_activity_at < ${WINDOW_END}
      AND (l.lead_status = 'incomplete'
           OR (l.lead_status = 'abandono' AND l.status_reason = ANY(${IDLE_ABANDON_REASONS})))
      AND NOT (coalesce(l.status_reason, '') = ANY(${OPT_OUT_REASONS}))
      AND NOT EXISTS (
        SELECT 1 FROM conversation_messages m
        WHERE m.lead_id = l.id AND m.direction = 'out' AND m.meta->>'campaign' = ${CAMPAIGN})
      AND (${leadId}::uuid IS NULL OR l.id = ${leadId}::uuid)
    ORDER BY l.whatsapp_phone_number_id NULLS LAST, l.last_activity_at
  `

  let candidates = (await eligibleQuery(null)) as Candidate[]
  if (only) {
    const want = only.replace(/^whatsapp:/, '').trim()
    candidates = candidates.filter((c) => c.channel_user_id === want || c.phone_number === want)
  }
  if (limit) candidates = candidates.slice(0, limit)

  const noFrom = candidates.filter((c) => !c.whatsapp_phone_number_id)
  candidates = candidates.filter((c) => c.whatsapp_phone_number_id)

  const byFrom = new Map<string, number>()
  for (const c of candidates) byFrom.set(c.whatsapp_phone_number_id!, (byFrom.get(c.whatsapp_phone_number_id!) ?? 0) + 1)
  console.log(`${send ? 'ENVÍO' : 'SIMULACIÓN (sin --send no se envía nada)'} — campaña ${CAMPAIGN}`)
  console.log(`Elegibles: ${candidates.length}`, Object.fromEntries(byFrom))
  if (noFrom.length) {
    console.log(`Omitidos sin número del bot registrado (enviar a mano): ${noFrom.map((c) => c.channel_user_id).join(', ')}`)
  }
  if (!send) {
    for (const c of candidates.slice(0, 20)) console.log(`  ${c.channel_user_id}  desde ${c.whatsapp_phone_number_id}  (${c.lead_status})`)
    if (candidates.length > 20) console.log(`  … y ${candidates.length - 20} más`)
    return
  }

  const { isRecipientSuppressed } = await import('@/lib/db/suppressions')
  const { sendTwilioTemplate } = await import('@/lib/whatsapp/providers/twilio/send')
  const { logConversationMessage } = await import('@/lib/db/conversation-messages')

  let sent = 0
  let skipped = 0
  let failed = 0
  for (const c of candidates) {
    const [still] = (await eligibleQuery(c.id)) as Candidate[]
    if (!still) {
      skipped++
      console.log(`- omitido ${c.channel_user_id}: ya no es elegible (avanzó, se dio de baja o ya recibió la campaña)`)
      continue
    }
    if (
      await isRecipientSuppressed({ channel: 'whatsapp', channelUserId: c.channel_user_id, phoneNumber: c.phone_number })
    ) {
      skipped++
      console.log(`- omitido ${c.channel_user_id}: en lista de bloqueo`)
      continue
    }
    try {
      const sid = await sendTwilioTemplate(c.channel_user_id, CONTENT_SID, undefined, c.whatsapp_phone_number_id!)
      await logConversationMessage({
        leadId: c.id,
        direction: 'out',
        channel: 'whatsapp',
        contentType: 'keyboard',
        body: TEMPLATE_TEXT,
        meta: { campaign: CAMPAIGN, templateLogicalId: TEMPLATE_NAME, contentSid: CONTENT_SID, buttons: BUTTONS },
        providerMessageId: sid,
      })
      sent++
      console.log(`✓ ${c.channel_user_id} (${sid})`)
    } catch (err) {
      failed++
      console.error(`✗ ${c.channel_user_id}: ${err instanceof Error ? err.message : String(err)}`)
    }
    await new Promise((r) => setTimeout(r, delayMs))
  }
  console.log(`Listo — enviados ${sent}, omitidos ${skipped}, fallidos ${failed}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
