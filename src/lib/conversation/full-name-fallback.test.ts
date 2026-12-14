import { describe, it, expect } from 'vitest'
import { fallbackFullName } from './full-name-fallback'

describe('fallbackFullName — accepts real names leads sent on 2026-12-11/13', () => {
  it.each([
    ['Erick Mejia', 'Erick Mejia'],
    ['Juan Alberto Lira Bonillas', 'Juan Alberto Lira Bonillas'],
    ['Mi nombre es Erika, apellido Medina Hernández', 'Erika Medina Hernández'],
    ['moisés peralta', 'Moisés Peralta'],
    ['Me llamo Ana María de la Cruz', 'Ana María de la Cruz'],
    ['Hola, soy Pedro Gómez.', 'Pedro Gómez'],
    ['Nombre: Luisa Fernanda Ruiz', 'Luisa Fernanda Ruiz'],
  ])('%s → %s', (input, expected) => {
    expect(fallbackFullName(input)).toBe(expected)
  })
})

describe('fallbackFullName — rejects replies that are not a name', () => {
  it.each([
    'Que es nombre y apellido',
    'Usted sabe leer no',
    '¿Para qué quieren mi nombre?',
    'Erick',
    'ya te lo dije',
    'Hola',
    '12345',
    'juan@gmail.com',
    '',
  ])('%s → null', (input) => {
    expect(fallbackFullName(input)).toBeNull()
  })
})
