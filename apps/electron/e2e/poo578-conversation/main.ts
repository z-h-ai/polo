/**
 * poo578-conversation journey orchestrator — the REAL client drives the REAL
 * feishu conversation chain end to end (poo486 recipe, no stub admin — zero
 * HTTP):
 *
 * Real Main path (this process):
 *   - a REAL `WsRpcServer` (production transport) carrying the REAL
 *     `registerConnectorHandlers` glue; boot parity helpers run too
 *     (`sweepStaleConnectingRows` at boot, `cancelAllConnectorSessions` on
 *     before-quit);
 *   - the REAL `MessagingGateway` — the lark BridgedAdapter the channel
 *     orchestrator registers goes straight into it, so owner-gate, front-desk
 *     delegation, delivery routes and reply fan-out are the production code;
 *   - the REAL front desk (`createFrontDeskCoordinator` + the REAL
 *     `createFrontDeskStateStore` over front-desk-state.json) composed by the
 *     harness onto the harness session manager (the port surface
 *     `createConnectorChannelDeps` reads: `sessionManager.frontDesk`);
 *   - a REAL session RECORD shim: sessions persist as
 *     `{ws}/project-sessions/{projectId}/sessions/{id}/session.jsonl` and the
 *     fake pi turn emits REAL gateway SessionEvents (`text_complete` +
 *     `complete`) through `gateway.onSessionEvent` — the same entry the
 *     production event sink uses. Zero model calls anywhere: the judge tier
 *     rides a SCRIPTED fake complete port (every verdict pre-queued by the
 *     scenario that needs it; rules-layer scenarios never touch it).
 *
 * Real renderer path (host page): production TabShell; the connect click goes
 * through the production connectors:* RPC family (poo486's C2 flow).
 *
 * Fake lark-cli: the feishu driver runs the journey's fake through the
 * GUARDED `POLO_TEST_LARK_CLI` seam. Its `event consume` spawns a REAL
 * `__bus_daemon` child per start (C1's kill target) and exits transient when
 * the daemon dies — the production restart path must respawn consumer+daemon.
 *
 * Scenarios (one assertion block each, all into results.json):
 *   B1 挂起问句回数字  → 新会话第一条 user 消息 = 原话 + 出站送达
 *   B2 换话题新建      → 第二会话 + 原话入会话 + 出站送达
 *   B3 问句回项目名    → 落进该项目会话
 *   B4 双会话并行      → 各有原话与出站，投递路由互不串；msg1 用 held 变体
 *                      (holdTurnMs 1200) 断言路由在回复之前已注册
 *   C2 关窗取消        → pendingAsk 被清除、新消息正常路由、无残留
 *   C3 陈旧零目标 complete → 不再误发引导句（P1-2：聊天回合已结清即静默）
 *   C1 总线换血        → kill -9 守护进程 → 夹具写 SDK 断连/重连两行 →
 *                      watch 触发 bounce（client-log 断言）→ 10s 内新
 *                      consumer+守护进程 → 仍送达
 */

import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import log from 'electron-log/main'
import { WsRpcServer } from '../../src/transport/server'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { registerConnectorHandlers, cancelAllConnectorSessions, sweepStaleConnectingRows } from '../../src/main/handlers/connectors'
import { registerTabBrowserHandlers } from '../../src/main/handlers/tab-browser'
import { connectorStoreFileName } from '@polo-ai/shared/connectors/storage'
import { MessagingGateway, type BridgedAdapter } from '@polo-ai/messaging-gateway'
import { configureFeishuChannelOrchestrator, getFeishuChannelOrchestrator } from '../../src/main/connectors/feishu-channel-orchestrator'
import { getFeishuConnectorDriver } from '../../src/main/connectors/feishu-data-plane'
import { setDefaultProjectEntry, getDefaultProjectEntry } from '@polo-ai/shared/config/default-project-entry'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
// The server-core exports map does NOT expose ./messaging-front-desk (a bare
// subpath import degrades to a runtime resolution failure — the poo486 V16
// finding), so the REAL front-desk modules come in through relative source
// imports, bundled by esbuild like every other harness package source.
import {
  createFrontDeskCoordinator,
  createFrontDeskStateStore,
  type FrontDeskAskOption,
  type FrontDeskCoordinator,
  type FrontDeskSessionPort,
  type FrontDeskSessionSummary,
} from '../../../../packages/server-core/src/messaging-front-desk/index.ts'

const BUILD = process.env.POO578_BUILD_DIR!
const OUT = process.env.POO578_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO578_SOURCE_REF ?? 'unknown'
const RPC_PORT = Number(process.env.POO578_RPC_PORT!)
const CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR!
const LARK_STATE = process.env.POO578_LARK_STATE!
const CLI_LOG = process.env.POO578_CLI_LOG!
const SPOOL = process.env.POO578_LARK_SPOOL!
const BUS_LOG = process.env.POO578_LARK_BUS_LOG!
if (!BUILD || !OUT || !Number.isFinite(RPC_PORT) || !CONFIG_DIR || !LARK_STATE || !SPOOL || !BUS_LOG) {
  throw new Error('poo578 harness requires POO578_BUILD_DIR, POO578_EVIDENCE_DIR, POO578_RPC_PORT, POLO_AI_CONFIG_DIR, POO578_LARK_STATE, POO578_LARK_SPOOL, POO578_LARK_BUS_LOG')
}

const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const WORKSPACE_ID = 'ws-a'
const CONNECTOR_TAB_ID = 'connector'
const PLATFORM_KEY = `${process.platform}-${process.arch}`
const OWNER_ID = 'ou_owner_test'
const CHANNEL_KEY = 'lark:ou_owner_test'
/** Fake-CLI spawn/exec can lag seconds on macOS — journey waits use this. */
const CLI_SPAWN_BUDGET_MS = 15000
/** The fake pi's turn latency (the stand-in for a model roundtrip). */
const FAKE_TURN_DELAY_MS = 150
/** The fixed zero-target guidance sentence (gateway POO-578 ①A). */
const UNBOUND_GUIDANCE = '这条回复还没落到具体会话。请先回复上面的数字选择放哪儿，再继续对话。'
/** The two fixture projects (cards order = ask option order). */
const PROJECTS = [
  { projectId: 'proj-default', name: '默认项目' },
  { projectId: 'proj-ops', name: '部署上线' },
]

const WS_ROOT = join(CONFIG_DIR, 'workspaces', WORKSPACE_ID)
const MESSAGING_DIR = join(WS_ROOT, 'messaging')

/** Wait until the fake-CLI evidence trail contains a line — bounded. */
async function untilCliCall(matches: (line: string) => boolean, label: string): Promise<string[]> {
  await until(() => readCliCalls().some(matches), CLI_SPAWN_BUDGET_MS)
  return readCliCalls().filter(matches)
}

/** POO-513 U8 收尾修复: a SELF-REPLICATING noop logger (child() returns
 * itself) — the gateway derives child loggers per component. */
function makeNoopLogger(): {
  info: (message?: string, meta?: unknown) => void
  warn: (message?: string, meta?: unknown) => void
  error: (message?: string, meta?: unknown) => void
  child: () => ReturnType<typeof makeNoopLogger>
} {
  const self = {
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => self,
  }
  return self
}

/** P2-7: the orchestrator's logger — RECORDS every line into
 * harnessState.orchestratorLog (the C1 bounce assertion greps it the way a
 * real client's main.log is grepped) and forwards to electron-log so the
 * lines land in the journey's own main.log too. Self-replicating child. */
function makeRecordingLogger(): {
  info: (message?: string, meta?: unknown) => void
  warn: (message?: string, meta?: unknown) => void
  error: (message?: string, meta?: unknown) => void
  child: () => ReturnType<typeof makeRecordingLogger>
} {
  const push = (level: string, message: string, meta: unknown) => {
    harnessState.orchestratorLog.push(`${level} ${message} ${JSON.stringify(meta ?? '')}`)
    log.info(`[poo578-feishu] ${level} ${message}`)
  }
  const self = {
    info: (message?: string, meta?: unknown) => push('INFO', String(message ?? ''), meta),
    warn: (message?: string, meta?: unknown) => push('WARN', String(message ?? ''), meta),
    error: (message?: string, meta?: unknown) => push('ERROR', String(message ?? ''), meta),
    child: () => self,
  }
  return self
}

