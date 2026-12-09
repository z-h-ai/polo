/**
 * POO-313 + POO-314 login persistence — native Electron E2E main process.
 *
 * Drives the REAL renderer (App → useOnboarding → AdminLoginStep → product-space
 * bootstrap → Home), the production preload, a local WsRpcServer with the
 * production core + system GUI handlers and the real encrypted credential store
 * inside a throwaway POLO_AI_CONFIG_DIR. polo-admin itself is a loopback HTTP
 * fixture owned by scripts/electron-session-persistence-e2e.ts (startAdminFixture),
 * which also decides per-scenario wire behavior (space lists, fault injection).
 *
 * The driver launches this main ONCE PER BOOT with the SAME config dir to
 * simulate a relaunch:
 * - argv[5] scenario: s1-relaunch-stored-space | s2-logout-relogin-memory |
 *   s3-refresh-429-keeps-session | s4-business-403-keeps-session |
 *   s5-revoked-session-kicked | s6-idle-expired-message | s7-offline-relaunch-direct
 * - argv[6] boot: `setup` (first boot: sign in, commit the space, quit) or
 *   `assert` (second boot with the same config dir: the scenario assertions).
 *
 * Scenarios (assertion → requirement):
 * - S1 relaunch-stored-space (SP-01): two available spaces; after the setup
 *   boot committed space A (SP-01), the relaunch enters Home DIRECTLY — no
 *   space-select screen — with space A still active.
 * - S2 logout-relogin-memory (SP-03 + LS-12): logout through the account menu
 *   RPC path, sign in again → direct entry into space A without the gate;
 *   device-identity.json exists and its deviceId is stable across both boots.
 * - S3 refresh-429-keeps-session (LS-06): the access token from the setup boot
 *   is expired; the fixture answers the first /api/auth/refresh with
 *   429 + Retry-After, then succeeds → the client stays logged in (no login
 *   screen), recovers online, credentials kept.
 * - S4 business-403-keeps-session (LS-07): /api/llm-connections (compute
 *   connection sync) answers a bare 403 once → no logout, no kicked screen,
 *   Home still entered; credentials.enc untouched, no re-login happened.
 * - S5 revoked-session-kicked (LS-09): /api/auth/validate answers
 *   401 token_revoked after the relaunch → the kicked screen shows, the
 *   credentials are deleted (definite verdict), and signing in again works.
 * - S6 idle-expired-message (LS-02): validate answers 401 token_expired →
 *   the login page opens carrying the「登录已过期」session-expired copy.
 * - S7 offline-relaunch-direct (SP-08): with a stored verified snapshot, the
 *   relaunch cannot reach the fixture (connection refused) → the offline
 *   read-only view of the last space is entered directly (the directory's
 *   connection-failed face「Polo 无法连接服务器…」with its explicit retry —
 *   the runtime fence Main set on restore blocks loads/launches), and the
 *   view recovers through that retry once the fixture returns.
 *
 * Protocol with the driver: this process prints JSON lines
 * `{ event: 'session_persistence_e2e', scenario, boot, phase, ... }` (e.g.
 * `setup_done`, `offline_view_reached` — the driver restarts the fixture then)
 * and finishes with `{ event: 'session_persistence_e2e_pass' }`. Any assertion
 * failure prints diagnostics and exits non-zero.
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import log from 'electron-log/main'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
const scenario = process.argv[5] ?? ''
const boot = process.argv[6] === 'assert' ? 'assert' : 'setup'
const screenshotDirectory = process.env.POLO_AI_E2E_SCREENSHOT_DIR?.trim() || undefined
const showWindow = process.env.POLO_AI_E2E_SHOW_WINDOW === '1'
const requestedConfigDirectory = process.env.POLO_AI_CONFIG_DIR

const identifier = 'session-persistence-e2e'
const password = 'session-persistence-password'
/** The account the polo-admin fixture issues (scripts/electron-session-persistence-e2e.ts). */
const e2eUserId = 'session-persistence-e2e-user'
/** Space A of the two-space scenarios (S1/S2): the enterprise the login commits. */
const SPACE_A_ID = 'SP-01'
const SPACE_A_NAME = 'E2E空间A'
/** The personal space every fixture list carries (same id as the driver's). */
const PERSONAL_SPACE_ID = 'ps-session-persistence-e2e'
const PERSONAL_SPACE_NAME = '我的空间'
/** Fragments of the shipped zh-Hans copy the scenarios assert. */
const COPY = {
  sessionExpired: '登录已过期，请重新登录后继续使用。',
  kickedAriaLabel: '管理员会话已结束',
  home: '首页',
}
const SELECT_SCREEN_SELECTOR = '[data-testid="product-space-select-screen"]'
const LOGOUT_LABEL = '退出登录'
const HOME_TITLE_SELECTOR = '[data-testid="home-directory-title"]'
const CURRENT_SPACE_SELECTOR = '[data-testid="product-space-current-label"]'
/** Cold-boot offline face of the app directory (connection-failed + retry). */
const LOAD_FAILED_SELECTOR = '[data-testid="home-directory-load-failed"]'
const LOGIN_STEP_SELECTOR = '[data-testid="admin-login-step"]'

