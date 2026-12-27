/**
 * poo259-payment-center U7 fixture preload.
 *
 * The payment/admin/shell RPC methods come from the PRODUCTION transport
 * stack: a real `WsRpcClient` (apps/electron/src/transport/client.ts) +
 * the production `buildClientApi` over the FULL production CHANNEL_MAP —
 * `window.electronAPI.paymentCenterResolveEntry` / `paymentCenterSetTheme` /
 * `adminPaymentHandoff` / `openUrl` are the exact production methods, wired
 * to the harness main's real WsRpcServer (where the REAL
 * `registerPaymentCenterHandlers` is registered, plus harness-owned handlers
 * for the two fixture-owned channels `admin:paymentHandoff` and
 * `shell:openUrl`).
 *
 * Everything the mounted production surfaces touch but this harness does not
 * implement (sessions, catalog, preferences…) is answered by an EXPLICIT
 * fixture method table over `poo259-fixture` IPC — the same enumeration
 * approach as poo221. NOT a Proxy (the context bridge cannot clone one).
 *
 * On the BASELINE tree this file is identical: CHANNEL_MAP there simply lacks
 * the payment entries, so `electronAPI.paymentCenterResolveEntry` is undefined
 * and no baseline call path ever reaches it.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { WsRpcClient } from '../../src/transport/client'
import { buildClientApi } from '../../src/transport/build-api'
import { CHANNEL_MAP } from '../../src/transport/channel-map'

const webContentsId: number = ipcRenderer.sendSync('poo259-get-wc-id')
const rpcInfo = ipcRenderer.sendSync('poo259-rpc-info') as { port: number; workspaceId: string }

const client = new WsRpcClient(`ws://127.0.0.1:${rpcInfo.port}`, {
  token: '',
  workspaceId: rpcInfo.workspaceId,
  webContentsId,
  autoReconnect: true,
  mode: 'local',
  clientCapabilities: [],
})
client.connect()

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args)

/** Fixture-owned answers (login state / workspace config boundaries) resolved
 * by the orchestrator under 'poo259-fixture'. EXCLUDING everything that must
 * stay on the production RPC path (paymentCenter*, adminPaymentHandoff,
 * openUrl, tabBrowser apps, pm/pc reads — those have WsRpcServer handlers). */
const fixtureMethods = [
  'getSessionMessages', 'getSessions', 'getSession', 'sessionCommand', 'searchFiles',
  'readPreferences', 'writePreferences', 'getAutoCapitalisation', 'setAutoCapitalisation',
  'getSpellCheck', 'setSpellCheck', 'getSendMessageKey', 'setSendMessageKey',
  'getPendingPlanExecution', 'getHomeDir', 'openFileDialog', 'readFileBinary',
  'generateThumbnail', 'cancelProcessing', 'getFilePath', 'showInFolder',
  'kbListCollections', 'kbSetSessionCollections',
  'getWindowFocusState', 'productSpaceList',
  'getWorkspaceSettings', 'getProductSpaceContextStorage',
  'readWorkspaceImage', 'getSystemTheme', 'getColorTheme', 'getWorkspaceColorTheme',
  'getAllWorkspaceThemes', 'loadPresetTheme', 'loadPresetThemes', 'changeLanguage',
  'getLogoUrl', 'setRichToolDescriptions', 'getRichToolDescriptions',
  'isDebugMode', 'debugLog',
  'organizationListMembers', 'organizationListInvitations', 'getHomeQuickAccess', 'getSources', 'getSkills',
  'getSkillsUnfiltered', 'listLabels', 'listStatuses', 'getStatuses', 'getLabels',
  'getAutomations', 'getAutomationHistory', 'getAutomationLastExecuted',
  'getSessionFiles', 'getTaskOutput', 'getMcpTools', 'listViews',
  'adminAcquirePhoneAuthChallenge', 'adminGetAuthConfig', 'adminGetPhoneAuthChallengeConfig',
  'adminLogin', 'adminLogout', 'adminRefreshBilling', 'adminSendPhoneAuthCode',
  'adminSetPassword', 'adminSyncConnections', 'adminValidate', 'adminVerifyPhoneAuthCode',
  'logout', 'openFile', 'openSessionInNewWindow',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange',
  'setDraft', 'setHomeQuickAccess', 'readFile', 'readFileDataUrl', 'readFilePreviewDataUrl',
  'readUserAttachment', 'writeWorkspaceImage', 'storeAttachment',
]

/** Neutral answers for the rest of the renderer-used electronAPI surface;
 * caller args are NOT forwarded (some carry non-cloneable payloads). */