const startedAt = new Date().toISOString()
const result: Record<string, unknown> = {
  sourceRef: SOURCE_REF,
  phase: 'main',
  startedAt,
  electron: process.versions.electron,
  rpcPort: RPC_PORT,
  rpcServerRealTransport: true,
  fakeCli: {
    larkCli: join(BUILD, 'resources', 'bin', PLATFORM_KEY, 'lark-cli'),
    seam: 'POLO_TEST_LARK_CLI (guarded)',
    stateFile: LARK_STATE,
    spool: SPOOL,
    busLog: BUS_LOG,
  },
  checks: [],
  sections: {} as Record<string, { checks: string[]; evidence: string[] }>,
  captures: [],
  sessionFiles: {} as Record<string, string>,
  cliCalls: [] as string[],
  busDaemonLog: [] as string[],
  storeSnapshot: null as unknown,
  judgeCalls: [] as Array<{ tier: string; verdict: unknown }>,
  consoleErrors: [] as Array<{ webContentsId: number; message: string }>,
}
for (const s of ['setup', 'connect', 'B1', 'B2', 'B3', 'B4', 'C2', 'C3', 'C1']) {
  ;(result.sections as Record<string, { checks: string[]; evidence: string[] }>)[s] = { checks: [], evidence: [] }
}
const check = (section: string, name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ section, name, ok, detail })
  const sec = (result.sections as Record<string, { checks: string[]; evidence: string[] }>)[section]
  if (sec) sec.checks.push(name)
  console.log(`${ok ? 'PASS' : 'FAIL'} [${section}] ${name}`, ok ? '' : JSON.stringify(detail ?? null))
}
const delay = (ms = 200) => new Promise<void>(r => setTimeout(r, ms))
async function until(probe: () => unknown | Promise<unknown>, ms = 15000) {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try { last = await probe(); if (last) return } catch (error) { last = error }
    await delay(60)
  }
  throw new Error(`Timeout after ${ms}ms: ${String(last).slice(0, 200)}`)
}

let host: BrowserWindow | null = null
let rpcServer: WsRpcServer | null = null
const js = async <T = any>(expr: string, timeoutMs = 15000): Promise<T> => {
  const wc = host!.webContents
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`executeJavaScript timeout (${timeoutMs})`)), timeoutMs)
  })
  try {
    return await Promise.race([wc.executeJavaScript(expr, true) as Promise<T>, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function captureHost(section: string, name: string) {
  host!.show()
  host!.focus()
  await delay(220)
  const image = await host!.capturePage()
  const file = `${name}.png`
  const path = join(OUT, file)
  writeFileSync(path, image.toPNG())
  result.captures.push({
    section,
    path,
    file,
    sha256: createHash('sha256').update(image.toPNG()).digest('hex'),
    capturedAt: new Date().toISOString(),
  })
  const sec = (result.sections as Record<string, { checks: string[]; evidence: string[] }>)[section]
  if (sec) sec.evidence.push(file)
}

/* ── evidence readers ────────────────────────────────────────────────────── */

function readCliCalls(): string[] {
  try {
    return readFileSync(CLI_LOG, 'utf-8').split('\n').filter(l => l.trim())
  } catch {
    return []
  }
}

/** The scope's connector store rows, read straight off disk (the REAL store). */
function storeRows(): Array<Record<string, unknown>> {
  try {
    const raw = JSON.parse(readFileSync(join(CONFIG_DIR, 'connectors', connectorStoreFileName(ACCOUNT_ID)), 'utf-8')) as {
      spaces?: Record<string, Array<Record<string, unknown>>>
    }
    return raw.spaces?.[PRODUCT_SPACE_ID] ?? []
  } catch {
    return []
  }
}

/** Flip the fake lark-cli's auth verdict (waiting → connected). */
function setLarkState(state: 'waiting' | 'connected'): void {
  if (state === 'connected') writeFileSync(LARK_STATE, 'connected\n')
  else rmSync(LARK_STATE, { force: true })
}

/** The REAL front-desk state file on disk (front-desk-state.json). */
function readFrontDeskStateFile(): {
  focus?: Record<string, unknown>
  pendingAsk?: Record<string, unknown>
  lastRoute?: Record<string, unknown>
} {
  try {
    return JSON.parse(readFileSync(join(MESSAGING_DIR, 'front-desk-state.json'), 'utf-8'))
  } catch {
    return {}
  }
}

function readJsonl<T>(file: string): T[] {
  try {
    return readFileSync(file, 'utf-8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T)
  } catch {
    return []
  }
}

interface JsonlLine { role?: string; content?: string; type?: string }

/** The persisted user messages of one shim session (session.jsonl). */
function sessionUserMessages(sessionId: string): string[] {
  const session = harnessState.sessions.get(sessionId)
  if (!session) return []
  return readJsonl<JsonlLine>(session.file)
    .filter(l => l.role === 'user')
    .map(l => l.content ?? '')
}

function countConsumeStarts(): number {
  return readCliCalls().filter(l => l.includes('consume-start')).length
}

function busDaemonStartLines(): Array<{ pid: number; home: string; ts: number }> {
  try {
    return readFileSync(BUS_LOG, 'utf-8').split('\n').filter(l => l.trim()).map(line => {
      const pid = Number(line.match(/pid=(\d+)/)?.[1] ?? 0)
      const home = line.match(/home=(\S+)/)?.[1] ?? ''
      const ts = Number(line.match(/ts=(\d+)/)?.[1] ?? 0)
      return { pid, home, ts }
    }).filter(e => e.pid > 0)
  } catch {
    return []
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function busDaemonPgrepCount(): number {
  try {
    return execSync(`pgrep -f "${BUILD}/resources/bin/.*lark-cli __bus_daemon" 2>/dev/null`, { shell: '/bin/zsh' })
      .toString().split('\n').map(s => s.trim()).filter(Boolean).length
  } catch {
    return 0
  }
}

/* ── DOM probes (host page) — poo486 parity ──────────────────────────────── */

const MARKET_PROBE = `(() => {
  const view = document.querySelector('[data-testid="connector-market-view"]')
  if (!view) return { present: false }
  const cards = Array.from(view.querySelectorAll('[data-connector-id]')).map(c => ({
    id: c.getAttribute('data-connector-id') || '',
    status: c.getAttribute('data-status'),
  }))
  return { present: true, cardCount: cards.length, cards }
})()`

interface MarketProbe { present: boolean; cardCount?: number; cards?: Array<{ id: string; status: string }> }

const CARD_PROBE = (id: string) => `(() => {
  const card = document.querySelector('[data-testid="connector-card-${id}"]')
  if (!card) return { present: false }
  const r = card.getBoundingClientRect()
  const cancelBtn = card.querySelector('button[aria-label="取消连接"]')
  const connectBtn = card.querySelector('button[aria-label="连接"]')
  return {
    present: true,
    status: card.getAttribute('data-status'),
    name: ((card.querySelector('h3')?.innerText) || '').trim(),
    visible: r.width > 0 && r.height > 0,
    connect: Boolean(connectBtn),
    cancel: Boolean(cancelBtn),
  }
})()`

interface CardProbe { present: boolean; status?: string; name?: string; visible?: boolean; connect?: boolean; cancel?: boolean }

const STRIP_PROBE = `(() => {
  const item = document.querySelector('[data-tab-id="connector"]')
  const home = document.querySelector('[data-testid="topbar-home-tab"]')
  if (!item) return { present: false, homeActive: home ? String(home.className || '').includes('bg-background') : false }
  return {
    present: true,
    active: item.getAttribute('data-active') === 'true',
    title: ((item.innerText || '').trim().split('\\n')[0] || ''),
    homeActive: home ? String(home.className || '').includes('bg-background') : false,
  }
})()`

interface StripProbe { present: boolean; active?: boolean; title?: string; homeActive?: boolean }

async function cardState(id: string): Promise<CardProbe> {
  return js<CardProbe>(CARD_PROBE(id))
}

/** Real mouse click at the center of a selector (poo259 helper). */
async function clickSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number; w: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width }
  })()`)
  if (!rect || rect.w === 0) return false
  const wc = host!.webContents
  wc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  return true
}

/* ── the harness session shim + the REAL front desk composition ──────────── */

interface ShimSession {
  id: string
  projectId: string
  title: string
  file: string
  replies: string[]
  lastMessageAt: number
}

const harnessState: {
  gateway: MessagingGateway | null
  /** P1-11 lesson: the REAL ConnectorChannelDeps the handlers installed. */
  channelDeps: { routeWithFrontDesk?: unknown } | null
  /** The REAL front-desk state store (front-desk-state.json). */
  frontDeskStore: ReturnType<typeof createFrontDeskStateStore> | null
  sessions: Map<string, ShimSession>
  sessionSeq: number
  turnSeq: number
  createdSessions: Array<{ sessionId: string; projectId: string }>
  sessionSends: Array<{ sessionId: string; text: string }>
  /** Spy surface: EVERY outbound through the REAL lark BridgedAdapter. */
  larkSends: Array<{ channelId: string; text: string }>
  /** Scripted judge verdicts — consumed one per fake-complete call. */
  judgeScript: Array<Record<string, unknown>>
  openAuthWindows: Array<{ url: string; source: string }>
  /** P2-7: ONE-SHOT hold for the NEXT fake turn (0 = the default latency) —
   * the B4 variant holds the reply 1.2s past the decision return so the
   * route-registration-before-reply ordering becomes assertable. */
  holdTurnMs: number
  /** P2-B (复审修复): ONE-SHOT fast-turn flag for the NEXT fake turn — the
   * turn's text_complete + complete fire SYNCHRONOUSLY inside sendMessage,
   * before the promise resolves. Only a DECISION-TIME route registration
   * (onLanded 先于回合) can have the route in place when those events fan
   * out; the held variant cannot discriminate that. */
  syncTurn: boolean
  /** P2-7: the orchestrator's recorded log lines (the C1 bounce assertion
   * greps them the way a real client log is grepped). */
  orchestratorLog: string[]
} = {
  gateway: null,
  channelDeps: null,
  frontDeskStore: null,
  sessions: new Map(),
  sessionSeq: 0,
  turnSeq: 0,
  createdSessions: [],
  sessionSends: [],
  larkSends: [],
  judgeScript: [],
  openAuthWindows: [],
  holdTurnMs: 0,
  syncTurn: false,
  orchestratorLog: [],
}

function appendSessionLine(file: string, line: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true })
  appendFileSync(file, `${JSON.stringify(line)}\n`)
}

/** The harness session manager: the ISessionManager surface the handlers and
 * the connector-channel deps consume, with sessions persisted in the
 * production project-sessions layout and a FAKE PI turn (real gateway
 * SessionEvents through gateway.onSessionEvent — zero model calls). */
const harnessSessionManager: Record<string, unknown> = {
  getSessions: (_workspaceId?: string) =>
    [...harnessState.sessions.values()].map(s => ({ id: s.id, name: s.title, projectId: s.projectId, lastMessageAt: s.lastMessageAt })),
  getSession: async (sessionId: string) => {
    const s = harnessState.sessions.get(sessionId)
    return s ? { id: s.id, name: s.title, projectId: s.projectId } : null
  },
  createSession: async (_workspaceId: string, options?: { projectId?: string; name?: string }) => {
    harnessState.sessionSeq += 1
    const id = `sess-p578-${harnessState.sessionSeq}`
    const projectId = options?.projectId ?? 'proj-default'
    const title = options?.name ?? `会话 ${harnessState.sessionSeq}`
    const file = join(WS_ROOT, 'project-sessions', projectId, 'sessions', id, 'session.jsonl')
    appendSessionLine(file, { type: 'session', sessionId: id, projectId, title, createdAt: new Date().toISOString() })
    harnessState.sessions.set(id, { id, projectId, title, file, replies: [], lastMessageAt: Date.now() })
    harnessState.createdSessions.push({ sessionId: id, projectId })
    ;(result.sessionFiles as Record<string, string>)[id] = file
    return { id, projectId, workspaceId: WORKSPACE_ID, name: title }
  },
  sendMessage: async (sessionId: string, text: string, ..._rest: unknown[]) => {
    const session = harnessState.sessions.get(sessionId)
    if (!session) throw new Error(`poo578 shim: unknown session ${sessionId}`)
    harnessState.sessionSends.push({ sessionId, text })
    session.lastMessageAt = Date.now()
    appendSessionLine(session.file, { role: 'user', content: text, at: Date.now(), invocationSource: 'messaging' })
    // The FAKE PI turn: after a short latency, append the assistant line and
    // emit the REAL gateway SessionEvents (text_complete → complete) through
    // the SAME entry the production event sink uses. The gateway then fans
    // the reply out through the session's delivery routes → the REAL lark
    // BridgedAdapter → sendBotText → the fake CLI's im-send.
    const gateway = harnessState.gateway
    harnessState.turnSeq += 1
    const reply = `PI-FIXTURE-REPLY#${harnessState.turnSeq}:${sessionId}`
    const emitTurn = (live: ShimSession): void => {
      live.replies.push(reply)
      live.lastMessageAt = Date.now()
      appendSessionLine(live.file, { role: 'assistant', content: reply, at: Date.now(), fakePi: true })
      gateway?.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, {
        type: 'text_complete', sessionId, text: reply, isIntermediate: false, timestamp: Date.now(),
      })
      gateway?.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, {
        type: 'complete', sessionId, hasUnread: true,
      })
    }
    // P2-B (复审修复): the FAST variant — the turn's events fire
    // SYNCHRONOUSLY inside sendMessage, BEFORE the promise resolves. A
    // route that was not registered at DECISION time (onLanded, which runs
    // before sendMessage) cannot exist yet → the reply hits the zero-target
    // branch and the delivery assertion below turns red. This is the
    // onLanded discriminator the held variant (1200ms) cannot be.
    if (harnessState.syncTurn) {
      harnessState.syncTurn = false
      const live = harnessState.sessions.get(sessionId)
      if (live) emitTurn(live)
      return
    }
    // P2-7: a scenario-held variant (holdTurnMs, one-shot) delays the reply
    // PAST the front desk's decision return — the route must already be
    // registered when the late reply fans out.
    const turnDelay = harnessState.holdTurnMs > 0 ? harnessState.holdTurnMs : FAKE_TURN_DELAY_MS
    harnessState.holdTurnMs = 0
    setTimeout(() => {
      const live = harnessState.sessions.get(sessionId)
      if (!live) return
      emitTurn(live)
    }, turnDelay)
  },
}

