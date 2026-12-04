import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  PC_PRODUCT_SPACE_CONTEXT_REQUIRED,
  __requireProjectContextScopeForTests,
  pcCapabilities,
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import type { ProjectContextAdmin } from '../admin-client'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'

/**
 * POO-269 D7 — the project-context gate's PERSONAL branch.
 *
 * The committed personal space now serves the same asset surface as the
 * enterprise space (PSP-07): the gate opens, `canManage` is constantly true
 * (a personal space summary has no `role`; the signed-in account is its single
 * owner), and every admin call still re-proves the committed space per call.
 * The enterprise branch is pinned unchanged, and no committed space at all
 * still fails closed.
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PERSONAL_SPACE_ID = 'space-personal'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Test Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const PERSONAL_SPACE = {
  id: PERSONAL_SPACE_ID,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as TrustedProductSpaceSummary

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      // getBoundWorkspace resolves the caller workspace through this list.
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

function commitEnterpriseFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
}

function commitPersonalFence(): void {
  setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== PERSONAL_SPACE_ID) return null
    return PERSONAL_SPACE
  })
}

beforeEach(() => {
  commitEnterpriseFence()
})

afterEach(() => {
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('pc gate — committed personal space (POO-269 D7)', () => {
  it('serves pcCapabilities from the personal space and addresses the admin adapter with the personal space id', async () => {
    commitPersonalFence()
    const calls: Array<{ productSpaceId: string; projectId: string }> = []
    setProjectContextAdminForTests({
      capabilities: async (productSpaceId: string, projectId: string) => {
        calls.push({ productSpaceId, projectId })
        return { library: { status: 'ready' }, canShare: true, canManage: true }
      },
    } as unknown as ProjectContextAdmin)

    const response = await pcCapabilities(makeDeps(), ctx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: PERSONAL_SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(calls).toEqual([{ productSpaceId: PERSONAL_SPACE_ID, projectId: PROJECT_ID }])
    expect(response).toEqual({ library: { status: 'ready' }, canShare: true, canManage: true })
  })

  it('produces canManage=true for the personal space (a personal summary has no role)', async () => {
    commitPersonalFence()
    const scope = await __requireProjectContextScopeForTests(ctx(), WORKSPACE_ID, makeDeps())
    // `id` is a branded opaque id — flatten through String() for the assert.
    expect(String(scope.space.id)).toBe(PERSONAL_SPACE_ID)
    expect(scope.space.kind).toBe('personal')
    expect(scope.canManage).toBe(true)
  })

  it('still refuses a productSpaceId other than the committed personal one', async () => {
    commitPersonalFence()
    setProjectContextAdminForTests({
      capabilities: async () => {
        throw new Error('not used in this test')
      },
    } as unknown as ProjectContextAdmin)
    try {
      await pcCapabilities(makeDeps(), ctx(), {
        workspaceId: WORKSPACE_ID,
        productSpaceId: 'space-foreign',
        projectId: PROJECT_ID,
      })
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('pc_forbidden')
    }
  })
})

describe('pc gate — enterprise branch unchanged', () => {
  it('keeps enterprise role-derived canManage and serves capabilities as before', async () => {
    const calls: Array<{ productSpaceId: string; projectId: string }> = []
    setProjectContextAdminForTests({
      capabilities: async (productSpaceId: string, projectId: string) => {
        calls.push({ productSpaceId, projectId })
        return { library: { status: 'ready' }, canShare: true, canManage: false }
      },
    } as unknown as ProjectContextAdmin)

    const scope = await __requireProjectContextScopeForTests(ctx(), WORKSPACE_ID, makeDeps())
    expect(String(scope.space.id)).toBe(SPACE_ID)
    expect(scope.space.kind).toBe('enterprise')
    // role: 'member' — unchanged owner/manager rule.
    expect(scope.canManage).toBe(false)

    const response = await pcCapabilities(makeDeps(), ctx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
    })
    expect(calls).toEqual([{ productSpaceId: SPACE_ID, projectId: PROJECT_ID }])
    expect(response).toEqual({ library: { status: 'ready' }, canShare: true, canManage: false })
  })
})

describe('pc gate — no committed space fails closed', () => {
  it('rejects with PRODUCT_SPACE_CONTEXT_REQUIRED when no fence is committed', async () => {
    setRuntimeActiveProductSpace(null)
    setProjectContextAdminForTests({
      capabilities: async () => {
        throw new Error('not used in this test')
      },
    } as unknown as ProjectContextAdmin)
    try {
      await pcCapabilities(makeDeps(), ctx(), {
        workspaceId: WORKSPACE_ID,
        productSpaceId: PERSONAL_SPACE_ID,
        projectId: PROJECT_ID,
      })
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe(PC_PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
  })
})
