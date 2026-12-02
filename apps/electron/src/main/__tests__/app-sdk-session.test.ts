import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventEnvelope, SessionToolCallRequest } from '../../../../../packages/sdk/src/protocol'
import {
  AppSdkSessionError,
  AppSdkSessionManager,
  MAX_SESSIONS_PER_DOCUMENT,
  type SessionBackendCreateArgs,
  type SessionOwnerContext,
  type SessionRuntimeBackend,
} from '../app-sdk-session'
import { AppSdkStorage } from '../app-sdk-storage'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeOwner(overrides: Partial<SessionOwnerContext> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-session-'))
  tempDirs.push(dir)
  const realDir = realpathSync(dir)
  const storageRootDir = join(realDir, 'sdk-storage')
  const storage = new AppSdkStorage({ root: storageRootDir })
  const events: SessionEventEnvelope[] = []
  const toolCalls: SessionToolCallRequest[] = []
  const controller = new AbortController()
  const owner: SessionOwnerContext = {
    docKey: 'doc-1:0',
    runtime: {
      identityKey: 'k1',
      identity: {
        accountId: crypto.randomUUID(),
        productSpaceId: crypto.randomUUID(),
        artifactInstanceId: crypto.randomUUID(),
        versionId: crypto.randomUUID(),
        version: '1.0.0',
      },
      executionId: 'exec-1',
      runtimeGeneration: 1,
      scopeGeneration: 1,
      workspaceId: 'ws-1',
      runtimeKind: 'static',
      controller,
    },
    storage,
    storageRootDir,
    current: async () => true,
    emitEvent: env => events.push(env),
    emitToolCall: req => toolCalls.push(req),
    ...overrides,
  }
  return { owner, events, toolCalls, controller }
}

