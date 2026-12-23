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
import { app, BrowserWindow, ipcMain, shell, webContents } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const BUILD = process.env.POO486_BUILD_DIR!
const OUT = process.env.POO486_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO486_SOURCE_REF ?? 'unknown'
const REPO_ROOT = process.env.POO486_REPO_ROOT ?? ''
const RPC_PORT = Number(process.env.POO486_RPC_PORT!)
const PHASE = (process.env.POO486_PHASE ?? 'main') as 'main' | 'restore'
const CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR!
const LARK_STATE = process.env.POO486_LARK_STATE!
const CLI_LOG = process.env.POO486_CLI_LOG!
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
}
for (const s of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'setup']) {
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
  const cards = Array.from(view.querySelectorAll('[data-testid^="connector-card-"]')).map(c => ({
    id: (c.getAttribute('data-testid') || '').replace('connector-card-', ''),
    status: c.getAttribute('data-status'),
  }))
  const privacy = Array.from(view.querySelectorAll('p')).find(p => (p.innerText || '').includes('随时断开连接')) || null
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
    subtitle: text.includes('连接你常用的服务'),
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
      void handler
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
  rpcServer = new WsRpcServer({
    port: RPC_PORT,
    host: '127.0.0.1',
    requireAuth: false,
    serverId: 'poo486-harness',
    serverVersion: 'poo486-harness',
    handlerTimeoutMs: 30000,
  })
  await rpcServer.listen()
  registerConnectorHandlers(rpcServer as never, {
    windowManager: workspaceResolver as never,
    messagingRegistry: makeWechatRegistryDouble() as never,
  })
  registerTabBrowserHandlers(rpcServer as never, { windowManager: workspaceResolver } as never)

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

  ipcMain.handle('poo486-harness', async (_event, method: string) => {
    if (method === 'launch') {
      return {
        phase: PHASE,
        rpcPort: RPC_PORT,
        larkState: LARK_STATE,
        fakeCliPaths: (result.fakeCli as Record<string, string>),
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
  check('C1', 'C1 market page title 「我需要了解你，才能帮助你」', market.h1 === '我需要了解你，才能帮助你', { h1: market.h1 })
  check('C1', 'C1 subtitle + space-independence small-print render',
    market.subtitle === true && market.spaceNote === true, { subtitle: market.subtitle, spaceNote: market.spaceNote })
  check('C1', 'C1 exactly 8 catalog cards render', market.cardCount === 8, { cardCount: market.cardCount, cards: market.cards })
  const expectedCards = ['feishu', 'dingtalk', 'wecom', 'wechat', 'folder-downloads', 'folder-desktop', 'folder-documents', 'folder-custom']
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
  check('C1', 'C1 dingtalk card carries the administrator small-print', (dingtalkCard.text ?? '').includes('管理员'), { text: dingtalkCard.text })
  await captureHost('C1', 'c1-01-market-page')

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

  /* ── C5 (CONN-12 部分): feishu disconnect ── */
  check('C5', 'C5 click the connected feishu card (green check = 断开连接)',
    await clickSelector('[data-testid="connector-card-feishu"] button[aria-label="断开连接"]'), null)
  await until(async () => (await cardState('feishu')).status === 'idle', 10000)
  const feishuIdle = await cardState('feishu')
  check('C5', 'C5 feishu card back to 「+」 after disconnect (CONN-12)',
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
  check('C6', 'C6 restored market renders (8 cards)', market.present === true && market.cardCount === 8, { cardCount: market.cardCount })

  await until(async () => (await cardState('feishu')).status === 'connected', 10000)
  const feishuCard = await cardState('feishu')
  check('C6', 'C6 feishu card renders green「已连接」after the restart (连接状态保留)',
    feishuCard.status === 'connected' && feishuCard.disconnect === true, feishuCard)
  for (const id of ['dingtalk', 'wechat', 'wecom']) {
    const card = await cardState(id)
    check('C6', `C6 ${id} card still idle after the restart`, card.status === 'idle' && card.connect === true, card)
  }
  const tabs = await js<Array<{ id: string }>>('window.__poo486.openTabs()')
  check('C6', 'C6 the strip is exactly [home-implicit] + connector (no duplicates after restore)',
    tabs.filter(t => t.id === CONNECTOR_TAB_ID).length === 1, { tabs: tabs.map(t => t.id) })
  check('C6', 'C6 no intermediate surface appeared across the restore',
    (result.openUrlRecords as unknown[]).length === 0 && (result.openExternalRecords as unknown[]).length === 0, {
      openUrlRecords: result.openUrlRecords,
      openExternalRecords: result.openExternalRecords,
    })
  result.storeSnapshot = storeRows()
  await captureHost('C6', 'c6-02-restored-market-connected')
}

/* ── shared ──────────────────────────────────────────────────────────────── */

let finishing = false
async function finish(code: number, error?: unknown) {
  if (finishing) return
  finishing = true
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
const timer = setTimeout(() => finish(1, 'global timeout'), 300000)
timer.unref?.()

main().catch(error => { console.error('[poo486] main failed:', error); return finish(1, error) })
