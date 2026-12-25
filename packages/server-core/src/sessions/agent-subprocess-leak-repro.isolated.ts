import { afterAll, afterEach, beforeEach, expect, mock, test, jest } from 'bun:test'
import { mkdtempSync, writeFileSync, copyFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { EventEmitter } from 'node:events'

// ============================================================================
// Headless reproduction for the main-chat PiAgent subprocess leak:
//   send two messages on the SAME managed session without deleting it and
//   without injecting any failure — the SECOND send must NOT spawn a new
//   pi-agent-server subprocess while the first one's child is still alive.
//
// Everything runs in-process: `node:child_process.spawn` is mocked and the
// fake child speaks the real pi-agent-server JSONL protocol (init → ready,
// prompt → agent_start/message_update/message_end/pi_turn_anchor/agent_end,
// set_auto_compaction → set_auto_compaction_result), backed by a real local
// OpenAI-completions SSE endpoint so each turn genuinely completes through
// the REAL factory chain (getOrCreateAgent → constructAgentUnlocked →
// PiAgent → spawnSubprocess).
// ============================================================================

const root = mkdtempSync(join(tmpdir(), 'agent-subprocess-leak-repro-'))
const originalConfig = process.env.POLO_AI_CONFIG_DIR
process.env.POLO_AI_CONFIG_DIR = root

// Layout that runtime-resolver.ts understands when walking up from
// appRootPath: piServerPath resolves to the dummy dist file, while the
// interceptor source stays absent → no `--require` arg (the leak is a
// lifecycle problem, not an interceptor problem; on the packaged app the
// interceptor is a .js bundle preloaded via --require).
const workspaceRoot = join(root, 'workspace')
const appRoot = join(root, 'app')
mkdirSync(workspaceRoot)
mkdirSync(appRoot)
mkdirSync(join(root, 'packages', 'pi-agent-server', 'dist'), { recursive: true })
writeFileSync(join(root, 'packages', 'pi-agent-server', 'dist', 'index.js'), '// fake pi-agent-server bundle\n')

const workspace = { id: 'ws_leak', slug: 'ws-leak', name: 'Leak', rootPath: workspaceRoot, createdAt: 1 }

// ---------------------------------------------------------------------------
// Local OpenAI-completions SSE endpoint (127.0.0.1, random port).
// ---------------------------------------------------------------------------
let llmRequests = 0
// Per-response delay (ms) — widened windows for mid-turn boundary tests.
let llmDelayMs = 0
const llmServer = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    const url = new URL(req.url)
    if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
      llmRequests++
      const respond = async (): Promise<Response> => {
        if (llmDelayMs > 0) await new Promise(resolve => setTimeout(resolve, llmDelayMs))
        const chunk = (text: string) => 'data: ' + JSON.stringify({
          id: 'chatcmpl-leak', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: text } }],
        }) + '\n\n'
        const body = [
          chunk('Echo: '),
          chunk('local llm reply'),
          'data: ' + JSON.stringify({ id: 'chatcmpl-leak', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n',
          'data: [DONE]\n\n',
        ].join('')
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return respond()
    }
    return new Response('not found', { status: 404 })
  },
})
const llmBaseUrl = `http://127.0.0.1:${llmServer.port}/v1`

const localLlm = 'local-llm'
const connections = [
  {
    slug: localLlm, defaultModel: 'local-model', models: ['local-model'],
  },
].map(c => ({ ...c, name: c.slug, providerType: 'pi_compat', authType: 'api_key_with_endpoint', createdAt: 1, baseUrl: llmBaseUrl, customEndpoint: { api: 'openai-completions' } }))

const writeConfig = () => {
  writeFileSync(join(root, 'config.json'), JSON.stringify({ workspaces: [workspace], activeWorkspaceId: workspace.id, llmConnections: connections, defaultLlmConnection: localLlm }))
  writeFileSync(join(workspaceRoot, 'config.json'), JSON.stringify({ ...workspace, defaults: { defaultLlmConnection: localLlm, model: 'local-model' } }))
}
writeConfig()
copyFileSync('apps/electron/resources/config-defaults.json', join(root, 'config-defaults.json'))

// ---------------------------------------------------------------------------
// spawn/kill timeline instrumentation + fake pi-agent-server child.
// ---------------------------------------------------------------------------
interface SpawnRecord { t: number; pid: number; args: string[]; stack: string }
interface KillRecord { t: number; pid: number; signal: string; stack: string }
interface FakeChildRecord {
  child: any
  pid: number
  args: string[]
  stack: string
  exited: boolean
}
const spawnRecords: SpawnRecord[] = []
const killRecords: KillRecord[] = []
const fakeChildren: FakeChildRecord[] = []
let pidCounter = 41000
let t0 = 0
const now = () => (t0 === 0 ? 0 : Date.now() - t0)

