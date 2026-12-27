/**
 * poo402-flat-panels fixture preload: exposes ONLY the programmable fixture
 * channels over an EXPLICIT method table — NOT a Proxy (the Electron context
 * bridge cannot clone a Proxy: "An object could not be cloned" kills the whole
 * preload). The renderer-used electronAPI surface was enumerated from the
 * source tree (grep electronAPI.* over apps/electron/src/renderer) and every
 * name is listed in exactly one bucket:
 *
 *   pcMethods/pmMethods  → main-process fixture stores (`fixture-pc`/`fixture-pm`)
 *   stubAnswers          → inline constant answers for mount-time channels this
 *                          table (and main.ts) does not implement (POO-269 U8-F)
 *   fixtureMethods       → main-process `fixture-stub` with per-name answers —
 *                          INCLUDING the POO-402 programmable directory RPCs
 *                          (pskillListCallable / ppromptList: main.ts answers
 *                          per the selected dataset, and rejects in `fail`)
 *   neutralMethods       → main-process `fixture-stub` neutral `{}` (args never
 *                          forwarded: some callers pass non-cloneable payloads)
 *   eventMethods         → `stub:<name>` subscribers, always a real unsubscribe
 *   browserPane/canvasPane/browserArea → explicit stub namespaces
 */
import { contextBridge, ipcRenderer } from 'electron'
import { toBridgeCarriableError } from '../../src/shared/rpc-error-bridge'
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

const pcMethods = [
  'pcListCapabilities', 'pcGetSummary', 'pcListAssets', 'pcGetAsset', 'pcUploadFile',
  'pcUpdateAsset', 'pcSetConfirmed', 'pcSetPinned', 'pcTrashAsset', 'pcRestoreAsset',
  'pcDownloadAsset', 'pcGetPreviewUrl', 'pcReadAsset', 'pcSearchAssets', 'pcRebuild',
  'pcIndexRetry', 'pcScanFolder', 'pcStageCleanup', 'pcStageZipBatch',
]

const pmMethods = [
  'pmListProjects', 'pmEnsureDefaultProject', 'pmCreateProject', 'pmUpdateProject',
  'pmAddProjectMembers', 'pmRemoveProjectMember', 'pmUpdateProjectMember',
  'pmListOrganizationColleagues',
  'pmListProjectMembers', 'pmCreateEnterprise', 'pmQueryCreateReceipt',
]

// Renderer growth past the poo221 table — inert for the POO-402 scenarios,
// answered contract-plausible-but-empty by the main-process fixture store.
const pcMethodsGrown = [
  'pcArchiveEntry', 'pcCancelUpload', 'pcCreateEntry', 'pcDeleteEntry',
  'pcFetchProjectFile', 'pcGetEntry', 'pcGetEntryVersion', 'pcListAssetVersions',
  'pcListEntryVersions', 'pcListFacts', 'pcPrepareUpload', 'pcRelatedEntries',
  'pcRestoreEntry', 'pcRestoreEntryVersion', 'pcUnarchiveEntry', 'pcUpdateEntry',
]

// Fixture-owned answers (login state / workspace config boundaries). The two
// POO-402 directory RPCs ride here too — their per-dataset answers live in
// main.ts (`fixture-stub`).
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
  'pskillCopySpaceSkillToProject', 'pskillCreate', 'pskillDecideProposal',
  'pskillDelete', 'pskillDiscardLocalChanges', 'pskillExport', 'pskillExportAll',
  'pskillGetFiles', 'pskillGetProposalFiles', 'pskillGetSource',
  'pskillImportFromLocal', 'pskillImportFromPersonalSkills',
  'pskillListPersonalSkills', 'pskillListProposals', 'pskillListVersions',
  'pskillRollbackVersion', 'pskillSetEnablement', 'pskillSubmitLocalCopy',
  'pskillUpdate',
]

