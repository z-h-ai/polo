import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdminError } from '@polo-ai/shared/admin'
import { LocalAppRuntimeCoordinator, type CoordinatorAdminAdapter } from '../runtime-coordinator'
import { AppBillingOutbox } from '../app-billing-outbox'
import {
  createSessionRefreshGuard,
  isAdminAuthError,
  wrapAdminAdapterWithSessionRefresh,
  type AdminSessionRefresher,
} from '../admin-session-refresh'

const ADMIN_ORIGIN = 'https://admin.example'

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeIdentity(accountId = 'account-a') {
  return {
    accountId,
    productSpaceId: crypto.randomUUID(),
    artifactInstanceId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    version: '1.0.0',
  }
}

function createFixture(options: {
  accountId?: string
  admin: CoordinatorAdminAdapter
  refreshAdminSession?: AdminSessionRefresher
  onProviderDispatch?: (input: { prompt: string }) => void | Promise<void>
}) {
  const directory = mkdtempSync(join(tmpdir(), 'polo-app-session-refresh-'))
  const outbox = new AppBillingOutbox(directory)
  const identity = makeIdentity(options.accountId ?? 'account-a')
  const wrappedAdmin = options.refreshAdminSession
    ? wrapAdminAdapterWithSessionRefresh(options.admin, options.refreshAdminSession)
    : options.admin

  const coordinator = new LocalAppRuntimeCoordinator({
    billingOutbox: outbox,
    getAdminOrigin: () => ADMIN_ORIGIN,
    admin: wrappedAdmin,
    createExecutor: ({ beforeSend }) => ({
      execute: async input => {
        try {
          await beforeSend?.({
            model: String(input.model ?? 'deepseek-chat'),
            hostRequestId: `host-${crypto.randomUUID()}`,
            transportBaseUrl: 'https://relay.example/v1',
            credentialFingerprint: 'a'.repeat(64),
          })
        } catch {
          return {
            status: 'failed',
            model: String(input.model ?? 'deepseek-chat'),
            requestId: 'host-rejected',
            error: {
              code: 'provider_failed',
              reason: 'provider_request_failed',
              message: 'Admission rejected',
            },
          }
        }
        await options.onProviderDispatch?.({ prompt: input.prompt })
        return {
          status: 'completed',
          text: 'refreshed ok',
          model: 'pi:deepseek-chat',
          requestId: `host-${crypto.randomUUID()}`,
          provider: 'openai',
          usage: {
            inputTokens: 4,
            outputTokens: 6,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 10,
            reportedModel: 'deepseek-chat',
            terminalReason: 'stop',
            provenance: 'provider_final',
          },
          providerObservation: {
            version: 1,
            state: 'observed',
            providerRequestId: `prov-${crypto.randomUUID()}`,
            responseStatus: 200,
          },
        }
      },
      dispose: async () => {},
    }),
    resolveWorkspaceRoot: () => directory,
    loadWorkspaceConfig: () => ({
      defaults: { defaultLlmConnection: 'managed', model: 'deepseek-chat' },
    }),
    getDefaultLlmConnection: () => null,
  })

  return {
    directory,
    outbox,
    identity,
    coordinator,
    async startGatewayAndRuntime() {
      const url = await coordinator.ensureGateway()
      const signed = coordinator.signCapability({
        identity,
        workspaceId: 'ws',
        executionId: 'exec',
        runtimeKind: 'js',
        runtimeGeneration: 1,
        scopeGeneration: 1,
      })
      const runtime = coordinator.registerActiveRuntime({
        identity,
        workspaceId: 'ws',
        executionId: 'exec',
        runtimeKind: 'js',
        runtimeGeneration: 1,
        scopeGeneration: 1,
        capabilityGeneration: signed.capabilityGeneration,
      })
      const post = async (route: string, body: unknown) => {
        const response = await fetch(url + route, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + signed.token,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })
        return { status: response.status, body: await response.json() as any }
      }
      return { url, signed, runtime, post }
    },
    async close() {
      await coordinator.shutdown()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

describe('POO-248: App runtime bounded 401 session refresh & host_auth_failed mapping', () => {
  test('(a) first call 401 TOKEN_REVOKED -> refresh invoked once -> retry succeeds -> query completes with settlement confirmed', async () => {
    let tokenVersion = 1
    let startAttempts = 0
    let refreshCalls = 0
    const fixture = createFixture({
      admin: {
        startAppRun: async () => {
          startAttempts += 1
          if (tokenVersion === 1) {
            throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
          }
          return {}
        },
        admitAppRequest: async (_runId, input) => ({
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }),
        recordAppUsage: async input => ({
          runId: input.runId,
          requestId: input.requestId,
          recorded: true,
          settlement: 'confirmed',
        }),
        finishAppRun: async runId => ({
          runId,
          status: 'completed',
          settlement: 'confirmed',
        }),
      },
      refreshAdminSession: async (accountId, adminOrigin) => {
        refreshCalls += 1
        tokenVersion = 2
        return { accountId, adminOrigin }
      },
    })

    try {
      const { post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()
      const requestId = crypto.randomUUID()

      const started = await post('/run/start', { runId })
      expect(started.status).toBe(200)
      expect(startAttempts).toBe(2)
      expect(refreshCalls).toBe(1)

      const queried = await post('/ai/query', { runId, requestId, prompt: 'hello', timeoutMs: 1000 })
      expect(queried.status).toBe(200)
      expect(queried.body.data).toMatchObject({
        requestId,
        status: 'completed',
        text: 'refreshed ok',
        settlement: 'confirmed',
      })
      expect(refreshCalls).toBe(1)

      const finished = await post('/run/finish', { runId, status: 'completed' })
      expect(finished.status).toBe(200)
      expect(finished.body.data).toMatchObject({ runId, status: 'completed', settlement: 'confirmed' })
      expect(fixture.outbox.entries('account-a', ADMIN_ORIGIN)).toHaveLength(0)
    } finally {
      await fixture.close()
    }
  })

  test('(b) refresh fails on admission 401 -> host_auth_failed, 0 provider calls, journal has 0 staged entries, run is terminal', async () => {
    let providerCalls = 0
    let admitAttempts = 0
    let refreshCalls = 0
    let finishCalls = 0
    const fixture = createFixture({
      onProviderDispatch: () => { providerCalls += 1 },
      admin: {
        startAppRun: async () => ({}),
        admitAppRequest: async () => {
          admitAttempts += 1
          throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
        },
        recordAppUsage: async input => ({
          runId: input.runId,
          requestId: input.requestId,
          recorded: true,
          settlement: 'confirmed',
        }),
        finishAppRun: async runId => {
          finishCalls += 1
          return { runId, status: 'failed', settlement: 'no_charge' }
        },
      },
      refreshAdminSession: async () => {
        refreshCalls += 1
        return null
      },
    })

    try {
      const { signed, runtime, post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()
      const requestId = crypto.randomUUID()

      expect((await post('/run/start', { runId })).status).toBe(200)
      const query = await post('/ai/query', { runId, requestId, prompt: 'blocked', timeoutMs: 1000 })
      expect(query.status).toBe(502)
      expect(query.body.error).toEqual({ code: 'host_auth_failed' })

      expect(admitAttempts).toBe(1)
      expect(refreshCalls).toBe(1)
      expect(providerCalls).toBe(0)
      expect(fixture.outbox.entries('account-a', ADMIN_ORIGIN)).toHaveLength(0)
      expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('terminal')
      // Cleanup sees the terminal run and does not keep probing finishAppRun.
      expect(await fixture.coordinator.cleanupBrowserRun(runtime, runId, 'failed')).toMatchObject({ finished: true })
      expect(finishCalls).toBe(0)
    } finally {
      await fixture.close()
    }
  })

  test('(c) refresh returns a different account -> treated as withdrawn -> host_auth_failed, retry NOT attempted', async () => {
    let startAttempts = 0
    let admitAttempts = 0
    let refreshCalls = 0
    const fixture = createFixture({
      accountId: 'account-a',
      admin: {
        startAppRun: async () => {
          startAttempts += 1
          throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
        },
        admitAppRequest: async (_runId, input) => {
          admitAttempts += 1
          return {
            request: {
              requestId: input.requestId,
              state: 'admitted',
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
            },
            idempotent: false,
          }
        },
        recordAppUsage: async input => ({
          runId: input.runId,
          requestId: input.requestId,
          recorded: true,
          settlement: 'confirmed',
        }),
        finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
      },
      refreshAdminSession: async (_accountId, adminOrigin) => {
        refreshCalls += 1
        return { accountId: 'account-b', adminOrigin }
      },
    })

    try {
      const { signed, post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()

      const started = await post('/run/start', { runId })
      expect(started.status).toBe(502)
      expect(started.body.error).toEqual({ code: 'host_auth_failed' })
      // Retry was NOT attempted after the mismatched account refresh.
      expect(refreshCalls).toBe(1)
      expect(startAttempts).toBe(1)
      expect(admitAttempts).toBe(0)
      expect(fixture.outbox.entries('account-a', ADMIN_ORIGIN)).toHaveLength(0)
      expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('terminal')
    } finally {
      await fixture.close()
    }
  })

  test('(d) two concurrent 401s -> single-flight invokes refresh exactly once and both retries succeed', async () => {
    let tokenVersion = 1
    let refreshCalls = 0
    const refreshGate = createDeferred<{ accountId: string; adminOrigin: string }>()
    let firstTwoHit401 = 0
    const bothHit401 = createDeferred<void>()

    const fixture = createFixture({
      admin: {
        startAppRun: async () => {
          if (tokenVersion === 1) {
            firstTwoHit401 += 1
            if (firstTwoHit401 === 2) bothHit401.resolve()
            throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
          }
          return {}
        },
        admitAppRequest: async (_runId, input) => ({
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }),
        recordAppUsage: async input => ({
          runId: input.runId,
          requestId: input.requestId,
          recorded: true,
          settlement: 'confirmed',
        }),
        finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
      },
      refreshAdminSession: async (accountId, adminOrigin) => {
        refreshCalls += 1
        const resolved = await refreshGate.promise
        tokenVersion = 2
        return { accountId: resolved.accountId, adminOrigin: resolved.adminOrigin }
      },
    })

    try {
      const { post } = await fixture.startGatewayAndRuntime()
      const runA = crypto.randomUUID()
      const runB = crypto.randomUUID()

      const pendingA = post('/run/start', { runId: runA })
      const pendingB = post('/run/start', { runId: runB })
      await bothHit401.promise
      // Release the single shared refresh once both callers have hit 401.
      refreshGate.resolve({ accountId: 'account-a', adminOrigin: ADMIN_ORIGIN })

      const [resA, resB] = await Promise.all([pendingA, pendingB])
      expect(resA.status).toBe(200)
      expect(resB.status).toBe(200)
      expect(refreshCalls).toBe(1)
    } finally {
      await fixture.close()
    }
  })

  test('(e) run/start 401 with no refresh available -> host_auth_failed (not metering_unconfirmed) and run is terminal', async () => {
    let finishCalls = 0
    const fixture = createFixture({
      admin: {
        startAppRun: async () => {
          throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
        },
        admitAppRequest: async (_runId, input) => ({
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }),
        recordAppUsage: async input => ({
          runId: input.runId,
          requestId: input.requestId,
          recorded: true,
          settlement: 'confirmed',
        }),
        finishAppRun: async runId => {
          finishCalls += 1
          return { runId, status: 'failed', settlement: 'no_charge' }
        },
      },
    })

    try {
      const { signed, runtime, post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()

      const started = await post('/run/start', { runId })
      expect(started.status).toBe(502)
      expect(started.body.error).toEqual({ code: 'host_auth_failed' })

      const record = (fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)
      expect(record?.status).toBe('terminal')
      expect(fixture.outbox.entries('account-a', ADMIN_ORIGIN)).toHaveLength(0)
      expect(await fixture.coordinator.cleanupBrowserRun(runtime, runId, 'failed')).toMatchObject({ finished: true })
      expect(finishCalls).toBe(0)
    } finally {
      await fixture.close()
    }
  })

  test('receipt and finish 401s without recovery map to host_auth_failed and mark the run terminal', async () => {
    // 1) Receipt 401
    {
      const fixture = createFixture({
        admin: {
          startAppRun: async () => ({}),
          admitAppRequest: async (_runId, input) => ({
            request: {
              requestId: input.requestId,
              state: 'admitted',
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
            },
            idempotent: false,
          }),
          recordAppUsage: async () => {
            throw new AdminError('Admin session is no longer valid', 'TOKEN_EXPIRED', { status: 401 })
          },
          finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
        },
      })
      try {
        const { signed, post } = await fixture.startGatewayAndRuntime()
        const runId = crypto.randomUUID()
        expect((await post('/run/start', { runId })).status).toBe(200)
        const query = await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'hi', timeoutMs: 1000 })
        expect(query.status).toBe(502)
        expect(query.body.error).toEqual({ code: 'host_auth_failed' })
        expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('terminal')
      } finally {
        await fixture.close()
      }
    }

    // 2) Finish 401
    {
      const fixture = createFixture({
        admin: {
          startAppRun: async () => ({}),
          admitAppRequest: async (_runId, input) => ({
            request: {
              requestId: input.requestId,
              state: 'admitted',
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
            },
            idempotent: false,
          }),
          recordAppUsage: async input => ({
            runId: input.runId,
            requestId: input.requestId,
            recorded: true,
            settlement: 'confirmed',
          }),
          finishAppRun: async () => {
            throw new AdminError('Admin session is no longer valid', 'UNAUTHORIZED', { status: 401 })
          },
        },
      })
      try {
        const { signed, post } = await fixture.startGatewayAndRuntime()
        const runId = crypto.randomUUID()
        expect((await post('/run/start', { runId })).status).toBe(200)
        expect((await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'hi', timeoutMs: 1000 })).status).toBe(200)
        const finish = await post('/run/finish', { runId, status: 'completed' })
        expect(finish.status).toBe(502)
        expect(finish.body.error).toEqual({ code: 'host_auth_failed' })
        expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('terminal')
      } finally {
        await fixture.close()
      }
    }
  })

  test('genuine unknown network failure still maps to metering_unconfirmed', async () => {
    let refreshCalls = 0
    const fixture = createFixture({
      admin: {
        startAppRun: async () => {
          throw new AdminError('Failed to reach admin server', 'NETWORK_ERROR')
        },
        recordAppUsage: async () => ({}),
        finishAppRun: async () => ({}),
      },
      refreshAdminSession: async (accountId, adminOrigin) => {
        refreshCalls += 1
        return { accountId, adminOrigin }
      },
    })

    try {
      const { post } = await fixture.startGatewayAndRuntime()
      const started = await post('/run/start', { runId: crypto.randomUUID() })
      expect(started.status).toBe(503)
      expect(started.body.error).toEqual({ code: 'metering_unconfirmed' })
      expect(refreshCalls).toBe(0)
    } finally {
      await fixture.close()
    }
  })

  test('P1 regression: replaying POST /run/finish with the same status after a 401 never fabricates 200', async () => {
    let finishCalls = 0
    const fixture = createFixture({
      admin: {
        startAppRun: async () => ({}),
        admitAppRequest: async (_runId, input) => ({
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }),
        recordAppUsage: async input => ({
          runId: input.runId,
          requestId: input.requestId,
          recorded: true,
          settlement: 'confirmed',
        }),
        finishAppRun: async () => {
          finishCalls += 1
          throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
        },
      },
    })

    try {
      const { signed, post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()
      expect((await post('/run/start', { runId })).status).toBe(200)
      expect((await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'hi', timeoutMs: 1000 })).status).toBe(200)

      const firstFinish = await post('/run/finish', { runId, status: 'completed' })
      expect(firstFinish.status).toBe(502)
      expect(firstFinish.body.error).toEqual({ code: 'host_auth_failed' })
      expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('terminal')

      // Idempotent replay with the EXACT same { runId, status } must NOT return 200.
      const replayFinish = await post('/run/finish', { runId, status: 'completed' })
      expect(replayFinish.status).toBe(409)
      expect(replayFinish.body.error).toEqual({ code: 'run_finalized' })
      expect(replayFinish.body.data).toBeUndefined()
      expect(finishCalls).toBe(1)
    } finally {
      await fixture.close()
    }
  })

  test('P2 multi-query run: admission 401 on Q2 while Q1 is executing does not evict Q1 or drop Q1 billing receipt', async () => {
    const q1Entered = createDeferred<void>()
    const q1Release = createDeferred<void>()
    const req1 = crypto.randomUUID()
    const req2 = crypto.randomUUID()
    const recordedReceipts: string[] = []

    const fixture = createFixture({
      onProviderDispatch: async ({ prompt }) => {
        if (prompt === 'q1') {
          q1Entered.resolve()
          await q1Release.promise
        }
      },
      admin: {
        startAppRun: async () => ({}),
        admitAppRequest: async (_runId, input) => {
          if (input.requestId === req2) {
            throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
          }
          return {
            request: {
              requestId: input.requestId,
              state: 'admitted',
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
            },
            idempotent: false,
          }
        },
        recordAppUsage: async input => {
          recordedReceipts.push(input.requestId)
          return {
            runId: input.runId,
            requestId: input.requestId,
            recorded: true,
            settlement: 'confirmed',
          }
        },
        finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
      },
    })

    try {
      const { signed, post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()
      expect((await post('/run/start', { runId })).status).toBe(200)

      const pendingQ1 = post('/ai/query', { runId, requestId: req1, prompt: 'q1', timeoutMs: 2000 })
      await q1Entered.promise

      // Q2 hits 401 during admission while Q1 is executing its LLM call.
      const resQ2 = await post('/ai/query', { runId, requestId: req2, prompt: 'q2', timeoutMs: 2000 })
      expect(resQ2.status).toBe(502)
      expect(resQ2.body.error).toEqual({ code: 'host_auth_failed' })
      // Run stays running and Q1's query entry remains intact while Q1 is executing.
      expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('running')
      expect((fixture.coordinator as any).runState.getQuery(signed.capabilityGeneration, runId, req1)?.state).toBe('executing')

      // Release Q1: Q1 must still complete and record its billing receipt (not fail with run_state_conflict).
      q1Release.resolve()
      const resQ1 = await pendingQ1
      expect(resQ1.status).toBe(200)
      expect(resQ1.body.data).toMatchObject({ requestId: req1, status: 'completed', settlement: 'confirmed' })
      expect(recordedReceipts).toEqual([req1])
      expect(fixture.outbox.entries('account-a', ADMIN_ORIGIN)).toHaveLength(0)
    } finally {
      q1Release.resolve()
      await fixture.close()
    }
  })

  test('P2 multi-query run: receipt 401 on Q2 while Q1 is executing preserves Q1 query state and receipt reporting', async () => {
    const q1Entered = createDeferred<void>()
    const q1Release = createDeferred<void>()
    const req1 = crypto.randomUUID()
    const req2 = crypto.randomUUID()
    const receiptCalls: string[] = []

    const fixture = createFixture({
      onProviderDispatch: async ({ prompt }) => {
        if (prompt === 'q1') {
          q1Entered.resolve()
          await q1Release.promise
        }
      },
      admin: {
        startAppRun: async () => ({}),
        admitAppRequest: async (_runId, input) => ({
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }),
        recordAppUsage: async input => {
          receiptCalls.push(input.requestId)
          if (input.requestId === req2) {
            throw new AdminError('Admin session is no longer valid', 'TOKEN_EXPIRED', { status: 401 })
          }
          return {
            runId: input.runId,
            requestId: input.requestId,
            recorded: true,
            settlement: 'confirmed',
          }
        },
        finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
      },
    })

    try {
      const { signed, post } = await fixture.startGatewayAndRuntime()
      const runId = crypto.randomUUID()
      expect((await post('/run/start', { runId })).status).toBe(200)

      const pendingQ1 = post('/ai/query', { runId, requestId: req1, prompt: 'q1', timeoutMs: 2000 })
      await q1Entered.promise

      // Q2 completes provider execution and hits 401 on receipt while Q1 is still executing.
      const resQ2 = await post('/ai/query', { runId, requestId: req2, prompt: 'q2', timeoutMs: 2000 })
      expect(resQ2.status).toBe(502)
      expect(resQ2.body.error).toEqual({ code: 'host_auth_failed' })
      expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('running')
      expect((fixture.coordinator as any).runState.getQuery(signed.capabilityGeneration, runId, req1)?.state).toBe('executing')

      // Q1 finishes and reports its billing receipt cleanly.
      q1Release.resolve()
      const resQ1 = await pendingQ1
      expect(resQ1.status).toBe(200)
      expect(resQ1.body.data).toMatchObject({ requestId: req1, status: 'completed', settlement: 'confirmed' })
      expect(receiptCalls).toEqual([req2, req1])
    } finally {
      q1Release.resolve()
      await fixture.close()
    }
  })

  test('P2 outbox recovery: reconcileBillingOutbox stops immediately on first 401 without probing remaining entries', async () => {
    let recordCalls = 0
    let refreshCalls = 0
    const fixture = createFixture({
      admin: {
        startAppRun: async () => ({}),
        admitAppRequest: async (_runId, input) => ({
          request: {
            requestId: input.requestId,
            state: 'admitted',
            providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
          },
          idempotent: false,
        }),
        recordAppUsage: async () => {
          recordCalls += 1
          throw new AdminError('Admin session is no longer valid', 'TOKEN_REVOKED', { status: 401 })
        },
        finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
      },
      refreshAdminSession: async () => {
        refreshCalls += 1
        return null
      },
    })

    try {
      const scope = {
        accountId: fixture.identity.accountId,
        adminOrigin: ADMIN_ORIGIN,
        productSpaceId: fixture.identity.productSpaceId,
        artifactInstanceId: fixture.identity.artifactInstanceId,
        artifactVersionId: fixture.identity.versionId,
      }
      const runId = crypto.randomUUID()
      for (let i = 0; i < 3; i++) {
        const requestId = crypto.randomUUID()
        fixture.outbox.stageAdmission(scope, runId, {
          productSpaceId: scope.productSpaceId,
          requestId,
          model: 'deepseek-chat',
          hostRequestId: `host-${crypto.randomUUID()}`,
          transportBaseUrl: 'https://relay.example/v1',
          credentialFingerprint: 'a'.repeat(64),
        })
        fixture.outbox.stageReceipt(scope, {
          productSpaceId: scope.productSpaceId,
          runId,
          requestId,
          inputTokens: 1,
          outputTokens: 2,
        })
      }
      expect(fixture.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(3)

      const reconciled = await fixture.coordinator.reconcileBillingOutbox(scope.accountId, scope.adminOrigin)
      expect(reconciled).toBe(0)
      expect(recordCalls).toBe(1)
      expect(refreshCalls).toBe(1)
      expect(fixture.outbox.entries(scope.accountId, scope.adminOrigin)).toHaveLength(3)
    } finally {
      await fixture.close()
    }
  })

  test('network error vs 401 contrast on admit, receipt, and finish', async () => {
    // 1) admitAppRequest NETWORK_ERROR -> metering_unconfirmed (503), 0 refresh calls
    {
      let refreshCalls = 0
      const fixture = createFixture({
        admin: {
          startAppRun: async () => ({}),
          admitAppRequest: async () => {
            throw new AdminError('offline', 'NETWORK_ERROR')
          },
          recordAppUsage: async () => ({}),
          finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
        },
        refreshAdminSession: async (accountId, adminOrigin) => {
          refreshCalls += 1
          return { accountId, adminOrigin }
        },
      })
      try {
        const { post } = await fixture.startGatewayAndRuntime()
        const runId = crypto.randomUUID()
        expect((await post('/run/start', { runId })).status).toBe(200)
        const query = await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'net', timeoutMs: 1000 })
        expect(query.status).toBe(503)
        expect(query.body.error).toEqual({ code: 'metering_unconfirmed' })
        expect(refreshCalls).toBe(0)
      } finally {
        await fixture.close()
      }
    }

    // 2) recordAppUsage NETWORK_ERROR -> durable pending settlement (200) with 0 refresh calls (not host_auth_failed)
    {
      let refreshCalls = 0
      const fixture = createFixture({
        admin: {
          startAppRun: async () => ({}),
          admitAppRequest: async (_runId, input) => ({
            request: {
              requestId: input.requestId,
              state: 'admitted',
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
            },
            idempotent: false,
          }),
          recordAppUsage: async () => {
            throw new AdminError('offline', 'NETWORK_ERROR')
          },
          finishAppRun: async runId => ({ runId, status: 'completed', settlement: 'confirmed' }),
        },
        refreshAdminSession: async (accountId, adminOrigin) => {
          refreshCalls += 1
          return { accountId, adminOrigin }
        },
      })
      try {
        const { signed, post } = await fixture.startGatewayAndRuntime()
        const runId = crypto.randomUUID()
        expect((await post('/run/start', { runId })).status).toBe(200)
        const query = await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'net', timeoutMs: 1000 })
        expect(query.status).toBe(200)
        expect(query.body.data).toMatchObject({ status: 'completed', settlement: 'pending' })
        expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('running')
        expect(refreshCalls).toBe(0)
      } finally {
        await fixture.close()
      }
    }

    // 3) finishAppRun NETWORK_ERROR -> metering_unconfirmed (503) and run stays replayable (not terminal)
    {
      let refreshCalls = 0
      const fixture = createFixture({
        admin: {
          startAppRun: async () => ({}),
          admitAppRequest: async (_runId, input) => ({
            request: {
              requestId: input.requestId,
              state: 'admitted',
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
            },
            idempotent: false,
          }),
          recordAppUsage: async input => ({
            runId: input.runId,
            requestId: input.requestId,
            recorded: true,
            settlement: 'confirmed',
          }),
          finishAppRun: async () => {
            throw new AdminError('offline', 'NETWORK_ERROR')
          },
        },
        refreshAdminSession: async (accountId, adminOrigin) => {
          refreshCalls += 1
          return { accountId, adminOrigin }
        },
      })
      try {
        const { signed, post } = await fixture.startGatewayAndRuntime()
        const runId = crypto.randomUUID()
        expect((await post('/run/start', { runId })).status).toBe(200)
        expect((await post('/ai/query', { runId, requestId: crypto.randomUUID(), prompt: 'net', timeoutMs: 1000 })).status).toBe(200)
        const finish = await post('/run/finish', { runId, status: 'completed' })
        expect(finish.status).toBe(503)
        expect(finish.body.error).toEqual({ code: 'metering_unconfirmed' })
        expect((fixture.coordinator as any).runState.getRun(signed.capabilityGeneration, runId)?.status).toBe('finish_unconfirmed')
        expect(refreshCalls).toBe(0)
      } finally {
        await fixture.close()
      }
    }
  })
})

