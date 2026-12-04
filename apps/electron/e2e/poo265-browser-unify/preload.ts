/**
 * POO-265 fixture preload: exposes ONLY the IPC fixture channels (browserPane
 * bridge + canned electronAPI stubs) so the host page can run production
 * renderer code (RightSidebarPane, useSidebarBrowserSync, open-browser-link)
 * against the isolated fixture session. No production preload logic and no
 * fixture content is installed in the product.
 * Mirrors e2e/poo159-unified-browser/preload.ts.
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
})

const stubMethods = [
  'getTabBrowserApps', 'saveTabBrowserApps', 'appendGenUiAudit', 'organizationList',
  'packageGenUiAppArtifact', 'creatorAppPublish', 'registerGenUiCard', 'unregisterGenUiCard',
  'getRuntimeEnvironment',
  'broadcastThemePreferences', 'broadcastWorkspaceThemeChange', 'getAllWorkspaceThemes',
  'getColorTheme', 'getSystemTheme', 'getWorkspaceColorTheme', 'loadPresetTheme',
  'loadPresetThemes', 'setWorkspaceColorTheme', 'changeLanguage',
  'getRichToolDescriptions', 'setRichToolDescriptions', 'openUrl',
  'getAutoCapitalisation', 'setAutoCapitalisation', 'getSendMessageKey', 'setSendMessageKey',
  'getSpellCheck', 'setSpellCheck', 'readPreferences', 'writePreferences',
  'getPendingPlanExecution', 'getHomeRecentApps', 'setHomeRecentApps',
]
const stubs: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
for (const name of stubMethods) {
  stubs[name] = (...args: unknown[]) => ipcRenderer.invoke('fixture-stub', name, args)
}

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
  isChannelAvailable: () => true,
  onAuditRecorded: listen('audit-recorded'),
  ...eventStubs,
  ...stubs,
})
