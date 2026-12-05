import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ProjectDirectoryEntry } from '../project-directory'

/**
 * POO-196 R3 (P3/D6) — the home project directory device state: per-account
 * visit records in localStorage, recency-first ordering with a stable id
 * tiebreak, and the never-visited name/id fallback.
 *
 * POO-245 HOME-UI-02…05 — plus the per account+space DIRECTORY CACHE: the
 * key is a verified harness contract
 * (`poo196.projects:directory-cache:<accountId>:<productSpaceId>`), the
 * value is the wire-shaped ProjectDirectoryEntry array, every malformed
 * payload reads as "no cache", and the reset hook really deletes the keys.
 */

GlobalRegistrator.register()

const {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  readProjectDirectoryCache,
  readProjectVisitOrder,
  recordProjectVisit,
  rememberProjectDirectory,
  sortProjectDirectory,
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

describe('recordProjectVisit / readProjectVisitOrder', () => {
  it('orders the account records most-recent-first and isolates them per account', () => {
    recordProjectVisit('account-a', 'space-1', 1_000)
    recordProjectVisit('account-a', 'space-2', 3_000)
    recordProjectVisit('account-a', 'space-3', 2_000)
    // A second account must never see (or shape) account-a's order.
    recordProjectVisit('account-b', 'space-9', 5_000)

    expect(readProjectVisitOrder('account-a').map(record => record.productSpaceId))
      .toEqual(['space-2', 'space-3', 'space-1'])
    expect(readProjectVisitOrder('account-b').map(record => record.productSpaceId))
      .toEqual(['space-9'])
    expect(readProjectVisitOrder('account-unknown')).toEqual([])
  })

  it('re-entry moves a project to the front and keeps one record per project', () => {
    recordProjectVisit('account-a', 'space-1', 1_000)
    recordProjectVisit('account-a', 'space-2', 2_000)
    recordProjectVisit('account-a', 'space-1', 3_000)

    const order = readProjectVisitOrder('account-a')
    expect(order.map(record => record.productSpaceId)).toEqual(['space-1', 'space-2'])
    expect(order).toHaveLength(2)
  })

  it('breaks same-timestamp ties by stable productSpaceId', () => {
    recordProjectVisit('account-a', 'space-b', 1_000)
    recordProjectVisit('account-a', 'space-a', 1_000)

    expect(readProjectVisitOrder('account-a').map(record => record.productSpaceId))
      .toEqual(['space-a', 'space-b'])
  })

  it('survives a corrupted store and empty ids fail closed', () => {
    localStorage.setItem('poo196.projects:visit-order:account-a', '{not json')
    expect(readProjectVisitOrder('account-a')).toEqual([])
    recordProjectVisit('account-a', 'space-1', 1_000)
    expect(readProjectVisitOrder('account-a')).toHaveLength(1)

    recordProjectVisit('', 'space-1')
    recordProjectVisit('account-a', '')
    expect(readProjectVisitOrder('account-a')).toHaveLength(1)
  })
})

describe('sortProjectDirectory', () => {
  const entries = [
    { id: 'p-alpha', name: 'Alpha' },
    { id: 'p-beta', name: 'Beta' },
    { id: 'p-gamma', name: 'Gamma' },
    { id: 'p-delta', name: 'Delta' },
  ]

  it('visited projects lead by recency; unvisited follow by locale name then id', () => {
    const sorted = sortProjectDirectory(entries, [
      { productSpaceId: 'p-beta', lastEnteredAt: 1_000 },
      { productSpaceId: 'p-delta', lastEnteredAt: 2_000 },
    ], 'en')
    expect(sorted.map(entry => entry.id)).toEqual(['p-delta', 'p-beta', 'p-alpha', 'p-gamma'])
  })

  it('same-time visits tie-break by id; unknown visit ids are ignored', () => {
    const sorted = sortProjectDirectory(entries, [
      { productSpaceId: 'p-gamma', lastEnteredAt: 5_000 },
      { productSpaceId: 'p-alpha', lastEnteredAt: 5_000 },
      { productSpaceId: 'p-ghost', lastEnteredAt: 9_999 },
    ], 'en')
    expect(sorted.map(entry => entry.id)).toEqual(['p-alpha', 'p-gamma', 'p-beta', 'p-delta'])
  })

  it('without visits the order is the locale name comparison (zh-Hans pinyin here), id as the final tiebreak', () => {
    // Pinyin order puts 安 (an) before 北 (bei) — the byte/code-point order
    // would be the reverse, so this pins the locale-aware comparison.
    const chinese = [
      { id: 'a', name: '北京' },
      { id: 'b', name: '安全' },
    ]
    expect(sortProjectDirectory(chinese, [], 'zh-Hans').map(entry => entry.id)).toEqual(['b', 'a'])
    // Identical names fall back to the stable id order.
    const twins = [
      { id: 'id-2', name: '同项目' },
      { id: 'id-1', name: '同项目' },
    ]
    expect(sortProjectDirectory(twins, [], 'zh-Hans').map(entry => entry.id)).toEqual(['id-1', 'id-2'])
  })
})

describe('readProjectDirectoryCache / rememberProjectDirectory (POO-245)', () => {
  // The same wire-shaped projection pm:listProjects feeds the cards — every
  // field the enter-project path consumes is carried through the cache.
  const ENTRY: ProjectDirectoryEntry = {
    id: 'pj-cache',
    name: '缓存项目',
    purpose: '区域销售资料',
    instructions: '先看共享文件',
    role: 'member',
    memberCount: 5,
    organizationEnterpriseId: 'ent-org',
    organizationProductSpaceId: 'space-org',
  }

  it('writes through and reads back the SAME entries; keys match the harness contract verbatim', () => {
    rememberProjectDirectory('account-a', 'space-1', [ENTRY])
    // Key format is a verified harness contract — byte-for-byte.
    expect(localStorage.getItem('poo196.projects:directory-cache:account-a:space-1')).not.toBeNull()
    expect(readProjectDirectoryCache('account-a', 'space-1')).toEqual([ENTRY])
    // A different account+space key reads as its own cache, never the other's.
    expect(readProjectDirectoryCache('account-a', 'space-2')).toBeNull()
    expect(readProjectDirectoryCache('account-b', 'space-1')).toBeNull()
    // An EMPTY array is a verified cache too (not "no cache"): it must read
    // back as `[]` so the page can paint the honest empty face directly.
    rememberProjectDirectory('account-a', 'space-2', [])
    expect(readProjectDirectoryCache('account-a', 'space-2')).toEqual([])
  })

  it('a missing key, corrupted JSON, a non-array payload or a bad entry all read as "no cache"', () => {
    expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()

    localStorage.setItem('poo196.projects:directory-cache:account-a:space-1', '{not json')
    expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()

    localStorage.setItem('poo196.projects:directory-cache:account-a:space-1', JSON.stringify({ id: 'pj' }))
    expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()

    // One entry missing ANY core field fails the WHOLE read closed.
    for (const [field, value] of [
      ['id', 7],
      ['name', null],
      ['role', 'guest'],
      ['organizationEnterpriseId', 12],
      ['organizationProductSpaceId', undefined],
    ] as const) {
      const broken: Record<string, unknown> = { ...ENTRY }
      if (value === undefined) delete broken[field]
      else broken[field] = value
      localStorage.setItem(
        'poo196.projects:directory-cache:account-a:space-1',
        JSON.stringify([broken]),
      )
      expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()
    }

    // Empty ids are treated like any other unusable key scope.
    expect(readProjectDirectoryCache('', 'space-1')).toBeNull()
    expect(readProjectDirectoryCache('account-a', '')).toBeNull()
    rememberProjectDirectory('', 'space-1', [ENTRY])
    rememberProjectDirectory('account-a', '', [ENTRY])
    expect(localStorage.getItem('poo196.projects:directory-cache::space-1')).toBeNull()
  })

  it('__resetProjectDirectoryCacheForTests deletes the keys: all, per account, per account+space', () => {
    rememberProjectDirectory('account-a', 'space-1', [ENTRY])
    rememberProjectDirectory('account-a', 'space-2', [ENTRY])
    rememberProjectDirectory('account-b', 'space-1', [ENTRY])
    // Preserve an unrelated key to prove the sweep is prefix-scoped.
    localStorage.setItem('poo196.projects:visit-order:account-a', '{}')

    __resetProjectDirectoryCacheForTests('account-a', 'space-1')
    expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()
    expect(readProjectDirectoryCache('account-a', 'space-2')).toEqual([ENTRY])
    expect(readProjectDirectoryCache('account-b', 'space-1')).toEqual([ENTRY])

    __resetProjectDirectoryCacheForTests('account-a')
    expect(readProjectDirectoryCache('account-a', 'space-2')).toBeNull()
    expect(readProjectDirectoryCache('account-b', 'space-1')).toEqual([ENTRY])

    __resetProjectDirectoryCacheForTests()
    expect(localStorage.getItem('poo196.projects:directory-cache:account-b:space-1')).toBeNull()
    expect(localStorage.getItem('poo196.projects:visit-order:account-a')).toBe('{}')
  })

  it('rejects empty core ids and malformed optional fields (fail-closed) while accepting valid optional shapes', () => {
    // Valid minimal entry without optional fields, and with memberCount = 0.
    const minimal: ProjectDirectoryEntry = {
      id: 'pj-min',
      name: '最小项目',
      role: 'owner',
      organizationEnterpriseId: 'ent-org',
      organizationProductSpaceId: 'space-org',
    }
    rememberProjectDirectory('account-a', 'space-1', [minimal, { ...minimal, id: 'pj-zero', memberCount: 0 }])
    expect(readProjectDirectoryCache('account-a', 'space-1')).toEqual([
      minimal,
      { ...minimal, id: 'pj-zero', memberCount: 0 },
    ])

    // Empty core ids or corrupted optional fields must fail the cache read closed.
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['id empty', { ...ENTRY, id: '' }],
      ['organizationEnterpriseId empty', { ...ENTRY, organizationEnterpriseId: '' }],
      ['organizationProductSpaceId empty', { ...ENTRY, organizationProductSpaceId: '' }],
      ['purpose object', { ...ENTRY, purpose: {} }],
      ['purpose null', { ...ENTRY, purpose: null }],
      ['instructions number', { ...ENTRY, instructions: 42 }],
      ['instructions null', { ...ENTRY, instructions: null }],
      ['memberCount negative', { ...ENTRY, memberCount: -1 }],
      ['memberCount fractional', { ...ENTRY, memberCount: 1.5 }],
      ['memberCount string', { ...ENTRY, memberCount: '5' }],
      ['memberCount null', { ...ENTRY, memberCount: null }],
    ]
    for (const [, broken] of invalidCases) {
      localStorage.setItem(
        'poo196.projects:directory-cache:account-a:space-1',
        JSON.stringify([broken]),
      )
      expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()
    }

    // Non-finite numbers (JSON doesn't serialize NaN/Infinity directly, so also
    // verify an array carrying one good entry + one bad entry drops the whole cache).
    localStorage.setItem(
      'poo196.projects:directory-cache:account-a:space-1',
      JSON.stringify([ENTRY, { ...ENTRY, id: 'pj-bad', purpose: { nested: true } }]),
    )
    expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()
  })

  it('POO-269 D11: a PERSONAL row (no organizationEnterpriseId) passes the guard; an enterprise row with an EMPTY id still fails closed', () => {
    // Personal directory row: the key is absent entirely (the normalization
    // never writes it), everything else wire-shaped.
    const personal: Record<string, unknown> = {
      id: 'pj-personal',
      name: '默认项目',
      role: 'owner',
      memberCount: 1,
      organizationProductSpaceId: 'space-personal',
    }
    localStorage.setItem(
      'poo196.projects:directory-cache:account-a:space-personal',
      JSON.stringify([personal]),
    )
    expect(readProjectDirectoryCache('account-a', 'space-personal')).toEqual([personal as unknown as ProjectDirectoryEntry])

    // An enterprise row whose id is an EMPTY string is a broken projection —
    // presence still demands a non-empty value.
    localStorage.setItem(
      'poo196.projects:directory-cache:account-a:space-org',
      JSON.stringify([{ ...personal, id: 'pj-ent', organizationEnterpriseId: '', organizationProductSpaceId: 'space-org' }]),
    )
    expect(readProjectDirectoryCache('account-a', 'space-org')).toBeNull()
  })

  it('localStorage.getItem / setItem throwing never crashes and reads as "no cache"', () => {
    rememberProjectDirectory('account-a', 'space-1', [ENTRY])
    expect(readProjectDirectoryCache('account-a', 'space-1')).toEqual([ENTRY])

    const originalStorage = window.localStorage
    const throwingStorage = {
      length: 0,
      clear: () => {},
      key: () => null,
      removeItem: () => {},
      getItem: () => {
        throw new DOMException('storage denied', 'SecurityError')
      },
      setItem: () => {
        throw new DOMException('quota exceeded', 'QuotaExceededError')
      },
    } as Storage
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: throwingStorage,
    })
    try {
      expect(() => rememberProjectDirectory('account-a', 'space-1', [ENTRY])).not.toThrow()
      expect(readProjectDirectoryCache('account-a', 'space-1')).toBeNull()
    } finally {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: originalStorage,
      })
    }
    // Restored storage still holds the entry written before the fault.
    expect(readProjectDirectoryCache('account-a', 'space-1')).toEqual([ENTRY])
  })
})