// Chromium locale of the E2E window (`--lang`, fresh profile). It does NOT
// select the renderer language: the renderer pins i18n to zh-Hans
// (apps/electron/src/renderer/main.tsx), so the page copy — and the assertions
// above — are zh-Hans whatever this is. Default zh-CN so the page and this
// window agree.
const locale = process.env.POLO_AI_E2E_LANG?.trim() || 'zh-CN'
app.commandLine.appendSwitch('lang', locale)

if (!preloadPath || !rendererHtmlPath || !adminBaseUrl || !requestedConfigDirectory || !scenario) {
  throw new Error('Session persistence E2E runtime configuration is incomplete')
}
// The store under test must be the throwaway one, never a real shared directory.
if (process.env.POLO_AI_SHARED_CREDENTIALS_DIR) {
  throw new Error('Session persistence E2E refuses to run with POLO_AI_SHARED_CREDENTIALS_DIR set')
}
// Throwaway directory owned by the driver; never ~/.polo-ai.
const configDirectory = requestedConfigDirectory
const credentialsPath = join(configDirectory, 'credentials.enc')
const deviceIdentityPath = join(configDirectory, 'device-identity.json')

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
  id: 'session-persistence-e2e-workspace',
  name: 'Session Persistence E2E',
  slug: 'session-persistence-e2e',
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

function emit(phase: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event: 'session_persistence_e2e', scenario, boot, phase, ...extra }))
}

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
      appVersion: '0.0.0-session-persistence-e2e',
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

