/**
 * POO-226 one-click feedback + diagnostics — native Electron E2E main process.
 *
 * Drives the REAL renderer (login page → AdminLoginStep, workbench →
 * GlobalSettingsSurface → AppSettingsPage / AboutSettingsPage (its
 * DiagnosticsInfoSections carry the old diagnostics page's facts), the
 * ReportProblemDialog), the production preload, a local WsRpcServer with the
 * production core + system GUI handlers and the shipped support handlers
 * (`support:*`), the always-on diagnostic log (`initDiagEvents`) and the real
 * encrypted credential store inside a throwaway POLO_AI_CONFIG_DIR. polo-admin
 * itself is a loopback HTTP fixture owned by scripts/electron-support-report-e2e.ts,
 * steered here through `/__e2e/control` and read back through `/__e2e/reports`.
 *
 * Modes (argv[5]):
 * - `login-error` (OBS-FB-01..04): the refused sign-in leaves its error with
 *   the "报告问题" entry; the dialog previews the package (attachments,
 *   summary, optional description); an anonymous submit gets a number; a
 *   refused one keeps the draft and retries on the same button.
 * - `settings` (OBS-FB-01/05): after a successful sign-in the settings
 *   surface lists the「关于与帮助」page, its collapsed diagnostics section
 *   shows the device facts and its report entry opens the dialog as a
 *   signed-in user.
 * - `before-login-error` / `before-settings`: the same two flows against a
 *   renderer built from the baseline commit — no entry, no diagnostics page.
 *
 * Screenshots (POLO_AI_E2E_SCREENSHOT_DIR) come with a `.capture.json` receipt
 * per frame: scene identity and state are read from the visible page before and
 * after the capture, `source_ref` is the commit the renderer was built from
 * (POLO_AI_E2E_SOURCE_REF, set by the runner per side).
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import log from 'electron-log/main'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Workspace } from '@polo-ai/core/types'
import { ADMIN_TRACE_ID_PATTERN } from '@polo-ai/shared/admin'
import { registerCoreRpcHandlers } from '@polo-ai/server-core/handlers/rpc'
import { WsRpcServer } from '@polo-ai/server-core/transport'
import { registerSystemGuiHandlers } from '../../src/main/handlers/system'
import { registerShellBridge } from '../../src/main/shell-bridge'
import { registerSupportGuiHandlers } from '../../src/main/handlers/support'
import type { HandlerDeps } from '../../src/main/handlers/handler-deps'
import { initAdminClientIdentity, initDiagEvents, shutdownDiagEvents } from '../../src/main/diag-events'

const preloadPath = process.argv[2]
const rendererHtmlPath = process.argv[3]
const adminBaseUrl = process.argv[4]
const modes = ['login-error', 'settings', 'before-login-error', 'before-settings'] as const
type Mode = (typeof modes)[number]
const isMode = (value: string | undefined): value is Mode => (modes as readonly string[]).includes(value ?? '')
const mode = process.argv[5]
const screenshotDirectory = process.env.POLO_AI_E2E_SCREENSHOT_DIR
const showWindow = process.env.POLO_AI_E2E_SHOW_WINDOW === '1'
const requestedConfigDirectory = process.env.POLO_AI_CONFIG_DIR
const identifier = 'support-report-e2e'
const password = 'support-report-password'
// POO-401: no longer typed anywhere — kept only as a redaction assertion target
// (a report must never carry it).
const wrongPassword = 'support-report-wrong-password'
/** The account the admin fixture (scripts/electron-support-report-e2e.ts) issues. */
const e2eUserId = 'support-report-e2e-user'
const description = '登录时提示用户名或密码错误，但我确认密码正确。'
const retryDescription = '第二次尝试：网络不稳定。'
// Chromium locale of the E2E window (`--lang`, fresh profile). It does NOT
// select the renderer language: the renderer has no LanguageDetector and pins
// i18n to zh-Hans (apps/electron/src/renderer/main.tsx, POO-41 frozen default),
// so the page copy — and the assertions below — are zh-Hans whatever this is.
// Default zh-CN so navigator.language in the pass event matches the page.
const locale = process.env.POLO_AI_E2E_LANG?.trim() || 'zh-CN'
/** Fragments of the shipped zh-Hans copy the page must show. */
const COPY = {
  headline: '让团队的每一步',
  /** POO-401: the login card's single action (zh-Hans pinned renderer). */
  browserLogin: '浏览器授权登录',
  /** A refused sign-in is a poll 401; the error copy carries the code. */
  invalidCredentials: 'invalid_credentials',
  reportProblem: '报告问题',
  dialogTitle: '报告问题',
  preparing: '正在准备诊断信息',
  anonymous: '匿名提交——未登录或登录已过期。',
  authenticated: '将关联到当前登录账号。',
  submit: '发送报告',
  successTitle: '已提交',
  anonymousNote: '本次为匿名提交',
  kept: '报告未发出，你的描述已保留',
  /** The fixture's 429 carries `details.window: "minute"` and `retryAfter: 90`, which the dialog words as whole minutes. */
  rateLimited: '发送过于频繁，请在 2 分钟后重试',
  requestId: '请求 ID：req_e2e_429',
  retry: '重试',
  home: '首页',
  settings: '设置',
  about: '关于',
  help: '需要帮助？',
  /** POO-391: `settings.about.title` — the「关于与帮助」nav row + page title. */
  aboutAndHelp: '关于与帮助',
  reachable: '可访问',
  storeReady: '正常',
  showInFolder: '在文件夹中显示',
}
app.commandLine.appendSwitch('lang', locale)
/**
 * Commit the renderer under test was built from (set by the runner per side:
 * this tree, or the baseline worktree for the `before-*` modes). It goes into
 * every screenshot receipt as the scene's source_ref.
 */
const sourceRef = process.env.POLO_AI_E2E_SOURCE_REF?.trim()
if (screenshotDirectory && !sourceRef) {
  throw new Error('POLO_AI_E2E_SOURCE_REF is required when capturing screenshots')
}