/** The newest fake-pi reply of one session (the outbound marker to await). */
function replyMarkerOf(sessionId: string, index = -1): string {
  const session = harnessState.sessions.get(sessionId)
  if (!session || session.replies.length === 0) throw new Error(`poo578: no fake-pi reply yet for ${sessionId}`)
  return session.replies.at(index)!
}

/** Wait until the fake pi produced at least `count` replies for a session. */
async function untilReplies(sessionId: string, count: number, ms = 20000): Promise<string> {
  await until(() => (harnessState.sessions.get(sessionId)?.replies.length ?? 0) >= count, ms)
  const session = harnessState.sessions.get(sessionId)!
  return session.replies[count - 1]!
}

/** Wait until the REAL lark adapter delivered a text through the spy. */
async function untilLarkSend(marker: string, ms = 20000): Promise<{ channelId: string; text: string }> {
  await until(() => harnessState.larkSends.find(s => s.text.includes(marker)), ms)
  return harnessState.larkSends.find(s => s.text.includes(marker))!
}

/** Inject one inbound owner message into the fake CLI's event spool. */
function injectInbound(messageId: string, text: string): void {
  appendFileSync(SPOOL, JSON.stringify({
    message_id: messageId, sender_id: OWNER_ID, chat_type: 'p2p', sender_type: 'user',
    content: JSON.stringify({ text }), create_time: Math.floor(Date.now() / 1000),
  }) + '\n')
}

/** Seed a pending ask through the REAL state store (production write path). */
function seedPendingAsk(originalText: string, options: FrontDeskAskOption[]): void {
  harnessState.frontDeskStore!.setPendingAsk(CHANNEL_KEY, {
    options,
    originalText,
    expiresAt: Date.now() + 600_000,
  })
}

function pendingAskFromFile(): { originalText?: string; options?: FrontDeskAskOption[] } | null {
  const file = readFrontDeskStateFile().pendingAsk
  return (file?.[CHANNEL_KEY] ?? null) as { originalText?: string; options?: FrontDeskAskOption[] } | null
}

/** The REAL front desk composed onto the harness session manager — the port
 * surface `createConnectorChannelDeps` reads (`sessionManager.frontDesk`).
 * State layer = the REAL file-backed store; rules layer = the REAL
 * coordinator; the judge tier rides the SCRIPTED fake complete port. */
