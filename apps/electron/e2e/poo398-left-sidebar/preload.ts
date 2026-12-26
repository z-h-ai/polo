/**
 * poo221-chat-layout fixture preload: exposes ONLY the programmable fixture
 * channels over an EXPLICIT method table — NOT a Proxy (the Electron context
 * bridge cannot clone a Proxy: "An object could not be cloned" kills the whole
 * preload). The renderer-used electronAPI surface was enumerated from the
 * source tree (grep electronAPI.* over apps/electron/src/renderer) and every
 * name is listed in exactly one bucket:
 *
 *   pcMethods/pmMethods  → main-process fixture stores (`fixture-pc`/`fixture-pm`)
 *   stubAnswers          → POO-269 U8-F: inline constant answers for channels
 *                          the fixture page tree reads but this table (and
 *                          main.ts) does not implement
 *   fixtureMethods       → main-process `fixture-stub` with per-name answers
 *   neutralMethods       → main-process `fixture-stub` neutral `{}` (args never
 *                          forwarded: some callers pass non-cloneable payloads)
 *   eventMethods         → `stub:<name>` subscribers, always a real unsubscribe
 *   browserPane/canvasPane → explicit stub namespaces (submethods listed)
 */
import { contextBridge, ipcRenderer } from 'electron'
import { toBridgeCarriableError } from '../../src/shared/rpc-error-bridge'
// POO-269 U8-F: contract-typed stub answers for channels the mounted surface
// gained after this harness was authored (see fixture-data.ts for the
// builders). PROJECT_ID is this fixture's real project id and doubles as the
// pskillList scope-echo fallback — a caller that omits its projectId still
// never gets a contract-blank ('') answer.
import {
  PROJECT_ID,
  emptyProjectSkillsListResponse,
  emptyProjectSkillsLocalStateResponse,
  fixtureProductSpacesR3Response,
} from './fixture-data'

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args)

/** Strips Electron's invoke-rejection prefix and re-carries the embedded
 * polo-rpc-code marker exactly as the production preload bridge does. */
const reCarryCoded = (error: unknown): unknown => {
  const raw = String((error as Error)?.message ?? '')
  const idx = raw.indexOf('polo-rpc-code:')
  if (idx >= 0) {
    return toBridgeCarriableError(new Error(raw.slice(idx)))
  }
  return toBridgeCarriableError(error)
}

const listen = (name: string) => (cb: (...args: unknown[]) => void) => {
  const h = (_: unknown, ...args: unknown[]) => cb(...args)
  ipcRenderer.on(name, h)
  return () => ipcRenderer.removeListener(name, h)
}

// POO-196 project-context channels kept for the 文件 view (pc*) plus the zip/
// folder staging entries the upload surface can reach.
const pcMethods = [
  'pcListCapabilities', 'pcGetSummary', 'pcListAssets', 'pcGetAsset', 'pcUploadFile',
  'pcUpdateAsset', 'pcSetConfirmed', 'pcSetPinned', 'pcTrashAsset', 'pcRestoreAsset',
  'pcDownloadAsset', 'pcGetPreviewUrl', 'pcReadAsset', 'pcSearchAssets', 'pcRebuild',
  'pcIndexRetry', 'pcScanFolder', 'pcStageCleanup', 'pcStageZipBatch',
]

// pm*: the project directory (pmListProjects drives the project tabs / tab
// reconciliation) plus the member/maintenance entries the surfaces may touch.
// POO-240 U5: pmEnsureDefaultProject joins the fixture-pm store (scenario-
// switched answers + per-call recording live in main.ts).
const pmMethods = [
  'pmListProjects', 'pmEnsureDefaultProject', 'pmCreateProject', 'pmUpdateProject',
  'pmAddProjectMembers', 'pmRemoveProjectMember', 'pmUpdateProjectMember',
  'pmListOrganizationColleagues',
  'pmListProjectMembers', 'pmCreateEnterprise', 'pmQueryCreateReceipt',
]