async function waitFor(description: string, predicate: () => Promise<boolean>, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function evaluate<T>(source: string): Promise<T> {
  if (!window) throw new Error('Session persistence E2E window is unavailable')
  return window.webContents.executeJavaScript(source, true) as Promise<T>
}

async function waitForSelector(selector: string): Promise<void> {
  await waitFor(selector, () => evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`))
}

async function waitForGone(selector: string): Promise<void> {
  await waitFor(`${selector} to disappear`, () => evaluate<boolean>(`!document.querySelector(${JSON.stringify(selector)})`))
}

/** Poll until `poll` returns a value (non-null), returning that value. */
async function waitForValue<T>(description: string, poll: () => Promise<T | null>, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await poll()
    if (value !== null) return value
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${description}`)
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

async function capture(name: string): Promise<void> {
  if (!screenshotDirectory || !window) return
  try {
    mkdirSync(screenshotDirectory, { recursive: true })
    // Let the motion entrance transition settle so frames are comparable.
    await new Promise(resolve => setTimeout(resolve, 400))
    const png = (await window.webContents.capturePage()).toPNG()
    const path = join(screenshotDirectory, `${scenario}-${boot}-${name}.png`)
    writeFileSync(path, png)
    console.log(JSON.stringify({ event: 'screenshot', path }))
  } catch (error) {
    console.warn('[session-persistence-e2e] capture failed', String(error))
  }
}

/**
 * Poll until `found` shows up; the moment `forbidden` appears first, fail —
 * the space-select gate must never be on the route the scenario asserts as
 * direct. Used by every "direct entry" assertion (S1 relaunch, S2 re-login,
 * S7 offline restore).
 */
async function waitForDirectEntry(found: string, forbidden: string, label: string): Promise<void> {
  await waitForValue(`${label} (with ${found})`, async () => {
    const state = await evaluate<{ found: boolean; forbidden: boolean }>(`
      (() => ({
        found: Boolean(document.querySelector(${JSON.stringify(found)})),
        forbidden: Boolean(document.querySelector(${JSON.stringify(forbidden)})),
      }))()
    `)
    if (state.forbidden && !state.found) {
      throw new Error(`${label}: the space-select gate appeared (${forbidden}) — direct entry broken`)
    }
    return state.found ? state : null
  })
}

async function waitForLoginPage(): Promise<void> {
  await waitForSelector(LOGIN_STEP_SELECTOR)
  await waitForSelector('[data-testid="admin-password-login-form"]')
  // Auth config discovery has settled (the submit button only renders after
  // it); the button stays disabled until the consent is ticked, which the
  // sign-in helper below handles.
  await waitFor('login submit button', () => evaluate<boolean>(
    `document.querySelector('[data-testid="admin-password-login-form"] button[type="submit"]') !== null`,
  ))
  await new Promise(resolve => setTimeout(resolve, 300))
}

async function assertNoLoginSurface(where: string): Promise<void> {
  const surface = await evaluate<{ login: boolean; kicked: boolean }>(`
    (() => ({
      login: Boolean(document.querySelector('[data-testid="admin-login-step"]')),
      kicked: Boolean(document.querySelector('section[aria-label=${JSON.stringify(COPY.kickedAriaLabel)}]')),
    }))()
  `)
  if (surface.login || surface.kicked) {
    throw new Error(`${where}: a login/kicked surface is visible ${JSON.stringify(surface)}`)
  }
}

/** The password sign-in through the production OnboardingWizard (zh-Hans page). */
async function signInThroughProductionUi(): Promise<void> {
  await waitForSelector('[data-testid="admin-password-login-form"]')
  await fill('#admin-identifier', identifier)
  await fill('#admin-password', password)
  // The consent may survive a re-login round; only tick it when unticked.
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
}

/** Home after a sign-in: the wizard leaves once the session persisted. */
async function waitForHomeAfterSignIn(): Promise<void> {
  await waitForGone('[data-testid="onboarding-wizard"]')
  await waitForDirectEntry(HOME_TITLE_SELECTOR, SELECT_SCREEN_SELECTOR, 'Home after sign-in')
  await waitForSelector(CURRENT_SPACE_SELECTOR)
}

async function assertActiveSpace(name: string, where: string): Promise<void> {
  const label = await textOf(CURRENT_SPACE_SELECTOR)
  if (!label.includes(name)) {
    throw new Error(`${where}: active space label is ${JSON.stringify(label)}, expected ${JSON.stringify(name)}`)
  }
}

async function readDeviceIdentity(): Promise<string> {
  if (!existsSync(deviceIdentityPath)) {
    throw new Error(`device-identity.json is missing in the config dir after a logged-in boot: ${deviceIdentityPath}`)
  }
  const parsed: unknown = JSON.parse(readFileSync(deviceIdentityPath, 'utf8'))
  const deviceId = (parsed as Record<string, unknown>)?.deviceId
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceId)) {
    throw new Error(`device-identity.json holds no valid v4 deviceId: ${JSON.stringify(parsed)}`)
  }
  return deviceId
}

