import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

/**
 * POO-430 U1 — the pin-order store (a USER PREFERENCE that only reorders the
 * home directory) and the visit-count onboarding trigger, both per-account
 * device-local records in the same fail-closed style as the visit records,
 * plus the pinned-first rule of sortProjectDirectory (pins lead, but WITHIN
 * each group the original visit-recency / name / id rules hold unchanged).
 */

GlobalRegistrator.register()

const {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  pinProject,
  readProjectPins,
  recordProjectVisit,
  readProjectVisitCount,
  sortProjectDirectory,
  unpinProject,
} = await import('../project-directory')

beforeEach(() => {
  localStorage.clear()
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
})

afterEach(() => {
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
})

describe('pinProject / unpinProject / readProjectPins', () => {
  it('writes the pin with its epoch moment under the per-account key and unpins it again', () => {
    pinProject('account-a', 'space-1', 5_000)
    expect(localStorage.getItem('poo196.projects:pin-order:account-a')).toBe('{"space-1":5000}')
    expect(readProjectPins('account-a')).toEqual([{ productSpaceId: 'space-1', pinnedAt: 5_000 }])

    unpinProject('account-a', 'space-1')
    expect(readProjectPins('account-a')).toEqual([])
    // Unpinning something that was never pinned is a silent no-op.
    unpinProject('account-a', 'space-never')
    expect(readProjectPins('account-a')).toEqual([])
  })

  it('a re-pin refreshes the pin moment (one record per project)', () => {
    pinProject('account-a', 'space-1', 1_000)
    pinProject('account-a', 'space-1', 2_000)
    expect(readProjectPins('account-a')).toEqual([{ productSpaceId: 'space-1', pinnedAt: 2_000 }])
  })

  it('orders most-recent-pinned first with the stable id tiebreak, isolated per account', () => {
    pinProject('account-a', 'space-b', 1_000)
    pinProject('account-a', 'space-c', 3_000)
    pinProject('account-a', 'space-a', 1_000)
    pinProject('account-b', 'space-9', 5_000)

    expect(readProjectPins('account-a').map(record => record.productSpaceId))
      .toEqual(['space-c', 'space-a', 'space-b'])
    expect(readProjectPins('account-b').map(record => record.productSpaceId)).toEqual(['space-9'])
    expect(readProjectPins('account-unknown')).toEqual([])
  })

  it('empty ids fail closed and never write a key', () => {
    pinProject('', 'space-1')
    pinProject('account-a', '')
    unpinProject('', 'space-1')
    unpinProject('account-a', '')
    expect(localStorage.getItem('poo196.projects:pin-order:')).toBeNull()
    expect(readProjectPins('')).toEqual([])
  })

  it('a corrupted store reads as an empty pin set, then keeps working', () => {
    localStorage.setItem('poo196.projects:pin-order:account-a', '{not json')
    expect(readProjectPins('account-a')).toEqual([])
    pinProject('account-a', 'space-1', 1_000)
    expect(readProjectPins('account-a')).toHaveLength(1)
  })

  it('drops malformed entries (non-numeric or negative pinnedAt) on load', () => {
    localStorage.setItem(
      'poo196.projects:pin-order:account-a',
      JSON.stringify({ 'space-bad': 'nope', 'space-neg': -5, 'space-ok': 1_000 }),
    )
    expect(readProjectPins('account-a')).toEqual([{ productSpaceId: 'space-ok', pinnedAt: 1_000 }])
  })

  it('bounds the pin set at 200, evicting the OLDEST pin first', () => {
    for (let index = 0; index < 201; index += 1) {
      pinProject('account-a', `space-${index}`, index + 1)
    }
    const pins = readProjectPins('account-a')
    expect(pins).toHaveLength(200)
    // The very first (oldest) pin was evicted; the newest is still present.
    expect(pins.some(record => record.productSpaceId === 'space-0')).toBe(false)
    expect(pins[0]).toEqual({ productSpaceId: 'space-200', pinnedAt: 201 })
    // Persisted payload is bounded too.
    const payload = JSON.parse(localStorage.getItem('poo196.projects:pin-order:account-a') ?? '{}') as Record<string, number>
    expect(Object.keys(payload)).toHaveLength(200)
  })

  it('__resetProjectVisitsForTests also drops the in-memory pins', () => {
    pinProject('account-a', 'space-1', 1_000)
    // Drop the persisted key first, so the read can only succeed from a
    // rebuilt (empty) store — a stale in-memory cache would resurrect the
    // pin (the visit-order lesson the directory-cache comments describe).
    localStorage.removeItem('poo196.projects:pin-order:account-a')
    __resetProjectVisitsForTests()
    expect(readProjectPins('account-a')).toEqual([])
  })
})

