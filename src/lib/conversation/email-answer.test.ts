import { describe, it, expect } from 'vitest'
import {
  salvageEmail,
  resolveEmail,
  isNoEmailAnswer,
  bareEmailLocalPart,
  buildEmailDomainSuggestion,
  emailFromCallback,
  NO_EMAIL_HELP,
  CREATE_EMAIL_LINKS,
} from './email-answer'

describe('salvageEmail', () => {
  it('passes a clean address through (lowercased)', () => {
    expect(salvageEmail('marcosj751@gmail.com')).toBe('marcosj751@gmail.com')
    expect(salvageEmail('Karinalajefa51@gmail.com')).toBe('karinalajefa51@gmail.com')
  })

  it('strips internal / edge whitespace', () => {
    expect(salvageEmail('Xiomigonzalez@gmail. Com')).toBe('xiomigonzalez@gmail.com')
    expect(salvageEmail('Janny Rojas @gmail.com')).toBe('jannyrojas@gmail.com')
    expect(salvageEmail('Cecilia .Menjivar @hotmail .com')).toBe('cecilia.menjivar@hotmail.com')
  })

  it('fixes a comma-for-dot in the domain', () => {
    expect(salvageEmail('Ana125@gmail,com')).toBe('ana125@gmail.com')
  })

  it('supplies a missing TLD after a known provider', () => {
    expect(salvageEmail('Gamalielreyes701@gmail')).toBe('gamalielreyes701@gmail.com')
    expect(salvageEmail('Anayacristina233@gmail')).toBe('anayacristina233@gmail.com')
  })

  it('inserts a missing "@" before a known provider domain', () => {
    expect(salvageEmail('Cynthiaescalante237gmail.com')).toBe('cynthiaescalante237@gmail.com')
  })

  it('fixes common provider misspellings', () => {
    expect(salvageEmail('Ferdara2021@gemail.com')).toBe('ferdara2021@gmail.com')
    expect(salvageEmail('daguizramirezcarmen @Gmil.com')).toBe('daguizramirezcarmen@gmail.com')
  })

  it('pulls the address out of a labelled sentence', () => {
    expect(salvageEmail('Correo  lizcollad@gmail.com')).toBe('lizcollad@gmail.com')
    expect(salvageEmail('Correo electrónico es :\npedrorenelazo2024@gmail.com')).toBe('pedrorenelazo2024@gmail.com')
  })

  it('returns null for the genuinely unrecoverable', () => {
    expect(salvageEmail('@gmail.com')).toBeNull()
    expect(salvageEmail('Cp0625342@')).toBeNull()
    expect(salvageEmail('No tengo')).toBeNull()
    expect(salvageEmail('41')).toBeNull()
    expect(salvageEmail('')).toBeNull()
  })
})

describe('salvageEmail — dictated separators', () => {
  it('resolves "arroba" / "punto" spelled out', () => {
    expect(salvageEmail('juan arroba gmail punto com')).toBe('juan@gmail.com')
    expect(salvageEmail('ana perez arroba hotmail punto com')).toBe('anaperez@hotmail.com')
  })

  it('resolves "guion bajo" / "guion" in the local part', () => {
    expect(salvageEmail('ana guion bajo lopez arroba gmail punto com')).toBe('ana_lopez@gmail.com')
    expect(salvageEmail('luis guion perez arroba yahoo punto com')).toBe('luis-perez@yahoo.com')
  })
})

describe('resolveEmail', () => {
  it('extracts a clean address from anywhere in the text', () => {
    expect(resolveEmail('mi correo es ana@empresa.com.mx gracias')).toBe('ana@empresa.com.mx')
    expect(resolveEmail('JUAN.PEREZ@GMAIL.COM')).toBe('juan.perez@gmail.com')
  })

  it('falls back to salvage for a near-miss', () => {
    expect(resolveEmail('juan arroba gmail punto com')).toBe('juan@gmail.com')
    expect(resolveEmail('Gamalielreyes701@gmail')).toBe('gamalielreyes701@gmail.com')
  })

  it('returns null when there is no recoverable address', () => {
    expect(resolveEmail('no me acuerdo ahorita')).toBeNull()
    expect(resolveEmail('5512345678')).toBeNull()
  })
})