async function assertCredentialsPresent(where: string): Promise<void> {
  const tokens = await getCredentialManager().getAdminTokens()
  if (!tokens) throw new Error(`${where}: Admin tokens are gone from the encrypted store`)
  if (!existsSync(credentialsPath)) throw new Error(`${where}: credentials.enc was wiped`)
  const encrypted = readFileSync(credentialsPath)
  if (!encrypted.subarray(0, 8).equals(Buffer.from('POLOAI1\0'))) {
    throw new Error(`${where}: credentials.enc is not encrypted credential storage`)
  }
}

async function assertCredentialsWiped(where: string): Promise<void> {
  const manager = getCredentialManager()
  const tokens = await manager.getAdminTokens()
  if (tokens) throw new Error(`${where}: a definite refusal must delete the stored credentials`)
  // The encrypted store FILE is the container and stays; the Admin credential
  // entry inside it must be verifiably absent.
  const presence = await manager.inspectAdminCredentialPresence()
  if (presence.status !== 'absent') {
    throw new Error(`${where}: Admin credential presence is ${JSON.stringify(presence.status)} after the definite refusal`)
  }
}

/**
 * Setup boot: the first login commits the account's default space and lands
 * on Home. S1/S2 use the two-space list, where the bootstrap commits the
 * first ACTIVE enterprise — space A (SP-01) — straight through (POO-203
 * direct-enter); every other scenario runs on the personal-only list. This
 * is the committed state the scenario's relaunch builds on.
 */
async function runSetup(): Promise<void> {
  const twoSpace = scenario === 's1-relaunch-stored-space' || scenario === 's2-logout-relogin-memory'
  const expectedSpaceName = twoSpace ? SPACE_A_NAME : PERSONAL_SPACE_NAME
  const expectedSpaceId = twoSpace ? SPACE_A_ID : PERSONAL_SPACE_ID
  await waitForLoginPage()
  await signInThroughProductionUi()
  await waitForHomeAfterSignIn()
  await assertActiveSpace(expectedSpaceName, 'setup boot after first login')
  if (!existsSync(credentialsPath)) throw new Error('Sign-in did not persist credentials.enc')
  const deviceId = await readDeviceIdentity()
  await capture('home')
  emit('setup_done', { deviceId, activeSpaceId: expectedSpaceId, activeSpaceName: expectedSpaceName })
}

/** S1 (SP-01): the relaunch must restore the stored space directly. */
async function runS1Assert(): Promise<void> {
  await waitForDirectEntry(HOME_TITLE_SELECTOR, SELECT_SCREEN_SELECTOR, 'relaunch direct Home')
  await waitForSelector(CURRENT_SPACE_SELECTOR)
  await assertNoLoginSurface('S1 relaunch')
  await assertActiveSpace(SPACE_A_NAME, 'S1 relaunch')
  await assertCredentialsPresent('S1 relaunch')
  await capture('relaunched-home')
  emit('space_restored', { activeSpaceId: SPACE_A_ID })
}

/**
 * S2 (SP-03 + LS-12): logout via the account menu, sign in again, land in
 * space A without the gate; the device identity survives the two boots.
 * The logout entry adapts to the relaunch surface the branch under test
 * shows (Home sidebar menu, or the space-select screen's logout — both are
 * the same adminLogout RPC path) and the choice is reported.
 */