const neutralMethods = [
  'getRuntimeEnvironment', 'getSetupNeeds', 'getWorkspaces', 'getServerStatus',
  'getServerConfig', 'getServerWorkspaces', 'getServerHomeDir', 'getTransportConnectionState',
  'getDismissedUpdateVersion', 'getUpdateInfo', 'getAppTheme',
  'getNetworkProxySettings', 'getNotificationsEnabled',
  'getTerminalIntegrationStatus', 'getBrowserToolEnabled',
  'getGenerativeUiCanvasEnabled', 'getGenerativeUiInlineEnabled', 'getGoalProjection',
  'getKeepAwakeWhileRunning', 'getWindowWorkspace',
  'getWindowLaunchContext', 'listLlmConnectionsWithStatus', 'listManagedSkills',
  'getMessagingConfig', 'getMessagingBindings', 'getMessagingPendingSenders',
  'getMessagingPlatformAccessMode', 'getMessagingPlatformOwners', 'getMessagingSupergroup',
  'menuNewWindow', 'menuQuit', 'menuMinimize', 'menuMaximize', 'menuZoomIn', 'menuZoomOut', 'menuZoomReset',
  'allowMessagingPendingSender', 'appendGenUiAudit', 'browseForGitBash',
  'cancelCloseWindow', 'checkForUpdates', 'checkGitBash', 'checkWorkspaceSlug',
  'clearClaudeOAuthState', 'confirmCloseWindow', 'createEditPopoverSession',
  'createServerWorkspace', 'createSession', 'createWorkspace',
  'creatorSkillCancel', 'creatorSkillDeleteBackups', 'creatorSkillGetDownloadGrant',
  'creatorSkillGetSafetyStatus', 'creatorSkillIgnoreVersion', 'creatorSkillInstall',
  'creatorSkillListBackups', 'creatorSkillUpdateSafetyStatus',
  'deferSetup', 'deleteAutomation', 'deleteLabel', 'deleteSession', 'deleteSource',
  'disconnectMessagingPlatform', 'dismissMessagingPendingSender', 'dismissUpdate',
  'duplicateAutomation', 'exchangeClaudeCode', 'exportResources', 'exportSessionToFile',
  'forgetMessagingPlatform', 'generateMessagingPairingCode', 'getPiProviderModels',
  'getToolIconConfigPath', 'getToolIconMappings', 'importResources', 'installUpdate', 'killShell',
  'listServerDirectory', 'localApps', 'markAllSessionsRead',
  'menuCopy', 'menuCut', 'menuNewWindow', 'menuPaste', 'menuRedo', 'menuSelectAll',
  'menuToggleDevTools', 'menuUndo',
  'myAppsCreate', 'myAppsDelete', 'myAppsPublish', 'myAppsWithdraw',
  'openFolderDialog', 'openWorkspace',
  'performOAuth', 'productSpaceCancelSwitch', 'productSpaceCleanupLegacyState',
  'productSpaceCommitSwitch', 'productSpaceGetRestrictionState', 'productSpaceInstallSkill',
  'productSpaceListActiveExecutions', 'productSpaceListSkills', 'productSpacePrepareSwitch',
  'productSpaceRestoreOfflineView', 'productSpaceRestrictActiveSpace',
  'productSpaceRevokeActiveContext', 'productSpaceSetSkillEnablement', 'productSpaceStopExecution',
  'productSpaceStopSwitchExecutions',
  'reconnectTransport', 'refreshBadge', 'registerGenUiCard', 'relaunchApp',
  'removeWorkspace', 'reorderStatuses', 'replayAutomation', 'respondToCredential',
  'respondToPermission', 'respondToQuestion', 'saveLarkCredentials', 'saveLlmConnection',
  'saveTelegramToken', 'saveViews', 'searchSessionContent', 'sendDeepLinkActionResult',
  'sendMessage', 'setAutomationEnabled', 'setBrowserToolEnabled', 'setDefaultLlmConnection',
  'setDockIconWithBadge', 'setGenerativeUiCanvasEnabled', 'setGenerativeUiInlineEnabled',
  'setGitBashPath', 'setKeepAwakeWhileRunning', 'setManagedSkillEnablement',
  'setMessagingBindingAccess', 'setMessagingPlatformAccessMode', 'setMessagingPlatformOwners',
  'setNetworkProxySettings', 'setNotificationsEnabled', 'setServerConfig',
  'setTrafficLightsVisible', 'setupLlmConnection', 'showNotification', 'startChatGptOAuth',
  'startClaudeOAuth', 'startCopilotOAuth', 'switchWorkspace', 'testAutomation',
  'testLarkCredentials', 'testLlmConnection', 'testLlmConnectionSetup', 'testRemoteConnection',
  'testTelegramToken', 'transferSessionToWorkspace', 'unbindMessagingBinding',
  'unbindMessagingSupergroup', 'unregisterGenUiCard', 'unwatchSessionFiles',
  'updateProductSpaceContextStorage', 'updateWorkspaceRemoteServer', 'updateWorkspaceSetting',
  'watchSessionFiles',
]

/** Event subscribers over the fixture bus: never fire unless the orchestrator
 * emits, always return a real unsubscribe. (Deep-link navigation rides the
 * production WS client — it stays in CHANNEL_MAP, not here.) */
