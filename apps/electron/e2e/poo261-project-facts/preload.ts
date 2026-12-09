/**
 * poo261-project-facts fixture preload: exposes ONLY the programmable fixture
 * channels. Every pc* method forwards to the main-process fixture store
 * (`fixture-pc`), which owns latency, fault injection and the asset/entry
 * state machines; the orchestrator reprograms it per scenario.
 *
 * The pc method table mirrors the C2/C6 electronAPI shape exactly (红线③):
 * the 17 legacy channels plus C2's versions/facts/entry-family/related/
 * digest and C6's fetch-to-local. `pcSetPinned` stays exposed — the channel
 * is frozen until admin R2, the client just never calls it.
 *
 * NOTE: an explicit method table, not a Proxy — the Electron context bridge
 * cannot clone a Proxy object ("An object could not be cloned" kills the
 * whole preload). Methods the mounted surface calls but the fixture does not
 * implement meaningfully answer via the generic `fixture-stub` channel; the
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

// POO-261 project-context channels (LOCAL_ONLY RPC boundary under test).
const pcMethods = [
  'pcListCapabilities', 'pcGetSummary', 'pcListAssets', 'pcGetAsset', 'pcUploadFile',
  'pcUpdateAsset', 'pcSetConfirmed', 'pcSetPinned', 'pcTrashAsset', 'pcRestoreAsset',
  'pcDownloadAsset', 'pcGetPreviewUrl', 'pcReadAsset', 'pcSearchAssets', 'pcRebuild',
  'pcIndexRetry',
  // POO-261 C2/C6: versions, facts, entry family, related, digest,
  // fetch-to-local.
  'pcListAssetVersions', 'pcListFacts', 'pcCreateEntry', 'pcGetEntry', 'pcUpdateEntry',
  'pcDeleteEntry', 'pcListEntryVersions', 'pcGetEntryVersion', 'pcRestoreEntryVersion',
  'pcArchiveEntry', 'pcUnarchiveEntry', 'pcRestoreEntry', 'pcRelatedEntries',
  'pcGetDigest', 'pcFetchProjectFile',
]

// POO-196 legacy project-members channels (the members panel is part of the
// mounted ChatPage; the fixture answers the shared roster).
const pmMethods = [
  'pmListProjectMembers',
  'pmListCollaborationRoster',
  'pmListProductSpacesR3',
  'pmListProjects',
]

// Fixture-owned answers (login state / workspace config boundaries).
const fixtureMethods = [
  'getSessionMessages', 'getSessions', 'getSession', 'sessionCommand', 'searchFiles',
  'readPreferences', 'writePreferences', 'getAutoCapitalisation', 'setAutoCapitalisation',
  'getSpellCheck', 'setSpellCheck', 'getSendMessageKey', 'setSendMessageKey',
  'getPendingPlanExecution', 'getHomeDir', 'openFileDialog', 'readFileBinary',
  'generateThumbnail', 'cancelProcessing', 'getFilePath', 'showInFolder',
  'kbListCollections', 'kbSetSessionCollections', 'adminPaymentHandoff',
  'getWindowFocusState',
  'adminGetStatus',
  'productSpaceList',
  'myAppsList',
]

// Neutral answers for the rest of the renderer-used electronAPI surface.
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
  'getTabBrowserApps', 'getSessionFiles', 'isDebugMode', 'logout', 'openUrl',
  'openFile', 'openSessionInNewWindow', 'debugLog', 'memberCircles',
  'getAllWorkspaceThemes', 'getColorTheme', 'getSystemTheme', 'getWorkspaceColorTheme',
  'loadPresetTheme', 'loadPresetThemes', 'setWorkspaceColorTheme', 'changeLanguage',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange',
  'organizationList', 'getRichToolDescriptions', 'setRichToolDescriptions',
  'setDraft', 'setHomeQuickAccess', 'readFile', 'readFileDataUrl', 'readFilePreviewDataUrl',
  'readUserAttachment', 'readWorkspaceImage', 'writeWorkspaceImage', 'storeAttachment',
  'invokeOnServer', 'productSpaceGetCatalog',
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

const api: Record<string, unknown> = {
  isChannelAvailable: () => true,
}
for (const method of pcMethods) {
  // Production parity (build-api.ts codedErrors): the trusted side answers
  // with a coded Error. Electron prefixes invoke rejections with
  // "Error invoking remote method '<channel>': " — recover the embedded
  // marker and re-carry it the way the context bridge expects.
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

// POO-304 (P2 review, PF-14): the browserArea slice the conversation surface
// touches — openFile RECORDS the reference request (the 「参考了」 item click
// and the markdown polo-file link open the sidebar tab through it) and
// onStateChanged lets the orchestrator EMIT area broadcasts (a stamped
// revealRequest drives the tab-menu jump path through the production
// `useProjectReferenceReveal`). Everything else answers neutrally.
api.browserArea = {
  list: async () => [],
  openFile: async (input: unknown) => invoke('fixture-browser-area', 'openFile', input),
  openUrl: async () => ({}),
  closeTab: async () => ({}),
  activateTab: async () => ({}),
  openNewTab: async () => ({}),
  setActiveSession: async () => ({}),
  setAreaFocus: async () => ({}),
  setControlSupported: async () => ({}),
  restoreClosedTab: async () => null,
  onStateChanged: listen('stub:browserAreaStateChanged'),
  onRemoved: listen('stub:browserAreaRemoved'),
  onFlashTab: listen('stub:browserAreaFlashTab'),
  onControlChanged: listen('stub:browserAreaControlChanged'),
}

contextBridge.exposeInMainWorld('electronAPI', api)