async function runS2Assert(): Promise<void> {
  const surface = await waitForValue('the relaunch surface (Home or the space-select gate)', async () => {
    const state = await evaluate<{ home: boolean; select: boolean }>(`
      (() => ({
        home: Boolean(document.querySelector(${JSON.stringify(HOME_TITLE_SELECTOR)})),
        select: Boolean(document.querySelector(${JSON.stringify(SELECT_SCREEN_SELECTOR)})),
      }))()
    `)
    return state.home || state.select ? state : null
  })
  if (surface.select && !surface.home) {
    // The space-select gate on relaunch means stored-space direct entry is
    // not implemented on this tree (POO-313); its logout entry still reaches
    // the same adminLogout RPC path — record the deviation instead of
    // failing the logout/relogin assertions here (S1 owns the gate).
    emit('relaunch_gate_present', { note: 'space-select gate on relaunch; logging out from the gate surface' })
    await click('[data-testid="product-space-select-logout"]')
  } else {
    // Integrated Home (with POO-313) renders the top-bar account bubble; the
    // left sidebar is not present on this surface. The logout item is
    // identified by its localized label and is guarded by a confirm dialog.
    await waitForSelector('[data-testid="topbar-account"]')
    await click('[data-testid="topbar-account"]')
    await waitFor('the logout menu item', () => evaluate<boolean>(`
      Boolean([...document.querySelectorAll('[role="menuitem"]')]
        .find((el) => el.textContent?.trim() === ${JSON.stringify(LOGOUT_LABEL)}))
    `))
    await evaluate<void>(`
      [...document.querySelectorAll('[role="menuitem"]')]
        .find((el) => el.textContent?.trim() === ${JSON.stringify(LOGOUT_LABEL)})
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    `)
    await waitForSelector('[data-testid="topbar-logout-confirm"]')
    await click('[data-testid="confirm-dialog-action"]')
  }

  // The account menu RPC path must clear the encrypted credentials.
  await waitForSelector(LOGIN_STEP_SELECTOR)
  await waitForSelector('[data-testid="admin-password-login-form"]')
  if (await getCredentialManager().getAdminTokens()) {
    throw new Error('Logout did not clear the encrypted Admin credentials')
  }
  emit('logged_out')

  await signInThroughProductionUi()
  // SP-03: re-login enters space A directly, without the space-select gate.
  await waitForDirectEntry(HOME_TITLE_SELECTOR, SELECT_SCREEN_SELECTOR, 're-login direct entry')
  await waitForSelector(CURRENT_SPACE_SELECTOR)
  await assertActiveSpace(SPACE_A_NAME, 'S2 re-login')
  await assertCredentialsPresent('S2 re-login')
  await capture('relogged-home')
  emit('space_restored_after_relogin')

  // LS-12 client side: the identity file must still hold the setup boot's
  // deviceId (the driver cross-checks both boots' values against each other).
  const deviceId = await readDeviceIdentity()
  emit('device_identity_stable', { deviceId })
}

/**
 * S3 (LS-06): the stored access token expired during the inter-boot gap; the
 * fixture already answered the first refresh with 429 + Retry-After (armed by
 * the driver) and the next one succeeds. The client must stay logged in and
 * recover — no login screen, credentials kept.
 */
async function runS3Assert(): Promise<void> {
  await waitForDirectEntry(HOME_TITLE_SELECTOR, SELECT_SCREEN_SELECTOR, 'S3 Home despite refresh 429')
  await waitForSelector(CURRENT_SPACE_SELECTOR)
  await assertNoLoginSurface('S3 after refresh 429')
  await assertActiveSpace(PERSONAL_SPACE_NAME, 'S3')
  await assertCredentialsPresent('S3 after refresh 429')
  await capture('home-after-429-recovery')
  emit('session_kept', { note: 'refresh 429 (temporary) kept the session; a later refresh recovered online' })
}

/**
 * S4 (LS-07): the compute-connection sync hit a bare 403 (armed by the
 * driver). Feature-level failure only: Home is still entered, no login or
 * kicked surface, credentials and tokens intact, and the fixture saw no
 * second login.
 */
async function runS4Assert(): Promise<void> {
  await waitForDirectEntry(HOME_TITLE_SELECTOR, SELECT_SCREEN_SELECTOR, 'S4 Home despite business 403')
  await waitForSelector(CURRENT_SPACE_SELECTOR)
  await assertNoLoginSurface('S4 after business 403')
  await assertCredentialsPresent('S4 after business 403')
  await capture('home-after-business-403')
  emit('session_kept', { note: 'bare 403 on /api/llm-connections stayed a feature-level error' })
}

/**
 * S5 (LS-09): validate answers 401 token_revoked (armed by the driver). The
 * definite refusal deletes the credentials and the kicked screen shows;
 * signing in again from it works.
 */
