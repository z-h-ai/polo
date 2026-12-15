import { afterEach, describe, expect, it, mock } from 'bun:test'
import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import {
  PROJECT_CONTRACT_VERSION_R2,
  type ListPersonalProjectsResponse,
  type PersonalProjectMutationResponse,
  type PersonalProjectSummary,
} from '@polo-ai/shared/protocol'
import { getProjectMembersAdmin } from '../admin-client'

/**
 * POO-269 U7b — the live adapter's four personal methods are wired to A2's
 * real client methods (they were the pre-A2 `pm_personal_projects_unsupported`
 * refusal stubs before this unit). These tests drive the LIVE adapter through
 * a mocked `globalThis.fetch`, so the real AdminClient's request/response
 * discipline is in the loop:
 * - the request rides GET/POST/PATCH
 *   `/api/client/product-spaces/{productSpaceId}/projects[/{projectId}]` with
 *   the signed-in session's Bearer token — `accountId` never appears on the
 *   wire (the backend identifies the account from the session);
 * - a parsed r2 success body rides through verbatim;
 * - the D8 shapes reject with the REAL AdminError forms the pm service
 *   classifies: an envelope-less 404 (NOT_FOUND + status 404) and a 2xx body
 *   that fails the strict r2 schema (SERVER_ERROR with NO status) — neither
 *   is ever folded into an empty list;
 * - `prj_name_conflict` (409) rides `AdminError.errorCode` verbatim;
 * - a network failure rejects too.
 *
 * Module mocks follow the `admin-client-refresh.test.ts` precedent (this
 * adapter only consumes `getAdminUrl` + `getCredentialManager`).
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-personal'
const PROJECT_ID = 'proj-personal-1'

/**
 * The credential store both the adapter's withAdmin snapshot AND its
 * tokenStore read. Mutable so the POO-382 refresh test can observe the
 * onTokensRefreshed persistence; resetFetchPlan restores the baseline tokens.
 */
let storedTokens: {
  accessToken: string
  refreshToken: string
  expiresAt: number
  userId: string
  username: string
}

const PERSONAL_PROJECT_ROW: PersonalProjectSummary = {
  id: PROJECT_ID,
  name: '我的求职准备',
  createdByAccountId: ACCOUNT_ID,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  myRole: 'owner',
  memberCount: 1,
}

const PERSONAL_LIST_RESPONSE: ListPersonalProjectsResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION_R2,
  productSpaceId: SPACE_ID,
  projects: [PERSONAL_PROJECT_ROW],
}

const PERSONAL_MUTATION_RESPONSE: PersonalProjectMutationResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION_R2,
  project: PERSONAL_PROJECT_ROW,
}

interface RecordedRequest {
  method: string
  url: string
  authorization: string | null
  body: unknown
}

let recorded: RecordedRequest[]
let respondWith: (method: string, url: string) => Response

mock.module('@polo-ai/shared/config', () => ({
  getAdminUrl: () => 'https://admin.test',
}))

mock.module('@polo-ai/shared/credentials', () => ({
  getCredentialManager: () => ({
    getAdminTokens: async () => storedTokens,
    setAdminTokens: async (data: {
      accessToken: string
      refreshToken: string
      expiresAt: number
      userId: string
      username: string
    }) => {
      storedTokens = { ...storedTokens, ...data }
    },
  }),
}))

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending
    return 'RESOLVED'
  } catch (error) {
    return error
  }
}

function resetFetchPlan(): void {
  storedTokens = {
    accessToken: 'live-access-token',
    refreshToken: 'refresh-token',
    expiresAt: Date.now() + 3_600_000,
    userId: ACCOUNT_ID,
    username: 'someone',
  }
  recorded = []
  // Default happy path: the bare GET /projects read answers the r2 list
  // envelope, everything else (the create POST + the single-project read and
  // PATCH) answers the r2 mutation envelope.
  respondWith = (method: string, url: string) => new Response(
    JSON.stringify(method === 'GET' && url.endsWith('/projects') ? PERSONAL_LIST_RESPONSE : PERSONAL_MUTATION_RESPONSE),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    let body: unknown
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body) } catch { body = init.body }
    }
    const method = init?.method ?? 'GET'
    recorded.push({
      method,
      url,
      authorization: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null,
      body,
    })
    return respondWith(method, url)
  }) as typeof fetch
}

