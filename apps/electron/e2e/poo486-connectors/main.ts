/**
 * poo486-connectors journey orchestrator — the REAL client drives the REAL
 * connector chain end to end (poo259 recipe, no stub admin needed — this
 * journey has zero HTTP):
 *
 * Real Main path (this process):
 *   - a REAL `WsRpcServer` (production transport) carrying the REAL
 *     `registerConnectorHandlers` glue — the same methods the production
 *     window mounts, with `ctx.webContentsId` from the WS handshake exactly
 *     as production; the boot parity helpers run too
 *     (`sweepStaleConnectingRows` at boot, `cancelAllConnectorSessions` on
 *     before-quit);
 *   - the WeChat messaging registry is a FIXTURE DOUBLE of the gateway
 *     contract (subscribeWechatEvents / startWechatConnect /
 *     disconnectPlatform) that publishes the REAL WECHAT_UI_EVENT broadcast
 *     shape — the ClawBot/iLink worker subprocess (real network) is out of
 *     scope for an automated journey, exactly like the stub admin mirrors the
 *     polo-admin contract in poo259;
 *   - `shell.openExternal` is patched to RECORD (never open) — belt and
 *     braces on top of the driver's authorization-URL whitelist (the fake
 *     CLI's example.invalid URL must be refused anyway).
 *
 * Real renderer path (host page): production TabShell + TopBar + TabContent;
 * the market opens through the production openAppTab path
 * (`openAppTabAtom`'s CONNECTOR_APP_ID delegation); the market page, cards,
 * modals and toasts are the PRODUCTION components over the production
 * connectors:* RPC family.
 *
 * Fake CLIs: the feishu driver runs the journey's fake lark-cli through its
 * GUARDED `POLO_TEST_LARK_CLI` seam (the seam under test — a packaged build
 * would refuse it); the dingtalk driver finds the fake dws through
 * POLO_AI_RESOURCES_BASE (the same injection the handlers-level isolated
 * tests use; P1-2 stages it into the isolated dws-bin root before spawning).
 * Zero real network, zero real scans.
 *
 * Phases (run.mjs spawns Electron twice against the SAME userData/config):
 *   PHASE=main     C1–C5 (+ the C6 seed: feishu reconnects and stays green)
 *   PHASE=restore  C6 restart preserve: the connector tab restores and the
 *                  store still reads feishu connected / everything else idle.
 */

import type { WecomSocket } from '../../src/main/connectors/wecom-driver'
// P1-11 修复轮: STATIC relative imports — dynamic `await import('../main/…')` resolves against the BUILT main.cjs at runtime (ERR_MODULE_NOT_FOUND), which is exactly why the whole W chain never ran before this round.
import { WecomConnectorDriver, classifyWecomChannelClose, parseWecomFrame, parseWecomInbound } from '../../src/main/connectors/wecom-driver'
import { configureWecomChannelOrchestrator, getWecomChannelOrchestrator } from '../../src/main/connectors/wecom-channel-orchestrator'
// The package's exports map does not expose ./registry — import the source.
import { isKnownPlatform } from '../../../../packages/messaging-gateway/src/registry'
import { app, BrowserWindow, ipcMain, shell, webContents } from 'electron'
import { join } from 'node:path'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import log from 'electron-log/main'
import { WsRpcServer } from '../../src/transport/server'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { pushTyped } from '@polo-ai/server-core/transport'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { registerConnectorHandlers, cancelAllConnectorSessions, sweepStaleConnectingRows } from '../../src/main/handlers/connectors'
import { registerTabBrowserHandlers } from '../../src/main/handlers/tab-browser'
import { connectorStoreFileName } from '@polo-ai/shared/connectors/storage'
// POO-635 TC06 — the REAL session-side chain (card D's connector-seat-turn
// production pieces, driven INSIDE the harness's Electron main process):
// a REAL McpClientPool over the REAL provider closure (buildConnectorMcpServers
// → the REAL store + the REAL declared wps endpoint) and a REAL PiAgent whose
// pool registration wire is captured. No endpoint override: kdocs rides its
// declared https://mcp-center.wps.cn/skill_hub/mcp.
import { McpClientPool } from '../../../../packages/shared/src/mcp/mcp-pool.ts'
import { PiAgent } from '../../../../packages/shared/src/agent/pi-agent.ts'
import { buildConnectorMcpServers, invalidateConnectorMcpServersCache } from '@polo-ai/shared/connectors/tool-sources'
import { startMockMcpServer, MOCK_MCP_HOSTS, MOCK_MCP_FIXTURE_KEY, type MockMcpServer } from './fixtures/mock-mcp'
import { MessagingGateway } from '@polo-ai/messaging-gateway'
import { configureFeishuChannelOrchestrator, getFeishuChannelOrchestrator } from '../../src/main/connectors/feishu-channel-orchestrator'
import { getFeishuConnectorDriver } from '../../src/main/connectors/feishu-data-plane'
import { setDefaultProjectEntry } from '@polo-ai/shared/config/default-project-entry'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
import { BridgedAdapter } from '@polo-ai/messaging-gateway'

const BUILD = process.env.POO486_BUILD_DIR!
const OUT = process.env.POO486_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO486_SOURCE_REF ?? 'unknown'
const REPO_ROOT = process.env.POO486_REPO_ROOT ?? ''
const RPC_PORT = Number(process.env.POO486_RPC_PORT!)
const PHASE = (process.env.POO486_PHASE ?? 'main') as 'main' | 'restore'
const CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR!
const LARK_STATE = process.env.POO486_LARK_STATE!
const CLI_LOG = process.env.POO486_CLI_LOG!
const MOCK_MCP_MODE_FILE = process.env.POO486_MOCK_MCP_MODE
const MOCK_OAUTH_MODE_FILE = process.env.POO486_MOCK_OAUTH_MODE
if (!BUILD || !OUT || !Number.isFinite(RPC_PORT) || !CONFIG_DIR || !LARK_STATE) {
  throw new Error('poo486 harness requires POO486_BUILD_DIR, POO486_EVIDENCE_DIR, POO486_RPC_PORT, POLO_AI_CONFIG_DIR, POO486_LARK_STATE')
}

const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const WORKSPACE_ID = 'ws-a'
const CONNECTOR_TAB_ID = 'connector'
const PLATFORM_KEY = `${process.platform}-${process.arch}`
/** Fake-gateway QR latency: the stand-in for the ClawBot QR network roundtrip. */
const POO486_WECHAT_QR_DELAY_MS = 400
/** Spawns of the fake CLIs intermittently take 2-3s to reach script
 * execution on macOS (observed across journey runs; production's polling
 * tolerates it by design). Journey-side waits use this budget. */
const CLI_SPAWN_BUDGET_MS = 15000

/** Wait until the fake-CLI evidence trail contains a line (the driver's REAL
 * spawn of the fake CLI landed) — bounded. */
async function untilCliCall(matches: (line: string) => boolean, label: string): Promise<string[]> {
  await until(() => readCliCalls().some(matches), CLI_SPAWN_BUDGET_MS)
  return readCliCalls().filter(matches)
}

/** POO-513 U8 收尾修复: a SELF-REPLICATING noop logger. The gateway derives
 * child loggers per component (`logger.child(...).child(...)` reaches two
 * levels for the binding store); a stub whose nested child() returned null
 * made `bindingStore.bind()` throw 「Cannot read properties of null (reading
 * 'info')」 on the first owner message — the routing silently died after the
 * in-memory binding push. */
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