const realChildProcess: any = await import('node:child_process')
const fakeSpawn = (nodePath: string, args: string[], _opts?: unknown) => {
  const stack = new Error().stack ?? ''
  const pid = ++pidCounter
  const record: FakeChildRecord = { child: null as any, pid, args: [...args], stack, exited: false }
  const child: any = new EventEmitter()
  record.child = child
  child.pid = pid
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.spawnargs = [nodePath, ...args]
  child.kill = (signal: string = 'SIGTERM') => {
    if (record.exited) return true
    killRecords.push({ t: now(), pid, signal, stack: new Error().stack ?? '' })
    child.killed = true
    child.signalCode = signal
    // Real semantics: SIGTERM kills the child promptly (verified on the real
    // machine), so the 'exit' event arrives on the next tick.
    setImmediate(() => {
      record.exited = true
      child.emit('exit', null, signal)
      child.emit('close', null, signal)
    })
    return true
  }

  // ---- fake pi-agent-server: JSONL server on stdin/stdout ----
  const send = (obj: unknown) => { child.stdout.write(JSON.stringify(obj) + '\n') }
  let initConfig: Record<string, unknown> | undefined
  let sdkMessageCounter = 0
  const reader = createInterface({ input: child.stdin, crlfDelay: Infinity })
  reader.on('line', (line) => { void handleInbound(line) })
  const handleInbound = async (line: string) => {
    if (!line.trim()) return
    let msg: Record<string, any>
    try { msg = JSON.parse(line) } catch { return }
    switch (msg.type) {
      case 'init': {
        initConfig = msg
        send({ type: 'ready', sessionId: `sdk-fake-${pid}` })
        break
      }
      case 'set_auto_compaction': {
        send({ type: 'set_auto_compaction_result', id: msg.id, success: true, enabled: Boolean(msg.enabled) })
        break
      }
      case 'mini_completion': {
        send({ type: 'mini_completion_result', id: msg.id, text: 'fake mini completion' })
        break
      }
      case 'llm_query': {
        send({ type: 'llm_query_result', id: msg.id, result: { text: 'fake llm query result' } })
        break
      }
      case 'ensure_session_ready': {
        send({ type: 'ensure_session_ready_result', id: msg.id, sessionId: initConfig ? `sdk-fake-${pid}` : null })
        break
      }
      case 'prompt': {
        await runFakeTurn(msg)
        break
      }
      // register_tools / steer / abort / unknown control messages need no reply;
      // a steered message rides the running turn on the real server.
      default:
        break
    }
  }
  const runFakeTurn = async (msg: Record<string, any>) => {
    const canonicalTurnId = typeof msg.canonicalTurnId === 'string' ? msg.canonicalTurnId : undefined
    const emit = (event: Record<string, unknown>) => send({ type: 'event', canonicalTurnId, event })
    emit({ type: 'agent_start' })
    emit({ type: 'turn_start' })
    // Auth-failure script: the message carries the AUTH-FAIL marker → the
    // fake child surfaces the provider 401 the way a real pi-agent-server
    // does: message_end with stopReason 'error' + errorMessage. The Pi event
    // adapter classifies that text as typed_error code 'expired_oauth_token',
    // which drives SessionManager's attemptAuthRetry path. The turn then ends.
    if (String(msg.message ?? '').includes('AUTH-FAIL')) {
      const errorSdkMessageId = `sdk-msg-auth-error-${pid}`
      emit({
        type: 'message_end',
        sdkMessageId: errorSdkMessageId,
        message: {
          id: errorSdkMessageId, role: 'assistant', stopReason: 'error',
          errorMessage: 'Provider API error: 401 Unauthorized — authentication token is expired',
        },
      })
      emit({ type: 'agent_end', messages: [] })
      return
    }
    let text = ''
    try {
      const baseUrl = String(initConfig?.baseUrl ?? '').replace(/\/+$/, '')
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: initConfig?.model ?? 'local-model',
          stream: true,
          messages: [{ role: 'user', content: String(msg.message ?? '') }],
        }),
      })
      const raw = await res.text()
      for (const rawLine of raw.split('\n')) {
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> }
          const delta = parsed.choices?.[0]?.delta?.content
          if (delta) {
            text += delta
            emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
          }
        } catch { /* ignore malformed SSE line */ }
      }
    } catch (error) {
      // Surface a genuine error turn instead of hanging the host.
      emit({
        type: 'message_end',
        message: {
          id: `sdk-msg-error-${pid}`, role: 'assistant', stopReason: 'error',
          errorMessage: `fake child LLM fetch failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      })
      emit({ type: 'agent_end', messages: [] })
      return
    }
    const sdkMessageId = `sdk-msg-${pid}-${++sdkMessageCounter}`
    emit({
      type: 'message_end',
      sdkMessageId,
      message: {
        id: sdkMessageId, role: 'assistant', stopReason: 'stop',
        content: [{ type: 'text', text }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
      },
    })
    emit({ type: 'pi_turn_anchor', sdkMessageId, sdkTurnAnchor: `leaf-${pid}-${sdkMessageCounter}` })
    emit({ type: 'agent_end', messages: [] })
  }

  fakeChildren.push(record)
  spawnRecords.push({ t: now(), pid, args: [...args], stack })
  return child
}
// Only `spawn` is faked; spawnSync/execFileSync (used by runtime-resolver for
// `which bun` / `which rg`) stay real.
mock.module('node:child_process', () => ({
  ...realChildProcess,
  spawn: fakeSpawn,
  default: { ...realChildProcess, spawn: fakeSpawn },
}))

// ---------------------------------------------------------------------------
// SessionManager wiring copied from assistant-scoped-connection.isolated.ts.
// ---------------------------------------------------------------------------
let resolveConnection = async (_scope: unknown) => ({ connectionSlug: localLlm, model: 'local-model' })
const resolver = async (scope: unknown) => resolveConnection(scope)
mock.module('../handlers/rpc/admin', () => ({ resolveProductSpaceConnection: resolver, resolveProductSpaceAppConnection: resolver }))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const { resetProductSpaceExecutionRegistryForTests, setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')
setSessionPlatform({ appRootPath: appRoot, resourcesPath: root, isPackaged: false, logger: { info: (...a: unknown[]) => console.log('[sm-info]', ...a), warn: (...a: unknown[]) => console.log('[sm-warn]', ...a), error: (...a: unknown[]) => console.log('[sm-error]', ...a), debug() {} } } as any)

let sm: any, managed: any
let sessionCounter = 0
// Each test gets a FRESH session id: the session-scoped callback registry is
// module-global, so a reused id would collide with the previous test's lease.
beforeEach(() => {
  spawnRecords.length = 0
  killRecords.length = 0
  fakeChildren.length = 0
  llmDelayMs = 0
  writeConfig()
  resolveConnection = async () => ({ connectionSlug: localLlm, model: 'local-model' })
  resetProductSpaceExecutionRegistryForTests()
  setTrustedProductSpaceAccountProvider(async () => 'account-leak')
  setSyncTrustedProductSpaceAccountId('account-leak')
  setRuntimeActiveProductSpaceAccount('account-leak'); setRuntimeActiveProductSpace('enterprise')
  sm = new SessionManager({ workspace })
  const sessionId = `leak-session-${++sessionCounter}`
  managed = createManagedSession({ id: sessionId, name: 'Leak', model: 'local-model', llmConnection: localLlm, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(managed, { accountId: 'account-leak', productSpaceId: 'enterprise', llmConnection: localLlm, model: 'local-model', messagesLoaded: true, messages: [{ id: 'user-1', role: 'user', content: 'hello', timestamp: 1 }] })
  sm.sessions.set(managed.id, managed)
  // Mirror ChatPage: the harness's primary session is the one the user has
  // open — interactive sends imply an active viewing binding (without it the
  // turn-end ownership boundary would hand the runtime back after every turn).
  sm.setActiveViewingSession(managed.id, workspace.id, 'test-token-main')
  jest.spyOn(sm, 'persistSession').mockImplementation(() => {})
  jest.spyOn(sm, 'assistantBillingFor').mockImplementation(() => undefined)
})
afterEach(() => {
  jest.restoreAllMocks()
  resetProductSpaceExecutionRegistryForTests()
})

const waitForTurnSettled = async (): Promise<void> => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const processing = managed.isProcessing || managed.agent?.isProcessing?.() === true
    if (!processing) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('turn did not settle within 60s')
}

const waitForSessionSettled = async (target: { isProcessing: boolean; agent?: { isProcessing?: () => boolean } | null }): Promise<void> => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const processing = target.isProcessing || target.agent?.isProcessing?.() === true
    if (!processing) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('turn did not settle within 60s')
}

const aliveChildCount = (): number => fakeChildren.filter(c => !c.exited).length

const waitForChildKilled = async (pid: number, timeoutMs: number): Promise<boolean> => {
  // Wait for the child to be genuinely EXITED (kill delivered and the exit
  // event processed) — a kill record alone still races the exit tick.
  const deadline = Date.now() + timeoutMs
  const exited = () => fakeChildren.find(c => c.pid === pid)?.exited === true
  while (Date.now() < deadline && !exited()) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return exited()
}

const spawnSession = async (id: string, firstMessage: string): Promise<{ managedSession: any; spawnsBefore: number }> => {
  const managedSession = createManagedSession({ id, name: `Leak ${id}`, model: 'local-model', llmConnection: localLlm, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(managedSession, { accountId: 'account-leak', productSpaceId: 'enterprise', llmConnection: localLlm, model: 'local-model', messagesLoaded: true, messages: [{ id: `user-${id}`, role: 'user', content: 'hello', timestamp: 1 }] })
  sm.sessions.set(managedSession.id, managedSession)
  const spawnsBefore = spawnRecords.length
  await sm.sendMessage(managedSession.id, firstMessage)
  await waitForSessionSettled(managedSession)
  return { managedSession, spawnsBefore }
}

const createSessionRecord = (id: string): any => {
  const managedSession = createManagedSession({ id, name: `Leak ${id}`, model: 'local-model', llmConnection: localLlm, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(managedSession, { accountId: 'account-leak', productSpaceId: 'enterprise', llmConnection: localLlm, model: 'local-model', messagesLoaded: true, messages: [{ id: `user-${id}`, role: 'user', content: 'hello', timestamp: 1 }] })
  sm.sessions.set(managedSession.id, managedSession)
  return managedSession
}

const stackHead = (stack: string): string =>
  stack.split('\n').slice(0, 4).join('\n')

const printTimeline = (label: string): void => {
  console.log(`=== spawn/kill 时间线 (${label}) ===`)
  const events: Array<{ t: number; text: string }> = []
  for (const s of spawnRecords) {
    events.push({ t: s.t, text: `t=+${s.t}ms action=spawn pid=${s.pid} args=${JSON.stringify([s.args[0]?.split('/').pop(), s.args[s.args.length - 1]?.split('/').pop()])}\n    stack: ${stackHead(s.stack).replace(/\n/g, '\n    ')}` })
  }
  for (const k of killRecords) {
    events.push({ t: k.t, text: `t=+${k.t}ms action=kill pid=${k.pid} signal=${k.signal}\n    stack: ${stackHead(k.stack).replace(/\n/g, '\n    ')}` })
  }
  events.sort((a, b) => a.t - b.t)
  for (const e of events) console.log(e.text)
}

afterAll(() => {
  // Kill every fake child still alive so no 'exit' listeners dangle.
  for (const record of fakeChildren) {
    if (!record.exited) {
      record.exited = true
      try {
        record.child.emit('exit', null, 'SIGKILL')
        record.child.emit('close', null, 'SIGKILL')
      } catch { /* teardown best-effort */ }
    }
  }
  try { llmServer.stop(true) } catch { /* teardown best-effort */ }
  rmSync(root, { recursive: true, force: true })
  if (originalConfig === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = originalConfig
})

test('same managed session, two consecutive successful sends: at most one live pi-agent-server subprocess', async () => {
  t0 = Date.now()

  // ---- turn 1: real chain getOrCreateAgent → constructAgentUnlocked → PiAgent → spawnSubprocess ----
  await sm.sendMessage(managed.id, 'first message of the leak repro')
  await waitForTurnSettled()
  const spawnsAfterTurn1 = spawnRecords.length
  const agentAfterTurn1 = managed.agent
  expect(spawnsAfterTurn1).toBeGreaterThanOrEqual(1)
  expect(agentAfterTurn1).toBeTruthy()

  // ---- turn 2: SAME managed, same session map entry, no deletion, no failure ----
  await sm.sendMessage(managed.id, 'second message of the leak repro')
  await waitForTurnSettled()

  printTimeline('sequential variant, after turn 2')
  const alive = fakeChildren.filter(c => !c.exited)
  console.log(`summary: turn1Spawns=${spawnsAfterTurn1} totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive.length} agentReplacedBetweenTurns=${managed.agent !== agentAfterTurn1} llmRequests=${llmRequests}`)

  if (spawnRecords.length > 1) {
    console.log('=== SPAWN #2 完整调用栈 ===')
    console.log(spawnRecords[1]!.stack)
    const secondSpawnKilledFirst = killRecords.some(k => k.pid === spawnRecords[0]!.pid && k.t < spawnRecords[1]!.t)
    console.log(`=== SPAWN #1 (pid=${spawnRecords[0]!.pid}) 在 SPAWN #2 之前是否被 kill: ${secondSpawnKilledFirst} ===`)
    if (!secondSpawnKilledFirst) {
      console.log('=== 复现成功：第二条消息新建了子进程，而第一条消息的子进程未被杀 ===')
    }
  } else {
    console.log('=== dev 基线不复现（sequential 变体）：仅一次 spawn，第二条消息复用了原子进程，managed.agent 未被替换 ===')
  }

  // Core assertion: after the second send at most ONE fake child may live.
  expect(alive.length).toBeLessThanOrEqual(1)
}, 120_000)

