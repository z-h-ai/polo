/**
 * POO-304 file preview fixture preload: exposes ONLY the IPC fixture channels
 * so the host page (and the U6 popout carrier page) can run PRODUCTION
 * renderer code (RightSidebarPane + the browser-area file-tab components,
 * useBrowserAreaSync, the shared chat-link openers, the office viewers) over
 * the isolated fixture session. No production preload logic and no fixture
 * content is installed in the product.
 *
 * Surface families (an explicit method table, not a Proxy — the Electron
 * context bridge cannot clone a Proxy object):
 * - browserPane / browserArea: exactly the production ElectronAPI faces, served
 *   by the REAL BrowserPaneManager / BrowserAreaManager in harness main.
 * - file reads: readFile / readFileBinary / readFileDataUrl /
 *   readFilePreviewDataUrl / extractDocumentText / generateThumbnail — the
 *   harness main implements the PRODUCTION semantics of the file channels
 *   (validate → read; HEIC/HEIF/TIFF transcode through the Electron
 *   imageProcessor with the coded `image-format-unsupported` refusal;
 *   MarkItDown text extraction with the production limits).
 * - pc*: the POO-261 method table; pcFetchProjectFile / pcGetAsset are
 *   served by the harness main's fixture project store (stubbed admin
 *   getAsset/getDownload, the REAL PC_FETCH_CONFIRM_BYTES gate, the real
 *   `~/Polo/项目文件/` layout under the test root).
 * - stubs: neutral answers for the rest of the renderer-used surface. The
 *   OS-boundary stubs (openUrl / openFile / showInFolder) RECORD instead of
 *   acting — scenarios assert against the records, and UNCLAIMED records
 *   fail the run (the fixture must never touch the OS).
 */
import { contextBridge, ipcRenderer } from 'electron'
import { toBridgeCarriableError } from '../../src/shared/rpc-error-bridge'

/** Strips Electron's invoke-rejection prefix and re-carries the embedded
 * polo-rpc-code marker exactly as the production preload bridge does (the
 * use-project-file-source failure mapping reads the code via
 * readRpcErrorCode). */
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

// Exactly the methods of the production browserPane bridge.
const browserMethods = [
  'create', 'destroy', 'list', 'navigate', 'goBack', 'goForward', 'reload', 'stop', 'focus',
  'embed', 'detachToPopup', 'setEmbedBounds', 'unembed', 'setEmbedOcclusion', 'setElementPicking',
  'emptyStateLaunch',
  'findInPage', 'stopFindInPage',
]
const browserPane: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of browserMethods) {
  browserPane[method] = (...args: unknown[]) => ipcRenderer.invoke('fixture-browser', method, ...args)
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

// Exactly the methods of the production ElectronAPI.browserArea face
// (including the POO-304 ref open on `openFile`).
const areaMethods = [
  'list', 'openUrl', 'openNewTab', 'activateTab', 'closeTab', 'restoreClosedTab',
  'moveTab', 'setCollapsed', 'setActiveSession', 'setAreaFocus', 'setControlSupported',
  'popOut', 'returnToSidebar', 'focusPopout',
  'openFile',
]
const browserArea: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of areaMethods) {
  browserArea[method] = (...args: unknown[]) => ipcRenderer.invoke('fixture-browser-area', method, ...args)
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

// POO-304 file channels — the read path the file tab contents call
// (FileTabContent / ProjectFileViewer / OfficeDocumentView).
const fileMethods = [
  'readFile', 'readFileBinary', 'readFileDataUrl', 'readFilePreviewDataUrl',
  'extractDocumentText', 'generateThumbnail',
]
/** Strips Electron's invoke-rejection prefix ("Error invoking remote method
 * 'fixture-file': Error: …") so the renderer sees the RAW error text exactly
 * like the production wire (WsRpcClient carries the server's message
 * verbatim — the transcode guard matches `error.message` strictly). */
const stripInvokePrefix = (error: unknown): Error => {
  const raw = String((error as Error)?.message ?? '')
  const match = raw.match(/^Error invoking remote method '[^']+': (?:Error: )?([\s\S]*)$/)
  return new Error(match ? match[1]! : raw)
}
const fileApi: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const method of fileMethods) {
  // The args travel as ONE array argument — main's handler reads args[0].
  fileApi[method] = async (...args: unknown[]) => {
    try {
      return await ipcRenderer.invoke('fixture-file', method, args)
    } catch (error) {
      throw stripInvokePrefix(error)
    }
  }
}

// POO-261 pc* method table (the project-context LOCAL_ONLY RPC boundary).
// pcFetchProjectFile / pcGetAsset carry the REF scenarios' download flow.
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
const pc: Record<string, (input: unknown) => Promise<unknown>> = {}
for (const method of pcMethods) {
  pc[method] = async (input: unknown) => {
    try {
      return await ipcRenderer.invoke('fixture-pc', method, input ?? {})
    } catch (error) {
      throw reCarryCoded(error)
    }
  }
}

// Neutral answers / OS-boundary recorders (fixture-stub). The recorder names
// are documented in main.ts — every entry lands in the evidence records.
const stubMethods = [
  'getTabBrowserApps', 'saveTabBrowserApps', 'appendGenUiAudit', 'organizationList',
  'packageGenUiAppArtifact', 'creatorAppPublish', 'registerGenUiCard', 'unregisterGenUiCard',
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
  'getSessionFiles', 'isDebugMode', 'logout', 'memberCircles',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange', 'getAllWorkspaceThemes',
  'getColorTheme', 'getSystemTheme', 'getWorkspaceColorTheme', 'loadPresetTheme',
  'loadPresetThemes', 'setWorkspaceColorTheme', 'changeLanguage',
  'getRichToolDescriptions', 'setRichToolDescriptions',
  'getAutoCapitalisation', 'setAutoCapitalisation', 'getSendMessageKey', 'setSendMessageKey',
  'getSpellCheck', 'setSpellCheck', 'readPreferences', 'writePreferences',
  'getPendingPlanExecution', 'getHomeRecentApps', 'setHomeRecentApps',
  'searchFiles', 'getHomeDir', 'openFileDialog', 'getFilePath',
  'productSpaceListActiveExecutions', 'productSpaceGetCatalog', 'invokeOnServer',
  'setDraft', 'setHomeQuickAccess', 'readUserAttachment', 'readWorkspaceImage',
  'writeWorkspaceImage', 'storeAttachment', 'debugLog', 'openSessionInNewWindow',
  // OS-boundary recorders (main records and FAILS the run on unclaimed use).
  'openUrl', 'openFile', 'showInFolder',
]
const stubs: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const name of stubMethods) {
  stubs[name] = (...args: unknown[]) => ipcRenderer.invoke('fixture-stub', name, args)
}

// Event subscribers: never fire, but return a real unsubscribe.
const eventStubs: Record<string, (cb: (...args: unknown[]) => void) => () => void> = {}
for (const name of [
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
]) {
  eventStubs[name] = listen(`stub:${name}`)
}

contextBridge.exposeInMainWorld('electronAPI', {
  browserPane,
  browserArea,
  ...fileApi,
  ...pc,
  isChannelAvailable: () => true,
  onAuditRecorded: listen('audit-recorded'),
  ...eventStubs,
  ...stubs,
})
