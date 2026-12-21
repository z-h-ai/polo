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
const llmServer = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    const url = new URL(req.url)
    if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
      llmRequests++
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
  jest.spyOn(sm, 'persistSession').mockImplementation(() => {})
  jest.spyOn(sm, 'assistantBillingFor').mockImplementation(() => undefined)
})
afterEach(() => { jest.restoreAllMocks(); resetProductSpaceExecutionRegistryForTests() })

const waitForTurnSettled = async (): Promise<void> => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const processing = managed.isProcessing || managed.agent?.isProcessing?.() === true
    if (!processing) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('turn did not settle within 60s')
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
// start"): if the diag lands each message on a FRESH session while previous
// sessions stay open, every message necessarily spawns a new subprocess and
// the previous session's child is never killed — the observed per-message
// "leak" shape. This documents the driving-pattern difference without
// touching production code.
test('diagnostic: each message on a fresh session while previous sessions stay open reproduces the per-message spawn shape', async () => {
  t0 = Date.now()

  const first = managed
  await sm.sendMessage(first.id, 'session A message one')
  await waitForTurnSettled()
  expect(spawnRecords.length).toBe(1)
  const childA = fakeChildren[0]!

  // Message B goes to a NEW managed session; session A stays open (not
  // deleted), so its agent — and its child — remain alive.
  const second = createManagedSession({ id: `leak-session-b-${sessionCounter}`, name: 'Leak B', model: 'local-model', llmConnection: localLlm, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(second, { accountId: 'account-leak', productSpaceId: 'enterprise', llmConnection: localLlm, model: 'local-model', messagesLoaded: true, messages: [{ id: 'user-b1', role: 'user', content: 'hello', timestamp: 1 }] })
  sm.sessions.set(second.id, second)
  await sm.sendMessage(second.id, 'session B message one')
  await waitForTurnSettled()

  printTimeline('fresh-session-per-message variant, after message B')
  const alive = fakeChildren.filter(c => !c.exited)
  console.log(`summary: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} aliveFakeChildren=${alive.length} sessionAChildStillAlive=${!childA.exited} llmRequests=${llmRequests}`)

  // Same-session reuse on session A (its agent still holds child A):
  await sm.sendMessage(first.id, 'session A message two')
  await waitForTurnSettled()
  console.log(`after session A second message: totalSpawns=${spawnRecords.length} totalKills=${killRecords.length} llmRequests=${llmRequests}`)
  if (spawnRecords.length === 2) {
    console.log('=== 结论：会话 A 第二条消息同样复用 child A —— 每消息一次 spawn 的形状只出现在「每条消息换新会话」的驱动模式下 ===')
  } else {
    console.log('=== 意外：会话 A 第二条消息触发了新 spawn，请复查 ===')
    console.log(spawnRecords[spawnRecords.length - 1]!.stack)
  }

  // Both children alive, neither killed: the diag-observed shape.
  expect(alive.length).toBe(2)
}, 120_000)
