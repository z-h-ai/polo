import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  AdminError,
  classifyAdminAuthorizationFailure,
} from '@polo-ai/shared/admin'
import type { LlmConnection } from '@polo-ai/shared/config'
import type { SessionEventEnvelope, SessionToolCallRequest } from '../../../../../packages/sdk/src/protocol'
import {
  AppSdkSessionManager,
  createPiSandboxBackendFactory,
  type SessionOwnerContext,
} from '../app-sdk-session'
import { AppSdkStorage } from '../app-sdk-storage'
import { AppBillingOutbox } from '../local-app-runtime/app-billing-outbox'
import {
  LocalAppRuntimeCoordinator,
  type CoordinatorAdminAdapter,
} from '../local-app-runtime/runtime-coordinator'

const PI_SERVER_SOURCE = resolve(import.meta.dir, '../../../../../packages/pi-agent-server/src/session-server.ts')
const ADMIN_ORIGIN = 'https://admin.polo.test'
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) {
    await close().catch(() => {})
  }
})

interface SpawnHarnessOptions {
  /** Behavior of the scoped ProductSpace connection resolution (per call). */
  resolveBehavior: (callIndex: number) => Promise<{ connectionSlug: string; model?: string }>
}

/**
 * Mirrors the production wiring in `local-app-runtime/index.ts`: the scoped
 * connection resolver behind session spawn is installed on the coordinator
 * WITHOUT any extra refresh wrapper (`resolveRuntimeConnection: identity =>
 * resolveProductSpaceAppConnection(identity)`); the Admin client inside
 * `syncAdminConnections` owns the single 401 retry via its token store. The
 * session backend factory only maps a residual admin-auth error to
 * `host_auth_failed`.
 */
async function createSpawnHarness(opts: SpawnHarnessOptions) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'polo-sess-auth-')))
  const storageRootDir = join(dir, 'sdk-storage')
  const outbox = new AppBillingOutbox(join(dir, 'outbox'))

  let resolveCalls = 0

  const rawAdmin: CoordinatorAdminAdapter = {
    startAppRun: async input => ({ run: { runId: input.runId, status: 'running' }, idempotent: false }),
    recordAppUsage: async () => ({ settlement: 'confirmed' as const }),
    finishAppRun: async (runId, input) => ({ run: { runId, status: input.status }, idempotent: false, settlement: 'confirmed' as const }),
  }

  const connectionSlug = 'polo-space-auth'
  const models = ['auth-model']
  const connectionConfig: LlmConnection = {
    slug: connectionSlug,
    name: 'Auth Managed Connection',
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    managedBy: 'admin',
    baseUrl: 'http://127.0.0.1:9/v1',
    defaultModel: models[0],
    models,
    customEndpoint: { api: 'openai-completions', supportsImages: true },
    createdAt: Date.now(),
  }

  const identity = {
    accountId: crypto.randomUUID(),
    productSpaceId: crypto.randomUUID(),
    artifactInstanceId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    version: '1.0.0',
  }

  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: outbox,
    getAdminOrigin: () => ADMIN_ORIGIN,
    isScopeCurrent: () => true,
    admin: rawAdmin,
    createExecutor: () => { throw new Error('unused') },
    resolveWorkspaceRoot: () => dir,
    loadWorkspaceConfig: () => null,
    getDefaultLlmConnection: () => connectionSlug,
    // Production parity: NO refresh guard wrapper around the resolver — the
    // admin client inside syncAdminConnections is the only retry layer.
    resolveRuntimeConnection: identity2 => {
      resolveCalls++
      return opts.resolveBehavior(resolveCalls)
    },
  })

  const capabilityGeneration = coordinator.issueBrowserCapability({
    identity,
    executionId: 'exec-auth-1',
    runtimeGeneration: 1,
    scopeGeneration: 1,
    workspaceId: 'ws-auth-1',
    runtimeKind: 'static',
  })
  const runtime = coordinator.registerActiveRuntime({
    identity,
    executionId: 'exec-auth-1',
    runtimeGeneration: 1,
    scopeGeneration: 1,
    workspaceId: 'ws-auth-1',
    runtimeKind: 'static',
    capabilityGeneration,
  })

  const backendFactory = createPiSandboxBackendFactory({
    coordinator,
    serverPath: PI_SERVER_SOURCE,
    nodeRuntimePath: process.execPath,
    resolveConnectionConfig: slug => (slug === connectionSlug ? connectionConfig : null),
    resolveApiKey: async () => 'sk-spawn-auth-secret',
  })

  const manager = new AppSdkSessionManager({ backendFactory })
  const events: SessionEventEnvelope[] = []
  const toolCalls: SessionToolCallRequest[] = []
  const storage = new AppSdkStorage({ root: storageRootDir })

  const owner: SessionOwnerContext = {
    docKey: 'doc-auth:0',
    runtime,
    storage,
    storageRootDir,
    current: async () => true,
    emitEvent: env => events.push(env),
    emitToolCall: req => toolCalls.push(req),
  }

  closers.push(async () => {
    await manager.disposeAll()
    await coordinator.shutdown()
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    manager,
    owner,
    identity,
    getResolveCalls: () => resolveCalls,
  }
}

