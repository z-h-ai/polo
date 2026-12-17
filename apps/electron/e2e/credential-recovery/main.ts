/**
 * POO-225 credential file self-recovery — native Electron E2E main process.
 *
 * Drives the REAL renderer (App → useOnboarding → OnboardingWizard →
 * AdminLoginStep), the production preload, a local WsRpcServer with the
 * production core + system GUI handlers (so credentials:backupAndReset is the
 * shipped handler) and the real encrypted credential store inside a throwaway
 * POLO_AI_CONFIG_DIR. polo-admin itself is a loopback HTTP fixture owned by
 * scripts/electron-credential-recovery-e2e.ts.
 *
 * Modes (argv[5]):
 * - `startup-check` (OBS-REC-02): the store is already unreadable when the
 *   app starts; the login page must offer the recovery entry before any
 *   sign-in, and only the dialog's confirm may reset it (OBS-REC-03).
 * - `login-failed` (OBS-REC-01): the store becomes unreadable after the
 *   startup probe, so the sign-in itself hits it; the same entry must appear.
 * - `before-startup` / `before-login-failed`: the same two flows against a
 *   renderer built from the baseline commit (before/after evidence); the
 *   sign-in fails with the bare code copy and no recovery entry may exist.
 *
 * The recovery modes end with a real password sign-in through the rebuilt store.
 *
 * Screenshots (POLO_AI_E2E_SCREENSHOT_DIR) come with a `.capture.json` receipt
 * per frame: scene identity and state are read from the visible page before and
 * after the capture, `source_ref` is the commit the renderer was built from
 * (POLO_AI_E2E_SOURCE_REF, set by the runner per side).
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import log from 'electron-log/main'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Workspace } from '@polo-ai/core/types'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { registerCoreRpcHandlers } from '@polo-ai/server-core/handlers/rpc'
import { WsRpcServer } from '@polo-ai/server-core/transport'
import { registerSystemGuiHandlers } from '../../src/main/handlers/system'
import { registerShellBridge } from '../../src/main/shell-bridge'
import type { HandlerDeps } from '../../src/main/handlers/handler-deps'

const preloadPath = process.argv[2]
const rendererHtmlPath = process.argv[3]
const adminBaseUrl = process.argv[4]
const modes = ['startup-check', 'login-failed', 'before-startup', 'before-login-failed'] as const
type Mode = (typeof modes)[number]
const isMode = (value: string | undefined): value is Mode => (modes as readonly string[]).includes(value ?? '')
const mode = process.argv[5]
const screenshotDirectory = process.env.POLO_AI_E2E_SCREENSHOT_DIR
const showWindow = process.env.POLO_AI_E2E_SHOW_WINDOW === '1'
const requestedConfigDirectory = process.env.POLO_AI_CONFIG_DIR
const identifier = 'credential-recovery-e2e'
const password = 'credential-recovery-password'
/** The account the admin fixture (scripts/electron-credential-recovery-e2e.ts) issues. */
const e2eUserId = 'credential-recovery-e2e-user'
/** Valid size, wrong magic: the file backend reports it as unreadable. */
const UNREADABLE_BYTES = Buffer.alloc(256, 0x5a)
// Chromium locale of the E2E window (`--lang`, fresh profile). It does NOT
// select the renderer language: the renderer has no LanguageDetector and pins
// i18n to zh-Hans (apps/electron/src/renderer/main.tsx, POO-41 frozen default),
// so the page copy — and the assertions below — are zh-Hans whatever this is.
// Default zh-CN so navigator.language in the pass event matches the page.
const locale = process.env.POLO_AI_E2E_LANG?.trim() || 'zh-CN'
/** Fragments of the shipped zh-Hans copy the page must show. */
const COPY = {
  detected: '无法读取',
  unsaved: '本次登录未保存',
  dialog: ['原位置旁边', '重新登录', '自定义模型密钥'],
  resetDone: '已备份并重置',
  headline: '让团队的每一步',
  passwordLogin: '密码登录',
  /** POO-401: the current login card's single action (zh-Hans pinned renderer). */
  browserLogin: '浏览器授权登录',
  dialogTitle: '备份并重置本机登录凭据文件',
  resetAction: '备份并重置',
  home: '首页',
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
  throw new Error('Credential recovery E2E runtime configuration is incomplete')
}
// The store under test must be the throwaway one, never a real shared directory.
if (process.env.POLO_AI_SHARED_CREDENTIALS_DIR) {
  throw new Error('Credential recovery E2E refuses to run with POLO_AI_SHARED_CREDENTIALS_DIR set')
}
// Throwaway directory owned by scripts/electron-credential-recovery-e2e.ts; never ~/.polo-ai.
const configDirectory = requestedConfigDirectory
const storePath = join(configDirectory, 'credentials.enc')