test('rapid-fire variant: second message sent while turn 1 is still processing (queued send)', async () => {
  t0 = Date.now()

  // Fire turn 1, wait until its subprocess has ACTUALLY spawned (so the
  // baseline count is unambiguous), then send turn 2 WITHOUT waiting for
  // turn 1 to settle — the literal "连发" pattern. sendMessage queues it.
  const send1 = sm.sendMessage(managed.id, 'rapid fire message one')
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && spawnRecords.length < 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  expect(spawnRecords.length).toBe(1)
  const spawnsAtTurn1Start = spawnRecords.length
  const send2 = sm.sendMessage(managed.id, 'rapid fire message two')
  await Promise.all([send1, send2])
  await waitForTurnSettled()

  printTimeline('rapid-fire variant, after turn 2')
  const alive = fakeChildren.filter(c => !c.exited)
  console.log(`summary: spawnsAtTurn1Start=${spawnsAtTurn1Start} totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive.length} llmRequests=${llmRequests}`)

  if (spawnRecords.length > spawnsAtTurn1Start) {
    console.log('=== SPAWN #2 完整调用栈 ===')
    console.log(spawnRecords[spawnsAtTurn1Start]!.stack)
    console.log('=== 复现成功：排队中的第二条消息新建了子进程 ===')
  } else {
    console.log('=== dev 基线不复现（rapid-fire 变体）：第二条消息中途 steer/排队后仍复用了原子进程，未新建 spawn ===')
  }

  // Core assertion: after the second send at most ONE fake child may live.
  expect(alive.length).toBeLessThanOrEqual(1)
}, 120_000)