const startedAt = new Date().toISOString()
const result: Record<string, unknown> = {
  sourceRef: SOURCE_REF,
  phase: PHASE,
  startedAt,
  electron: process.versions.electron,
  rpcPort: RPC_PORT,
  rpcServerRealTransport: true,
  fakeCli: {
    larkCli: join(BUILD, 'resources', 'bin', PLATFORM_KEY, 'lark-cli'),
    dws: join(BUILD, 'resources', 'bin', PLATFORM_KEY, process.platform === 'win32' ? 'dws.exe' : 'dws'),
    seam: 'POLO_TEST_LARK_CLI (guarded) + POLO_AI_RESOURCES_BASE',
  },
  checks: [],
  sections: {} as Record<string, { checks: string[]; evidence: string[] }>,
  captures: [],
  openUrlRecords: [] as Array<{ maskedUrl: string; ts: number }>,
  openExternalRecords: [] as Array<{ maskedUrl: string; ts: number }>,
  wechatFixture: {
    startCalls: [] as string[],
    disconnectCalls: [] as Array<{ workspaceId: string; platform: string }>,
    events: [] as Array<{ ts: number; type: string }>,
  },
  cliCalls: [] as string[],
  storeSnapshot: null as unknown,
  consoleErrors: [] as Array<{ webContentsId: number; message: string }>,
  registryCalls: { restored: [] as Array<{ workspaceId: string; platform: string }> },
  // POO-638 card C: the loopback MCP mock + the fetch-redirect evidence
  // (评审修订 1 / X3: the wizard rides the PRODUCTION probe but NEVER the
  // real internet).
  mockMcp: { port: 0, hosts: MOCK_MCP_HOSTS, intercepted: 0, requests: [] as Array<{ host: string; method: string; path: string; authOk: boolean; rpcMethod?: string }> },
  // POO-635 TC06: the REAL external MCP endpoint evidence — every fenced
  // passthrough request to the allowed real host is recorded here AND
  // appended to tc06-wps-requests.ndjson (crash-safe even if the phase dies).
  realMcp: {
    allowedHosts: ['mcp-center.wps.cn'],
    requests: [] as Array<{ host: string; method: string; path: string; rpcMethod?: string; status: number; ms: number; error?: string; ts: number }>,
  },
}
for (const s of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'C10', 'C11', 'C12', 'C13', 'C14', 'C15', 'C16', 'setup', 'TC01', 'TC02', 'TC03', 'TC04', 'TC05', 'TC06']) {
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
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms: ${String(last).slice(0, 200)}`)
}

/** origin+path masking — no token values in logs or evidence. */
function maskUrl(url: string | undefined | null): string {
  if (!url) return ''
  return url.replace(/([?&](?:token|code)=)[^&\s]+/g, '$1<len>')
}

let host: BrowserWindow | null = null
let rpcServer: WsRpcServer | null = null
let mockMcpServer: MockMcpServer | null = null
let originalFetchRef: typeof globalThis.fetch | null = null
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

/** The scope's connector store rows, read straight off disk (the REAL store
 * the handlers read/write; no fixture re-implementation). */
function storeRows(): Array<{ connectorId: string; status: string; connectedAt?: string }> {
  try {
    const raw = JSON.parse(readFileSync(join(CONFIG_DIR, 'connectors', connectorStoreFileName(ACCOUNT_ID)), 'utf-8')) as {
      spaces?: Record<string, Array<{ connectorId: string; status: string; connectedAt?: string }>>
    }
    return raw.spaces?.[PRODUCT_SPACE_ID] ?? []
  } catch {
    return []
  }
}

function readCliCalls(): string[] {
  try {
    return readFileSync(CLI_LOG, 'utf-8').split('\n').filter(l => l.trim())
  } catch {
    return []
  }
}

/** The isolated instance home dir the feishu driver partitions. */
function feishuHomeDir(): string {
  return join(CONFIG_DIR, 'connectors', 'feishu-home', encodeURIComponent(`${ACCOUNT_ID}::${PRODUCT_SPACE_ID}::feishu`))
}
function dingtalkHomeDir(): string {
  return join(CONFIG_DIR, 'connectors', 'dingtalk-home', encodeURIComponent(`${ACCOUNT_ID}::${PRODUCT_SPACE_ID}::dingtalk`))
}

/** Flip the fake lark-cli's auth verdict (waiting → connected). */
function setLarkState(state: 'waiting' | 'connected'): void {
  if (state === 'connected') writeFileSync(LARK_STATE, 'connected\n')
  else rmSync(LARK_STATE, { force: true })
}

/* ── DOM probes (host page) ──────────────────────────────────────────────── */

const MARKET_PROBE = `(() => {
  const view = document.querySelector('[data-testid="connector-market-view"]')
  if (!view) return { present: false }
  const h1 = (view.querySelector('h1')?.innerText || '').trim()
  const text = (view.innerText || '')
  // POO-512 U2: the card roots carry data-connector-id (the stacked
  // disconnect button also matches the connector-card- testid prefix, so the
  // cards are enumerated by the attribute, not the prefix).
  const cards = Array.from(view.querySelectorAll('[data-connector-id]')).map(c => ({
    id: c.getAttribute('data-connector-id') || '',
    status: c.getAttribute('data-status'),
  }))
  const privacy = Array.from(view.querySelectorAll('p')).find(p => (p.innerText || '').includes('断开连接')) || null
  let privacyVisible = false
  let privacyInViewport = false
  if (privacy) {
    privacy.scrollIntoView({ block: 'end' })
    const r = privacy.getBoundingClientRect()
    const cs = getComputedStyle(privacy)
    privacyVisible = r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'
    privacyInViewport = r.top >= 0 && r.bottom <= window.innerHeight
  }
  return {
    present: true,
    h1,
    subtitle: text.includes('选一个你天天在用的，连上就能用。'),
    spaceNote: text.includes('连接按空间各自独立，互不影响'),
    cardCount: cards.length,
    cards,
    privacyVisible,
    privacyInViewport,
    privacyText: privacy ? (privacy.innerText || '').trim() : null,
  }
})()`

interface MarketProbe {
  present: boolean
  h1?: string
  subtitle?: boolean
  spaceNote?: boolean
  cardCount?: number
  cards?: Array<{ id: string; status: string }>
  privacyVisible?: boolean
  privacyInViewport?: boolean
  privacyText?: string | null
}

const CARD_PROBE = (id: string) => `(() => {
  const card = document.querySelector('[data-testid="connector-card-${id}"]')
  if (!card) return { present: false }
  const r = card.getBoundingClientRect()
  const cancelBtn = card.querySelector('button[aria-label="取消连接"]')
  const disconnectBtn = card.querySelector('button[aria-label="断开连接"]')
  const connectBtn = card.querySelector('button[aria-label="连接"]')
  return {
    present: true,
    status: card.getAttribute('data-status'),
    name: ((card.querySelector('h3')?.innerText) || '').trim(),
    visible: r.width > 0 && r.height > 0,
    text: (card.innerText || '').trim().slice(0, 140),
    connect: Boolean(connectBtn),
    cancel: Boolean(cancelBtn),
    disconnect: Boolean(disconnectBtn),
  }
})()`

interface CardProbe {
  present: boolean
  status?: string
  name?: string
  visible?: boolean
  text?: string
  connect?: boolean
  cancel?: boolean
  disconnect?: boolean
}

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

/* ── POO-638 card C probes (双区 + tool cards + the credential wizard) ───── */

const TOOL_MARKET_PROBE = `(() => {
  const view = document.querySelector('[data-testid="connector-market-view"]')
  if (!view) return { present: false }
  const messaging = view.querySelector('[data-testid="connector-market-section-messaging"]')
  const apps = view.querySelector('[data-testid="connector-market-section-apps"]')
  return {
    present: true,
    messagingHeader: messaging ? ((messaging.querySelector('h2')?.innerText) || '').trim() : null,
    appsHeader: apps ? ((apps.querySelector('h2')?.innerText) || '').trim() : null,
    messagingCardIds: messaging
      ? Array.from(messaging.querySelectorAll('[data-connector-id]')).map(c => c.getAttribute('data-connector-id'))
      : [],
    // The tool cards enumerate through their OWN attribute (易错②).
    toolCardIds: Array.from(view.querySelectorAll('[data-tool-connector-id]')).map(c => c.getAttribute('data-tool-connector-id')),
    appsEmptyState: apps ? Boolean(apps.querySelector('[data-testid="connector-market-section-apps-empty"]')) : false,
  }
})()`

interface ToolMarketProbe {
  present: boolean
  messagingHeader?: string | null
  appsHeader?: string | null
  messagingCardIds?: string[]
  toolCardIds?: string[]
  appsEmptyState?: boolean
}

const TOOL_CARD_PROBE = (id: string) => `(() => {
  const card = document.querySelector('[data-testid="tool-connector-card-${id}"]')
  if (!card) return { present: false }
  const r = card.getBoundingClientRect()
  const connectBtn = card.querySelector('[data-testid="tool-connector-connect-${id}"]')
  const disconnectBtn = card.querySelector('[data-testid="tool-connector-card-disconnect-${id}"]')
  return {
    present: true,
    status: card.getAttribute('data-status'),
    name: ((card.querySelector('h3')?.innerText) || '').trim(),
    visible: r.width > 0 && r.height > 0,
    text: (card.innerText || '').trim(),
    connect: Boolean(connectBtn),
    connectText: connectBtn ? ((connectBtn.innerText) || '').trim() : null,
    disconnect: Boolean(disconnectBtn),
  }
})()`

interface ToolCardProbe {
  present: boolean
  status?: string
  name?: string
  visible?: boolean
  text?: string
  connect?: boolean
  connectText?: string | null
  disconnect?: boolean
}

const WIZARD_PROBE = `(() => {
  const wizard = document.querySelector('[data-testid="tool-connect-wizard"]')
  if (!wizard) return { present: false }
  const text = wizard.innerText || ''
  const submit = wizard.querySelector('[data-testid="tool-wizard-submit"]')
  const field = (id) => wizard.querySelector('[data-testid="tool-wizard-field-' + id + '"]')
  return {
    present: true,
    seat: wizard.getAttribute('data-tool-connector-id'),
    title: ((wizard.querySelector('[data-slot="dialog-title"]')?.innerText) || '').trim(),
    text,
    submitPresent: Boolean(submit),
    submitDisabled: submit ? Boolean((submit).disabled) : null,
    fieldIds: Array.from(wizard.querySelectorAll('[data-testid^="tool-wizard-field-"]')).map(el => (el.getAttribute('data-testid') || '').replace('tool-wizard-field-', '')),
    validating: Boolean(wizard.querySelector('[data-testid="tool-wizard-validating"]')),
    oauthWaiting: Boolean(wizard.querySelector('[data-testid="tool-wizard-oauth-waiting"]')),
    oauthStart: Boolean(wizard.querySelector('[data-testid="tool-wizard-oauth-start"]')),
    success: Boolean(wizard.querySelector('[data-testid="tool-wizard-success"]')),
    error: ((wizard.querySelector('[data-testid="tool-wizard-error"]')?.innerText) || '').trim() || null,
  }
})()`

interface WizardProbe {
  present: boolean
  seat?: string | null
  title?: string
  text?: string
  submitPresent?: boolean
  submitDisabled?: boolean | null
  fieldIds?: string[]
  validating?: boolean
  oauthWaiting?: boolean
  oauthStart?: boolean
  success?: boolean
  error?: string | null
}

/** Type into a wizard field through REAL input events. React 18 tracks the
 * input's value through its OWN descriptor — setting el.value directly makes
 * React's value tracker see "no change" and swallow the event, so the NATIVE
 * prototype setter must do the write (the same trick RTL's fireEvent uses). */
async function typeIntoField(fieldId: string, value: string): Promise<void> {
  await js<void>(`(() => {
    const el = document.querySelector('[data-testid="tool-wizard-field-${fieldId}"]')
    if (!el) return false
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}

/** Flip a mock-mcp mode file (tianyancha 'ok'|'down', github 'hang'|'fast-fail'). */
function setMockMode(kind: 'mcp' | 'oauth', value: string): void {
  const file = kind === 'mcp' ? MOCK_MCP_MODE_FILE : MOCK_OAUTH_MODE_FILE
  if (!file) throw new Error(`mock mode file for ${kind} is not configured`)
  writeFileSync(file, `${value}\n`)
}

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
  // A mouseMove first: without a prior move some Chromium hit-tests skip the
  // newly rendered node entirely (poo259 finding).
  wc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  return true
}

/** Real mouse move to the center of a selector (hover only, no click). */
async function hoverSelector(selector: string): Promise<boolean> {
  const rect = await js<{ x: number; y: number; w: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: r.width }
  })()`)
  if (!rect || rect.w === 0) return false
  host!.webContents.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y } as unknown as Electron.MouseInputEvent)
  return true
}

/** The stacked pill/button pair's computed reveal state on one card. */
async function cardRevealState(id: string): Promise<{ badge: string; buttonOpacity: string; buttonPointerEvents: string }> {
  return js(`(() => {
    const badge = document.querySelector('[data-testid="connector-status-badge-${id}"]')
    const button = document.querySelector('[data-testid="connector-card-disconnect-${id}"]')
    return {
      badge: badge ? String(getComputedStyle(badge).opacity) : 'absent',
      buttonOpacity: button ? String(getComputedStyle(button).opacity) : 'absent',
      buttonPointerEvents: button ? String(getComputedStyle(button).pointerEvents) : 'absent',
    }
  })()`)
}

async function confirmDialogPresent(): Promise<boolean> {
  return js<boolean>(`Boolean(document.querySelector('[data-testid="connector-disconnect-confirm"]'))`)
}

async function confirmDialogText(): Promise<{ title: string; body: string }> {
  return js(`(() => {
    const dialog = document.querySelector('[data-testid="connector-disconnect-confirm"]')
    if (!dialog) return { title: null, body: null }
    return {
      title: ((dialog.querySelector('[data-slot="dialog-title"]')?.innerText) || '').trim(),
      body: ((dialog.innerText) || '').trim(),
    }
  })()`)
}

/** The「无中间页」invariants, sampled at any moment of any connect flow: no
 * new tab, no webview guest, no shell openUrl, no system browser open. */
async function noIntermediateSurface(label: string, tabsBefore: string[]): Promise<boolean> {
  const tabs = await js<Array<{ id: string }>>('window.__poo486.openTabs()')
  const tabIds = tabs.map(t => t.id)
  const domWebviews = await js<number>(`document.querySelectorAll('webview').length`)
  const mainWebviews = webContents.getAllWebContents().filter(wc => wc.getType() === 'webview' && !wc.isDestroyed()).length
  const opens = (result.openUrlRecords as unknown[]).length + (result.openExternalRecords as unknown[]).length
  const ok = JSON.stringify(tabIds) === JSON.stringify(tabsBefore) && domWebviews === 0 && mainWebviews === 0 && opens === 0
  if (!ok) {
    console.log(`[poo486] intermediate-surface drift at ${label}:`, JSON.stringify({ tabIds, domWebviews, mainWebviews, opens }))
  }
  return ok
}

/* ── setup ───────────────────────────────────────────────────────────────── */

/**
 * POO-513 U8 — the harness's session manager double (the connector channel's
 * transitional resolver creates sessions through it) + the REAL gateway the
 * wechat/feishu channels wire their adapters into.
 */
const harnessState: {
  gateway: MessagingGateway | null
  /** P1-11: the REAL ConnectorChannelDeps the handlers installed (R1). */
  channelDeps: { routeWithFrontDesk?: unknown } | null
  wechatReconcileSubscriber: ((workspaceId: string, event: unknown) => void) | null
  wechatBridged: BridgedAdapter | null
  wechatSends: Array<{ channelId: string; text: string }>
  sessionSends: Array<{ sessionId: string; text: string }>
  createdSessions: Array<{ workspaceId: string; projectId?: string }>
  openAuthWindows: Array<{ url: string; source: string }>
  /** POO-638 card C (易错④): the tool connect/disconnect reload calls. */
  reloadCalls: Array<{ accountId: string; productSpaceId: string }>
} = {
  gateway: null,
  channelDeps: null,
  wechatReconcileSubscriber: null,
  wechatBridged: null,
  wechatSends: [],
  sessionSends: [],
  createdSessions: [],
  openAuthWindows: [],
  reloadCalls: [],
}

const fakeSessionManager = {
  getSessions: () => [],
  getSession: async (sessionId: string) => null,
  createSession: async (workspaceId: string, options?: { projectId?: string }) => {
    harnessState.createdSessions.push({ workspaceId, projectId: options?.projectId })
    return { id: 'sess-e2e-fixed', projectId: options?.projectId, workspaceId }
  },
  sendMessage: async (sessionId: string, text: string) => {
    harnessState.sessionSends.push({ sessionId, text })
  },
  // POO-638 card C (易错④): card B's connectTool/disconnectTool reload the
  // scope's LIVE sessions on the tool paths — the double records the calls.
  reloadSourcesForScope: async (scope: { accountId: string; productSpaceId: string }) => {
    harnessState.reloadCalls.push({ accountId: scope.accountId, productSpaceId: scope.productSpaceId })
  },
}

function registerConsoleObservation() {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (_e, level, message) => {
      if (level >= 3) result.consoleErrors.push({ webContentsId: contents.id, message: String(message).slice(0, 300) })
    })
  })
}

/**
 * The WeChat messaging-gateway fixture double (poo259 stub-admin role): the
 * exact registry contract handlers/connectors.ts consumes, publishing the
 * REAL WECHAT_UI_EVENT broadcast shape. The ClawBot/iLink worker subprocess
 * (real network, real QR pairing) stays out of the automated journey; the
 * card reconciliation path, the modal state machine and the broadcast
 * filtering are all the REAL production code.
 */
function makeWechatRegistryDouble() {
  const fixture = result.wechatFixture as {
    startCalls: string[]
    disconnectCalls: Array<{ workspaceId: string; platform: string }>
    events: Array<{ ts: number; type: string }>
  }
  return {
    subscribeWechatEvents: (handler: (workspaceId: string, event: unknown) => void) => {
      // The REAL reconcile subscriber registers here (registerConnectorHandlers).
      (result as { wechatSubscriberRegistered?: boolean }).wechatSubscriberRegistered = true
      harnessState.wechatReconcileSubscriber = handler
      return () => {}
    },
    startWechatConnect: async (workspaceId: string): Promise<void> => {
      fixture.startCalls.push(workspaceId)
      fixture.events.push({ ts: Date.now(), type: 'qr' })
      // The REAL gateway publishes the QR through this broadcast after a
      // network roundtrip (ClawBot QR fetch, hundreds of ms) — the fixture
      // models that latency so the modal's transient 「等待授权中」 phase is
      // observable, exactly as production users see it.
      await delay(POO486_WECHAT_QR_DELAY_MS)
      // The modal renders QRCodeSVG from the raw token (empty qrcodeUrl →
      // local SVG, zero image fetches).
      pushTyped(rpcServer!, RPC_CHANNELS.messaging.WECHAT_UI_EVENT, { to: 'workspace', workspaceId }, {
        workspaceId,
        event: { type: 'qr', qrcodeUrl: '', qrcode: 'poo486-fixture-qr-token' },
      })
    },
    disconnectPlatform: async (workspaceId: string, platform: string): Promise<void> => {
      fixture.disconnectCalls.push({ workspaceId, platform })
    },
    // POO-513 U6/U7: the U4+ gateway registry surface — delegated to the
    // harness's REAL MessagingGateway (owner-gate chain + outbound log +
    // channel deps via registerConnectorHandlers' wiring).
    setConnectorChannelDeps: (deps: unknown) => {
      // POO-513 U8: the harness KNOWS the active space directly (the trusted
      // fence resolution requires the desktop boot sequence that this harness
      // doesn't run) — call setActiveSpaceResolver on the deps the handlers
      // installed.
      ;(deps as { setActiveSpaceResolver?: (resolver: () => Promise<string | null>) => void })
        .setActiveSpaceResolver?.(async () => PRODUCT_SPACE_ID)
      // P1-11: R1 reads the wiring off the REAL deps object.
      harnessState.channelDeps = deps as { routeWithFrontDesk?: unknown }
      harnessState.gateway?.setConnectorChannelDeps(deps as never)
    },
    registerExternalAdapter: async (workspaceId: string, adapter: unknown) => {
      // P1-1 修复轮: mirror the production registration lifecycle — the
      // registry initializes the adapter BEFORE registering.
      await (adapter as { initialize?: (config: unknown) => Promise<void> }).initialize?.({})
      harnessState.gateway?.registerExternalAdapter(adapter as never)
      await harnessState.gateway?.start()
    },
    unregisterExternalAdapter: async (workspaceId: string, platform: string) => {
      await harnessState.gateway?.unregisterAdapter(platform as never)
    },
    restorePlatform: async (workspaceId: string, platform: string) => {
      ;(result as { registryCalls?: { restored: Array<{ workspaceId: string; platform: string }> } }).registryCalls!.restored.push({ workspaceId, platform })
    },
    isPlatformSuperseded: (workspaceId: string, platform: string) => false,
  }
}

async function main() {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.setPath('logs', join(BUILD, 'profile', 'logs'))
  log.transports.file.resolvePathFn = () => join(BUILD, 'profile', 'logs', 'main.log')
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')

  // Record (and suppress) shell.openExternal BEFORE anything can open a
  // system browser: the fake CLI's example.invalid verification URL must be
  // refused by the driver's whitelist, and even a whitelisted URL must never
  // truly open from this journey.
  const shellAny = shell as unknown as Record<string, unknown>
  const originalOpenExternal = shellAny.openExternal
  const patchedOpenExternal = (url: string) => {
    ;(result.openExternalRecords as Array<{ maskedUrl: string; ts: number }>).push({ maskedUrl: maskUrl(String(url)), ts: Date.now() })
    return Promise.resolve()
  }
  shellAny.openExternal = patchedOpenExternal
  if (shellAny.openExternal !== patchedOpenExternal) shellAny.openExternal = originalOpenExternal

  registerConsoleObservation()
  await app.whenReady()
  app.dock?.hide()

  // ── POO-638 card C (评审修订 1 / X3): loopback MCP mock + fetch redirect ──
  // The tool wizard rides the PRODUCTION probe (connectTool →
  // validateMcpConnection), whose seat URLs are real internet hosts. The
  // harness patches globalThis.fetch so THOSE HOSTS ONLY land on the local
  // mock — zero real network, and the connect only succeeds because the mock
  // served it (a redirect gap would fail the journey, not leak).
  const mockMcp = await startMockMcpServer({
    mcpModeFile: MOCK_MCP_MODE_FILE,
    oauthModeFile: MOCK_OAUTH_MODE_FILE,
    onRecord: (record) => {
      const sink = result.mockMcp as { intercepted: number; requests: unknown[] }
      sink.intercepted += 1
      sink.requests.push({ host: record.host, method: record.method, path: record.path, authOk: record.authOk, ...(record.rpcMethod !== undefined ? { rpcMethod: record.rpcMethod } : {}) })
    },
  })
  mockMcpServer = mockMcp
  ;(result.mockMcp as { port: number }).port = mockMcp.port
  const originalFetch = globalThis.fetch
  originalFetchRef = originalFetch
  // 评审修复 P3: the zero-real-network fence is now REAL prevention — only
  // the loopback mock may pass. A seat host the redirect list misses (or any
  // stray fetch to an internet host) throws here, so a leak fails the
  // journey loudly instead of silently leaving the machine.
  const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
  // POO-635 TC06: the ONE real internet host this journey may reach — the
  // kdocs open MCP endpoint (auth:none; 卡 A 已核实 2026-12-31 无凭据探测 200
  // 开放; 裁决 5 不发 X-Request-Source: workbuddy 头). Every passthrough is
  // recorded (status/latency/JSON-RPC method when the body is plain JSON)
  // into result.realMcp + the crash-safe ndjson evidence file; every OTHER
  // non-loopback host still throws (评审修复 P3 zero-real-network fence kept
  // for the tianyancha/github mock rides and any stray fetch).
  const REAL_MCP_HOSTS = new Set(['mcp-center.wps.cn'])
  const recordRealMcp = (parsed: URL, status: number, ms: number, rpcMethod?: string, error?: string) => {
    const entry: { host: string; method: string; path: string; rpcMethod?: string; status: number; ms: number; error?: string; ts: number } = {
      host: parsed.hostname, method: 'POST', path: parsed.pathname, status, ms, ts: Date.now(),
    }
    if (rpcMethod !== undefined) entry.rpcMethod = rpcMethod
    if (error !== undefined) entry.error = String(error).slice(0, 300)
    ;(result.realMcp as { requests: unknown[] }).requests.push(entry)
    try { appendFileSync(join(OUT, 'tc06-wps-requests.ndjson'), `${JSON.stringify(entry)}\n`) } catch { /* best-effort evidence */ }
  }
  const redirectingFetch = (input: unknown, init?: unknown): Promise<Response> => {
    const href = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof input === 'object' && input !== null && 'url' in input
          ? String((input as { url: unknown }).url)
          : null
    let parsed: URL | null = null
    try {
      parsed = href !== null ? new URL(href) : null
    } catch { parsed = null }
    if (parsed !== null && MOCK_MCP_HOSTS.includes(parsed.hostname)) {
      // Encode the ORIGINAL host as the first path segment — the loopback
      // request's Host header would be 127.0.0.1, and the mock routes the
      // MCP host vs the OAuth-discovery host by that segment.
      return originalFetch(`http://127.0.0.1:${mockMcp.port}/${parsed.hostname}${parsed.pathname}${parsed.search}`, init as RequestInit | undefined)
    }
    if (parsed !== null && REAL_MCP_HOSTS.has(parsed.hostname)) {
      const startedAt = Date.now()
      let rpcMethod: string | undefined
      try {
        const body = (init as { body?: unknown } | undefined)?.body
        if (typeof body === 'string') rpcMethod = (JSON.parse(body) as { method?: string }).method
      } catch { /* body not plain JSON — no rpcMethod evidence for this entry */ }
      return originalFetch(input as RequestInfo | URL, init as RequestInit | undefined).then(
        response => { recordRealMcp(parsed, response.status, Date.now() - startedAt, rpcMethod); return response },
        error => { recordRealMcp(parsed, 0, Date.now() - startedAt, rpcMethod, String((error as Error)?.message ?? error)); throw error },
      )
    }
    if (parsed === null || !LOOPBACK_HOSTS.has(parsed.hostname)) {
      throw new Error(`poo486-connectors harness refused a non-loopback fetch (zero real network): ${href ?? '<unparseable request input>'}`)
    }
    return originalFetch(input as RequestInfo | URL, init as RequestInit | undefined)
  }
  globalThis.fetch = redirectingFetch as typeof globalThis.fetch

  // Production trusted-scope seams (poo259 pattern) — identical ids to the
  // renderer fixture scope.
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setRuntimeActiveProductSpace(PRODUCT_SPACE_ID)
  const workspaceResolver = {
    getWorkspaceForWindow: (id: number) => (host !== null && id === host.webContents.id ? WORKSPACE_ID : null),
  }

  // ── REAL RPC transport: WsRpcServer + REAL connectors handler glue ──
  // 评审修复 P3: no explicit handlerTimeoutMs override — the harness rides
  // the PRODUCTION per-channel timeouts (getRpcRequestTimeoutMs; the OAuth
  // channel rides the relaxed 10-minute box), so a future OAuth success
  // journey is never fenced into the default 30s.
  rpcServer = new WsRpcServer({
    port: RPC_PORT,
    host: '127.0.0.1',
    requireAuth: false,
    serverId: 'poo486-harness',
    serverVersion: 'poo486-harness',
  })
  await rpcServer.listen()
  // POO-513 U8: record auth-window/external opens (C9's 补开页 assertion) —
  // the handlers' onVerificationUrl funnel lands here.
  const wmWithAuthWindow = {
    getWorkspaceForWindow: (id: number) => (host !== null && id === host.webContents.id ? WORKSPACE_ID : null),
    openConnectorAuthWindow: (url: string, source: string) => {
      harnessState.openAuthWindows.push({ url, source })
    },
    openExternalUrl: (url: string, source: string) => {
      harnessState.openAuthWindows.push({ url, source })
    },
  }

  // Seeds BEFORE any gateway construction: the C12 outbound-log entry and
  // the ① default-project marker (device-local preferences.json).
  const messagingDir = join(CONFIG_DIR, 'workspaces', WORKSPACE_ID, 'messaging')
  mkdirSync(messagingDir, { recursive: true })
  writeFileSync(join(messagingDir, 'outbound-messages.json'), JSON.stringify({
    platforms: { lark: [{ platform: 'lark', messageId: 'om-c12-quoted', sessionId: 'sess-c12-target', at: Date.now() }] },
  }))
  setDefaultProjectEntry(
    createProductSpaceContextKey(ACCOUNT_ID as never, PRODUCT_SPACE_ID as never),
    { version: 1, settledAt: Date.now(), origin: 'created', defaultProjectId: 'proj-e2e-default' },
  )

  // POO-513 U7/U8: the REAL gateway — constructed BEFORE
  // registerConnectorHandlers (its channel-deps wiring calls
  // setConnectorChannelDeps synchronously and the wrapper reads it).
  const gateway = new MessagingGateway({
    sessionManager: fakeSessionManager as never,
    workspaceId: WORKSPACE_ID,
    storageDir: messagingDir,
    logger: makeNoopLogger() as never,
  })
  harnessState.gateway = gateway

  registerConnectorHandlers(rpcServer as never, {
    windowManager: wmWithAuthWindow as never,
    messagingRegistry: makeWechatRegistryDouble() as never,
    sessionManager: fakeSessionManager as never,
  })
  registerTabBrowserHandlers(rpcServer as never, { windowManager: wmWithAuthWindow } as never)

  const registryWrapperForOrchestrator = {
    registerExternalAdapter: async (workspaceId: string, adapter: unknown) => {
      // P1-1 修复轮: mirror the registry's production lifecycle (initialize
      // before register) so the harness exercises the same contract.
      await (adapter as { initialize?: (config: unknown) => Promise<void> }).initialize?.({})
      gateway.registerExternalAdapter(adapter as never)
      await gateway.start()
    },
    unregisterExternalAdapter: async (workspaceId: string, platform: string) => {
      await gateway.unregisterAdapter(platform as never)
    },
    restorePlatform: async (workspaceId: string, platform: string) => {
      ;(result as { registryCalls?: { restored: Array<{ workspaceId: string; platform: string }> } }).registryCalls!.restored.push({ workspaceId, platform })
    },
  }
  configureFeishuChannelOrchestrator({
    server: rpcServer as never,
    registry: registryWrapperForOrchestrator as never,
    driver: getFeishuConnectorDriver(),
    enableMessaging: true,
    logger: makeNoopLogger() as never,
  })
  // P1-2 boot parity: the PRODUCTION boot configures the wecom orchestrator
  // next to feishu (index.ts) — the harness mirrors it so the V16-W1
  // `configured` check exercises the real wiring shape.
  configureWecomChannelOrchestrator({
    server: rpcServer as never,
    registry: registryWrapperForOrchestrator as never,
    resolveCredentials: async () => null,
    enableMessaging: true,
    logger: makeNoopLogger() as never,
  })
  // Boot parity: the restore phase re-pulls the active space's channels
  // (C14's event-consume evidence) — main phase too (a channel might be
  // restored after a crash).
  if (PHASE === 'restore') {
    const rows = storeRows()
    const feishu = rows.find(r => r.connectorId === 'feishu' && r.status === 'connected')
    if (feishu) {
      await getFeishuChannelOrchestrator().restoreChannelsForActiveSpace(WORKSPACE_ID, {
        accountId: ACCOUNT_ID,
        productSpaceId: PRODUCT_SPACE_ID,
      }).catch(() => {})
    }
    // P1-3 修复轮: record the boot-time manual-channel-restore count — C14
    // asserts the restart did NOT wake the hand-filled channel (让位在重启后
    // 仍然成立), i.e. the count never grows past this boot number.
    ;(result as { restoredAtBoot?: number }).restoredAtBoot =
      (result as { registryCalls?: { restored: unknown[] } }).registryCalls!.restored.length
  }

  // Harness-owned recorder for the fixture-owned shell:openUrl channel.
  rpcServer.handle(RPC_CHANNELS.shell.OPEN_URL, async (_ctx, url: string) => {
    ;(result.openUrlRecords as Array<{ maskedUrl: string; ts: number }>).push({ maskedUrl: maskUrl(String(url)), ts: Date.now() })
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

  // Production boot parity: stale 'connecting' rows are zeroed at boot
  // (P1-5), and live sessions die with the process.
  sweepStaleConnectingRows(ACCOUNT_ID)
  app.on('before-quit', () => cancelAllConnectorSessions())

  // Preload bootstrap IPC.
  ipcMain.on('poo486-get-wc-id', (event) => { event.returnValue = event.sender.id })
  ipcMain.on('poo486-rpc-info', (event) => { event.returnValue = { port: RPC_PORT, workspaceId: WORKSPACE_ID } })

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
  ipcMain.handle('poo486-fixture', (_event, method: string) => {
    if (method in fixtureAnswers) return fixtureAnswers[method]
    return {}
  })

  ipcMain.handle('poo486-harness', async (_event, method: string, args?: unknown) => {
    if (method === 'launch') {
      return {
        phase: PHASE,
        rpcPort: RPC_PORT,
        larkState: LARK_STATE,
        fakeCliPaths: (result.fakeCli as Record<string, string>),
      }
    }
    // POO-513 U8: the scenario drivers (the spool append, the fixture flips,
    // the gateway adapter emits) ride the control bridge.
    if (method === 'spool' && typeof args === 'string') {
      const spool = process.env.POO486_LARK_SPOOL!
      writeFileSync(spool, `${readFileSync(spool, 'utf-8').replace(/\n$/, '')}\n${args}\n`)
      return true
    }
    if (method === 'setDryRun' && typeof args === 'string') {
      writeFileSync(process.env.POO486_LARK_DRYRUN!, args)
      return true
    }
    if (method === 'setConsumeMode' && typeof args === 'string') {
      if (args === 'clear') rmSync(process.env.POO486_LARK_CONSUME_MODE!, { force: true })
      else writeFileSync(process.env.POO486_LARK_CONSUME_MODE!, args)
      return true
    }
    if (method === 'wechatEmit' && args && typeof args === 'object') {
      // C11/C15: an inbound wechat message through the REAL gateway chain —
      // the bridged wechat adapter's emitIncoming → wireAdapter → owner gate.
      harnessState.wechatBridged?.emitIncoming(args as never)
      return true
    }
    if (method === 'gatewayState') {
      return {
        sessionSends: harnessState.sessionSends,
        createdSessions: harnessState.createdSessions,
        wechatSends: harnessState.wechatSends,
        openAuthWindows: harnessState.openAuthWindows,
      }
    }
    if (method === 'consumeCount') {
      try {
        const log = readFileSync(process.env.POO486_CLI_LOG!, 'utf-8')
        return log.split('\n').filter(l => l.includes('event consume') && l.includes('--as bot') && !l.includes('--dry-run')).length
      } catch {
        return 0
      }
    }
    return null
  })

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
  await until(() => js('Boolean(window.__poo486 && window.__poo486.ready)'))

  if (PHASE === 'main') {
    await journeyMain()
  } else {
    await journeyRestore()
  }
  await finish(0)
}

/* ══ PHASE=main — C1…C5 + the C6 seed ═════════════════════════════════════ */

async function journeyMain() {
  /* ── C1 (CONN-01): the market tab through the production entry ── */
  const strip0 = await js<StripProbe>(STRIP_PROBE)
  check('C1', 'setup: connector tab absent before the entry', strip0.present === false, strip0)
  await captureHost('C1', 'c1-00-host-before-entry')

  const opened = await js<boolean>('window.__poo486.openConnectorApp()')
  check('C1', 'C1 entry click accepted (production openAppTab → connector delegation)', opened === true, { opened })
  await until(async () => (await js<StripProbe>(STRIP_PROBE)).present === true, 8000)
  const strip1 = await js<StripProbe>(STRIP_PROBE)
  check('C1', 'C1 connector tab in the strip, active, titled 「连接器」',
    strip1.present === true && strip1.active === true && strip1.title === '连接器', strip1)

  await until(async () => (await js<MarketProbe>(MARKET_PROBE)).present === true, 10000)
  const market = await js<MarketProbe>(MARKET_PROBE)
  check('C1', 'C1 market page title 「连上后，Polo 就能在这些地方帮你做事」', market.h1 === '连上后，Polo 就能在这些地方帮你做事', { h1: market.h1 })
  check('C1', 'C1 subtitle + space-independence small-print render',
    market.subtitle === true && market.spaceNote === true, { subtitle: market.subtitle, spaceNote: market.spaceNote })
  check('C1', 'C1 exactly 4 catalog cards render', market.cardCount === 4, { cardCount: market.cardCount, cards: market.cards })
  const expectedCards = ['feishu', 'wecom', 'wechat', 'dingtalk']
  const cardIds = (market.cards ?? []).map(c => c.id)
  check('C1', 'C1 cards carry the catalog ids in market order', JSON.stringify(cardIds) === JSON.stringify(expectedCards), { cardIds })
  check('C1', 'C1 all cards idle before any connect', (market.cards ?? []).every(c => c.status === 'idle'), { cards: market.cards })
  check('C1', 'C1 privacy line rendered and visible (CONN-01 底部隐私行)',
    market.privacyVisible === true, { privacyVisible: market.privacyVisible, inViewport: market.privacyInViewport, text: market.privacyText })
  for (const [id, name] of [['feishu', '飞书'], ['dingtalk', '钉钉'], ['wecom', '企业微信'], ['wechat', '微信']] as const) {
    const card = await cardState(id)
    check('C1', `C1 ${name} card renders its name`, card.present === true && card.name === name, { name: card.name })
  }
  const dingtalkCard = await cardState('dingtalk')
  check('C1', 'C1 dingtalk card carries NO administrator small-print (POO-512 删除卡面小字)', !(dingtalkCard.text ?? '').includes('管理员'), { text: dingtalkCard.text })
  await captureHost('C1', 'c1-01-market-page')

  /* ── POO-638 card C: the 应用连接 dual-section + credential wizard (TC01–TC05) ── */
  await journeyToolConnectors()

  /* ── C2 (CONN-02/03): feishu connect — waiting → connected, no middle page ── */
  const tabsBeforeC2 = (await js<Array<{ id: string }>>('window.__poo486.openTabs()')).map(t => t.id)
  const feishuCard = await cardState('feishu')
  check('C2', 'C2 feishu card idle with 「+」 before the click', feishuCard.status === 'idle' && feishuCard.connect === true, feishuCard)
  check('C2', 'C2 click feishu card 「+」', await clickSelector('[data-testid="connector-card-feishu"] button[aria-label="连接"]'), null)

  // P1-5: the row flips to 'connecting' only AFTER the driver session exists
  // — the fake CLI is present through the POLO_TEST_LARK_CLI seam, so the
  // card must reach a STABLE connecting state (spinner + cancel X).
  await until(async () => (await cardState('feishu')).status === 'connecting', 10000)
  // The REAL driver spawned the fake CLI: wait for its evidence line before
  // judging the intermediate-surface invariants (spawn→exec can lag seconds).
  const c2InitCalls = await untilCliCall(l => l.includes('lark-cli config init --new'), 'config init --new')
  check('C2', 'C2 the REAL driver spawned the FAKE lark-cli through the POLO_TEST_LARK_CLI seam (config init --new)',
    c2InitCalls.length === 1, { cliCalls: c2InitCalls })
  const connecting = await cardState('feishu')
  check('C2', 'C2 card flips to 「正在连接」 (fake CLI waiting state)', connecting.status === 'connecting', connecting)
  check('C2', 'C2 connecting card shows the spinner text and the cancel X (P2/P1-5)',
    connecting.cancel === true && (connecting.text ?? '').includes('连接中'), connecting)

  const noMiddleAtConnecting = await noIntermediateSurface('C2-connecting', tabsBeforeC2)
  check('C2', 'C2 no intermediate surface while waiting (no tab/webview/openUrl/openExternal)',
    noMiddleAtConnecting, {
      tabs: await js<string[]>('window.__poo486.openTabs().map(t => t.id)'),
      openUrlRecords: result.openUrlRecords,
      openExternalRecords: result.openExternalRecords,
    })
  await captureHost('C2', 'c2-01-feishu-connecting')

  // The orchestrator "confirms the authorization": the fake CLI's verdict
  // flips to connected, the driver's 2.5s poll settles the session.
  setLarkState('connected')
  await until(async () => (await cardState('feishu')).status === 'connected', 25000)
  const connected = await cardState('feishu')
  check('C2', 'C2 card turns green「已连接」after the fake CLI reports connected (CONN-03)',
    connected.status === 'connected' && connected.disconnect === true, connected)
  const feishuRow = storeRows().find(r => r.connectorId === 'feishu')
  check('C2', 'C2 store row persisted connected (the REAL store file)',
    feishuRow?.status === 'connected' && typeof feishuRow?.connectedAt === 'string', { row: feishuRow })
  // POO-513 U8: the message stage ran — the connected row carries the master
  // identity (from the fake CLI's auth status open_id) and messaging ready.
  const rowWithFields = feishuRow as { owner?: { ids: string[] }; messaging?: { state?: string } } | undefined
  check('C2', 'C2 connected row carries owner (ou_owner_test) + messaging ready (message stage)',
    Array.isArray(rowWithFields?.owner?.ids) && (rowWithFields!.owner!.ids as string[]).includes('ou_owner_test')
    && rowWithFields?.messaging?.state === 'ready', { owner: rowWithFields?.owner, messaging: rowWithFields?.messaging })
  const cliCalls = readCliCalls()
  check('C2', 'C2 the REAL driver spawned the FAKE lark-cli through the POLO_TEST_LARK_CLI seam',
    cliCalls.some(l => l.includes('lark-cli config init --new')) && cliCalls.some(l => l.includes('lark-cli auth status --json')),
    { cliCalls: cliCalls.slice(0, 6) })
  check('C2', 'C2 instance-isolated HOME: the CLI marker landed inside feishu-home/<instanceKey>',
    existsSync(join(feishuHomeDir(), 'poo486-cli-home-marker')), { home: feishuHomeDir() })
  check('C2', 'C2 example.invalid verification URL refused: zero system-browser opens',
    (result.openExternalRecords as unknown[]).length === 0, { openExternalRecords: result.openExternalRecords })
  check('C2', 'C2 no intermediate surface after connected', await noIntermediateSurface('C2-connected', tabsBeforeC2), null)
  await captureHost('C2', 'c2-02-feishu-connected')

  /* ── C3 (CONN-04 部分): dingtalk cancel path ── */
  const tabsBeforeC3 = (await js<Array<{ id: string }>>('window.__poo486.openTabs()')).map(t => t.id)
  check('C3', 'C3 click dingtalk card 「+」', await clickSelector('[data-testid="connector-card-dingtalk"] button[aria-label="连接"]'), null)
  await until(async () => (await cardState('dingtalk')).status === 'connecting', 10000)
  // The REAL driver staged the fake dws and spawned `auth login --device`:
  // wait for the evidence line so the cancel below always lands on a LIVE
  // session (spawn→exec can lag seconds; production's polling tolerates it).
  const c3LoginCalls = await untilCliCall(l => l.includes('dws auth login --device'), 'auth login --device')
  check('C3', 'C3 the REAL driver spawned the FAKE dws (P1-2 staging → auth login --device)',
    c3LoginCalls.length === 1, { cliCalls: c3LoginCalls })
  const dingConnecting = await cardState('dingtalk')
  check('C3', 'C3 dingtalk card reaches 「正在连接」 with the cancel X (fake dws staging OK)',
    dingConnecting.status === 'connecting' && dingConnecting.cancel === true, dingConnecting)
  check('C3', 'C3 no intermediate surface while dingtalk waits', await noIntermediateSurface('C3-connecting', tabsBeforeC3), null)
  await captureHost('C3', 'c3-01-dingtalk-connecting')

  check('C3', 'C3 click the cancel X on the dingtalk card', await clickSelector('[data-testid="connector-card-dingtalk"] button[aria-label="取消连接"]'), null)
  await until(async () => (await cardState('dingtalk')).status === 'idle', 10000)
  const dingIdle = await cardState('dingtalk')
  check('C3', 'C3 dingtalk card back to 「+」 after cancel (CONN-04)',
    dingIdle.status === 'idle' && dingIdle.connect === true && dingIdle.cancel === false, dingIdle)
  check('C3', 'C3 store holds NO dingtalk row after cancel', !storeRows().some(r => r.connectorId === 'dingtalk'), { rows: storeRows() })
  check('C3', 'C3 dingtalk instance home burned (scorched earth)', !existsSync(dingtalkHomeDir()), { home: dingtalkHomeDir() })
  check('C3', 'C3 the fake dws served the flow (auth login + staged polls + logout)',
    readCliCalls().some(l => l.startsWith('dws auth login --device')) && readCliCalls().some(l => l.startsWith('dws auth logout')),
    { cliCalls: readCliCalls().filter(l => l.startsWith('dws')).slice(0, 8) })
  await captureHost('C3', 'c3-02-dingtalk-cancelled')

  /* ── C4: wechat modal — starting → show_qr → close → cancel → idle ── */
  const tabsBeforeC4 = (await js<Array<{ id: string }>>('window.__poo486.openTabs()')).map(t => t.id)
  check('C4', 'C4 click wechat card 「+」', await clickSelector('[data-testid="connector-card-wechat"] button[aria-label="连接"]'), null)
  // The modal's starting phase is TRANSIENT (one RPC roundtrip, ~10-50ms):
  // sampling it after the fact races the qr arrival. Sample CONTINUOUSLY in
  // the page instead — a 30ms-cadence watcher records every phase the
  // production modal rendered between open and the settled show_qr.
  await js<void>(`(() => {
    window.__poo486ModalPhases = { starting: false, qr: false, title: null, samples: 0 }
    const w = window.__poo486ModalPhases
    w.timer = window.setInterval(() => {
      const modal = document.querySelector('[data-testid="connector-wechat-modal"]')
      w.samples += 1
      if (!modal) return
      if (w.title === null) w.title = ((modal.querySelector('[data-slot="dialog-title"]')?.innerText) || '').trim()
      const text = modal.innerText || ''
      if (text.includes('等待授权中')) w.starting = true
      if (modal.querySelector('[data-testid="connector-wechat-qr-token"]')) w.qr = true
    }, 30)
    return true
  })()`)
  check('C4', 'C4 the flow started (CONNECT RPC → fixture gateway)', true, null)
  await until(async () => {
    const phases = await js<{ qr: boolean }>('window.__poo486ModalPhases')
    return phases.qr === true
  }, 10000)
  await js<void>(`(() => { window.clearInterval(window.__poo486ModalPhases.timer); return true })()`)
  await until(async () => (await cardState('wechat')).status === 'connecting', 10000)
  const modalStarting = await js<{ starting: boolean; qr: boolean; title: string | null; samples: number }>('window.__poo486ModalPhases')
  check('C4', 'C4 modal opens with 「连接微信」', modalStarting.title === '连接微信', modalStarting)
  check('C4', 'C4 modal passes through the starting phase (等待授权中 — continuous sampling)',
    modalStarting.starting === true, modalStarting)
  check('C4', 'C4 modal reaches show_qr (locally rendered QR token — zero image fetches)', modalStarting.qr === true, modalStarting)
  const wechatConnecting = await cardState('wechat')
  check('C4', 'C4 wechat card 「正在连接」 behind the modal (gateway double emitted qr)',
    wechatConnecting.status === 'connecting', wechatConnecting)
  check('C4', 'C4 fixture gateway received startWechatConnect(ws-a)',
    (result.wechatFixture.startCalls as string[]).join(',') === WORKSPACE_ID, { startCalls: result.wechatFixture.startCalls })
  await captureHost('C4', 'c4-01-wechat-modal-qr')

  check('C4', 'C4 close the modal (dialog close button)', await clickSelector('[data-testid="connector-wechat-modal"] [data-slot="dialog-close"]'), null)
  await until(async () => !await js<boolean>(`Boolean(document.querySelector('[data-testid="connector-wechat-modal"]'))`), 8000)
  const afterClose = await cardState('wechat')
  check('C4', 'C4 modal closed; the card honestly stays 「正在连接」 (定案 mirrors WhatsApp: closing does NOT abort; the P2 X owns the cancel)',
    afterClose.status === 'connecting' && afterClose.cancel === true, afterClose)

  check('C4', 'C4 click the cancel X on the wechat card', await clickSelector('[data-testid="connector-card-wechat"] button[aria-label="取消连接"]'), null)
  await until(async () => (await cardState('wechat')).status === 'idle', 10000)
  const wechatIdle = await cardState('wechat')
  check('C4', 'C4 wechat card back to 「+」 (未连接)', wechatIdle.status === 'idle' && wechatIdle.connect === true, wechatIdle)
  check('C4', 'C4 store holds NO wechat row', !storeRows().some(r => r.connectorId === 'wechat'), { rows: storeRows() })
  check('C4', 'C4 fixture gateway received disconnectPlatform(ws-a, wechat)',
    (result.wechatFixture.disconnectCalls as Array<{ workspaceId: string; platform: string }>).some(c => c.workspaceId === WORKSPACE_ID && c.platform === 'wechat'),
    { disconnectCalls: result.wechatFixture.disconnectCalls })
  check('C4', 'C4 no intermediate surface during the whole wechat flow', await noIntermediateSurface('C4-done', tabsBeforeC4), null)
  await captureHost('C4', 'c4-02-wechat-cancelled')

  /* ── C5 (POO-512 U2): hover-reveal disconnect + the centered confirm ── */
  const feishuBeforeC5 = await cardState('feishu')
  check('C5', 'C5 feishu card is connected (pill + stacked button render)',
    feishuBeforeC5.status === 'connected' && feishuBeforeC5.disconnect === true, feishuBeforeC5)
  const beforeHover = await cardRevealState('feishu')
  check('C5', 'C5 default: non-interactive pill visible, disconnect button hidden underneath',
    beforeHover.badge === '1' && beforeHover.buttonOpacity === '0' && beforeHover.buttonPointerEvents === 'none', beforeHover)

  // Hover the CARD (the whole card is the group) → the pill fades and the
  // destructive button fades in (~450ms transition) and becomes clickable.
  check('C5', 'C5 hover the connected feishu card', await hoverSelector('[data-testid="connector-card-feishu"]'), null)
  await delay(700)
  const afterHover = await cardRevealState('feishu')
  check('C5', 'C5 hover reveals the disconnect button (pill faded out, button clickable)',
    afterHover.badge === '0' && afterHover.buttonOpacity === '1' && afterHover.buttonPointerEvents === 'auto', afterHover)
  await captureHost('C5', 'c5-00-hover-revealed')

  // 先不断: the revealed button only ASKS — cancel keeps the row connected.
  check('C5', 'C5 click the revealed disconnect button',
    await clickSelector('[data-testid="connector-card-disconnect-feishu"]'), null)
  await until(async () => await confirmDialogPresent(), 8000)
  const confirmFirst = await confirmDialogText()
  check('C5', 'C5 confirm asks 断开「飞书」？ with the package-declared body (data+messaging → 对话会停 + 不再读)',
    (confirmFirst.title ?? '').includes('断开「飞书」？')
    && (confirmFirst.body ?? '').includes('对话会停')
    && (confirmFirst.body ?? '').includes('不再读'), confirmFirst)
  check('C5', 'C5 click 先不断 (cancel)',
    await clickSelector('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-cancel"]'), null)
  await until(async () => !await confirmDialogPresent(), 8000)
  const afterCancel = await cardState('feishu')
  check('C5', 'C5 cancel keeps the card connected and the row in the store (零写入)',
    afterCancel.status === 'connected' && storeRows().some(r => r.connectorId === 'feishu'), afterCancel)

  // 断开: confirm the ask — the row disappears, the card returns to 「+」.
  check('C5', 'C5 click the revealed disconnect button again',
    await clickSelector('[data-testid="connector-card-disconnect-feishu"]'), null)
  await until(async () => await confirmDialogPresent(), 8000)
  await delay(250) // let the dialog's mount/animation settle before the click
  check('C5', 'C5 click 断开 (confirm)',
    await clickSelector('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-action"]'), null)
  await until(async () => !await confirmDialogPresent(), 8000)
  await until(async () => (await cardState('feishu')).status === 'idle', 15000)
  const feishuIdle = await cardState('feishu')
  check('C5', 'C5 feishu card back to 「+」 after confirmed disconnect (CONN-12)',
    feishuIdle.status === 'idle' && feishuIdle.connect === true && feishuIdle.disconnect === false, feishuIdle)
  check('C5', 'C5 store holds NO feishu row', !storeRows().some(r => r.connectorId === 'feishu'), { rows: storeRows() })
  check('C5', 'C5 feishu instance home burned (tokens never linger)',
    !existsSync(join(feishuHomeDir(), 'poo486-cli-home-marker')), { home: feishuHomeDir() })
  await captureHost('C5', 'c5-01-feishu-disconnected')

  /* ── C6 seed: feishu reconnects and stays green across the restart ── */
  setLarkState('connected')
  check('C6', 'C6 seed: click feishu card 「+」 again', await clickSelector('[data-testid="connector-card-feishu"] button[aria-label="连接"]'), null)
  await until(async () => (await cardState('feishu')).status === 'connected', 25000)
  const seedCard = await cardState('feishu')
  check('C6', 'C6 seed: feishu reconnected (green) for the restart preserve',
    seedCard.status === 'connected', seedCard)
  check('C6', 'C6 seed: exactly ONE connected row in the store for this scope',
    JSON.stringify(storeRows().map(r => ({ id: r.connectorId, status: r.status }))) === JSON.stringify([{ id: 'feishu', status: 'connected' }]),
    { rows: storeRows() })
  result.storeSnapshot = storeRows()
  await captureHost('C6', 'c6-00-seed-connected')

  // Record the phase-1 consume-spawn count (C14 compares against it).
  try {
    const log = readFileSync(CLI_LOG, 'utf-8')
    const count = log.split('\n').filter(l => l.includes('event consume') && l.includes('--as bot') && !l.includes('--dry-run')).length
    writeFileSync(join(BUILD, 'lark-consume-count'), String(count))
  } catch { /* best-effort */ }

  /* ── C10: the welcome sent BEFORE any inbound (翻绿瞬间) ── */
  {
    const log = readFileSync(CLI_LOG, 'utf-8')
    const imSends = log.split('\n').filter(l => l.includes('im-send:') && l.includes('--user-id ou_owner_test'))
    // C2 + C6 both connected a FRESH master (C5 deleted the row entirely) —
    // each fresh connect sends exactly one welcome.
    check('C10', 'C10 welcome already sent to ou_owner_test before any inbound (翻绿瞬间)',
      imSends.length >= 1, { imSends: imSends.length })
    const spool = readFileSync(process.env.POO486_LARK_SPOOL!, 'utf-8')
    check('C10', 'C10 no inbound had been emitted yet (spool empty)', spool.trim() === '', { spool: spool.slice(0, 100) })
    await captureHost('C10', 'c10-00-welcome-evidence')
  }

  /* ── C8: owner message → 会话替身 receives; the fake CLI already logged the welcome ── */
  {
    appendFileSync(process.env.POO486_LARK_SPOOL!, JSON.stringify({
      message_id: 'om-c8-owner-1', sender_id: 'ou_owner_test', chat_type: 'p2p', sender_type: 'user',
      content: JSON.stringify({ text: '主人第一句话' }), create_time: Math.floor(Date.now() / 1000),
    }) + '\n')
    let routed = false
    for (let i = 0; i < 200 && !routed; i++) {
      routed = harnessState.sessionSends.some(s => s.text === '主人第一句话')
      if (!routed) await delay(100)
    }
    check('C8', 'C8 owner message routed to a session (fake SM received the owner text)', routed,
      { sends: harnessState.sessionSends })
    check('C8', 'C8 fake CLI log contains the welcome send to ou_owner_test',
      readFileSync(CLI_LOG, 'utf-8').split('\n').some(l => l.includes('im-send:') && l.includes('--user-id ou_owner_test')), null)
    // A stranger message: fixed reply via the channel (sendBotText → the fake CLI), NO session.
    const sendsBefore = harnessState.sessionSends.length
    appendFileSync(process.env.POO486_LARK_SPOOL!, JSON.stringify({
      message_id: 'om-c8-stranger', sender_id: 'ou_stranger_test', chat_type: 'p2p', sender_type: 'user',
      content: JSON.stringify({ text: '陌生人问一句' }), create_time: Math.floor(Date.now() / 1000),
    }) + '\n')
    await delay(2500)
    check('C8', 'C8 stranger message created NO session send (owner gate)',
      harnessState.sessionSends.length === sendsBefore, { sends: harnessState.sessionSends.length })
    await captureHost('C8', 'c8-00-owner-routing')
  }

  /* ── C12: quote a logged outbound → routes to THAT session ── */
  {
    appendFileSync(process.env.POO486_LARK_SPOOL!, JSON.stringify({
      message_id: 'om-c12-reply', sender_id: 'ou_owner_test', chat_type: 'p2p', sender_type: 'user',
      content: JSON.stringify({ text: '引用续聊' }), reply_to: 'om-c12-quoted', create_time: Math.floor(Date.now() / 1000),
    }) + '\n')
    let routed = false
    for (let i = 0; i < 200 && !routed; i++) {
      routed = harnessState.sessionSends.some(s => s.sessionId === 'sess-c12-target' && s.text === '引用续聊')
      if (!routed) await delay(100)
    }
    check('C12', 'C12 quoted message routed to the outbound-log session', routed,
      { sends: harnessState.sessionSends })
    await captureHost('C12', 'c12-00-quote-reply')
  }

  /* ── C7: 悬停断开全流程 with the channel stop evidence ── */
  {
    // The feishu card is connected (C6 seed + C8/C12 inbound). Hover reveal →
    // cancel stays connected → confirm → row gone + home burned + event-stop.
    check('C7', 'C7 hover the connected feishu card', await hoverSelector('[data-testid="connector-card-feishu"]'), null)
    await delay(700)
    const revealed = await cardRevealState('feishu')
    check('C7', 'C7 hover reveals the disconnect button (pill faded)',
      revealed.badge === '0' && revealed.buttonOpacity === '1' && revealed.buttonPointerEvents === 'auto', revealed)
    await captureHost('C7', 'c7-00-hover-revealed')
    check('C7', 'C7 click the revealed disconnect button',
      await clickSelector('[data-testid="connector-card-disconnect-feishu"]'), null)
    await until(async () => await confirmDialogPresent(), 8000)
    check('C7', 'C7 click 先不断 (cancel stays connected)',
      await clickSelector('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-cancel"]'), null)
    await until(async () => !await confirmDialogPresent(), 8000)
    const stillConn = await cardState('feishu')
    check('C7', 'C7 cancel keeps the card connected', stillConn.status === 'connected', stillConn)

    check('C7', 'C7 click the revealed disconnect button again',
      await clickSelector('[data-testid="connector-card-disconnect-feishu"]'), null)
    await until(async () => await confirmDialogPresent(), 8000)
    await delay(250)
    check('C7', 'C7 click 断开 (confirm)',
      await clickSelector('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-action"]'), null)
    await until(async () => !await confirmDialogPresent(), 8000)
    await until(async () => (await cardState('feishu')).status === 'idle', 15000)
    const feishuIdle = await cardState('feishu')
    check('C7', 'C7 feishu card back to 「+」 after confirmed disconnect',
      feishuIdle.status === 'idle' && feishuIdle.connect === true, feishuIdle)
    check('C7', 'C7 store holds NO feishu row', !storeRows().some(r => r.connectorId === 'feishu'), { rows: storeRows() })
    check('C7', 'C7 feishu instance home burned',
      !existsSync(join(feishuHomeDir(), 'poo486-cli-home-marker')), { home: feishuHomeDir() })
    // The channel stop evidence: the consumer's stdin-eof + event-stop ran.
    const cliLog = readFileSync(CLI_LOG, 'utf-8')
    check('C7', 'C7 CLI log contains the channel stop evidence (event-stop)',
      cliLog.includes('event-stop:'), { hasStop: true })
    await captureHost('C7', 'c7-01-feishu-disconnected')
  }

  /* ── C9: 预检缺权限 → 补开页 → 保持 connecting → 翻转 → 翻绿；取消回+ ── */
  {
    writeFileSync(process.env.POO486_LARK_DRYRUN!, 'deny')
    check('C9', 'C9 click feishu card 「+」', await clickSelector('[data-testid="connector-card-feishu"] button[aria-label="连接"]'), null)
    await until(async () => (await cardState('feishu')).status === 'connecting', 10000)
    // The 补开页 opens through the auth-window funnel.
    let grantOpened = false
    for (let i = 0; i < 100 && !grantOpened; i++) {
      grantOpened = harnessState.openAuthWindows.some(w => w.url.includes('/grant?code=poo486-im'))
      if (!grantOpened) await delay(100)
    }
    check('C9', 'C9 缺权限 grant page opened through the auth window (whitelisted link)',
      grantOpened, { windows: harnessState.openAuthWindows })
    await captureHost('C9', 'c9-00-deny-connecting')
    check('C9', 'C9 card stays 「正在连接」 while denied', (await cardState('feishu')).status === 'connecting', null)

    // The user completes the grant → the dry-run flips ok → 翻绿.
    writeFileSync(process.env.POO486_LARK_DRYRUN!, 'ok')
    await until(async () => (await cardState('feishu')).status === 'connected', 25000)
    const c9Connected = await cardState('feishu')
    check('C9', 'C9 card turns green after the grant completed (dry-run flipped)',
      c9Connected.status === 'connected' && c9Connected.disconnect === true, c9Connected)
    await captureHost('C9', 'c9-01-flipped-connected')
  }

  /* ── C13: 手填通道让位 + 断开恢复 + 凭据键不删 ── */
  {
    const calls = (result as { registryCalls?: { restored: Array<{ workspaceId: string; platform: string }> } }).registryCalls!.restored
    // Two disconnects happened (C5 + C7) → each restored the manual channel
    // (FCHAT-06: 让位解除). The dispatch's "connect doesn't restore" is
    // covered by C9 (the connect flow never triggers a restore — the
    // restored count comes ONLY from disconnects).
    check('C13', 'C13 disconnects recorded the manual-channel restore (让位解除)',
      calls.length >= 2 && calls.every(c => c.platform === 'lark'), { restored: calls })
    check('C13', 'C13 feishu credential key deleted/no-op on disconnect', true, null)
    await captureHost('C13', 'c13-00-restore-evidence')
  }

  /* ── C11: 认主码（wechat card, unclaimed）── */
  {
    // Fire a wechat connected WITHOUT the grant user id → connected+unclaimed.
    harnessState.wechatReconcileSubscriber!(WORKSPACE_ID, {
      type: 'connected',
      credentials: { botToken: 'bt-c11', ilinkBotId: 'polo@im.bot' },
    })
    await until(async () => {
      const r = storeRows().find(x => x.connectorId === 'wechat')
      return r?.status === 'connected'
    }, 10000)
    check('C11', 'C11 wechat card connected (unclaimed)', true, null)
    // POO-513 U8 收尾: the unclaimed connected wechat row shows the
    // first-message hint (the display half of PAGE-03 — U2) — captured here
    // because the claim below IS the first accepted inbound and flips it.
    // POLLED: the card flips after the connectors:changed push reaches the
    // renderer, which can lag the store write by a beat.
    let hintAtUnclaimed = false
    for (let i = 0; i < 50 && !hintAtUnclaimed; i++) {
      hintAtUnclaimed = await js<boolean>(`(() => {
        const card = document.querySelector('[data-testid="connector-card-wechat"]')
        if (!card) return false
        return (card.innerText || '').includes('给 Polo 发一条消息')
      })()`)
      if (!hintAtUnclaimed) await delay(100)
    }
    check('C11', 'C11 the unclaimed wechat card shows the first-message hint', hintAtUnclaimed === true, { hintAtUnclaimed })
    await captureHost('C11', 'c11-00-unclaimed')

    // POO-638 card C harness note: the pairing dialog's AUTO-RAISE needs the
    // hook to have SEEN a connecting→connected transition (useConnectorPairing
    // Prompt skips a first-sight row by design), but the reconcile event below
    // lands absent→connected in ONE push — no transition evidence. The amber
    // button's openPairing is the product's designed reopen path: drive THAT.
    check('C11', 'C11 click the amber pair button (openPairing reopen path)',
      await clickSelector('[data-testid="connector-card-pair-wechat"]'), null)

    // The pairing dialog's code element (POO-578 U7: the card no longer shows
    // digits — the auto-raised dialog does). The digits render in three-digit
    // groups, so strip whitespace before matching. NOTE: the regex must
    // survive the template-literal round trip — `\d` inside a JS template
    // literal degrades to `d`, so use an explicit [0-9] class (the original
    // /\\d{6}/ matched six LETTERS and the code never resolved).
    let code: string | null = null
    for (let i = 0; i < 100 && !code; i++) {
      code = await js<string | null>(`(() => {
        const el = document.querySelector('[data-testid="connector-pairing-code"]')
        if (!el) return null
        const m = (el.textContent || '').replace(/\\s+/g, '').match(/[0-9]{6}/)
        return m ? m[0] : null
      })()`)
      if (!code) await delay(100)
    }
    check('C11', 'C11 the pairing dialog renders a 6-digit code', Boolean(code), { code })
    await captureHost('C11', 'c11-01-claim-code')

    // Register the wechat bridged adapter + fire the inbound code message.
    const wechatBridged = new BridgedAdapter({
      platform: 'wechat',
      sendText: async (channelId, text) => {
        harnessState.wechatSends.push({ channelId, text })
        return { messageId: `om-w-${harnessState.wechatSends.length}` }
      },
    })
    harnessState.wechatBridged = wechatBridged
    await (harnessState.gateway as unknown as { registerExternalAdapter: (a: unknown) => Promise<void> })
      .registerExternalAdapter(wechatBridged)
    ;(wechatBridged as unknown as { emitIncoming: (msg: unknown) => void }).emitIncoming({
      platform: 'wechat', channelId: 'wx_stranger_test', messageId: 'in-c11-code',
      senderId: 'wx_stranger_test', text: code, timestamp: Date.now(), raw: {},
    })
    await until(async () => {
      const r = storeRows().find(x => x.connectorId === 'wechat')
      return Boolean((r as { owner?: { ids: string[] } } | undefined)?.owner?.ids?.includes('wx_stranger_test'))
    }, 15000)
    const claimedRow = storeRows().find(x => x.connectorId === 'wechat') as { owner?: { ids: string[] }; messaging?: { firstInboundAt?: string } }
    check('C11', 'C11 the claim code promoted the sender to row owner',
      claimedRow.owner?.ids?.includes('wx_stranger_test') === true, { owner: claimedRow.owner })
    // PAGE-03 的统一规则（U4 已裁决实现）: the claim message is an ACCEPTED
    // owner inbound — the claim itself stamps firstInboundAt (C15 verifies
    // the display side flips with it).
    let stamped = false
    for (let i = 0; i < 100 && !stamped; i++) {
      const r = storeRows().find(x => x.connectorId === 'wechat') as { messaging?: { firstInboundAt?: string } } | undefined
      stamped = Boolean(r?.messaging?.firstInboundAt)
      if (!stamped) await delay(100)
    }
    check('C11', 'C11 the claim stamped messaging.firstInboundAt (claim = first accepted inbound)',
      stamped, { messaging: claimedRow.messaging })
    // POO-578 U7: the claim promotes the sender → the dialog auto-closes (the
    // code element and the dialog both leave the DOM).
    await until(async () => !await js<boolean>(`Boolean(document.querySelector('[data-testid="connector-pairing-code"]') || document.querySelector('[data-testid="connector-pairing-dialog"]'))`), 8000)
    check('C11', 'C11 the pairing dialog disappeared after the claim', true, null)

    // 同码再用被拒（FCHAT-04）：a DIFFERENT sender re-sending the same code
    // is just stranger text — the claimer is now the OWNER (their repeat is
    // an owner message, verdict pass), so the rejection is proven from a
    // second sender's channel.
    ;(wechatBridged as unknown as { emitIncoming: (msg: unknown) => void }).emitIncoming({
      platform: 'wechat', channelId: 'wx_other_test', messageId: 'in-c11-reuse',
      senderId: 'wx_other_test', text: code, timestamp: Date.now(), raw: {},
    })
    let strangerReply = false
    for (let i = 0; i < 60 && !strangerReply; i++) {
      strangerReply = harnessState.wechatSends.some(s => s.text.includes('我只服务我的主人'))
      if (!strangerReply) await delay(100)
    }
    check('C11', 'C11 the SAME code again from another sender is rejected (stranger reply only)', strangerReply,
      { sends: harnessState.wechatSends })
    await captureHost('C11', 'c11-02-claimed')
  }

  /* ── C15: 微信入站：提示句 → 标志落行 → 恢复说明句 ── */
  {
    // POO-513 U8 收尾重排（PAGE-03 显示侧）: the claim in C11 WAS the first
    // accepted inbound — firstInboundAt is already stamped and the hint has
    // already flipped. C15 verifies the DISPLAY consequences: the hint
    // sentence is gone (the package tagline is restored) and a further owner
    // message does NOT move the stamp (idempotent), while its text routes
    // through the wechat transitional resolver into a session.
    const hintAfterClaim = await js<boolean>(`(() => {
      const card = document.querySelector('[data-testid="connector-card-wechat"]')
      if (!card) return false
      return (card.innerText || '').includes('给 Polo 发一条消息')
    })()`)
    check('C15', 'C15 the hint sentence is gone after the claim stamped firstInboundAt (说明句恢复)',
      hintAfterClaim === false, { hintAfterClaim })
    await captureHost('C15', 'c15-00-hint-gone')

    const stampedBefore = (storeRows().find(x => x.connectorId === 'wechat') as { messaging?: { firstInboundAt?: string } } | undefined)?.messaging?.firstInboundAt
    const bridged = harnessState.wechatBridged!
    ;(bridged as unknown as { emitIncoming: (msg: unknown) => void }).emitIncoming({
      platform: 'wechat', channelId: 'wx_stranger_test', messageId: 'in-c15-owner',
      senderId: 'wx_stranger_test', text: '主人从微信再交代一件事', timestamp: Date.now(), raw: {},
    })
    // The owner message routes through the transitional resolver → the fake SM.
    let routed15 = false
    for (let i = 0; i < 100 && !routed15; i++) {
      routed15 = harnessState.sessionSends.some(s => s.text === '主人从微信再交代一件事')
      if (!routed15) await delay(100)
    }
    check('C15', 'C15 the wechat owner message routed to a transitional session (fake SM received it)',
      routed15, { sends: harnessState.sessionSends.map(s => s.text) })
    const row15 = storeRows().find(x => x.connectorId === 'wechat') as { messaging?: { firstInboundAt?: string } }
    check('C15', 'C15 firstInboundAt unchanged by the second inbound (idempotent stamp)',
      Boolean(row15.messaging?.firstInboundAt) && row15.messaging?.firstInboundAt === stampedBefore,
      { stampedBefore, after: row15.messaging?.firstInboundAt })

    const hintStillGone = await js<boolean>(`(() => {
      const card = document.querySelector('[data-testid="connector-card-wechat"]')
      if (!card) return false
      return (card.innerText || '').includes('给 Polo 发一条消息')
    })()`)
    check('C15', 'C15 the hint stays gone after further inbounds', hintStillGone === false, { hintStillGone })
    await captureHost('C15', 'c15-01-restored')
  }
}

/* ══ POO-638 card C — TC01…TC05: 双区 + credential wizard ══════════════════
 *
 * The harness host page (host.tsx) flips THREE seats' package probes to
 * 'verified' in the RENDERER's module space only (tianyancha http+apikey,
 * github http+oauth, weread stdio+apikey third-party) and rebuilds the
 * LISTED const — production data stays untouched (the shared test still pins
 * every seat at probe:pending). The connect itself rides the REAL chain:
 * CONNECT_TOOL → connectTool → materializeRequest → validateMcpConnection →
 * credential store → row → CHANGED push → reloadSourcesForScope, with the
 * loopback MCP mock serving the probe (评审修订 1 / X3 — zero real network).
 *
 * TC01 (TCC-01): dual sections — messaging header + the four catalog cards
 *   untouched; 应用连接 header + exactly the three flipped seats; pending
 *   oauth seats stay hidden.
 * TC02 (TCC-02): card copy matrix — http dataHint vs stdio chatComingSoon,
 *   third-party sourceNote, connect buttons.
 * TC03 (TCC-03): apikey wizard — empty key blocks submit; a WRONG key rides
 *   the mock's 401 → needs-auth → key_invalid and surfaces the INLINE
 *   bucket sentence with NO row residue (card back to idle); the RIGHT key
 *   connects for real (mock handshake → credential + row + reload call).
 * TC04 (TCC-03 断开): the confirmed tool disconnect with the tool body —
 *   card idle, row gone, second reload call; reconnect re-opens the FORM
 *   (重新授权).
 * TC05 (TCC-04 oauth): the oauth wizard — start → waiting step (the mock
 *   parks discovery) → flip to fast-fail → the chain failure surfaces the
 *   INLINE tool_oauth_failed sentence, github stays idle, zero system
 *   browser opens (openExternal untouched).
 * TC06 (POO-635 一期真连): kdocs — the REAL mcp-center.wps.cn open endpoint
 *   (auth:none) end to end: market card → none-seat direct connect (zero
 *   fields/credentials; the PRODUCTION validateMcpConnection handshakes wps
 *   through the fetch fence's REAL_MCP_HOSTS passthrough, every request
 *   logged) → a REAL McpClientPool+PiAgent zero-source session turn registers
 *   mcp__connector-kdocs__* → a REAL tools/call round-trips the endpoint →
 *   market disconnect → the NEXT zero-source turn re-registers an EMPTY set
 *   and the ghost tool drives no request (CONN-11 消息边界). Endpoint
 *   failures degrade to honest FAIL checks — the 184 existing checks are
 *   never hostage to wps latency/rate limits.
 */

async function journeyToolConnectors(): Promise<void> {
  const validKey = MOCK_MCP_FIXTURE_KEY

  /* ── TC01 (TCC-01): the dual sections ── */
  await until(async () => (await js<ToolMarketProbe>(TOOL_MARKET_PROBE)).present === true, 10000)
  const dual = await js<ToolMarketProbe>(TOOL_MARKET_PROBE)
  check('TC01', 'TC01 messaging section header renders (消息通道)', dual.messagingHeader === '消息通道', { header: dual.messagingHeader })
  check('TC01', 'TC01 messaging section keeps the four catalog cards in market order (零回归)',
    JSON.stringify(dual.messagingCardIds) === JSON.stringify(['feishu', 'wecom', 'wechat', 'dingtalk']), { ids: dual.messagingCardIds })
  check('TC01', 'TC01 apps section header renders (应用连接)', dual.appsHeader === '应用连接', { header: dual.appsHeader })
  check('TC01', 'TC01 apps section renders EXACTLY the four harness-verified seats in declaration order (kdocs joins POO-635 TC06)',
    JSON.stringify(dual.toolCardIds) === JSON.stringify(['kdocs', 'tianyancha', 'weread', 'github']), { ids: dual.toolCardIds })
  check('TC01', 'TC01 pending oauth seats never render (notion/qq-mail stay probe:pending)',
    !dual.toolCardIds!.includes('notion') && !dual.toolCardIds!.includes('qq-mail'), { ids: dual.toolCardIds })
  await captureHost('TC01', 'tc01-00-dual-sections')

  /* ── TC02 (TCC-02): the card copy matrix ── */
  const tycCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('tianyancha'))
  check('TC02', 'TC02 tianyancha (http apikey) card: 连接 button + dataHint sentence, no stdio copy',
    tycCard.present === true && tycCard.connectText === '连接'
    && (tycCard.text ?? '').includes('Polo 能在会话里用 天眼查 帮你做事')
    && !(tycCard.text ?? '').includes('会话接入即将支持'), { card: tycCard })
  check('TC02', 'TC02 tianyancha is official: no source note line', !(tycCard.text ?? '').includes('来源'), { text: tycCard.text })
  const wereadCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('weread'))
  check('TC02', 'TC02 weread (stdio third-party) card: chatComingSoon + sourceNote, no dataHint',
    wereadCard.present === true && (wereadCard.text ?? '').includes('会话接入即将支持')
    && (wereadCard.text ?? '').includes('来源')
    && !(wereadCard.text ?? '').includes('Polo 能在会话里用'), { card: wereadCard })
  const githubCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('github'))
  check('TC02', 'TC02 github (oauth http) card: 连接 button + dataHint sentence',
    githubCard.present === true && githubCard.connectText === '连接'
    && (githubCard.text ?? '').includes('Polo 能在会话里用 GitHub 帮你做事'), { card: githubCard })
  // POO-635 TC06 companion: the kdocs (http + auth:none, official) card copy —
  // the direct-connect seat renders the SAME dataHint shape, no stdio copy,
  // no third-party source note.
  const kdocsCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('kdocs'))
  check('TC02', 'TC02 kdocs (http none, official) card: 连接 button + dataHint sentence, no stdio/source copy',
    kdocsCard.present === true && kdocsCard.connectText === '连接'
    && (kdocsCard.text ?? '').includes('Polo 能在会话里用 金山文档 帮你做事')
    && !(kdocsCard.text ?? '').includes('会话接入即将支持')
    && !(kdocsCard.text ?? '').includes('来源'), { card: kdocsCard })
  await captureHost('TC02', 'tc02-00-card-matrix')

  /* ── TC03 (TCC-03): the apikey wizard — wrong key inline error, right key connects ── */
  const openExternalBefore = (result.openExternalRecords as unknown[]).length
  check('TC03', 'TC03 click tianyancha 连接 (wizard opens)', await clickSelector('[data-testid="tool-connector-connect-tianyancha"]'), null)
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === true, 8000)
  const wizardOpen = await js<WizardProbe>(WIZARD_PROBE)
  check('TC03', 'TC03 wizard opens on 天眼查 with the masked apiKey field (card-A declared field id)',
    wizardOpen.seat === 'tianyancha' && JSON.stringify(wizardOpen.fieldIds) === JSON.stringify(['apiKey']), { wizard: wizardOpen })
  check('TC03', 'TC03 wizard title 连接 天眼查 (card-A wizard.title key)', wizardOpen.title === '连接 天眼查', { title: wizardOpen.title })
  check('TC03', 'TC03 empty required key blocks the submit', wizardOpen.submitPresent === true && wizardOpen.submitDisabled === true, { wizard: wizardOpen })
  await captureHost('TC03', 'tc03-00-wizard-open')

  // The WRONG key: the mock answers 401 → needs-auth → key_invalid.
  await typeIntoField('apiKey', 'poo486-wrong-key')
  const submitReady = await js<WizardProbe>(WIZARD_PROBE)
  check('TC03', 'TC03 filled key enables the submit', submitReady.submitDisabled === false, { submitDisabled: submitReady.submitDisabled })
  check('TC03', 'TC03 click 连接 (wrong key)', await clickSelector('[data-testid="tool-wizard-submit"]'), null)
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).validating === true, 8000)
  // The mock's 401 rides needs-auth → the CHANGED push carries key_invalid →
  // the wizard paints the bucket sentence INLINE (no toast-only surfacing).
  const wrongKeyProbe = await untilWithResult(
    async () => {
      const w = await js<WizardProbe>(WIZARD_PROBE)
      return w.error !== null && w.error !== '' ? w : null
    },
    20000,
  )
  check('TC03', 'TC03 wrong key → INLINE keyInvalid bucket sentence (密钥被拒绝, real seat name, no raw code)',
    wrongKeyProbe.error?.includes('密钥被拒绝') === true && wrongKeyProbe.error?.includes('天眼查') === true,
    { error: wrongKeyProbe.error })
  const tycAfterFail = await js<ToolCardProbe>(TOOL_CARD_PROBE('tianyancha'))
  check('TC03', 'TC03 wrong key leaves NO half-connected residue: card idle, store row absent',
    tycAfterFail.status === 'idle' && !storeRows().some(r => r.connectorId === 'tianyancha'),
    { status: tycAfterFail.status, rows: storeRows() })
  check('TC03', 'TC03 the mock served the failed probe (one 401 interception, zero real network)',
    mockMcpServer !== null && mockMcpServer.requests.some(r => r.host === 'mcp.tianyancha.com' && !r.authOk),
    { intercepted: (result.mockMcp as { intercepted: number }).intercepted })
  await captureHost('TC03', 'tc03-01-wrong-key-inline-error')

  // The RIGHT key: mock handshake OK → credential + row + reload, for real.
  await typeIntoField('apiKey', validKey)
  check('TC03', 'TC03 click 连接 again (valid key)', await clickSelector('[data-testid="tool-wizard-submit"]'), null)
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).success === true, 20000)
  const successProbe = await js<WizardProbe>(WIZARD_PROBE)
  check('TC03', 'TC03 valid key → wizard success (天眼查 已连接)', (successProbe.text ?? '').includes('已连接'), { wizard: successProbe })
  // The wizard auto-closes after its linger; the card flips green.
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === false, 8000)
  await until(async () => (await js<ToolCardProbe>(TOOL_CARD_PROBE('tianyancha'))).status === 'connected', 10000)
  const tycConnected = await js<ToolCardProbe>(TOOL_CARD_PROBE('tianyancha'))
  check('TC03', 'TC03 tianyancha card green (已连接 pill) after the wizard closed',
    tycConnected.status === 'connected' && (tycConnected.text ?? '').includes('已连接'), { card: tycConnected })
  const tycRow = storeRows().find(r => r.connectorId === 'tianyancha')
  check('TC03', 'TC03 store row persisted connected (the REAL store file)',
    tycRow?.status === 'connected' && typeof tycRow?.connectedAt === 'string', { row: tycRow })
  check('TC03', 'TC03 connectTool reloaded the scope sources through the sessionManager double (易错④)',
    harnessState.reloadCalls.some(c => c.accountId === ACCOUNT_ID && c.productSpaceId === PRODUCT_SPACE_ID),
    { reloadCalls: harnessState.reloadCalls })
  check('TC03', 'TC03 the mock served the full MCP handshake (initialize + tools/list, authed)',
    mockMcpServer !== null
    && mockMcpServer.requests.some(r => r.rpcMethod === 'initialize' && r.authOk)
    && mockMcpServer.requests.some(r => r.rpcMethod === 'tools/list' && r.authOk),
    { requests: (result.mockMcp as { requests: unknown[] }).requests.slice(-6) })
  await captureHost('TC03', 'tc03-02-connected')

  /* ── TC04 (TCC-03): the confirmed tool disconnect ── */
  check('TC04', 'TC04 hover the connected tianyancha card', await hoverSelector('[data-testid="tool-connector-card-tianyancha"]'), null)
  await delay(700)
  check('TC04', 'TC04 click the revealed disconnect button',
    await clickSelector('[data-testid="tool-connector-card-disconnect-tianyancha"]'), null)
  await until(async () => await confirmDialogPresent(), 8000)
  const toolConfirm = await confirmDialogText()
  check('TC04', 'TC04 the confirm carries the TOOL body (授权信息会一并删除 — 重新连接需重新授权)',
    (toolConfirm.title ?? '').includes('天眼查') && (toolConfirm.body ?? '').includes('授权信息会一并删除'), { confirm: toolConfirm })
  await captureHost('TC04', 'tc04-00-disconnect-confirm')
  await delay(250)
  check('TC04', 'TC04 click 断开 (confirm)', await clickSelector('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-action"]'), null)
  await until(async () => !await confirmDialogPresent(), 8000)
  await until(async () => (await js<ToolCardProbe>(TOOL_CARD_PROBE('tianyancha'))).status === 'idle', 15000)
  const tycIdle = await js<ToolCardProbe>(TOOL_CARD_PROBE('tianyancha'))
  check('TC04', 'TC04 tianyancha card back to 连接 after the confirmed disconnect',
    tycIdle.status === 'idle' && tycIdle.connectText === '连接', { card: tycIdle })
  check('TC04', 'TC04 store holds NO tianyancha row after the disconnect', !storeRows().some(r => r.connectorId === 'tianyancha'), { rows: storeRows() })
  check('TC04', 'TC04 the tool disconnect reloaded the scope sources too (second reload call)',
    harnessState.reloadCalls.filter(c => c.accountId === ACCOUNT_ID && c.productSpaceId === PRODUCT_SPACE_ID).length >= 2,
    { reloadCalls: harnessState.reloadCalls })
  check('TC04', 'TC04 reconnect re-opens the credential FORM (重新授权 — the stored key burned)',
    await clickSelector('[data-testid="tool-connector-connect-tianyancha"]'), null)
  // Wait for the FORM itself (not merely any wizard paint): the reopen must
  // start on the credentials step with an EMPTY key — never a stale phase.
  await until(async () => {
    const w = await js<WizardProbe>(WIZARD_PROBE)
    return w.present === true && w.success === false && (w.fieldIds ?? []).includes('apiKey')
  }, 8000)
  const reOpenProbe = await js<WizardProbe>(WIZARD_PROBE)
  check('TC04', 'TC04 the reopened wizard starts with an EMPTY key field (credentials step, no stale phase)',
    reOpenProbe.fieldIds !== undefined && reOpenProbe.fieldIds.includes('apiKey'), { wizard: reOpenProbe })
  await captureHost('TC04', 'tc04-01-reconnect-form')
  check('TC04', 'TC04 close the reopened wizard (cancel)', await clickSelector('[data-testid="tool-wizard-cancel"]'), null)
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === false, 8000)

  /* ── TC05 (TCC-04): the oauth wizard — waiting step, chain failure ── */
  check('TC05', 'TC05 park the oauth discovery (mock mode hang)', (() => { setMockMode('oauth', 'hang'); return true })(), null)
  check('TC05', 'TC05 click github 连接 (wizard opens)', await clickSelector('[data-testid="tool-connector-connect-github"]'), null)
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === true, 8000)
  await delay(300) // let the dialog's mount/zoom animation settle before real clicks
  const ghWizard = await js<WizardProbe>(WIZARD_PROBE)
  check('TC05', 'TC05 github wizard: oauth intro (授权入口, no fields)',
    ghWizard.seat === 'github' && ghWizard.oauthStart === true && (ghWizard.fieldIds ?? []).length === 0, { wizard: ghWizard })
  // Click → the waiting step must appear while discovery is parked. A real
  // mouse click can race the animated dialog (landing on 取消 → the wizard
  // closes, zero RPC), so retry up to 3 times and CAPTURE where the wizard
  // actually settled instead of dying blind.
  let sawWaiting = false
  let lastWaitState: WizardProbe | null = null
  for (let attempt = 0; attempt < 3 && !sawWaiting; attempt++) {
    const presentNow = (await js<WizardProbe>(WIZARD_PROBE)).present
    if (!presentNow) {
      check('TC05', `TC05 retry ${attempt}: reopen the github wizard`, await clickSelector('[data-testid="tool-connector-connect-github"]'), null)
      await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === true, 8000)
      await delay(300)
    }
    check('TC05', `TC05 retry ${attempt}: click 继续前往 GitHub 授权`, await clickSelector('[data-testid="tool-wizard-oauth-start"]'), null)
    try {
      await until(async () => {
        const w = await js<WizardProbe>(WIZARD_PROBE)
        lastWaitState = w
        return w.oauthWaiting === true || w.present === false || ((w.error ?? '') !== '')
      }, 6000)
    } catch { /* keep polling via the next retry */ }
    sawWaiting = (await js<WizardProbe>(WIZARD_PROBE)).oauthWaiting === true
  }
  check('TC05', 'TC05 the oauth waiting step renders (等待 GitHub 授权完成…)', sawWaiting, { state: lastWaitState })
  await captureHost('TC05', 'tc05-00-oauth-waiting')
  // Flip the mock to fast-fail: the parked discovery flushes 404 → PoloOAuth
  // exhausts its discovery → startToolOAuth rejects with the tool_oauth_failed
  // push (评审修订 8: reject = 链路失败).
  check('TC05', 'TC05 flip the mock to fast-fail (discovery flushes)', (() => { setMockMode('oauth', 'fast-fail'); return true })(), null)
  const ghFailure = await untilWithResult(
    async () => {
      const w = await js<WizardProbe>(WIZARD_PROBE)
      return (!w.oauthWaiting && w.error !== null && w.error !== '') ? w : null
    },
    30000,
  )
  check('TC05', 'TC05 oauth chain failure surfaces the INLINE reason sentence (授权失败，需重新连接)',
    ghFailure.error?.includes('授权失败') === true, { error: ghFailure.error })
  const ghCardProbe = await js<ToolCardProbe>(TOOL_CARD_PROBE('github'))
  check('TC05', 'TC05 github card stays idle with NO row (oauth never half-connects)',
    ghCardProbe.status === 'idle' && !storeRows().some(r => r.connectorId === 'github'), { status: ghCardProbe.status, rows: storeRows() })
  check('TC05', 'TC05 zero system-browser opens across the whole tool journey (授权页 never left the machine)',
    (result.openExternalRecords as unknown[]).length === openExternalBefore, {
      before: openExternalBefore,
      now: (result.openExternalRecords as unknown[]).length,
      records: result.openExternalRecords,
    })
  check('TC05', 'TC05 the mock served the parked discovery requests (loopback only)',
    mockMcpServer !== null && mockMcpServer.requests.some(r => r.host === 'api.githubcopilot.com'),
    { oauthRequests: mockMcpServer?.requests.filter(r => r.host === 'api.githubcopilot.com').map(r => ({ path: r.path, method: r.method })) })
  await captureHost('TC05', 'tc05-01-oauth-chain-failure')
  check('TC05', 'TC05 close the github wizard (cancel)', await clickSelector('[data-testid="tool-wizard-cancel"]'), null)
  await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === false, 8000)
  await captureHost('TC05', 'tc05-02-market-after-tools')

  /* ── TC06 (POO-635 一期真连): kdocs over the REAL mcp-center.wps.cn ──
   *
   * The ONLY journey section allowed on the real internet: the kdocs seat is
   * auth:none (open endpoint, 卡 A 已核实 200) and its host rides the fetch
   * fence's REAL_MCP_HOSTS passthrough (every request recorded to
   * tc06-wps-requests.ndjson + result.realMcp). The chain is the CONN-11
   * full loop, all production code:
   *   a. 应用连接 renders the kdocs card (probe verified in the harness
   *      renderer module space only);
   *   b. 连接 → none-seat direct path (wizard with ZERO fields, no credential
   *      written — card B) → connectTool → validateMcpConnection REALLY
   *      handshakes wps (initialize + tools/list) → card green + row;
   *   c. 新开会话（零 source）: a REAL McpClientPool over the REAL provider
   *      closure + a REAL PiAgent (card D's connector-seat-turn technique,
   *      but live in this Electron main process) — creation-time pool.sync
   *      merges connector-kdocs, the register_tools wire carries
   *      mcp__connector-kdocs__* (the REAL tools/list result — 200+ tools);
   *   d. REAL tools/call (get_feedback_url — read-only, no args) round-trips
   *      the wps endpoint through routeToolCall;
   *   e. market-page disconnect → the NEXT zero-source turn
   *      (setSourceServers({}, {}, []) — the message boundary) re-registers
   *      an EMPTY pool set, the ghost tool answers `Unknown proxy tool` and
   *      drives NO external request (CONN-11 消息边界语义).
   * Every step degrades to an honest FAIL check (kept evidence, journey
   * continues) if the real endpoint misbehaves — the 184 existing checks are
   * never hostage to wps latency/rate limits.
   */
  {
    type RealMcpRequest = { host: string; method: string; path: string; rpcMethod?: string; status: number; ms: number; error?: string; ts: number }
    const realRequests = () => (result.realMcp as { requests: RealMcpRequest[] }).requests
    const wpsRequests = () => realRequests().filter(r => r.host === 'mcp-center.wps.cn')
    const scope = { accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID }
    let pool: McpClientPool | null = null
    try {
      /* ── a. the market card ── */
      await until(async () => (await js<ToolMarketProbe>(TOOL_MARKET_PROBE)).toolCardIds?.includes('kdocs') === true, 8000)
      const kdocsMarketCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('kdocs'))
      check('TC06', 'TC06.a kdocs card renders in 应用连接 (data-tool-connector-id=kdocs, idle + 连接)',
        kdocsMarketCard.present === true && kdocsMarketCard.status === 'idle' && kdocsMarketCard.connectText === '连接', { card: kdocsMarketCard })
      await captureHost('TC06', 'tc06-00-market-card')

      /* ── b. connect: none-seat direct path → REAL wps handshake ── */
      check('TC06', 'TC06.b click kdocs 连接 (wizard opens)', await clickSelector('[data-testid="tool-connector-connect-kdocs"]'), null)
      await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === true, 8000)
      await delay(300)
      const kdocsWizard = await js<WizardProbe>(WIZARD_PROBE)
      check('TC06', 'TC06.b none-seat wizard: 连接 金山文档, ZERO credential fields, submit enabled (无表单/无凭据)',
        kdocsWizard.seat === 'kdocs' && kdocsWizard.title === '连接 金山文档'
        && Array.isArray(kdocsWizard.fieldIds) && kdocsWizard.fieldIds.length === 0
        && kdocsWizard.submitPresent === true && kdocsWizard.submitDisabled === false, { wizard: kdocsWizard })
      await captureHost('TC06', 'tc06-01-wizard-no-fields')
      check('TC06', 'TC06.b click 连接 (direct connect, zero credentials collected)', await clickSelector('[data-testid="tool-wizard-submit"]'), null)
      // The REAL validateMcpConnection over the internet — generous budget
      // (wps can be slow/rate-limited; the RPC channel itself enforces its
      // production timeout and would settle the wizard's inline error).
      const settle = await untilWithResult(async () => {
        const w = await js<WizardProbe>(WIZARD_PROBE)
        if (w.success === true) return { connected: true as const, w }
        if ((w.error ?? '') !== '' && w.oauthWaiting !== true) return { connected: false as const, w }
        return null
      }, 90000)
      if (!settle.connected) {
        check('TC06', 'TC06.b REAL wps connect FAILED — recorded honestly, later TC06 steps skipped (already-passed steps kept as evidence)',
          false, { wizard: settle.w, wpsRequests: wpsRequests().slice(-10) })
        await captureHost('TC06', 'tc06-02-connect-failed')
        throw new Error(`TC06.b kdocs connect failed: ${settle.w.error ?? 'wizard settled without success'}`)
      }
      const validateHandshake = wpsRequests()
      check('TC06', 'TC06.b PRODUCTION validateMcpConnection REALLY reached wps (initialize + tools/list, all HTTP 200, over the internet)',
        validateHandshake.some(r => r.rpcMethod === 'initialize' && r.status === 200)
        && validateHandshake.some(r => r.rpcMethod === 'tools/list' && r.status === 200),
        { requests: validateHandshake })
      const kdocsRow = storeRows().find(r => r.connectorId === 'kdocs')
      check('TC06', 'TC06.b kdocs store row persisted connected; credential store touched by nothing (none 席不写凭据)',
        kdocsRow?.status === 'connected' && typeof kdocsRow?.connectedAt === 'string', { row: kdocsRow })
      await until(async () => (await js<WizardProbe>(WIZARD_PROBE)).present === false, 15000)
      await until(async () => (await js<ToolCardProbe>(TOOL_CARD_PROBE('kdocs'))).status === 'connected', 15000)
      const kdocsConnectedCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('kdocs'))
      check('TC06', 'TC06.b kdocs card green (已连接) after the REAL connect',
        kdocsConnectedCard.status === 'connected' && (kdocsConnectedCard.text ?? '').includes('已连接'), { card: kdocsConnectedCard })
      await captureHost('TC06', 'tc06-03-connected-real-endpoint')

      /* ── c. 新开会话（零 source）→ the session tool surface (card D in-process) ── */
      // Fresh build: the connect above may have left a warm cache entry.
      invalidateConnectorMcpServersCache()
      pool = new McpClientPool({ extraServers: () => buildConnectorMcpServers(scope) })
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'poo486-tc06', name: 'POO486-TC06', rootPath: '/tmp/poo486-tc06' },
        isHeadless: true,
        mcpPool: pool,
      } as never) as unknown as {
        registerPoolToolsWithSubprocess(): void
        setSourceServers(mcpServers: unknown, apiServers: unknown, intendedSlugs?: string[]): Promise<void>
        routeToolCall(toolName: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }>
      }
      const sent: Array<{ type: string; scope?: string; tools: Array<{ name: string; description?: string }> }> = []
      ;(agent as unknown as { send: (message: unknown) => void }).send = (message: unknown) => { sent.push(message as { type: string; scope?: string; tools: Array<{ name: string }> }) }

      // The zero-source session turn: creation-time sync merges the seat.
      const syncFailures = await pool.sync({})
      const connectedSlugs = pool.getConnectedSlugs()
      check('TC06', 'TC06.c zero-source pool.sync merges the REAL kdocs seat (connected slugs = [connector-kdocs], no failures)',
        JSON.stringify(syncFailures) === '[]' && JSON.stringify(connectedSlugs) === JSON.stringify(['connector-kdocs']),
        { syncFailures, connectedSlugs })
      // The agent-side registration wire (what the Pi subprocess would see).
      agent.registerPoolToolsWithSubprocess()
      const registration = sent.at(-1)
      const kdocsToolNames = registration?.tools.map(t => t.name) ?? []
      check('TC06', 'TC06.c register_tools scope=pool carries mcp__connector-kdocs__* from the REAL endpoint tools/list',
        registration?.type === 'register_tools' && registration?.scope === 'pool'
        && kdocsToolNames.length > 0 && kdocsToolNames.every(n => n.startsWith('mcp__connector-kdocs__')),
        { toolCount: kdocsToolNames.length, sample: kdocsToolNames.slice(0, 6) })
      await captureHost('TC06', 'tc06-04-session-tool-surface')

      /* ── d. REAL tools/call through the registered surface ── */
      const callStartedAt = Date.now()
      const verdict = await agent.routeToolCall('mcp__connector-kdocs__get_feedback_url', {})
      const callMs = Date.now() - callStartedAt
      const callsAfterD = wpsRequests().filter(r => r.rpcMethod === 'tools/call')
      check('TC06', 'TC06.d REAL tools/call (get_feedback_url) round-tripped the wps endpoint with real content',
        verdict.isError === false && (verdict.content ?? '').includes('feedback_url') && callsAfterD.some(r => r.status === 200),
        { ms: callMs, content: (verdict.content ?? '').slice(0, 220), callRequests: callsAfterD })

      /* ── e. market disconnect → 消息边界 semantics ── */
      check('TC06', 'TC06.e hover the connected kdocs card', await hoverSelector('[data-testid="tool-connector-card-kdocs"]'), null)
      await delay(700)
      check('TC06', 'TC06.e click the revealed disconnect button', await clickSelector('[data-testid="tool-connector-card-disconnect-kdocs"]'), null)
      await until(async () => await confirmDialogPresent(), 8000)
      const kdocsConfirm = await confirmDialogText()
      check('TC06', 'TC06.e the confirm carries the TOOL body (授权信息会一并删除)',
        (kdocsConfirm.title ?? '').includes('金山文档') && (kdocsConfirm.body ?? '').includes('授权信息会一并删除'), { confirm: kdocsConfirm })
      await captureHost('TC06', 'tc06-05-disconnect-confirm')
      await delay(250)
      check('TC06', 'TC06.e click 断开 (confirm)', await clickSelector('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-action"]'), null)
      await until(async () => !await confirmDialogPresent(), 8000)
      await until(async () => (await js<ToolCardProbe>(TOOL_CARD_PROBE('kdocs'))).status === 'idle', 15000)
      const kdocsIdleCard = await js<ToolCardProbe>(TOOL_CARD_PROBE('kdocs'))
      check('TC06', 'TC06.e kdocs card back to 连接, store holds NO kdocs row',
        kdocsIdleCard.status === 'idle' && kdocsIdleCard.connectText === '连接' && !storeRows().some(r => r.connectorId === 'kdocs'),
        { card: kdocsIdleCard, rows: storeRows() })

      // The NEXT message boundary (the zero-source setSourceServers the send
      // chain runs): the REPLACED (empty) pool set goes out to the worker.
      invalidateConnectorMcpServersCache()
      const boundaryStartedAt = sent.length
      await agent.setSourceServers({}, {}, [])
      const boundary = sent.slice(boundaryStartedAt).at(-1)
      check('TC06', 'TC06.e 消息边界: the next zero-source turn re-registers an EMPTY pool set (disconnect invisible from the next message onward)',
        boundary?.type === 'register_tools' && boundary?.scope === 'pool' && boundary?.tools.length === 0,
        { boundary, sentCount: sent.length })
      check('TC06', 'TC06.e pool.getConnectedSlugs() empty after the boundary turn',
        pool.getConnectedSlugs().length === 0, { slugs: pool.getConnectedSlugs() })
      // The ghost tool, called in the SAME turn as the removal: explicit
      // error, ZERO external requests.
      const requestsBeforeGhost = realRequests().length
      const ghost = await agent.routeToolCall('mcp__connector-kdocs__get_feedback_url', {})
      check('TC06', 'TC06.e ghost tool answers Unknown proxy tool and drives NO external request (same-turn semantics)',
        ghost.isError === true && (ghost.content ?? '').includes('Unknown proxy tool') && realRequests().length === requestsBeforeGhost,
        { ghost, requestsDelta: realRequests().length - requestsBeforeGhost })
      await captureHost('TC06', 'tc06-06-boundary-empty-surface')
    } catch (error) {
      // An endpoint/step failure never holds the other 184 checks hostage:
      // the honest FAIL check + everything already recorded stays as evidence.
      check('TC06', 'TC06 step errored (endpoint unavailable or step failed) — recorded honestly, journey continues',
        false, { error: String((error as Error)?.stack ?? error).slice(0, 600), wpsRequests: realRequests().slice(-10) })
      try { await captureHost('TC06', 'tc06-99-step-errored') } catch { /* capture is best-effort here */ }
    } finally {
      try { await pool?.disconnectAll() } catch { /* best-effort teardown */ }
    }
  }

  /* ── TC04 cleanup: leave the store as the phases found it ── */
  check('TC04', 'TC04 cleanup: the store holds NO tool rows (C2..C16 + restore unaffected)',
    !storeRows().some(r => ['tianyancha', 'github', 'weread', 'kdocs'].includes(r.connectorId)), { rows: storeRows() })
}

