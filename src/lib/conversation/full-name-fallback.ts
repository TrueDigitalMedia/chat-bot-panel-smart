/**
 * Deterministic fallback for the `fullName` question, used ONLY when the extraction
 * model call itself failed (outage, retired model). Without it, a model failure makes
 * the bot answer "No te entendí" to every name. On 2026-12-11 that happened when
 * gpt-5-nano was shut down, and every new lead stalled at this question.
 *
 * Conservative on purpose: it accepts plain names ("Erick Mejia"), and strips common
 * lead-ins ("Mi nombre es Erika, apellido Medina Hernández"). It rejects anything that
 * reads like a question or a complaint, so those still get the normal re-ask.
 */

const LEAD_INS = [
  /^(hola|buenas|buenos d[ií]as|buenas tardes|buenas noches)[,.!\s]+/i,
  /^(mi\s+nombre\s+(completo\s+)?es|me\s+llamo|yo\s+soy|soy|nombre\s*:)\s*/i,
]

/** Words that never appear in a real name but do appear in confused / angry replies. */
const NON_NAME_WORDS = new Set([
  'que', 'qué', 'como', 'cómo', 'usted', 'ustedes', 'sabe', 'saben', 'leer', 'no', 'si', 'sí',
  'es', 'nombre', 'apellido', 'apellidos', 'hola', 'gracias', 'por', 'favor', 'ya', 'te',
  'lo', 'le', 'dije', 'escribí', 'puse', 'mi', 'tu', 'su', 'para', 'quiero', 'ok', 'okay',
  'bien', 'cual', 'cuál', 'porque', 'porqué', 'pero', 'eso', 'esto', 'aqui', 'aquí',
  'mande', 'disculpe', 'perdón', 'perdon', 'entiendo', 'entendí', 'nada', 'fin',
])

/** Particles allowed inside compound surnames (de la Cruz, del Valle, y). */
const PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'da', 'van', 'von'])

const NAME_WORD = /^[\p{L}][\p{L}'’-]*$/u

export function fallbackFullName(rawText: string): string | null {
  let text = rawText.trim()
  if (!text || /[?¿\d@]/.test(text)) return null

  for (const re of LEAD_INS) text = text.replace(re, '')
  // "Erika, apellido Medina Hernández" / "Erika y mi apellido es Medina"
  text = text.replace(/[,;]?\s*(y\s+)?(mi\s+)?apellidos?(\s+es|\s+son)?\s*:?\s*/i, ' ')
  text = text.replace(/[.,;:!¡]+/g, ' ').replace(/\s+/g, ' ').trim()

  const words = text.split(' ').filter(Boolean)
  if (words.length < 2 || words.length > 6) return null

  let nameWords = 0
  for (const w of words) {
    const lower = w.toLowerCase()
    if (!NAME_WORD.test(w)) return null
    if (PARTICLES.has(lower)) continue
    if (NON_NAME_WORDS.has(lower) || w.length < 2) return null
    nameWords++
  }
  if (nameWords < 2) return null

  return words
    .map((w) => {
      const lower = w.toLowerCase()
      return PARTICLES.has(lower) ? lower : w.charAt(0).toUpperCase() + w.slice(1)
    })
    .join(' ')
}