// Diagnostic variant for the real-machine diag pattern ("22/22 rounds cold
// start"), UPDATED for the ownership model: a message on a FRESH session that
// nobody is viewing keeps spawning per message, but the abandoned session's
// runtime is now handed back at its turn end ('viewing-left-after-turn') —
// the per-message subprocess leak shape is bounded. The VIEWED session (A)
// still reuses its runtime across messages, unchanged.
// [fix-agent-subprocess-leak] NEVER-VIEWED sessions (P0-1, plan A): a session
// whose chat view was never registered carries no viewing-leave marker, so
// its runtime is NEVER turn-end-disposed — consecutive sends on the same
// session reuse the subprocess (REC-04), and abandoned fresh sessions (the
// per-message driver pattern) keep their runtime warm across turns. This is
// exactly what keeps Edit Popover / automation / Goal continuations /
// background tasks / no-focus driving on their pre-fix behavior.
test('never-viewed variant: no viewing registration — consecutive sends reuse one subprocess, abandoned sessions stay warm', async () => {
  t0 = Date.now()

  const first = createSessionRecord(`nv-a-${sessionCounter}`)
  // NOTE: no viewing registration for this session at all.
  await sm.sendMessage(first.id, 'never-viewed message one')
  await waitForSessionSettled(first)
  expect(spawnRecords.length).toBe(1)
  const childA = fakeChildren[0]!
  // The turn ended without any viewing registration → no leave marker →
  // the runtime survives the turn end.
  expect(childA.exited).toBe(false)

  // Second message on the SAME never-viewed session → reuse, no new spawn.
  await sm.sendMessage(first.id, 'never-viewed message two')
  await waitForSessionSettled(first)
  expect(spawnRecords.length).toBe(1)
  expect(childA.exited).toBe(false)

  // A different abandoned never-viewed session keeps its runtime too.
  const second = createSessionRecord(`nv-b-${sessionCounter}`)
  await sm.sendMessage(second.id, 'never-viewed session B message')
  await waitForSessionSettled(second)
  const childB = fakeChildren[1]!
  expect(childB.exited).toBe(false)

  printTimeline('never-viewed variant')
  const alive = aliveChildCount()
  console.log(`summary never-viewed: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive}`)
  expect(spawnRecords.length).toBe(2)
  expect(killRecords.length).toBe(0)
  expect(alive).toBe(2)
}, 120_000)

// [leak fix] Ownership boundary 1 ('viewing-left'): the user moves from A's
// chat view to B's. setActiveViewingSession observes the active-viewing change
// and hands A's runtime back — A's subprocess is killed while B's stays live.
test('[leak fix] leaving a session for another one disposes the left session subprocess', async () => {
  t0 = Date.now()

  // Mirror the renderer order: the shell registers A with a fresh token →
  // the user sends. (Viewing must exist BEFORE the send — though under the
  // marker model an unviewed turn is no longer disposed at turn end.)
  const sessionA = createSessionRecord(`view-a-${sessionCounter}`)
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-view-a')
  await sm.sendMessage(sessionA.id, 'A message one')
  await waitForSessionSettled(sessionA)
  const childA = fakeChildren[0]!
  expect(aliveChildCount()).toBe(1)

  // User opens B's chat view → the shell rotates the token: registers B with
  // a fresh token AND clears A's own token (the two emissions of one view
  // change). B has not been sent anything yet — exactly the "open a chat from
  // the list" step. A loses its LAST registration on the clear → handed back.
  const sessionB = createSessionRecord(`view-b-${sessionCounter}`)
  sm.setActiveViewingSession(sessionB.id, workspace.id, 'test-token-view-b') // fresh token per view change
  sm.clearActiveViewingSession('test-token-view-a', sessionA.id, workspace.id)
  const childAKilled = await waitForChildKilled(childA.pid, 10_000)

  // B's own turn runs while B is the viewed session → its runtime survives.
  await sm.sendMessage(sessionB.id, 'B message one')
  await waitForSessionSettled(sessionB)
  const childB = fakeChildren[1]!

  printTimeline('viewing-left variant')
  const alive = aliveChildCount()
  console.log(`summary viewing-left: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childAKilled=${childAKilled}`)
  expect(childAKilled).toBe(true)
  expect(alive).toBe(1)
  expect(childB.exited).toBe(false)
}, 60_000)

