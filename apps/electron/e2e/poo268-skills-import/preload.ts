/**
 * poo268-skills-import fixture preload: exposes ONLY the programmable fixture
 * channels over an EXPLICIT method table — NOT a Proxy (the Electron context
 * bridge cannot clone a Proxy: "An object could not be cloned" kills the whole
 * preload). The renderer-used electronAPI surface was enumerated from the
 * source tree (grep electronAPI.* over apps/electron/src/renderer) and every
 * name is listed in exactly one bucket:
 *
 *   pcMethods/pmMethods  → main-process fixture stores (`fixture-pc`/`fixture-pm`)
 *   fixtureMethods       → main-process `fixture-stub` with per-name answers
 *   neutralMethods       → main-process `fixture-stub` neutral `{}` (args never
 *                          forwarded: some callers pass non-cloneable payloads)
 *   eventMethods         → `stub:<name>` subscribers, always a real unsubscribe
 *   browserPane/canvasPane → explicit stub namespaces (submethods listed)
 */
import { contextBridge, ipcRenderer } from 'electron'
import { toBridgeCarriableError } from '../../src/shared/rpc-error-bridge'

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
const pmMethods = [
  'pmListProjects', 'pmCreateProject', 'pmUpdateProject',
  'pmAddProjectMembers', 'pmRemoveProjectMember', 'pmUpdateProjectMember',
  'pmListOrganizationColleagues',
  'pmListProjectMembers', 'pmCreateEnterprise', 'pmQueryCreateReceipt',
]

// POO-253 / POO-268 project-skills channels: the skills view (list / empty
// state / detail) plus the local import entry whose failure is the evidence.
// Every one is invokeCoded in production (channel-map.ts), so the bucket
// re-carries the polo-rpc-code marker like pc/pm do.
const pskillMethods = [
  'pskillList', 'pskillGetSource', 'pskillGetFiles', 'pskillCreate', 'pskillUpdate',
  'pskillDelete', 'pskillSetEnablement', 'pskillExport', 'pskillExportAll',
  'pskillImportFromLocal', 'pskillListPersonalSkills', 'pskillImportFromPersonalSkills',
  'pskillGetLocalState', 'pskillSubmitLocalCopy', 'pskillDiscardLocalChanges',
  'pskillListVersions', 'pskillRollbackVersion', 'pskillListProposals',
  'pskillGetProposalFiles', 'pskillDecideProposal', 'pskillCopySpaceSkillToProject',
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
  'onCloseRequested', 'onNotificationNavigate', 'onBadgeDraw', 'onBadgeDrawWindows',
  'onTransferProgress', 'onCreatorSkillProgress', 'onCopilotDeviceCode',
  'onMessagingBindingChanged', 'onMessagingPendingChanged', 'onMessagingPlatformStatus',
  'onSessionFilesChanged', 'onAdminReauthRequired', 'onWhatsAppEvent',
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

const api: Record<string, unknown> = {
  isChannelAvailable: () => true,
  browserPane: browserPaneStub,
  canvasPane: canvasPaneStub,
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
for (const method of pmMethods) {
  api[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pm', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}
for (const method of pskillMethods) {
  api[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pskill', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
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