async function runS5Assert(): Promise<void> {
  await waitForSelector(`section[aria-label="${COPY.kickedAriaLabel}"]`)
  await assertCredentialsWiped('S5 kicked')
  // The kicked branch must be the visible face — not the plain login step.
  const kickedState = await evaluate<{ login: boolean; kicked: boolean }>(`
    (() => ({
      login: Boolean(document.querySelector('[data-testid="admin-login-step"]')),
      kicked: Boolean(document.querySelector('section[aria-label=${JSON.stringify(COPY.kickedAriaLabel)}]')),
    }))()
  `)
  if (!kickedState.kicked || kickedState.login) {
    throw new Error(`S5: expected the kicked screen without the login step: ${JSON.stringify(kickedState)}`)
  }
  await capture('kicked')
  emit('kicked_shown')

  await click(`section[aria-label="${COPY.kickedAriaLabel}"] button`)
  await waitForLoginPage()
  // The driver disarms the validate fault when the next login arrives.
  await signInThroughProductionUi()
  await waitForHomeAfterSignIn()
  await assertCredentialsPresent('S5 re-login')
  await capture('home-after-relogin')
  emit('relogged_in_after_kick')
}

/**
 * S6 (LS-02): validate answers 401 token_expired (armed by the driver). The
 * login page must open carrying the shipped session-expired copy (the
 * TOKEN_EXPIRED branch of handleAdminAuthFailure), not the kicked screen.
 */
async function runS6Assert(): Promise<void> {
  await waitForSelector(LOGIN_STEP_SELECTOR)
  await waitForSelector('[data-testid="admin-password-login-form"]')
  const message = await evaluate<string>(`
    (() => {
      const alert = document.querySelector('[data-testid="admin-login-step"] [role="alert"]')
      return alert?.textContent ?? ''
    })()
  `)
  if (!message.includes(COPY.sessionExpired)) {
    const stepText = await textOf(LOGIN_STEP_SELECTOR)
    throw new Error(`S6: login page does not carry the session-expired copy: alert=${JSON.stringify(message)} step=${JSON.stringify(stepText.slice(0, 600))}`)
  }
  const kicked = await evaluate<boolean>(`Boolean(document.querySelector('section[aria-label=${JSON.stringify(COPY.kickedAriaLabel)}]'))`)
  if (kicked) throw new Error('S6: idle expiry must not show the kicked screen')
  await capture('login-expired-message')
  emit('session_expired_copy_shown', { message: message.trim() })
}

/**
 * S7 (SP-08): the fixture is DOWN for this boot (driver stopped it). The
 * stored verified snapshot must restore the last space directly as a
 * read-only offline view — no login screen, no gate, and the catalog's
 * connection-failed face (「Polo 无法连接服务器…」with its explicit retry) —
 * and the view must recover once the fixture returns (driver restarts it on
 * the offline_view_reached event; recovery rides the production retry).
 */
