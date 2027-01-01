// Load user's shell environment first (before other imports that may use env)
// This ensures tools like Homebrew, nvm, etc. are available to the agent
import { loadShellEnv, registerShellEnvBaseline } from './shell-env'
loadShellEnv()

import { disconnectCliManagedClient, shutdownCliManagedBrokers } from '@polo-ai/server-core/runtime/cli-managed-broker'
import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, shell, webContents } from 'electron'
import { createHash, randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { hostname, homedir } from 'os'
import * as Sentry from '@sentry/electron/main'

import { initErrorReporting } from './error-reporting'

// Initialize error reporting as early as possible after app import. The
// ingest URL is baked in at build time via esbuild --define (same pattern as
// OAuth secrets); POO-222 K4 moved the wiring (session/screenshot/local
// variable opt-outs, scrubbing, the settings toggle gate and the diagnostic
// event forwarding) into ./error-reporting. Without an ingest URL nothing is
// initialized at all — no client, no network.
//
// NOTE: Source map upload is intentionally disabled. Stack traces in Sentry will show
// bundled/minified code. To enable source map upload in the future:
//   1. Add SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT to CI secrets
//   2. Re-enable the @sentry/vite-plugin in vite.config.ts (handles renderer maps)
//   3. Add @sentry/esbuild-plugin to scripts/electron-build-main.ts (handles main process maps)
initErrorReporting({
  ingestUrl: process.env.SENTRY_ELECTRON_INGEST_URL,
  environment: app.isPackaged ? 'production' : 'development',
  release: app.getVersion(),
  // Works in both production (baked via CI) and development (injected via
  // .env / 1Password). Filter by environment in the reporting dashboard.
  build: [process.env.SENTRY_ELECTRON_BUILD_NUMBER, process.env.SENTRY_ELECTRON_GIT_SHA]
    .filter(Boolean).join(' ') || undefined,
})

// Initialize i18n for main process (menus, dialogs, etc.)
import {
  setupI18n,
  i18n,
  resolveSupportedLanguage,
  translateRegistryMessage,
} from '@polo-ai/shared/i18n'
setupI18n()

// Set anonymous machine ID for Sentry user tracking (no PII — just a hash).
// Uses hostname + homedir to produce a stable per-machine identifier.
const machineId = createHash('sha256').update(hostname() + homedir()).digest('hex').slice(0, 16)
Sentry.setUser({ id: machineId })

// POO-223: turn on the always-on diagnostic log before anything else can fail.
// Writes the app_start record and reports how the previous run ended; a stale
// run marker means the last session crashed, was force-quit or lost power.
const diagRun = initDiagEvents()
// POO-573 (BOOT-04): arm the boot watchdog immediately — if the whenReady
// chain never walks to its end, diag.log records boot_watchdog_fired instead
// of leaving a silent dead boot indistinguishable from no boot at all.
armBootWatchdog()
// POO-413 (PERF-M1): the bootstrap entry enabled the V8 compile cache before
// this bundle could load; with the log running, record its outcome (status
// code and directory only — the handoff carries nothing else).
recordStartupCompileCacheStatus()
if (diagRun.prevRunExit === 'abnormal') {
  mainLog.warn(`[diag] previous run did not exit cleanly (started at ${diagRun.lastStartAt ?? 'unknown time'})`)
}
// POO-222 K4: with the log running, hook error reporting into its event
// stream (business failures, abnormal exit) and record the reporting status.
startErrorReportingForwarding()
// POO-224: every admin request from this process declares the desktop version
// and platform (x-polo-client / User-Agent) instead of the default `node`.
initAdminClientIdentity()

import { join, delimiter } from 'path'
import { existsSync, readFileSync } from 'fs'
import { RPC_CHANNELS, LEGACY_OPEN_DEEP_LINK_SCHEME } from '@polo-ai/shared/protocol'
import type { WorkspacesRecoveryNotice } from '@polo-ai/shared/protocol'
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces'
import { SessionManager, setSessionPlatform, setSessionRuntimeHooks } from '@polo-ai/server-core/sessions'
import { registerAllRpcHandlers } from './handlers/index'
import {
  clearClientActiveSession,
  cleanupSessionFileWatchForClient,
  registerCoreRpcHandlers,
} from '@polo-ai/server-core/handlers/rpc'
import type { PlatformServices } from '../runtime/platform'
import { createElectronPlatform } from './platform'
import type { HandlerDeps } from './handlers/handler-deps'
import { bootstrapServer, releaseServerLock } from '@polo-ai/server-core/bootstrap'
import { endAccountProductSpaceRuntimes } from './account-lifecycle'
import { schedulePaymentCenterRevokeAfter } from './payment-center'
import { scheduleAdminConsoleRevokeAfter } from './admin-console'
import { getCircleReturnCandidateStore } from './circle-return-candidate-store'
import { whenInitialSyncTrustedProductSpaceAccountRestored } from '@polo-ai/server-core/handlers/rpc'
import { createMessagingBootstrap, type MessagingBootstrapHandle } from '@polo-ai/messaging-gateway'
import { getCredentialManager } from '@polo-ai/shared/credentials'
import { initModelRefreshService, getModelRefreshService, setFetcherPlatform } from '@polo-ai/server-core/model-fetchers'
import { setSearchPlatform, setImageProcessor } from '@polo-ai/server-core/services'
import { getRuntimeActiveProductSpaceScope } from '@polo-ai/server-core/runtime/product-space-executions'
import { installExternalAccess } from './external-access'
import { createApplicationMenu, dispatchWebviewMenuShortcutAction, setCanvasGuestShortcutWiring } from './menu'
import { getGenUiCarrierSessionId } from './webview-security'
import { WindowManager } from './window-manager'
import { dedupeSavedWindows, loadWindowState, saveWindowState } from './window-state'
import { clearInterruptedSessionsRecord, consumeInterruptedSessions, recordProcessingSessionsForQuit, writeLastFreshNotifications } from './interrupted-sessions'
import { interceptQuitForRunningSessions, markQuitAutoConfirmed, resetQuitConfirmation, shouldRecreateWindowAfterQuitCancel } from './quit-confirm'
import {
  addWorkspace,
  getWorkspaces,
  getWorkspaceByNameOrId,
  initializeStoredConfigIfMissing,
  // POO-579 U2 (review 8): the default workspace folder/name literals are
  // shared with the recovery claim scan — one constant, one meaning.
  DEFAULT_WORKSPACE_FOLDER_NAME,
  DEFAULT_WORKSPACE_NAME,
  // POO-579 U2 (review 10, review round 2): the createInitialWindows
  // recovery-branch decision — shared, next to the semantics it decides on.
  decideWorkspaceStartupAction,
} from '@polo-ai/shared/config'
import type { StoredConfigInitOutcome } from '@polo-ai/shared/config'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { getDefaultWorkspacesDir } from '@polo-ai/shared/workspaces'
import { initializeDocs } from '@polo-ai/shared/docs'
import { initializeReleaseNotes } from '@polo-ai/shared/release-notes'
import { ensureDefaultPermissions } from '@polo-ai/shared/agent/permissions-config'
import { ensureToolIcons, ensurePresetThemes } from '@polo-ai/shared/config'
import { setBundledAssetsRoot } from '@polo-ai/shared/utils'
import { initializeBackendHostRuntime } from '@polo-ai/shared/agent/backend'
import { setPowerShellValidatorRoot } from '@polo-ai/shared/agent'
// POO-438: the warm assistant subprocess slot must not outlive the app.
import { disposeWarmPiSubprocess } from '@polo-ai/shared/agent/pi-warm-process'
import { handleDeepLink } from './deep-link'
import { describeDeepLinkForLog, describeUrlForLog } from './deep-link-log'
import { findDeepLinkArgument } from './deep-link-argv'
// POO-484/POO-580: DMG 双击自动安装（判定在单实例锁之前，见 :requestSingleInstanceLock 前的接入块）
import {
  focusInstalledCopyIfKnown,
  needsStartupHandoff,
  runStartupHandoff,
} from './dmg-auto-install'
import { getDeepLinkCallbackBridge } from './deep-link-callback-bridge'
import { BrowserPaneManager } from './browser-pane-manager'
import { BrowserAreaManager } from './browser-area-manager'
import { createCanvasTabsPersister } from './browser-area-canvas-persistence'
import { createBrowserControlInvoker, setLocalServerEndpoint } from './browser-overlay-control'
import { CanvasPopupManager } from './canvas-popup-manager'
import { registerShellBridge } from './shell-bridge'
import { OAuthFlowStore } from '@polo-ai/shared/auth'
import { registerThumbnailScheme, registerThumbnailHandler } from './thumbnail-protocol'
import { registerPoloFileScheme } from './browser-file-protocol'
import { registerBrowserFileTabClickIpc } from './handlers/browser-area'
import { createCanvasAppPathResolver } from './handlers/canvas'
import { createOpenFileScopeResolver, createOpenFileSessionDirResolver } from './open-file-scope'
import log, { isDebugMode, mainLog, getLogFilePath, getMessagingGatewayLogFilePath, messagingGatewayLog } from './logger'
import { setPerfEnabled, enableDebug } from '@polo-ai/shared/utils'
import { registerPiModelResolver } from '@polo-ai/shared/config'
import { getPiModelsForAuthProvider, getAllPiModels } from '@polo-ai/shared/config'
import { initNotificationService, initBadgeIcon, initInstanceBadge, updateBadgeCount } from './notifications'
import { checkForUpdatesOnLaunch, setAutoUpdateEventSink, isUpdating, setBeforeUpdateQuitHook } from './auto-update'
import { initAdminClientIdentity, armBootWatchdog, completeBootWatchdog, initDiagEvents, recordCredentialCheck, recordStartupCompileCacheStatus, shutdownDiagEvents, withDiagUpdateEvents } from './diag-events'
import { startErrorReportingForwarding } from './error-reporting'
import { WsRpcClient, type EventSink } from '@polo-ai/server-core/transport'
import { validateGitBashPath, checkVCRedistInstalled } from '@polo-ai/server-core/services'
import {
  getScopedLocalAppRuntimeRegistry,
  hasLocalAppRuntimeManager,
  resetLocalAppBillingChannel,
  shutdownLocalAppRuntime,
  teardownCoordinatorRuntimesForAccount,
  teardownCoordinatorRuntimesForCatalogScopes,
  teardownCoordinatorRuntimesForOrganization,
} from './local-app-runtime'
import { resolveBundledBunPath } from './local-app-runtime/runtime-paths'
// POO-486 U2: the Feishu connector bridge for the session tools' facade.
import { createDingtalkConnectorDataPlane } from './connectors/dingtalk-data-plane'
// POO-486 P1-5/P1-6/P2: the boot sweep, the WeChat card-mapping re-seed and
// the before-quit session cancel live in the connectors handler module.
import { backfillConnectorOwners, cancelAllConnectorSessions, rebuildWechatWorkspaceMappings, sweepStaleConnectingRows } from './handlers/connectors'
import { configureFeishuChannelOrchestrator, getFeishuChannelOrchestrator, type OrchestratorLogger } from './connectors/feishu-channel-orchestrator'
import { createFeishuConnectorDataPlane } from './connectors/feishu-data-plane'
import { configureWecomChannelOrchestrator, getWecomChannelOrchestrator } from './connectors/wecom-channel-orchestrator'

import { createWecomConnectorDataPlane } from './connectors/wecom-data-plane'
import { parseWecomCredentialValue, type WecomCredentials } from './connectors/wecom-driver'
import {
  removeElectronRuntimeDiscovery,
  writeElectronRuntimeDiscovery,
  type ElectronRuntimeDiscoveryWriteResult,
} from '@polo-ai/shared/runtime-discovery'
import {
  BeforeQuitCleanupCoordinator,
  canQuitAfterLocalAppShutdown,
} from './local-app-runtime/quit-guard'
import { handleQuitCancellation } from './local-app-runtime/quit-cancel-dialog'
import { installAssistantHostToolExecutor } from './host-tools/install'
import {
  getTerminalIntegrationStatus,
  shutdownTerminalIntegration,
  installTerminalIntegration,
  setTerminalSetupDismissed,
  toTerminalIntegrationErrorPayload,
  uninstallTerminalIntegration,
  type TerminalIntegrationOptions,
} from './terminal-integration'
import {
  executeTerminalIntegrationCommand,
  parseTerminalIntegrationCommand,
  TerminalIntegrationCommandParseError,
  type TerminalIntegrationCommand,
} from './terminal-integration-command'
import { TERMINAL_INTEGRATION_ERROR_KEYS } from '../shared/terminal-integration'
import type {
  TerminalIntegrationOperation,
  TerminalIntegrationResult,
} from '../shared/types'

// Initialize electron-log for renderer process support
log.initialize()

// Enable debug/perf in dev mode (running from source)
if (isDebugMode) {
  process.env.POLO_AI_DEBUG = '1'
  enableDebug()
  setPerfEnabled(true)
}

// Bundle CLI tools: resolve platform-specific uv binary and wrapper scripts.
// These are available to all agent Bash sessions via POLO_AI_UV, POLO_AI_SCRIPTS env vars
// and PATH prepend. uv auto-downloads Python 3.12 on first use (~5s, then cached).
{
  // In packaged app: resources are at process.resourcesPath/app/resources/
  // In dev: resources are at __dirname/../resources/ (sibling of dist/)
  const resourcesBase = app.isPackaged
    ? join(process.resourcesPath, 'app')
    : join(__dirname, '..')
  const platformKey = `${process.platform}-${process.arch}`
  const uvPlatformDir = join(resourcesBase, 'resources', 'bin', platformKey)
  const uvBinary = join(uvPlatformDir, process.platform === 'win32' ? 'uv.exe' : 'uv')
  const binDir = join(resourcesBase, 'resources', 'bin')
  const scriptsDir = join(resourcesBase, 'resources', 'scripts')

  const bundledUvExists = existsSync(uvBinary)
  const fallbackUv = bundledUvExists ? null : 'uv'

  // Runtime resolver hints for shared session tools
  process.env.POLO_AI_IS_PACKAGED = app.isPackaged ? '1' : '0'
  process.env.POLO_AI_RESOURCES_BASE = resourcesBase
  process.env.POLO_AI_APP_ROOT = app.isPackaged ? app.getAppPath() : process.cwd()

  process.env.POLO_AI_UV = bundledUvExists ? uvBinary : (fallbackUv ?? uvBinary)

  // Bun runtime (packaged builds should prefer bundled runtime over PATH)
  const bunBinary = resolveBundledBunPath({
    isPackaged: app.isPackaged,
    platform: process.platform,
    resourcesPath: process.resourcesPath,
    appResourcesBase: resourcesBase,
  })
  if (existsSync(bunBinary)) {
    process.env.POLO_AI_BUN = bunBinary
  } else if (!app.isPackaged) {
    process.env.POLO_AI_BUN = process.env.POLO_AI_BUN || 'bun'
  }

  process.env.POLO_AI_SCRIPTS = scriptsDir
  process.env.POLO_AI_COMMANDS_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'dist', 'cli', 'polo-cli.js')
    : join(process.cwd(), 'apps', 'cli', 'src', 'index.ts')
  process.env.POLO_AI_CLI_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'dist', 'cli', 'polo-cli.js')
    : join(process.cwd(), 'apps', 'cli', 'src', 'index.ts')
  process.env.POLO_AI_SERVER_ENTRY = app.isPackaged
    ? join(app.getAppPath(), 'dist', 'server', 'polo-server.js')
    : join(process.cwd(), 'packages', 'server', 'src', 'index.ts')
  process.env.POLO_AI_DESKTOP_EXECUTABLE = process.execPath
  if (process.platform === 'darwin') {
    process.env.POLO_AI_DESKTOP_APP = join(process.resourcesPath, '..', '..')
  }
  process.env.POLO_AI_COMMANDS_DOC_PATH = app.isPackaged
    ? join(resourcesBase, 'resources', 'docs', 'polo-ai.md')
    : join(process.cwd(), 'apps', 'electron', 'resources', 'docs', 'polo-ai.md')
  process.env.POLO_AI_CLI_DOC_PATH = process.env.POLO_AI_COMMANDS_DOC_PATH
  process.env.POLO_AI_AGENT_VERSION = app.getVersion()
  // Prepend both generic wrappers dir and platform uv dir:
  // - binDir exposes wrapper commands (pdf-tool, docx-tool, ...)
  // - uvPlatformDir exposes raw `uv` for direct shell usage / debugging
  process.env.PATH = `${binDir}${delimiter}${uvPlatformDir}${delimiter}${process.env.PATH}`
  // POO-413 review (H2): this process just layered its own bin dirs ON TOP of
  // the shell PATH the loader applied. Re-anchor the shell-env refresh guard
  // to the layered value — without it the guard (which compares against the
  // raw cached-applied value) would refuse every fold-back, and a PATH that
  // changed outside the hashed startup files would stay stale for this whole
  // process. The layer prefix is remembered and kept in front when a fresh
  // PATH folds in.
  registerShellEnvBaseline(['PATH'])

  if (!bundledUvExists) {
    mainLog.warn('Bundled uv binary missing, CLI document tools may fail unless uv is available on PATH.', {
      expectedUvPath: uvBinary,
      usingPoloAiUv: process.env.POLO_AI_UV,
    })
  }

  if (isDebugMode) {
    mainLog.info('CLI tools configured:', { uvBinary: process.env.POLO_AI_UV, binDir, scriptsDir, bundledUvExists })
  }
}