// [leak fix] Ownership boundary 1 (skipped) + 2 ('viewing-left-after-turn'):
// the user navigates home while A's turn is still running. The viewing-left
// boundary must NOT kill a live turn (guard), and the turn-end boundary hands
// the runtime back right after the turn settles. The fake LLM endpoint is
// delayed to widen the mid-turn window.
test('[leak fix] navigating home mid-turn disposes the runtime once the turn settles', async () => {
  t0 = Date.now()

  llmDelayMs = 500
  const managedSessionA = createSessionRecord(`midturn-a-${sessionCounter}`)
  // Mirror the renderer order: A's view is open (token-registered) when the user sends.
  sm.setActiveViewingSession(managedSessionA.id, workspace.id, 'test-token-midturn')

  // Fire the turn WITHOUT awaiting; wait until the subprocess really exists.
  const sendPromise = sm.sendMessage(managedSessionA.id, 'slow mid-turn message')
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && spawnRecords.length < 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  expect(spawnRecords.length).toBe(1)
  const childA = fakeChildren[0]!

  // User navigates home mid-turn — the shell emits the token-scoped
  // clearActiveViewing. The leave boundary runs while the turn is live and
  // must be skipped by the guards (marker stays set for the turn-end round).
  sm.clearActiveViewingSession('test-token-midturn', managedSessionA.id, workspace.id)
  await new Promise(resolve => setTimeout(resolve, 150))
  const stillProcessing = managedSessionA.isProcessing || managedSessionA.agent?.isProcessing?.() === true
  console.log(`mid-turn checkpoint: stillProcessing=${stillProcessing} killsForPid=${killRecords.filter(k => k.pid === childA.pid).length}`)
  expect(stillProcessing).toBe(true)
  expect(killRecords.some(k => k.pid === childA.pid)).toBe(false)

  await sendPromise
  await waitForSessionSettled(managedSessionA)
  // P1-2: the turn must have completed NORMALLY before the hand-back assertion
  // — the delayed reply arrived as a real assistant message, no error turn.
  const assistantMessages = managedSessionA.messages.filter((m: { role: string }) => m.role === 'assistant')
  const errorMessages = managedSessionA.messages.filter((m: { role: string }) => m.role === 'error')
  console.log(`mid-turn completion: assistantMessages=${assistantMessages.length} errorMessages=${errorMessages.length} lastTurnFailure=${JSON.stringify(managedSessionA.lastTurnFailure ?? null)}`)
  expect(assistantMessages.length).toBeGreaterThanOrEqual(1)
  expect(errorMessages.length).toBe(0)
  expect(managedSessionA.lastTurnFailure).toBeUndefined()
  const childAKilled = await waitForChildKilled(childA.pid, 10_000)
  printTimeline('mid-turn leave variant')
  const alive = aliveChildCount()
  console.log(`summary mid-turn leave: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childAKilled=${childAKilled}`)
  expect(childAKilled).toBe(true)
  expect(alive).toBe(0)
}, 60_000)

// [leak fix] Guard-deferred hand-back must RETRY when the guard clears
// (真机 Case A): the session was viewed, then left while an async operation
// (e.g. AI title generation on the same subprocess) was still running — the
// leave hand-back is deferred by the isAsyncOperationOngoing guard and must
// converge at the async-op-finish retry point instead of being lost forever.
test('[leak fix] hand-back deferred by an async operation converges when the operation finishes', async () => {
  t0 = Date.now()

  const sessionA = createSessionRecord(`async-op-a-${sessionCounter}`)
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-async')
  await sm.sendMessage(sessionA.id, 'A message one')
  await waitForSessionSettled(sessionA)
  const childA = fakeChildren[0]!
  expect(childA.exited).toBe(false)

  // An async operation starts and is still running when the user navigates home.
  sessionA.isAsyncOperationOngoing = true
  sm.clearActiveViewingSession('test-token-async', sessionA.id, workspace.id)
  // The leave marker is set (the leave genuinely happened)…
  expect(sessionA.agentOrphanedByViewingLeave).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 150))
  // …but the hand-back is DEFERRED by the guard, not lost: no kill, marker kept.
  expect(killRecords.some(k => k.pid === childA.pid)).toBe(false)
  expect(sessionA.agentOrphanedByViewingLeave).toBe(true)

  // The operation finishes — production clears the flag and invokes the retry
  // point at every flag-clear site (async_operation finally blocks); the
  // (sm as any) call stands in for exactly that production hook invocation.
  sessionA.isAsyncOperationOngoing = false
  ;(sm as unknown as { maybeHandbackMarkedSession: (m: unknown, reason: string) => void })
    .maybeHandbackMarkedSession(sessionA, 'viewing-left-after-async-op')
  const childAKilled = await waitForChildKilled(childA.pid, 10_000)
  printTimeline('async-op deferred handback variant')
  const alive = aliveChildCount()
  console.log(`summary async-op handback: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childAKilled=${childAKilled} marker=${sessionA.agentOrphanedByViewingLeave}`)
  expect(childAKilled).toBe(true)
  expect(alive).toBe(0)
  expect(sessionA.agentOrphanedByViewingLeave).toBe(false)
}, 60_000)

