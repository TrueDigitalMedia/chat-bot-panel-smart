import type { InlineKeyboardButton } from '@/types/telegram'
import { z } from 'zod'

const emailSchema = z.string().email()

const PROVIDER_TYPOS: Record<string, string> = {
  gmial: 'gmail',
  gmai: 'gmail',
  gmal: 'gmail',
  gmil: 'gmail',
  gmall: 'gmail',
  gmaill: 'gmail',
  gamil: 'gmail',
  gaimail: 'gmail',
  gemail: 'gmail',
  gnail: 'gmail',
  gmail: 'gmail',
  hotmial: 'hotmail',
  hotmal: 'hotmail',
  hotmai: 'hotmail',
  hotmaill: 'hotmail',
  hotmail: 'hotmail',
  yaho: 'yahoo',
  yahho: 'yahoo',
  yahooo: 'yahoo',
  yahoo: 'yahoo',
  outlok: 'outlook',
  outlookk: 'outlook',
  outlook: 'outlook',
  icloud: 'icloud',
  live: 'live',
  aol: 'aol',
}
const KNOWN_PROVIDERS = new Set(Object.values(PROVIDER_TYPOS))

/**
 * Best-effort repair of a near-miss email address typed in a WhatsApp survey. Handles
 * the real failure shapes seen in production (~120/month): internal spaces
 * ("x@gmail. com", "Juan @gmail.com"), a comma for the dot ("x@gmail,com"), a label
 * prefix ("Correo: x@y.com"), a missing TLD after a known provider ("x@gmail"), a
 * missing "@" before a known provider ("xgmail.com"), and common provider misspellings
 * ("gmial", "hotmial", "gemail"). Returns the normalised address if it passes
 * z.string().email(), otherwise null (caller falls back to AI extraction / re-ask).
 */
export function salvageEmail(raw: string): string | null {
  if (!raw) return null
  const LABEL_WORDS = new Set(['correo', 'electronico', 'email', 'mail', 'e', 'es', 'mi', 'el', 'de', 'este'])
  let s = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s*@\s*/g, '@') // "juan perez @gmail" → "juan perez@gmail"

  // Dictated / spelled-out separators — "juan arroba gmail punto com",
  // "ana guion bajo p punto perez arroba hotmail punto com". Aggressive on purpose:
  // the z.string().email() gate at the end rejects anything this mangles, and the
  // caller then just re-asks. Far cheaper (and more reliable) than a model round-trip.
  s = s
    .replace(/\s+gui[o]?n\s+bajo\s+/g, '_')
    .replace(/\s+gui[o]?n\s+(?:medio\s+|del\s+medio\s+)?/g, '-')
    .replace(/\s+(?:punto|dot)\s+/g, '.')
    .replace(/\s*\.\s*/g, '.')
  // "&" / "arroba" / "(at)" / " at " where "@" belongs — only if there's no real "@"
  if (!s.includes('@')) {
    s = s
      .replace(/\s*&\s*/, '@')
      .replace(/\s*\(?\s*(?:arroba|at)\s*\)?\s*/, '@')
  }

  const at = s.indexOf('@')
  if (at !== -1) {
    // Local part: everything before "@" back to the last non-label token boundary.
    // "correo electronico es : juanperez" → "juanperez"; "janny rojas" → "jannyrojas".
    const beforeTokens = s
      .slice(0, at)
      .split(/[\s:]+/)
      .filter((tok) => tok && !LABEL_WORDS.has(tok))
    const local = beforeTokens.join('').replace(/[^a-z0-9._%+\-]/g, '')
    const domainMatch = s.slice(at + 1).match(/^[a-z0-9.,\s\-]+/)
    s = `${local}@${(domainMatch ? domainMatch[0] : '').trim()}`
  }

  s = s
    .replace(/\s+/g, '') // "gmail. com" → "gmail.com"
    .replace(/,/g, '.') // "gmail,com" → "gmail.com"
    .replace(/\.+/g, '.') // "gmail..com" → "gmail.com"
    .replace(/^\.+|\.+$/g, '')

  // missing "@" but ends in a known provider domain: "xgmail.com" → "x@gmail.com"
  if (!s.includes('@')) {
    const m = s.match(/^(.+?)(gmail|hotmail|yahoo|outlook|icloud|live|aol)\.(com|net|es)$/)
    if (m) s = `${m[1]}@${m[2]}.${m[3]}`
  }
  if (!s.includes('@')) return null

  let [local, domain = ''] = s.split('@')
  if (!local || !domain) return null

  // fix the provider label + supply a missing TLD
  const domParts = domain.split('.')
  const label = domParts[0]
  if (PROVIDER_TYPOS[label]) domParts[0] = PROVIDER_TYPOS[label]
  if (domParts.length === 1 && KNOWN_PROVIDERS.has(domParts[0])) domParts.push('com')
  domain = domParts.join('.')

  const candidate = `${local}@${domain}`
  return emailSchema.safeParse(candidate).success ? candidate : null
}

/**
 * The single deterministic entry point for turning a survey reply into a valid email
 * address, or `null`. Tries, in order:
 *   1. a cleanly-typed address sitting anywhere in the text ("mi correo es ana@x.com"),
 *   2. `salvageEmail` — near-miss repair (spaces, commas, missing TLD, provider typos,
 *      dictated "arroba"/"punto"/"guion bajo").
 * Validation is `z.string().email()` — the exact check the AI extraction schema used —
 * so this fully replaces the model call for the email field. There is nothing an LLM
 * adds here except an extra network hop that fails ~16% of the time under load.
 */
export function resolveEmail(raw: string): string | null {
  if (!raw) return null
  const direct = raw.match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/i)
  if (direct) {
    const candidate = direct[0].toLowerCase().replace(/^\.+|\.+$/g, '')
    if (emailSchema.safeParse(candidate).success) return candidate
  }
  return salvageEmail(raw)
}