// Windows and AppImage launchers enter here for terminal commands. Run the
// packaged CLI with the embedded Bun runtime without initializing any windows.
const poloCliArgIndex = process.argv.indexOf('--polo-cli')
if (poloCliArgIndex >= 0) {
  const bun = process.env.POLO_AI_BUN
  const entry = process.env.POLO_AI_CLI_ENTRY
  if (!bun || !entry || !existsSync(bun) || !existsSync(entry)) {
    const systemLocale = Intl.DateTimeFormat().resolvedOptions().locale
    process.stderr.write(
      `[POLO_E_TERMINAL_FILES_MISSING] ${translateRegistryMessage(systemLocale, 'cli.terminalFilesMissing')}\n`,
    )
    process.exit(1)
  }
  const result = spawnSync(bun, ['run', entry, ...process.argv.slice(poloCliArgIndex + 1)], {
    stdio: 'inherit',
    // Match the self-relative packaged launcher: CLI snapshots need bundled
    // defaults before normal desktop initialization calls setBundledAssetsRoot.
    env: {
      ...process.env,
      ...(app.isPackaged ? {
        POLO_AI_RESOURCES_PATH: join(app.getAppPath(), 'dist', 'resources'),
        POLO_AI_BUNDLED_ASSETS_ROOT: join(app.getAppPath(), 'dist'),
        POLO_AI_IS_PACKAGED: 'true',
      } : {}),
      POLO_AI_CLI_JSON_ONLY: process.env.POLO_AI_CLI_JSON_ONLY ?? '1',
    },
    cwd: process.cwd(),
  })
  process.exit(result.status ?? 1)
}

// Register Pi model resolver so llm-connections.ts can resolve Pi models
// without importing @mariozechner/pi-ai (which breaks the Vite renderer build)
registerPiModelResolver((piAuthProvider) =>
  piAuthProvider ? getPiModelsForAuthProvider(piAuthProvider) : getAllPiModels()
)

// Custom URL scheme for deeplinks (e.g., poloai://auth-complete)
// Supports multi-instance dev: POLO_AI_DEEPLINK_SCHEME env var (poloai1, poloai2, etc.)
const DEEPLINK_SCHEME = process.env.POLO_AI_DEEPLINK_SCHEME || 'poloai'

let windowManager: WindowManager | null = null
let sessionManager: SessionManager | null = null
let browserPaneManager: BrowserPaneManager | null = null
let browserAreaManager: BrowserAreaManager | null = null
let canvasPopupManager: CanvasPopupManager | null = null
// POO-341: the canvas-tab persistence (debounced per session; flushed on
// quit) — created once, injected into the area manager and drained in
// before-quit. Construction touches only the shared config store and the
// main logger (electron-log) — the electron/session seams (windowManager's
// quit flag, the resolver's session context) arrive later via injection.
const canvasTabsPersister = createCanvasTabsPersister()
let oauthFlowStore: OAuthFlowStore | null = null
let moduleSink: EventSink | null = null
let moduleClientResolver: ((webContentsId: number) => string | undefined) | null = null
let adminResumeValidationInFlight: Promise<void> | null = null
const electronRuntimeInstance = {
  instanceId: randomUUID(),
  startedAt: new Date().toISOString(),
}
let publishedElectronRuntime: ElectronRuntimeDiscoveryWriteResult | null = null

const ADMIN_REAUTH_REQUIRED_CHANNEL = 'admin:reauthRequired'

// ---------------------------------------------------------------------------
// POO-579 U2 (review 2): workspace recovery notice — PULL, not push.
//
// createInitialWindows decides the recovery outcome before any window exists,
// and a renderer may take longer than any fixed retry schedule to mount —
// the old push + 1.5s/5s retimer mechanism dropped the notice whenever the
// renderer booted slower than the last retry. The notice now parks in
// `pendingWorkspacesRecoveryNotice` and is handed to whichever renderer
// invokes `workspaces:recoveryTake` first (handler registered beside the
// settings trio below, once bootstrapServer resolved); the take returns it
// and clears it, so exactly one window tells the user 「工作区已重置」.
// A renderer that finds nothing pending gets null. The diag event
// `config_recovered` is unrelated and unaffected.
// ---------------------------------------------------------------------------
let pendingWorkspacesRecoveryNotice: WorkspacesRecoveryNotice | null = null

function parkWorkspacesRecoveryNotice(notice: WorkspacesRecoveryNotice): void {
  pendingWorkspacesRecoveryNotice = notice
  mainLog.info('[workspace-recovery] parked recovery notice:', notice.source)
}

/** One-shot take: return the parked notice and clear it (null when none). */
function takeWorkspacesRecoveryNotice(): WorkspacesRecoveryNotice | null {
  const notice = pendingWorkspacesRecoveryNotice
  pendingWorkspacesRecoveryNotice = null
  if (notice) mainLog.info('[workspace-recovery] renderer took recovery notice:', notice.source)
  return notice
}

// POO-579 U2 (review 1): the config-init outcome captured by the bootstrap
// (single authoritative initialization) and consumed by createInitialWindows.
// Null until bootstrapServer resolves; the startup path falls back to running
// the initialization itself when bootstrap never got there.
let bootstrapConfigInit: StoredConfigInitOutcome | null = null

// Messaging gateway: the bootstrap handle is created once sessionManager is
// available (inside createHandlerDeps) and populated with the WS publisher
// after bootstrapServer resolves. Both hosts (Electron + standalone) wire
// through createMessagingBootstrap — do not construct MessagingGatewayRegistry
// directly.
let messagingHandle: MessagingBootstrapHandle | null = null

function terminalIntegrationOptions(): TerminalIntegrationOptions {
  return {
    platform: process.platform,
    homeDir: process.env.POLO_AI_TERMINAL_HOME,
    shell: process.env.SHELL,
    resourcesPath: process.resourcesPath,
    appExecutable: process.execPath,
    appVersion: app.getVersion(),
  }
}

async function terminalIntegrationIpcResult(
  operation: TerminalIntegrationOperation,
  run: () => ReturnType<typeof getTerminalIntegrationStatus>,
): Promise<TerminalIntegrationResult> {
  try {
    return { success: true, status: await run() }
  } catch (error) {
    mainLog.error(`[terminal-integration] ${operation} failed`, error)
    return {
      success: false,
      ...toTerminalIntegrationErrorPayload(error, operation),
    }
  }
}

async function validateAdminSessionAfterResume(args: {
  protocol: 'ws' | 'wss'
  port: number
  token: string
  tlsRejectUnauthorized: boolean
}): Promise<void> {
  if (adminResumeValidationInFlight) {
    return adminResumeValidationInFlight
  }

  adminResumeValidationInFlight = (async () => {
    const client = new WsRpcClient(`${args.protocol}://127.0.0.1:${args.port}`, {
      token: args.token,
      autoReconnect: false,
      mode: 'local',
      tlsRejectUnauthorized: args.tlsRejectUnauthorized,
      requestTimeout: 15_000,
      connectTimeout: 10_000,
    })

    try {
      const validation = await client.invoke(RPC_CHANNELS.admin.VALIDATE)
      if (!validation?.loggedIn) {
        const authState = await client.invoke(RPC_CHANNELS.onboarding.GET_AUTH_STATE).catch(() => null)
        if (authState?.setupNeeds?.needsAdminLogin) {
          moduleSink?.(ADMIN_REAUTH_REQUIRED_CHANNEL, { to: 'all' }, validation ?? { loggedIn: false })
        }
      }
    } catch (error) {
      mainLog.warn('[Admin] resume validation failed:', error instanceof Error ? error.message : String(error))
      const authState = await client.invoke(RPC_CHANNELS.onboarding.GET_AUTH_STATE).catch(() => null)
      if (authState?.setupNeeds?.needsAdminLogin) {
        moduleSink?.(ADMIN_REAUTH_REQUIRED_CHANNEL, { to: 'all' }, { loggedIn: false })
      }
    } finally {
      client.destroy()
      adminResumeValidationInFlight = null
    }
  })()

  return adminResumeValidationInFlight
}

// Store pending deep link if app not ready yet (cold start)
let pendingDeepLink: string | null = null
let terminalIntegrationCommand: TerminalIntegrationCommand | null = null
let terminalIntegrationCommandParseError: TerminalIntegrationCommandParseError | null = null
try {
  terminalIntegrationCommand = parseTerminalIntegrationCommand(process.argv)
} catch (error) {
  if (error instanceof TerminalIntegrationCommandParseError) {
    terminalIntegrationCommandParseError = error
  } else {
    throw error
  }
}

// Set app name early (before app.whenReady) to ensure correct macOS menu bar title
// Supports multi-instance dev: POLO_AI_APP_NAME env var (e.g., "Polo AI [1]")
app.setName(process.env.POLO_AI_APP_NAME || 'Polo AI')

// Register as default protocol client for poloai:// URLs
// This must be done before app.whenReady() on some platforms
if (process.defaultApp) {
  // Development mode: need to pass the app path
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(DEEPLINK_SCHEME, process.execPath, [process.argv[1]])
    // Legacy published provider entry (polo://open, F1 G6): best-effort
    // registration keeps the already-published browser "打开 Polo" entry
    // launching the desktop app. Launch compat ONLY — parseDeepLink never
    // derives a navigation target from the legacy scheme
    // (P70-RETURN-BRIDGE-01).
    try {
      app.setAsDefaultProtocolClient(LEGACY_OPEN_DEEP_LINK_SCHEME, process.execPath, [process.argv[1]])
    } catch (error) {
      mainLog.warn('[DeepLink] Legacy scheme registration failed:', error instanceof Error ? error.message : String(error))
    }
  }
} else {
  // Production mode
  app.setAsDefaultProtocolClient(DEEPLINK_SCHEME)
  // Legacy published provider entry (polo://open) — see the dev branch above.
  try {
    app.setAsDefaultProtocolClient(LEGACY_OPEN_DEEP_LINK_SCHEME)
  } catch (error) {
    mainLog.warn('[DeepLink] Legacy scheme registration failed:', error instanceof Error ? error.message : String(error))
  }
}

// Apply network proxy settings early (Node-level only — Electron sessions require app.whenReady)
import { applyConfiguredProxySettings } from './network-proxy'
void applyConfiguredProxySettings()

// Accept self-signed / untrusted certificates when connecting to a user-configured remote server.
// Only bypasses cert validation for the exact POLO_AI_SERVER_URL origin — all other connections
// use standard certificate verification. Without this, wss:// to self-signed servers fails with
// ERR_CERT_AUTHORITY_INVALID because Chromium's WebSocket rejects untrusted certs.
//
// Electron's certificate-error always reports URLs with https:// scheme, so we normalize
// wss:// → https:// (and ws:// → http://) to ensure origins compare correctly.
function normalizeOriginForCert(urlStr: string): string {
  const u = new URL(urlStr)
  if (u.protocol === 'wss:') u.protocol = 'https:'
  else if (u.protocol === 'ws:') u.protocol = 'http:'
  return u.origin
}

if (process.env.POLO_AI_SERVER_URL) {
  let serverOrigin: string | undefined
  try {
    serverOrigin = normalizeOriginForCert(process.env.POLO_AI_SERVER_URL)
  } catch {
    // Invalid URL — will fail later during connection, no need to handle here
  }
  if (serverOrigin) {
    app.on('certificate-error', (event, _webContents, url, _error, _certificate, callback) => {
      try {
        if (normalizeOriginForCert(url) === serverOrigin) {
          event.preventDefault()
          callback(true)
          return
        }
      } catch {
        // URL parse failure — fall through to default rejection
      }
      callback(false)
    })
  }
}

// Register thumbnail:// custom protocol for file preview thumbnails in the sidebar.
// Must happen before app.whenReady() — Electron requires early scheme registration.
registerThumbnailScheme()

// POO-265 U8: register the polo-file:// scheme (file tabs, Plan decision F).
// Must happen before app.whenReady() too; the per-session handler + filter
// install on the `browser-file-tab` partition happens lazily when
// BrowserPaneManager creates the first file tab.
registerPoloFileScheme()

// Handle deeplink on macOS (when app is already running)
app.on('open-url', (event, url) => {
  event.preventDefault()
  mainLog.info('Received deeplink', describeDeepLinkForLog(url))

  if (windowManager) {
    handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined).catch(() => {
      mainLog.error('Failed to handle deep link', describeDeepLinkForLog(url))
    })
  } else {
    // App not ready - store for later
    pendingDeepLink = url
  }
})

// POO_AI_INSTANCE (scripts/electron-dev.ts multi-instance dev): isolate the
// single-instance lock per instance. The config dir is instance-scoped but
// Electron's userData is not, so a second instance would otherwise quit
// instantly on the shared lock while another worktree's dev app is running.
const devInstanceNum = process.env.POLO_AI_INSTANCE
if (devInstanceNum && /^\d+$/.test(devInstanceNum)) {
  app.setPath('userData', join(app.getPath('userData'), `instance-${devInstanceNum}`))
}

// POO-484/POO-580: DMG 双击自动安装 —— 判定必须在 requestSingleInstanceLock()
// 之前：已装旧版在跑时持着 Electron 单实例锁，DMG 副本此刻抢锁会被当成第二
// 实例直接 quit（表现为「双击没反应，只是旧窗口被聚焦」）。needsStartupHandoff
// 是同步 existsSync 级快速路径，正常启动零打扰；交接本身异步进行。主进程
// 打包产物是 CJS（entry.cjs → main.cjs），顶层不能 await，所以交接结论经
// promise 分发：handed_off 已 exit(0)，continue 才走 startNormalMain()。
// POO-580：只读卷兜底确认框移除，双击免确认 —— 判定矩阵收敛为「有标记或
// translocated → 静默安装；其余（含 /Volumes 只读无标记的老拖拽式 DMG，以及
// 无隔离属性或经 Finder 移动的普通目录副本；带隔离属性、未经 Finder 移动就
// 启动的副本如 zip 解压后直接双击，会被 translocation → 按矩阵静默安装）
// → 正常启动，不弹框不安装」，不适用的语境为 null（直通正常启动）。
const dmgStartupHandoff: Promise<'handed_off' | 'continue'> | null = needsStartupHandoff()
  ? runStartupHandoff()
  : null

