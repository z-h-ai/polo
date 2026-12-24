import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'

import { getProjectContextAdmin } from '../admin-client'

/**
 * POO-504 C5-a — the withAdmin wiring passes `noRetryErrorCodes:
 * ['pc_feature_disabled']` to the AdminClient. The existing write-probe tests
 * stub the CAPABILITIES answer wholesale, so they never touch this option —
 * this file drives the REAL AdminClient over a planned globalThis.fetch:
 *
 * - a 503 whose body carries the deterministic `pc_feature_disabled` code
 *   surfaces after EXACTLY ONE attempt (the config verdict, not an outage —
 *   retrying it burned the whole 24s budget per send-path probe before);
 * - a 503 with the TRANSIENT `pc_library_not_ready` still retries (the
 *   second planned attempt answers 200).
 */

const VALID_CAPABILITIES = {
  featureEnabled: true,
  role: 'member' as const,
  canManage: false,
  canShare: true,
  library: { status: 'ready' as const },
  limits: { maxUploadBytes: 1024, downloadUrlTtlSeconds: 60 },
}

const ORIGINAL_FETCH = globalThis.fetch

let storedTokens: {
  accessToken: string
  refreshToken: string
  expiresAt: number
  userId: string
  username: string
} | null
let fetchPlan: Array<{ status: number; body: unknown }>
let requests: Array<{ method: string; url: string }>

mock.module('@polo-ai/shared/config', () => ({
  getAdminUrl: () => 'https://admin.test',
}))

mock.module('@polo-ai/shared/credentials', () => ({
  getCredentialManager: () => ({
    getAdminTokens: async () => storedTokens,
    setAdminTokens: async () => {},
  }),
}))

beforeEach(() => {
  storedTokens = {
    accessToken: 'live-access',
    refreshToken: 'refresh-token-1',
    expiresAt: Date.now() + 600_000,
    userId: 'account-1',
    username: 'member',
  }
  fetchPlan = []
  requests = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    void init
    if (url.includes('/api/auth/refresh')) {
      return new Response(JSON.stringify({ accessToken: 'fresh-access', refreshToken: 'refresh-token-2', expiresIn: 900 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    requests.push({ method: init?.method ?? 'GET', url })
    const step = fetchPlan.shift()
      ?? { status: 500, body: { error: 'unexpected fetch during test' } }
    return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('POO-504 C5-a: the noRetryErrorCodes wiring rides the REAL AdminClient', () => {
  it('a 503 pc_feature_disabled surfaces after EXACTLY ONE request (no retry)', async () => {
    // The second planned entry answers 200 — it must stay UNUSED when the
    // no-retry wiring holds (a retry would consume it and resolve).
    fetchPlan = [
      { status: 503, body: { error: 'Project context is disabled for this deployment', code: 'pc_feature_disabled' } },
      { status: 200, body: VALID_CAPABILITIES },
    ]
    await expect(getProjectContextAdmin().capabilities('space-1', 'prj_abc'))
      .rejects.toMatchObject({ errorCode: 'pc_feature_disabled' })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.method).toBe('GET')
  })

  it('a 503 pc_library_not_ready still retries (transient — the next attempt answers 200)', async () => {
    fetchPlan = [
      { status: 503, body: { error: 'The library is organizing', code: 'pc_library_not_ready' } },
      { status: 200, body: VALID_CAPABILITIES },
    ]
    const result = await getProjectContextAdmin().capabilities('space-1', 'prj_abc')
    expect(result).toEqual(VALID_CAPABILITIES)
    expect(requests).toHaveLength(2)
  })
})