// POO-398 parity: the renderer tree grew past the poo221 table (POO-261
// entries/facts, POO-385 upload engine, POO-368 payment center, prompts and
// transfer families). Everything here is inert for the POO-398 scenarios —
// answered contract-plausible-but-empty by the main-process fixture store.
const pcMethodsGrown = [
  'pcArchiveEntry', 'pcCancelUpload', 'pcCreateEntry', 'pcDeleteEntry',
  'pcFetchProjectFile', 'pcGetEntry', 'pcGetEntryVersion', 'pcListAssetVersions',
  'pcListEntryVersions', 'pcListFacts', 'pcPrepareUpload', 'pcRelatedEntries',
  'pcRestoreEntry', 'pcRestoreEntryVersion', 'pcUnarchiveEntry', 'pcUpdateEntry',
]

// Fixture-owned answers (login state / workspace config boundaries).
const fixtureMethods = [
  'getSessionMessages', 'getSessions', 'getSession', 'sessionCommand', 'searchFiles',
  'readPreferences', 'writePreferences', 'getAutoCapitalisation', 'setAutoCapitalisation',
  'getSpellCheck', 'setSpellCheck', 'getSendMessageKey', 'setSendMessageKey',
  'getPendingPlanExecution', 'getHomeDir', 'openFileDialog', 'readFileBinary',
  'generateThumbnail', 'cancelProcessing', 'getFilePath', 'showInFolder',
  'kbListCollections', 'kbSetSessionCollections', 'adminPaymentHandoff',
  'getWindowFocusState', 'adminGetStatus', 'productSpaceList',
  'getUnreadSummary', 'getWorkspaceSettings', 'getProductSpaceContextStorage',
  'readWorkspaceImage', 'getSystemTheme', 'getColorTheme', 'getWorkspaceColorTheme',
  'getAllWorkspaceThemes', 'loadPresetTheme', 'loadPresetThemes', 'changeLanguage',
  'getLogoUrl', 'setRichToolDescriptions', 'getRichToolDescriptions',
  'getTabBrowserApps', 'saveTabBrowserApps', 'isDebugMode', 'debugLog',
  'organizationList', 'getHomeQuickAccess', 'getSources', 'getSkills',
  'getSkillsUnfiltered', 'listLabels', 'listStatuses', 'getStatuses', 'getLabels',
  'getAutomations', 'getAutomationHistory', 'getAutomationLastExecuted',
  'getSessionFiles', 'getTaskOutput', 'getMcpTools', 'listViews',
  // POO-398 parity additions (renderer growth past the poo221 table; none of
  // these surfaces are exercised by the POO-398 scenarios).
  'adminConsoleHandoff', 'adminDesktopLoginInit', 'adminDesktopLoginPoll',
  'adminListEntries', 'backupAndResetCredentialStore', 'chatTransferCancel',
  'chatTransferRetry', 'describeAttachment', 'extractDocumentText',
  'getAllDrafts', 'getDefaultPermissionsConfig', 'getEditPopoverPendingQuestion',
  'getErrorReportingEnabled', 'getGitBranch', 'getSessionPermissionModeState',
  'getSourcePermissionsConfig', 'getSystemWarnings',
  'getWorkspacePermissionsConfig', 'inspectCredentialStore',
  'migratePersonalHistory', 'myAppsList', 'packageGenUiAppArtifact',
  'paymentCenterResolveEntry', 'paymentCenterSetTheme', 'ppromptCreate',
  'ppromptDecideProposal', 'ppromptDelete', 'ppromptList',
  'ppromptListProposals', 'ppromptSubmitProposal', 'ppromptUpdate',
  'pskillListCallable', 'setBrowserControl', 'setErrorReportingEnabled',
  'setWorkspaceColorTheme', 'storeAttachmentByPath', 'supportDiagnosticsInfo',
  'supportOpenDiagLogFolder', 'supportPreviewReport', 'supportSubmitReport',
]

