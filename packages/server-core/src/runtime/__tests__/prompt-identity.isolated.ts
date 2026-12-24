/**
 * POO-487 IDNC-07 — the system prompt's identity-name resolver: the Name line
 * comes from the CURRENT conversation space (enterprise → that space's
 * membership name; personal/no space → account displayName; all empty → no
 * Name line at all). prefs.name is never read.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'

// The REAL preferences module (one instance for the whole file) — the mocked
// barrel forwards to it so prompt-identity.ts and the prompt layer share the
// same seam state.
import {
  formatPreferencesForPrompt as realFormatPreferencesForPrompt,
  resolvePromptIdentityName as realResolvePromptIdentityName,
  setPromptIdentityNameReader as realSetPromptIdentityNameReader,
} from '../../../../shared/src/config/preferences'

// The resolver reads the verified product-space list through the shared
// config storage — stub it per-test (no files touched).
let fakeSpaces: Array<{ id: string; kind: string; enterpriseId?: string }> = []
mock.module('@polo-ai/shared/config', () => ({
  getProductSpaceContextStorage: (accountId: string) => {
    void accountId
    return { verifiedContext: { list: { productSpaces: fakeSpaces } } }
  },
  setPromptIdentityNameReader: realSetPromptIdentityNameReader,
  resolvePromptIdentityName: realResolvePromptIdentityName,
  formatPreferencesForPrompt: realFormatPreferencesForPrompt,
}))

const {
  cachePromptIdentityProfile,
  clearPromptIdentityProfile,
  isPromptIdentityProfileFresh,
  registerPromptIdentityRefresher,
  resolvePromptIdentityForScope,
} = await import('../prompt-identity')

const PROFILE = {
  displayName: '王工',
  avatarUrl: '/api/avatars/user-1?v=abcd1234',
  phoneMasked: '139****1234',
  spaces: [
    { enterpriseId: 'ent-1', enterpriseName: '道客', name: '王工（企业端）' },
    { enterpriseId: 'ent-2', enterpriseName: '另一家', name: null },
  ],
}

const PERSONAL = { id: 'space-personal', kind: 'personal' }
const ENTERPRISE1 = { id: 'space-ent-1', kind: 'enterprise', enterpriseId: 'ent-1' }
const ENTERPRISE2 = { id: 'space-ent-2', kind: 'enterprise', enterpriseId: 'ent-2' }

beforeEach(() => {
  fakeSpaces = []
  realSetPromptIdentityNameReader(resolvePromptIdentityForScope)
})

describe('resolvePromptIdentityForScope (IDNC-07)', () => {
  it("enterprise space → THAT space's membership name", () => {
    cachePromptIdentityProfile('user-1', PROFILE)
    fakeSpaces = [PERSONAL, ENTERPRISE1, ENTERPRISE2]
    expect(resolvePromptIdentityForScope('user-1', 'space-ent-1')).toBe('王工（企业端）')
    // ent-2's membership name is null → falls to the account name.
    expect(resolvePromptIdentityForScope('user-1', 'space-ent-2')).toBe('王工')
  })

  it('personal / no space → the account displayName', () => {
    cachePromptIdentityProfile('user-1', PROFILE)
    fakeSpaces = [PERSONAL]
    expect(resolvePromptIdentityForScope('user-1', 'space-personal')).toBe('王工')
    expect(resolvePromptIdentityForScope('user-1', undefined)).toBe('王工')
    // Unknown space id — personal-space name (fail-open to the account name).
    expect(resolvePromptIdentityForScope('user-1', 'space-unknown')).toBe('王工')
  })

  it('all empty → null (no Name line injected)', () => {
    cachePromptIdentityProfile('user-2', {
      displayName: null,
      avatarUrl: null,
      phoneMasked: null,
      spaces: [{ enterpriseId: 'ent-1', enterpriseName: '道客', name: null }],
    })
    fakeSpaces = [ENTERPRISE1]
    expect(resolvePromptIdentityForScope('user-2', 'space-ent-1')).toBeNull()
    expect(resolvePromptIdentityForScope('user-2', undefined)).toBeNull()
    // No cached profile at all → null.
    expect(resolvePromptIdentityForScope('user-never-cached', 'space-ent-1')).toBeNull()
    expect(resolvePromptIdentityForScope(undefined, 'space-ent-1')).toBeNull()
  })
})

// POO-487 review D5/C3: the synchronous resolver answers a STALE cache from
// the old value but triggers ONE single-flight refresher; once it lands, the
// next turn reads fresh.
describe('prompt-identity freshness + stale refresh (review D5/C3)', () => {
  it('a stale cache answers from the old value and triggers exactly one refresh', async () => {
    cachePromptIdentityProfile('user-9', PROFILE)
    fakeSpaces = [PERSONAL]
    const refreshes: string[] = []
    let release!: () => void
    const gate = new Promise<void>(done => { release = done })
    registerPromptIdentityRefresher(async accountId => {
      refreshes.push(accountId)
      await gate
      cachePromptIdentityProfile(accountId, { ...PROFILE, displayName: '王工新鲜' })
    })
    const realNow = Date.now
    Date.now = () => realNow() + 10 * 60_000
    try {
      expect(isPromptIdentityProfileFresh('user-9')).toBe(false)
      // THIS call still answers from the cached value (the seam is synchronous).
      expect(resolvePromptIdentityForScope('user-9', 'space-personal')).toBe('王工')
      // In flight: a second stale read does NOT stack another refresh.
      expect(resolvePromptIdentityForScope('user-9', 'space-personal')).toBe('王工')
      release()
      await gate
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(refreshes).toEqual(['user-9'])
      // The refreshed projection feeds the NEXT read.
      expect(isPromptIdentityProfileFresh('user-9')).toBe(true)
      expect(resolvePromptIdentityForScope('user-9', 'space-personal')).toBe('王工新鲜')
    } finally {
      Date.now = realNow
      registerPromptIdentityRefresher(null)
      clearPromptIdentityProfile('user-9')
    }
  })

  it('an empty enterprise membership name still falls back to the account name while stale', async () => {
    cachePromptIdentityProfile('user-10', {
      displayName: '王工',
      avatarUrl: null,
      phoneMasked: null,
      spaces: [{ enterpriseId: 'ent-1', enterpriseName: '道客', name: null }],
    })
    fakeSpaces = [ENTERPRISE1]
    const realNow = Date.now
    Date.now = () => realNow() + 10 * 60_000
    registerPromptIdentityRefresher(async () => {})
    try {
      expect(isPromptIdentityProfileFresh('user-10')).toBe(false)
      // The stale-trigger refresh fires async; THIS call keeps the fallback order.
      expect(resolvePromptIdentityForScope('user-10', 'space-ent-1')).toBe('王工')
    } finally {
      Date.now = realNow
      registerPromptIdentityRefresher(null)
      clearPromptIdentityProfile('user-10')
    }
  })
})

describe('formatPreferencesForPrompt identity Name line (IDNC-07)', () => {
  it('injects the identity name; never reads prefs.name', () => {
    const prompt = realFormatPreferencesForPrompt({ identityName: '王工（企业端）' })
    expect(prompt).toContain('- Name: 王工（企业端）')
  })

  it('an empty identity name emits NO Name line (全空不注入称呼句)', () => {
    const prompt = realFormatPreferencesForPrompt({ identityName: null })
    expect(prompt).not.toContain('- Name:')
  })

  it('the prompt still carries timezone and language lines', () => {
    const prompt = realFormatPreferencesForPrompt({ identityName: '王工' })
    expect(prompt).toContain('- Timezone:')
    expect(prompt).toContain('- Preferred language:')
  })

  it('the shared seam resolves through the installed reader', () => {
    cachePromptIdentityProfile('user-1', PROFILE)
    fakeSpaces = [PERSONAL, ENTERPRISE1]
    expect(realResolvePromptIdentityName({ accountId: 'user-1', productSpaceId: 'space-ent-1' }))
      .toBe('王工（企业端）')
    expect(realResolvePromptIdentityName({ accountId: 'user-1', productSpaceId: 'space-personal' }))
      .toBe('王工')
  })
})