// [leak fix] Re-bind determinism (真机 Case B): re-registering a marked
// session = the user is back — the marker is cleared SYNCHRONOUSLY, the
// runtime is kept, and NO hand-back may fire from any retry point afterwards
// until the view actually leaves again.
test('[leak fix] re-binding a marked session clears the marker and never hands back until the next leave', async () => {
  t0 = Date.now()

  const sessionA = createSessionRecord(`rebind-a-${sessionCounter}`)
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-rebind-1')
  await sm.sendMessage(sessionA.id, 'A message one')
  await waitForSessionSettled(sessionA)
  const childA = fakeChildren[0]!
  expect(childA.exited).toBe(false)

  // Leave while a (stubbed) async operation is running → deferred hand-back.
  sessionA.isAsyncOperationOngoing = true
  sm.clearActiveViewingSession('test-token-rebind-1', sessionA.id, workspace.id)
  expect(sessionA.agentOrphanedByViewingLeave).toBe(true)
  expect(killRecords.some(k => k.pid === childA.pid)).toBe(false)

  // The user comes BACK: re-bind with a fresh token. The marker must clear
  // synchronously — no retry point may hand the runtime back afterwards.
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-rebind-2')
  expect(sessionA.agentOrphanedByViewingLeave).toBe(false)
  sessionA.isAsyncOperationOngoing = false
  ;(sm as unknown as { maybeHandbackMarkedSession: (m: unknown, reason: string) => void })
    .maybeHandbackMarkedSession(sessionA, 'viewing-left-after-async-op')
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(killRecords.some(k => k.pid === childA.pid)).toBe(false)
  expect(childA.exited).toBe(false)
  expect(aliveChildCount()).toBe(1)

  // The user leaves AGAIN (for real) → NOW the hand-back fires.
  sm.clearActiveViewingSession('test-token-rebind-2', sessionA.id, workspace.id)
  const childAKilled = await waitForChildKilled(childA.pid, 10_000)
  printTimeline('rebind determinism variant')
  const alive = aliveChildCount()
  console.log(`summary rebind determinism: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childAKilled=${childAKilled}`)
  expect(childAKilled).toBe(true)
  expect(alive).toBe(0)
}, 60_000)

// [leak fix] Hand-back must not break reuse: coming BACK to a handed-back
// session cold-starts exactly one fresh runtime, while the old child stays
// dead (it was genuinely killed at the leave boundary, not orphaned).
test('[leak fix] returning to a handed-back session cold-starts one fresh runtime, old child stays dead', async () => {
  t0 = Date.now()

  const sessionA = createSessionRecord(`back-a-${sessionCounter}`)
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-back-1')
  await sm.sendMessage(sessionA.id, 'A first message')
  await waitForSessionSettled(sessionA)
  const childA = fakeChildren[0]!
  expect(childA.exited).toBe(false)

  // User navigates home → the shell emits the token-scoped clearActiveViewing
  // and the runtime is handed back at the leave boundary.
  sm.clearActiveViewingSession('test-token-back-1', sessionA.id, workspace.id)
  const childAKilled = await waitForChildKilled(childA.pid, 10_000)
  expect(childAKilled).toBe(true)
  expect(aliveChildCount()).toBe(0)

  // User returns to A (fresh token — clears the leave marker) and sends a
  // second message: a cold start is allowed (the runtime was handed back),
  // exactly one new spawn, old child stays dead.
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-back-2')
  await sm.sendMessage(sessionA.id, 'A second message after coming back')
  await waitForSessionSettled(sessionA)

  printTimeline('return cold-start variant')
  const alive = aliveChildCount()
  const newChild = fakeChildren[1]!
  console.log(`summary return cold-start: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} newChildAlive=${!newChild.exited}`)
  expect(spawnRecords.length).toBe(2)
  expect(alive).toBe(1)
  expect(newChild.exited).toBe(false)
  expect(killRecords.some(k => k.pid === childA.pid)).toBe(true)
}, 60_000)

// [leak fix] clearActiveViewing is a token-scoped CAS: whichever order the
// shell events land in — set(Y) BEFORE clear(token,X), or clear(token,C)
// BEFORE set(D) — the outcome is identical (the left session handed back, the
// successor untouched). A clear whose token no longer matches is a pure no-op,
// so an out-of-order event can never dispose the successor's runtime.
test('[leak fix] clearActiveViewing is order-idempotent against the viewing token bindings', async () => {
  t0 = Date.now()

  // ---- order 1: set(Y) lands first, clear(token,X) arrives afterwards ----
  const sessionX = createSessionRecord(`cas-x-${sessionCounter}`)
  sm.setActiveViewingSession(sessionX.id, workspace.id, 'test-token-cas-x')
  await sm.sendMessage(sessionX.id, 'X message one')
  await waitForSessionSettled(sessionX)
  const childX = fakeChildren[0]!
  expect(childX.exited).toBe(false)

  const sessionY = createSessionRecord(`cas-y-${sessionCounter}`)
  // The shell registers Y with a FRESH token. X still holds its own token, so
  // X is NOT handed back yet — only the clear of X's own token does that.
  sm.setActiveViewingSession(sessionY.id, workspace.id, 'test-token-cas-y')
  expect(childX.exited).toBe(false)
  await sm.sendMessage(sessionY.id, 'Y message one')
  await waitForSessionSettled(sessionY)
  const childY = fakeChildren[1]!

  // X's own token clears → X loses its LAST registration → handed back.
  sm.clearActiveViewingSession('test-token-cas-x', sessionX.id, workspace.id)
  await waitForChildKilled(childX.pid, 10_000)
  expect(childX.exited).toBe(true)
  expect(childY.exited).toBe(false)

  // Re-clearing X's already-removed token — pure no-op.
  const killsBeforeNoopReclear = killRecords.length
  sm.clearActiveViewingSession('test-token-cas-x', sessionX.id, workspace.id)
  expect(killRecords.length).toBe(killsBeforeNoopReclear)
  expect(aliveChildCount()).toBe(1)

  // Y untouched and still reusing its runtime.
  await sm.sendMessage(sessionY.id, 'Y message two')
  await waitForSessionSettled(sessionY)
  expect(spawnRecords.length).toBe(2)

  // ---- order 2: clear(token,C) lands first, set(D) afterwards ----
  const sessionC = createSessionRecord(`cas-c-${sessionCounter}`)
  sm.setActiveViewingSession(sessionC.id, workspace.id, 'test-token-cas-c')
  await sm.sendMessage(sessionC.id, 'C message one')
  await waitForSessionSettled(sessionC)
  const childC = fakeChildren[2]!
  expect(childC.exited).toBe(false)

  const sessionD = createSessionRecord(`cas-d-${sessionCounter}`)
  sm.clearActiveViewingSession('test-token-cas-c', sessionC.id, workspace.id) // C's token still bound → disposed
  await waitForChildKilled(childC.pid, 10_000)
  expect(childC.exited).toBe(true)

  sm.setActiveViewingSession(sessionD.id, workspace.id, 'test-token-cas-d') // successor arrives after the clear
  await sm.sendMessage(sessionD.id, 'D message one')
  await waitForSessionSettled(sessionD)
  const childD = fakeChildren[3]!

  await sm.sendMessage(sessionD.id, 'D message two')
  await waitForSessionSettled(sessionD)

  printTimeline('CAS ordering variant')
  const alive = aliveChildCount()
  console.log(`summary cas-ordering: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childDAlive=${!childD.exited}`)
  // Y and D both remain registered and warm (their tokens were never cleared);
  // X and C were handed back by their own token clears.
  expect(spawnRecords.length).toBe(4)
  expect(killRecords.length).toBe(2)
  expect(alive).toBe(2)
  expect(childD.exited).toBe(false)
}, 60_000)

