import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'

import { AdminError } from '@polo-ai/shared/admin'
import {
  getProjectAutomationsAdmin,
  projectAutomationsErrorCodeOf,
  ProjectAutomationsAdminUnavailableError,
} from '../admin-client'

/**
 * POO-496 PA-CORE-03: the project-automations admin adapter rides the same
 * CredentialManager + Bearer + 401 → refresh → retry contract as every other
 * admin client (project-skills / project-context posture). These tests pin:
 * - the happy path parses the generated contract response,
 * - an expired access token refreshes transparently and retries,
 * - "no admin configured" and "signed out" surface as the stable LOCAL
 *   `pauto_*` codes instead of generic failures,
 * - the response scope boundary refuses a foreign projectId.
 */

const ADMIN_URL = 'https://admin.test'

const ORIGINAL_FETCH = globalThis.fetch

interface RecordedTokenWrite {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

let storedTokens: {
  accessToken: string
  refreshToken: string
  expiresAt: number
  userId: string
  username: string
  displayName?: string
  role?: string
  groupIds?: string[]
} | null
let tokenWrites: RecordedTokenWrite[]
let configuredAdminUrl: string
let fetchPlan: Array<{ status: number; body: unknown }>
let refreshStatus: number
let seenPaths: string[]

mock.module('@polo-ai/shared/config', () => ({
  getAdminUrl: () => configuredAdminUrl,
}))

mock.module('@polo-ai/shared/credentials', () => ({
  getCredentialManager: () => ({
    getAdminTokens: async () => storedTokens,
    setAdminTokens: async (data: RecordedTokenWrite & { userId: string; username: string }) => {
      if (data.userId !== 'account-1') throw new Error('must never persist a foreign account')
      tokenWrites.push({ accessToken: data.accessToken, refreshToken: data.refreshToken, expiresAt: data.expiresAt })
      storedTokens = {
        ...storedTokens!,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
      }
    },
  }),
}))

beforeEach(() => {
  configuredAdminUrl = ADMIN_URL
  storedTokens = {
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    expiresAt: Date.now() + 60 * 60 * 1000,
    userId: 'account-1',
    username: 'member',
  }
  tokenWrites = []
  fetchPlan = []
  refreshStatus = 200
  seenPaths = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    void init
    if (url.includes('/api/auth/refresh')) {
      if (refreshStatus !== 200) {
        return new Response(JSON.stringify({ error: 'refresh rejected' }), { status: refreshStatus, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ accessToken: 'fresh-access', refreshToken: 'refresh-token-2', expiresIn: 900 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    seenPaths.push(url.slice(url.indexOf('/api')))
    const step = fetchPlan.shift()
      ?? { status: 500, body: { error: 'unexpected fetch during test' } }
    return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

const PROJECT_ID = 'prj_11111111'

function automationFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    projectId: PROJECT_ID,
    name: '周报整理',
    kind: 'scheduled',
    schedule: { freq: 'daily', time: '09:00' },
    trigger: null,
    instruction: '每周一早上 9 点做上周经营周报',
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    createdByAccountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
    createdAt: '2026-12-24T01:02:03.000Z',
    updatedAt: '2026-12-24T01:02:03.000Z',
    recentRecords: [],
    ...overrides,
  }
}

function listResponseFixture() {
  return {
    contractVersion: 1,
    projectId: PROJECT_ID,
    revision: 'a'.repeat(64),
    automations: [automationFixture()],
  }
}

describe('project-automations admin adapter', () => {
  it('lists automations through the signed-in member Bearer and parses the contract response', async () => {
    fetchPlan = [{ status: 200, body: listResponseFixture() }]
    const result = await getProjectAutomationsAdmin().listProjectAutomations(PROJECT_ID)
    expect(result.contractVersion).toBe(1)
    expect(result.automations).toHaveLength(1)
    expect(result.automations[0]!.name).toBe('周报整理')
    expect(seenPaths).toEqual([`/api/projects/${PROJECT_ID}/automations`])
    expect(tokenWrites).toHaveLength(0)
  })

  it('builds the keyset query (limit + beforeTs) for the run-record list', async () => {
    fetchPlan = [{
      status: 200,
      body: {
        contractVersion: 1,
        automationId: automationFixture().id,
        records: [],
        hasMore: false,
      },
    }]
    await getProjectAutomationsAdmin().listProjectAutomationRecords(
      PROJECT_ID,
      automationFixture().id,
      { limit: 20, beforeTs: '2026-12-24T01:02:03.000Z' },
    )
    expect(seenPaths[0]).toBe(
      `/api/projects/${PROJECT_ID}/automations/${automationFixture().id}/records?limit=20&beforeTs=2026-12-24T01%3A02%3A03.000Z`,
    )
  })

  it('refreshes an expired access token and retries the call transparently', async () => {
    storedTokens = {
      ...storedTokens!,
      accessToken: 'expired-access',
      expiresAt: Date.now() - 1000,
    }
    fetchPlan = [
      { status: 401, body: { error: 'pauto_signin_required', message: 'session expired' } },
      { status: 200, body: listResponseFixture() },
    ]
    const result = await getProjectAutomationsAdmin().listProjectAutomations(PROJECT_ID)
    expect(result.automations).toHaveLength(1)
    expect(tokenWrites).toHaveLength(1)
    expect(tokenWrites[0]!.accessToken).toBe('fresh-access')
    expect(tokenWrites[0]!.refreshToken).toBe('refresh-token-2')
    expect(tokenWrites[0]!.expiresAt).toBeGreaterThan(Date.now())
    // the original 401 attempt and the post-refresh retry both hit the same
    // business path; the refresh endpoint is not part of this log.
    expect(seenPaths).toHaveLength(2)
  })

  it('falls through with the original 401 when the refresh itself is rejected', async () => {
    refreshStatus = 401
    fetchPlan = [
      { status: 401, body: { error: 'pauto_signin_required', message: 'session expired' } },
    ]
    let caught: unknown = null
    try {
      await getProjectAutomationsAdmin().listProjectAutomations(PROJECT_ID)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AdminError)
    expect((caught as AdminError).status).toBe(401)
    expect(tokenWrites).toHaveLength(0)
  })

  it('answers pauto_admin_unreachable when no admin server is configured', async () => {
    configuredAdminUrl = ''
    let caught: unknown = null
    try {
      await getProjectAutomationsAdmin().listProjectAutomations(PROJECT_ID)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProjectAutomationsAdminUnavailableError)
    expect((caught as ProjectAutomationsAdminUnavailableError).code).toBe('pauto_admin_unreachable')
  })

  it('answers pauto_signed_out when no admin session is available', async () => {
    storedTokens = null
    let caught: unknown = null
    try {
      await getProjectAutomationsAdmin().listProjectAutomations(PROJECT_ID)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProjectAutomationsAdminUnavailableError)
    expect((caught as ProjectAutomationsAdminUnavailableError).code).toBe('pauto_signed_out')
  })

  it('refuses a list response that names a different project', async () => {
    fetchPlan = [{
      status: 200,
      body: { ...listResponseFixture(), projectId: 'prj_other' },
    }]
    await expect(getProjectAutomationsAdmin().listProjectAutomations(PROJECT_ID)).rejects.toThrow('scope boundary')
  })

  it('validates mutation inputs against the generated contract before the wire', async () => {
    // weekly without weekdays is rejected by the contract schema locally.
    let caught: unknown = null
    try {
      await getProjectAutomationsAdmin().createProjectAutomation(PROJECT_ID, {
        name: '周报',
        kind: 'scheduled',
        schedule: { freq: 'weekly', time: '09:00' },
        instruction: '做周报',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(seenPaths).toHaveLength(0)
  })

  it('extracts stable pauto_* codes from AdminError and nothing else', () => {
    expect(projectAutomationsErrorCodeOf(new AdminError('missing', 'pauto_not_found', { status: 404 }))).toBe('pauto_not_found')
    expect(projectAutomationsErrorCodeOf(new AdminError('nope', 'SERVER_ERROR'))).toBeNull()
    expect(projectAutomationsErrorCodeOf(new Error('plain'))).toBeNull()
    expect(projectAutomationsErrorCodeOf(null)).toBeNull()
  })
})