/**
 * POO-484: 「锁之后」的启动体（单实例锁 + second-instance 处理）。无交接时
 * 同步执行（与改动前时序一致）；有交接时等结论再执行。
 */
function startNormalMain(): void {
  const gotTheLock = app.requestSingleInstanceLock()
  if (!gotTheLock) {
    // 交接场景下抢不到锁 = 已装实例在跑：聚焦已装副本再按现状退出。
    if (dmgStartupHandoff) focusInstalledCopyIfKnown()
    app.quit()
    return
  }
  if (process.platform !== 'darwin') {
    const initialUrl = findDeepLinkArgument(process.argv, DEEPLINK_SCHEME)
    if (initialUrl) {
      mainLog.info('Received deeplink from initial argv', describeDeepLinkForLog(initialUrl))
      pendingDeepLink = initialUrl
    }
  }

  app.on('second-instance', (_event, commandLine, _workingDirectory) => {
    // Someone tried to run a second instance, we should focus our window.
    // On Windows/Linux, the deeplink is in commandLine
    const url = findDeepLinkArgument(commandLine, DEEPLINK_SCHEME)
    if (url && windowManager) {
      mainLog.info('Received deeplink from second instance', describeDeepLinkForLog(url))
      handleDeepLink(url, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined).catch(() => {
        mainLog.error('Failed to handle deep link', describeDeepLinkForLog(url))
      })
    } else if (windowManager) {
      // No deep link - just focus the first window
      const windows = windowManager.getAllWindows()
      if (windows.length > 0) {
        const win = windows[0].window
        if (win.isMinimized()) win.restore()
        win.focus()
      } else {
        // POO-469 B1: a cancelled quit-confirm can leave the app alive with
        // zero windows (Windows/Linux last-window close was the trigger). A
        // second launch attempt is the user asking for a visible app —
        // rebuild the main window instead of silently doing nothing.
        mainLog.info('[quit-confirm] second instance with no windows; recreating main window')
        recreateMainWindowFromSavedState()
      }
    }
  })
}

// POO-484/POO-580: 交接结论分发。handed_off = 交接已完成并 exit(0)，不再往下
// 走；continue（用户选「先这样用」/交接异常）→ 正常启动。.catch 先于
// whenReady 的 await 注册，保证兜底时锁的获取仍先于 whenReady 主体。
if (dmgStartupHandoff) {
  void dmgStartupHandoff.then((outcome) => {
    if (outcome === 'handed_off') return
    startNormalMain()
  }).catch((error) => {
    mainLog.error('[dmg-install] startup handoff promise rejected, continuing normal startup', error)
    startNormalMain()
  })
} else {
  startNormalMain()
}

// Helper to create initial windows on startup
async function createInitialWindows(): Promise<void> {
  if (!windowManager) return

  // Load saved window state
  const savedState = loadWindowState()
  let workspaces = getWorkspaces()

  // If no workspaces exist, create default "My Workspace" on first run
  if (workspaces.length === 0) {
    // POO-579 U2 (review 1): consume the bootstrap's config-init outcome —
    // the single authoritative initialization that already ran before any
    // window existed. A second initializeStoredConfigIfMissing here could
    // never observe the init action, so the outcome travels on the
    // bootstrapServer instance instead. Fall back to running the
    // initialization only when bootstrap never got there.
    const configInit: StoredConfigInitOutcome = bootstrapConfigInit ?? initializeStoredConfigIfMissing({
      workspaces: [],
      activeWorkspaceId: null,
      activeSessionId: null,
    })
    workspaces = getWorkspaces() // Refresh — recovery may have restored entries

    // POO-579 U2 (review 10): the branch decision is a pure, unit-tested
    // function — entries win over the default workspace (review 7), and the
    // notice fires only for a fresh identity created despite prior data.
    const action = decideWorkspaceStartupAction(workspaces.length, configInit)
    if (action.kind === 'use-recovered') {
      mainLog.info(`Recovered workspace configuration during startup (${workspaces.length} workspace(s)); no notice shown`)
    } else {
      const defaultPath = join(getDefaultWorkspacesDir(), DEFAULT_WORKSPACE_FOLDER_NAME)
      addWorkspace({ rootPath: defaultPath, name: DEFAULT_WORKSPACE_NAME })
      workspaces = getWorkspaces() // Refresh after creation
      // The renderer pulls the parked notice via workspaces:recoveryTake
      // (review 2); only this `created`-despite-traces case ever parks one.
      if (action.notice) {
        parkWorkspacesRecoveryNotice(action.notice)
      }
      mainLog.info('Created default workspace on first run')
    }
  }

  const validWorkspaceIds = workspaces.map(ws => ws.id)

  if (savedState?.windows.length) {
    // Restore windows from saved state. POO-265 U6 r1 (review M1): at most one
    // window per workspace — a state written by a pre-fix build can carry a
    // carrier window as a second `type: 'main'` entry; restoring both would
    // open duplicate main windows for the same workspace.
    let restoredCount = 0

    for (const saved of dedupeSavedWindows(savedState.windows)) {
      // Skip invalid workspaces
      if (!validWorkspaceIds.includes(saved.workspaceId)) continue

      // Restore main window with focused mode if it was saved
      mainLog.info(
        `Restoring window: workspaceId=${saved.workspaceId}, focused=${saved.focused ?? false}`,
        describeUrlForLog(saved.url ?? 'none'),
      )
      const win = windowManager.createWindow({
        workspaceId: saved.workspaceId,
        focused: saved.focused,
        restoreUrl: saved.url,
      })
      win.setBounds(saved.bounds)

      restoredCount++
    }

    if (restoredCount > 0) {
      mainLog.info(`Restored ${restoredCount} window(s) from saved state`)
      return
    }
  }

  // Default: open window for first workspace
  windowManager.createWindow({ workspaceId: workspaces[0].id })
  mainLog.info(`Created window for first workspace: ${workspaces[0].name}`)
}

