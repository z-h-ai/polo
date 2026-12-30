/**
 * POO-585 universal-editor fixture preload (cloned from poo449-pane-view's,
 * itself the UNION of three precedent fixture preloads).
 *
 * - poo265-browser-unify's REAL browserPane / browserArea / canvasPane
 *   bridges (the area world, the popout carrier, element picking);
 * - poo261-project-facts' pc-star/pm-star programmable project store channels
 *   and the fixture/neutral/event electronAPI stubs (the mounted production
 *   AppShell + ChatPage read a WIDE electronAPI surface);
 * - the file channels (poo304 read semantics live in main's fixture-file).
 *
 * POO-585 U14 additions (all FIXTURE channels — the production transports stay
 * untouched, nothing enters the tab protocol whitelist):
 * - `fileWriteText` / `fileEdit` → the fixture write/edit channels; main
 *   serves them through the PRODUCTION pipeline (`writeTextFile` /
 *   `dispatchFileEdit` from server-core) over the isolated workspace, with
 *   fault injection for SBH-HOLD-25;
 * - `pcEditLease` → the fixture answers `unavailable` (degrade-open,
 *   SBH-HOLD-34 discipline — the lease layer never blocks this harness);
 * - `sendMessage` / `showNotification` → recorded stubs (the popout send
 *   bridge and the appliedAfterWait notification read them).
 *
 * The synthetic session-event injection reuses the EXISTING `onSessionEvent`
 * stub event channel (`stub:onSessionEvent`): main sends synthetic
 * `file_edit_result` / `open_file_in_sidebar` payloads over the same
 * subscription production would use — no new bridge, no protocol change.
 *
 * NOTE: an explicit method table, not a Proxy — the Electron context bridge
 * cannot clone a Proxy object.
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
  // POO-585 (plan §2.4): the viewer zoom nudge — the production transport maps
  // browserArea.onZoomRequested onto `browser-area:zoom-requested`; this
  // fixture bridge carries the same payload shape on the raw channel below.
  onZoomRequested: listen('browser-area-zoom-requested'),
})

// ── canvasPane (poo265): the app-tab carrier surface. ──────────────────────
const canvasMethods = [
  'embed', 'unembed', 'setEmbedOcclusion', 'hide', 'destroy', 'release',
  'detachToPopup', 'attachFromPopup', 'focus',
]
const canvasPane: Record<string, ((...args: unknown[]) => Promise<unknown>) | ((cb: (...args: unknown[]) => void) => () => void)> = {}
for (const method of canvasMethods) {
  canvasPane[method] = (...args: unknown[]) => invoke('fixture-canvas-pane', method, ...args)
}
canvasPane.onStateChanged = listen('canvas-state')
const canvasGuestEval = (expr: string) => invoke('fixture-canvas-guest-eval', expr)

// ── pc*: the POO-261 programmable project store (coded errors carried).
// POO-585: pcEditLease answers `unavailable` (fixture degrade-open). ────────
const pcMethods = [
  'pcListCapabilities', 'pcGetSummary', 'pcListAssets', 'pcGetAsset', 'pcUploadFile',
  'pcUpdateAsset', 'pcSetConfirmed', 'pcSetPinned', 'pcTrashAsset', 'pcRestoreAsset',
  'pcDownloadAsset', 'pcGetPreviewUrl', 'pcReadAsset', 'pcSearchAssets', 'pcRebuild',
  'pcIndexRetry',
  'pcListAssetVersions', 'pcListFacts', 'pcCreateEntry', 'pcGetEntry', 'pcUpdateEntry',
  'pcDeleteEntry', 'pcListEntryVersions', 'pcGetEntryVersion', 'pcRestoreEntryVersion',
  'pcArchiveEntry', 'pcUnarchiveEntry', 'pcRestoreEntry', 'pcRelatedEntries',
  'pcGetDigest', 'pcFetchProjectFile', 'pcEditLease',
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

// ── pm*: project members (the mounted ChatPage reads the shared roster). ──
const pmMethods = [
  'pmListProjectMembers',
  'pmListCollaborationRoster',
  'pmListProductSpacesR3',
  'pmListProjects',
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

// ── fixture-owned answers (login/config boundaries; main answers richly).
// POO-585: sendMessage (the popout send bridge) and showNotification (the
// appliedAfterWait notification) are recorded stubs. ─────────────────────────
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
  'sendMessage',
  'showNotification',
]

// OS-boundary recorders: forward the CALL ARGS so main's recorder sees the
// target (the fixture never executes an open itself).
const recordMethods = [
  'openUrl', 'openFile', 'showInFolder',
]

// ── neutral answers for the rest of the renderer-used surface (poo261's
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
  'openSessionInNewWindow', 'debugLog', 'memberCircles',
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
  // Project-skills channels the skills view refresh reads on mount.
  'pskillList', 'pskillListCallable', 'pskillListPersonalSkills', 'pskillListProposals',
  'pskillListVersions', 'pskillGetLocalState', 'pskillGetProposalFiles', 'pskillGetSource',
  'pskillCreate', 'pskillDelete', 'pskillExport', 'pskillExportAll',
  'pskillImportFromLocal', 'pskillImportFromPersonalSkills', 'pskillRollbackVersion',
  'pskillSetEnablement', 'pskillSubmitLocalCopy', 'pskillDecideProposal',
  'pskillCopySpaceSkillToProject', 'pskillDiscardLocalChanges',
]

// Event subscribers: never fire unless the orchestrator emits; real unsubscribe.
// The synthetic file_edit_result injection rides `stub:onSessionEvent` — the
// SAME channel production's onSessionEvent traffic would use in this harness.
const eventMethods = [
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onSystemThemeChange',
  'onThemePreferencesChange', 'onWorkspaceThemeChange', 'onWindowFocusChange',
  'onSessionEvent', 'onReconnected', 'onTransportConnectionStateChanged',
  'onUnreadSummaryChanged', 'onAppThemeChange', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onLlmConnectionsChanged', 'onSkillsChanged',
  'onSourcesChanged', 'onStatusesChanged', 'onLabelsChanged', 'onAutomationsChanged',
  'onMenuNewChat', 'onMenuOpenSettings', 'onMenuToggleSidebar', 'onMenuToggleFocusMode',
  'onMenuKeyboardShortcuts', 'onMenuNewWindow', 'onMenuNewWindowFailed',
  'onMenuCloseTab', 'onMenuToggleSessionList',
  'onPcUploadProgress', 'onProjectPromptDraftProposed', 'onProjectSkillDraftProposed',
  'onCloseRequested', 'onNotificationNavigate', 'onBadgeDraw', 'onBadgeDrawWindows',
  'onTransferProgress', 'onCreatorSkillProgress', 'onCopilotDeviceCode',
  'onMessagingBindingChanged', 'onMessagingPendingChanged', 'onMessagingPlatformStatus',
  'onSessionFilesChanged', 'onAdminReauthRequired', 'onWhatsAppEvent',
  'onAuditRecorded',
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
  browserPane,
  browserArea,
  canvasPane,
  canvasGuestEval,
  // poo304's file channels: production read semantics in main.
  readFile: (path: string) => invoke('fixture-file', 'readFile', [path]),
  readFileBinary: (path: string) => invoke('fixture-file', 'readFileBinary', [path]),
  readFileDataUrl: (path: string) => invoke('fixture-file', 'readFileDataUrl', [path]),
  extractDocumentText: (path: string) => invoke('fixture-file', 'extractDocumentText', [path]),
  // POO-585 (U2/U14): the write/edit pair — fixture channels served through
  // the PRODUCTION pipeline in main (structured results, coded errors).
  fileWriteText: (input: unknown) => invoke('fixture-file-write', input).catch((error: unknown) => { throw reCarryCoded(error) }),
  fileEdit: (request: unknown) => invoke('fixture-file-edit', request).catch((error: unknown) => { throw reCarryCoded(error) }),
})

contextBridge.exposeInMainWorld('electronAPI', api)