describe('POO-242: session spawn admin-auth failure surfacing (no spawn-path retry)', () => {
  test('a residual admin-401 from the resolver maps to host_auth_failed with the resolver invoked exactly once (no guard wrapper)', async () => {
    // Faithful production error shape: `syncAdminConnections` → admin client
    // throws AdminError with a session-ending code (authorization-failure
    // module) and HTTP 401 after its single token-store retry was exhausted
    // (the admin session then ends via `endAdminSession('sync_failed')`).
    const residualAdmin401 = new AdminError('Admin access token expired', 'TOKEN_EXPIRED', { status: 401 })
    expect(classifyAdminAuthorizationFailure(residualAdmin401, { catalogScoped: false })).toBe('session')

    const h = await createSpawnHarness({
      resolveBehavior: async () => {
        throw residualAdmin401
      },
    })

    await expect(h.manager.create(h.owner, { projectDir: 'projects/game' })).rejects.toMatchObject({
      code: 'host_auth_failed',
    })
    // No spawn-path retry wrapper: the resolver must be invoked exactly once —
    // a reintroduced inert refresh guard (refresh + one retry) would call it twice.
    expect(h.getResolveCalls()).toBe(1)
  }, 30_000)

  test('a non-auth admin error passes through unchanged (not host_auth_failed, not session_unavailable)', async () => {
    const forbidden = new AdminError('Space compute denied', 'FORBIDDEN', { status: 403 })
    const h = await createSpawnHarness({
      resolveBehavior: async () => {
        throw forbidden
      },
    })

    await expect(h.manager.create(h.owner, { projectDir: 'projects/game' })).rejects.toBe(forbidden)
    expect(h.getResolveCalls()).toBe(1)
  }, 30_000)

  test('a non-AdminError resolver failure passes through unchanged', async () => {
    const transportDown = new Error('admin transport unreachable')
    const h = await createSpawnHarness({
      resolveBehavior: async () => {
        throw transportDown
      },
    })

    await expect(h.manager.create(h.owner, { projectDir: 'projects/game' })).rejects.toBe(transportDown)
    expect(h.getResolveCalls()).toBe(1)
  }, 30_000)

  test('a healthy resolver still spawns the session untouched', async () => {
    const h = await createSpawnHarness({
      resolveBehavior: async () => ({ connectionSlug: 'polo-space-auth', model: 'auth-model' }),
    })

    const created = await h.manager.create(h.owner, { projectDir: 'projects/game' })
    expect(created.sessionId).toBeTruthy()
    expect(h.getResolveCalls()).toBe(1)
  }, 30_000)
})