async function runS7Assert(): Promise<void> {
  await waitForDirectEntry(HOME_TITLE_SELECTOR, SELECT_SCREEN_SELECTOR, 'S7 offline direct Home')
  await waitForSelector(CURRENT_SPACE_SELECTOR)
  await assertActiveSpace(PERSONAL_SPACE_NAME, 'S7 offline view')
  await assertNoLoginSurface('S7 offline view')
  // The read-only degradation face: the directory cannot load while offline.
  await waitForSelector(LOAD_FAILED_SELECTOR)
  const offlineCopy = await textOf(LOAD_FAILED_SELECTOR)
  if (!offlineCopy.includes('Polo 无法连接服务器')) {
    throw new Error(`S7: the load-failed face does not carry the offline copy: ${JSON.stringify(offlineCopy)}`)
  }
  await assertCredentialsPresent('S7 offline view')
  await capture('offline-view')
  emit('offline_view_reached')
  console.log(JSON.stringify({ event: 'session_persistence_e2e', scenario, boot, phase: 'waiting_for_fixture' }))

  // The driver restarts the fixture once it sees offline_view_reached; poll
  // until the loopback admin answers again, then drive the production retry.
  const runtimeFetch = globalThis.fetch
  await waitFor('the admin fixture to come back', async () => {
    try {
      const response = await runtimeFetch(`${adminBaseUrl}/api/auth/config`, { method: 'GET' })
      return response.ok
    } catch {
      return false
    }
  }, 90_000)
  emit('fixture_back')

  await click(`${LOAD_FAILED_SELECTOR} button`)
  await waitFor(`${LOAD_FAILED_SELECTOR} to disappear`, () => evaluate<boolean>(
    `!document.querySelector(${JSON.stringify(LOAD_FAILED_SELECTOR)})`,
  ), 30_000)
  await assertActiveSpace(PERSONAL_SPACE_NAME, 'S7 recovered')
  await assertNoLoginSurface('S7 recovered')
  await assertCredentialsPresent('S7 recovered')
  await capture('offline-recovered')
  emit('offline_recovered')
}

async function run(): Promise<void> {
  registerCoreRpcHandlers(rpcServer, createHandlerDependencies())
  // Production registration of the system/GUI slice (credentials inspection,
  // dialogs), same as the other native harnesses.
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

  if (boot === 'setup') await runSetup()
  else if (scenario === 's1-relaunch-stored-space') await runS1Assert()
  else if (scenario === 's2-logout-relogin-memory') await runS2Assert()
  else if (scenario === 's3-refresh-429-keeps-session') await runS3Assert()
  else if (scenario === 's4-business-403-keeps-session') await runS4Assert()
  else if (scenario === 's5-revoked-session-kicked') await runS5Assert()
  else if (scenario === 's6-idle-expired-message') await runS6Assert()
  else if (scenario === 's7-offline-relaunch-direct') await runS7Assert()
  else throw new Error(`Unknown session persistence E2E scenario: ${scenario}`)

  completed = true
  console.log(JSON.stringify({
    event: 'session_persistence_e2e_pass',
    scenario,
    boot,
    rendererEntry: rendererHtmlPath,
    productionUi: ['App', 'useOnboarding', 'AdminLoginStep', 'ProductSpaceSelectScreen', 'HomePage'],
    chain: ['production-renderer', 'production-preload', 'local-only-rpc', 'server-core-handler', 'admin-client', 'loopback-admin-fixture', 'encrypted-credentials'],
  }))
  app.quit()
}

async function diagnose(): Promise<void> {
  try {
    const renderer = await evaluate<Record<string, unknown>>(`(async () => ({
      loginStep: Boolean(document.querySelector('[data-testid="admin-login-step"]')),
      selectScreen: Boolean(document.querySelector('[data-testid="product-space-select-screen"]')),
      homeTitle: Boolean(document.querySelector('[data-testid="home-directory-title"]')),
      loadFailed: Boolean(document.querySelector('[data-testid="home-directory-load-failed"]')),
      currentSpaceLabel: document.querySelector('[data-testid="product-space-current-label"]')?.textContent ?? null,
      bodyExcerpt: document.body?.innerText?.slice(0, 800) ?? null,
    }))()`)
    console.error('[diagnose:renderer]', JSON.stringify(renderer))
  } catch (error) {
    console.error('[diagnose:renderer] unavailable', String(error))
  }
  try {
    console.error('[diagnose:main]', JSON.stringify({
      tokens: await getCredentialManager().getAdminTokens(),
      credentialsExists: existsSync(credentialsPath),
      deviceIdentity: existsSync(deviceIdentityPath) ? JSON.parse(readFileSync(deviceIdentityPath, 'utf8')) : null,
    }))
  } catch (error) {
    console.error('[diagnose:main] store inspection failed', String(error))
  }
}

const timeout = setTimeout(() => {
  if (!completed) {
    console.error('Session persistence E2E timed out')
    app.exit(1)
  }
}, 240_000)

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