if (!preloadPath || !rendererHtmlPath || !adminBaseUrl || !requestedConfigDirectory || !isMode(mode)) {
  throw new Error('Support report E2E runtime configuration is incomplete')
}
// The service's `host:port` without its scheme: the form the page could show
// the address in without ever writing `http`.
const serviceHostPort = new URL(adminBaseUrl).host
// The store under test must be the throwaway one, never a real shared directory.
if (process.env.POLO_AI_SHARED_CREDENTIALS_DIR) {
  throw new Error('Support report E2E refuses to run with POLO_AI_SHARED_CREDENTIALS_DIR set')
}
// Throwaway directory owned by scripts/electron-support-report-e2e.ts; never ~/.polo-ai.
const configDirectory = requestedConfigDirectory
const diagLogPath = join(configDirectory, 'logs', 'diag.log')

// Chromium storage and the main-process log of the bundled production modules
// also stay inside the throwaway directory, not in the user's Electron/Polo AI
// profile. electron-log resolves ~/Library/Logs/<app name> on macOS by default.
for (const directory of ['user-data', 'logs']) {
  mkdirSync(join(configDirectory, directory), { recursive: true })
}
app.setPath('userData', join(configDirectory, 'user-data'))
app.setPath('logs', join(configDirectory, 'logs'))
log.transports.file.resolvePathFn = () => join(configDirectory, 'logs', 'main.log')
// Production wiring (apps/electron/src/main/index.ts): the always-on
// diagnostic log with its admin-request failure observer, and the desktop
// identity on every admin request.
const diagRun = initDiagEvents()
initAdminClientIdentity()

const workspace: Workspace = {
  id: 'support-report-e2e-workspace',
  name: 'Support Report E2E',
  slug: 'support-report-e2e',
  rootPath: join(configDirectory, 'workspace'),
  createdAt: Date.now(),
}
const rpcServer = new WsRpcServer({ host: '127.0.0.1', port: 0 })
const logger = {
  info: (...args: unknown[]) => console.log(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
  debug: () => {},
}

let window: BrowserWindow | null = null
let completed = false
/** Paths the platform reveal hooks were asked to show (no real Finder/Explorer in E2E). */
const revealed: string[] = []

function safeMethodProxy(overrides: Record<string, unknown>): object {
  return new Proxy(overrides, {
    get(target, property) {
      if (typeof property === 'string' && property in target) {
        return target[property]
      }
      return () => undefined
    },
  })
}

function createHandlerDependencies(): HandlerDeps {
  const sessionManager = safeMethodProxy({
    waitForInit: async () => {},
    getWorkspaces: () => [workspace],
    getSessions: () => [],
    getUnreadSummary: () => ({ totalUnread: 0, byWorkspace: {} }),
    setupConfigWatcher: () => {},
    clearActiveViewingSession: () => {},
    getSessionPermissionModeState: async () => ({ mode: 'ask', modeVersion: 0 }),
  })
  const windowManager = safeMethodProxy({
    getWorkspaceForWindow: () => workspace.id,
    updateWindowWorkspace: () => true,
    registerWindow: () => {},
    getWindowByWebContentsId: () => window,
    getAllWindowsForWorkspace: () => (window ? [window] : []),
  })
  const browserPaneManager = safeMethodProxy({ listInstances: () => [], getInstances: () => [] })

  return {
    sessionManager,
    oauthFlowStore: safeMethodProxy({}),
    windowManager,
    browserPaneManager,
    platform: {
      appRootPath: process.cwd(),
      resourcesPath: process.cwd(),
      isPackaged: false,
      appVersion: app.getVersion(),
      isDebugMode: true,
      logger,
      systemDarkMode: () => false,
      imageProcessor: { getMetadata: async () => null, process: async () => Buffer.from('') },
      showItemInFolder: (path: string) => { revealed.push(path) },
      openPath: async (path: string) => { revealed.push(path) },
    },
  } as unknown as HandlerDeps
}

function installBootstrapIpc(): void {
  ipcMain.on('__get-web-contents-id', event => { event.returnValue = event.sender.id })
  ipcMain.on('__get-ws-port', event => { event.returnValue = rpcServer.port })
  ipcMain.on('__get-ws-token', event => { event.returnValue = '' })
  ipcMain.on('__get-workspace-id', event => { event.returnValue = workspace.id })
  ipcMain.on('__get-workspace-remote-config', event => { event.returnValue = null })
  ipcMain.handle('__dialog:showMessageBox', async () => ({ response: 0, checkboxChecked: false }))
  ipcMain.handle('__dialog:showOpenDialog', async () => ({ canceled: true, filePaths: [] }))
  ipcMain.handle('__browser:invoke', async () => null)
  // Same wiring as production (POO-300): the preload forwards the shell capabilities to the
  // main-process bridge; the shell itself is stubbed so no Finder / default app is ever opened.
  registerShellBridge({
    handle: ipcMain.handle.bind(ipcMain),
    shell: {
      showItemInFolder: () => undefined,
      openPath: async () => '',
    },
  })
}

async function waitFor(description: string, predicate: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function evaluate<T>(source: string): Promise<T> {
  if (!window) throw new Error('Support report E2E window is unavailable')
  return window.webContents.executeJavaScript(source, true) as Promise<T>
}

async function waitForSelector(selector: string): Promise<void> {
  await waitFor(selector, () => evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`))
}

async function waitForGone(selector: string): Promise<void> {
  await waitFor(`${selector} to disappear`, () => evaluate<boolean>(`!document.querySelector(${JSON.stringify(selector)})`))
}

async function textOf(selector: string): Promise<string> {
  return evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
}

async function exists(selector: string): Promise<boolean> {
  return evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
}

async function setValue(selector: string, value: string, prototype: 'HTMLInputElement' | 'HTMLTextAreaElement'): Promise<void> {
  await evaluate(`
    (() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof ${prototype})) throw new Error('Field not found');
      const setter = Object.getOwnPropertyDescriptor(${prototype}.prototype, 'value').set;
      setter.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    })()
  `)
}

async function typeTextarea(selector: string, value: string): Promise<void> {
  await setValue(selector, value, 'HTMLTextAreaElement')
}

async function click(selector: string): Promise<void> {
  await evaluate(`
    (() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLElement)) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
      element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
      element.click();
    })()
  `)
}

/** The production navigation event (lib/navigate.ts openGlobalSettings). */
async function openGlobalSettings(subpage: string | null): Promise<void> {
  await evaluate(`
    window.dispatchEvent(new CustomEvent('polo-ai-global-settings', { detail: { subpage: ${JSON.stringify(subpage)} }, bubbles: true }))
  `)
}

/** Scroll the leaf node showing `text` to the top of its scroll container. */
async function scrollIntoViewByText(text: string): Promise<void> {
  const scrolled = await evaluate<boolean>(`
    (() => {
      const nodes = [...document.querySelectorAll('[data-testid="settings-tab-surface"] *')]
        .filter(node => node.children.length === 0 && (node.textContent ?? '').trim() === ${JSON.stringify(text)})
      const node = nodes[0]
      if (!(node instanceof HTMLElement)) return false
      node.scrollIntoView({ block: 'start' })
      return true
    })()
  `)
  if (!scrolled) throw new Error(`No visible node with the text ${JSON.stringify(text)} to scroll to`)
  await new Promise(resolve => setTimeout(resolve, 300))
}

/** Fixture knobs (scripts/electron-support-report-e2e.ts). */
async function setControl(next: Record<string, string>): Promise<void> {
  const response = await fetch(`${adminBaseUrl}/__e2e/control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(next),
  })
  if (!response.ok) throw new Error(`Fixture control refused: ${response.status}`)
}