function buildFrontDesk(): FrontDeskCoordinator {
  const sessionPort: FrontDeskSessionPort = {
    listSpaceSessions: (): FrontDeskSessionSummary[] =>
      [...harnessState.sessions.values()]
        .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
        .map(s => ({ sessionId: s.id, projectId: s.projectId, title: s.title, lastMessageAt: s.lastMessageAt })),
    getContext: (sessionId) => {
      const s = harnessState.sessions.get(sessionId)
      return s ? { sessionId: s.id, projectId: s.projectId, title: s.title } : null
    },
    createSession: async ({ projectId, name }) => {
      const created = await (harnessSessionManager.createSession as (ws: string, o?: { projectId?: string; name?: string }) => Promise<{ id: string }>)(
        WORKSPACE_ID, { projectId, ...(name !== undefined ? { name } : {}) })
      return { sessionId: created.id, title: harnessState.sessions.get(created.id)?.title ?? created.id }
    },
    sendMessage: async (sessionId, message) => {
      await (harnessSessionManager.sendMessage as (id: string, text: string) => Promise<void>)(sessionId, message)
    },
    cancelIfProcessing: async () => false,
    appendSessionNotice: async (sessionId, message) => {
      const s = harnessState.sessions.get(sessionId)
      if (s) appendSessionLine(s.file, { role: 'notice', content: message, at: Date.now() })
    },
    ensureSourceLabel: async () => {},
    defaultProjectId: () => {
      try {
        return getDefaultProjectEntry(createProductSpaceContextKey(ACCOUNT_ID as never, PRODUCT_SPACE_ID as never))?.defaultProjectId ?? null
      } catch {
        return null
      }
    },
    recentDigest: (sessionId) => {
      const s = harnessState.sessions.get(sessionId)
      if (!s) return null
      const lines = readJsonl<JsonlLine>(s.file)
        .filter(l => (l.role === 'user' || l.role === 'assistant') && (l.content ?? '').trim())
        .slice(-6)
      if (lines.length === 0) return null
      return lines.map(l => `${l.role === 'user' ? '用户' : '助手'}: ${String(l.content).slice(0, 120)}`).join('；').slice(0, 600)
    },
  }
  return createFrontDeskCoordinator({
    sessionPort,
    projectsPort: {
      listProjects: async () => PROJECTS.map(p => ({ ...p })),
    },
    // THE FAKE JUDGE: deterministic scripted verdicts queued by the scenarios
    // that need them (B2/B4-2/C2/C3/C1). An unscripted call THROWS — the run
    // must never silently depend on a model, and a stray ask must never seed
    // unexpected pendingAsk state.
    complete: {
      complete: async ({ tier }) => {
        const verdict = harnessState.judgeScript.shift()
        ;(result.judgeCalls as Array<{ tier: string; verdict: unknown }>).push({ tier, verdict: verdict ?? null })
        if (!verdict) throw new Error('poo578 fake judge: unscripted judge call (zero-model violation)')
        return JSON.stringify(verdict)
      },
    },
    stateStore: harnessState.frontDeskStore!,
    log: { decision: () => {} },
    getScope: () => ({ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID }),
    getExcludedProjectIds: () => [],
    // The scripted judge IS the usable connection (zero real model).
    hasConnection: () => true,
  })
}

function registerConsoleObservation() {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (_e, level, message) => {
      if (level >= 3) result.consoleErrors.push({ webContentsId: contents.id, message: String(message).slice(0, 300) })
    })
  })
}

/**
 * The messaging-registry double (poo486 role): the exact registry contract
 * handlers/connectors.ts consumes, delegating adapter lifecycle to the
 * harness's REAL MessagingGateway and SPYING every lark outbound (the
 * BridgedAdapter.sendText assertion surface).
 */
function makeRegistryDouble() {
  return {
    subscribeWechatEvents: (_handler: (workspaceId: string, event: unknown) => void) => () => {},
    startWechatConnect: async (_workspaceId: string): Promise<void> => {},
    disconnectPlatform: async (_workspaceId: string, _platform: string): Promise<void> => {},
    setConnectorChannelDeps: (deps: unknown) => {
      // The harness KNOWS the active space directly (the trusted fence
      // resolution requires the desktop boot sequence this harness skips).
      ;(deps as { setActiveSpaceResolver?: (resolver: () => Promise<string | null>) => void })
        .setActiveSpaceResolver?.(async () => PRODUCT_SPACE_ID)
      harnessState.channelDeps = deps as { routeWithFrontDesk?: unknown }
      harnessState.gateway?.setConnectorChannelDeps(deps as never)
    },
    registerExternalAdapter: async (_workspaceId: string, adapter: unknown) => {
      // Production parity: the registry initializes BEFORE registering.
      await (adapter as { initialize?: (config: unknown) => Promise<void> }).initialize?.({})
      const a = adapter as BridgedAdapter & { sendText: (channelId: string, text: string, opts?: unknown) => Promise<{ messageId: string }> }
      const original = a.sendText.bind(a)
      a.sendText = async (channelId: string, text: string, opts?: unknown) => {
        harnessState.larkSends.push({ channelId, text })
        return original(channelId, text, opts)
      }
      harnessState.gateway?.registerExternalAdapter(a as never)
      await harnessState.gateway?.start()
    },
    unregisterExternalAdapter: async (_workspaceId: string, platform: string) => {
      await harnessState.gateway?.unregisterAdapter(platform as never)
    },
    restorePlatform: async (_workspaceId: string, _platform: string) => {},
    isPlatformSuperseded: (_workspaceId: string, _platform: string) => false,
    // The front desk's 'replied' decisions deliver through the adapter the
    // channel-deps controller resolves via getAdapterFor.
    getAdapterFor: (_workspaceId: string, platform: string) => harnessState.gateway?.getAdapter(platform as never) ?? null,
  }
}