app.whenReady().then(async () => {
  // POO-484: 安装交接进行中时，正常启动主体等交接结论再走。handed_off 已
  // exit(0)（进度窗已关、诊断已写干净退出标），这里直接返回；continue 的
  // 锁获取在 startNormalMain（交接 promise 的 then/catch）里先行完成。
  if (dmgStartupHandoff) {
    try {
      if (await dmgStartupHandoff === 'handed_off') return
    } catch {
      // startNormalMain 已由更早注册的 .catch 调度，这里继续即可。
    }
  }

  if (terminalIntegrationCommand || terminalIntegrationCommandParseError) {
    await i18n.changeLanguage(resolveSupportedLanguage(app.getLocale()))
    if (terminalIntegrationCommandParseError) {
      process.stderr.write(
        `[${terminalIntegrationCommandParseError.errorCode}] ${i18n.t(
          'settings.terminalFeatures.error.invalidCommand',
          terminalIntegrationCommandParseError.errorParams,
        )}\n`,
      )
      app.exit(1)
      return
    }
    try {
      const status = await executeTerminalIntegrationCommand(
        terminalIntegrationCommand!,
        terminalIntegrationOptions(),
      )
      process.stdout.write(`${JSON.stringify(status)}\n`)
      app.exit(0)
    } catch (error) {
      const operation = terminalIntegrationCommand === 'repair'
        ? 'install'
        : terminalIntegrationCommand!
      const payload = toTerminalIntegrationErrorPayload(error, operation)
      process.stderr.write(
        `[POLO_E_TERMINAL_INTEGRATION_${payload.errorCode.toUpperCase()}] ${i18n.t(
          TERMINAL_INTEGRATION_ERROR_KEYS[payload.errorCode],
          payload.errorParams,
        )}\n`,
      )
      app.exit(1)
    }
    return
  }

  await i18n.changeLanguage(resolveSupportedLanguage(app.getLocale()))

  // Export packaged state as env var so logger.ts (and headless Bun) don't need 'electron'
  process.env.POLO_AI_IS_PACKAGED = app.isPackaged ? 'true' : 'false'

  // Register bundled assets root so all seeding functions can find their files
  // (docs, permissions, themes, tool-icons resolve via getBundledAssetsDir)
  setBundledAssetsRoot(__dirname)

  // Initialize backend runtime bootstrapping (Codex vendor root, Claude SDK runtime paths).
  initializeBackendHostRuntime({
    hostRuntime: {
      appRootPath: app.isPackaged ? app.getAppPath() : process.cwd(),
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
    },
  })

  // Register PowerShell validator root so it can find the bundled parser script
  // (Windows only: validates PowerShell commands in Explore mode using AST analysis)
  setPowerShellValidatorRoot(join(__dirname, 'resources'))

  // Initialize bundled docs
  initializeDocs()

  // Initialize bundled release notes
  initializeReleaseNotes()

  // Ensure default permissions file exists (copies bundled default.json on first run)
  ensureDefaultPermissions()

  // Seed tool icons to ~/.polo-ai/tool-icons/ (copies bundled SVGs on first run)
  ensureToolIcons()

  // Seed preset themes to ~/.polo-ai/themes/ (copies bundled theme JSONs on first run)
  ensurePresetThemes()

  // Register thumbnail:// protocol handler (scheme was registered earlier, before app.whenReady)
  registerThumbnailHandler()

  // Re-apply proxy settings now that Electron sessions are available
  // (first call before app.whenReady only configured Node-level proxy)
  await applyConfiguredProxySettings()

  // Note: electron-updater handles pending updates internally via autoInstallOnAppQuit

  // Application menu is created after windowManager initialization (see below)

  // Set dock icon on macOS (required for dev mode, bundled apps use Info.plist)
  if (process.platform === 'darwin' && app.dock) {
    // In packaged app, resources are at dist/resources/ (same level as __dirname)
    // In dev, resources are at ../resources/ (sibling of dist/)
    const dockIconPath = [
      join(__dirname, 'resources/icon.png'),
      join(__dirname, '../resources/icon.png'),
    ].find(p => existsSync(p))

    if (dockIconPath) {
      app.dock.setIcon(dockIconPath)
      // Initialize badge icon for canvas-based badge overlay
      initBadgeIcon(dockIconPath)
    }

    // Multi-instance dev: show instance number badge on dock icon
    // POLO_AI_INSTANCE_NUMBER is set by detect-instance.sh for numbered folders
    const instanceNum = process.env.POLO_AI_INSTANCE_NUMBER
    if (instanceNum) {
      const num = parseInt(instanceNum, 10)
      if (!isNaN(num) && num > 0) {
        initInstanceBadge(num)
      }
    }
  }

  try {
    // Initialize window manager
    windowManager = new WindowManager()

    // Deep-link action results may only come from the app's own renderer
    // windows — embedded browser-pane pages must not be able to forge acks.
    const wm = windowManager
    getDeepLinkCallbackBridge().setTrustedSenderCheck(
      (wcId) => wm.getWindowByWebContentsId(wcId) != null
    )

    // Create the application menu (needs windowManager for New Window action)
    createApplicationMenu(windowManager)

    // When POLO_AI_SERVER_URL is set, this Electron instance is a thin client —
    // it only creates windows whose preload connects to the remote server.
    // Skip server-side initialization (SessionManager, model refresh, platform injection).
    const isClientOnly = !!process.env.POLO_AI_SERVER_URL
    const isHeadless = !!process.env.POLO_AI_HEADLESS

    if (isClientOnly) {
      mainLog.info(`Client-only mode: POLO_AI_SERVER_URL=${process.env.POLO_AI_SERVER_URL} (server initialization skipped)`)
    }

    // Initialize notification service (always — triggered by server push events)
    initNotificationService(windowManager)

    // Initialize browser pane manager (always — even in headless, for deps wiring)
    browserPaneManager = new BrowserPaneManager()
    browserPaneManager.setWindowManager(windowManager)
    // POO-135: popup window ownership labels (「加入:<会话名>」). The module-level
    // sessionManager is assigned later in bootstrap — resolve through the
    // variable so the label is always computed from the live manager.
    browserPaneManager.setSessionNameResolver((sessionId) => {
      try {
        return sessionManager?.getSessions().find((s) => s.id === sessionId)?.name ?? null
      } catch {
        return null
      }
    })
    browserPaneManager.registerToolbarIpc()
    browserPaneManager.registerCapabilityIpc()
    // POO-265 U3b: the native overlay capsule's 接管 / 交还 / 停止 buttons.
    // Sender validation lives in the manager; the invoker routes into the
    // U3a `sessions.browserControl` RPC over the existing desktop transports
    // (loopback client for local sessions, connectToRemote for remote ones).
    browserPaneManager.registerOverlayIpc(createBrowserControlInvoker())

    // POO-265 U2: the browser AREA truth (tabs, order, active tab, collapsed,
    // recently-closed per conversation). Depends on the pane manager (never
    // the reverse); its session-teardown subscriptions attach here, while the
    // state/removed/open-requested forwards ride handlers/browser.ts.
    browserAreaManager = new BrowserAreaManager({ browserPaneManager, windowManager })
    browserAreaManager.attach()
    // POO-265 U7: the carrier's entry renderer has no action registry — the
    // main-window menu accelerators (⌘N / ⌘, / ⌘/) are FORWARDED to the
    // owning main window (decision G).
    browserAreaManager.setMenuShortcutForwarder((action) => dispatchWebviewMenuShortcutAction(action))
    // POO-265 U6: (1) a focus() on a tab whose area lives in its standalone
    // window raises the CARRIER, never a main window; (2) the U1a r4 o-5 rule
    // — a live carrier still "hosts" the app, so the parking window must not
    // retire while one exists (parked tabs keep their screenshot / input
    // sink).
    browserPaneManager.setAreaFocusRedirect((id) => browserAreaManager?.focusPopoutForTab(id) ?? false)
    browserPaneManager.setAreaPopoutHostsProvider(() => browserAreaManager?.getPopoutWindows() ?? [])
    // POO-265 U8: the file-tab trusted-click receiver (plain ipcMain channel;
    // sender / frame validation lives in the handler — the ONLY path off a
    // file tab's page).
    registerBrowserFileTabClickIpc({ browserAreaManager: browserAreaManager ?? undefined })
    // POO-265 U8 (Spec D9): the openFile scope — session dir + the
    // workspace's allowed dirs. sessionManager is assigned later in
    // bootstrap; the factory reads it through a getter on every resolve
    // (same pattern as the session name resolver above) — passing the
    // variable by value would freeze the pre-bootstrap `null` into the
    // closure and fall every real-client openFile back to the sandbox
    // viewer. `null` = the session path is unresolvable (remote workspace)
    // → the sandbox viewer handles every open. The factory (r1 Minor4)
    // also proves a locally known session belongs to the area's workspace
    // before its directory joins the scope.
    browserAreaManager.setOpenFileScopeResolver(createOpenFileScopeResolver(() => sessionManager))
    // POO-304 (D3): the session directory — root of the same-name candidate
    // lookup (找不到文件) and base for `relativeToSession` resolution. Same
    // late binding and ownership proof as the scope resolver above.
    browserAreaManager.setOpenFileSessionDirResolver(createOpenFileSessionDirResolver(() => sessionManager))
    // POO-265 U6U7 r1 (M3, Spec D4): the SHORTCUT close paths (⌘W from the
    // carrier entry renderer / the canvas guest) resolve the SAME
    // `session.isProcessing` gate the × RPC resolves in handlers/browser-area.ts,
    // so closing an AI-active canvas tab confirms identically. The session
    // manager is assigned later in bootstrap — resolve through the variable
    // (same pattern as the open-file scope resolver above).
    browserAreaManager.setCanvasAiActiveResolver(async (sessionId) => {
      const session = await sessionManager?.getSession(sessionId).catch(() => null)
      return Boolean(session?.isProcessing)
    })

    // POO-341: the canvas-tab persistence — one record per session under
    // `tabBrowser.canvasTabsBySession`, debounced 500ms per session and
    // flushed on quit (before-quit below, plus the process-exit backstop for
    // the app:relaunch path). r1 review High-5: the persister is injected at
    // the SAME spot as the restore resolver (createSessionManager below) so
    // no area can be created between the two — hydration needs BOTH seams,
    // and an area created in between would skip hydration for good.

    // POO-135 验收修复 (SB-CANVAS-OUT): canvas popup host. Created always (deps
    // wiring); it only opens real windows on an explicit renderer detach.
    canvasPopupManager = new CanvasPopupManager()

    canvasPopupManager.setWindowManager(windowManager)
    // POO-265 U6 phase C + U7 (decision J): the canvas carrier follows its
    // area tab into the U6 standalone window (the carrier renderer drives the
    // carrier exactly like the sidebar — assertOwner accepts the registered
    // carrier window), and the carrier's `<webview>` guest becomes an area
    // shortcut source. Guests of app tabs / the payment center are untouched:
    // the lookup only answers for registered canvas carriers.
    canvasPopupManager.setAreaPopoutWindowLookup((workspaceId, sessionId) => browserAreaManager?.getPopoutWindowForSession(workspaceId, sessionId) ?? null)
    setCanvasGuestShortcutWiring(
      // U6U7 r1: the COMPOUND shortcut target (decision B discipline). The
      // registration maps a canvas carrier's webContents id → sessionId; the
      // workspace comes from the aux-renderer registration
      // (canvas-popup-manager registers the carrier view with its
      // workspaceId) — the same seam `getWorkspaceForWindow` reads for the
      // `__get-workspace-id` IPC.
      (hostWebContentsId) => {
        const sessionId = getGenUiCarrierSessionId(hostWebContentsId)
        if (!sessionId) return null
        return { workspaceId: windowManager?.getWorkspaceForWindow(hostWebContentsId) ?? null, sessionId }
      },
      // U6U7 r1: relay the guest webContents so the zoom actions reach the
      // guest page (previously dropped → ⌘= / ⌘+ / ⌘− / ⌘0 were dead keys on
      // canvas guests while menu.ts swallowed the combos).
      (target, action, guestWebContents) => browserAreaManager?.handleCanvasGuestShortcut(target, action, guestWebContents),
    )
    // The area manager's canvas seam resolves after construction (the canvas
    // manager above is created after it): point the dependency at the live one.
    browserAreaManager.setCanvasPopupManager(canvasPopupManager)

    // Build real PlatformServices from Electron APIs
    const platform: PlatformServices = createElectronPlatform({
      app,
      nativeImage,
      shell,
      nativeTheme,
      logger: log,
      isDebugMode,
      getLogFilePath,
      captureError: (err) => Sentry.captureException(err),
    })

    // Bootstrap IPC handlers — preload uses sendSync for window-local details
    ipcMain.on('__get-web-contents-id', (e) => {
      e.returnValue = e.sender.id
    })
    ipcMain.on('__get-workspace-id', (e) => {
      e.returnValue = windowManager?.getWorkspaceForWindow(e.sender.id) ?? ''
    })

    // Transport diagnostics bridge — preload reports remote WS connection state changes
    // so failures are visible in terminal/main.log (not only renderer console).
    ipcMain.on('__transport:status', (_event, payload: unknown) => {
      if (!payload || typeof payload !== 'object') return
      const p = payload as {
        level?: 'info' | 'warn' | 'error'
        message?: string
        status?: string
        attempt?: number
        nextRetryInMs?: number
        error?: unknown
        close?: unknown
        url?: string
      }

      const level = p.level ?? 'info'
      const message = p.message ?? '[transport] status update'
      const context = {
        status: p.status,
        attempt: p.attempt,
        nextRetryInMs: p.nextRetryInMs,
        error: p.error,
        close: p.close,
        url: p.url,
      }

      if (level === 'error') {
        mainLog.error(message, context)
      } else if (level === 'warn') {
        mainLog.warn(message, context)
      } else {
        mainLog.info(message, context)
      }
    })

    // Dialog bridge — preload capability handlers use ipcRenderer.invoke to
    // call main-process-only dialog APIs (dialog, BrowserWindow).
    ipcMain.handle('__dialog:showMessageBox', async (event, spec) => {
      const win = BrowserWindow.fromWebContents(event.sender)
        || BrowserWindow.getFocusedWindow()
        || BrowserWindow.getAllWindows()[0]
      const result = await dialog.showMessageBox(win, spec)
      return { response: result.response }
    })
    ipcMain.handle('__dialog:showOpenDialog', async (event, spec) => {
      const win = BrowserWindow.fromWebContents(event.sender)
        || BrowserWindow.getFocusedWindow()
        || BrowserWindow.getAllWindows()[0]
      const result = await dialog.showOpenDialog(win, spec)
      return { canceled: result.canceled, filePaths: result.filePaths }
    })
    // Shell bridge (POO-300) — Finder reveal / open-with-default must run in the
    // browser process; see src/main/shell-bridge.ts.
    registerShellBridge({ handle: ipcMain.handle.bind(ipcMain), shell })
    ipcMain.handle('terminal-integration:get-status', () =>
      terminalIntegrationIpcResult('status', () =>
        getTerminalIntegrationStatus(terminalIntegrationOptions())))
    ipcMain.handle('terminal-integration:install', () =>
      terminalIntegrationIpcResult('install', async () => {
        const result = await installTerminalIntegration(terminalIntegrationOptions())
        setTerminalSetupDismissed(terminalIntegrationOptions(), false)
        return result
      }))
    ipcMain.handle('terminal-integration:uninstall', () =>
      terminalIntegrationIpcResult('uninstall', async () => {
        const result = await uninstallTerminalIntegration(terminalIntegrationOptions())
        setTerminalSetupDismissed(terminalIntegrationOptions(), true)
        return result
      }))

    if (!isClientOnly) {
      // Restore persisted Git Bash path on Windows (must happen before any SDK subprocess spawn)
      if (process.platform === 'win32') {
        const { getGitBashPath, clearGitBashPath } = await import('@polo-ai/shared/config')
        const gitBashPath = getGitBashPath()
        if (gitBashPath) {
          const validation = await validateGitBashPath(gitBashPath)
          if (validation.valid) {
            process.env.CLAUDE_CODE_GIT_BASH_PATH = validation.path
          } else {
            clearGitBashPath()
            delete process.env.CLAUDE_CODE_GIT_BASH_PATH
            mainLog.warn(`Cleared invalid persisted Git Bash path: ${gitBashPath}`)
          }
        }
      }

      // Check for VC++ Redistributable on Windows (required by onnxruntime / markitdown).
      // Without it, document conversion tools (PDF, PPTX, DOCX, XLSX) crash with DLL errors.
      // Sets env var so renderer can show an actionable toast with install button.
      if (process.platform === 'win32') {
        const vcCheck = checkVCRedistInstalled()
        if (!vcCheck.installed) {
          mainLog.warn('[vcredist]', vcCheck.message)
          process.env.POLO_AI_VCREDIST_MISSING = '1'
          if (vcCheck.downloadUrl) {
            process.env.POLO_AI_VCREDIST_URL = vcCheck.downloadUrl
          }
        } else if (isDebugMode) {
          mainLog.info('[vcredist]', vcCheck.message)
        }
      }

      // Pre-import power manager (async import needed for applyPlatformToSubsystems)
      const { onSessionStarted, onSessionStopped } = await import('./power-manager')

      // Client ID tracking for Electron IPC bridge (webContentsId → clientId)
      const clientMap = new Map<number, string>()
      const resolveClientId = (wcId: number) => clientMap.get(wcId)

      // Read embedded server config (Server settings page)
      const { getServerConfig } = await import('@polo-ai/shared/config')
      const embeddedServerConfig = getServerConfig()
      const serverModeEnabled = embeddedServerConfig.enabled && !isClientOnly

      // Derive host/port/token from server config (or env overrides)
      const serverToken = serverModeEnabled && embeddedServerConfig.token
        ? embeddedServerConfig.token
        : randomUUID()
      const rpcHost = process.env.POLO_AI_RPC_HOST
        ?? (serverModeEnabled ? '0.0.0.0' : '127.0.0.1')
      const rpcPort = process.env.POLO_AI_RPC_PORT
        ? parseInt(process.env.POLO_AI_RPC_PORT, 10)
        : (serverModeEnabled ? embeddedServerConfig.port : 0)

      // POO-668 C1: the external-access service (pairing store, audit,
      // app-level confirmations, caller policy table) — installed BEFORE the
      // bootstrap so its three hooks ride the options; handlers attach to the
      // server after the bootstrap resolves. Headless Electron runs (isHeadless
      // — CI/E2E instances) skip the install entirely so the extAccess
      // channels stay unregistered (CHANNEL_NOT_FOUND) and no pairing UI is
      // expected (patch 21).
      const externalAccess = isHeadless
        ? null
        : installExternalAccess({
          windowManager,
          getRuntimeScope: () => getRuntimeActiveProductSpaceScope(),
          hasVisibleWindow: () => (windowManager?.getAllWindows().length ?? 0) > 0,
          ensureMainWindow: async () => {
            if (!windowManager) return
            if (windowManager.getAllWindows().length > 0) return
            recreateMainWindowFromSavedState()
            // 有界等待该窗口的渲染方连上 RPC（clientMap 由 onClientConnected
            // 回填）——推送不到=无人回应=超时拒绝，安全侧。
            for (let i = 0; i < 40; i++) {
              if (clientMap.size > 0) return
              await new Promise(resolve => setTimeout(resolve, 200))
            }
          },
        })

      // Load TLS certificates if configured
      let tls: import('@polo-ai/server-core/transport').WsRpcTlsOptions | undefined
      if (serverModeEnabled && embeddedServerConfig.tlsCertPath && embeddedServerConfig.tlsKeyPath) {
        try {
          tls = {
            cert: readFileSync(embeddedServerConfig.tlsCertPath),
            key: readFileSync(embeddedServerConfig.tlsKeyPath),
          }
          mainLog.info('[server-mode] TLS enabled')
        } catch (err) {
          mainLog.error('[server-mode] Failed to load TLS certificates:', err)
        }
      }

      if (serverModeEnabled) {
        mainLog.info(`[server-mode] Enabled — binding ${rpcHost}:${rpcPort}${tls ? ' (TLS)' : ''}`)
      }

      // Bootstrap the WS RPC server via shared bootstrap function.
      const instance = await bootstrapServer<SessionManager, HandlerDeps>({
        serverToken,
        rpcHost,
        rpcPort,
        tls,
        bundledAssetsRoot: __dirname,
        serverId: 'local',
        serverVersion: app.getVersion(),
        // POO-668 C1: the external-access hooks (pair-secret identity half —
        // the bootstrap combines the server-token half; caller policy table;
        // confirm cleanup on requester disconnect). Absent for headless runs
        // → the transport keeps today's exact behavior.
        ...(externalAccess
          ? {
            resolveTokenIdentity: externalAccess.resolveTokenIdentity,
            authorizeRequest: externalAccess.authorizeRequest,
            onClientDisconnected: externalAccess.onClientDisconnected,
          }
          : {}),
        platformFactory: () => platform,
        applyPlatformToSubsystems: (p) => {
          setFetcherPlatform(p)
          setSessionPlatform(p)
          setSessionRuntimeHooks({
            updateBadgeCount,
            onSessionStarted,
            onSessionStopped,
            // POO-468: the reminder decider — the main process owns the
            // viewing/focus/switch decision; the session layer only reports
            // the FACT after its state is durable. Review n3: the rejected
            // dynamic import (or a throw inside the decider) is logged here —
            // an unhandled rejection must not be the only trace.
            onReminderEvent: (event) => {
              void import('./notification-decider')
                .then(({ decideReminder }) => decideReminder(event))
                .catch((error) => mainLog.warn('Reminder decider dispatch failed:', error))
            },
            // POO-499 (PA-NOTIFY): automation facts (final failure / auto-pause
            // / makeup start) ride the same decider — hidden run sessions never
            // fire session reminders, so this is their only bell lane.
            onAutomationEvent: (event) => {
              void import('./notification-decider')
                .then(({ decideAutomationEvent }) => decideAutomationEvent(event))
                .catch((error) => mainLog.warn('Automation decider dispatch failed:', error))
            },
            captureException: (error, context) => {
              Sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: {
                  ...(context?.errorSource ? { errorSource: context.errorSource } : {}),
                  ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
                },
              })
            },
          })
          setSearchPlatform(p)
          setImageProcessor(p.imageProcessor)
        },
        createSessionManager: () => {
          // POO-286 U5: the desktop host owns the main-assistant host tool
          // executor. Installing here (idempotent) both wires the executor and
          // makes the three tools visible to the model process-wide.
          installAssistantHostToolExecutor()
          const sm = new SessionManager()
          sm.setBrowserPaneManager(browserPaneManager!)
          // POO-486 U2 + U3: the connector bridge — the session tools'
          // connector_* facade resolves through this data plane (the bundled
          // lark-cli/dws + the connector store all live in THIS process).
          // The Feishu/DingTalk/WeCom halves compose into one plane.
          sm.setConnectorToolsDataPlane({
            ...createFeishuConnectorDataPlane(),
            ...createDingtalkConnectorDataPlane(),
            ...createWecomConnectorDataPlane(),
          })
          // POO-265 U5 r1 (review M1): the BPM teardown chain cannot see a
          // canvas-ONLY area (the canvas tab has no BPM instance) — wire the
          // area manager's direct, idempotent session-teardown entry beside it.
          sm.setBrowserAreaTeardown(browserAreaManager)
          // POO-341: the canvas-tab persistence AND the restore resolver,
          // wired back-to-back (r1 review High-5: one spot, no area creation
          // in between — see the setCanvasAiActiveResolver note above).
          // POO-341: the canvas-tab restore resolver — derives every
          // persisted app's bundle path from the TRUSTED session context
          // (same anchor as the pin audit); a missing bundle file comes back
          // null (dropped), an unresolvable context THROWS (the session
          // cannot be resolved for this call — the hydration defers the
          // entry, keeps the record and retries on the session's next
          // activation). Requires both seams so another account's or
          // workspace's records can never hydrate.
          browserAreaManager?.setCanvasTabsPersister(canvasTabsPersister)
          browserAreaManager?.setCanvasAppPathResolver(createCanvasAppPathResolver({
            windowManager: windowManager ?? undefined,
            sessionManager: sm,
            sessionStorage: sm.sessionStorage,
          }))
          // POO-432 (BUG-001): revoke pending share revocations left over by
          // offline deletes — startup is a retry point; the queue's backoff
          // timer takes over from here.
          sm.startPendingShareRevokes()
          return sm
        },
        bindRpcServer: (sm, server) => sm.setRpcServer(server),
        createHandlerDeps: ({ sessionManager: sm, platform: p, oauthFlowStore: ofs }) => {
          // The messaging handle is built here because it needs sessionManager.
          // The WS publisher is attached after bootstrapServer resolves (via
          // handle.setPublisher) because wsServer isn't available yet.
          messagingHandle = createMessagingBootstrap({
            sessionManager: sm,
            credentialManager: getCredentialManager(),
            getMessagingDir: (wsId: string) =>
              // 跟随配置目录（POO-551），未设置时仍是 ~/.polo-ai
              join(CONFIG_DIR, 'workspaces', wsId, 'messaging'),
            getLegacyMessagingDir: (wsId: string) => {
              const ws = getWorkspaces().find((w) => w.id === wsId)
              return ws ? join(ws.rootPath, 'messaging') : undefined
            },
            // Route messaging diagnostics through the dedicated messaging log
            // under the config dir (<配置目录>/logs/messaging-gateway.log，
            // 跟随 POLO_AI_CONFIG_DIR，POO-551).
            logger: messagingGatewayLog,
            // WhatsApp worker runs under Electron's embedded Node via
            // ELECTRON_RUN_AS_NODE (WhatsAppAdapter defaults nodeBin to
            // process.execPath). In dev we resolve worker.cjs from the
            // monorepo; in packaged builds it's shipped via extraResources
            // (see apps/electron/electron-builder.yml).
            whatsapp: {
              workerEntry: app.isPackaged
                ? join(process.resourcesPath, 'messaging-whatsapp-worker', 'worker.cjs')
                : join(process.cwd(), 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'),
              pairingMode: 'qr',
            },
            // POO-486 U4: the WeChat (ClawBot/iLink) worker — same spawn
            // model, same resolution rules as the WhatsApp worker above.
            wechat: {
              workerEntry: app.isPackaged
                ? join(process.resourcesPath, 'messaging-wechat-worker', 'worker.cjs')
                : join(process.cwd(), 'packages', 'messaging-wechat-worker', 'dist', 'worker.cjs'),
            },
            // POO-513 U7 (FCHAT-06): the connector channel SUPERSEDES the
            // manual channel — a workspace whose space has a connected
            // feishu row skips its built-in lark restore (hand-fill yields).
            isPlatformSuperseded: (workspaceId: string, platform: string) =>
              platform === 'lark' && getFeishuChannelOrchestrator().isPlatformSuperseded(workspaceId, 'lark'),
          })
          return (fileEditPublishDeps = {
            desktopManagedCli: true,
            sessionManager: sm,
            sessionStorage: sm.sessionStorage,
            platform: p,
            // POO-106 S1: managed-skill enablement lives under the desktop
            // userData dir, scoped per account × local workspace.
            managedSkillsRoot: join(app.getPath('userData'), 'managed-skills'),
            // POO-449 (U10): legacy Office conversion products land under the
            // desktop's userData dir — never beside the source file, so user
            // and project folders stay unpolluted.
            legacyOfficeConvertedRoot: join(app.getPath('userData'), 'legacy-office-converted'),
            windowManager: windowManager ?? undefined,
            browserPaneManager: browserPaneManager ?? undefined,
            browserAreaManager: browserAreaManager ?? undefined,
            canvasPopupManager: canvasPopupManager ?? undefined,
            oauthFlowStore: ofs,
            messagingRegistry: messagingHandle.registry,
            onAdminSessionEnding: (accountId: string) => {
              // Circle-return candidate (P70-RETURN-BRIDGE-03): mark the
              // account session end. Main cannot distinguish logout from a
              // replacement here — the store only detaches the candidate's
              // account anchor; a following session start converts it into a
              // retained account-switch candidate, a missing start is a full
              // logout and the candidate is cleared at the next pending read.
              getCircleReturnCandidateStore().noteAccountSessionEnding(accountId)
              // Fence FIRST (synchronously blocks new starts via the deny
              // gate + lifecycle generation), then coordinator revoke/abort/
              // bounded cleanup, then the slow exact-generation stops.
              getScopedLocalAppRuntimeRegistry().fenceAccount(accountId)
              // POO-259 U6 (review): revoke and clear this account's embedded
              // payment center partitions only AFTER this hook's runtime
              // teardown chain settles. While the chain runs, the ProductSpace
              // fence is still up (the caller revokes it right after this
              // hook), so an immediate revoke could race a fresh payment
              // attach into an index entry that escapes the cleanup. Attached
              // to the chain, still detached: logout never stalls on or fails
              // because of a remote payment revoke.
              const runtimeTeardown = teardownCoordinatorRuntimesForAccount(accountId).then(() =>
                endAccountProductSpaceRuntimes(
                  accountId,
                  getScopedLocalAppRuntimeRegistry(),
                ))
              schedulePaymentCenterRevokeAfter(accountId, runtimeTeardown)
              // POO-326 U5 (rule 14): the embedded admin console sessions
              // (enterprise console + creator center, one partition each)
              // revoke on the SAME teardown chain, the same way — remote
              // logout with the side's x-logout-client, then always clear
              // storage; never stalls or fails the logout.
              scheduleAdminConsoleRevokeAfter(accountId, runtimeTeardown)
              return runtimeTeardown
            },
            onAdminSessionStarted: (accountId: string) => {
              // Deliberate account switch / re-login: retain the circle-return
              // navigation candidate for re-verification under the new account
              // (P70-RETURN-BRIDGE-03, vs. full-logout clearing).
              getCircleReturnCandidateStore().noteAccountSessionStarted(accountId)
              getScopedLocalAppRuntimeRegistry().resumeAccount(accountId)
              // POO-256: a fresh admin session reopens the billing recovery channel.
              resetLocalAppBillingChannel()
            },
            onAdminCatalogScopeDenied: (
              accountId: string,
              organizationId: string,
            ) => {
              getScopedLocalAppRuntimeRegistry().fenceOrganization(accountId, organizationId)
              return teardownCoordinatorRuntimesForOrganization(accountId, organizationId)
                .then(() => getScopedLocalAppRuntimeRegistry().stopOrganization(
                  accountId,
                  organizationId,
                ))
            },
            onAdminCatalogAppsWithdrawn: (
              accountId: string,
              organizationId: string,
              catalogAppIds: readonly string[],
            ) => {
              const scopes = catalogAppIds.map(catalogAppId => ({
                kind: 'catalog' as const,
                accountId,
                organizationId,
                catalogAppId,
              }))
              getScopedLocalAppRuntimeRegistry().fenceApps(scopes)
              return teardownCoordinatorRuntimesForCatalogScopes(scopes)
                .then(() => getScopedLocalAppRuntimeRegistry().stopApps(scopes))
            },
            onAdminCatalogAppsAuthorized: (
              accountId: string,
              organizationId: string,
              catalogAppIds: readonly string[],
            ) => getScopedLocalAppRuntimeRegistry().authorizeApps(
              catalogAppIds.map(catalogAppId => ({
                kind: 'catalog' as const,
                accountId,
                organizationId,
                catalogAppId,
              })),
            ),
            getRetainedCatalogAppIds: (
              accountId: string,
              organizationId: string,
            ) => getScopedLocalAppRuntimeRegistry().getRetainedCatalogAppIds(
              accountId,
              organizationId,
            ),
            showSaveDialog: async (options) => {
              const sender = typeof options.webContentsId === 'number'
                ? webContents.fromId(options.webContentsId)
                : undefined
              const parentWindow = sender
                ? BrowserWindow.fromWebContents(sender)
                : BrowserWindow.getFocusedWindow()
              const saveOptions = {
                defaultPath: join(app.getPath('downloads'), options.defaultFileName),
                ...(options.filters ? { filters: options.filters } : {}),
              }
              const result = parentWindow
                ? await dialog.showSaveDialog(parentWindow, saveOptions)
                : await dialog.showSaveDialog(saveOptions)
              if (result.canceled || !result.filePath) return null
              return result.filePath
            },
          })
        },
        // Headless: register only core handlers (no GUI handlers for browser, settings, etc.)
        // GUI: register all handlers (core + GUI)
        registerAllRpcHandlers: isHeadless
          ? (server, deps, serverCtx) => registerCoreRpcHandlers(server, deps, serverCtx)
          : registerAllRpcHandlers,
        setSessionEventSink: (sm, sink) => sm.setEventSink(getDeepLinkCallbackBridge().wrapEventSink(sink)),
        initializeSessionManager: async (sm) => {
          await sm.initialize()
          // POO-469: a previous confirmed quit (or update install) recorded the
          // sessions it killed mid-turn — mark them now so the transcripts show
          // 「上次这一轮没跑完：退出 Polo 时任务还在运行」 with a 「让它接着做」
          // affordance. Consuming the record first makes the marker apply at
          // most once; the returned metadata feeds the POO-467 bell seam.
          // Never blocks startup — a failure here is logged and dropped.
          try {
            const interruptedRecords = consumeInterruptedSessions()
            if (interruptedRecords.length > 0) {
              const marked = await sm.markSessionsInterruptedByAppQuit(interruptedRecords)
              writeLastFreshNotifications(marked.map(mark => ({
                sessionId: mark.sessionId,
                workspaceId: mark.workspaceId,
                kind: 'failed' as const,
                summary: mark.summary,
                messageId: mark.messageId,
                at: mark.at,
              })))
              mainLog.info('[interrupted-sessions] backfilled app-quit markers', {
                recorded: interruptedRecords.length,
                marked: marked.length,
              })
            }
          } catch (error) {
            mainLog.error('[interrupted-sessions] startup backfill failed:', error)
          }
        },
        initModelRefreshService: () => initModelRefreshService(async (slug: string) => {
          const { getCredentialManager } = await import('@polo-ai/shared/credentials')
          const manager = getCredentialManager()
          const [apiKey, oauth] = await Promise.all([
            manager.getLlmApiKey(slug).catch(() => null),
            manager.getLlmOAuth(slug).catch(() => null),
          ])
          return {
            apiKey: apiKey ?? undefined,
            oauthAccessToken: oauth?.accessToken,
            oauthRefreshToken: oauth?.refreshToken,
            oauthIdToken: oauth?.idToken,
          }
        }),
        onClientConnected: ({ clientId, webContentsId }) => {
          if (webContentsId != null) clientMap.set(webContentsId, clientId)
        },
        cleanupClientResources: (clientId) => {
          disconnectCliManagedClient(clientId)
          for (const [wcId, cId] of clientMap) {
            if (cId === clientId) { clientMap.delete(wcId); break }
          }
          cleanupSessionFileWatchForClient(clientId)
          clearClientActiveSession(clientId)
        },
      })

      try {
        publishedElectronRuntime = writeElectronRuntimeDiscovery({
          pid: process.pid,
          url: `${instance.protocol}://127.0.0.1:${instance.port}`,
          token: instance.token,
          version: app.getVersion(),
          ...electronRuntimeInstance,
        })
        mainLog.info('[runtime-discovery] Local Electron endpoint published', {
          path: publishedElectronRuntime.path,
          pid: process.pid,
          version: app.getVersion(),
        })
      } catch (error) {
        mainLog.error(
          '[runtime-discovery] Failed to publish local endpoint:',
          error instanceof Error ? error.message : String(error),
        )
      }

      // Capture module-level references for before-quit cleanup and deep-link handlers
      sessionManager = instance.sessionManager
      oauthFlowStore = instance.oauthFlowStore
      moduleSink = instance.wsServer.push.bind(instance.wsServer)
      moduleClientResolver = resolveClientId

      // POO-668 C1: attach the extAccess handlers + capability gate facts now
      // that the server (push sink) and the handler deps exist. Skipped for
      // headless runs — the extAccess channels stay unregistered there
      // (CHANNEL_NOT_FOUND, patch 21) and invokeCapability stays fail-closed.
      if (externalAccess && fileEditPublishDeps) {
        externalAccess.attachToServer(instance.wsServer, fileEditPublishDeps, instance.sessionManager)
      }
      // POO-579 U2 (review 1): the bootstrap's config-init outcome feeds the
      // createInitialWindows decision below (recovery source + prior-data
      // probe taken BEFORE the config was initialized).
      bootstrapConfigInit = instance.configInit

      // POO-579 U2 (review 2): the recovery notice is PULLED by the renderer.
      // Registered beside the settings trio above (the take closure reads
      // this module's parked notice; one-shot — return and clear).
      instance.wsServer.handle(RPC_CHANNELS.workspaces.RECOVERY_TAKE, async () => takeWorkspacesRecoveryNotice())

      // POO-467 整合修复 (失焦＝不看了): window focus/blur/closed drive the
      // session layer's attention set — the bell answers 「token 活 且 所属
      // 窗口有焦点」(spec 补充二/:76/:84). Ownership is untouched: a closed
      // window only drops the ATTENTION, the token return chain still sees
      // its registrations. Seed the CURRENT focus state — windows focused
      // before the bootstrap resolved recorded themselves in the
      // window-manager's own set (the listener above was not wired yet).
      windowManager?.setWindowFocusListener((webContentsId, focused) => {
        instance.sessionManager.setWindowFocused(webContentsId, focused)
      })
      for (const focusedId of windowManager?.getFocusedWindowIds() ?? []) {
        instance.sessionManager.setWindowFocused(focusedId, true)
      }
      // POO-265 U3b: endpoint for the overlay capsule's loopback invoker
      // (browser-overlay-control) — same instance fields the admin resume
      // check uses.
      setLocalServerEndpoint({ protocol: instance.protocol, port: instance.port, token: instance.token })

      powerMonitor.on('resume', () => {
        void validateAdminSessionAfterResume({
          protocol: instance.protocol,
          port: instance.port,
          token: instance.token,
          tlsRejectUnauthorized: !tls,
        })
      })

      // POO-469 m3: macOS system shutdown/reboot fires before-quit with the
      // tasks still up — the confirmation dialog must not block the OS power
      // off (it may be unanswerable while the UI is going down). 'shutdown'
      // lands BEFORE that before-quit pass: flipping the one-shot marker here
      // lets the gate through without prompting.
      powerMonitor.on('shutdown', () => {
        markQuitAutoConfirmed()
        mainLog.info('[quit-confirm] system shutdown detected; quit confirmation bypassed')
      })

      // -----------------------------------------------------------------------
      // Messaging Gateway — attach the WS publisher, init local workspaces,
      // install the fan-out event sink. The handle was created inside
      // createHandlerDeps so the registry could be wired into HandlerDeps.
      // -----------------------------------------------------------------------
      try {
        if (!messagingHandle) {
          throw new Error('Messaging handle was not constructed in createHandlerDeps')
        }

        messagingHandle.setPublisher(instance.wsServer.push.bind(instance.wsServer))

        // Skip remote-owned workspaces — messaging runs on the remote server.
        const localWorkspaceIds = getWorkspaces()
          .filter((ws) => !ws.remoteServer)
          .map((ws) => ws.id)

        // POO-486 P1-5: zero every 'connecting' connector row this account
        // carried across the restart — no session survives the process, so a
        // stale spinner can never settle on its own. Runs BEFORE the gateway
        // init: a messaging hiccup must not skip the sweep.
        try {
          const { resolveTrustedProductSpaceAccountId } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
          const sweepAccountId = await resolveTrustedProductSpaceAccountId()
          if (sweepAccountId) sweepStaleConnectingRows(sweepAccountId)
        } catch (err) {
          mainLog.warn('[connectors] boot sweep failed:', err)
        }

        // POO-486 P1-6 + POO-513 审查修复轮（N1 二修）: the boot order is
        // 「学映射（纯本地）→ initializeWorkspaces → 编排器 configure → 通道恢复」
        //   ① learnWorkspaceScopes — PURE LOCAL (connector-store reads only,
        //     registry untouched): initializeWorkspaces' restore loop consults
        //     isPlatformSuperseded and must see the restart-carried mapping,
        //     or the manual Lark channel wakes to fight the managed one
        //     (FCHAT-06).
        //   ② initializeWorkspaces — the built-in platforms (telegram/lark/
        //     wechat) restore normally; an early registry bootstrap here (the
        //     previous reorder's mistake) made this a no-op for every
        //     already-bootstrapped workspace.
        //   ③ configure + restoreChannelsForActiveSpace — the orchestrator's
        //     channel restore, back in its original position AFTER
        //     initializeWorkspaces.
        try {
          const { resolveTrustedProductSpaceAccountId } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
          const { getRuntimeActiveProductSpace } = await import('@polo-ai/server-core/runtime/product-space-executions')
          const sweepAccountId = await resolveTrustedProductSpaceAccountId()
          const sweepSpaceId = getRuntimeActiveProductSpace()
          if (sweepAccountId && sweepSpaceId) {
            const scope = { accountId: sweepAccountId, productSpaceId: sweepSpaceId }
            getFeishuChannelOrchestrator().learnWorkspaceScopes(localWorkspaceIds[0]!, scope)
          }
        } catch (err) {
          mainLog.warn('[connectors] workspace scope learn failed:', err)
        }

        await messagingHandle.initializeWorkspaces(localWorkspaceIds)

        // POO-486 P1-6: re-seed the workspace→space WeChat mapping from the
        // connector store so gateway events for a boot-restored binding can
        // still reach their card.
        try {
          const { resolveTrustedProductSpaceAccountId } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
          const { getRuntimeActiveProductSpace } = await import('@polo-ai/server-core/runtime/product-space-executions')
          const sweepAccountId = await resolveTrustedProductSpaceAccountId()
          const sweepSpaceId = getRuntimeActiveProductSpace()
          rebuildWechatWorkspaceMappings(
            localWorkspaceIds,
            sweepAccountId && sweepSpaceId ? { accountId: sweepAccountId, productSpaceId: sweepSpaceId } : null,
          )
          // POO-513 U7: configure the channel orchestrator (it needs the live
          // wsServer) and restore the ACTIVE space's channels — fire-and-
          // forget, never blocks boot.
          const channelLogger: OrchestratorLogger = {
            info: (message: string, meta?: Record<string, unknown>) => mainLog.info('[feishu-channel]', message, meta ?? ''),
            warn: (message: string, meta?: Record<string, unknown>) => mainLog.warn('[feishu-channel]', message, meta ?? ''),
            error: (message: string, meta?: Record<string, unknown>) => mainLog.error('[feishu-channel]', message, meta ?? ''),
            child: () => channelLogger,
          }
          configureFeishuChannelOrchestrator({
            server: instance.wsServer,
            registry: messagingHandle.registry,
            driver: (await import('./connectors/feishu-data-plane')).getFeishuConnectorDriver(),
            enableMessaging: true,
            logger: channelLogger,
          })
          // POO-516 修复轮（P1-2）: the WECOM orchestrator rides the same
          // configure point — without it the singleton runs unconfigured
          // (hooks EMPTY, handleWecomConnected a no-op) and a fresh connect
          // never leaves the 连接中 card. resolveCredentials mirrors the
          // handlers' credential key read (the boot restore's orphan check).
          const readWecomCredentials: (scope: { accountId: string; productSpaceId: string }) => Promise<WecomCredentials | null> = async (wecomScope) => {
            try {
              const stored = await getCredentialManager().get({
                type: 'connector',
                accountId: wecomScope.accountId,
                spaceId: wecomScope.productSpaceId,
                connectorId: 'wecom',
              })
              return stored?.value ? parseWecomCredentialValue(stored.value) : null
            } catch {
              return null
            }
          }
          configureWecomChannelOrchestrator({
            server: instance.wsServer,
            registry: messagingHandle.registry,
            resolveCredentials: readWecomCredentials,
            enableMessaging: true,
            logger: channelLogger,
          })

          // POO-578 FROOT-07 真机缺口（2026-12-29 实证）: the boot restore is
          // GATED on the trusted identity, and that resolution can transiently
          // fail at boot (offline admin refresh — NETWORK_ERROR kept the
          // session offline in the acceptance instance). The old code skipped
          // SILENTLY: the row kept reading connected+owned+'ready' while no
          // consumer existed, and inbound Feishu messages died with zero logs.
          // Say the skip loudly and retry on a bounded cadence — identity may
          // still be resolving seconds after this line runs.
          const restoreBootChannels = async (): Promise<boolean> => {
            const { resolveTrustedProductSpaceAccountId: resolveBootAccount } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
            const { getRuntimeActiveProductSpace: getBootActiveSpace } = await import('@polo-ai/server-core/runtime/product-space-executions')
            const bootAccountId = await resolveBootAccount()
            const bootSpaceId = getBootActiveSpace()
            if (!bootAccountId || !bootSpaceId) {
              mainLog.warn('[connectors] boot channel restore skipped: trusted identity unresolved', { hasAccount: !!bootAccountId, hasSpace: !!bootSpaceId })
              return false
            }
            // POO-513 U6 (FCHAT-08): fire-and-forget identity backfill for
            // connected-but-ownerless rows (pre-U5 rows). Never blocks boot.
            void backfillConnectorOwners(bootAccountId, instance.wsServer).catch((backfillErr) => {
              mainLog.warn('[connectors] owner backfill failed:', backfillErr)
            })
            // N7-③（修复轮 2）: register EVERY local workspace, not just the
            // first — multi-workspace hosts restore all their channels.
            for (const workspaceId of localWorkspaceIds) {
              void getFeishuChannelOrchestrator()
                .restoreChannelsForActiveSpace(workspaceId, { accountId: bootAccountId, productSpaceId: bootSpaceId })
                .catch((restoreErr) => {
                  mainLog.warn('[connectors] feishu channel restore failed:', restoreErr)
                })
              // POO-516 修复轮（P1-2）: the wecom boot restore — same fire-
              // and-forget discipline; credentials unreadable = the
              // orchestrator's 孤儿清理 removes the dead row.
              const wecomScope = { accountId: bootAccountId, productSpaceId: bootSpaceId }
              void readWecomCredentials(wecomScope)
                .then((credentials) =>
                  getWecomChannelOrchestrator().restoreChannelsForActiveSpace(workspaceId, wecomScope, credentials))
                .catch((restoreErr) => {
                  mainLog.warn('[connectors] wecom channel restore failed:', restoreErr)
                })
            }
            // POO-516 修复轮（P2 SETUP-12 at startup）: the connected-once
            // backfill ALSO runs at boot — the lazy backfill rode only the
            // first connectors:GET, so an upgrade user could see the SETUP
            // window flash on the home mount before that read landed. Same
            // one-shot semantics: never rewrites an existing marker.
            try {
              const { readConnectorInstances } = await import('@polo-ai/shared/connectors/storage')
              const { isMessagingConnectorId } = await import('@polo-ai/shared/connectors')
              const { getSetupEntry, updateSetupEntry } = await import('@polo-ai/shared/config')
              const key = createProductSpaceContextKey(bootAccountId as never, bootSpaceId as never)
              // POO-635/636: MESSAGING rows only (same predicate as the
              // connectors:GET lazy backfill — one rule, two sites) — an
              // 应用连接 never counts as 连过消息通道, the first-run SETUP
              // window stays (TCB-03 / 易错③).
              if (getSetupEntry(key).connectedOnceAt === undefined
                && readConnectorInstances(bootAccountId, bootSpaceId)
                  .some(row => row.status === 'connected' && isMessagingConnectorId(row.connectorId))) {
                updateSetupEntry(key, { connectedOnceAt: Date.now() })
              }
              // POO-516 R3.5 裁决: 升级用户自动补跑一次认识（有已连数据来源
              // && insightDoneAt 缺失 && runs<2 —— helper 内把门），fire-and-
              // forget，绝不阻塞 boot；交底卡出现即如实交底。
              const { autoStartInsightForUpgradedScope } = await import('./handlers/connectors')
              void autoStartInsightForUpgradedScope({
                server: instance.wsServer,
                sessionManager: instance.sessionManager,
                accountId: bootAccountId,
                productSpaceId: bootSpaceId,
                workspaceId: localWorkspaceIds[0],
              }).catch((autoRunErr) => {
                mainLog.warn('[connectors] upgraded-scope insight auto-run failed:', autoRunErr)
              })
            } catch (backfillErr) {
              mainLog.warn('[connectors] SETUP-12 boot backfill failed:', backfillErr)
            }
            return true
          }
          if (!(await restoreBootChannels())) {
            // The bounded retry: 20s × 15 (≈5 min) — an offline admin refresh
            // at this boot must not cost the row its channel for the WHOLE
            // session. Each retry re-resolves the identity; a succeeded
            // attempt stops the timer (the restore paths themselves are
            // one-per-instance guarded inside the orchestrator).
            const RESTORE_RETRY_INTERVAL_MS = 20_000
            const RESTORE_RETRY_MAX_ATTEMPTS = 15
            let restoreAttempts = 0
            const restoreTimer = setInterval(() => {
              restoreAttempts += 1
              void restoreBootChannels().then((restored) => {
                if (restored) {
                  clearInterval(restoreTimer)
                } else if (restoreAttempts >= RESTORE_RETRY_MAX_ATTEMPTS) {
                  clearInterval(restoreTimer)
                  mainLog.warn('[connectors] boot channel restore gave up: trusted identity never resolved', { attempts: restoreAttempts })
                }
              }).catch(() => false) // P2-5 (审查修复): a rejected restore must not leave the timer ticking on an unhandled rejection.
            }, RESTORE_RETRY_INTERVAL_MS)
            restoreTimer.unref?.()
          }
        } catch (err) {
          mainLog.warn('[connectors] wechat mapping re-seed failed:', err)
        }

        // Compose fan-out event sink: RPC push + messaging gateway dispatch.
        // Always install — this lets workspaces enable messaging at runtime
        // without a process restart.
        const baseSink = instance.wsServer.push.bind(instance.wsServer)
        instance.sessionManager.setEventSink(getDeepLinkCallbackBridge().wrapEventSink(messagingHandle.wrapSink(baseSink)))
        if (messagingHandle.registry.size > 0) {
          mainLog.info(`[messaging] Fan-out sink active for ${messagingHandle.registry.size} workspace(s)`)
        }
      } catch (err) {
        mainLog.error('[messaging] Gateway initialization failed:', err)
      }

      // IPC handlers — preload uses sendSync to get WS connection details

      // Remove workspace from config (cleanup stale entries)
      ipcMain.handle('workspace:remove', async (_event, workspaceId: string) => {
        const { removeWorkspace: remove } = await import('@polo-ai/shared/config')
        return remove(workspaceId)
      })

      // Cross-server RPC — invoke a channel on an arbitrary remote server
      ipcMain.handle('server:invokeOnServer', async (_event, url: string, token: string, channel: string, ...args: unknown[]) => {
        const { connectToRemote } = await import('./handlers/workspace')
        const { client, error } = await connectToRemote(url, token)
        if (!client) throw new Error(error ?? 'Connection failed')
        try {
          return await client.invoke(channel, ...args)
        } finally {
          client.destroy()
        }
      })

      // Transfer session to another workspace — orchestrated in main process
      // so large bundles can be moved directly between owning servers.
      ipcMain.handle('session:transferToRemoteWorkspace', async (_event, sessionId: string, targetWorkspaceId: string, sessionIndex?: number, sessionCount?: number) => {
        const idx = sessionIndex ?? 0
        const count = sessionCount ?? 1
        const { getWorkspaceByNameOrId } = await import('@polo-ai/shared/config')
        const { connectToRemote } = await import('./handlers/workspace')
        const { CHUNKED_TRANSFER_THRESHOLD, getChunkCount, invokeChunked, prepareChunkedPayload } = await import('./chunked-rpc')

        const targetWorkspace = getWorkspaceByNameOrId(targetWorkspaceId)
        if (!targetWorkspace?.remoteServer) throw new Error(`Workspace ${targetWorkspaceId} has no remote server`)
        if (!sessionManager) throw new Error('Session manager not initialized')

        const sourceWorkspaceLocalId = windowManager?.getWorkspaceForWindow(_event.sender.id)
        if (!sourceWorkspaceLocalId) throw new Error('Unable to resolve source workspace for transfer')

        const sourceWorkspace = getWorkspaceByNameOrId(sourceWorkspaceLocalId)
        if (!sourceWorkspace) throw new Error(`Source workspace ${sourceWorkspaceLocalId} not found`)

        let bundle: any = null

        if (sourceWorkspace.remoteServer) {
          const { url: sourceUrl, token: sourceToken, remoteWorkspaceId: sourceRemoteWorkspaceId } = sourceWorkspace.remoteServer
          console.log(`[Transfer] Exporting remote-owned session ${sessionId} from workspace ${sourceRemoteWorkspaceId}...`)
          const { client: sourceClient, error: sourceError } = await connectToRemote(sourceUrl, sourceToken, sourceRemoteWorkspaceId)
          if (!sourceClient) throw new Error(sourceError ?? 'Connection failed to source remote server')

          try {
            bundle = await sourceClient.invoke('sessions:export', sessionId)
            if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

            try {
              console.log('[Transfer] Generating conversation summary on source server...')
              const transferPayload = await sourceClient.invoke('sessions:exportRemoteTransfer', sessionId)
              if (transferPayload?.summary && bundle.session?.header) {
                ;(bundle.session.header as any).transferredSessionSummary = transferPayload.summary
                ;(bundle.session.header as any).transferredSessionSummaryApplied = false
                console.log(`[Transfer] Summary generated: ${transferPayload.summary.length} chars`)
              }
            } catch (err) {
              console.warn('[Transfer] Source-server summary generation failed:', err)
            }
          } finally {
            sourceClient.destroy()
          }
        } else {
          console.log(`[Transfer] Exporting local-owned session ${sessionId} from workspace ${sourceWorkspace.id}...`)
          bundle = await sessionManager.exportSession(sessionId, sourceWorkspace.id)
          if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

          try {
            console.log('[Transfer] Generating conversation summary...')
            const transferPayload = await sessionManager.exportRemoteSessionTransfer(sessionId, sourceWorkspace.id)
            if (transferPayload?.summary && bundle.session?.header) {
              ;(bundle.session.header as any).transferredSessionSummary = transferPayload.summary
              ;(bundle.session.header as any).transferredSessionSummaryApplied = false
              console.log(`[Transfer] Summary generated: ${transferPayload.summary.length} chars`)
            }
          } catch (err) {
            console.warn('[Transfer] Summary generation failed:', err)
          }
        }

        console.log(`[Transfer] Export complete: ${bundle.session?.messages?.length ?? 0} messages, ${bundle.files?.length ?? 0} files`)

        const { url, token, remoteWorkspaceId } = targetWorkspace.remoteServer
        console.log(`[Transfer] Connecting to target remote server: ${url}`)
        const { client, error } = await connectToRemote(url, token, remoteWorkspaceId)
        if (!client) throw new Error(error ?? 'Connection failed to target remote server')
        console.log('[Transfer] Connected to target remote server')

        try {
          const preparedBundle = prepareChunkedPayload(bundle)
          const payloadSize = preparedBundle.bytes.length
          const payloadMB = (payloadSize / (1024 * 1024)).toFixed(1)

          const emitProgress = (chunkSent: number, chunkTotal: number) => {
            try { _event.sender.send('transfer:progress', { sessionIndex: idx, sessionCount: count, chunkSent, chunkTotal }) } catch { /* renderer may be gone */ }
          }

          if (payloadSize < CHUNKED_TRANSFER_THRESHOLD) {
            console.log(`[Transfer] Bundle size: ${payloadMB}MB (< 5MB threshold) → using direct RPC`)
            emitProgress(0, 1)
            const result = await client.invoke('sessions:import', remoteWorkspaceId, bundle, 'fork')
            emitProgress(1, 1)
            return result
          }

          const chunkCount = getChunkCount(payloadSize)
          console.log(`[Transfer] Bundle size: ${payloadMB}MB (>= 5MB threshold) → using chunked transfer (${chunkCount} chunks)`)
          return await invokeChunked(
            client,
            'sessions:import',
            [remoteWorkspaceId, bundle, 'fork'],
            1,
            emitProgress,
            preparedBundle,
          )
        } finally {
          client.destroy()
        }
      })

      // Export a session bundle to a local JSON file (session menu → "Export").
      // Main-process orchestrated: the renderer has no generic save-dialog or
      // writeFile capability, so the whole flow (bundle → save dialog → write)
      // runs here. Returns the written file path, or null when the user
      // cancelled the save dialog.
      ipcMain.handle('__session:exportToFile', async (event, sessionId: string) => {
        if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required')
        if (!sessionManager) throw new Error('Session manager not initialized')

        const { getWorkspaceByNameOrId } = await import('@polo-ai/shared/config')
        const { sanitizeFilename } = await import('@polo-ai/server-core/handlers')

        const workspaceId = windowManager?.getWorkspaceForWindow(event.sender.id)
        if (!workspaceId) throw new Error('Unable to resolve workspace for export')
        const workspace = getWorkspaceByNameOrId(workspaceId)
        if (!workspace) throw new Error(`Source workspace ${workspaceId} not found`)

        const bundle = await sessionManager.exportSession(sessionId, workspace.id)
        if (!bundle) throw new Error(`Failed to export session ${sessionId}`)

        // Default filename: sanitized session display name + short id suffix
        // (keeps exports identifiable without risking path traversal or
        // filesystem-invalid characters). Falls back to the bare session id.
        const sessionName = sessionManager.getSessions(workspace.id).find(s => s.id === sessionId)?.name
        const defaultBase = sessionName
          ? `${sanitizeFilename(sessionName)}-${sessionId.slice(0, 8)}`
          : sessionId

        const saveOptions = {
          defaultPath: join(app.getPath('downloads'), `${defaultBase}.json`),
          filters: [{ name: 'JSON', extensions: ['json'] }],
        }
        const parentWindow = BrowserWindow.fromWebContents(event.sender)
        const result = parentWindow
          ? await dialog.showSaveDialog(parentWindow, saveOptions)
          : await dialog.showSaveDialog(saveOptions)
        if (result.canceled || !result.filePath) return null

        const { writeFile } = await import('fs/promises')
        await writeFile(result.filePath, JSON.stringify(bundle, null, 2), 'utf-8')
        return result.filePath
      })

      // App relaunch (for server config changes — NOT an update install)
      ipcMain.handle('app:relaunch', () => {
        app.relaunch()
        app.exit(0)
      })

      // Language change: sync from renderer to main process and rebuild native menu
      ipcMain.handle('i18n:changeLanguage', async (_event, lang: string) => {
        i18n.changeLanguage(lang)
        // product-closure U6: independent browser-toolbar entries follow the
        // main window's language live (their persist:browser-pane partition
        // isolates them from the main window's localStorage language cache).
        browserPaneManager?.broadcastToolbarLanguage(lang)
        const { rebuildMenu } = await import('./menu')
        await rebuildMenu()
      })

      ipcMain.on('__get-ws-port', (e) => {
        e.returnValue = instance.port
      })
      ipcMain.on('__get-ws-token', (e) => {
        e.returnValue = instance.token
      })
      ipcMain.on('__get-workspace-remote-config', (e) => {
        const wsId = windowManager?.getWorkspaceForWindow(e.sender.id)
        if (!wsId) { e.returnValue = null; return }
        const ws = getWorkspaceByNameOrId(wsId)
        e.returnValue = ws?.remoteServer ?? null
      })

      // Server config RPC handlers (LOCAL_ONLY — Electron-specific)
      const runningServerState = {
        host: rpcHost,
        port: instance.port,
        tls: !!tls,
        token: serverToken,
        enabled: serverModeEnabled,
      }

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_CONFIG, async () => {
        const { getServerConfig: getConfig } = await import('@polo-ai/shared/config')
        return getConfig()
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.SET_SERVER_CONFIG, async (_ctx: unknown, config: unknown) => {
        const { setServerConfig: setConfig } = await import('@polo-ai/shared/config')
        const cfg = config as import('@polo-ai/shared/config/server-config').ServerConfig
        // Validate port range
        if (cfg.port < 1024 || cfg.port > 65535) {
          throw new Error(`Port must be between 1024 and 65535, got ${cfg.port}`)
        }
        // Validate cert/key files exist if provided
        if (cfg.tlsCertPath && !existsSync(cfg.tlsCertPath)) {
          throw new Error(`Certificate file not found: ${cfg.tlsCertPath}`)
        }
        if (cfg.tlsKeyPath && !existsSync(cfg.tlsKeyPath)) {
          throw new Error(`Private key file not found: ${cfg.tlsKeyPath}`)
        }
        setConfig(cfg)
      })

      instance.wsServer.handle(RPC_CHANNELS.settings.GET_SERVER_STATUS, async () => {
        const { getServerConfig: getConfig } = await import('@polo-ai/shared/config')
        const saved = getConfig()
        const protocol = runningServerState.tls ? 'wss' : 'ws'

        // Determine display host (LAN IP if bound to 0.0.0.0)
        let displayHost = runningServerState.host
        if (displayHost === '0.0.0.0' || displayHost === '::') {
          const os = await import('os')
          const nets = os.networkInterfaces()
          for (const name of Object.keys(nets)) {
            for (const net of nets[name] ?? []) {
              if (net.family === 'IPv4' && !net.internal) {
                displayHost = net.address
                break
              }
            }
            if (displayHost !== '0.0.0.0' && displayHost !== '::') break
          }
        }

        // Only compare port/tls/token when at least one side has server mode enabled.
        // When both are disabled, the running port is random — comparing it to the
        // saved default (9100) would always produce a false "restart required" banner.
        const needsRestart = saved.enabled !== runningServerState.enabled
          || ((saved.enabled || runningServerState.enabled) && (
            saved.port !== runningServerState.port
            || (!!saved.tlsCertPath) !== runningServerState.tls
            || (saved.token ?? '') !== runningServerState.token
          ))

        return {
          running: true,
          host: runningServerState.host,
          port: runningServerState.port,
          tls: runningServerState.tls,
          url: `${protocol}://${displayHost}:${runningServerState.port}`,
          token: runningServerState.token,
          needsRestart,
          insecureWarning: isInsecureBind,
        }
      })

      // TLS enforcement — warn when server mode binds to a network address without TLS
      // Mirrors the hard guard in packages/server/src/index.ts but warns instead of blocking,
      // since the user explicitly enabled server mode via UI (may be on a trusted LAN).
      const isInsecureBind = serverModeEnabled && !tls
        && !['127.0.0.1', 'localhost', '::1'].includes(rpcHost)
      if (isInsecureBind) {
        mainLog.warn(
          '[server-mode] WARNING: Listening on a network address without TLS. ' +
          'Auth tokens will be sent in cleartext. ' +
          'Configure TLS certificates in Settings > Server.'
        )
      }

      // Wire EventSink to Electron-specific services
      // Must happen BEFORE createInitialWindows() so event handlers use WS from the start
      windowManager.setRpcEventSink(moduleSink!, resolveClientId)
      const { setMenuEventSink } = await import('./menu')
      setMenuEventSink(moduleSink!, resolveClientId)
      const { setNotificationEventSink } = await import('./notifications')
      setNotificationEventSink(moduleSink!, resolveClientId)

      // Headless: print connection details
      if (isHeadless) {
        console.log(`POLO_AI_SERVER_URL=${instance.protocol}://${instance.host}:${instance.port}`)
        console.log(`POLO_AI_SERVER_TOKEN=${instance.token}`)
      }
    }

    // Restore the synchronous authenticated-account mirror from the
    // persisted Admin credentials BEFORE any window exists, so the webview
    // attach gate never has to decide on the fail-closed `unknown` state in
    // practice. Bounded: on a stalled restore the gate stays `unknown` and
    // refuses every partition (fail-closed) instead of blocking startup.
    await Promise.race([
      whenInitialSyncTrustedProductSpaceAccountRestored(),
      new Promise(resolve => setTimeout(resolve, 5_000)),
    ])

    // Create initial windows (restores from saved state or opens first workspace)
    // In headless mode the server runs without any UI — skip window creation.
    if (!isHeadless) {
      await createInitialWindows()
    }

    // Run credential health check at startup to detect issues early
    // (corruption, machine migration, missing credentials for default connection)
    // Skip in thin-client mode — credentials are managed by the remote server.
    if (!isClientOnly) {
      try {
        const { getCredentialManager } = await import('@polo-ai/shared/credentials')
        const credentialManager = getCredentialManager()
        const health = await credentialManager.checkHealth()
        recordCredentialCheck(health.healthy, health.issues.map(issue => issue.type))
        if (!health.healthy) {
          mainLog.warn('Credential health check failed:', health.issues)
          // Issues will be displayed in Settings → AI when user navigates there
        }
      } catch (err) {
        recordCredentialCheck(false, ['check_threw'])
        mainLog.error('Credential health check error:', err)
      }
    }

    // Initialize power manager (loads setting, must happen after config is available)
    // Non-critical — powerSaveBlocker may not work on headless/xvfb setups
    try {
      const { initPowerManager } = await import('./power-manager')
      await initPowerManager()
    } catch (err) {
      mainLog.warn('[power] Power manager init failed (non-critical):', err instanceof Error ? err.message : err)
    }

    // Set Sentry context tags for error grouping (no PII — just config classification).
    // Runs after init so config and auth state are available.
    // Derives values from the default LLM connection instead of legacy config fields.
    try {
      const { getLlmConnection, getDefaultLlmConnection } = await import('@polo-ai/shared/config')
      const workspaces = getWorkspaces()
      const defaultConnSlug = getDefaultLlmConnection()
      const defaultConn = defaultConnSlug ? getLlmConnection(defaultConnSlug) : null
      Sentry.setTag('authType', defaultConn?.authType ?? 'unknown')
      Sentry.setTag('providerType', defaultConn?.providerType ?? 'unknown')
      Sentry.setTag('hasCustomEndpoint', String(!!defaultConn?.baseUrl))
      Sentry.setTag('model', defaultConn?.defaultModel ?? 'default')
      Sentry.setTag('workspaceCount', String(workspaces.length))
    } catch (err) {
      mainLog.warn('Failed to set Sentry context tags:', err)
    }

    // Initialize auto-update (check immediately on launch)
    // Skip in dev mode to avoid replacing /Applications app and launching it instead
    // POO-223: update stage transitions are mirrored into the diagnostic log.
    if (moduleSink) setAutoUpdateEventSink(withDiagUpdateEvents(moduleSink))
    // Snapshot multi-window state BEFORE quitAndInstall. electron-updater
    // (Squirrel.Mac) destroys BrowserWindows between quitAndInstall and
    // before-quit firing; saving from before-quit alone would overwrite
    // window-state.json with an empty array.
    setBeforeUpdateQuitHook(() => captureAndSaveWindowState('pre-update'))
    if (app.isPackaged) {
      checkForUpdatesOnLaunch().catch(err => {
        mainLog.error('[auto-update] Launch check failed:', err)
      })
    } else {
      mainLog.info('[auto-update] Skipping auto-update in dev mode')
    }

    // Process pending deep link from cold start
    if (pendingDeepLink) {
      mainLog.info('Processing pending deep link', describeDeepLinkForLog(pendingDeepLink))
      await handleDeepLink(pendingDeepLink, windowManager, moduleSink ?? undefined, moduleClientResolver ?? undefined)
      pendingDeepLink = null
    }

    mainLog.info('App initialized successfully')
    if (isDebugMode) {
      mainLog.info('Debug mode enabled - logs at:', getLogFilePath())
    }
    mainLog.info('Messaging gateway log path:', getMessagingGatewayLogFilePath())
  } catch (error) {
    mainLog.error('Failed to initialize app:', error instanceof Error ? error.message : error, (error as any)?.stack)
    // Continue anyway - the app will show errors in the UI
  }

  // POO-573 (BOOT-04): the boot chain walked to its end (success or handled
  // failure). Mark it so the watchdog never fires on a completing boot.
  completeBootWatchdog()

  // macOS: Re-create window when dock icon is clicked
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      recreateMainWindowFromSavedState()
    }
  })

  // POO-260 U-C13: 应用回前台是记忆用户开关缓存的第三个刷新时机（前两个：
  // SYNC_CONNECTIONS 提交段、runtime fence 变更）。Fire-and-forget：节流、
  // 单飞与静默都在 switch-cache 模块内；运营未配置时零网络调用。
  app.on('browser-window-focus', () => {
    void import('@polo-ai/server-core/memory/switch-cache')
      .then(({ noteMemoryAppForeground }) => noteMemoryAppForeground())
      .catch(() => {
        // 静默：开关缓存刷新失败不得影响窗口生命周期。
      })
  })
})