describe('isNoEmailAnswer', () => {
  it('recognises "I do not have an email"', () => {
    for (const s of ['No tengo', 'No tengo correo', 'No tengo correo electrónico', 'no poseo correo', 'sin correo', 'Alguna otra cosa no tengo correo']) {
      expect(isNoEmailAnswer(s)).toBe(true)
    }
  })

  it('does not swallow an actual address or an unrelated "no"', () => {
    expect(isNoEmailAnswer('x@gmail.com')).toBe(false)
    expect(isNoEmailAnswer('no')).toBe(false)
    expect(isNoEmailAnswer('Managua')).toBe(false)
    expect(isNoEmailAnswer('no me gusta')).toBe(false)
  })
})

describe('bareEmailLocalPart', () => {
  it('returns the user part typed without a domain', () => {
    expect(bareEmailLocalPart('juanperez')).toBe('juanperez')
    expect(bareEmailLocalPart('Juan.Perez89')).toBe('juan.perez89')
    expect(bareEmailLocalPart('juanperez@')).toBe('juanperez')
    expect(bareEmailLocalPart('juanperez @')).toBe('juanperez')
    expect(bareEmailLocalPart('mi correo es juanperez')).toBe('juanperez')
    expect(bareEmailLocalPart('Correo: ana_lopez')).toBe('ana_lopez')
  })

  it('ignores replies that are not a user part', () => {
    expect(bareEmailLocalPart('')).toBeNull()
    expect(bareEmailLocalPart('no')).toBeNull()
    expect(bareEmailLocalPart('hola')).toBeNull()
    expect(bareEmailLocalPart('gmail')).toBeNull()
    expect(bareEmailLocalPart('5512345678')).toBeNull()
    expect(bareEmailLocalPart('Juan Perez')).toBeNull()
    expect(bareEmailLocalPart('no me acuerdo')).toBeNull()
    expect(bareEmailLocalPart('juan@gmail.com')).toBeNull()
    expect(bareEmailLocalPart('juan@gm')).toBeNull()
  })
})

describe('buildEmailDomainSuggestion', () => {
  it('spells out each candidate and offers a short button per domain', () => {
    const { text, buttons } = buildEmailDomainSuggestion('juanperez')
    expect(text).toContain('juanperez@gmail.com')
    expect(text).toContain('juanperez@hotmail.com')
    expect(text).toContain('juanperez@outlook.com')
    expect(text).not.toContain('yahoo')
    expect(text).toContain('Sin un correo válido no podemos continuar')
    expect(buttons.flat()).toEqual([
      { text: '@gmail.com', callback_data: 'email:juanperez@gmail.com' },
      { text: '@hotmail.com', callback_data: 'email:juanperez@hotmail.com' },
      { text: '@outlook.com', callback_data: 'email:juanperez@outlook.com' },
    ])
    for (const b of buttons.flat()) expect(b.text.length).toBeLessThanOrEqual(20)
  })

  it('drops the buttons when a callback would pass 64 bytes, keeping the text', () => {
    const local = 'a'.repeat(60)
    const { text, buttons } = buildEmailDomainSuggestion(local)
    expect(buttons).toEqual([])
    expect(text).toContain(`${local}@gmail.com`)
  })
})

describe('emailFromCallback', () => {
  it('reads the address from a suggestion tap', () => {
    expect(emailFromCallback('email:juanperez@gmail.com')).toBe('juanperez@gmail.com')
  })

  it('returns null for other callbacks or a broken address', () => {
    expect(emailFromCallback(undefined)).toBeNull()
    expect(emailFromCallback('gender:Masculino')).toBeNull()
    expect(emailFromCallback('email:not-an-address')).toBeNull()
  })
})

describe('NO_EMAIL_HELP', () => {
  it('says the registration cannot go on without an email and links sign-up pages', () => {
    expect(NO_EMAIL_HELP).toContain('sin un correo no podemos completar tu inscripción')
    expect(NO_EMAIL_HELP).toContain(CREATE_EMAIL_LINKS.gmail)
    expect(NO_EMAIL_HELP).toContain(CREATE_EMAIL_LINKS.outlook)
  })
})
