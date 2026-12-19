import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

/**
 * POO-430 U1 — the home onboarding-guide one-shot state, stored via the
 * craft- KEYS registry (the whatsNewLastSeenVersion precedent). Reading is
 * wire-guarded: any corrupted or wrong-typed payload reads as {} (no state),
 * and the closed/acted markers merge instead of clobbering each other.
 */

GlobalRegistrator.register()

const {
  markHomeOnboardingActed,
  markHomeOnboardingClosed,
  readHomeOnboardingState,
} = await import('../home-onboarding')

const STORAGE_KEY = 'craft-home-onboarding-guide'

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
})

describe('readHomeOnboardingState / markHomeOnboarding* (POO-430 U1)', () => {
  it('reads {} before anything was stored', () => {
    expect(readHomeOnboardingState()).toEqual({})
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('markHomeOnboardingClosed persists a numeric closedAt under the craft- key', () => {
    markHomeOnboardingClosed(1_000)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('{"closedAt":1000}')
    expect(readHomeOnboardingState()).toEqual({ closedAt: 1_000 })
  })

  it('markHomeOnboardingActed merges with a previous closedAt (and vice versa)', () => {
    markHomeOnboardingClosed(1_000)
    markHomeOnboardingActed(2_000)
    expect(readHomeOnboardingState()).toEqual({ closedAt: 1_000, actedAt: 2_000 })

    localStorage.clear()
    markHomeOnboardingActed(3_000)
    markHomeOnboardingClosed(4_000)
    expect(readHomeOnboardingState()).toEqual({ actedAt: 3_000, closedAt: 4_000 })
  })

  it('a corrupted store, wrong types and arrays all read as {}', () => {
    for (const raw of [
      '{not json',
      '"a string"',
      '42',
      'null',
      '[]',
      '["closedAt"]',
      JSON.stringify({ closedAt: 'yesterday' }),
      JSON.stringify({ actedAt: null }),
      JSON.stringify({ closedAt: 1, actedAt: {} }),
      JSON.stringify({ unexpected: 1 }),
    ]) {
      localStorage.setItem(STORAGE_KEY, raw)
      expect(readHomeOnboardingState()).toEqual({})
    }
  })

  it('a valid payload with only actedAt passes the guard unchanged', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ actedAt: 7 }))
    expect(readHomeOnboardingState()).toEqual({ actedAt: 7 })
  })

  it('marking after a corrupted store repairs the value from {} (fail-closed merge)', () => {
    localStorage.setItem(STORAGE_KEY, '{not json')
    markHomeOnboardingActed(5_000)
    expect(readHomeOnboardingState()).toEqual({ actedAt: 5_000 })
  })
})