// Neutral answers for the rest of the renderer-used electronAPI surface
// (explicitly enumerated from the source tree; no Proxy).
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
  'logout', 'openUrl', 'openFile', 'openSessionInNewWindow', 'memberCircles',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange',
  'setDraft', 'setHomeQuickAccess', 'readFile', 'readFileDataUrl', 'readFilePreviewDataUrl',
  'readUserAttachment', 'writeWorkspaceImage', 'storeAttachment',
  'invokeOnServer', 'productSpaceGetCatalog',
  // POO-221 enumeration additions (mount surface: TabShell/AppShell/TopBar/
  // Navigation/ChatPage/HomePage/RightSidebarPane).
  'adminAcquirePhoneAuthChallenge', 'adminGetAuthConfig', 'adminGetPhoneAuthChallengeConfig',
  'adminLogin', 'adminLogout', 'adminRefreshBilling', 'adminSendPhoneAuthCode',
  'adminSetPassword', 'adminSyncConnections', 'adminValidate', 'adminVerifyPhoneAuthCode',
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
  'menuCopy', 'menuCut', 'menuMaximize', 'menuMinimize', 'menuNewWindow', 'menuPaste',
  'menuQuit', 'menuRedo', 'menuSelectAll', 'menuToggleDevTools', 'menuUndo',
  'menuZoomIn', 'menuZoomOut', 'menuZoomReset',
  'myAppsCreate', 'myAppsDelete', 'myAppsPublish', 'myAppsWithdraw',
  'openFolderDialog', 'openWorkspace',
  'performOAuth', 'productSpaceCancelSwitch', 'productSpaceCleanupLegacyState',
  'productSpaceCommitSwitch', 'productSpaceGetRestrictionState', 'productSpaceInstallSkill',
  'productSpaceListActiveExecutions', 'productSpaceListSkills', 'productSpacePrepareSwitch',
  'productSpaceResolveLaunch', 'productSpaceRestoreOfflineView', 'productSpaceRestrictActiveSpace',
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
  // POO-269 U8-F: the rest of the Enterprise Project Skills surface
  // (types.ts pskill* family, POO-253 / POO-253 v2). Only pskillList and
  // pskillGetLocalState are reached on mount (answered by the contract-typed
  // builders above); the action channels below answer neutral `{}` like
  // every unused method.
  'pskillCopySpaceSkillToProject', 'pskillCreate', 'pskillDecideProposal',
  'pskillDelete', 'pskillDiscardLocalChanges', 'pskillExport', 'pskillExportAll',
  'pskillGetFiles', 'pskillGetProposalFiles', 'pskillGetSource',
  'pskillImportFromLocal', 'pskillImportFromPersonalSkills',
  'pskillListPersonalSkills', 'pskillListProposals', 'pskillListVersions',
  'pskillRollbackVersion', 'pskillSetEnablement', 'pskillSubmitLocalCopy',
  'pskillUpdate',
]

// Event subscribers: never fire unless the orchestrator emits, always return
// a real unsubscribe.
const eventMethods = [
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onSystemThemeChange',
  'onThemePreferencesChange', 'onWorkspaceThemeChange', 'onWindowFocusChange',
  'onSessionEvent', 'onReconnected', 'onTransportConnectionStateChanged',
  'onUnreadSummaryChanged', 'onAppThemeChange', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onLlmConnectionsChanged', 'onSkillsChanged',
  'onSourcesChanged', 'onStatusesChanged', 'onLabelsChanged', 'onAutomationsChanged',
  'onMenuNewChat', 'onMenuOpenSettings', 'onMenuToggleSidebar', 'onMenuToggleFocusMode',
  'onMenuKeyboardShortcuts', 'onMenuNewWindow', 'onMenuNewWindowFailed',
  // POO-392/393 页签导航批次合入后 host 模块图新增的菜单事件（TabShell 订阅）：
  // 与 poo392-393-tab-nav harness 对齐，neutral 订阅、从不触发。
  'onMenuCloseTab',
  'onCloseRequested', 'onNotificationNavigate', 'onBadgeDraw', 'onBadgeDrawWindows',
  'onTransferProgress', 'onCreatorSkillProgress', 'onCopilotDeviceCode',
  'onMessagingBindingChanged', 'onMessagingPendingChanged', 'onMessagingPlatformStatus',
  'onSessionFilesChanged', 'onAdminReauthRequired', 'onWhatsAppEvent',
  // POO-269 U8-F: POO-253 v2 draft-proposed event (guarded at its call
  // sites, subscribed here for family completeness; never fires).
  'onProjectSkillDraftProposed',
  // POO-398 parity: renderer growth past the poo221 table (POO-385 upload
  // engine progress stream, POO-396 prompts draft event, session-list menu
  // event). Never fire unless the orchestrator emits.
  'onPcUploadProgress', 'onProjectPromptDraftProposed', 'onMenuToggleSessionList',
]

