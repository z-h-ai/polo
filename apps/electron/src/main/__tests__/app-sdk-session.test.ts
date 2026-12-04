import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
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

  // POO-277: maxSteps 0 means unlimited steps — a long turn must complete with its
  // actual step count and never trip step_limit.
  test('POO-277: maxSteps 0 (unlimited) completes a 40+ step turn with the actual step count and no step_limit', async () => {
    let gateChecks = 0
    const STEPS = 42
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(input, callbacks) {
          for (let i = 0; i < STEPS; i++) {
            gateChecks++
            if (!callbacks.onBeforeStep?.()) return { text: 'gate-stopped', settlement: 'confirmed' }
            if (input.signal.aborted) return { text: 'aborted', settlement: 'no_charge' }
            callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          }
          return { text: 'unlimited-done', settlement: 'confirmed' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, events } = makeOwner()
    const session = await manager.create(owner, { limits: { maxSteps: 0 } })
    const res = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'long-turn' }, owner.current)
    expect(res).toMatchObject({ status: 'completed', text: 'unlimited-done', steps: STEPS })
    expect(gateChecks).toBe(STEPS)
    // The `done` event reports the actual step count verbatim under unlimited steps.
    expect(events.filter(e => e.event.type === 'done')).toHaveLength(1)
    expect(events.find(e => e.event.type === 'done')).toMatchObject({ event: { type: 'done', steps: STEPS } })
    expect(events.some(e => e.event.type === 'failed' && e.event.code === 'step_limit')).toBe(false)
    await manager.disposeAll()
  })

  // POO-277 regression: a finite maxSteps still stops before the (maxSteps + 1)-th
  // model request with step_limit and the clamped step count.
  test('POO-277 regression: finite maxSteps 3 ends with step_limit before the 4th model request, steps = 3', async () => {
    let dispatched = 0
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(input, callbacks) {
          for (let i = 0; i < 10; i++) {
            if (!callbacks.onBeforeStep?.()) break
            if (input.signal.aborted) break
            dispatched++
            callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          }
          return { text: 'stopped', settlement: 'confirmed' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, events } = makeOwner()
    const session = await manager.create(owner, { limits: { maxSteps: 3 } })
    const res = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'many-steps' }, owner.current)
    expect(res).toMatchObject({ status: 'failed', code: 'step_limit', steps: 3 })
    expect(dispatched).toBe(3)
    expect(events.some(e => e.event.type === 'failed' && e.event.code === 'step_limit')).toBe(true)
    await manager.disposeAll()
  })

  // POO-277: under unlimited steps a time_limit must still fire and must report the
  // actual step count (not 0).
  test('POO-277: maxSteps 0 with a short turnTimeoutMs still ends with time_limit and reports actual steps > 0', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(input, callbacks) {
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          await new Promise<void>(resolve => {
            input.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return { text: 'timed-out-partial', settlement: 'no_charge' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, events } = makeOwner()
    const session = await manager.create(owner, { limits: { maxSteps: 0, turnTimeoutMs: 5000 } })
    const res = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'slow-unlimited' }, owner.current)
    expect(res).toMatchObject({ status: 'failed', code: 'time_limit', steps: 2 })
    expect(events.some(e => e.event.type === 'failed' && e.event.code === 'time_limit')).toBe(true)
    await manager.disposeAll()
  }, 15_000)

  // POO-277: when the time_limit surfaces as a thrown backend error instead of a
  // resolved outcome, the catch branch must still report the actual step count
  // under unlimited steps (not a clamped/zero count).
  test('POO-277: maxSteps 0 time_limit raised as a backend exception reports actual steps', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(input, callbacks) {
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          await new Promise<void>((_, reject) => {
            input.signal.addEventListener('abort', () => reject(new Error('worker aborted mid-turn')), { once: true })
          })
          return { text: 'unreachable', settlement: 'no_charge' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, events } = makeOwner()
    const session = await manager.create(owner, { limits: { maxSteps: 0, turnTimeoutMs: 5000 } })
    const res = await manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'slow-unlimited-throw' }, owner.current)
    expect(res).toMatchObject({ status: 'failed', code: 'time_limit', steps: 2 })
    expect(events.some(e => e.event.type === 'failed' && e.event.code === 'time_limit' && e.event.steps === 2)).toBe(true)
    await manager.disposeAll()
  }, 15_000)

  test('accepts a 20-minute turnTimeoutMs session-create and rejects one past the 30-minute SDK bound (POO-252)', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn() { return { text: 'ok', settlement: 'confirmed' } },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner } = makeOwner()
    // POO-252 staging acceptance: art-inclusive first builds exceed the old 10-minute ceiling;
    // the app passes 1_200_000 (20 min) — must be accepted by the host-side validation.
    const session = await manager.create(owner, { limits: { turnTimeoutMs: 1_200_000 } })
    expect(session.sessionId).toBeTruthy()

    // 1_800_001 exceeds the new SESSION_LIMITS_BOUNDS.turnTimeoutMs.max (1_800_000).
    await expect(
      manager.create(owner, { limits: { turnTimeoutMs: 1_800_001 } }),
    ).rejects.toMatchObject({ code: 'invalid_request' })

    await manager.disposeAll()
  })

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

  test('enforces strict concurrency cap of 8 on 12 parallel session.create calls and prevents orphan leaks on mid-create disposal', async () => {
    let createdCount = 0
    let disposedCount = 0
    const manager = new AppSdkSessionManager({
      backendFactory: async () => {
        await Bun.sleep(15)
        createdCount++
        return {
          async runTurn() { return { text: 'ok', settlement: 'confirmed' } },
          async abort() {},
          async dispose() { disposedCount++ },
        }
      },
    })

    const { owner } = makeOwner()
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => manager.create(owner, {})),
    )
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(fulfilled).toHaveLength(MAX_SESSIONS_PER_DOCUMENT)
    expect(rejected).toHaveLength(4)
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ code: 'session_limit_exceeded' })
    }
    expect(createdCount).toBe(MAX_SESSIONS_PER_DOCUMENT)

    await manager.disposeDocumentSessions(owner.docKey)
    expect(disposedCount).toBe(MAX_SESSIONS_PER_DOCUMENT)

    // Mid-create disposal: document disposed while backendFactory is awaiting -> backend disposed immediately.
    let releaseSlow!: () => void
    let slowEntered!: () => void
    const slowEnteredPromise = new Promise<void>(r => { slowEntered = r })
    let slowDisposed = 0
    const slowManager = new AppSdkSessionManager({
      backendFactory: async () => {
        slowEntered()
        await new Promise<void>(r => { releaseSlow = r })
        return {
          async runTurn() { return { text: 'ok', settlement: 'confirmed' } },
          async abort() {},
          async dispose() { slowDisposed++ },
        }
      },
    })
    const { owner: owner2 } = makeOwner({ docKey: 'doc-mid:0' })
    const creating = slowManager.create(owner2, {})
    await slowEnteredPromise
    await slowManager.disposeDocumentSessions(owner2.docKey)
    releaseSlow()
    await expect(creating).rejects.toMatchObject({ code: 'capability_invalid' })
    expect(slowDisposed).toBe(1)
  })

  test('rejects submitToolResult cross-document forgery, cross-session forgery, and second replay', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(_input, callbacks) {
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          const res = await callbacks.onToolExecuteRequest({
            requestId: 'worker-req-1',
            toolCallId: 'pi-tc-1',
            toolName: 'page_tool',
            args: { x: 1 },
          })
          return { text: res.content, settlement: 'confirmed' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, toolCalls } = makeOwner({ docKey: 'doc-A:0' })
    const session = await manager.create(owner, {
      tools: [{ name: 'page_tool', description: 'Page tool', parameters: { type: 'object' } }],
    })
    const otherSession = await manager.create(owner, {})

    const turnPromise = manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'run' }, owner.current)
    while (toolCalls.length === 0) await Bun.sleep(2)
    const rpcCallId = toolCalls[0]!.callId
    // RPC callId must be an independent UUID, NOT the worker requestId or model toolCallId.
    expect(rpcCallId).not.toBe('worker-req-1')
    expect(rpcCallId).not.toBe('pi-tc-1')

    // Cross-document forgery rejected.
    expect(manager.submitToolResult('doc-B:0', rpcCallId, { ok: true, content: 'forged' })).toEqual({ accepted: false })
    // Cross-session forgery rejected.
    expect(manager.submitToolResult(owner.docKey, rpcCallId, { ok: true, content: 'wrong-session' }, otherSession.sessionId)).toEqual({ accepted: false })
    // Legitimate first submission accepted.
    expect(manager.submitToolResult(owner.docKey, rpcCallId, { ok: true, content: 'legit-value' }, session.sessionId)).toEqual({ accepted: true })
    // Replay rejected (single-use).
    expect(manager.submitToolResult(owner.docKey, rpcCallId, { ok: true, content: 'replay' }, session.sessionId)).toEqual({ accepted: false })

    const res = await turnPromise
    expect(res).toMatchObject({ status: 'completed', text: 'legit-value', toolCalls: 1 })
    await manager.disposeAll()
  })

  test('rejects projectDir symlink escape and symlinked storageRootDir on session.create', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn() { return { text: 'ok', settlement: 'confirmed' } },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner } = makeOwner()
    await owner.storage.info()
    const outsideDir = mkdtempSync(join(tmpdir(), 'polo-outside-proj-'))
    tempDirs.push(outsideDir)
    mkdirSync(join(owner.storageRootDir, 'projects'), { recursive: true })
    symlinkSync(outsideDir, join(owner.storageRootDir, 'projects', 'escaped'))

    // Intermediate symlink inside projectDir must be refused with storage_path_invalid.
    await expect(
      manager.create(owner, { projectDir: 'projects/escaped/sub' }),
    ).rejects.toMatchObject({ code: 'storage_path_invalid' })

    // Direct symlink leaf as projectDir must be refused.
    await expect(
      manager.create(owner, { projectDir: 'projects/escaped' }),
    ).rejects.toMatchObject({ code: 'storage_path_invalid' })
    await manager.disposeAll()
  })

  test('wakes hung host tool immediately on turn cancel via runWithTimeout parentSignal race', async () => {
    let toolStarted!: () => void
    const toolStartedPromise = new Promise<void>(r => { toolStarted = r })
    let sawSignalAbort = false
    const manager = new AppSdkSessionManager({
      capturePreview: async req => {
        toolStarted()
        req.signal.addEventListener('abort', () => { sawSignalAbort = true }, { once: true })
        // Deliberately ignore abort signal and never settle to prove runWithTimeout races parentSignal!
        return new Promise(() => {})
      },
      backendFactory: async () => ({
        async runTurn(_input, callbacks) {
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          const res = await callbacks.onToolExecuteRequest({
            requestId: 'req-hang',
            toolCallId: 'tc-hang',
            toolName: 'polo_preview_screenshot',
            args: { entryPath: 'index.html' },
          })
          return { text: res.content, settlement: 'no_charge' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner } = makeOwner()
    const session = await manager.create(owner, {
      projectDir: 'projects/abort-tool',
      limits: { toolTimeoutMs: 30_000 },
    })
    await owner.storage.write('projects/abort-tool/index.html', '<html></html>')

    const turnId = crypto.randomUUID()
    const turnPromise = manager.prompt(owner.docKey, session.sessionId, turnId, { text: 'preview' }, owner.current)
    await toolStartedPromise
    const t0 = Date.now()
    await manager.cancel(owner.docKey, session.sessionId, turnId)
    const outcome = await turnPromise
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(sawSignalAbort).toBe(true)
    expect(outcome.status).toBe('cancelled')
    await manager.disposeAll()
  })

  test('deduplicates tool_call / tool_result events and counts by toolCallId when both Pi events and proxy RPC fire', async () => {
    const manager = new AppSdkSessionManager({
      backendFactory: async () => ({
        async runTurn(_input, callbacks) {
          callbacks.onEvent({ type: 'step', settlement: 'confirmed' })
          // Simulate Pi emitting tool_execution_start, then tool_execute_request, then tool_execution_end with the SAME toolCallId.
          callbacks.onEvent({ type: 'tool_call', callId: 'pi-call-42', name: 'page_echo', args: { v: 'hi' } })
          const res = await callbacks.onToolExecuteRequest({
            requestId: 'rpc-99',
            toolCallId: 'pi-call-42',
            toolName: 'page_echo',
            args: { v: 'hi' },
          })
          callbacks.onEvent({ type: 'tool_result', callId: 'pi-call-42', name: 'page_echo', ok: !res.isError, summary: res.content })
          return { text: 'done', settlement: 'confirmed' }
        },
        async abort() {},
        async dispose() {},
      }),
    })

    const { owner, events, toolCalls } = makeOwner()
    const session = await manager.create(owner, {
      tools: [{ name: 'page_echo', description: 'Echo', parameters: { type: 'object' } }],
    })
    const turnPromise = manager.prompt(owner.docKey, session.sessionId, crypto.randomUUID(), { text: 'go' }, owner.current)
    while (toolCalls.length === 0) await Bun.sleep(2)
    manager.submitToolResult(owner.docKey, toolCalls[0]!.callId, { ok: true, content: 'echoed' }, session.sessionId)
    const res = await turnPromise

    expect(res.toolCalls).toBe(1)
    expect(events.filter(e => e.event.type === 'tool_call')).toHaveLength(1)
    expect(events.filter(e => e.event.type === 'tool_result')).toHaveLength(1)
    const msgs = manager.getMessages(owner.docKey, session.sessionId).messages
    expect(msgs.filter(m => m.role === 'tool')).toHaveLength(1)
    await manager.disposeAll()
  })
})
