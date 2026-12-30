/**
 * POO-265 fixture preload: exposes ONLY the IPC fixture channels (browserPane
 * bridge + browserArea bridge + canned electronAPI stubs) so the host page can
 * run production renderer code (RightSidebarPane over the browser-area
 * components, useBrowserAreaSync, the BrowserAreaEntry header entry) against
 * the isolated fixture session. No production preload logic and no fixture
 * content is installed in the product.
 */
import { contextBridge, ipcRenderer } from 'electron'

const listen = (name: string) => (cb: (...args: unknown[]) => void) => {
  const h = (_: unknown, ...args: unknown[]) => cb(...args)
  ipcRenderer.on(name, h)
  return () => ipcRenderer.removeListener(name, h)
}

// M4: exactly the methods of the production browserPane bridge
// (apps/electron/src/shared/types.ts) — POO-198's setEmbedOcclusion and the
// empty-state emptyStateLaunch included, no `hide` (production has none; a
// missing optional-chained method silently no-ops, an extra one would let
// scenarios call an API real users never have).
const browserMethods = [
  'create', 'destroy', 'list', 'navigate', 'goBack', 'goForward', 'reload', 'stop', 'focus',
  'embed', 'detachToPopup', 'setEmbedBounds', 'unembed', 'setEmbedOcclusion', 'setElementPicking',
  'emptyStateLaunch',
  // POO-265 U7: page search on the embedded page view.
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

const stubMethods = [
  'getTabBrowserApps', 'saveTabBrowserApps', 'appendGenUiAudit', 'organizationList',
  'packageGenUiAppArtifact', 'creatorAppPublish', 'registerGenUiCard', 'unregisterGenUiCard',
  'getRuntimeEnvironment',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange', 'getAllWorkspaceThemes',
  'getColorTheme', 'getSystemTheme', 'getWorkspaceColorTheme', 'loadPresetTheme',
  'loadPresetThemes', 'setWorkspaceColorTheme', 'changeLanguage',
  'getRichToolDescriptions', 'setRichToolDescriptions', 'openUrl',
  // U8 r2 (B-M3): the host page's sandbox-viewer interceptor wires the
  // production openFileExternal bridge (unpreviewable fallback files) — the
  // fixture stubs it like every other non-browser surface.
  // U6U7-r1 seam gap 2: the file tab's OS actions in the standalone window
  // (carrierPlatformActions) ride the platform bridges — record them.
  // BROWSER-02's missing-file leg (POO-304 era): the sandbox viewer reads the
  // path through electronAPI.readFile — the fixture RESOLVES (empty) instead
  // of rejecting, because the product deliberately logs a failed read to the
  // console (POO-304 D1: the error face is localized, the Node prose goes to
  // the console) and this harness fails a scenario on ANY host-page console
  // error. The leg's contract (viewer present, zero toasts) does not read the
  // content.
  'openFile', 'showInFolder', 'readFile', 'readFileDataUrl', 'readFileBinary',
  'getAutoCapitalisation', 'setAutoCapitalisation', 'getSendMessageKey', 'setSendMessageKey',
  'getSpellCheck', 'setSpellCheck', 'readPreferences', 'writePreferences',
  'getPendingPlanExecution', 'getHomeRecentApps', 'setHomeRecentApps',
]
const stubs: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const name of stubMethods) {
  stubs[name] = (...args: unknown[]) => ipcRenderer.invoke('fixture-stub', name, args)
}

// POO-265 U4b: the browser AREA surface — exactly the methods of the
// production ElectronAPI.browserArea face. Deliberately NO `setBrowserControl`
// (the U3a entry exists in the product, but the harness never wired a
// take-over bridge — the take-over / hand-back / stop RPC round-trips are
// covered by the unit tests; the absence keeps the take-over badge grayed —
// decision L — same as the product baseline).
const areaMethods = [
  'list', 'openUrl', 'openNewTab', 'activateTab', 'closeTab', 'restoreClosedTab',
  'moveTab', 'setCollapsed', 'setActiveSession', 'setAreaFocus', 'setControlSupported',
  // POO-265 U6: the independent-window carrier.
  'popOut', 'returnToSidebar', 'focusPopout',
  // POO-265 U5: canvas tabs + the pin audit forward.
  'openCanvasTab', 'pinCanvasTab',
  // POO-265 U8b: file tabs (Spec D9) + the sandbox-viewer fallback broadcast.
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

// POO-265 U5: the canvasPane surface — exactly the methods of the production
// ElectronAPI.canvasPane face, mapped onto the REAL CanvasPopupManager that
// harness main constructs.
const canvasMethods = [
  'embed', 'unembed', 'setEmbedOcclusion', 'hide', 'destroy', 'release',
  'detachToPopup', 'attachFromPopup', 'focus',
]
const canvasPane: Record<string, ((...args: unknown[]) => Promise<unknown>) | ((cb: (...args: unknown[]) => void) => () => void)> = {}
for (const method of canvasMethods) {
  canvasPane[method] = (...args: unknown[]) => ipcRenderer.invoke('fixture-canvas-pane', method, ...args)
}
canvasPane.onStateChanged = listen('canvas-state')
// BROWSER-09's guest-state check evaluates JS inside the canvas guest page.
const canvasGuestEval = (expr: string) => ipcRenderer.invoke('fixture-canvas-guest-eval', expr)

// Event-subscriber stubs: never fire, but return a real unsubscribe.
const eventStubs: Record<string, (cb: (...args: unknown[]) => void) => () => void> = {}
for (const name of [
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onSystemThemeChange',
  'onThemePreferencesChange', 'onWorkspaceThemeChange',
]) {
  eventStubs[name] = listen(`stub:${name}`)
}

contextBridge.exposeInMainWorld('electronAPI', {
  browserPane,
  browserArea,
  canvasPane,
  canvasGuestEval,
  isChannelAvailable: () => true,
  onAuditRecorded: listen('audit-recorded'),
  ...eventStubs,
  ...stubs,
})