/** Where to open a free address — sent to leads who say they have no email. */
export const CREATE_EMAIL_LINKS = {
  gmail: 'https://accounts.google.com/signup',
  outlook: 'https://signup.live.com',
} as const

/** Shown when a lead says they have no email. A real address is required to take part,
 *  so the message says plainly that the registration cannot go on without one and gives
 *  the sign-up links, instead of looping "no te entendí". */
export const NO_EMAIL_HELP =
  '📧 Para continuar con tu registro necesitamos un correo electrónico válido: sin un correo ' +
  'no podemos completar tu inscripción.\n\n' +
  'Si no tienes uno, puedes crearlo gratis en pocos minutos:\n' +
  `• Gmail: ${CREATE_EMAIL_LINKS.gmail}\n` +
  `• Outlook / Hotmail: ${CREATE_EMAIL_LINKS.outlook}\n\n` +
  'Cuando lo tengas, escríbelo aquí completo (por ejemplo: nombre@gmail.com).'

/** Domains offered when a lead types only the part before the "@". */
export const EMAIL_SUGGESTION_DOMAINS = ['gmail.com', 'hotmail.com', 'outlook.com'] as const

/** Callback prefix of the domain-suggestion buttons. Same as the question's fieldName, so
 *  the callback reads "email:<full address>". */
export const EMAIL_CALLBACK_PREFIX = 'email:'

// Telegram caps callback_data at 64 bytes; past that the suggestion goes out as text only.
const MAX_CALLBACK_BYTES = 64

// Single words that are replies, not the user part of an address.
const NOT_A_LOCAL_PART = new Set([
  'hola', 'gracias', 'ok', 'okey', 'si', 'no', 'nada', 'ninguno', 'ninguna', 'listo', 'cual',
  'que', 'porque', 'como', 'correo', 'email', 'mail', 'gmail', 'hotmail', 'outlook', 'yahoo',
])

const EMAIL_LABEL_WORDS = new Set(['correo', 'electronico', 'email', 'mail', 'e', 'es', 'mi', 'el', 'de', 'este'])

/**
 * The user part of an address typed without its domain — "juanperez", "juan.perez@",
 * "mi correo es juanperez" → "juanperez" — or null when the reply is not that shape.
 * Only fires for a single token that could be the part before the "@": letters required
 * (a phone number is not an address), no spaces, no domain already present. Call it only
 * after resolveEmail missed, so a repairable address never lands here.
 */
export function bareEmailLocalPart(raw: string): string | null {
  if (!raw) return null
  const t = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[.!?¿¡]+$/, '')
    .replace(/\s*@\s*$/, '@')
  const tokens = t.split(/[\s:]+/).filter((tok) => tok && !EMAIL_LABEL_WORDS.has(tok))
  if (tokens.length !== 1) return null
  let token = tokens[0]
  if (token.endsWith('@')) token = token.slice(0, -1)
  if (token.includes('@')) return null
  if (!/^[a-z0-9._%+\-]{3,64}$/.test(token)) return null
  if (!/[a-z]/.test(token)) return null
  if (/^[._\-]|[._\-]$/.test(token)) return null
  if (NOT_A_LOCAL_PART.has(token)) return null
  return token
}

/**
 * The reply to an address typed without its domain: the full candidates spelled out, one
 * button per common domain (button titles stay short — WhatsApp cuts them at 20 chars),
 * and an explicit ask to type the full address when the domain is a different one.
 */
export function buildEmailDomainSuggestion(local: string): {
  text: string
  buttons: InlineKeyboardButton[][]
} {
  const candidates = EMAIL_SUGGESTION_DOMAINS.map((d) => `${local}@${d}`)
  const text =
    '📧 A tu correo le falta el dominio (lo que va después de la @). ¿Es alguno de estos?\n\n' +
    candidates.map((c) => `• ${c}`).join('\n') +
    '\n\nSi es de otro proveedor, escríbelo completo (por ejemplo: nombre@dominio.com). ' +
    'Sin un correo válido no podemos continuar con tu registro.'
  const fits = candidates.every(
    (c) => Buffer.byteLength(`${EMAIL_CALLBACK_PREFIX}${c}`, 'utf8') <= MAX_CALLBACK_BYTES,
  )
  const buttons = fits
    ? [EMAIL_SUGGESTION_DOMAINS.map((d, i) => ({ text: `@${d}`, callback_data: `${EMAIL_CALLBACK_PREFIX}${candidates[i]}` }))]
    : []
  return { text, buttons }
}

/** The address carried by a domain-suggestion tap ("email:juan@gmail.com"), or null. */
export function emailFromCallback(callbackData: string | undefined): string | null {
  if (!callbackData?.startsWith(EMAIL_CALLBACK_PREFIX)) return null
  return resolveEmail(callbackData.slice(EMAIL_CALLBACK_PREFIX.length))
}

/**
 * True when a reply to the email question means "I don't have one" rather than an
 * address. ~46/21d hit this and currently loop with "no te entendí". Deliberately
 * narrow — needs an explicit negation about a correo/email, so a stray "no" to
 * something else isn't swallowed.
 */
export function isNoEmailAnswer(raw: string): boolean {
  const t = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .trim()
  if (t.includes('@')) return false
  if (/\b(no|sin)\b.*\b(correo|email|e-?mail|gmail|hotmail)\b/.test(t)) return true
  if (/\bno\s+(tengo|poseo|cuento|dispongo|uso|manejo)\b/.test(t)) return true
  if (/^no\s*(tengo|hay|poseo)\.?$/.test(t)) return true
  return false
}