async function main() {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.setPath('logs', join(BUILD, 'profile', 'logs'))
  log.transports.file.resolvePathFn = () => join(BUILD, 'profile', 'logs', 'main.log')
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')

  // Belt and braces: shell.openExternal RECORDS and never opens (the fake
  // CLI's example.invalid URL must be refused by the driver whitelist anyway).
  const shellAny = shell as unknown as Record<string, unknown>
  const originalOpenExternal = shellAny.openExternal
  const patchedOpenExternal = (url: string) => Promise.resolve()
  shellAny.openExternal = patchedOpenExternal
  if (shellAny.openExternal !== patchedOpenExternal) shellAny.openExternal = originalOpenExternal

  registerConsoleObservation()
  await app.whenReady()
  app.dock?.hide()

  // Production trusted-scope seams (poo486 pattern) — identical ids to the
  // renderer fixture scope.
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setRuntimeActiveProductSpace(PRODUCT_SPACE_ID)
  const workspaceResolver = {
    getWorkspaceForWindow: (id: number) => (host !== null && id === host.webContents.id ? WORKSPACE_ID : null),
  }

  // ── REAL RPC transport: WsRpcServer + REAL connectors handler glue ──
  rpcServer = new WsRpcServer({
    port: RPC_PORT,
    host: '127.0.0.1',
    requireAuth: false,
    serverId: 'poo578-harness',
    serverVersion: 'poo578-harness',
    handlerTimeoutMs: 30000,
  })
  await rpcServer.listen()
  const wmWithAuthWindow = {
    getWorkspaceForWindow: workspaceResolver.getWorkspaceForWindow,
    openConnectorAuthWindow: (url: string, source: string) => {
      harnessState.openAuthWindows.push({ url, source })
    },
    openExternalUrl: (url: string, source: string) => {
      harnessState.openAuthWindows.push({ url, source })
    },
  }

  // Seeds BEFORE any gateway construction: the ① default-project marker
  // (device-local preferences.json) — the front desk's defaultProjectId and
  // the transitional resolver both read the REAL marker.
  mkdirSync(MESSAGING_DIR, { recursive: true })
  setDefaultProjectEntry(
    createProductSpaceContextKey(ACCOUNT_ID as never, PRODUCT_SPACE_ID as never),
    { version: 1, settledAt: Date.now(), origin: 'created', defaultProjectId: 'proj-default' },
  )

  // The REAL gateway (constructed BEFORE registerConnectorHandlers — its
  // channel-deps wiring calls setConnectorChannelDeps synchronously).
  const gateway = new MessagingGateway({
    sessionManager: harnessSessionManager as never,
    workspaceId: WORKSPACE_ID,
    storageDir: MESSAGING_DIR,
    logger: makeNoopLogger() as never,
  })
  harnessState.gateway = gateway

  // The REAL file-backed front-desk state store (front-desk-state.json, the
  // same dir as bindings.json — the production convention).
  harnessState.frontDeskStore = createFrontDeskStateStore(MESSAGING_DIR)
  // The REAL coordinator composed onto the harness session manager.
  harnessSessionManager.frontDesk = buildFrontDesk()

  registerConnectorHandlers(rpcServer as never, {
    windowManager: wmWithAuthWindow as never,
    messagingRegistry: makeRegistryDouble() as never,
    sessionManager: harnessSessionManager as never,
  })
  registerTabBrowserHandlers(rpcServer as never, { windowManager: wmWithAuthWindow } as never)

  // The feishu channel orchestrator over the same registry wrapper shape as
  // poo486 (adapter lifecycle → the REAL gateway).
  configureFeishuChannelOrchestrator({
    server: rpcServer as never,
    registry: makeRegistryDouble() as never,
    driver: getFeishuConnectorDriver(),
    enableMessaging: true,
    logger: makeRecordingLogger() as never,
    // P2-7 (审查修复): the C1 bounce must resolve INSIDE the 10s window —
    // the watch polls the fixture's bus.log at 200ms instead of the 60s
    // production cadence.
    busReconnectWatchIntervalMs: 200,
  })

  // Boot parity: stale 'connecting' rows are zeroed at boot, live sessions
  // die with the process.
  sweepStaleConnectingRows(ACCOUNT_ID)
  app.on('before-quit', () => cancelAllConnectorSessions())

  // Preload bootstrap IPC.
  ipcMain.on('poo578-get-wc-id', (event) => { event.returnValue = event.sender.id })
  ipcMain.on('poo578-rpc-info', (event) => { event.returnValue = { port: RPC_PORT, workspaceId: WORKSPACE_ID } })

  // Fixture answers (explicit table; noop answers for the neutral list).
  const fixtureAnswers: Record<string, unknown> = {
    getSessions: [],
    getSession: null,
    getSessionMessages: null,
    readPreferences: {},
    writePreferences: { ok: true },
    getAutoCapitalisation: false,
    getSpellCheck: false,
    getSendMessageKey: 'enter',
    getPendingPlanExecution: null,
    getHomeDir: BUILD,
    openFileDialog: [],
    readFileBinary: Buffer.alloc(0),
    generateThumbnail: null,
    cancelProcessing: { success: true },
    kbListCollections: [],
    kbSetSessionCollections: { ok: true },
    getSystemTheme: 'light',
    getColorTheme: 'default',
    getWorkspaceColorTheme: 'default',
    getAllWorkspaceThemes: {},
    loadPresetTheme: null,
    loadPresetThemes: [],
    changeLanguage: { ok: true },
    getLogoUrl: '',
    getWorkspaceSettings: null,
    getProductSpaceContextStorage: null,
    readWorkspaceImage: null,
    getRichToolDescriptions: [],
    setRichToolDescriptions: {},
    isDebugMode: false,
    debugLog: {},
    productSpaceList: [],
    'memberCircles.list': { success: false, errorCode: 'session_unavailable', message: 'Member circles unavailable in the fixture' },
    'memberCircles.listMemberships': { success: false, errorCode: 'session_unavailable', message: 'Member memberships unavailable in the fixture' },
    organizationListMembers: [],
    organizationListInvitations: [],
    getHomeQuickAccess: [],
    getSources: [],
    getSkills: [],
    getSkillsUnfiltered: [],
    listLabels: [],
    listStatuses: [],
    getStatuses: [],
    getLabels: [],
    getAutomations: [],
    getAutomationHistory: [],
    getAutomationLastExecuted: null,
    getSessionFiles: [],
    getTaskOutput: null,
    getMcpTools: [],
    listViews: [],
    searchFiles: [],
    getFilePath: null,
    showInFolder: { ok: true },
    adminGetAuthConfig: { passwordLoginEnabled: false },
    adminValidate: { success: false },
    adminRefreshBilling: { success: false },
  }
  ipcMain.handle('poo578-fixture', (_event, method: string) => {
    if (method in fixtureAnswers) return fixtureAnswers[method]
    return {}
  })

  ipcMain.handle('poo578-harness', async (_event, method: string, args?: unknown) => {
    if (method === 'launch') {
      return {
        phase: 'main',
        rpcPort: RPC_PORT,
        larkState: LARK_STATE,
        fakeCliPaths: (result.fakeCli as Record<string, string>),
      }
    }
    if (method === 'gatewayState') {
      return {
        sessionSends: harnessState.sessionSends,
        createdSessions: harnessState.createdSessions,
        larkSends: harnessState.larkSends,
        judgeCalls: result.judgeCalls,
      }
    }
    return null
  })

  // Harness-owned recorder for the fixture-owned shell:openUrl channel.
  rpcServer.handle(RPC_CHANNELS.shell.OPEN_URL, async (_ctx, url: string) => {
    console.log(`[poo578] shell:openUrl recorded (masked): ${String(url).replace(/([?&](?:token|code)=)[^&\s]+/g, '$1<len>')}`)
    return { ok: true }
  })
  rpcServer.handle(RPC_CHANNELS.window.REPORT_WORKBENCH_READY, async () => false)
  rpcServer.handle(RPC_CHANNELS.admin.GET_STATUS, async () => ({
    adminUrl: '',
    loggedIn: true,
    userId: ACCOUNT_ID,
    username: 'fixture-lin',
    displayName: '林奕',
  }))

  host = new BrowserWindow({
    width: 1280,
    height: 900,
    useContentSize: true,
    show: false,
    webPreferences: {
      preload: join(BUILD, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // PRODUCTION PARITY (window-manager.ts): platform=node preload bundle
      // UNSANDBOXED; no guest webviews exist in this journey.
      sandbox: false,
      webviewTag: true,
    },
  })
  host.on('page-title-updated', e => e.preventDefault())
  await host.loadFile(join(BUILD, 'pages', 'host.html'))
  await until(() => js('Boolean(window.__poo578 && window.__poo578.ready)'))

  await journeyMain()
  await finish(0)
}

/* ══ the journey ═══════════════════════════════════════════════════════════ */

async function journeyMain() {
  /** Journey-scoped landing sessions (B1's 部署上线, B2's 部署上线, B3's
   * 默认项目, B4's 换话题新建) — the scenario chain asserts against them. */
  let b1Session = ''
  let b3Session = ''
  let b4Session = ''

  /* ── setup ── */
  check('setup', 'setup: harness env present (BUILD/OUT/RPC/scope)',
    Boolean(BUILD && OUT) && ACCOUNT_ID === 'fixture-account' && PRODUCT_SPACE_ID === 'fixture-space', null)
  check('setup', 'setup: fake lark-cli present in the build bin dir',
    existsSync(join(BUILD, 'resources', 'bin', PLATFORM_KEY, 'lark-cli')), null)
  check('setup', 'setup: inbound spool file created empty', readFileSync(SPOOL, 'utf-8').trim() === '', null)
  check('setup', 'setup: front-desk state store is the REAL file-backed module',
    harnessState.frontDeskStore !== null && harnessSessionManager.frontDesk !== undefined, null)
  await captureHost('setup', 'setup-00-host')

  /* ── connect: the production connect flow (poo486 C2 recipe) ── */
  const strip0 = await js<StripProbe>(STRIP_PROBE)
  check('connect', 'connect: connector tab absent before the entry', strip0.present === false, strip0)
  const opened = await js<boolean>('window.__poo578.openConnectorApp()')
  check('connect', 'connect: entry click accepted (production openAppTab → connector delegation)', opened === true, { opened })
  await until(async () => (await js<StripProbe>(STRIP_PROBE)).present === true, 8000)
  const strip1 = await js<StripProbe>(STRIP_PROBE)
  check('connect', 'connect: connector tab in the strip, active, titled 「连接器」',
    strip1.present === true && strip1.active === true && strip1.title === '连接器', strip1)
  await until(async () => (await js<MarketProbe>(MARKET_PROBE)).present === true, 10000)
  const market = await js<MarketProbe>(MARKET_PROBE)
  check('connect', 'connect: market page renders 4 catalog cards (production ConnectorMarketView)',
    market.cardCount === 4, { cards: market.cards })
  await captureHost('connect', 'connect-01-market')

  const feishuCard = await cardState('feishu')
  check('connect', 'connect: feishu card idle with 「+」 before the click', feishuCard.status === 'idle' && feishuCard.connect === true, feishuCard)
  check('connect', 'connect: click feishu card 「+」', await clickSelector('[data-testid="connector-card-feishu"] button[aria-label="连接"]'), null)
  await until(async () => (await cardState('feishu')).status === 'connecting', 10000)
  await untilCliCall(l => l.includes('lark-cli config init --new'), 'config init --new')
  check('connect', 'connect: the REAL driver spawned the FAKE lark-cli through the POLO_TEST_LARK_CLI seam',
    readCliCalls().some(l => l.includes('lark-cli config init --new')), null)
  await captureHost('connect', 'connect-02-connecting')

  setLarkState('connected')
  await until(async () => (await cardState('feishu')).status === 'connected', 25000)
  const connectedCard = await cardState('feishu')
  check('connect', 'connect: card turns green「已连接」after the fake CLI reports connected',
    connectedCard.status === 'connected', connectedCard)
  const feishuRow = storeRows().find(r => r.connectorId === 'feishu') as
    { status?: string; owner?: { ids: string[] }; messaging?: { state?: string } } | undefined
  check('connect', 'connect: store row persisted connected with owner ou_owner_test (the REAL store file)',
    feishuRow?.status === 'connected' && Array.isArray(feishuRow?.owner?.ids) && feishuRow.owner.ids.includes(OWNER_ID), { row: feishuRow })
  await until(async () => (storeRows().find(r => r.connectorId === 'feishu') as { messaging?: { state?: string } } | undefined)?.messaging?.state === 'ready', 20000)
  check('connect', 'connect: messaging stage reached ready (consumer serving events)', true, null)
  await until(() => countConsumeStarts() >= 1, CLI_SPAWN_BUDGET_MS)
  check('connect', 'connect: the message channel consumer is running (event consume spawn logged)', countConsumeStarts() === 1, { consumeStarts: countConsumeStarts() })
  await until(() => harnessState.gateway?.getAdapter('lark')?.isConnected() === true, 15000)
  check('connect', 'connect: the REAL lark BridgedAdapter is registered and connected in the REAL gateway', true, null)
  await until(() => readCliCalls().some(l => l.includes('im-send') && l.includes(OWNER_ID) && l.includes('你好，我是 Polo')), CLI_SPAWN_BUDGET_MS)
  check('connect', 'connect: the welcome was sent to ou_owner_test before any inbound (翻绿瞬间)',
    readCliCalls().filter(l => l.includes('im-send')).length >= 1, null)
  check('connect', 'connect: channel deps carry routeWithFrontDesk (the front desk is wired)',
    harnessState.channelDeps?.routeWithFrontDesk !== undefined, { wired: harnessState.channelDeps?.routeWithFrontDesk !== undefined })
  await captureHost('connect', 'connect-03-connected')

  /* ── B1: 挂起问句回数字 → 新会话第一条 user 消息 = 原话 ── */
  try {
    seedPendingAsk('帮我看看这个', [
      { kind: 'new', projectId: 'proj-default' },
      { kind: 'new', projectId: 'proj-ops' },
    ])
    const seeded = pendingAskFromFile()
    check('B1', 'B1: pendingAsk seeded through the REAL state store (originalText 帮我看看这个, 2 options)',
      seeded?.originalText === '帮我看看这个' && seeded?.options?.length === 2, { seeded })

    const createdBefore = harnessState.createdSessions.length
    injectInbound('om-b1-pick', '2')
    await until(() => harnessState.createdSessions.length > createdBefore, 20000)
    const landings = harnessState.createdSessions.slice(createdBefore)
    const s1 = harnessState.createdSessions.find(e => e.projectId === 'proj-ops')?.sessionId
    check('B1', 'B1: answering 「2」 created a session in the picked project (部署上线)',
      landings.length === 1 && Boolean(s1), { landings })
    if (!s1) throw new Error('B1: no landing session')

    const firstUser = sessionUserMessages(s1)[0]
    check('B1', 'B1: the new session\'s FIRST user message is the deferred 原话 「帮我看看这个」 (session.jsonl)',
      firstUser === '帮我看看这个', { firstUser, file: harnessState.sessions.get(s1)?.file })
    b1Session = s1
    check('B1', 'B1: the session persisted in the production project-sessions layout',
      (harnessState.sessions.get(s1)?.file ?? '').includes(join('project-sessions', 'proj-ops', 'sessions', s1, 'session.jsonl')),
      { file: harnessState.sessions.get(s1)?.file })

    await until(() => pendingAskFromFile() === null, 10000)
    check('B1', 'B1: pendingAsk cleared in front-desk-state.json after the pick', pendingAskFromFile() === null,
      { file: readFrontDeskStateFile() })

    const marker = await untilReplies(s1, 1)
    const send = await untilLarkSend(marker)
    check('B1', 'B1: the outbound reply was delivered to ou_owner_test through the REAL lark adapter',
      send.channelId === OWNER_ID, { marker, send })
    // The CLI logs its invocation at process start — a beat behind the spy.
    await until(() => readCliCalls().some(l => l.includes('im-send') && l.includes(marker)), 15000)
    check('B1', 'B1: the fake CLI logged the reply send (end-to-end outbound evidence)',
      readCliCalls().some(l => l.includes('im-send') && l.includes(marker)), { marker })
    await captureHost('B1', 'b1-00-landed')
  } catch (err) {
    check('B1', 'B1: scenario ran to completion', false, { error: String(err) })
  }

  /* ── B1 快回合变体（P2-B 复审修复）: onLanded 的判别力 ──
   * B4 msg1 的 held 变体（1200ms）判别不了 onLanded——只要登记发生在回合
   * 回复之前（决策时或发送时都行）就必胜。快回合变体让夹具 sendMessage 在
   * 返回前同步发 text_complete + complete（零延迟）：只有决策时登记
   * （onLanded 先于回合）能让路由就位——删掉 onLanded 这条送达断言变红
   * （零目标分支 → 静默无投递）。挂进 B1（纯规则层数字落位，不加判案）。 */
  try {
    seedPendingAsk('快回合这句也要回', [
      { kind: 'new', projectId: 'proj-default' },
      { kind: 'new', projectId: 'proj-ops' },
    ])
    const guidanceBefore = harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length
    const createdBefore = harnessState.createdSessions.length
    harnessState.syncTurn = true
    injectInbound('om-b1-fast', '2')
    await until(() => harnessState.createdSessions.length > createdBefore, 20000)
    const fastLandings = harnessState.createdSessions.slice(createdBefore)
    const sFast = fastLandings.find(e => e.projectId === 'proj-ops')?.sessionId
    check('B1', 'B1 快回合: answering 「2」 landed the pick session (sync variant armed)',
      fastLandings.length === 1 && Boolean(sFast), { landings: fastLandings })
    if (!sFast) throw new Error('B1 fast: no landing session')

    const fastMarker = await untilReplies(sFast, 1)
    const fastSend = await untilLarkSend(fastMarker)
    check('B1', 'B1 快回合: the ZERO-delay reply still delivered (onLanded 决策时登记必胜)',
      fastSend.channelId === OWNER_ID, { marker: fastMarker, send: fastSend })
    // The CLI logs its invocation a beat behind the spy (B1 parity).
    await until(() => readCliCalls().some(l => l.includes('im-send') && l.includes(fastMarker)), 15000)
    check('B1', 'B1 快回合: the fake CLI logged the fast reply send (end-to-end evidence)',
      readCliCalls().some(l => l.includes('im-send') && l.includes(fastMarker)), { marker: fastMarker })
    // A REGISTERED in-chat turn must never wake the zero-target guidance —
    // the fast shape is exactly the ①A race, survived by onLanded.
    check('B1', 'B1 快回合: the registered in-chat turn fired NO guidance line (①A 兜底未触达)',
      harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length === guidanceBefore,
      { after: harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length, before: guidanceBefore })
    await captureHost('B1', 'b1-01-fast-turn')
  } catch (err) {
    check('B1', 'B1 快回合: scenario ran to completion', false, { error: String(err) })
  }

  /* ── B2: 换话题新建 → 第二会话 + 原话入会话 ── */
  try {
    // The rules layer only matches the BARE gesture; 「换个话题 + 内容」 goes
    // through the judge tier — scripted here (zero real model), validated by
    // the REAL coordinator against the REAL candidate set.
    harnessState.judgeScript.push({ gesture: 'new-topic', mode: 'new', projectId: 'proj-ops', confidence: 0.92 })
    const createdBefore = harnessState.createdSessions.length
    injectInbound('om-b2-topic', '换个话题，给我讲个冷笑话')
    await until(() => harnessState.createdSessions.length > createdBefore, 20000)
    const landings = harnessState.createdSessions.slice(createdBefore)
    const s2 = landings.find(e => e.projectId === 'proj-ops')?.sessionId
    check('B2', 'B2: the topic switch created the SECOND 部署上线 session (distinct from B1\'s)',
      landings.length === 1 && Boolean(s2) && s2 !== b1Session, { landings, b1Session })
    if (!s2) throw new Error('B2: no landing session')
    check('B2', 'B2: the FULL 原话 (gesture + content) is the new session\'s first user message',
      sessionUserMessages(s2)[0] === '换个话题，给我讲个冷笑话', { firstUser: sessionUserMessages(s2)[0] })
    const marker = await untilReplies(s2, 1)
    const send = await untilLarkSend(marker)
    check('B2', 'B2: the outbound reply was delivered (channel ou_owner_test)',
      send.channelId === OWNER_ID, { marker, send })
    await until(() => readCliCalls().some(l => l.includes('im-send') && l.includes(marker)), 15000)
    check('B2', 'B2: the fake CLI logged the reply send',
      readCliCalls().some(l => l.includes('im-send') && l.includes(marker)), { marker })
    await captureHost('B2', 'b2-00-second-session')
  } catch (err) {
    check('B2', 'B2: scenario ran to completion', false, { error: String(err) })
  }

  /* ── B3: 问句回项目名 → 落进该项目会话 ── */
  try {
    const s2 = harnessState.createdSessions.filter(e => e.projectId === 'proj-ops').at(-1)!.sessionId
    seedPendingAsk('帮我把周报里的数据核对一遍', [
      { kind: 'new', projectId: 'proj-default' },
      { kind: 'continue', projectId: 'proj-ops', sessionId: s2, title: harnessState.sessions.get(s2)?.title },
      { kind: 'new', projectId: 'proj-ops' },
    ])
    check('B3', 'B3: pendingAsk seeded (originalText + 3 options in production ask shape)',
      pendingAskFromFile()?.options?.length === 3, { ask: pendingAskFromFile() })

    const createdBefore = harnessState.createdSessions.length
    injectInbound('om-b3-name', '默认项目')
    await until(() => harnessState.createdSessions.length > createdBefore, 20000)
    const landings = harnessState.createdSessions.slice(createdBefore)
    const s3 = landings.find(e => e.projectId === 'proj-default')?.sessionId
    check('B3', 'B3: answering the project name 「默认项目」 landed a session in THAT project',
      landings.length === 1 && Boolean(s3), { landings })
    if (!s3) throw new Error('B3: no landing session')
    b3Session = s3
    check('B3', 'B3: the deferred 原话 is the project session\'s first user message',
      sessionUserMessages(s3)[0] === '帮我把周报里的数据核对一遍', { firstUser: sessionUserMessages(s3)[0] })
    await until(() => pendingAskFromFile() === null, 10000)
    check('B3', 'B3: pendingAsk cleared after the project-name pick', pendingAskFromFile() === null, null)
    const marker = await untilReplies(s3, 1)
    const send = await untilLarkSend(marker)
    check('B3', 'B3: the outbound reply was delivered (channel ou_owner_test)',
      send.channelId === OWNER_ID, { marker, send })
    await captureHost('B3', 'b3-00-project-landing')
  } catch (err) {
    check('B3', 'B3: scenario ran to completion', false, { error: String(err) })
  }

  /* ── B4: 双会话并行 → 各有原话与出站，投递路由互不串 ── */
  try {
    const s3 = b3Session
    let s4 = ''
    if (!s3) throw new Error('B4: no focus session from B3')

    // msg1 — the 「继续刚才那个」 gesture: rules-layer focus direct route
    // (zero model): the message lands IN the focus session. P2-7 (审查修复):
    // the HELD variant — holdTurnMs 1200 puts the reply LONG after the
    // decision returned, so the route registration must already be in place
    // (onLanded 先于回合) for the late reply to deliver.
    const b3ReplyCount = harnessState.sessions.get(s3)?.replies.length ?? 0
    harnessState.holdTurnMs = 1200
    injectInbound('om-b4-continue', '继续刚才那个')
    // P3-d (复审修复): the route wait rides a 20s budget (same relax as
    // 1e59f2e7d — a loaded dev machine must not turn the wait red; the
    // assertion below is unchanged).
    await until(() => harnessState.gateway!.deliveryRoutesFor(s3).length >= 1, 20000)
    check('B4', 'B4 msg1: the landing route registered BEFORE the held reply (决策先归，onLanded 先于回合)',
      harnessState.gateway!.deliveryRoutesFor(s3).length >= 1,
      { routes: harnessState.gateway!.deliveryRoutesFor(s3), holdTurnMs: 1200 })
    await until(() => (harnessState.sessions.get(s3)?.replies.length ?? 0) > b3ReplyCount, 20000)
    const b4Marker = harnessState.sessions.get(s3)!.replies.at(-1)!
    check('B4', 'B4 msg1: 「继续刚才那个」 routed INTO the focus session (gesture 原话 as its user message)',
      sessionUserMessages(s3).includes('继续刚才那个'), { messages: sessionUserMessages(s3) })
    const b4Send = await untilLarkSend(b4Marker)
    check('B4', 'B4 msg1: the focus session\'s reply was delivered (route → REAL adapter)',
      b4Send.channelId === OWNER_ID, { marker: b4Marker, send: b4Send })
    await until(() => (harnessState.gateway!.deliveryRoutesFor(s3).length === 0), 10000)
    check('B4', 'B4 msg1: the focus session\'s delivery route was cleared by its complete (route scope)',
      harnessState.gateway!.deliveryRoutesFor(s3).length === 0, null)

    // msg2 — 换话题新建 (judge tier scripted): a NEW session, full 原话.
    harnessState.judgeScript.push({ gesture: 'new-topic', mode: 'new', projectId: 'proj-default', confidence: 0.91 })
    const createdBefore = harnessState.createdSessions.length
    injectInbound('om-b4-topic', '换个话题，再帮我算一下报销')
    await until(() => harnessState.createdSessions.length > createdBefore, 20000)
    const landings = harnessState.createdSessions.slice(createdBefore)
    s4 = landings[0]?.sessionId ?? ''
    check('B4', 'B4 msg2: the topic switch created a NEW session in the current project',
      landings.length === 1 && Boolean(s4) && s4 !== s3, { landings })
    if (!s4) throw new Error('B4: no second session')
    b4Session = s4
    check('B4', 'B4 msg2: the FULL 原话 is the new session\'s first user message',
      sessionUserMessages(s4)[0] === '换个话题，再帮我算一下报销', { firstUser: sessionUserMessages(s4)[0] })
    // PARALLEL ROUTES: while B4-msg2's turn is in flight, session s4 keeps a
    // live delivery route and s3 keeps NONE — one channel, two parallel
    // tasks, routes never cross (ROUTE-16 semantics).
    await until(() => harnessState.gateway!.deliveryRoutesFor(s4).length === 1, 10000)
    check('B4', 'B4: the new session\'s delivery route is live while the focus session\'s stays cleared',
      harnessState.gateway!.deliveryRoutesFor(s4).length === 1 && harnessState.gateway!.deliveryRoutesFor(s3).length === 0,
      { s4: harnessState.gateway!.deliveryRoutesFor(s4), s3: harnessState.gateway!.deliveryRoutesFor(s3) })
    const s4Marker = await untilReplies(s4, 1)
    const s4Send = await untilLarkSend(s4Marker)
    check('B4', 'B4 msg2: the new session\'s reply was delivered',
      s4Send.channelId === OWNER_ID, { marker: s4Marker, send: s4Send })
    // No cross-delivery: each reply text exists EXACTLY once in the spy.
    const b4Count = harnessState.larkSends.filter(s => s.text.includes(b4Marker)).length
    const s4Count = harnessState.larkSends.filter(s => s.text.includes(s4Marker)).length
    check('B4', 'B4: each session\'s reply delivered EXACTLY once (投递路由互不串)',
      b4Count === 1 && s4Count === 1, { b4Count, s4Count })
    await until(() => harnessState.gateway!.deliveryRoutesFor(s4).length === 0, 10000)
    check('B4', 'B4: the second session\'s route cleared after its own complete',
      harnessState.gateway!.deliveryRoutesFor(s4).length === 0, null)
    await captureHost('B4', 'b4-00-parallel')
  } catch (err) {
    check('B4', 'B4: scenario ran to completion', false, { error: String(err) })
  }

  /* ── C2: 关窗取消 → pendingAsk 清除 + 新消息正常路由 + 无残留 ── */
  try {
    const s4Local = b4Session || harnessState.createdSessions.at(-1)!.sessionId
    seedPendingAsk('帮我把这段话翻译成英文', [
      { kind: 'new', projectId: 'proj-default' },
      { kind: 'new', projectId: 'proj-ops' },
    ])
    check('C2', 'C2: pendingAsk seeded (originalText 帮我把这段话翻译成英文)',
      pendingAskFromFile()?.originalText === '帮我把这段话翻译成英文', null)

    // POO-665 CHAT-10: an ordinary sentence SUPPLEMENTS the seeded ask — the
    // deferred original + the new sentence land as ONE merged message
    // (不问第二遍、前一条不丢) — scripted continue verdict.
    harnessState.judgeScript.push({ gesture: 'none', mode: 'continue', sessionId: s4Local, projectId: 'proj-default', confidence: 0.9 })
    const createdBefore = harnessState.createdSessions.length
    const replyCountBefore = harnessState.sessions.get(s4Local)?.replies.length ?? 0
    injectInbound('om-c2-weather', '顺便看看今天的天气')
    await until(() => (harnessState.sessions.get(s4Local)?.replies.length ?? 0) > replyCountBefore, 20000)
    check('C2', 'C2: the ordinary sentence MERGED with the deferred original and routed INTO the continue session (CHAT-10 合并文本)',
      sessionUserMessages(s4Local).includes('帮我把这段话翻译成英文\n顺便看看今天的天气'), { messages: sessionUserMessages(s4Local) })
    check('C2', 'C2: NO stray session was created by the invalidated-ask message',
      harnessState.createdSessions.length === createdBefore, { created: harnessState.createdSessions.length })
    await until(() => pendingAskFromFile() === null, 10000)
    const stateFile = readFrontDeskStateFile()
    check('C2', 'C2: pendingAsk fully cleared — no residue for this or any channel (无残留)',
      pendingAskFromFile() === null && Object.keys(stateFile.pendingAsk ?? {}).length === 0,
      { pendingAsk: stateFile.pendingAsk ?? null })
    const marker = harnessState.sessions.get(s4Local)!.replies.at(-1)!
    const send = await untilLarkSend(marker)
    check('C2', 'C2: the routed message\'s reply was delivered', send.channelId === OWNER_ID, { marker, send })
    await captureHost('C2', 'c2-00-invalidated')
  } catch (err) {
    check('C2', 'C2: scenario ran to completion', false, { error: String(err) })
  }

  /* ── C3: 陈旧零目标 complete 不再误发引导句（P1-2 语义）── */
  let guidanceSession = ''
  try {
    harnessState.judgeScript.push({ gesture: 'none', mode: 'new', projectId: 'proj-default', confidence: 0.93 })
    const createdBefore = harnessState.createdSessions.length
    injectInbound('om-c3-new', '再帮我做一件事，写个总结')
    await until(() => harnessState.createdSessions.length > createdBefore, 20000)
    guidanceSession = harnessState.createdSessions.at(-1)!.sessionId
    const marker = await untilReplies(guidanceSession, 1)
    await untilLarkSend(marker)
    // The turn SETTLED: its delivery route is cleared — and with P1-2 the
    // in-chat-turn marker died WITH the turn's own complete.
    await until(() => harnessState.gateway!.deliveryRoutesFor(guidanceSession).length === 0, 10000)
    check('C3', 'C3: a settled session has zero delivery routes but a known chat origin (清空 deliveryRoutes 后)',
      harnessState.gateway!.deliveryRoutesFor(guidanceSession).length === 0, null)

    // P1-2 (审查修复): a STALE zero-target complete — the exact shape of the
    // desktop-continuation turn (飞书发起→落地→complete 清路由→桌面回合
    // complete 零目标) — must NOT fire the guidance line into the chat.
    const guidanceBefore = harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length
    harnessState.gateway!.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, {
      type: 'complete', sessionId: guidanceSession,
    })
    await delay(1500)
    check('C3', 'C3: a stale zero-target complete (桌面回合形态) does NOT send the guidance (P1-2 修复)',
      harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length === guidanceBefore,
      { after: harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length, before: guidanceBefore })

    // A REPEATED stale complete stays silent too — no noise amplification.
    harnessState.gateway!.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'all' }, {
      type: 'complete', sessionId: guidanceSession,
    })
    await delay(800)
    check('C3', 'C3: repeated stale completes stay silent (无噪声放大)',
      harnessState.larkSends.filter(s => s.text === UNBOUND_GUIDANCE).length === guidanceBefore, null)
    check('C3', 'C3: the fake CLI logged NO guidance send (end-to-end negative evidence)',
      !readCliCalls().some(l => l.includes('im-send') && l.includes('这条回复还没落到具体会话')), null)
    await captureHost('C3', 'c3-00-guidance')
  } catch (err) {
    check('C3', 'C3: scenario ran to completion', false, { error: String(err) })
  }

  /* ── C1: 总线换血（真实进程级）→ 10s 内重生 → 仍送达 ── */
  try {
    const target = guidanceSession || harnessState.createdSessions.at(-1)!.sessionId
    const baselinePids = [...new Set(busDaemonStartLines().map(e => e.pid).filter(pidAlive))]
    const baselineConsumeStarts = countConsumeStarts()
    const baselinePgrep = busDaemonPgrepCount()
    check('C1', 'C1: a live consumer + bus daemon exist before the kill (pgrep 佐证)',
      baselinePids.length >= 1 && baselineConsumeStarts >= 1 && baselinePgrep >= 1,
      { pids: baselinePids, consumeStarts: baselineConsumeStarts, pgrep: baselinePgrep })

    // kill -9 the event bus daemon(s) — REAL process kill, no fixture flip.
    const killedAt = Date.now()
    for (const pid of baselinePids) {
      try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    }
    check('C1', 'C1: kill -9 delivered to the bus daemon pid(s)', baselinePids.length > 0, { killed: baselinePids })

    // The consumer notices (its daemon poll), exits transient, and the
    // PRODUCTION restart path respawns a NEW consumer — whose consume start
    // spawns a NEW daemon. All within 10 seconds.
    await until(() => countConsumeStarts() > baselineConsumeStarts
      && busDaemonStartLines().some(e => !baselinePids.includes(e.pid) && pidAlive(e.pid)), 10000)
    const respawnMs = Date.now() - killedAt
    const cliLog = readCliCalls()
    const newDaemon = busDaemonStartLines().find(e => !baselinePids.includes(e.pid) && pidAlive(e.pid))
    check('C1', 'C1: a NEW consumer + NEW bus daemon respawned within 10s (消费者重启日志 + pid 佐证)',
      respawnMs <= 10000 && Boolean(newDaemon), { respawnMs, newDaemon, baselinePids })
    check('C1', 'C1: the dead consumer exited TRANSIENT (consume-exit evidence, production restart path)',
      cliLog.some(l => l.includes('consume-exit') && l.includes('bus daemon')), null)
    check('C1', 'C1: pgrep sees exactly the respawned daemon generation',
      busDaemonPgrepCount() >= 1 && !busDaemonStartLines().some(e => baselinePids.includes(e.pid) && pidAlive(e.pid)),
      { pgrep: busDaemonPgrepCount() })
    result.busDaemonLog = busDaemonStartLines().map(e => `pid=${e.pid} ts=${e.ts}`)
    // P2-7 (审查修复): the bounce EVIDENCE — the reconnect watch detected the
    // fixture's bus.log disconnect→connected sequence and the orchestrator
    // ran the channel bounce (in a real client these lines land in main.log;
    // the harness records the orchestrator logger instead).
    const bounceEvidence = harnessState.orchestratorLog
      .filter(l => l.includes('feishu_bus_reconnect_detected') || l.includes('feishu_channel_bounce'))
    check('C1', 'C1: the bus-reconnect watch fired and the channel bounce RAN (client-log evidence)',
      bounceEvidence.some(l => l.includes('feishu_channel_bounce_started')),
      { matched: bounceEvidence.slice(-6) })

    // After the 换血 the channel still serves inbound → outbound.
    harnessState.judgeScript.push({ gesture: 'none', mode: 'continue', sessionId: target, projectId: 'proj-default', confidence: 0.9 })
    const replyCountBefore = harnessState.sessions.get(target)?.replies.length ?? 0
    injectInbound('om-c1-after', '总线换血之后这句话也要送到')
    await until(() => (harnessState.sessions.get(target)?.replies.length ?? 0) > replyCountBefore, 20000)
    const marker = harnessState.sessions.get(target)!.replies.at(-1)!
    check('C1', 'C1: the post-respawn inbound routed into its session (仍送达)',
      sessionUserMessages(target).includes('总线换血之后这句话也要送到'), { messages: sessionUserMessages(target) })
    const send = await untilLarkSend(marker)
    check('C1', 'C1: the post-respawn outbound was delivered through the REAL adapter',
      send.channelId === OWNER_ID, { marker, send })
    await until(() => readCliCalls().some(l => l.includes('im-send') && l.includes(marker)), 15000)
    check('C1', 'C1: the fake CLI logged the post-respawn send (end-to-end evidence)',
      readCliCalls().some(l => l.includes('im-send') && l.includes(marker)), { marker })
    await captureHost('C1', 'c1-00-respawned')
  } catch (err) {
    check('C1', 'C1: scenario ran to completion', false, { error: String(err) })
  }

  /* ── zero-model discipline: every scripted verdict consumed, none extra ── */
  check('judge', 'judge: the scripted fake judge answered EXACTLY the 5 judge-tier messages (B2/B4-2/C2/C3/C1) — zero unscripted model calls',
    harnessState.judgeScript.length === 0 && (result.judgeCalls as unknown[]).length === 5
      && (result.judgeCalls as Array<{ verdict: unknown }>).every(c => c.verdict !== null),
    { scriptedLeft: harnessState.judgeScript.length, calls: result.judgeCalls })

  result.storeSnapshot = storeRows()
  await captureHost('C1', 'final-00-state')
}