interface RecordedReport {
  authorization: 'anonymous' | 'bearer'
  poloClient: string | null
  userAgent: string | null
  traceId: string | null
  status: number
  body: {
    category?: string
    message?: string
    attachments?: Array<{ name?: string; contentType?: string; content?: string }>
    clientVersion?: string
    clientPlatform?: string
    lastFailedRequestId?: string
  }
}

async function readReports(): Promise<RecordedReport[]> {
  const response = await fetch(`${adminBaseUrl}/__e2e/reports`)
  if (!response.ok) throw new Error(`Fixture reports refused: ${response.status}`)
  const data = await response.json() as { reports: RecordedReport[] }
  return data.reports
}

/** A visible page fact: exactly one node matching the selector shows the text. */
interface VisibleCheck {
  selector: string
  text: string
}

/** Scene identity of a screenshot (the diff-summary capture contract). */
interface CaptureScene {
  object: string
  state: string
  role: string
  data: string
  /** Named entities that distinguish this scene → the node that must show them. */
  identity: Record<string, VisibleCheck>
  /** What the page must show in the captured state. */
  stateChecks: VisibleCheck[]
}

const LOGIN_PAGE = '登录页（浏览器授权登录）'
const SIGNED_OUT = '未登录用户'
const SETTINGS_SURFACE = '设置（全局设置面）'
const SIGNED_IN = '已登录用户（support-report-e2e）'
const headlineIdentity = { headline: { selector: '[data-testid="admin-login-step"] h1', text: COPY.headline } }
/** POO-401: the typed identifier is gone — the login panel identity is the action. */
const accountIdentity = { account: { selector: '[data-testid="admin-browser-login-start"]', text: COPY.browserLogin } }
const surfaceIdentity = { surface: { selector: '[data-testid="settings-tab-surface"]', text: COPY.settings } }
const dialogNode = '[data-testid="report-problem-dialog"]'
const dialogIdentity = { dialog: { selector: '[data-testid="report-problem-title"]', text: COPY.dialogTitle } }
// The receipt state renames the dialog; it is the same dialog, in its done state.
const receiptIdentity = { dialog: { selector: '[data-testid="report-problem-title"]', text: COPY.successTitle } }
const dataLoginRefused = 'E2E fixture：登录 flow 的 poll 返回 401 invalid_credentials（x-request-id req_login_401）；账号 support-report-e2e'
const dataSignedIn = 'E2E fixture：以 support-report-e2e 登录，polo-admin 为回环 HTTP fixture'

async function visibleText(selector: string): Promise<{ count: number; visible: boolean; text: string }> {
  return evaluate(`
    ((selector) => {
      const nodes = document.querySelectorAll(selector)
      const node = nodes[0]
      const visible = node instanceof HTMLElement && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden'
      const text = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
        ? node.value
        : (node?.innerText ?? node?.textContent ?? '')
      return { count: nodes.length, visible, text }
    })(${JSON.stringify(selector)})
  `)
}

async function observedChecks(checks: VisibleCheck[]): Promise<Array<{ selector: string; expected: string; observed: string }>> {
  const observed = []
  for (const { selector, text } of checks) {
    const { count, visible, text: shown } = await visibleText(selector)
    if (count !== 1 || !visible || !shown.includes(text)) {
      throw new Error(`Capture check failed: "${text}" not shown by a single visible ${selector} (${JSON.stringify({ count, visible, shown })})`)
    }
    observed.push({ selector, expected: text, observed: shown.trim() })
  }
  return observed
}

/**
 * Screenshot plus its receipt: the scene identity and state are read from the
 * visible page right before and after the capture, so the receipt cannot
 * drift from the pixels. Without a scene (diagnostic failure frames) only the
 * PNG is written.
 */