// [leak fix] TAB-VISIBILITY boundary (真机 98ecf6e90 复验): 「首页」是独立
// tab——sessions 视图 keep-alive 隐藏、navState.details 不变、ChatPage 不卸载。
// The shell therefore releases the token on visibility loss (no new session
// registered): the session's runtime is handed back even though nothing about
// its navState changed.
test('[leak fix] tab switch away from the sessions view releases the token and hands the runtime back', async () => {
  t0 = Date.now()

  const sessionA = createSessionRecord(`tab-a-${sessionCounter}`)
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-tab-1')
  await sm.sendMessage(sessionA.id, 'A message one')
  await waitForSessionSettled(sessionA)
  const childA = fakeChildren[0]!
  expect(childA.exited).toBe(false)

  // User switches to the home tab: the sessions view is hidden (keep-alive),
  // navState.details unchanged — the shell still releases A's token.
  sm.clearActiveViewingSession('test-token-tab-1', sessionA.id, workspace.id)
  const childAKilled = await waitForChildKilled(childA.pid, 10_000)
  printTimeline('tab-visibility variant')
  const alive = aliveChildCount()
  console.log(`summary tab-visibility: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childAKilled=${childAKilled}`)
  expect(childAKilled).toBe(true)
  expect(alive).toBe(0)
  expect(spawnRecords.length).toBe(1)
}, 60_000)

// [leak fix] Home round-trip: leaving to the home tab releases the token;
// coming BACK to the SAME session re-registers it with a fresh token — the
// runtime cold-starts exactly once on the next send and subsequent sends
// reuse the new subprocess normally.
test('[leak fix] home round-trip re-registers the same session: one cold start, then normal reuse', async () => {
  t0 = Date.now()

  const sessionA = createSessionRecord(`roundtrip-a-${sessionCounter}`)
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-roundtrip-1')
  await sm.sendMessage(sessionA.id, 'A first message')
  await waitForSessionSettled(sessionA)
  const childA = fakeChildren[0]!
  expect(childA.exited).toBe(false)

  // Home tab: token released, runtime handed back.
  sm.clearActiveViewingSession('test-token-roundtrip-1', sessionA.id, workspace.id)
  await waitForChildKilled(childA.pid, 10_000)
  expect(childA.exited).toBe(true)
  expect(spawnRecords.length).toBe(1)

  // Back to the sessions tab, same session selected → fresh token registration.
  sm.setActiveViewingSession(sessionA.id, workspace.id, 'test-token-roundtrip-2')
  await sm.sendMessage(sessionA.id, 'A message after coming home')
  await waitForSessionSettled(sessionA)
  const newChild = fakeChildren[1]!

  // And the new runtime is reused for the next send (no further spawn).
  await sm.sendMessage(sessionA.id, 'A second message after coming home')
  await waitForSessionSettled(sessionA)

  printTimeline('home round-trip variant')
  const alive = aliveChildCount()
  console.log(`summary home round-trip: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} newChildAlive=${!newChild.exited}`)
  expect(spawnRecords.length).toBe(2)
  expect(killRecords.length).toBe(1)
  expect(alive).toBe(1)
  expect(newChild.exited).toBe(false)
}, 60_000)