describe('readProjectVisitCount (POO-430 U1 onboarding trigger)', () => {
  it('counts successful entries per account, one number under the visit-count key', () => {
    expect(readProjectVisitCount('account-a')).toBe(0)
    recordProjectVisit('account-a', 'space-1', 1_000)
    recordProjectVisit('account-a', 'space-2', 2_000)
    recordProjectVisit('account-a', 'space-1', 3_000)
    expect(readProjectVisitCount('account-a')).toBe(3)
    expect(localStorage.getItem('poo196.projects:visit-count:account-a')).toBe('3')
    // The second account never sees (or bumps) account-a's count.
    recordProjectVisit('account-b', 'space-9', 4_000)
    expect(readProjectVisitCount('account-b')).toBe(1)
    expect(readProjectVisitCount('account-a')).toBe(3)
  })

  it('POO-430 Fix-B: a VETERAN device (visit-order records, no count key) seeds at the guide threshold (3) — the first-run guide never shows to an existing user', () => {
    // A device that entered projects BEFORE the U1 counter shipped: the
    // visit-order records exist, the count key was never written. Seeding 3
    // (the guide threshold) hides the guide; a genuinely fresh device has
    // neither record and reads 0.
    localStorage.setItem('poo196.projects:visit-order:account-vet', JSON.stringify({
      'space-1': 1_000,
      'space-2': 2_000,
    }))
    expect(localStorage.getItem('poo196.projects:visit-count:account-vet')).toBeNull()
    expect(readProjectVisitCount('account-vet')).toBe(3)
  })

  it('POO-430 Fix-B: a fresh device (neither record) still reads 0 — the guide trigger is untouched', () => {
    expect(localStorage.getItem('poo196.projects:visit-order:account-fresh')).toBeNull()
    expect(localStorage.getItem('poo196.projects:visit-count:account-fresh')).toBeNull()
    expect(readProjectVisitCount('account-fresh')).toBe(0)
  })

  it('failed entries are never counted (empty ids short-circuit before the increment)', () => {
    recordProjectVisit('', 'space-1')
    recordProjectVisit('account-a', '')
    expect(readProjectVisitCount('account-a')).toBe(0)
    expect(localStorage.getItem('poo196.projects:visit-count:account-a')).toBeNull()
    expect(readProjectVisitCount('')).toBe(0)
  })

  it('a corrupted or wrong-typed count reads as 0 and the next entry restarts from it', () => {
    localStorage.setItem('poo196.projects:visit-count:account-a', '{not json')
    expect(readProjectVisitCount('account-a')).toBe(0)
    localStorage.setItem('poo196.projects:visit-count:account-b', '"three"')
    expect(readProjectVisitCount('account-b')).toBe(0)
    localStorage.setItem('poo196.projects:visit-count:account-c', '-4')
    expect(readProjectVisitCount('account-c')).toBe(0)
    // Fractional garbage floors to a whole entry count instead of crashing.
    localStorage.setItem('poo196.projects:visit-count:account-d', '2.9')
    expect(readProjectVisitCount('account-d')).toBe(2)
    recordProjectVisit('account-d', 'space-1', 1_000)
    expect(readProjectVisitCount('account-d')).toBe(3)
    recordProjectVisit('account-a', 'space-1', 1_000)
    expect(readProjectVisitCount('account-a')).toBe(1)
  })
})

describe('sortProjectDirectory pinned-first (POO-430 U1)', () => {
  const entries = [
    { id: 'p-alpha', name: 'Alpha' },
    { id: 'p-beta', name: 'Beta' },
    { id: 'p-gamma', name: 'Gamma' },
    { id: 'p-delta', name: 'Delta' },
  ]

  it('pinned projects lead the whole list; the unpinned keep the visit-recency rules', () => {
    // gamma pinned (even with a very old pin moment) jumps ahead of both
    // visited projects; delta/beta keep recency order; alpha stays name-first
    // among the unvisited.
    const sorted = sortProjectDirectory(entries, [
      { productSpaceId: 'p-beta', lastEnteredAt: 1_000 },
      { productSpaceId: 'p-delta', lastEnteredAt: 2_000 },
    ], 'en', [{ productSpaceId: 'p-gamma', pinnedAt: 1 }])
    expect(sorted.map(entry => entry.id)).toEqual(['p-gamma', 'p-delta', 'p-beta', 'p-alpha'])
  })

  it('WITHIN the pinned group the original rules still apply (recency, then name/id)', () => {
    // alpha & beta are both pinned; beta was visited more recently, so beta
    // leads the pinned group. gamma (visited, unpinned) then delta, alpha-by-
    // name stay in the original order below.
    const sorted = sortProjectDirectory(entries, [
      { productSpaceId: 'p-beta', lastEnteredAt: 3_000 },
      { productSpaceId: 'p-gamma', lastEnteredAt: 1_000 },
    ], 'en', [
      { productSpaceId: 'p-alpha', pinnedAt: 9_000 },
      { productSpaceId: 'p-beta', pinnedAt: 2_000 },
    ])
    expect(sorted.map(entry => entry.id)).toEqual(['p-beta', 'p-alpha', 'p-gamma', 'p-delta'])
  })

  it('pin ids that are not in the directory are ignored, and no pins ≡ the original order', () => {
    // en name order is Alpha, Beta, Delta, Gamma — identical with and without
    // an irrelevant pin id.
    const sorted = sortProjectDirectory(entries, [], 'en', [{ productSpaceId: 'p-ghost', pinnedAt: 9_999 }])
    expect(sorted.map(entry => entry.id)).toEqual(['p-alpha', 'p-beta', 'p-delta', 'p-gamma'])
    expect(sortProjectDirectory(entries, [], 'en')).toEqual(sortProjectDirectory(entries, [], 'en', []))
  })

  it('is pure: the entries array is not mutated', () => {
    const original = [...entries]
    sortProjectDirectory(entries, [], 'en', [{ productSpaceId: 'p-gamma', pinnedAt: 1 }])
    expect(entries).toEqual(original)
  })
})