resetFetchPlan()

afterEach(() => {
  resetFetchPlan()
})

describe('live adapter — personal methods ride the real client (POO-269 U7b)', () => {
  it('lists personal projects with the Bearer token and the space-scoped URL, accountId nowhere on the wire', async () => {
    const response = await getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID)
    expect(response).toEqual(PERSONAL_LIST_RESPONSE)
    expect(recorded).toEqual([{
      method: 'GET',
      url: `https://admin.test/api/client/product-spaces/${SPACE_ID}/projects`,
      authorization: 'Bearer live-access-token',
      body: undefined,
    }])
  })

  it('creates a personal project with the command verbatim and returns the mutation response', async () => {
    const command = { name: '我的求职准备', instructions: '优先整理简历与面试记录' }
    const response = await getProjectMembersAdmin().createPersonalProject(ACCOUNT_ID, SPACE_ID, command)
    expect(response).toEqual(PERSONAL_MUTATION_RESPONSE)
    expect(recorded).toEqual([{
      method: 'POST',
      url: `https://admin.test/api/client/product-spaces/${SPACE_ID}/projects`,
      authorization: 'Bearer live-access-token',
      body: command,
    }])
  })

  it('reads one personal project through the encoded projectId path', async () => {
    const response = await getProjectMembersAdmin().getPersonalProject(ACCOUNT_ID, SPACE_ID, PROJECT_ID)
    expect(response).toEqual(PERSONAL_MUTATION_RESPONSE)
    expect(recorded).toEqual([{
      method: 'GET',
      url: `https://admin.test/api/client/product-spaces/${SPACE_ID}/projects/${PROJECT_ID}`,
      authorization: 'Bearer live-access-token',
      body: undefined,
    }])
  })

  it('patches a personal project with the update command', async () => {
    const command = { name: '我的求职准备（2026）' }
    const response = await getProjectMembersAdmin().updatePersonalProject(ACCOUNT_ID, SPACE_ID, PROJECT_ID, command)
    expect(response).toEqual(PERSONAL_MUTATION_RESPONSE)
    expect(recorded).toEqual([{
      method: 'PATCH',
      url: `https://admin.test/api/client/product-spaces/${SPACE_ID}/projects/${PROJECT_ID}`,
      authorization: 'Bearer live-access-token',
      body: command,
    }])
  })

  // POO-382 PFR-45: the adapter now rides the 401 → refresh → retry contract
  // — one lapsed access token must turn into exactly one refresh wire call,
  // a persisted tokenStore write, and a successful retry with the fresh
  // token, instead of the raw 401 the panel used to show.
  it('refreshes once on a 401 and retries the read with the fresh token (POO-382 PFR-45)', async () => {
    let listReads = 0
    let refreshCalls = 0
    respondWith = (method, url) => {
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls += 1
        return new Response(JSON.stringify({
          accessToken: 'refreshed-access-token',
          refreshToken: 'rotated-refresh-token',
          expiresIn: 3600,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (method === 'GET' && url.endsWith('/projects')) {
        listReads += 1
        if (listReads === 1) {
          return new Response(JSON.stringify({ errorCode: 'TOKEN_EXPIRED', message: 'expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify(PERSONAL_LIST_RESPONSE), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(PERSONAL_MUTATION_RESPONSE), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const response = await getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID)

    expect(response).toEqual(PERSONAL_LIST_RESPONSE)
    // Exactly one refresh; the retried read carries the fresh token.
    expect(refreshCalls).toBe(1)
    expect(listReads).toBe(2)
    expect(recorded.map(call => `${call.method} ${call.url} ${call.authorization}`)).toEqual([
      `GET https://admin.test/api/client/product-spaces/${SPACE_ID}/projects Bearer live-access-token`,
      'POST https://admin.test/api/auth/refresh null',
      `GET https://admin.test/api/client/product-spaces/${SPACE_ID}/projects Bearer refreshed-access-token`,
    ])
    // onTokensRefreshed persisted the rotated tokens into the store.
    expect(storedTokens.accessToken).toBe('refreshed-access-token')
    expect(storedTokens.refreshToken).toBe('rotated-refresh-token')
    expect(storedTokens.userId).toBe(ACCOUNT_ID)
  })
})

describe('live adapter — the D8 failure shapes, as the REAL client raises them (U7b)', () => {
  it('an envelope-less 404 (an admin without the r2 routes) rejects with NOT_FOUND + status 404 — never an empty list', async () => {
    respondWith = () => new Response(JSON.stringify({ message: 'Not Found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
    const rejection = await rejectionOf(getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID))
    expect(rejection).not.toBe('RESOLVED')
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('NOT_FOUND')
    expect((rejection as AdminError).status).toBe(404)
  })

  it('a 2xx body that is not r2 rejects with SERVER_ERROR and NO status — never an empty list', async () => {
    // An old admin that answers the unknown path with 200 and its own envelope.
    respondWith = () => new Response(JSON.stringify({ projects: [], contractVersion: 'poo196-v1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    const rejection = await rejectionOf(getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID))
    expect(rejection).not.toBe('RESOLVED')
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('SERVER_ERROR')
    expect((rejection as AdminError).status).toBeUndefined()
  })

  it('create answers prj_name_conflict verbatim on the AdminError (409)', async () => {
    respondWith = () => new Response(JSON.stringify({ error: 'prj_name_conflict' }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    })
    const rejection = await rejectionOf(
      getProjectMembersAdmin().createPersonalProject(ACCOUNT_ID, SPACE_ID, { name: '同名项目' }),
    )
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('prj_name_conflict')
    expect((rejection as AdminError).status).toBe(409)
  })

  it('a network failure rejects — never an empty list', async () => {
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
      throw new Error('connection reset')
    }) as unknown as typeof fetch
    const rejection = await rejectionOf(getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID))
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('NETWORK_ERROR')
    // POO-382: the adapter now opts into the 24s read-retry budget, so a
    // GET NETWORK_ERROR is retried (500/1000/2000ms backoffs) before it
    // surfaces — still a rejection, never an empty list.
  }, 30_000)

  it('a client-side timeout raises TIMEOUT with NO status — the real client deadline path (U7b review)', async () => {
    // The live adapter pins the production 15s budget; the timeout MECHANISM
    // is the real AdminClient's own deadline race, so the shape is pinned at
    // a 40ms budget on the same client (support-configuration.test.ts
    // precedent) instead of a 15-second test.
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })) as unknown as typeof fetch
    const rejection = await rejectionOf(
      new AdminClient('https://admin.test', { requestTimeoutMs: 40 }).listPersonalProjects('live-access-token', SPACE_ID),
    )
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('TIMEOUT')
    expect((rejection as AdminError).status).toBeUndefined()
  })

  it('a 2xx HTML body rejects with SERVER_ERROR and NO status — never an empty list (U7b review)', async () => {
    respondWith = () => new Response('<html>not an r2 envelope</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    })
    const rejection = await rejectionOf(getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID))
    expect(rejection).toBeInstanceOf(AdminError)
    expect((rejection as AdminError).errorCode).toBe('SERVER_ERROR')
    expect((rejection as AdminError).status).toBeUndefined()
  })

  it('a 404 / 503 with an HTML body rejects WITH its status — a 5xx bad body is never the unsupported shape (U7b review)', async () => {
    // The status on the AdminError is exactly what keeps the pm service from
    // folding a bad-bodied 5xx into `pm_personal_projects_unsupported` (and
    // what makes the envelope-less 404 the ONLY bodyless-404 unsupported
    // shape). This is the sole regression pin for that distinction.
    // POO-382: the 503 leg is a retryable SERVER_ERROR under the adapter's
    // 24s read-retry budget, so it surfaces only after the backoff schedule —
    // hence the raised per-test timeout (the 404 leg stays single-attempt).
    for (const status of [404, 503]) {
      respondWith = () => new Response('<html>gateway exploded</html>', {
        status,
        headers: { 'Content-Type': 'text/html' },
      })
      const rejection = await rejectionOf(getProjectMembersAdmin().listPersonalProjects(ACCOUNT_ID, SPACE_ID))
      expect(rejection).toBeInstanceOf(AdminError)
      expect((rejection as AdminError).status).toBe(status)
      expect((rejection as AdminError).errorCode).toBe(status === 404 ? 'NOT_FOUND' : 'SERVER_ERROR')
    }
  }, 30_000)
})