// [fix-agent-subprocess-leak] auth-retry leg: the old attemptAuthRetry path did
// a bare `managed.agent = null` — the live pi-agent-server child was orphaned
// (never killed) on every auth-expired message. The fix routes the teardown
// through disposeManagedAgentRuntime, so the OLD child must be killed and the
// retried message must land on a NEW subprocess (second spawn).
test('[leak fix] auth-retry: an auth-expired turn kills the old subprocess instead of orphaning it', async () => {
  t0 = Date.now()

  await sm.sendMessage(managed.id, 'AUTH-FAIL message one')
  // attemptAuthRetry disposes the old agent (kill of the first child) and
  // resends the same message on a fresh runtime (second spawn). The retry hits
  // the same auth error once more and lands as a terminal error —
  // authRetryAttempted guards the loop, so the end state is deterministic.
  expect(spawnRecords.length).toBeGreaterThanOrEqual(1)
  const firstPid = spawnRecords[0]!.pid
  const deadline = Date.now() + 30_000
  let oldKilled = false
  while (Date.now() < deadline) {
    oldKilled = killRecords.some(k => k.pid === firstPid)
    if (oldKilled && spawnRecords.length >= 2 && aliveChildCount() <= 1 && !managed.isProcessing) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  printTimeline('auth-retry variant')
  const alive = aliveChildCount()
  console.log(`summary auth-retry: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} firstPidKilled=${oldKilled}`)
  expect(oldKilled).toBe(true)
  expect(spawnRecords.length).toBeGreaterThanOrEqual(2)
  expect(alive).toBeLessThanOrEqual(1)
}, 60_000)

// ---------------------------------------------------------------------------
// [POO-503 runtime reclaim] Automation-initiated sessions (a project-automation
// run session AND anything spawned from it — both carry `triggeredBy`) are
// NEVER viewed while they work: the viewing-leave boundary that reclaims every
// other session's runtime never fires for them, so before the fix each
// finished run left a pi-agent-server subprocess alive until quit. The turn-end
// boundary now marks an unviewed automation session itself ('run-settled') —
// its turn IS its whole life — while other never-viewed sessions (Edit
// Popover, Goal continuations, background tasks) keep cross-turn reuse
// (covered by the never-viewed variant above, which asserts TWO warm
// subprocesses with zero kills).
// ---------------------------------------------------------------------------
const createAutomationSessionRecord = (
  id: string,
  triggeredBy: { automationName?: string; timestamp?: number; automationRunId?: string },
): any => {
  const managedSession = createSessionRecord(id)
  managedSession.hidden = true
  managedSession.triggeredBy = triggeredBy
  return managedSession
}

// POO-503 case 1 — the run session itself (triggeredBy carries automationRunId):
// never registered as viewed, one turn, then the runtime must be handed back at
// the turn-end boundary ('run-settled'). A follow-up message cold-starts a NEW
// subprocess — proof the runtime was handed back, not broken.
test('[POO-503] automation run session hands its runtime back at turn end; next message cold-starts a fresh subprocess', async () => {
  t0 = Date.now()

  const runSession = createAutomationSessionRecord(`pa-run-${sessionCounter}`, {
    automationName: 'x', timestamp: Date.now(), automationRunId: 'pa-run-test-1',
  })
  // NOTE: no viewing registration — the run session is never viewed.
  await sm.sendMessage(runSession.id, 'run session first turn')
  await waitForSessionSettled(runSession)
  expect(spawnRecords.length).toBe(1)
  const childRun = fakeChildren[0]!

  // The turn settled with nobody watching → handed back at the same choke point.
  const childRunKilled = await waitForChildKilled(childRun.pid, 10_000)
  printTimeline('pa run-settled variant, after turn 1')
  console.log(`summary pa run-settled turn1: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} childRunKilled=${childRunKilled}`)
  expect(childRunKilled).toBe(true)
  expect(childRun.exited).toBe(true)
  expect(aliveChildCount()).toBe(0)

  // Second message on the SAME session: a cold start is allowed (the runtime
  // was handed back), exactly one new spawn, and the old child stays dead.
  await sm.sendMessage(runSession.id, 'run session second turn after hand-back')
  await waitForSessionSettled(runSession)
  const secondChild = fakeChildren[1]!
  // Turn 2 ends unviewed too — its runtime is handed back at its own turn end
  // (the hand-back runs async after the settle; wait for it deterministically).
  const secondChildKilled = await waitForChildKilled(secondChild.pid, 10_000)
  const spawnedPids = spawnRecords.map(s => s.pid)
  printTimeline('pa run-settled variant, after turn 2')
  const alive = aliveChildCount()
  console.log(`summary pa run-settled turn2: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} pids=${JSON.stringify(spawnedPids)} oldChildStillDead=${childRun.exited} secondChildKilled=${secondChildKilled}`)
  expect(spawnRecords.length).toBe(2)
  expect(spawnedPids[1]).not.toBe(childRun.pid)
  expect(childRun.exited).toBe(true)
  expect(secondChildKilled).toBe(true)
  // Bounded: at most one live subprocess at any time, never a pile-up across turns.
  expect(alive).toBe(0)
}, 60_000)

// POO-503 case 2 — the user opened the run from the records and IS watching at
// turn end: the runtime is KEPT (turn-end boundary must not reclaim a viewed
// session); it is reclaimed afterwards by the ordinary viewing-leave boundary.
test('[POO-503] automation run session watched at turn end keeps its runtime; leaving hands it back', async () => {
  t0 = Date.now()

  const runSession = createAutomationSessionRecord(`pa-run-watched-${sessionCounter}`, {
    automationName: 'x', timestamp: Date.now(), automationRunId: 'pa-run-test-2',
  })
  // The user is watching the run when its turn settles.
  sm.setActiveViewingSession(runSession.id, workspace.id, 'test-token-pa-watched')
  await sm.sendMessage(runSession.id, 'watched run session turn')
  await waitForSessionSettled(runSession)
  expect(spawnRecords.length).toBe(1)
  const childRun = fakeChildren[0]!
  // Give any (wrongly) scheduled hand-back a chance to surface before asserting KEPT.
  await new Promise(resolve => setTimeout(resolve, 300))
  printTimeline('pa watched variant, after turn')
  console.log(`summary pa watched: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} childAlive=${!childRun.exited}`)
  expect(childRun.exited).toBe(false)
  expect(killRecords.some(k => k.pid === childRun.pid)).toBe(false)

  // The user navigates away → the ordinary viewing-leave boundary reclaims it.
  sm.clearActiveViewingSession('test-token-pa-watched', runSession.id, workspace.id)
  const childRunKilled = await waitForChildKilled(childRun.pid, 10_000)
  const alive = aliveChildCount()
  console.log(`summary pa watched leave: childRunKilled=${childRunKilled} aliveFakeChildren=${alive}`)
  expect(childRunKilled).toBe(true)
  expect(alive).toBe(0)
}, 60_000)

// POO-503 case 3 — a DERIVED child session (spawned from a run session: its
// triggeredBy carries the automation name but NO automationRunId — the exact
// shape spawn_session stamps). Same reclaim contract as the run session.
test('[POO-503] derived automation child session (triggeredBy without runId) hands its runtime back at turn end', async () => {
  t0 = Date.now()

  const childSession = createAutomationSessionRecord(`pa-child-${sessionCounter}`, {
    automationName: 'x', timestamp: Date.now(),
  })
  // NOTE: no viewing registration — nobody ever watches a derived child.
  await sm.sendMessage(childSession.id, 'derived child session turn')
  await waitForSessionSettled(childSession)
  expect(spawnRecords.length).toBe(1)
  const childDerived = fakeChildren[0]!
  const childDerivedKilled = await waitForChildKilled(childDerived.pid, 10_000)
  printTimeline('pa derived-child variant')
  const alive = aliveChildCount()
  console.log(`summary pa derived-child: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive} childDerivedKilled=${childDerivedKilled}`)
  expect(childDerivedKilled).toBe(true)
  expect(childDerived.exited).toBe(true)
  expect(alive).toBe(0)
}, 60_000)