describe('admin-session-refresh helper unit tests', () => {
  test('isAdminAuthError matches all 4 401-class codes and rejects non-401 errors', () => {
    for (const code of ['TOKEN_REVOKED', 'TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN'] as const) {
      expect(isAdminAuthError(new AdminError('expired', code, { status: 401 }))).toBe(true)
      expect(isAdminAuthError(new AdminError('expired', code))).toBe(true)
      expect(isAdminAuthError(new AdminError('wrong status', code, { status: 403 }))).toBe(false)
    }
    expect(isAdminAuthError(new AdminError('no credit', 'insufficient_credit', { status: 409 }))).toBe(false)
    expect(isAdminAuthError(new AdminError('offline', 'NETWORK_ERROR'))).toBe(false)
    expect(isAdminAuthError(new Error('plain'))).toBe(false)
  })

  test('fresh token path is completely transparent with zero refresh calls', async () => {
    let refreshCalls = 0
    const withFreshSession = createSessionRefreshGuard(async (accountId, adminOrigin) => {
      refreshCalls += 1
      return { accountId, adminOrigin }
    })
    const result = await withFreshSession(
      { accountId: 'acc-1', adminOrigin: ADMIN_ORIGIN },
      async () => ({ ok: true }),
    )
    expect(result).toEqual({ ok: true })
    expect(refreshCalls).toBe(0)
  })

  test('bounded retry: a second 401 after refresh never loops and rethrows the retry error', async () => {
    let attempts = 0
    let refreshCalls = 0
    const withFreshSession = createSessionRefreshGuard(async (accountId, adminOrigin) => {
      refreshCalls += 1
      return { accountId, adminOrigin }
    })

    await expect(
      withFreshSession({ accountId: 'acc-1', adminOrigin: ADMIN_ORIGIN }, async () => {
        attempts += 1
        throw new AdminError(`attempt-${attempts}`, 'INVALID_TOKEN', { status: 401 })
      }),
    ).rejects.toMatchObject({ message: 'attempt-2', errorCode: 'INVALID_TOKEN', status: 401 })

    expect(attempts).toBe(2)
    expect(refreshCalls).toBe(1)
  })

  test('mismatched adminOrigin or thrown refresh rethrows the original 401 without retrying', async () => {
    for (const mode of ['origin-mismatch', 'refresh-throws'] as const) {
      let attempts = 0
      const withFreshSession = createSessionRefreshGuard(async accountId => {
        if (mode === 'refresh-throws') throw new Error('refresh transport exploded')
        return { accountId, adminOrigin: 'https://other-admin.example' }
      })

      await expect(
        withFreshSession({ accountId: 'acc-1', adminOrigin: ADMIN_ORIGIN }, async () => {
          attempts += 1
          throw new AdminError('original-401', 'TOKEN_REVOKED', { status: 401 })
        }),
      ).rejects.toMatchObject({ message: 'original-401', errorCode: 'TOKEN_REVOKED', status: 401 })

      expect(attempts).toBe(1)
    }
  })

  test('wrapAdminAdapterWithSessionRefresh preserves optional method presence', () => {
    const legacy = wrapAdminAdapterWithSessionRefresh({
      startAppRun: async () => ({}),
      recordAppUsage: async () => ({}),
      finishAppRun: async () => ({}),
    })
    expect(legacy.admitAppRequest).toBeUndefined()
    expect(legacy.getAppRequest).toBeUndefined()

    const canonical = wrapAdminAdapterWithSessionRefresh({
      startAppRun: async () => ({}),
      admitAppRequest: async (_r, input) => ({
        request: {
          requestId: input.requestId,
          state: 'admitted',
          providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'a'.repeat(32) },
        },
        idempotent: false,
      }),
      getAppRequest: async (_r, requestId) => ({ request: { requestId, state: 'admitted' }, settlement: 'pending' }),
      recordAppUsage: async () => ({}),
      finishAppRun: async () => ({}),
    })
    expect(typeof canonical.admitAppRequest).toBe('function')
    expect(typeof canonical.getAppRequest).toBe('function')
  })

  test('single-caller AbortSignal aborting during shared refreshOnce does not cancel the sibling caller', async () => {
    let tokenVersion = 1
    let refreshCalls = 0
    let callerAAttempts = 0
    let callerBAttempts = 0
    const refreshGate = createDeferred<{ accountId: string; adminOrigin: string }>()
    const refreshStarted = createDeferred<void>()

    const withFreshSession = createSessionRefreshGuard(async () => {
      refreshCalls += 1
      refreshStarted.resolve()
      const resolved = await refreshGate.promise
      tokenVersion = 2
      return resolved
    })

    const controllerA = new AbortController()
    const controllerB = new AbortController()

    const pendingA = withFreshSession(
      { accountId: 'acc-1', adminOrigin: ADMIN_ORIGIN, signal: controllerA.signal },
      async () => {
        callerAAttempts += 1
        if (tokenVersion === 1) throw new AdminError('a-401', 'TOKEN_EXPIRED', { status: 401 })
        return 'a-ok'
      },
    )
    const pendingB = withFreshSession(
      { accountId: 'acc-1', adminOrigin: ADMIN_ORIGIN, signal: controllerB.signal },
      async () => {
        callerBAttempts += 1
        if (tokenVersion === 1) throw new AdminError('b-401', 'TOKEN_EXPIRED', { status: 401 })
        return 'b-ok'
      },
    )

    await refreshStarted.promise
    // Abort caller A while the shared refresh is still in flight.
    controllerA.abort()
    await expect(pendingA).rejects.toMatchObject({ message: 'a-401', errorCode: 'TOKEN_EXPIRED', status: 401 })
    expect(callerAAttempts).toBe(1)

    // Shared refresh completes for sibling caller B, which retries and succeeds.
    refreshGate.resolve({ accountId: 'acc-1', adminOrigin: ADMIN_ORIGIN })
    expect(await pendingB).toBe('b-ok')
    expect(callerBAttempts).toBe(2)
    expect(refreshCalls).toBe(1)
  })
})