describe('POO-242: AppSdkSessionManager', () => {
  test('supports multi-turn conversation, single-flight session_busy, compaction summary, and session_limit_exceeded', async () => {
    let releaseHold: (() => void) | undefined
    let disposedCount = 0
    const createdArgs: SessionBackendCreateArgs[] = []

    const manager = new AppSdkSessionManager({
      backendFactory: async args => {
        createdArgs.push(args)
        const backend: SessionRuntimeBackend = {
          async runTurn(input, callbacks) {
            callbacks.onEvent({ type: 'step', usage: { inputTokens: 10, outputTokens: 20 }, settlement: 'confirmed' })
            if (input.text === 'hold') {
              await new Promise<void>(r => { releaseHold = r })
            }
            if (input.text === 'compact-me') {
              callbacks.onEvent({ type: 'compaction', tokensBefore: 8000, tokensAfter: 1500, summary: 'Kept key state.' })
            }
            callbacks.onEvent({ type: 'text', text: `Reply to ${input.text}`, delta: true })
            return { text: `Reply to ${input.text}`, settlement: 'confirmed' }
          },
          async abort() {},
          async dispose() { disposedCount++ },
        }
        return backend
      },
    })

    const { owner, events } = makeOwner()
    const created = await manager.create(owner, { projectDir: 'projects/app1' })
    expect(createdArgs).toHaveLength(1)

    // Turn 1: hold to test session_busy
    const t1 = manager.prompt(owner.docKey, created.sessionId, crypto.randomUUID(), { text: 'hold' }, owner.current)
    while (!releaseHold) await Bun.sleep(1)
    await expect(
      manager.prompt(owner.docKey, created.sessionId, crypto.randomUUID(), { text: 'concurrent' }, owner.current),
    ).rejects.toMatchObject({ code: 'session_busy' })
    releaseHold()
    const res1 = await t1
    expect(res1).toMatchObject({ status: 'completed', text: 'Reply to hold', steps: 1, settlement: 'confirmed' })

    // Turn 2: compaction passthrough + summary snapshot
    const res2 = await manager.prompt(owner.docKey, created.sessionId, crypto.randomUUID(), { text: 'compact-me' }, owner.current)
    expect(res2.status).toBe('completed')
    const snapshot = manager.getMessages(owner.docKey, created.sessionId)
    expect(snapshot.summary).toBe('Kept key state.')
    expect(snapshot.messages.some(m => m.role === 'summary' && m.content === 'Kept key state.')).toBe(true)
    expect(events.some(e => e.event.type === 'compaction')).toBe(true)

    // Create up to MAX_SESSIONS_PER_DOCUMENT (8), 9th fails with session_limit_exceeded.
    for (let i = 1; i < MAX_SESSIONS_PER_DOCUMENT; i++) {
      await manager.create(owner, {})
    }
    await expect(manager.create(owner, {})).rejects.toMatchObject({ code: 'session_limit_exceeded' })

    // Document disposal cleans up all 8 sessions.
    await manager.disposeDocumentSessions(owner.docKey)
    expect(disposedCount).toBe(MAX_SESSIONS_PER_DOCUMENT)
    expect(() => manager.getMessages(owner.docKey, created.sessionId)).toThrow(AppSdkSessionError)
  })

  test('enforces maxSteps (step_limit), turnTimeoutMs (time_limit), maxToolResultBytes truncation, and invalid_tool_call', async () => {
    let abortCalls = 0
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(input, callbacks) {
          if (input.text === 'too-many-steps') {
            for (let i = 0; i < 5; i++) {
              if (input.signal.aborted) break
              callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
            }
            return { text: 'partial-work', settlement: 'confirmed' }
          }
          if (input.text === 'slow-turn') {
            await new Promise<void>(resolve => {
              input.signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return { text: 'timed-out-partial', settlement: 'no_charge' }
          }
          if (input.text === 'call-unknown-tool') {
            callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
            const res = await callbacks.onToolExecuteRequest({ requestId: 'bad-1', toolName: 'bash', args: { cmd: 'rm -rf /' } })
            return { text: res.content, settlement: 'confirmed' }
          }
          return { text: 'ok', settlement: 'confirmed' }
        },
        async abort() { abortCalls++ },
        async dispose() {},
      }),
    })

    const { owner, events } = makeOwner()
    const sSteps = await manager.create(owner, { limits: { maxSteps: 2 } })
    const stepRes = await manager.prompt(owner.docKey, sSteps.sessionId, crypto.randomUUID(), { text: 'too-many-steps' }, owner.current)
    expect(stepRes).toMatchObject({ status: 'failed', code: 'step_limit', steps: 2 })
    expect(abortCalls).toBeGreaterThanOrEqual(1)
    expect(events.some(e => e.event.type === 'failed' && e.event.code === 'step_limit')).toBe(true)

    const badToolRes = await manager.prompt(owner.docKey, sSteps.sessionId, crypto.randomUUID(), { text: 'call-unknown-tool' }, owner.current)
    expect(badToolRes.status).toBe('completed')
    expect(JSON.parse(badToolRes.text)).toMatchObject({ error: 'invalid_tool_call' })

    // Verify explicit cancellation on an in-flight turn.
    const turnId = crypto.randomUUID()
    const slowTurn = manager.prompt(owner.docKey, sSteps.sessionId, turnId, { text: 'slow-turn' }, owner.current)
    await Bun.sleep(10)
    expect(await manager.cancel(owner.docKey, sSteps.sessionId, turnId)).toEqual({ accepted: true })
    expect(await slowTurn).toMatchObject({ status: 'cancelled', code: 'request_cancelled' })

    // Verify turnTimeoutMs (5000ms minimum bound) triggers time_limit failure cleanly.
    const sTime = await manager.create(owner, { limits: { turnTimeoutMs: 5000 } })
    const timeRes = await manager.prompt(owner.docKey, sTime.sessionId, crypto.randomUUID(), { text: 'slow-turn' }, owner.current)
    expect(timeRes).toMatchObject({ status: 'failed', code: 'time_limit' })
    expect(events.some(e => e.event.type === 'failed' && e.event.code === 'time_limit')).toBe(true)
    await manager.disposeAll()
  }, 15_000)

  test('executes custom JS page tool RPC round-trip, truncates oversized output, and enforces tool_timeout', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(input, callbacks) {
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          if (input.text === 'run-custom') {
            const res = await callbacks.onToolExecuteRequest({
              requestId: 'call-custom-1',
              toolName: 'page_lookup',
              args: { query: 'widgets' },
            })
            return { text: `RESULT:${res.content}`, settlement: 'confirmed' }
          }
          if (input.text === 'run-timeout') {
            const res = await callbacks.onToolExecuteRequest({
              requestId: 'call-timeout-1',
              toolName: 'page_slow',
              args: {},
            })
            return { text: `TIMEOUT:${res.isError}:${res.content}`, settlement: 'confirmed' }
          }
          return { text: '', settlement: 'no_charge' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, events, toolCalls } = makeOwner()
    const session = await manager.create(owner, {
      tools: [
        { name: 'page_lookup', description: 'Lookup page state', parameters: { type: 'object' } },
        { name: 'page_slow', description: 'Never resolves', parameters: { type: 'object' } },
      ],
      limits: { maxToolResultBytes: 1024, toolTimeoutMs: 1000 },
    })

    // 1. Custom tool round-trip with oversized response -> truncated to 1024 bytes.
    const turnPromise = manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'run-custom' }, owner.current)
    while (toolCalls.length === 0) await Bun.sleep(2)
    expect(toolCalls[0]).toMatchObject({ sessionId: session.sessionId, name: 'page_lookup', args: { query: 'widgets' } })
    const submitted = manager.submitToolResult(owner.docKey, toolCalls[0]!.callId, {
      ok: true,
      content: 'A'.repeat(2048),
    })
    expect(submitted).toEqual({ accepted: true })
    const res = await turnPromise
    expect(res.status).toBe('completed')
    expect(res.text.length).toBe('RESULT:'.length + 1024)
    expect(events.some(e => e.event.type === 'tool_result' && e.event.truncated === true)).toBe(true)

    // 2. Custom tool timeout (1000ms) -> returns tool_timeout cleanly without hanging turn.
    const timeoutRes = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'run-timeout' }, owner.current)
    expect(timeoutRes.status).toBe('completed')
    expect(timeoutRes.text).toBe('TIMEOUT:true:tool_timeout')
    await manager.disposeAll()
  })
})