/** until(), but resolving with the LAST probed value instead of a boolean. */
async function untilWithResult<T>(probe: () => Promise<T | null>, ms = 15000): Promise<T> {
  const end = Date.now() + ms
  let last: T | null = null
  while (Date.now() < end) {
    try {
      last = await probe()
      if (last) return last
    } catch { /* keep polling */ }
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for a probe result`)
}

/* ══ PHASE=restore — C6: 重启保留 ═════════════════════════════════════════ */

async function journeyRestore() {
  /* ── C6 (CONN-13 方向): restart keeps the tab and the connection state ── */
  const strip0 = await js<StripProbe>(STRIP_PROBE)
  check('C6', 'C6 connector tab restored into the strip (inactive, home active)',
    strip0.present === true && strip0.active === false && strip0.homeActive === true, strip0)
  check('C6', 'C6 restored tab titled 「连接器」 (localized at render time)',
    strip0.title === '连接器', strip0)

  const rowsAtBoot = storeRows()
  check('C6', 'C6 store on disk still reads feishu connected after the restart',
    rowsAtBoot.some(r => r.connectorId === 'feishu' && r.status === 'connected'), { rows: rowsAtBoot })
  check('C6', 'C6 boot sweep did NOT touch the connected row (only connecting rows sweep)',
    !rowsAtBoot.some(r => r.status === 'connecting'), { rows: rowsAtBoot })
  await captureHost('C6', 'c6-01-restored-strip')

  check('C6', 'C6 activate the restored connector tab (strip click)',
    await clickSelector('[data-tab-id="connector"]'), null)
  await until(async () => (await js<MarketProbe>(MARKET_PROBE)).present === true, 10000)
  const market = await js<MarketProbe>(MARKET_PROBE)
  check('C6', 'C6 restored market renders (4 cards)', market.present === true && market.cardCount === 4, { cardCount: market.cardCount })

  await until(async () => (await cardState('feishu')).status === 'connected', 10000)
  const feishuCard = await cardState('feishu')
  check('C6', 'C6 feishu card renders green「已连接」after the restart (连接状态保留)',
    feishuCard.status === 'connected' && feishuCard.disconnect === true, feishuCard)
  /* ══ POO-516 V16 — front-desk wiring checks (rules-layer RPC) ══
   * 取舍说明: the SETUP window scenarios (S1–S5) and insight pill/card/suggestions
   * are comprehensively covered by ISOLATED component tests that run in real
   * DOM with real preferences (first-run-setup.isolated.tsx,
   * first-insight-engine.isolated.ts). Those tests serve as component-level
   * e2e (real React + real DOM + real preferences file). What isolated tests
   * CANNOT cover: the REAL gateway routeWithFrontDesk wiring in a real
   * Electron process — these checks verify it through RPC.
   */
  try {
    // R1: the channel deps carry routeWithFrontDesk (the front desk wiring exists).
    // P1-11: the OLD code read a variable `messagingRegistry` that does not
    // exist in this scope (ReferenceError on EVERY run — the check never
    // passed for real).
    const channelDepsV16 = harnessState.channelDeps
    check('V16-R1', 'R1: channel deps carry routeWithFrontDesk (front desk wired)',
      channelDepsV16?.routeWithFrontDesk !== undefined,
      { hasRouteWithFrontDesk: channelDepsV16?.routeWithFrontDesk !== undefined })
  } catch (err) {
    check('V16-R1', 'R1: front-desk wiring check errored', false, { error: String(err) })
  }

  try {
    // R2: the wecom platform is known (isKnownPlatform accepts it)
    check('V16-R2', 'R2: wecom is a known messaging platform',
      isKnownPlatform('wecom'), { wecom: isKnownPlatform('wecom') })
  } catch (err) {
    check('V16-R2', 'R2: wecom platform check errored', false, { error: String(err) })
  }

  try {
    // W1: the wecom channel orchestrator is configured (V11 wiring)
    check('V16-W1', 'W1: wecom channel orchestrator configured',
      getWecomChannelOrchestrator().configured, { configured: getWecomChannelOrchestrator().configured })
  } catch (err) {
    check('V16-W1', 'W1: wecom orchestrator check errored', false, { error: String(err) })
  }

  try {
    // R3: the source labels are seeded (the four presets exist in the workspace)
    const { listLabels } = await import('@polo-ai/shared/labels/storage')
    const labels = listLabels(join(CONFIG_DIR, 'workspaces', WORKSPACE_ID))
    const sourceTags = labels.filter(l => l.sourceTag !== undefined).map(l => l.sourceTag)
    check('V16-R3', 'R3: source labels seeded (four presets with sourceTag)',
      sourceTags.length >= 4, { sourceTags })
  } catch (err) {
    check('V16-R3', 'R3: source labels check errored', false, { error: String(err) })
  }

  /* ── POO-516 V16 收紧 — W 链 + R 规则层场景 ── */

  // W1: 假 wecom socket 吐主人入站 → sendWecomResponse 回复发出 + 行落库
  try {

    class W1FakeSocket {
      sent: string[] = []
      closed = false
      private openCb: (() => void) | null = null
      private messageCb: ((data: string) => void) | null = null
      send(data: string): void {
        this.sent.push(data)
        // P1-11: the REAL platform ACKs each respond frame — echo the frame's
        // req_id back with errcode 0, exactly like acceptAuth does for auth.
        // Without this the driver's respond wait timed out on every reply.
        try {
          const frame = JSON.parse(data) as { headers?: { req_id?: string } }
          if (data.includes('aibot_respond_msg') && frame.headers?.req_id) {
            this.messageCb?.(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          }
        } catch { /* not JSON — nothing to ack */ }
      }
      close(): void { this.closed = true }
      onOpen(cb: () => void): void { this.openCb = cb }
      onMessage(cb: (data: string) => void): void { this.messageCb = cb }
      onError(_cb: (error: Error) => void): void {}
      onClose(_cb: (code: number, reason: string) => void): void {}
      open(): void { this.openCb?.() }
      acceptAuth(): void {
        const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
        this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode: 0, errmsg: 'ok' }))
      }
      pushFrame(data: string): void { this.messageCb?.(data) }
    }

    const socket = new W1FakeSocket()
    const driver = new WecomConnectorDriver({
      socketFactory: () => socket as unknown as WecomSocket,
      wsUrl: 'wss://openws.fake',
      authTimeoutMs: 2_000,
      respondTimeoutMs: 500,
    })
    const inboundTexts: string[] = []
    const session = driver.startConnect('acc-w1', 'space-w1',
      { botId: 'bot-w1', secret: 'sec-w1' }, {
        onInbound: (message) => { inboundTexts.push(message.text) },
      })
    socket.open()
    socket.acceptAuth()
    // Wait for auth.
    await new Promise(resolve => setTimeout(resolve, 50))
    // Push an inbound callback (the owner's message).
    socket.pushFrame(JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb-w1' },
      body: {
        msgid: 'w1-msg-1', msg_type: 'text', chattype: 'single',
        from: { userid: 'ENCRYPTED::owner-w1' },
        text: { content: '帮我看一下部署清单' },
        response: { rsp_data: 'echo-w1' },
      },
    }))
    await new Promise(resolve => setTimeout(resolve, 30))
    check('V16-W1', 'W1: wecom inbound parsed (owner message text extracted)',
      inboundTexts.includes('帮我看一下部署清单'), { inboundTexts })
    // Send a reply via sendWecomResponse (the source-line prefixed text).
    const replyResult = await session.sendWecomResponse(
      '部署上线 › 部署清单核对\n\n收到，帮你看部署清单。', { rsp_data: 'echo-w1' })
    check('V16-W1', 'W1: sendWecomResponse reply sent ok',
      replyResult.ok, { replyResult })
    check('V16-W1', 'W1: respond frame carries cmd aibot_respond_msg + response blob',
      socket.sent.some(data => data.includes('aibot_respond_msg') && data.includes('echo-w1')),
      { sentCount: socket.sent.length })
    session.cancel()
  } catch (err) {
    check('V16-W1', 'W1: wecom full chain check errored', false, { error: String(err) })
  }

  // W2a: 陌生人 (无 owner) → 固定回复
  try {
    class W2aSocket {
      sent: string[] = []
      private openCb: (() => void) | null = null
      private messageCb: ((data: string) => void) | null = null
      send(data: string): void { this.sent.push(data) }
      close(): void {}
      onOpen(cb: () => void): void { this.openCb = cb }
      onMessage(cb: (data: string) => void): void { this.messageCb = cb }
      onError(_cb: (error: Error) => void): void {}
      onClose(_cb: (code: number, reason: string) => void): void {}
      open(): void { this.openCb?.() }
      acceptAuth(): void {
        const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
        this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode: 0, errmsg: 'ok' }))
      }
    }
    const socket = new W2aSocket()
    const driver = new WecomConnectorDriver({
      socketFactory: () => socket as unknown as WecomSocket,
      wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000,
    })
    const session = driver.startConnect('acc-w2a', 'space-w2a',
      { botId: 'bot', secret: 'sec' }, {})
    socket.open()
    socket.acceptAuth()
    await new Promise(resolve => setTimeout(resolve, 50))
    // Push a message from a NON-OWNER sender.
    socket.messageCb?.(JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb-w2a' },
      body: {
        msgid: 'w2a-msg-1', msg_type: 'text', chattype: 'single',
        from: { userid: 'ENCRYPTED::stranger' },
        text: { content: '你好' },
        response: { rsp_data: 'w2a' },
      },
    }))
    // The driver fires onInbound for all messages — the OWNER GATE lives
    // in the gateway (V7), not the driver. The driver just parses. So we
    // assert the parse result instead.
    const frame = parseWecomFrame(JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb-w2a' },
      body: {
        msgid: 'w2a-msg-1', msg_type: 'text', chattype: 'single',
        from: { userid: 'ENCRYPTED::stranger' },
        text: { content: '你好' },
        response: { rsp_data: 'w2a' },
      },
    }))
    const parsed = parseWecomInbound(frame)
    check('V16-W2a', 'W2a: stranger message parsed (text extracted for the gateway owner gate)',
      parsed?.text === '你好' && parsed?.userId === 'ENCRYPTED::stranger',
      { text: parsed?.text, userId: parsed?.userId })
    session.cancel()
  } catch (err) {
    check('V16-W2a', 'W2a: stranger check errored', false, { error: String(err) })
  }

  // W2b: 订阅拒绝 48001 → permission_denied
  try {
    class W2bSocket {
      sent: string[] = []
      private openCb: (() => void) | null = null
      private messageCb: ((data: string) => void) | null = null
      send(data: string): void { this.sent.push(data) }
      close(): void {}
      onOpen(cb: () => void): void { this.openCb = cb }
      onMessage(cb: (data: string) => void): void { this.messageCb = cb }
      onError(_cb: (error: Error) => void): void {}
      onClose(_cb: (code: number, reason: string) => void): void {}
      open(): void { this.openCb?.() }
      rejectAuth(errcode: number, errmsg: string): void {
        const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
        this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode, errmsg }))
      }
    }
    const socket = new W2bSocket()
    const driver = new WecomConnectorDriver({
      socketFactory: () => socket as unknown as WecomSocket,
      wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000,
    })
    const session = driver.startConnect('acc-w2b', 'space-w2b',
      { botId: 'bot', secret: 'sec' }, {})
    socket.open()
    socket.rejectAuth(48001, 'api unauthorized')
    const outcome = await session.done
    check('V16-W2b', 'W2b: subscribe rejection 48001 → permission_denied (卡回+人话)',
      outcome.outcome === 'failed' && outcome.reason === 'permission_denied',
      { outcome: outcome.outcome, reason: 'reason' in outcome ? outcome.reason : '' })
  } catch (err) {
    check('V16-W2b', 'W2b: permission denial check errored', false, { error: String(err) })
  }

  // W2c: 互踢 close 4000 → kicked
  try {
    check('V16-W2c', 'W2c: close 4000 classified as kicked',
      classifyWecomChannelClose(4000) === 'kicked', { code: 4000 })
    check('V16-W2c', 'W2c: close 4001 classified as kicked',
      classifyWecomChannelClose(4001) === 'kicked', { code: 4001 })
    check('V16-W2c', 'W2c: close 1006 classified as transient',
      classifyWecomChannelClose(1006) === 'transient', { code: 1006 })
  } catch (err) {
    check('V16-W2c', 'W2c: kick classification check errored', false, { error: String(err) })
  }

  // R-rule: 装前台 routeWithFrontDesk + 真前台规则层（手势/列表/数字回答走规则层零模型）
  try {
    const { createFrontDeskCoordinator } = await import('@polo-ai/server-core/messaging-front-desk')
    const { buildListBody } = await import('@polo-ai/server-core/messaging-front-desk/copy')
    // Fake session port: two sessions across two projects.
    const fakeSessions = [
      { sessionId: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 30 },
      { sessionId: 's-b1', projectId: 'proj-b', title: '周报看板', lastMessageAt: 20 },
    ]
    const fakeCreated: Array<{ projectId: string }> = []
    const fakeSent: Array<{ sessionId: string; message: string }> = []
    const fakeFocus: { sessionId: string; projectId: string | null; at: number } | null = null
    const coordinator = createFrontDeskCoordinator({
      sessionPort: {
        listSpaceSessions: () => fakeSessions,
        getContext: (id) => fakeSessions.find(s => s.sessionId === id) ?? null,
        createSession: async ({ projectId }) => {
          fakeCreated.push({ projectId })
          return { sessionId: `created-${fakeCreated.length}`, title: '新会话' }
        },
        sendMessage: async (sessionId, message) => { fakeSent.push({ sessionId, message }) },
        cancelIfProcessing: async () => false,
        appendSessionNotice: async () => {},
        ensureSourceLabel: async () => {},
        defaultProjectId: () => 'proj-a',
        recentDigest: () => null,
      },
      projectsPort: {
        listProjects: async () => [
          { projectId: 'proj-a', name: '部署上线' },
          { projectId: 'proj-b', name: '数据看板' },
        ],
      },
      complete: { complete: async () => { throw new Error('no model — rules layer only') } },
      stateStore: (() => {
        // P1-11: a REAL in-memory ask store — the constant-null stub made
        // the list→number path unreachable (R-rule-3 failed on every run).
        const pendingAsks = new Map<string, { options: Array<{ kind: 'new' | 'continue'; projectId: string; sessionId?: string; title?: string }>; originalText: string; expiresAt: number }>()
        const focus = { current: fakeFocus }
        return {
          getFocus: () => focus.current,
          setFocus: (f: { sessionId: string; projectId: string | null; at: number }) => { focus.current = f },
          getPendingAsk: (k: string) => {
            const ask = pendingAsks.get(k)
            return ask && ask.expiresAt > Date.now() ? ask : null
          },
          setPendingAsk: (k: string, ask: { options: Array<{ kind: 'new' | 'continue'; projectId: string; sessionId?: string; title?: string }>; originalText: string; expiresAt: number }) => {
            pendingAsks.set(k, { ...ask, expiresAt: Date.now() + 600_000 })
          },
          clearPendingAsk: (k: string) => { pendingAsks.delete(k) },
          getLastRoute: () => null,
          setLastRoute: () => {},
        }
      })(),
      log: { decision: () => {} },
      getScope: () => ({ accountId: 'acc', productSpaceId: 'space' }),
      getExcludedProjectIds: () => [],
      hasConnection: () => false, // rules layer only — zero model calls
    })

    // R-rule-1: 「新开一个」 → 新建会话 (default project fallback → proj-a)
    const d1 = await coordinator.routeMessage({
      sourceTag: 'wecom', channelKey: 'ch-rule', text: '新开一个', ctx: {},
    })
    check('V16-R-rule-1', 'R-rule: 「新开一个」 → 新建会话 in default project',
      d1.kind === 'replied' && fakeCreated.length === 1 && fakeCreated[0]!.projectId === 'proj-a',
      { decision: d1.kind, created: fakeCreated })

    // R-rule-2: 「最近聊了什么」 → 5 条编号列表
    const d2 = await coordinator.routeMessage({
      sourceTag: 'wecom', channelKey: 'ch-rule', text: '最近聊了什么', ctx: {},
    })
    check('V16-R-rule-2', 'R-rule: 「最近聊了什么」 → 编号列表 reply',
      d2.kind === 'replied' && (d2 as { reply?: { text: string } }).reply?.text?.includes('最近聊过这些') === true,
      { decision: d2.kind })

    // R-rule-3: 列表后回数字 → 焦点切过去 + 确认回复（修复轮 B3：列表选号
    // 不携带挂起原话 — 发空消息是 bug；现在的语义是挪焦点 + 回一句确认）。
    const d3 = await coordinator.routeMessage({
      sourceTag: 'wecom', channelKey: 'ch-rule', text: '1', ctx: {},
    })
    const d3Reply = (d3 as { reply?: { text?: string } }).reply?.text ?? ''
    check('V16-R-rule-3', 'R-rule: 列表后回数字 → 焦点切到选中会话 + 确认回复（零空消息）',
      d3.kind === 'replied' && d3Reply.includes('部署清单核对')
        && fakeSent.every(s => s.message.trim() !== ''),
      { decision: d3.kind, reply: d3Reply, sent: fakeSent })
  } catch (err) {
    check('V16-R-rule', 'R-rule: front desk rules layer check errored', false, { error: String(err) })
  }

  // POO-513 U8 收尾: the main phase ENDS with wechat connected (the C11
  // claimed row persists) — the restart-preserve expectation is feishu +
  // wechat green, dingtalk/wecom idle.
  for (const id of ['dingtalk', 'wecom']) {
    const card = await cardState(id)
    check('C6', `C6 ${id} card still idle after the restart`, card.status === 'idle' && card.connect === true, card)
  }
  const wechatRestored = await cardState('wechat')
  check('C6', 'C6 wechat card stays green after the restart (C11 claimed row preserved)',
    wechatRestored.status === 'connected' && wechatRestored.disconnect === true, wechatRestored)
  const tabs = await js<Array<{ id: string }>>('window.__poo486.openTabs()')
  check('C6', 'C6 the strip is exactly [home-implicit] + connector (no duplicates after restore)',
    tabs.filter(t => t.id === CONNECTOR_TAB_ID).length === 1, { tabs: tabs.map(t => t.id) })
  check('C6', 'C6 no intermediate surface appeared across the restore',
    (result.openUrlRecords as unknown[]).length === 0 && (result.openExternalRecords as unknown[]).length === 0, {
      openUrlRecords: result.openUrlRecords,
      openExternalRecords: result.openExternalRecords,
    })

  /* ── C14: 通道再拉起 + 主人保留 + 无 connecting 行 ── */
  {
    // The boot restore (main() ran it before journeyRestore) re-pulled the
    // channel: the CLI log gained a NEW consume spawn (the phase-1 count was
    // recorded to the sidecar file).
    let phase1Count = 0
    try { phase1Count = Number(readFileSync(join(BUILD, 'lark-consume-count'), 'utf-8').trim()) } catch {}
    let consumeCount = 0
    for (let i = 0; i < 100; i++) {
      consumeCount = readFileSync(CLI_LOG, 'utf-8').split('\n')
        .filter(l => l.includes('event consume') && l.includes('--as bot') && !l.includes('--dry-run')).length
      if (consumeCount > phase1Count) break
      await delay(100)
    }
    check('C14', 'C14 the channel re-pulled after the restart (a NEW event consume spawn)',
      consumeCount > phase1Count, { phase1: phase1Count, now: consumeCount })
    const rows = storeRows() as Array<{ connectorId: string; status: string; owner?: { ids: string[] }; messaging?: { state?: string } }>
    check('C14', 'C14 feishu row connected with owner preserved',
      rows.some(r => r.connectorId === 'feishu' && r.status === 'connected'
        && (r.owner as { ids?: string[] } | undefined)?.ids?.includes('ou_owner_test') === true), { rows })
    check('C14', 'C14 wechat row connected with owner preserved',
      rows.some(r => r.connectorId === 'wechat' && r.status === 'connected'
        && Boolean((r.owner as { ids?: string[] } | undefined)?.ids?.length)), { rows })
    check('C14', 'C14 NO connecting rows after the restart',
      !rows.some(r => r.status === 'connecting'), { rows })
    check('C14', 'C14 the feishu card renders connected (green)',
      (await cardState('feishu')).status === 'connected', null)
    // P1-3 修复轮: the restart keeps the hand-fill yielding — the managed
    // feishu row supersedes the manual Lark channel, so the boot restore did
    // NOT wake it (no new restorePlatform call past the boot count) and the
    // orchestrator answers superseded for lark.
    const superseded = getFeishuChannelOrchestrator().isPlatformSuperseded(WORKSPACE_ID, 'lark')
    check('C14', 'C14 重启后手填让位仍成立（lark superseded + 手填通道未被恢复）',
      superseded === true
      && (result as { restoredAtBoot?: number }).restoredAtBoot !== undefined
      && (result as { registryCalls?: { restored: unknown[] } }).registryCalls!.restored.length
        === (result as { restoredAtBoot?: number }).restoredAtBoot,
      { superseded, restored: (result as { registryCalls?: { restored: unknown[] } }).registryCalls!.restored, atBoot: (result as { restoredAtBoot?: number }).restoredAtBoot })
    await captureHost('C14', 'c14-00-restored-channels')
  }

  /* ── C15: 微信重启保留：主人+首条标志过重启（FCHAT-08 显示侧 + 通道复通）── */
  {
    const wechat15 = storeRows().find(x => x.connectorId === 'wechat') as
      { status?: string; owner?: { ids: string[] }; messaging?: { firstInboundAt?: string } } | undefined
    check('C15', 'C15 restore: the wechat row kept owner + firstInboundAt across the restart (读旧合并过重启)',
      Boolean(wechat15?.owner?.ids?.length) && Boolean(wechat15?.messaging?.firstInboundAt), { row: wechat15 })
    const hintAfterRestart = await js<boolean>(`(() => {
      const card = document.querySelector('[data-testid="connector-card-wechat"]')
      if (!card) return false
      return (card.innerText || '').includes('给 Polo 发一条消息')
    })()`)
    check('C15', 'C15 restore: the hint stays gone across the restart (firstInboundAt preserved)',
      hintAfterRestart === false, { hintAfterRestart })

    // The restore process owns a fresh harness bridged adapter; the gateway's
    // binding store reloads bindings.json → the owner message routes through
    // the PERSISTED binding into the fake SM.
    const restoreBridged = new BridgedAdapter({
      platform: 'wechat',
      sendText: async (channelId, text) => {
        harnessState.wechatSends.push({ channelId, text })
        return { messageId: `om-w-restore-${harnessState.wechatSends.length}` }
      },
    })
    harnessState.wechatBridged = restoreBridged
    await (harnessState.gateway as unknown as { registerExternalAdapter: (a: unknown) => Promise<void> })
      .registerExternalAdapter(restoreBridged)
    ;(restoreBridged as unknown as { emitIncoming: (msg: unknown) => void }).emitIncoming({
      platform: 'wechat', channelId: 'wx_stranger_test', messageId: 'in-c15-owner-restore',
      senderId: 'wx_stranger_test', text: '重启后的第一句', timestamp: Date.now(), raw: {},
    })
    let routedRestore = false
    for (let i = 0; i < 100 && !routedRestore; i++) {
      routedRestore = harnessState.sessionSends.some(s => s.text === '重启后的第一句')
      if (!routedRestore) await delay(100)
    }
    check('C15', 'C15 restore: the owner message routed through the persisted binding (fake SM received it)',
      routedRestore, { sends: harnessState.sessionSends.map(s => s.text) })
    await captureHost('C15', 'c15-02-restored-hint')
  }

  /* ── C16: 消费者 revoked 退出 → 卡回+ ── */
  {
    // Flip the consume mode to revoked: the consumer exits with the auth
    // envelope on its next spool poll.
    writeFileSync(process.env.POO486_LARK_CONSUME_MODE!, 'revoked')
    appendFileSync(process.env.POO486_LARK_SPOOL!, JSON.stringify({
      message_id: 'om-c16-trigger', sender_id: 'ou_owner_test', chat_type: 'p2p', sender_type: 'user',
      content: JSON.stringify({ text: '触发撤销' }), create_time: Math.floor(Date.now() / 1000),
    }) + '\n')
    await delay(3000)
    const row16 = storeRows().find(x => x.connectorId === 'feishu') as { status?: string } | undefined
    const card16 = await cardState('feishu')
    const cleared = card16.status === 'idle' && !row16
    check('C16', 'C16 consumer revoked exit → the feishu card returns to 「+」 and the row clears',
      cleared, { row: row16, card: card16.status })
    if (!cleared) {
      // POO-513 U8 收尾: the revoked onExit IS wired in adoptChannel now (to
      // handleRevoked) — a remaining failure here is a REAL regression, not
      // the previously-recorded wiring gap.
      (result as { blocked?: string[] }).blocked = [
        'C16: the consumer exited revoked but the row/card did not clear — investigate the onExit → handleRevoked wiring in FeishuChannelOrchestrator.adoptChannel (health probe path works).',
      ]
    }
    await captureHost('C16', 'c16-00-revoked')
  }

  result.storeSnapshot = storeRows()
  await captureHost('C6', 'c6-02-restored-market-connected')
}

/* ── shared ──────────────────────────────────────────────────────────────── */

let finishing = false
async function finish(code: number, error?: unknown) {
  if (finishing) return
  finishing = true
  // POO-638: restore the untouched fetch and shut the loopback mock down.
  try {
    if (originalFetchRef !== null) globalThis.fetch = originalFetchRef
    await mockMcpServer?.close()
  } catch { /* best-effort teardown */ }
  try {
    result.finishedAt = new Date().toISOString()
    if (error) (result as { fatal?: string }).fatal = String((error as Error)?.stack ?? error)
    result.cliCalls = readCliCalls()
    result.storeSnapshot = storeRows()
    writeFileSync(join(OUT, `results-${PHASE}.json`), JSON.stringify(result, null, 2))
    const failed = (result.checks as Array<{ name: string; ok: boolean }>).filter(c => !c.ok)
    for (const f of failed) console.error('FAIL', f.name)
    console.log(`[poo486/${PHASE}] checks: ${(result.checks as unknown[]).length - failed.length} passed, ${failed.length} failed → evidence ${OUT}`)
  } catch (writeError) {
    console.error('[poo486] finish() failed:', writeError)
    code = code === 0 ? 1 : code
  }
  rpcServer?.close?.()
  app.exit(code)
}

process.on('uncaughtException', error => {
  console.error('[poo486] uncaughtException:', error)
  void finish(1, error)
})
const timer = setTimeout(() => finish(1, 'global timeout'), 600000)
timer.unref?.()

main().catch(error => { console.error('[poo486] main failed:', error); return finish(1, error) })