async function capture(name: string, scene?: CaptureScene): Promise<void> {
  if (!screenshotDirectory || !window) return
  mkdirSync(screenshotDirectory, { recursive: true })
  // Let the motion entrance transition settle so before/after frames compare.
  await new Promise(resolve => setTimeout(resolve, 400))
  const identityChecks = scene ? Object.entries(scene.identity).map(([key, check]) => ({ key, check })) : []
  const identity = await observedChecks(identityChecks.map(({ check }) => check))
  const state = await observedChecks(scene?.stateChecks ?? [])
  const url = window.webContents.getURL()
  const deviceScaleFactor = await evaluate<number>('window.devicePixelRatio')
  const [viewportWidth, viewportHeight] = window.getContentSize()
  const png = (await window.webContents.capturePage()).toPNG()
  if (window.webContents.getURL() !== url) throw new Error('Page navigated during capture')
  if (JSON.stringify(await observedChecks(identityChecks.map(({ check }) => check))) !== JSON.stringify(identity)) {
    throw new Error('Page identity changed during capture')
  }
  if (JSON.stringify(await observedChecks(scene?.stateChecks ?? [])) !== JSON.stringify(state)) {
    throw new Error('Page state changed during capture')
  }
  const path = join(screenshotDirectory, `${mode}-${name}.png`)
  writeFileSync(path, png)
  let receipt: string | undefined
  if (scene) {
    receipt = join(screenshotDirectory, `${mode}-${name}.capture.json`)
    writeFileSync(receipt, `${JSON.stringify({
      schema_version: 1,
      captured_at: new Date().toISOString(),
      url,
      scene: {
        source_ref: sourceRef,
        object: scene.object,
        state: scene.state,
        role: scene.role,
        data: scene.data,
        viewport: [viewportWidth, viewportHeight],
        identity: Object.fromEntries(identityChecks.map(({ key, check }) => [key, check.text])),
      },
      image: {
        sha256: createHash('sha256').update(png).digest('hex'),
        width: png.readUInt32BE(16),
        height: png.readUInt32BE(20),
        device_scale_factor: deviceScaleFactor,
        full_page: false,
      },
      identity_checks: Object.fromEntries(identityChecks.map(({ key }, index) => [key, identity[index]])),
      state_checks: state,
    }, null, 2)}\n`)
  }
  console.log(JSON.stringify({ event: 'screenshot', path, receipt }))
}

async function waitForLoginPage(): Promise<void> {
  await waitForSelector('[data-testid="admin-login-step"]')
  // POO-401: the browser start button renders only after config discovery.
  await waitForSelector('[data-testid="admin-browser-login-start"]')
  await new Promise(resolve => setTimeout(resolve, 300))
}

/** POO-401: mint a flow and hold on the waiting block (the fixture's poll
 * decides from here — ready under accept, the pinned 401 under reject). */
async function startBrowserSignIn(): Promise<void> {
  await waitForLoginPage()
  await waitFor('the browser login button is clickable', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-browser-login-start"]')?.hasAttribute('disabled') === false`,
  ))
  await click('[data-testid="admin-browser-login-start"]')
  await waitForSelector('[data-testid="admin-browser-login-waiting"]')
}

/** The refused sign-in: the poll 401 exhausts the retry budget, the error
 * states the reason (the generic copy carries the code), and the report
 * entry stays reachable. */
async function refuseSignIn(): Promise<void> {
  await startBrowserSignIn()
  await waitFor('sign-in error', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-login-step"] [role="alert"]')?.textContent?.includes(${JSON.stringify(COPY.invalidCredentials)}) === true`,
  ))
}

const loginErrorChecks: VisibleCheck[] = [{
  selector: '[data-testid="admin-login-step"] [role="alert"]',
  text: COPY.invalidCredentials,
}]
const reportEntry: VisibleCheck = { selector: '[data-testid="admin-login-report-problem"]', text: COPY.reportProblem }

async function signInThroughProductionUi(): Promise<void> {
  await startBrowserSignIn()
  // The click only starts the flow; the wizard leaves once the poll answered
  // ready and the session was persisted.
  await waitForGone('[data-testid="onboarding-wizard"]')
  await waitForSelector('[data-testid="home-directory-title"]')
}

async function openReportDialogFromLoginError(): Promise<void> {
  await waitForSelector('[data-testid="admin-login-report-problem"]')
  await click('[data-testid="admin-login-report-problem"]')
  await waitForSelector('[data-testid="report-problem-form"]')
}

/**
 * Attributes that show the user text without a text node: a tooltip, the
 * accessible name, an input's hint and an input's value.
 */
const SHOWN_TEXT_ATTRIBUTES = ['title', 'aria-label', 'placeholder', 'value'] as const

/**
 * Throw when one shown surface — the page text, a region of it, or one
 * attribute — holds the service address, any URL, or the service's bare
 * `host:port`.
 */