const eventMethods = [
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onSystemThemeChange',
  'onThemePreferencesChange', 'onWorkspaceThemeChange', 'onWindowFocusChange',
  'onSessionEvent', 'onReconnected', 'onTransportConnectionStateChanged',
  'onUnreadSummaryChanged', 'onAppThemeChange', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onLlmConnectionsChanged', 'onSkillsChanged',
  'onSourcesChanged', 'onStatusesChanged', 'onLabelsChanged', 'onAutomationsChanged',
  'onMenuNewChat', 'onMenuOpenSettings', 'onMenuToggleSidebar', 'onMenuToggleFocusMode',
  'onMenuKeyboardShortcuts', 'onMenuNewWindow', 'onMenuNewWindowFailed',
  'onMenuCloseTab',
  'onCloseRequested', 'onNotificationNavigate', 'onBadgeDraw', 'onBadgeDrawWindows',
  'onTransferProgress', 'onCreatorSkillProgress', 'onCopilotDeviceCode',
  'onMessagingBindingChanged', 'onMessagingPendingChanged', 'onMessagingPlatformStatus',
  'onSessionFilesChanged', 'onAdminReauthRequired', 'onWhatsAppEvent',
  'onProjectSkillDraftProposed',
  'onPcUploadProgress', 'onProjectPromptDraftProposed', 'onMenuToggleSessionList',
]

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

/** The conversation browser AREA stub (TabShell reads `list` on mount):
 * disarmed → `[]` (POO-402 never arms it — the right pane is out of scope). */
const browserAreaStub = {
  list: () => invoke('fixture-stub', 'browserArea.list', []),
  openUrl: (input: unknown) => invoke('fixture-stub', 'browserArea.openUrl', input),
  openNewTab: (input: unknown) => invoke('fixture-stub', 'browserArea.openNewTab', input),
  openCanvasTab: (input: unknown) => invoke('fixture-stub', 'browserArea.openCanvasTab', input),
  pinCanvasTab: (input: unknown) => invoke('fixture-stub', 'browserArea.pinCanvasTab', input),
  activateTab: (input: unknown) => invoke('fixture-stub', 'browserArea.activateTab', input),
  closeTab: (input: unknown) => invoke('fixture-stub', 'browserArea.closeTab', input),
  restoreClosedTab: (input: unknown) => invoke('fixture-stub', 'browserArea.restoreClosedTab', input),
  moveTab: (input: unknown) => invoke('fixture-stub', 'browserArea.moveTab', input),
  setCollapsed: (input: unknown) => invoke('fixture-stub', 'browserArea.setCollapsed', input),
  setActiveSession: (input: unknown) => invoke('fixture-stub', 'browserArea.setActiveSession', input),
  setAreaFocus: (input: unknown) => invoke('fixture-stub', 'browserArea.setAreaFocus', input),
  setControlSupported: (input: unknown) => invoke('fixture-stub', 'browserArea.setControlSupported', input),
  popOut: (input: unknown) => invoke('fixture-stub', 'browserArea.popOut', input),
  returnToSidebar: (input: unknown) => invoke('fixture-stub', 'browserArea.returnToSidebar', input),
  focusPopout: (input: unknown) => invoke('fixture-stub', 'browserArea.focusPopout', input),
  openFile: (input: unknown) => invoke('fixture-stub', 'browserArea.openFile', input),
  onFindRequested: listen('stub:browserArea.onFindRequested'),
  onFocusAddressRequested: listen('stub:browserArea.onFocusAddressRequested'),
  onStateChanged: listen('stub:browserArea.onStateChanged'),
  onRemoved: listen('stub:browserArea.onRemoved'),
  onFlashTab: listen('stub:browserArea.onFlashTab'),
  onControlChanged: listen('stub:browserArea.onControlChanged'),
  onFileFallback: listen('stub:browserArea.onFileFallback'),
}

const api: Record<string, unknown> = {
  isChannelAvailable: () => true,
  browserPane: browserPaneStub,
  canvasPane: canvasPaneStub,
  browserArea: browserAreaStub,
}
for (const method of [...pcMethods, ...pcMethodsGrown]) {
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
// POO-269 U8-F: inline constant answers for mount-time channels the fixture
// store does not implement (see poo398 preload for the full boundary notes).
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