app.on('window-all-closed', () => {
  if (process.env.POLO_AI_HEADLESS) return  // headless server stays alive
  // On macOS, apps typically stay active until explicitly quit
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

const beforeQuitCleanup = new BeforeQuitCleanupCoordinator()

// POO-450 (U13): the handler deps the before-quit journal drain runs with —
// captured when createHandlerDeps builds them (the only place they exist
// before the RPC server takes ownership). Null until bootstrap completes.
let fileEditPublishDeps: HandlerDeps | null = null

/**
 * POO-469 B1: rebuild the main window from the saved window state (last
 * focused workspace, else the first one). Shared by the macOS 'activate'
 * handler and the quit-confirm zero-window recovery: on Windows/Linux the
 * last-window close IS the quit request, so a cancelled quit-confirm leaves
 * zero windows — without a rebuild the app lingers as a headless zombie.
 * No-op when the window manager is not ready or no workspace exists.
 * Review minor-1: a headless runtime (POO_AI_HEADLESS) must never grow a GUI
 * window — every caller ('activate', second-instance, quit-confirm recovery)
 * funnels through here, so the guard lives at the top.
 */
function recreateMainWindowFromSavedState(): void {
  if (process.env.POLO_AI_HEADLESS) return  // headless runtime never builds GUI windows
  if (!windowManager) return
  // Open first workspace or last focused
  const workspaces = getWorkspaces()
  if (workspaces.length === 0) return
  const savedState = loadWindowState()
  const wsId = savedState?.lastFocusedWorkspaceId || workspaces[0].id
  // Verify workspace still exists
  if (workspaces.some(ws => ws.id === wsId)) {
    windowManager.createWindow({ workspaceId: wsId })
  } else {
    windowManager.createWindow({ workspaceId: workspaces[0].id })
  }
}

/**
 * POO-469 review minor-3: recover the zero-window state after a cancelled
 * quit that leaves the app ALIVE — the quit-cancelled dialog's「继续使用」
 * choice and the cleanup-chain failure catch both funnel here (the quit-confirm
 * cancel branch already does the same via its deps). Windows/Linux treat the
 * last-window close AS the quit request, so "confirmed quit → cleanup failed
 * → keep using the app" leaves ZERO windows; without this rebuild the app
 * lingers as a headless zombie. macOS deliberately runs windowless (dock
 * 'activate' reopens), so it never rebuilds — same decision as the quit-confirm
 * cancel branch (shouldRecreateWindowAfterQuitCancel).
 */
function recreateMainWindowAfterQuitCancelled(): void {
  if (!shouldRecreateWindowAfterQuitCancel(process.platform, BrowserWindow.getAllWindows().length)) return
  mainLog.info('[quit-confirm] app alive with zero windows after cancelled quit; recreating main window')
  recreateMainWindowFromSavedState()
}

/**
 * Capture the current multi-window state and persist it to disk.
 * Called from two sites:
 *   - before-quit (normal quit path, reason='before-quit')
 *   - installUpdate hook (auto-update path, reason='pre-update'), because
 *     electron-updater destroys BrowserWindows between quitAndInstall and
 *     before-quit firing — by the time before-quit runs, getWindowStates()
 *     returns an empty array and would clobber the on-disk state.
 * Returns the number of windows saved, or -1 if windowManager isn't ready.
 */
function captureAndSaveWindowState(reason: 'before-quit' | 'pre-update'): number {
  if (!windowManager) return -1
  const windows = windowManager.getWindowStates()
  const focusedWindow = BrowserWindow.getFocusedWindow()
  const lastFocusedWorkspaceId = focusedWindow
    ? windowManager.getWorkspaceForWindow(focusedWindow.webContents.id) ?? undefined
    : undefined
  saveWindowState({ windows, lastFocusedWorkspaceId })
  mainLog.info('[window-state] saved', { windowCount: windows.length, reason })
  return windows.length
}

// Save window state and clean up resources before quitting.
// POO-223: clearing the run marker here is what tells the next launch that
// this one ended cleanly (force-quit/crash never reach will-quit).
app.on('will-quit', () => {
  shutdownDiagEvents(isUpdating() ? 'update-install' : 'quit')
  shutdownTerminalIntegration()
})
app.on('before-quit', (event) => {
  if (beforeQuitCleanup.isExitAllowed()) return
  // POO-469 (Q4A): quitting with tasks still running requires explicit
  // confirmation listing the running count (cross-project — every quit path
  // funnels through before-quit). Consumed events are prevented here; a
  // confirmed quit re-enters app.quit() with the one-shot flag set, and an
  // update install keeps electron-updater's own quit flow ungated.
  if (interceptQuitForRunningSessions({
    getRunningSessions: () => sessionManager?.getActiveSessionsInfo() ?? [],
    isUpdateInProgress: isUpdating,
    preventQuit: () => event.preventDefault(),
    quitNow: () => app.quit(),
    platform: process.platform,
    getWindowCount: () => BrowserWindow.getAllWindows().length,
    recreateMainWindow: () => recreateMainWindowFromSavedState(),
    logger: {
      info: message => mainLog.info(message),
      error: (message, error) => mainLog.error(message, error),
    },
  })) return
  // POO-438: kill the prewarmed assistant subprocess on every quit path —
  // synchronous, cannot cancel the quit, and must run before the
  // sessionManager-less early return below.
  disposeWarmPiSubprocess()
  // POO-486 P2: cancel every live connector connect session (Feishu/DingTalk
  // device-code children, folder probes, WeCom sockets) on EVERY quit path —
  // the sessions cancel synchronously; the returned promise covers the
  // channel stops (bounded at 3s) and is awaited in the quit cleanup chain
  // below (POO-577 复审 9). Stale 'connecting' rows are zeroed by the boot
  // sweep on the next launch.
  const connectorCancelWork = cancelAllConnectorSessions()
  // POO-577 U4-F: quit must never leave an auth window behind — destroy
  // every connector auth window (guarded ones included; destroy bypasses
  // the close guard by design).
  windowManager?.closeAllConnectorAuthWindows()
  const mustStopLocalApps = hasLocalAppRuntimeManager()
  if (!sessionManager && !mustStopLocalApps) {
    // No cleanup chain runs on this path — fire-and-forget (best-effort,
    // same posture as before the async turn).
    void connectorCancelWork
    windowManager?.setAppQuitting(true)
    return
  }

  const attempt = beforeQuitCleanup.begin(event, async () => {
    // Ensure Cmd+Q/app quit bypasses layered window close interception (Cmd+W behavior).
    windowManager?.setAppQuitting(true)

    // POO-577 复审 9: the quit-path connector stop is AWAITED — the fast
    // stop (stdin → SIGTERM → 1s → SIGKILL, no `event stop` one-shots) and
    // the temp-entry disposal finish (bounded at 3s inside) before the quit
    // proceeds, instead of racing a dying process. 二轮 4⑤: a rejection
    // here must never break the quit chain.
    await connectorCancelWork.catch(() => {})

    // POO-469: snapshot the sessions still processing at quit time — at the
    // VERY TOP of the chain, BEFORE any runtime teardown runs. Acceptance fix
    // (真机 E2E NT-LIFE-02): the snapshot used to sit just before
    // flushAllSessions(), AFTER shutdownLocalAppRuntime /
    // shutdownCliManagedBrokers — steps that stop the runtimes a turn may be
    // running on, settling its processing state before the snapshot read it,
    // so the record was written empty even with a task running (same for the
    // SIGTERM path — it funnels through this chain via markQuitAutoConfirmed).
    // Unconfirmed quits never reach this cleanup; update installs
    // intentionally record too (they kill running tasks just the same).
    recordProcessingSessionsForQuit(sessionManager)

    // POO-450 (U13 退出冲洗): drain the pending-upload journal — bounded at
    // 3s. The renderers' pagehide flush enqueues (and may finish) their own
    // publishes; this covers journaled entries (network-failed uploads, a
    // quit that cut a renderer flush short). Never cancels the quit — the
    // journal's 启动补传 retries whatever is left.
    if (fileEditPublishDeps) {
      try {
        const { flushPendingUploadsBeforeQuit } = await import('@polo-ai/server-core/file-edit/project-sync')
        const drained = await flushPendingUploadsBeforeQuit({
          deps: fileEditPublishDeps,
          ctx: { clientId: 'main-before-quit', workspaceId: null, webContentsId: null },
        }, 3_000)
        mainLog.info('[file-edit] before-quit journal drain', drained)
      } catch (error) {
        mainLog.warn('[file-edit] before-quit journal drain failed:', error)
      }
    }

    if (windowManager) {
      const windows = windowManager.getWindowStates()
      // Empty-snapshot guard: during update-quit, electron-updater has already
      // destroyed all BrowserWindows by the time before-quit fires. The pre-update
      // hook already saved the real state — don't let this late save overwrite it.
      if (windows.length === 0 && isUpdating()) {
        mainLog.warn('[window-state] skip save: empty snapshot during update-quit (pre-update snapshot wins)')
      } else {
        captureAndSaveWindowState('before-quit')
      }
      // Diagnostic correlation with installUpdate's [update-flow] log.
      mainLog.info('[update-flow] before-quit save', {
        windowCount: windows.length,
        electronWindowCount: BrowserWindow.getAllWindows().length,
        isUpdating: isUpdating(),
        reason: isUpdating() ? 'update-quit' : 'user-quit',
      })
    }

    if (mustStopLocalApps) {
      const canQuit = await canQuitAfterLocalAppShutdown(
        shutdownLocalAppRuntime,
        {
          info: message => mainLog.info(message),
          error: (message, error) => mainLog.error(message, error),
        },
      )
      if (!canQuit) {
        windowManager?.setAppQuitting(false)
        // The quit did not happen — the chain-top snapshot must not survive
        // describing tasks the app is about to keep running (POO-469 验收).
        clearInterruptedSessionsRecord()
        mainLog.error('Quit cancelled because local app runtimes were not fully stopped')
        // POO-469 m1: the「重试退出」path keeps the quit-confirm one-shot flag
        // (the user already confirmed THIS quit — the re-entered app.quit()
        // must not pop the confirmation a second time). The flag resets only
        // when the user picks「继续使用」below.
        handleQuitCancellation('local-app-runtime', {
          info: message => mainLog.info(message),
          error: (message, error) => mainLog.error(message, error),
        }, undefined, () => {
          resetQuitConfirmation()
          // Review minor-3: the user is back in control — on Win/Linux the
          // quit may have closed the last window; rebuild instead of leaving
          // the app alive with zero windows.
          recreateMainWindowAfterQuitCancelled()
        })
        return false
      }
    }

    if (!await shutdownCliManagedBrokers()) {
      windowManager?.setAppQuitting(false)
      // Same rollback as the local-app-runtime cancel above (POO-469 验收).
      clearInterruptedSessionsRecord()
      mainLog.error('Quit cancelled because managed CLI runtimes were not fully stopped')
      // POO-469 m1: see the local-app-runtime branch — keep the confirmation
      // marker for the retry, reset it on「继续使用」.
      handleQuitCancellation('cli-managed-broker', {
        info: message => mainLog.info(message),
        error: (message, error) => mainLog.error(message, error),
      }, undefined, () => {
        resetQuitConfirmation()
        // Review minor-3: see the local-app-runtime branch.
        recreateMainWindowAfterQuitCancelled()
      })
      return false
    }

    // POO-341: drain the canvas-tab persistence BEFORE any teardown — a
    // 500ms debounce would otherwise lose a tab opened right before quitting.
    // Synchronous config write, never throws.
    try {
      canvasTabsPersister.flushAll()
      mainLog.info('Flushed pending canvas tab writes')
    } catch (error) {
      mainLog.error('Failed to flush canvas tab writes:', error)
    }

    // Flush all pending session writes before quitting
    if (sessionManager) {
      try {
        await sessionManager.flushAllSessions()
        mainLog.info('Flushed all pending session writes')
      } catch (error) {
        mainLog.error('Failed to flush sessions:', error)
      }
      // Clean up SessionManager resources (file watchers, timers, etc.)
      await sessionManager.cleanup()

      // Clean up browser pane instances
      if (browserPaneManager) {
        browserPaneManager.destroyAll()
      }

      // POO-135 验收修复 (SB-CANVAS-OUT): close canvas popups so the closed
      // broadcasts reconcile every renderer before teardown.
      if (canvasPopupManager) {
        canvasPopupManager.destroyAll()
      }

      // Clean up OAuth flow store (stop periodic cleanup timer)
      if (oauthFlowStore) {
        oauthFlowStore.dispose()
      }

      // Stop all model refresh timers
      getModelRefreshService().stopAll()

      // Stop messaging gateways so the WhatsApp worker subprocess exits cleanly.
      if (messagingHandle) {
        try {
          await messagingHandle.dispose()
        } catch (err) {
          mainLog.error('[messaging] dispose failed:', err)
        }
      }

      // Clean up power manager (release power blocker)
      const { cleanup: cleanupPowerManager } = await import('./power-manager')
      cleanupPowerManager()

      // Release the server lock file so the next launch doesn't see a stale PID.
      // This must happen regardless of the exit path (normal quit or update quit).
      releaseServerLock()
      if (publishedElectronRuntime) {
        removeElectronRuntimeDiscovery({
          path: publishedElectronRuntime.path,
          expectedRecord: publishedElectronRuntime.record,
        })
        publishedElectronRuntime = null
      }
    }

    return true
  })
  if (!attempt.started || !attempt.promise) return

  void attempt.promise.then((canExit) => {
    if (!canExit) return
    // If update is in progress, let electron-updater handle the quit flow.
    // Force exit breaks the NSIS installer on Windows.
    if (isUpdating()) {
      mainLog.info('Update in progress, letting electron-updater handle quit')
      app.quit()
    } else {
      app.exit(0)
    }
  }).catch((error) => {
    windowManager?.setAppQuitting(false)
    // The cleanup chain failed — the quit did not happen, so the chain-top
    // interrupted-sessions snapshot rolls back too (POO-469 验收).
    clearInterruptedSessionsRecord()
    // POO-469 m1/m5: the cleanup chain failed WITHOUT reaching the
    // quit-cancelled dialog — no retry is in flight, so the next quit must
    // confirm again (same「继续使用」semantics; the retry path above is the
    // contrast case and keeps the marker).
    resetQuitConfirmation()
    // Review minor-3: same「继续使用」semantics — a Win/Linux quit in flight
    // may have closed the last window; don't linger as a zero-window zombie.
    recreateMainWindowAfterQuitCancelled()
    mainLog.error('Quit preparation failed:', error)
  })
})

// Handle uncaught exceptions — forward to Sentry explicitly since registering
// a custom handler can interfere with @sentry/electron's automatic capture.
process.on('uncaughtException', (error) => {
  mainLog.error('Uncaught exception:', error)
  Sentry.captureException(error)
})

process.on('unhandledRejection', (reason, promise) => {
  mainLog.error('Unhandled rejection at:', promise, 'reason:', reason)
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)))
})