// Stub namespaces (explicit submethod tables — the bridge clones plain objects
// fine, but never Proxies or class instances).
const browserPaneStub = {
  create: () => invoke('fixture-stub', 'browserPane.create', []),
  destroy: () => invoke('fixture-stub', 'browserPane.destroy', []),
  list: () => invoke('fixture-stub', 'browserPane.list', []),
  navigate: () => invoke('fixture-stub', 'browserPane.navigate', []),
  goBack: () => invoke('fixture-stub', 'browserPane.goBack', []),
  goForward: () => invoke('fixture-stub', 'browserPane.goForward', []),
  reload: () => invoke('fixture-stub', 'browserPane.reload', []),
  stop: () => invoke('fixture-stub', 'browserPane.stop', []),
  focus: () => invoke('fixture-stub', 'browserPane.focus', []),
  embed: () => invoke('fixture-stub', 'browserPane.embed', []),
  detachToPopup: () => invoke('fixture-stub', 'browserPane.detachToPopup', []),
  setEmbedBounds: () => invoke('fixture-stub', 'browserPane.setEmbedBounds', []),
  unembed: () => invoke('fixture-stub', 'browserPane.unembed', []),
  setEmbedOcclusion: () => invoke('fixture-stub', 'browserPane.setEmbedOcclusion', []),
  setElementPicking: () => invoke('fixture-stub', 'browserPane.setElementPicking', []),
  emptyStateLaunch: () => invoke('fixture-stub', 'browserPane.emptyStateLaunch', []),
  onStateChanged: listen('stub:browserPane.onStateChanged'),
  onRemoved: listen('stub:browserPane.onRemoved'),
  onInteracted: listen('stub:browserPane.onInteracted'),
  onOpenRequested: listen('stub:browserPane.onOpenRequested'),
  onElementPickerEvent: listen('stub:browserPane.onElementPickerEvent'),
  onDownloadEvent: listen('stub:browserPane.onDownloadEvent'),
}
const canvasPaneStub = {
  embed: () => invoke('fixture-stub', 'canvasPane.embed', []),
  unembed: () => invoke('fixture-stub', 'canvasPane.unembed', []),
  setEmbedOcclusion: () => invoke('fixture-stub', 'canvasPane.setEmbedOcclusion', []),
  hide: () => invoke('fixture-stub', 'canvasPane.hide', []),
  destroy: () => invoke('fixture-stub', 'canvasPane.destroy', []),
  release: () => invoke('fixture-stub', 'canvasPane.release', []),
  detachToPopup: () => invoke('fixture-stub', 'canvasPane.detachToPopup', []),
  attachFromPopup: () => invoke('fixture-stub', 'canvasPane.attachFromPopup', []),
  focus: () => invoke('fixture-stub', 'canvasPane.focus', []),
  onStateChanged: listen('stub:canvasPane.onStateChanged'),
}

/**
 * POO-398: the conversation browser AREA fixture — `list` answers the
 * `browserAreaFixtureInfo` record while the orchestrator has the fixture
 * ARMED (LSB-03/11 premise: the right pane mounts as a foldable browser
 * AREA); disarmed it answers `[]` (LSB-04 drives the pure file-preview slot
 * instead — a non-foldable pane). `setCollapsed` mutates the fixture record
 * and broadcasts STATE_CHANGED, so the yield-chain fold (rule 06) lands the
 * same way production does. Every remaining method answers a neutral record.
 */