/* ── shared finish ────────────────────────────────────────────────────────── */

let finishing = false
async function finish(code: number, error?: unknown) {
  if (finishing) return
  finishing = true
  try {
    result.finishedAt = new Date().toISOString()
    if (error) (result as { fatal?: string }).fatal = String((error as Error)?.stack ?? error)
    result.cliCalls = readCliCalls()
    result.busDaemonLog = busDaemonStartLines().map(e => `pid=${e.pid} ts=${e.ts} alive=${pidAlive(e.pid)}`)
    result.storeSnapshot = storeRows()
    writeFileSync(join(OUT, `results-main.json`), JSON.stringify(result, null, 2))
    const failed = (result.checks as Array<{ name: string; ok: boolean }>).filter(c => !c.ok)
    for (const f of failed) console.error('FAIL', f.name)
    console.log(`[poo578] checks: ${(result.checks as unknown[]).length - failed.length} passed, ${failed.length} failed → evidence ${OUT}`)
  } catch (writeError) {
    console.error('[poo578] finish() failed:', writeError)
    code = code === 0 ? 1 : code
  }
  // Production quit parity: stop every live channel (consumer → daemon via
  // the fake CLI's `event stop` pidfile kill → adapter unregister).
  try {
    await getFeishuChannelOrchestrator().stopAllChannels()
  } catch (stopError) {
    console.error('[poo578] stopAllChannels failed:', stopError)
  }
  rpcServer?.close?.()
  app.exit(code)
}

process.on('uncaughtException', error => {
  console.error('[poo578] uncaughtException:', error)
  void finish(1, error)
})
const timer = setTimeout(() => finish(1, 'global timeout'), 600000)
timer.unref?.()

main().catch(error => { console.error('[poo578] main failed:', error); return finish(1, error) })
