import { describe, it, expect } from 'vitest'
import { resolveSurveyQuestions, surveyQuestionCount } from '@/lib/conversation/survey-plan'

describe('resolveSurveyQuestions / surveyQuestionCount — CAM (unchanged)', () => {
  it('resolves 19 questions for a CAM country, re-indexed 1..19', () => {
    const questions = resolveSurveyQuestions('Guatemala')
    expect(questions.length).toBe(19)
    expect(surveyQuestionCount('Guatemala')).toBe(19)
    questions.forEach((q, i) => expect(q.index).toBe(i + 1))
  })

  it('null/undefined country falls back to the same 19-question CAM list', () => {
    expect(resolveSurveyQuestions(null).length).toBe(19)
    expect(surveyQuestionCount(null)).toBe(19)
  })
})

describe('resolveSurveyQuestions / surveyQuestionCount — Ecuador', () => {
  const questions = resolveSurveyQuestions('Ecuador')

  it('resolves the shared prefix (8) + Ecuador scoring block (11) + shared suffix (4) = 23 questions', () => {
    // Ecuador's scoring block (doc/ecuador/flujo_kantar_ecuador.md §2, Q11–Q21):
    // healthInsurancePsh, monthlyIncome, dwellingFinishes, floorMaterial, householdSize,
    // vehicleCount, isPregnant, hasBabyUnder3, occupationPsh, educationPsh, internetAccess.
    // The sensitive-industry screener moved to Ficha Hogar; occupation is a single PSH Q.
    expect(questions.length).toBe(23)
    expect(surveyQuestionCount('Ecuador')).toBe(23)
  })

  it('is re-indexed 1..23 with no gaps', () => {
    questions.forEach((q, i) => expect(q.index).toBe(i + 1))
  })

  it('starts with the shared prefix in the same order as CAM', () => {
    const camPrefix = resolveSurveyQuestions('Guatemala').slice(0, 8).map((q) => q.fieldName)
    expect(questions.slice(0, 8).map((q) => q.fieldName)).toEqual(camPrefix)
  })

  it('ends with the same shared suffix (shopping/contact) as CAM', () => {
    const camSuffix = resolveSurveyQuestions('Guatemala').slice(-4).map((q) => q.fieldName)
    expect(questions.slice(-4).map((q) => q.fieldName)).toEqual(camSuffix)
  })

  it('places the 11 Ecuador-specific scoring fields between prefix and suffix, in spec order', () => {
    expect(questions.slice(8, 19).map((q) => q.fieldName)).toEqual([
      'healthInsurancePsh',
      'monthlyIncome',
      'dwellingFinishes',
      'floorMaterial',
      'householdSize',
      'vehicleCount',
      'isPregnant',
      'hasBabyUnder3',
      'occupationPsh',
      'educationPsh',
      'internetAccess',
    ])
  })

  it('has its own Q5 (neighborhood/parroquia) as a real, non-hidden field — unlike CAM', () => {
    const country = questions[1]
    expect(country.fieldName).toBe('country')
    const neighborhood = questions[4]
    expect(neighborhood.fieldName).toBe('neighborhood')
  })
})

describe('resolveSurveyQuestions / surveyQuestionCount — México (spec 015)', () => {
  const questions = resolveSurveyQuestions('México')

  it('resolves prefix (8) + México scoring block (10) + suffix (4) = 22', () => {
    expect(questions.length).toBe(22)
    expect(surveyQuestionCount('México')).toBe(22)
  })

  // internetServiceType llegó desde la Ficha Hogar con el ajuste del cliente del
  // 2026-09-28, y va pegada a homeInternet a propósito: son las dos preguntas de internet
  // consecutivas, y la segunda es la que puntúa.
  it('places the 10 México-specific scoring fields between prefix and suffix, in doc order (household size right after internet, matching the Excel)', () => {
    expect(questions.slice(8, 18).map((q) => q.fieldName)).toEqual([
      'educationHoh',
      'fullBathrooms',
      'vehicleCount',
      'homeInternet',
      'internetServiceType',
      'householdSize',
      'workers14Plus',
      'bedrooms',
      'isPregnant',
      'hasBabyUnder3',
    ])
  })

  it('does not ask conflictOfInterest in Phase 1 — it is asked once, in Ficha Hogar', () => {
    expect(questions.map((q) => q.fieldName)).not.toContain('conflictOfInterest')
  })

  it('does not ask codigoPostal in Phase 1 — it belongs to Ficha Hogar (doc §4 P2)', () => {
    expect(questions.map((q) => q.fieldName)).not.toContain('codigoPostal')
  })

  it('shares the prefix and suffix with CAM; colonia (Q5) is a real field like Ecuador', () => {
    const camPrefix = resolveSurveyQuestions('Guatemala').slice(0, 8).map((q) => q.fieldName)
    expect(questions.slice(0, 8).map((q) => q.fieldName)).toEqual(camPrefix)
    expect(questions[4].fieldName).toBe('neighborhood')
  })
})

describe('resolveSurveyQuestions — cross-country isolation', () => {
  it('Ecuador and CAM question counts differ, and neither list contains the other’s exclusive fields', () => {
    const ecuador = resolveSurveyQuestions('Ecuador').map((q) => q.fieldName)
    const cam = resolveSurveyQuestions('Honduras').map((q) => q.fieldName)
    expect(ecuador).not.toEqual(cam)
    expect(cam).not.toContain('conflictOfInterest')
    expect(cam).not.toContain('healthInsurancePsh')
    expect(ecuador).not.toContain('cars')
    expect(ecuador).not.toContain('domesticHelp')
    expect(ecuador).not.toContain('bedrooms')
  })

  it('México shares no exclusive scoring field with Ecuador, and CAM has none of México’s', () => {
    const mexico = resolveSurveyQuestions('México').map((q) => q.fieldName)
    const ecuador = resolveSurveyQuestions('Ecuador').map((q) => q.fieldName)
    const cam = resolveSurveyQuestions('Honduras').map((q) => q.fieldName)
    expect(mexico).toContain('educationHoh')
    expect(ecuador).not.toContain('educationHoh')
    expect(cam).not.toContain('educationHoh')
    expect(cam).not.toContain('codigoPostal')
    expect(mexico).not.toContain('healthInsurancePsh') // Ecuador-only
    expect(mexico).not.toContain('cars') // CAM-only
  })
})

describe('resolveSurveyQuestions — per-country question wording', () => {
  const scheduleText = (country: string | null) =>
    resolveSurveyQuestions(country).find((q) => q.fieldName === 'contactSchedule')?.text ?? ''

  it('México asks the contact schedule with the active-line notice', () => {
    expect(scheduleText('México')).toContain('¿En qué horario del día puedes ser contactado/a?')
    expect(scheduleText('México')).toContain('línea esté activa')
  })

  it('other countries keep the shared wording without the notice', () => {
    for (const country of ['Guatemala', 'Ecuador', null]) {
      expect(scheduleText(country)).toBe('¿En qué horario del día puedes ser contactado/a?')
    }
  })

  it('the override changes only the text — buttons stay shared', () => {
    const mx = resolveSurveyQuestions('México').find((q) => q.fieldName === 'contactSchedule')
    const gt = resolveSurveyQuestions('Guatemala').find((q) => q.fieldName === 'contactSchedule')
    expect(mx?.buttons).toEqual(gt?.buttons)
  })
})