// Chromium storage and the main-process log of the bundled production modules
// also stay inside the throwaway directory, not in the user's Electron/Polo AI
// profile. electron-log resolves ~/Library/Logs/<app name> on macOS by default.
for (const directory of ['user-data', 'logs']) {
  mkdirSync(join(configDirectory, directory), { recursive: true })
}
app.setPath('userData', join(configDirectory, 'user-data'))
app.setPath('logs', join(configDirectory, 'logs'))
log.transports.file.resolvePathFn = () => join(configDirectory, 'logs', 'main.log')

const workspace: Workspace = {
  id: 'credential-recovery-e2e-workspace',
  name: 'Credential Recovery E2E',
  slug: 'credential-recovery-e2e',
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
      appVersion: '0.0.0-credential-recovery-e2e',
      isDebugMode: true,
      logger,
      systemDarkMode: () => false,
      imageProcessor: { getMetadata: async () => null, process: async () => Buffer.from('') },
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
  if (!window) throw new Error('Credential recovery E2E window is unavailable')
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

async function fill(selector: string, value: string): Promise<void> {
  await evaluate(`
    (() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLInputElement)) throw new Error('Input not found');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    })()
  `)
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

async function submit(selector: string): Promise<void> {
  await evaluate(`
    (() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLFormElement)) throw new Error('Form not found');
      element.requestSubmit();
    })()
  `)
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

/** Baseline modes drive the pre-POO-401 renderer, whose password form still exists. */
const isBaseline = mode.startsWith('before-')
const LOGIN_PAGE = isBaseline ? '登录页（密码登录）' : '登录页（浏览器授权登录）'
const SIGNED_OUT = '未登录用户'
const recoveryEntry: VisibleCheck = { selector: '[data-testid="credential-store-recovery"]', text: COPY.detected }
const unreadableCode: VisibleCheck = { selector: '[data-testid="admin-login-step"]', text: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' }
/** The login panel identity: browser action (current) or password view (baseline). */
const loginPanel: VisibleCheck = isBaseline
  ? { selector: '[data-testid="admin-login-step"]', text: COPY.passwordLogin }
  : { selector: '[data-testid="admin-login-step"]', text: COPY.browserLogin }
const resetDone: VisibleCheck = { selector: '[data-testid="credential-store-reset-done"]', text: COPY.resetDone }
const headlineIdentity = { headline: { selector: '[data-testid="admin-login-step"] h1', text: COPY.headline } }
/** The sign-in target identity: the typed identifier (baseline) or the action (current). */
const accountIdentity = isBaseline
  ? { account: { selector: '#admin-identifier', text: identifier } as VisibleCheck }
  : { account: { selector: '[data-testid="admin-browser-login-start"]', text: COPY.browserLogin } as VisibleCheck }
const dialogNode = '[data-testid="credential-store-reset-confirm"]'
const dataUnreadableAtStartup = 'E2E fixture：启动前写入 256 字节不可读的 credentials.enc'
const dataUnreadableBeforeSignIn = 'E2E fixture：登录前写入 256 字节不可读的 credentials.enc；账号 credential-recovery-e2e'
const dataRebuiltStore = 'E2E fixture：备份并重置后新建的空凭据文件（原文件已备份）'
const dataSignedIn = 'E2E fixture：重置后以 credential-recovery-e2e 重新登录，polo-admin 为回环 HTTP fixture'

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

function backupFiles(): string[] {
  return readdirSync(configDirectory).filter(name => name.startsWith('credentials.enc.backup-'))
}

async function waitForLoginPage(): Promise<void> {
  await waitForSelector('[data-testid="admin-login-step"]')
  if (isBaseline) {
    // Pre-POO-401 renderer: the password form renders after discovery.
    await waitForSelector('[data-testid="admin-password-login-form"]')
    await waitFor('auth config discovery', () => evaluate<boolean>(
      `document.querySelector('[data-testid="credential-store-reset"]') !== null
        || document.querySelector('[data-testid="admin-password-login-form"] button[type="submit"]') !== null`,
    ))
  } else {
    // POO-401: the browser start button renders after config discovery.
    await waitForSelector('[data-testid="admin-browser-login-start"]')
  }
  await new Promise(resolve => setTimeout(resolve, 300))
}

async function assertRecoveryEntry(expectedCopyFragment: string): Promise<void> {
  await waitForSelector('[data-testid="credential-store-recovery"]')
  const entry = await textOf('[data-testid="credential-store-recovery"]')
  if (!entry.includes(expectedCopyFragment)) {
    throw new Error(`Recovery entry does not explain the reason: ${JSON.stringify(entry)}`)
  }
  if (!entry.includes('LOCAL_CREDENTIAL_STORE_UNREADABLE')) {
    throw new Error(`Recovery entry does not show the code: ${JSON.stringify(entry)}`)
  }
  const resetAction = await textOf('[data-testid="credential-store-reset"]')
  if (!resetAction) throw new Error('Recovery entry has no reset action')
  // The login surface stays available behind the entry (browser action on the
  // current renderer, the password form on the baseline one).
  await waitForSelector(isBaseline
    ? '[data-testid="admin-password-login-form"]'
    : '[data-testid="admin-browser-login-start"]')
}

async function openConfirmDialog(): Promise<string> {
  await click('[data-testid="credential-store-reset"]')
  await waitForSelector('[data-testid="credential-store-reset-confirm"]')
  return textOf('[data-testid="credential-store-reset-confirm"]')
}

/** The page after a reset states what happened and asks to sign in again. */
async function assertResetDoneNotice(): Promise<void> {
  await waitForSelector('[data-testid="credential-store-reset-done"]')
  const notice = await textOf('[data-testid="credential-store-reset-done"]')
  if (!notice.includes(COPY.resetDone)) {
    throw new Error(`Reset notice does not state the outcome: ${JSON.stringify(notice)}`)
  }
  await waitForSelector(isBaseline
    ? '[data-testid="admin-password-login-form"]'
    : '[data-testid="admin-browser-login-start"]')
}

async function signInThroughProductionUi(): Promise<void> {
  if (isBaseline) {
    // Baseline renderer: the pre-POO-401 password form.
    await waitForSelector('[data-testid="admin-password-login-form"]')
    await fill('#admin-identifier', identifier)
    await fill('#admin-password', password)
    // The consent may survive a reset (it did not get unchecked); only tick it.
    const consented = await evaluate<boolean>(`(() => {
      const box = document.querySelector('[data-testid="login-trust-consent"]')
      if (!box) return false
      const input = box.matches('input') ? box : box.querySelector('input')
      return input ? input.checked === true : box.getAttribute('aria-checked') === 'true'
    })()`)
    if (!consented) await click('[data-testid="login-trust-consent"]')
    await waitFor('enabled password login button', () => evaluate<boolean>(
      `document.querySelector('[data-testid="admin-password-login-form"] button[type="submit"]')?.hasAttribute('disabled') === false`,
    ))
    await submit('[data-testid="admin-password-login-form"]')
    return
  }
  // POO-401 renderer: wait until the browser action is clickable (discovery
  // settled), click it, and hold on the waiting block until the flow resolves.
  await waitFor('enabled browser login button', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-browser-login-start"]')?.hasAttribute('disabled') === false`,
  ))
  await click('[data-testid="admin-browser-login-start"]')
  await waitForSelector('[data-testid="admin-browser-login-waiting"]')
}

async function assertSignedInThroughRebuiltStore(): Promise<void> {
  // The submit above only starts the sign-in; the wizard leaves once the
  // server answered and the session was persisted.
  await waitForGone('[data-testid="onboarding-wizard"]')
  const tokens = await getCredentialManager().getAdminTokens()
  if (!tokens) throw new Error('Sign-in after the reset did not persist Admin tokens')
  if (tokens.userId !== e2eUserId || tokens.username !== identifier) {
    throw new Error(`Signed-in identity differs from the E2E account: ${JSON.stringify({ userId: tokens.userId, username: tokens.username })}`)
  }
  const encrypted = readFileSync(storePath)
  if (!encrypted.subarray(0, 8).equals(Buffer.from('POLOAI1\0'))) {
    throw new Error('Rebuilt store is not written through encrypted credential storage')
  }
  for (const secret of [tokens.accessToken, tokens.refreshToken, password]) {
    if (encrypted.includes(Buffer.from(secret))) {
      throw new Error('Credential file contains plaintext authentication material')
    }
  }
  // The rebuilt store passes the same local inspection the login page runs
  // before offering the reset (credentials.INSPECT_STORE).
  const storeStatus = await getCredentialManager().inspectStore()
  if (storeStatus.status !== 'ready') {
    throw new Error(`Rebuilt store is not ready: ${JSON.stringify(storeStatus)}`)
  }
  const health = await getCredentialManager().checkHealth()
  if (health.issues.some(issue => issue.type === 'store_unreadable')) {
    throw new Error('Health check still reports the rebuilt store as unreadable')
  }
}

async function runStartupCheck(): Promise<void> {
  const original = readFileSync(storePath)
  if (!original.equals(UNREADABLE_BYTES)) throw new Error('Pre-written unreadable store is missing')
  if (backupFiles().length !== 0) throw new Error('Backups exist before the app started')

  await waitForLoginPage()
  // OBS-REC-02: offered before any sign-in attempt.
  await assertRecoveryEntry(COPY.detected)
  if (await getCredentialManager().getAdminTokens()) throw new Error('Unreadable store yielded tokens')
  await capture('01-entry-before-sign-in', {
    object: LOGIN_PAGE, state: '应用启动后、尚未尝试登录', role: SIGNED_OUT, data: dataUnreadableAtStartup,
    identity: headlineIdentity, stateChecks: [recoveryEntry, unreadableCode, loginPanel],
  })

  // OBS-REC-03: the dialog names the custom model key loss before anything runs.
  const dialogText = await openConfirmDialog()
  const requiredCopy = COPY.dialog
  for (const fragment of requiredCopy) {
    if (!dialogText.includes(fragment)) throw new Error(`Confirm dialog lacks "${fragment}": ${JSON.stringify(dialogText)}`)
  }
  await capture('02-confirm-dialog', {
    object: '备份并重置确认对话框', state: '点击「备份并重置...」后、尚未确认', role: SIGNED_OUT, data: dataUnreadableAtStartup,
    identity: { ...headlineIdentity, dialog: { selector: dialogNode, text: COPY.dialogTitle } },
    stateChecks: requiredCopy.map(text => ({ selector: dialogNode, text })).concat([
      { selector: '[data-testid="confirm-dialog-action"]', text: COPY.resetAction },
    ]),
  })
  await click('[data-testid="confirm-dialog-cancel"]')
  await waitForGone(dialogNode)
  if (!readFileSync(storePath).equals(UNREADABLE_BYTES)) throw new Error('Cancel modified the credential file')
  if (backupFiles().length !== 0) throw new Error('Cancel created a backup')
  await waitForSelector('[data-testid="credential-store-recovery"]')
  await capture('03-after-cancel-unchanged', {
    object: LOGIN_PAGE, state: '确认对话框取消后（凭据文件未改动）', role: SIGNED_OUT, data: dataUnreadableAtStartup,
    identity: headlineIdentity, stateChecks: [recoveryEntry, unreadableCode],
  })

  await openConfirmDialog()
  await click('[data-testid="confirm-dialog-action"]')
  await waitForGone(dialogNode)
  await waitForGone('[data-testid="credential-store-recovery"]')
  await assertResetDoneNotice()
  const backups = backupFiles()
  if (backups.length !== 1) throw new Error(`Expected exactly one backup, found ${JSON.stringify(backups)}`)
  if (!readFileSync(join(configDirectory, backups[0])).equals(UNREADABLE_BYTES)) {
    throw new Error('Backup does not hold the original bytes')
  }
  const rebuilt = readFileSync(storePath)
  if (!rebuilt.subarray(0, 8).equals(Buffer.from('POLOAI1\0'))) {
    throw new Error('Store was not rebuilt in place')
  }
  await capture('04-after-reset-sign-in-again', {
    object: LOGIN_PAGE, state: '备份并重置完成、等待重新登录', role: SIGNED_OUT, data: dataRebuiltStore,
    identity: headlineIdentity, stateChecks: [resetDone, loginPanel],
  })

  await signInThroughProductionUi()
  await assertSignedInThroughRebuiltStore()
  await capture('05-signed-in', {
    object: '工作台首页', state: '重新登录后', role: '已登录用户（credential-recovery-e2e）', data: dataSignedIn,
    identity: { space: { selector: '[data-testid="product-space-current-label"]', text: '我的空间' } },
    stateChecks: [{ selector: '[data-testid="home-directory-title"]', text: COPY.home }],
  })
}

async function runLoginFailed(): Promise<void> {
  if (readdirSync(configDirectory).includes('credentials.enc')) {
    throw new Error('login-failed mode must start without a credential file')
  }
  await waitForLoginPage()
  if (backupFiles().length !== 0) throw new Error('Backups exist before the app started')
  const earlyEntry = await evaluate<boolean>(`Boolean(document.querySelector('[data-testid="credential-store-recovery"]'))`)
  if (earlyEntry) throw new Error('Recovery entry shown for a healthy store')
  await capture('01-login-page-healthy', {
    object: LOGIN_PAGE, state: '凭据文件正常、尚未登录', role: SIGNED_OUT, data: 'E2E fixture：空配置目录（无凭据文件）',
    identity: headlineIdentity, stateChecks: [loginPanel],
  })

  // The store becomes unreadable after the startup probe: only the sign-in
  // itself can discover it (OBS-REC-01).
  writeFileSync(storePath, UNREADABLE_BYTES, { mode: 0o600 })
  await signInThroughProductionUi()
  await assertRecoveryEntry(COPY.unsaved)
  await capture('02-entry-after-failed-sign-in', {
    object: LOGIN_PAGE, state: '登录失败后', role: SIGNED_OUT, data: dataUnreadableBeforeSignIn,
    identity: { ...headlineIdentity, ...accountIdentity }, stateChecks: [recoveryEntry, unreadableCode],
  })

  await openConfirmDialog()
  await click('[data-testid="confirm-dialog-action"]')
  await waitForGone('[data-testid="credential-store-recovery"]')
  await assertResetDoneNotice()
  const backups = backupFiles()
  if (backups.length !== 1 || !readFileSync(join(configDirectory, backups[0])).equals(UNREADABLE_BYTES)) {
    throw new Error(`Backup evidence missing: ${JSON.stringify(backups)}`)
  }
  await capture('03-after-reset-sign-in-again', {
    object: LOGIN_PAGE, state: '备份并重置完成、等待重新登录', role: SIGNED_OUT, data: dataRebuiltStore,
    identity: { ...headlineIdentity, ...accountIdentity }, stateChecks: [resetDone, loginPanel],
  })

  await signInThroughProductionUi()
  await assertSignedInThroughRebuiltStore()
  await capture('04-signed-in', {
    object: '工作台首页', state: '重新登录后', role: '已登录用户（credential-recovery-e2e）', data: dataSignedIn,
    identity: { space: { selector: '[data-testid="product-space-current-label"]', text: '我的空间' } },
    stateChecks: [{ selector: '[data-testid="home-directory-title"]', text: COPY.home }],
  })
}

async function assertNoRecoveryEntry(): Promise<void> {
  const present = await evaluate<boolean>(`Boolean(document.querySelector(
    '[data-testid="credential-store-recovery"], [data-testid="credential-store-reset"], [data-testid="credential-store-reset-done"]'))`)
  if (present) throw new Error('Baseline renderer already offers the recovery entry')
}

/**
 * Baseline evidence: the same two flows against a renderer built from the
 * commit before this feature. The sign-in fails the same way, but the page
 * only states the failure with its code — no hint and no recovery action.
 */
async function runBaseline(scenario: 'startup' | 'login-failed'): Promise<void> {
  if (scenario === 'startup') {
    if (!readFileSync(storePath).equals(UNREADABLE_BYTES)) throw new Error('Pre-written unreadable store is missing')
  } else if (readdirSync(configDirectory).includes('credentials.enc')) {
    throw new Error('before-login-failed mode must start without a credential file')
  }
  await waitForLoginPage()
  await assertNoRecoveryEntry()
  await capture('01-login-page', {
    object: LOGIN_PAGE, state: '应用启动后、尚未尝试登录', role: SIGNED_OUT, data: dataUnreadableAtStartup,
    identity: headlineIdentity, stateChecks: [loginPanel],
  })

  if (scenario === 'login-failed') writeFileSync(storePath, UNREADABLE_BYTES, { mode: 0o600 })
  await signInThroughProductionUi()
  await waitFor('baseline sign-in error', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-login-step"]')?.textContent?.includes('LOCAL_CREDENTIAL_STORE_UNREADABLE') === true`,
  ))
  await assertNoRecoveryEntry()
  if (!readFileSync(storePath).equals(UNREADABLE_BYTES)) throw new Error('Baseline sign-in modified the credential file')
  await capture('02-sign-in-error', {
    object: LOGIN_PAGE, state: '登录失败后', role: SIGNED_OUT, data: dataUnreadableBeforeSignIn,
    identity: { ...headlineIdentity, ...accountIdentity }, stateChecks: [unreadableCode],
  })
}

async function diagnose(): Promise<void> {
  // Facts for a failed run: what the renderer can call, what the local server
  // reports about the store, and what the page shows.
  try {
    const renderer = await evaluate<Record<string, unknown>>(`(async () => {
      const api = window.electronAPI
      return {
        resetApiType: typeof api.backupAndResetCredentialStore,
        inspectApiType: typeof api.inspectCredentialStore,
        resetChannelAvailable: typeof api.isChannelAvailable === 'function' ? api.isChannelAvailable('credentials:backupAndReset') : 'n/a',
        inspectChannelAvailable: typeof api.isChannelAvailable === 'function' ? api.isChannelAvailable('credentials:inspectStore') : 'n/a',
        store: await api.inspectCredentialStore().catch(error => ({ error: String(error) })),
        loginStepText: document.querySelector('[data-testid="admin-login-step"]')?.innerText?.slice(0, 1500) ?? null,
        recoveryEntry: Boolean(document.querySelector('[data-testid="credential-store-recovery"]')),
      }
    })()`)
    console.error('[diagnose:renderer]', JSON.stringify(renderer))
  } catch (error) {
    console.error('[diagnose:renderer] unavailable', String(error))
  }
  try {
    console.error('[diagnose:main]', JSON.stringify({
      store: await getCredentialManager().inspectStore(),
      storePath,
      storeExists: readFileSync(storePath).length,
    }))
  } catch (error) {
    console.error('[diagnose:main] store inspection failed', String(error), storePath)
  }
}

async function run(): Promise<void> {
  registerCoreRpcHandlers(rpcServer, createHandlerDependencies())
  // Production registration of credentials:backupAndReset + :inspectStore and the GUI slice.
  registerSystemGuiHandlers(rpcServer, createHandlerDependencies())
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

  if (mode === 'startup-check') await runStartupCheck()
  else if (mode === 'login-failed') await runLoginFailed()
  else await runBaseline(mode === 'before-startup' ? 'startup' : 'login-failed')

  completed = true
  console.log(JSON.stringify({
    event: 'native_credential_recovery_e2e_pass',
    mode,
    baseline: mode.startsWith('before-'),
    language: rendererLanguage,
    rendererEntry: rendererHtmlPath,
    productionUi: ['App', 'useOnboarding', 'OnboardingWizard', 'AdminLoginStep', 'ConfirmDialog'],
    chain: ['production-renderer', 'production-preload', 'local-only-rpc', 'system-gui-handler', 'encrypted-credentials'],
    backups: backupFiles(),
  }))
  app.quit()
}

const timeout = setTimeout(() => {
  if (!completed) {
    console.error('Native Electron credential recovery E2E timed out')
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