const eventMethods = [
  'onDefaultPermissionsChanged', 'onSystemThemeChange',
  'onThemePreferencesChange', 'onWorkspaceThemeChange', 'onWindowFocusChange',
  'onSessionEvent', 'onReconnected', 'onTransportConnectionStateChanged',
  'onUnreadSummaryChanged', 'onAppThemeChange', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onLlmConnectionsChanged', 'onSkillsChanged',
  'onSourcesChanged', 'onStatusesChanged', 'onLabelsChanged', 'onAutomationsChanged',
  'onMenuNewChat', 'onMenuOpenSettings', 'onMenuToggleSidebar', 'onMenuToggleFocusMode',
  'onMenuKeyboardShortcuts', 'onMenuNewWindow', 'onMenuNewWindowFailed',
  'onCloseRequested', 'onNotificationNavigate', 'onBadgeDraw', 'onBadgeDrawWindows',
  'onTransferProgress', 'onCreatorSkillProgress', 'onCopilotDeviceCode',
  'onMessagingBindingChanged', 'onMessagingPendingChanged', 'onMessagingPlatformStatus',
  'onSessionFilesChanged', 'onAdminReauthRequired', 'onWhatsAppEvent',
]

// Explicit stub namespaces (poo221 parity — the context bridge cannot clone a
// Proxy): the home surface touches the browser pane manager; every method
// answers the neutral fixture shape and every on* listener is a real noop
// unsubscribe.
const paneMethods = [
  'create', 'destroy', 'list', 'navigate', 'goBack', 'goForward', 'reload', 'stop',
  'focus', 'embed', 'detachToPopup', 'setEmbedBounds', 'unembed', 'setEmbedOcclusion',
  'setElementPicking', 'emptyStateLaunch', 'attachFromPopup', 'release', 'hide',
] as const
function paneStub(prefix: string): Record<string, unknown> {
  const stub: Record<string, unknown> = {}
  for (const method of paneMethods) {
    stub[method] = () => invoke('poo259-fixture', `${prefix}.${method}`, [])
  }
  stub.onStateChanged = () => () => {}
  stub.onRemoved = () => () => {}
  stub.onInteracted = () => () => {}
  stub.onOpenRequested = () => () => {}
  stub.onElementPickerEvent = () => () => {}
  stub.onDownloadEvent = () => () => {}
  return stub
}

const fixtureApi: Record<string, unknown> = {
  isChannelAvailable: () => true,
  browserPane: paneStub('browserPane'),
  canvasPane: paneStub('canvasPane'),
}

// POO-326 review (harness 缺陷): `memberCircles` must be an OBJECT with the
// bridge's method shape (`useMemberCircles.fetchRelations` calls
// `api.list()` / `api.listMemberships()`), not a bare fixture function — the
// bare function made `api.list` "not a function" and threw an unhandled
// rejection on every host boot. Every method answers the neutral
// session-unavailable failure; the hook keeps its last receipt (never fakes
// success).
const memberCirclesMethods = [
  'list', 'listMemberships', 'previewRenewal', 'leave', 'getOrder',
  'getCheckoutResult', 'getUpdates', 'getProfile', 'getSupport',
] as const
fixtureApi.memberCircles = Object.fromEntries(memberCirclesMethods.map(method => [
  method,
  () => invoke('poo259-fixture', `memberCircles.${method}`, []),
]))
for (const method of fixtureMethods) {
  fixtureApi[method] = (...args: unknown[]) => invoke('poo259-fixture', method, args)
}
for (const method of neutralMethods) {
  fixtureApi[method] = () => invoke('poo259-fixture', method, [])
}
for (const method of eventMethods) {
  fixtureApi[method] = (cb: (...args: unknown[]) => void) => {
    const handler = (_: unknown, ...args: unknown[]) => cb(...args)
    ipcRenderer.on(`poo259-evt:${method}`, handler)
    return () => ipcRenderer.removeListener(`poo259-evt:${method}`, handler)
  }
}

// Production methods FIRST (WsRpcClient + buildClientApi + CHANNEL_MAP), then
// the fixture overrides — paymentCenterResolveEntry / paymentCenterSetTheme /
// adminPaymentHandoff / openUrl / tabBrowser / pm/pc reads stay PRODUCTION.
const productionApi = buildClientApi(client, CHANNEL_MAP, (ch) => client.isChannelAvailable(ch))
const electronAPI = { ...(productionApi as unknown as Record<string, unknown>), ...fixtureApi }

contextBridge.exposeInMainWorld('electronAPI', electronAPI)

/** Harness control bridge for the orchestrator (launch info + scenario
 * drivers that need the RENDERER side: production context probes, theme
 * flips, revoke trigger over IPC). */
contextBridge.exposeInMainWorld('poo259Bridge', {
  launch: (): Promise<Record<string, unknown>> => invoke('poo259-harness', 'launch', []),
  control: (method: string, args?: unknown): Promise<unknown> =>
    invoke('poo259-harness', method, args),
})