function assertShowsNoServiceAddress(name: string, text: string): void {
  if (text.includes(adminBaseUrl)) throw new Error(`The service address is shown (${name}): ${JSON.stringify(text)}`)
  if (/https?:\/\//.test(text)) throw new Error(`A URL is shown (${name}): ${JSON.stringify(text)}`)
  if (text.includes(serviceHostPort)) throw new Error(`The service host:port is shown (${name}): ${JSON.stringify(text)}`)
}

/**
 * The client never shows the service address — only the main process uses it:
 * neither the diagnostics page's former "服务地址" row nor the summary's former
 * "发送到" item, nor the address as text anywhere on the page, nor in the
 * attributes that show text without a text node (`title`, `aria-label`,
 * `placeholder`, `value`), scheme or no scheme (`host:port`). The page text is
 * the DOM's text nodes minus script/style (the renderer's HTML carries an
 * inline snippet that names a dev-server URL; it is not something the user
 * sees); the attributes are read off the same elements.
 */
async function assertNoServiceAddress(...regions: string[]): Promise<void> {
  if (await exists('[data-testid="diagnostics-admin-url"], [data-testid="diagnostics-admin-url-unset"]')) {
    throw new Error('The diagnostics page still renders the service address row')
  }
  const page = await evaluate<string>(`
    (() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      const notPageCopy = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT'])
      let text = ''
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (notPageCopy.has(node.parentElement?.tagName ?? '')) continue
        text += node.nodeValue ?? ''
      }
      return text
    })()
  `)
  // Every non-empty shown-text attribute, with the element it sits on.
  const attributes = await evaluate<Array<{ element: string; attribute: string; value: string }>>(`
    (() => {
      const notPageCopy = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT'])
      const found = []
      for (const element of document.body.querySelectorAll('*')) {
        if (notPageCopy.has(element.tagName)) continue
        const testId = element.getAttribute('data-testid')
        const identity = testId ? '[data-testid=' + JSON.stringify(testId) + ']' : element.id ? '#' + element.id : ''
        const name = element.tagName.toLowerCase() + identity
        for (const attribute of ${JSON.stringify(SHOWN_TEXT_ATTRIBUTES)}) {
          const value = element.getAttribute(attribute)
          if (value) found.push({ element: name, attribute, value })
        }
      }
      return found
    })()
  `)
  const checked: Array<[string, string]> = [['page', page], ...regions.map((text, index): [string, string] => [`region ${index}`, text])]
  for (const [name, text] of checked) assertShowsNoServiceAddress(name, text)
  for (const { element, attribute, value } of attributes) assertShowsNoServiceAddress(`page ${element} ${attribute}`, value)
}

async function assertPreviewAnonymous(lastFailedRequestId: string): Promise<void> {
  // Attachments: the two offered files, both ticked, with their sizes.
  await waitForSelector('[data-testid="report-problem-attachment-diag-tail.ndjson"]')
  await waitForSelector('[data-testid="report-problem-attachment-recent-failures.json"]')
  // @polo-ai/ui's Checkbox is a native <input type="checkbox">: no role
  // attribute, the ticked state is the checked property.
  const ticked = await evaluate<boolean[]>(`
    [...document.querySelectorAll('[data-testid="report-problem-attachments"] input[type="checkbox"]')].map(node => node.checked === true)
  `)
  if (ticked.length !== 2 || ticked.some(value => !value)) {
    throw new Error(`Preview attachments are not two ticked boxes: ${JSON.stringify(ticked)}`)
  }
  const summary = await textOf('[data-testid="report-problem-summary"]')
  for (const fragment of [app.getVersion(), COPY.anonymous, lastFailedRequestId]) {
    if (!summary.includes(fragment)) throw new Error(`Preview summary lacks "${fragment}": ${JSON.stringify(summary)}`)
  }
  // The summary no longer names the destination: the address stays in the main process.
  await assertNoServiceAddress(summary)
  // The description is optional and empty by default.
  if (await evaluate<string>(`document.querySelector('[data-testid="report-problem-message"]').value`) !== '') {
    throw new Error('Preview description is not empty by default')
  }
}

async function assertPreviewAuthenticated(): Promise<void> {
  await waitForSelector('[data-testid="report-problem-form"]')
  const summary = await textOf('[data-testid="report-problem-summary"]')
  if (!summary.includes(COPY.authenticated)) throw new Error(`Signed-in preview does not say the account is linked: ${JSON.stringify(summary)}`)
  if (summary.includes(COPY.anonymous)) throw new Error('Signed-in preview claims anonymous')
}

async function assertSuccess(expected: { anonymous: boolean; numberPattern: RegExp }): Promise<string> {
  await waitForSelector('[data-testid="report-problem-success"]')
  const number = await textOf('[data-testid="report-problem-number"]')
  if (!expected.numberPattern.test(number)) throw new Error(`Receipt number differs from the K6 pattern: ${JSON.stringify(number)}`)
  const anonymousNote = await exists('[data-testid="report-problem-success-anonymous"]')
  if (anonymousNote !== expected.anonymous) {
    throw new Error(`Anonymous note ${expected.anonymous ? 'missing' : 'shown'}: ${number}`)
  }
  return number
}

/** What the fixture received must be exactly what the preview said it would be. */
function assertReport(record: RecordedReport, expected: {
  authorization: 'anonymous' | 'bearer'
  attachments: string[]
  message: string
  category: string
}): void {
  if (record.status !== 201) throw new Error(`Report was not accepted: ${record.status}`)
  if (record.authorization !== expected.authorization) {
    throw new Error(`Report went out ${record.authorization}, expected ${expected.authorization}`)
  }
  const names = (record.body.attachments ?? []).map(attachment => attachment.name)
  if (JSON.stringify(names) !== JSON.stringify(expected.attachments)) {
    throw new Error(`Attachments sent differ from the ticks: ${JSON.stringify(names)}`)
  }
  if (record.body.message !== expected.message) throw new Error(`Description sent differs: ${JSON.stringify(record.body.message)}`)
  if (record.body.category !== expected.category) throw new Error(`Category sent differs: ${JSON.stringify(record.body.category)}`)
  // Identity fields are the device's (K5), on the wire and in the body.
  if (record.body.clientVersion !== app.getVersion()) throw new Error(`clientVersion is not the app version: ${JSON.stringify(record.body.clientVersion)}`)
  if (!record.body.clientPlatform || !/^(darwin|win32|linux)\/(arm64|x64)/.test(record.body.clientPlatform)) {
    throw new Error(`clientPlatform is not the K5 vocabulary: ${JSON.stringify(record.body.clientPlatform)}`)
  }
  if (record.poloClient !== `desktop/${app.getVersion()}/${process.platform}/${process.arch}`) {
    throw new Error(`x-polo-client header differs from the K5 identity: ${JSON.stringify(record.poloClient)}`)
  }
  if (!record.traceId || !ADMIN_TRACE_ID_PATTERN.test(record.traceId)) {
    throw new Error(`K5 x-polo-trace-id missing or malformed: ${JSON.stringify(record.traceId)}`)
  }
  // The User-Agent carries the same three values as x-polo-client (K5).
  const expectedUserAgent = `Polo-AI-Desktop/${app.getVersion()} (${process.platform}; ${process.arch})`
  if (record.userAgent !== expectedUserAgent) {
    throw new Error(`K5 User-Agent differs from the identity: ${JSON.stringify(record.userAgent)}`)
  }
}

async function assertSentExactlyOne(expected: Parameters<typeof assertReport>[1], before: number): Promise<RecordedReport> {
  await waitFor('the report to reach the fixture', async () => (await readReports()).length === before + 1)
  const records = await readReports()
  const record = records[before]
  if (!record) throw new Error('Fixture did not record the report')
  assertReport(record, expected)
  return record
}

/** Nothing secret may ride along in the attachments (OBS-LOG-03 redaction). */
function assertRedacted(record: RecordedReport, secrets: string[]): void {
  for (const attachment of record.body.attachments ?? []) {
    for (const secret of secrets) {
      if (attachment.content?.includes(secret)) {
        throw new Error(`Attachment ${attachment.name} carries a secret (${attachment.content.includes(secret) ? 'present' : 'absent'})`)
      }
    }
  }
  const tail = record.body.attachments?.find(attachment => attachment.name === 'diag-tail.ndjson')?.content ?? ''
  for (const event of ['app_start', 'admin_request_failed']) {
    if (!tail.includes(event)) throw new Error(`Diagnostic log tail lacks the ${event} record`)
  }
  if (!tail.includes('req_login_401')) throw new Error('Diagnostic log tail lacks the refused request id')
}

async function runLoginError(): Promise<void> {
  if (readdirSync(configDirectory).includes('credentials.enc')) {
    throw new Error('login-error mode must start without a credential file')
  }
  await refuseSignIn()
  await waitForSelector('[data-testid="admin-login-report-problem"]')
  await capture('01-login-error-report-entry', {
    object: LOGIN_PAGE, state: '登录失败后（用户名或密码错误）', role: SIGNED_OUT, data: dataLoginRefused,
    identity: { ...headlineIdentity, ...accountIdentity }, stateChecks: [...loginErrorChecks, reportEntry],
  })

  // OBS-FB-02: the package is shown before anything leaves the machine.
  await openReportDialogFromLoginError()
  await assertPreviewAnonymous('req_login_401')
  await capture('02-report-dialog-preview', {
    object: '报告问题对话框', state: '预览将发送的内容（匿名）', role: SIGNED_OUT, data: dataLoginRefused,
    identity: { ...headlineIdentity, ...accountIdentity, ...dialogIdentity },
    stateChecks: [
      // The attachment testid sits on the native checkbox input (value "on");
      // the label wrapping it carries the readable name.
      { selector: 'label:has([data-testid="report-problem-attachment-diag-tail.ndjson"])', text: '诊断日志' },
      { selector: 'label:has([data-testid="report-problem-attachment-recent-failures.json"])', text: '最近失败的请求' },
      { selector: '[data-testid="report-problem-account"]', text: COPY.anonymous },
      { selector: '[data-testid="report-problem-last-failed-request"]', text: 'req_login_401' },
      { selector: '[data-testid="report-problem-submit"]', text: COPY.submit },
    ],
  })

  // OBS-FB-03: untick one attachment, describe, send — anonymous, still a number.
  await click('[data-testid="report-problem-attachment-recent-failures.json"]')
  await typeTextarea('[data-testid="report-problem-message"]', description)
  // The fixture's record list is shared by every mode of a run, so counts are relative to "before this click".
  const beforeFirst = (await readReports()).length
  await click('[data-testid="report-problem-submit"]')
  await assertSuccess({ anonymous: true, numberPattern: /^FB-E2EE-[A-HJKMNP-Z2-9]{4}$/ })
  const first = await assertSentExactlyOne({
    authorization: 'anonymous', attachments: ['diag-tail.ndjson'], message: description, category: 'bug',
  }, beforeFirst)
  assertRedacted(first, [wrongPassword, password, 'e2e-access', 'e2e-refresh'])
  await capture('03-report-success-anonymous', {
    object: '报告问题对话框', state: '匿名提交成功（显示反馈编号）', role: SIGNED_OUT, data: dataLoginRefused,
    identity: { ...headlineIdentity, ...accountIdentity, ...receiptIdentity },
    stateChecks: [
      { selector: '[data-testid="report-problem-number"]', text: 'FB-E2EE-' },
      { selector: '[data-testid="report-problem-success-anonymous"]', text: COPY.anonymousNote },
    ],
  })
  await click('[data-testid="report-problem-done"]')
  await waitForGone(dialogNode)

  // OBS-FB-04: a refused report keeps the draft on screen with a retry.
  await setControl({ report: 'rate_limit' })
  await openReportDialogFromLoginError()
  await assertPreviewAnonymous('req_login_401')
  await typeTextarea('[data-testid="report-problem-message"]', retryDescription)
  await click('[data-testid="report-problem-submit"]')
  await waitForSelector('[data-testid="report-problem-error"]')
  const error = await textOf('[data-testid="report-problem-error"]')
  for (const fragment of [COPY.rateLimited, COPY.kept, COPY.requestId]) {
    if (!error.includes(fragment)) throw new Error(`Failure block lacks "${fragment}": ${JSON.stringify(error)}`)
  }
  if (await evaluate<string>(`document.querySelector('[data-testid="report-problem-message"]').value`) !== retryDescription) {
    throw new Error('Failure lost the description')
  }
  await capture('04-report-failure-draft-kept', {
    object: '报告问题对话框', state: '提交被拒（429）、草稿保留', role: SIGNED_OUT, data: dataLoginRefused,
    identity: { ...headlineIdentity, ...accountIdentity, ...dialogIdentity },
    stateChecks: [
      { selector: '[data-testid="report-problem-error"]', text: COPY.kept },
      { selector: '[data-testid="report-problem-message"]', text: retryDescription },
      { selector: '[data-testid="report-problem-submit"]', text: COPY.retry },
    ],
  })

  // Same button, same draft: the retry goes through once the server accepts.
  await setControl({ report: 'accept' })
  const beforeRetry = (await readReports()).length
  await click('[data-testid="report-problem-submit"]')
  await assertSuccess({ anonymous: true, numberPattern: /^FB-E2EE-[A-HJKMNP-Z2-9]{4}$/ })
  // The fixture records every attempt, the refused 429 included, and never clears the list.
  await assertSentExactlyOne({
    authorization: 'anonymous', attachments: ['diag-tail.ndjson', 'recent-failures.json'], message: retryDescription, category: 'bug',
  }, beforeRetry)
  const total = (await readReports()).length
  if (total !== beforeRetry + 1) throw new Error(`Expected exactly one more attempt to reach the fixture, got ${total - beforeRetry}`)
  await click('[data-testid="report-problem-done"]')
  await waitForGone(dialogNode)
  if (!existsSync(diagLogPath)) throw new Error('Diagnostic log was not written inside the throwaway directory')
}

async function openSettingsSurface(subpage: string): Promise<void> {
  await waitForSelector('[data-testid="home-directory-title"]')
  await openGlobalSettings(subpage)
  await waitForSelector('[data-testid="settings-tab-surface"]')
}

async function runSettings(): Promise<void> {
  await setControl({ login: 'accept' })
  await signInThroughProductionUi()

  // OBS-FB-05: the diagnostics facts live on the「关于与帮助」page now (POO-391
  // retired the dedicated diagnostics page and its nav row) — the page is
  // listed in the Polo settings and shows the facts.
  await openSettingsSurface('about')
  await waitForSelector('[data-testid="settings-item-about"]')
  // The facts are a collapsed section on the same page — expand it.
  await waitForSelector('[data-testid="about-diagnostics-toggle"]')
  await click('[data-testid="about-diagnostics-toggle"]')
  await waitForSelector('[data-testid="about-diagnostics-body"]')
  // OBS-FB-01: the page's help section offers the report entry.
  await scrollIntoViewByText(COPY.reportProblem)
  await waitForSelector('[data-testid="settings-about-report-problem"]')
  await capture('01-settings-about-report-entry', {
    object: SETTINGS_SURFACE, state: '打开设置 → 关于与帮助（诊断信息已展开）', role: SIGNED_IN, data: dataSignedIn,
    identity: surfaceIdentity,
    stateChecks: [
      { selector: '[data-testid="settings-item-about"]', text: COPY.aboutAndHelp },
      { selector: '[data-testid="settings-about-report-problem"]', text: COPY.reportProblem },
    ],
  })
  await click('[data-testid="settings-about-report-problem"]')
  await assertPreviewAuthenticated()
  await capture('02-report-dialog-authenticated', {
    object: '报告问题对话框', state: '预览将发送的内容（已登录）', role: SIGNED_IN, data: dataSignedIn,
    identity: { ...surfaceIdentity, ...dialogIdentity },
    stateChecks: [
      { selector: 'label:has([data-testid="report-problem-attachment-diag-tail.ndjson"])', text: '诊断日志' },
      { selector: '[data-testid="report-problem-account"]', text: COPY.authenticated },
      { selector: '[data-testid="report-problem-submit"]', text: COPY.submit },
    ],
  })
  await click('[data-testid="report-problem-cancel"]')
  await waitForGone(dialogNode)

  await openGlobalSettings('diagnostics')
  await waitForSelector('[data-testid="diagnostics-version"]')
  const version = await textOf('[data-testid="diagnostics-version"]')
  if (version !== app.getVersion()) throw new Error(`Diagnostics version differs from app.getVersion(): ${version}`)
  if (await textOf('[data-testid="diagnostics-build"]') !== 'dev') throw new Error('Diagnostics build is not the dev channel')
  const system = await textOf('[data-testid="diagnostics-system"]')
  if (!system.includes(process.platform === 'darwin' ? 'darwin' : process.platform) || !system.includes(process.arch)) {
    throw new Error(`Diagnostics system differs from this device: ${JSON.stringify(system)}`)
  }
  // The page shows the connectivity, never the address the probe used.
  await assertNoServiceAddress()
  await waitFor('connectivity probe', () => evaluate<boolean>(
    `document.querySelector('[data-testid="diagnostics-connectivity"]')?.textContent?.includes(${JSON.stringify(COPY.reachable)}) === true`,
  ))
  // And once the probe has answered: whatever it wrote onto the page — text
  // or attribute — is held to the same rule.
  await assertNoServiceAddress()
  if (await textOf('[data-testid="diagnostics-credential-store"]') !== COPY.storeReady) {
    throw new Error(`Signed-in credential store is not reported ready: ${await textOf('[data-testid="diagnostics-credential-store"]')}`)
  }
  if (await textOf('[data-testid="diagnostics-diag-log-path"]') !== diagLogPath) {
    throw new Error(`Diagnostics log path differs from the throwaway directory: ${await textOf('[data-testid="diagnostics-diag-log-path"]')}`)
  }
  await capture('03-diagnostics-page', {
    object: '设置 · 关于与帮助（诊断信息）', state: '诊断深链 → 关于与帮助（诊断信息已展开）', role: SIGNED_IN, data: dataSignedIn,
    identity: surfaceIdentity,
    stateChecks: [
      { selector: '[data-testid="diagnostics-version"]', text: version },
      { selector: '[data-testid="diagnostics-connectivity"]', text: COPY.reachable },
      { selector: '[data-testid="diagnostics-credential-store"]', text: COPY.storeReady },
      { selector: '[data-testid="diagnostics-diag-log-path"]', text: 'diag.log' },
      { selector: '[data-testid="settings-about-report-problem"]', text: COPY.reportProblem },
    ],
  })
  // "Show in folder" reveals the log path and nothing else.
  const folderButton = await evaluate<string>(`
    (() => {
      const path = document.querySelector('[data-testid="diagnostics-diag-log-path"]')
      const button = path?.parentElement?.querySelector('button')
      if (!(button instanceof HTMLElement)) return ''
      button.click()
      return button.textContent ?? ''
    })()
  `)
  if (!folderButton.includes(COPY.showInFolder)) throw new Error(`Folder button differs: ${JSON.stringify(folderButton)}`)
  // The reveal is one async IPC round trip behind the click: wait for it instead of racing it.
  for (let attempt = 0; attempt < 30 && revealed.length === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (revealed.length !== 1 || revealed[0] !== diagLogPath) throw new Error(`Reveal hook received ${JSON.stringify(revealed)}`)

  // The page's report entry (the About page's help row — the old diagnostics
  // page's dedicated button did not survive the merge) opens the same dialog.
  await click('[data-testid="settings-about-report-problem"]')
  await assertPreviewAuthenticated()
  await typeTextarea('[data-testid="report-problem-message"]', description)
  const beforeSettings = (await readReports()).length
  await click('[data-testid="report-problem-submit"]')
  await assertSuccess({ anonymous: false, numberPattern: /^FB-E2EE-[A-HJKMNP-Z2-9]{4}$/ })
  await assertSentExactlyOne({
    authorization: 'bearer', attachments: ['diag-tail.ndjson', 'recent-failures.json'], message: description, category: 'bug',
  }, beforeSettings)
  await click('[data-testid="report-problem-done"]')
  await waitForGone(dialogNode)
}

async function assertNoEntry(): Promise<void> {
  const present = await evaluate<boolean>(`Boolean(document.querySelector(
    '[data-testid="admin-login-report-problem"], [data-testid="settings-about-report-problem"], [data-testid="settings-item-diagnostics"], [data-testid="settings-item-about"], [data-testid="about-diagnostics-toggle"], [data-testid="about-diagnostics-body"], [data-testid="diagnostics-version"], [data-testid="report-problem-dialog"]'))`)
  if (present) throw new Error('Baseline renderer already offers the report entry or the diagnostics page')
}

/**
 * Baseline evidence: the same two flows against a renderer built from the
 * commit before this feature. The sign-in fails the same way, the settings
 * surface looks the same — but nowhere is there a report entry, and the
 * diagnostics page does not exist.
 */
async function runBaseline(scenario: 'login-error' | 'settings'): Promise<void> {
  if (scenario === 'login-error') {
    await refuseSignIn()
    await assertNoEntry()
    await capture('01-login-error', {
      object: LOGIN_PAGE, state: '登录失败后（用户名或密码错误）', role: SIGNED_OUT, data: dataLoginRefused,
      identity: { ...headlineIdentity, ...accountIdentity }, stateChecks: loginErrorChecks,
    })
    return
  }
  await setControl({ login: 'accept' })
  await signInThroughProductionUi()
  await openSettingsSurface('app')
  await scrollIntoViewByText(COPY.about)
  await assertNoEntry()
  await capture('01-settings-about', {
    object: SETTINGS_SURFACE, state: '打开设置 → 应用（关于）', role: SIGNED_IN, data: dataSignedIn,
    identity: surfaceIdentity,
    stateChecks: [{ selector: '[data-testid="settings-tab-surface"]', text: COPY.about }],
  })
  // Asking for the page by name resolves to the default page: it is not there.
  await openGlobalSettings('diagnostics')
  await new Promise(resolve => setTimeout(resolve, 500))
  await assertNoEntry()
  await waitForSelector('[data-testid="settings-tab-surface"]')
}

async function diagnose(): Promise<void> {
  // Facts for a failed run: what the renderer can call, what the handlers
  // report, what the fixture received, and what the page shows.
  try {
    const renderer = await evaluate<Record<string, unknown>>(`(async () => {
      const api = window.electronAPI
      return {
        previewApiType: typeof api.supportPreviewReport,
        diagnosticsApiType: typeof api.supportDiagnosticsInfo,
        previewChannelAvailable: typeof api.isChannelAvailable === 'function' ? api.isChannelAvailable('support:previewReport') : 'n/a',
        diagnostics: await api.supportDiagnosticsInfo?.().catch(error => ({ error: String(error) })),
        stepText: document.querySelector('[data-testid="admin-login-step"]')?.innerText?.slice(0, 1500) ?? null,
        dialogText: document.querySelector('[data-testid="report-problem-dialog"]')?.innerText?.slice(0, 1500) ?? null,
        surfaceText: document.querySelector('[data-testid="settings-tab-surface"]')?.innerText?.slice(0, 1500) ?? null,
      }
    })()`)
    console.error('[diagnose:renderer]', JSON.stringify(renderer))
  } catch (error) {
    console.error('[diagnose:renderer] unavailable', String(error))
  }
  try {
    console.error('[diagnose:fixture]', JSON.stringify({ reports: await readReports().catch(error => ({ error: String(error) })) }))
  } catch (error) {
    console.error('[diagnose:fixture] unavailable', String(error))
  }
  console.error('[diagnose:main]', JSON.stringify({
    diagLogPath,
    diagLogExists: existsSync(diagLogPath),
    configFiles: readdirSync(configDirectory),
    version: app.getVersion(),
    prevRunExit: diagRun.prevRunExit,
  }))
}

async function run(): Promise<void> {
  registerCoreRpcHandlers(rpcServer, createHandlerDependencies())
  // Production registration of the credentials handlers the login page uses
  // and the shipped support handlers (preview / submit / diagnostics / reveal).
  registerSystemGuiHandlers(rpcServer, createHandlerDependencies())
  registerSupportGuiHandlers(rpcServer, createHandlerDependencies())
  await rpcServer.listen()
  installBootstrapIpc()

  window = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    show: showWindow,
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: preloadPath, sandbox: false },
  })
  window.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) console.warn('[production-renderer]', message)
  })
  await window.loadFile(rendererHtmlPath)
  const rendererLanguage = await evaluate<string>('navigator.language')

  if (mode === 'login-error') await runLoginError()
  else if (mode === 'settings') await runSettings()
  else await runBaseline(mode === 'before-login-error' ? 'login-error' : 'settings')

  completed = true
  console.log(JSON.stringify({
    event: 'native_support_report_e2e_pass',
    mode,
    baseline: mode.startsWith('before-'),
    language: rendererLanguage,
    version: app.getVersion(),
    reports: (await readReports()).map(record => ({ status: record.status, authorization: record.authorization, attachments: (record.body.attachments ?? []).map(attachment => attachment.name) })),
    rendererEntry: rendererHtmlPath,
    // POO-392: the floating GlobalSettingsSurface is retired — the settings
    // surface is now the singleton tab's body (SettingsTabContent), which
    // renders the same AppSettingsPage/AboutSettingsPage (DiagnosticsInfoSections) etc.
    productionUi: ['App', 'useOnboarding', 'OnboardingWizard', 'AdminLoginStep', 'SettingsTabContent', 'SettingsNavigator', 'AppSettingsPage', 'AboutSettingsPage', 'DiagnosticsInfoSections', 'ReportProblemDialog'],
    chain: ['production-renderer', 'production-preload', 'local-only-rpc', 'support-gui-handler', 'admin-client', 'diag-log', 'encrypted-credentials'],
  }))
  shutdownDiagEvents('e2e-complete')
  app.quit()
}

const timeout = setTimeout(() => {
  if (!completed) {
    console.error('Native Electron support report E2E timed out')
    app.exit(1)
  }
}, 180_000)

app.whenReady().then(run).catch(async error => {
  console.error(error)
  if (window && !window.isDestroyed()) {
    try { await capture('failure') } catch { /* diagnostics only */ }
    await diagnose()
  }
  app.exit(1)
})

app.on('will-quit', () => {
  clearTimeout(timeout)
  rpcServer.close()
})