// POO-484: SIGTERM（DMG 安装器停旧实例 / 系统关停）改走与用户退出同一条
// app.quit() 清理链（before-quit 清理 → will-quit 里 shutdownDiagEvents 清
// run marker），被停的实例不再留下 app_prev_run_abnormal_exit。默认行为是
// 立即死，清理链完全没机会跑。4 秒兜底：清理链卡住（比如某个 before-quit
// 异步步骤悬挂）时强制退出；timer unref，正常退出不受它影响。
// 复审修复：第二次 SIGTERM 立即快退（reason=sigterm_repeat）—— 安装器停旧
// 对每个 pid 只发一次 SIGTERM（8 秒后升级 SIGKILL），重复 SIGTERM 只可能来
// 自系统关停等外部来源；此时清理链没跑完也别等，快退日志带 reason 字段便
// 于事后区分强退原因。
let sigtermCount = 0
process.on('SIGTERM', () => {
  sigtermCount += 1
  if (sigtermCount >= 2) {
    mainLog.warn('SIGTERM received again, fast exit', { reason: 'sigterm_repeat' })
    app.exit(0)
    return
  }
  mainLog.info('SIGTERM received, quitting gracefully')
  // POO-469：SIGTERM 是外部停机（DMG 安装器停旧实例/系统关停），无人应答确认框——
  // 自动放行（一次性标记，被 gate 读取即消费），清理链照跑、被掐断会话照写记录。
  markQuitAutoConfirmed()
  setTimeout(() => {
    mainLog.warn('SIGTERM graceful quit did not settle within 4s, forcing exit', {
      reason: 'sigterm_grace_timeout',
    })
    app.exit(0)
  }, 4000).unref()
  app.quit()
})

// Last-resort synchronous cleanup for initialization failures and forced exits.
process.on('exit', () => {
  if (publishedElectronRuntime) {
    removeElectronRuntimeDiscovery({
      path: publishedElectronRuntime.path,
      expectedRecord: publishedElectronRuntime.record,
    })
    publishedElectronRuntime = null
  }
  // POO-341 r1 (review High-7): synchronous, IDEMPOTENT backstop for the
  // canvas-tab persistence. `app:relaunch` goes through `app.exit(0)` and
  // BYPASSES before-quit, so a tab opened in the last 500ms debounce window
  // was lost on every relaunch; this drain runs on every exit path and is a
  // no-op when the before-quit flush already emptied the pending queue.
  // flushAll never throws by design — the try/catch keeps even a broken
  // store from crashing the exit hook, and the failure lands in the log.
  try {
    canvasTabsPersister.flushAll()
  } catch (error) {
    mainLog.warn('[canvas-persistence] exit-time flush failed:', error instanceof Error ? error.message : String(error))
  }
})