const browserAreaStub = {
  list: () => invoke('fixture-browser-area', 'list', []),
  openUrl: (input: unknown) => invoke('fixture-browser-area', 'openUrl', input),
  openNewTab: (input: unknown) => invoke('fixture-browser-area', 'openNewTab', input),
  openCanvasTab: (input: unknown) => invoke('fixture-browser-area', 'openCanvasTab', input),
  pinCanvasTab: (input: unknown) => invoke('fixture-browser-area', 'pinCanvasTab', input),
  activateTab: (input: unknown) => invoke('fixture-browser-area', 'activateTab', input),
  closeTab: (input: unknown) => invoke('fixture-browser-area', 'closeTab', input),
  restoreClosedTab: (input: unknown) => invoke('fixture-browser-area', 'restoreClosedTab', input),
  moveTab: (input: unknown) => invoke('fixture-browser-area', 'moveTab', input),
  setCollapsed: (input: unknown) => invoke('fixture-browser-area', 'setCollapsed', input),
  setActiveSession: (input: unknown) => invoke('fixture-browser-area', 'setActiveSession', input),
  setAreaFocus: (input: unknown) => invoke('fixture-browser-area', 'setAreaFocus', input),
  setControlSupported: (input: unknown) => invoke('fixture-browser-area', 'setControlSupported', input),
  popOut: (input: unknown) => invoke('fixture-browser-area', 'popOut', input),
  returnToSidebar: (input: unknown) => invoke('fixture-browser-area', 'returnToSidebar', input),
  focusPopout: (input: unknown) => invoke('fixture-browser-area', 'focusPopout', input),
  openFile: (input: unknown) => invoke('fixture-browser-area', 'openFile', input),
  onFindRequested: listen('stub:browserArea.onFindRequested'),
  onFocusAddressRequested: listen('stub:browserArea.onFocusAddressRequested'),
  onStateChanged: listen('stub:browserArea.onStateChanged'),
  onRemoved: listen('stub:browserArea.onRemoved'),
  onFlashTab: listen('stub:browserArea.onFlashTab'),
  onControlChanged: listen('stub:browserArea.onControlChanged'),
  onFileFallback: listen('stub:browserArea.onFileFallback'),
  /** Orchestrator-only: arm/disarm the seeded area (never called by production). */
  __poo398ArmArea: (on: boolean) => invoke('fixture-browser-area', '__arm', on),
}

const api: Record<string, unknown> = {
  isChannelAvailable: () => true,
  browserPane: browserPaneStub,
  canvasPane: canvasPaneStub,
  browserArea: browserAreaStub,
}
for (const method of pcMethods) {
  // Production parity (build-api.ts codedErrors): the trusted side answers
  // with a coded Error; recover the embedded marker from the invoke rejection
  // prefix and re-carry it the way the context bridge expects.
  api[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pc', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}
for (const method of pcMethodsGrown) {
  api[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pc', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}
for (const method of pmMethods) {
  api[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pm', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}
// POO-269 U8-F: inline constant answers for channels the fixture page tree
// reads but this table (and main.ts) does not implement — no fixture-store
// round-trip (the main-side handlers' `default` is `{}`, shape-wrong here).
// The builders in fixture-data.ts carry their contract return types, which
// pin the structure; checking them is a MANUAL scoped strict tsc
// (`/tmp/poo269-u8f/tsconfig-harness.json` — needs typeRoots), not wired
// into any package script or CI, and run as-is it exits 2 on three
// pre-existing baseline drift sites. Empty lists / empty local state, zero
// business logic.
const stubAnswers: Record<string, (input: unknown) => unknown> = {
  pskillList: (input) => emptyProjectSkillsListResponse(
    String((input as { projectId?: string } | null)?.projectId ?? PROJECT_ID),
  ),
  pskillGetLocalState: () => emptyProjectSkillsLocalStateResponse(),
  pmListProductSpacesR3: () => fixtureProductSpacesR3Response(),
}
for (const [method, answer] of Object.entries(stubAnswers)) {
  api[method] = async (input: unknown) => answer(input)
}
for (const method of fixtureMethods) {
  api[method] = (...args: unknown[]) => invoke('fixture-stub', method, args)
}
for (const method of neutralMethods) {
  // Neutral answers must NOT forward caller args: some production callers
  // pass non-cloneable payloads (theme preferences with functions), and a
  // failed clone would surface as a renderer-side error.
  api[method] = () => invoke('fixture-stub', method, [])
}
for (const method of eventMethods) {
  api[method] = listen(`stub:${method}`)
}

contextBridge.exposeInMainWorld('electronAPI', api)
