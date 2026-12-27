/**
 * POO-392/393 tab-nav fixture preload: the poo368-sidebar-ux fixture preload
 * union (browserPane/browserArea/canvasPane production faces, pc-star/pm-star
 * programmable project store, fixture/neutral/event electronAPI tables),
 * extended for the tab-navigation card's needs:
 *
 * - `pmUpdateProject` — the project-settings save wire (PTB-10/11 dirty
 *   confirm + saving freeze drive it; main answers with controllable latency
 *   and records every call);
 * - `ppromptList` / `ppromptListProposals` / `ppromptCreate` — the project
 *   prompts view directory channels (PTB-06's prompts view Esc layering);
 * - `memberCircles` — the production bridge SHAPE (an object with
 *   list/listMemberships/… methods, not a bare function): the home surface's
 *   MyCirclesPage/CircleDetailPage mount under it and render their honest
 *   failure faces (NAV-09 drives the route stack, not circle data).
 *
 * NOTE: an explicit method table, not a Proxy — the Electron context bridge
 * cannot clone a Proxy object. Methods the mounted surface calls but the
 * fixture does not meaningfully implement answer via `fixture-stub`; the
 * orchestrator records unexpected calls for evidence.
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

// ── browserPane: exactly the production browserPane bridge face (poo265). ──
const browserMethods = [
  'create', 'destroy', 'list', 'navigate', 'goBack', 'goForward', 'reload', 'stop', 'focus',
  'embed', 'detachToPopup', 'setEmbedBounds', 'unembed', 'setEmbedOcclusion', 'setElementPicking',
  'emptyStateLaunch',
  'findInPage', 'stopFindInPage',
]
const browserPane: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of browserMethods) {
  browserPane[method] = (...args: unknown[]) => invoke('fixture-browser', method, ...args)
}
Object.assign(browserPane, {
  onStateChanged: listen('state'),
  onRemoved: listen('removed'),
  onInteracted: listen('interacted'),
  onElementPickerEvent: listen('picker'),
  onDownloadEvent: listen('download'),
  onOpenRequested: listen('open'),
  onFindResult: listen('browser-pane-find-result'),
})

// ── browserArea: exactly the production ElectronAPI.browserArea face. ──────
const areaMethods = [
  'list', 'openUrl', 'openNewTab', 'activateTab', 'closeTab', 'restoreClosedTab',
  'moveTab', 'setCollapsed', 'setActiveSession', 'setAreaFocus', 'setControlSupported',
  'popOut', 'returnToSidebar', 'focusPopout',
  'openCanvasTab', 'pinCanvasTab',
  'openFile',
]
const browserArea: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of areaMethods) {
  browserArea[method] = (...args: unknown[]) => invoke('fixture-browser-area', method, ...args)
}
Object.assign(browserArea, {
  onStateChanged: listen('browser-area-state'),
  onRemoved: listen('browser-area-removed'),
  onFlashTab: listen('browser-area-flash'),
  onControlChanged: listen('browser-area-control'),
  onFileFallback: listen('browser-area-file-fallback'),
  onFindRequested: listen('browser-area-find-requested'),
  onFocusAddressRequested: listen('browser-area-focus-address'),
})

// ── canvasPane (poo265 face; this harness mounts no canvas instances). ────
const canvasMethods = [
  'embed', 'unembed', 'setEmbedOcclusion', 'hide', 'destroy', 'release',
  'detachToPopup', 'attachFromPopup', 'focus',
]
const canvasPane: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of canvasMethods) {
  canvasPane[method] = (...args: unknown[]) => invoke('fixture-canvas-pane', method, ...args)
}
Object.assign(canvasPane, {
  onStateChanged: listen('canvas-state'),
})

// ── pc*: the POO-261 programmable project store (coded errors carried). ───
const pcMethods = [
  'pcListCapabilities', 'pcGetSummary', 'pcListAssets', 'pcGetAsset', 'pcUploadFile',
  'pcUpdateAsset', 'pcSetConfirmed', 'pcSetPinned', 'pcTrashAsset', 'pcRestoreAsset',
  'pcDownloadAsset', 'pcGetPreviewUrl', 'pcReadAsset', 'pcSearchAssets', 'pcRebuild',
  'pcIndexRetry',
  'pcListAssetVersions', 'pcListFacts', 'pcCreateEntry', 'pcGetEntry', 'pcUpdateEntry',
  'pcDeleteEntry', 'pcListEntryVersions', 'pcGetEntryVersion', 'pcRestoreEntryVersion',
  'pcArchiveEntry', 'pcUnarchiveEntry', 'pcRestoreEntry', 'pcRelatedEntries',
  'pcGetDigest', 'pcFetchProjectFile',
]
const pcApi: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of pcMethods) {
  pcApi[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pc', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}

// ── pm*: project members + the POO-393 project-settings save wire. ────────
const pmMethods = [
  'pmListProjectMembers',
  'pmListCollaborationRoster',
  'pmListProductSpacesR3',
  'pmListProjects',
  'pmUpdateProject',
]
const pmApi: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of pmMethods) {
  pmApi[method] = async (input: unknown) => {
    try {
      return await invoke('fixture-pm', method, input)
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}

// ── memberCircles: the production bridge SHAPE with honest failure faces.
// The home surface's circle pages (NAV-09 fixture circles 页形态) mount this
// bridge and render their denied/unavailable faces — the scenario asserts the
// ClientPage ROUTE stack, never circle content.
const circleFailure = () => Promise.resolve({
  success: false as const,
  errorCode: 'session_unavailable',
  message: 'poo392 fixture: member circles data is not wired in this harness',
})
const memberCirclesApi = {
  list: circleFailure,
  listMemberships: circleFailure,
  previewRenewal: circleFailure,
  leave: circleFailure,
  getOrder: circleFailure,
  getCheckoutResult: circleFailure,
  getUpdates: circleFailure,
  getProfile: circleFailure,
  getSupport: circleFailure,
}

// ── fixture-owned answers (login/config boundaries; main answers richly). ──
const fixtureMethods = [
  'getSessionMessages', 'getSessions', 'getSession', 'sessionCommand', 'searchFiles',
  'readPreferences', 'writePreferences', 'getAutoCapitalisation', 'setAutoCapitalisation',
  'getSpellCheck', 'setSpellCheck', 'getSendMessageKey', 'setSendMessageKey',
  'getPendingPlanExecution', 'getHomeDir', 'openFileDialog',
  'generateThumbnail', 'cancelProcessing', 'getFilePath',
  'kbListCollections', 'kbSetSessionCollections', 'adminPaymentHandoff',
  'getWindowFocusState',
  'adminGetStatus',
  'productSpaceList',
  'myAppsList',
  // Settings-tab pages the scenarios land on (appearance/tool icons).
  'getToolIconConfigPath',
  'getToolIconMappings',
  // Project prompts view directory channels (PTB-06).
  'ppromptList', 'ppromptListProposals', 'ppromptCreate',
]

// OS-boundary recorders: forward the CALL ARGS so main's recorder sees the
// target (the fixture never executes an open itself).
const recordMethods = [
  'openUrl', 'openFile', 'showInFolder',
]

// ── neutral answers for the rest of the renderer-used surface (poo368's
// table, extended for the TabShell/AppShell mount). ─────────────────────────
const neutralMethods = [
  'getRuntimeEnvironment', 'getSetupNeeds', 'getWorkspaces', 'getServerStatus',
  'getServerConfig', 'getServerWorkspaces', 'getServerHomeDir', 'getTransportConnectionState',
  'getUnreadSummary', 'getSessionPermissionModeState', 'getDefaultPermissionsConfig',
  'getSourcePermissionsConfig', 'getWorkspacePermissionsConfig', 'getWorkspaceSettings',
  'getSystemWarnings', 'getDismissedUpdateVersion', 'getUpdateInfo', 'getLogoUrl',
  'getAppTheme', 'getNetworkProxySettings', 'getNotificationsEnabled',
  'getTerminalIntegrationStatus', 'getBrowserToolEnabled', 'getTaskOutput',
  'getGenerativeUiCanvasEnabled', 'getGenerativeUiInlineEnabled', 'getGoalProjection',
  'getKeepAwakeWhileRunning', 'getProductSpaceContextStorage', 'getWindowWorkspace',
  'getWindowLaunchContext', 'getWindowFocusState', 'getMcpTools', 'getSkills',
  'getSkillsUnfiltered', 'getSources', 'getStatuses', 'getLabels', 'getStatuses2',
  'listLabels', 'listStatuses', 'listLlmConnectionsWithStatus', 'listManagedSkills',
  'listViews', 'getAutomations', 'getAutomationHistory', 'getAutomationLastExecuted',
  'getEditPopoverPendingQuestion', 'getHomeQuickAccess', 'getAllDrafts',
  'getMessagingConfig', 'getMessagingBindings', 'getMessagingPendingSenders',
  'getMessagingPlatformAccessMode', 'getMessagingPlatformOwners', 'getMessagingSupergroup',
  'getTabBrowserApps', 'getSessionFiles', 'isDebugMode', 'logout',
  'openSessionInNewWindow', 'debugLog',
  'getAllWorkspaceThemes', 'getColorTheme', 'getSystemTheme', 'getWorkspaceColorTheme',
  'loadPresetTheme', 'loadPresetThemes', 'setWorkspaceColorTheme', 'changeLanguage',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange',
  'organizationList', 'getRichToolDescriptions', 'setRichToolDescriptions',
  'setDraft', 'setHomeQuickAccess', 'readFilePreviewDataUrl',
  'readUserAttachment', 'readWorkspaceImage', 'writeWorkspaceImage', 'storeAttachment',
  'invokeOnServer', 'productSpaceGetCatalog',
  // TabShell / workbench extras the shell mount reads.
  'saveTabBrowserApps', 'appendGenUiAudit', 'packageGenUiAppArtifact', 'creatorAppPublish',
  'registerGenUiCard', 'unregisterGenUiCard',
  'getHomeRecentApps', 'setHomeRecentApps',
  // Project-skills channels the skills view refresh reads on mount (PTB-06/07).
  'pskillList', 'pskillListCallable', 'pskillListPersonalSkills', 'pskillListProposals',
  'pskillListVersions', 'pskillGetLocalState', 'pskillGetProposalFiles', 'pskillGetSource',
  'pskillCreate', 'pskillDelete', 'pskillExport', 'pskillExportAll',
  'pskillImportFromLocal', 'pskillImportFromPersonalSkills', 'pskillRollbackVersion',
  'pskillSetEnablement', 'pskillSubmitLocalCopy', 'pskillDecideProposal',
  'pskillCopySpaceSkillToProject', 'pskillDiscardLocalChanges',
  // Menu/zoom RPCs the AppShell action handlers reference (never fired here,
  // kept neutral so an accidental fire cannot TypeError).
  'menuQuit', 'menuZoomIn', 'menuZoomOut', 'menuZoomReset',
]

// Event subscribers: never fire unless the orchestrator emits; real unsubscribe.
const eventMethods = [
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onSystemThemeChange',
  'onThemePreferencesChange', 'onWorkspaceThemeChange', 'onWindowFocusChange',
  'onSessionEvent', 'onReconnected', 'onTransportConnectionStateChanged',
  'onUnreadSummaryChanged', 'onAppThemeChange', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onLlmConnectionsChanged', 'onSkillsChanged',
  'onSourcesChanged', 'onStatusesChanged', 'onLabelsChanged', 'onAutomationsChanged',
  'onMenuNewChat', 'onMenuOpenSettings', 'onMenuToggleSidebar', 'onMenuToggleFocusMode',
  'onMenuKeyboardShortcuts', 'onMenuNewWindow', 'onMenuNewWindowFailed',
  'onMenuCloseTab', 'onCloseRequested', 'onNotificationNavigate', 'onBadgeDraw', 'onBadgeDrawWindows',
  'onTransferProgress', 'onCreatorSkillProgress', 'onCopilotDeviceCode',
  'onMessagingBindingChanged', 'onMessagingPendingChanged', 'onMessagingPlatformStatus',
  'onSessionFilesChanged', 'onAdminReauthRequired', 'onWhatsAppEvent',
  'onAuditRecorded',
  // POO-392/393 integration: channels that entered the host module graph
  // with the merged project-files batch (POO-382..386) and circle-return —
  // inert here (never fired), present so the graph loads.
  'onPcUploadProgress', 'onCircleReturnCandidate', 'onControlChanged',
  'onDownloadEvent', 'onFileFallback', 'onStateChanged', 'onRemoved',
  'onProjectPromptDraftProposed', 'onProjectSkillDraftProposed',
  'onInteracted',
]

const api: Record<string, unknown> = {
  isChannelAvailable: () => true,
}
for (const method of fixtureMethods) {
  api[method] = (...args: unknown[]) => invoke('fixture-stub', method, args)
}
for (const method of recordMethods) {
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
Object.assign(api, pcApi, pmApi, {
  memberCircles: memberCirclesApi,
  browserPane,
  browserArea,
  canvasPane,
  // poo304's file channels: readFile/readFileDataUrl/readFileBinary forward to
  // the fixture-file channel (production read semantics in main).
  readFile: (path: string) => invoke('fixture-file', 'readFile', [path]),
  readFileBinary: (path: string) => invoke('fixture-file', 'readFileBinary', [path]),
  readFileDataUrl: (path: string) => invoke('fixture-file', 'readFileDataUrl', [path]),
  extractDocumentText: (path: string) => invoke('fixture-file', 'extractDocumentText', [path]),
})

contextBridge.exposeInMainWorld('electronAPI', api)
