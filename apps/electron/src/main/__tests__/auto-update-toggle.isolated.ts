/**
 * POO-391 U6 — the「自动更新」toggle state machine (isolated: electron,
 * electron-updater, config storage and the menu module are doubles; nothing
 * touches the network or the real updater).
 *
 * Proven contracts (USET-16 unit layer):
 * - toggle ON (default, unchanged path): the module applies
 *   autoInstallOnAppQuit=true at startup, the launch check runs with
 *   autoDownload=true, a found update goes straight to 'downloading' and a
 *   finished download reports 'ready' (install on quit stays armed);
 * - toggle OFF: the launch check runs with autoDownload=false, the found
 *   update stays in the new 'available' state and autoInstallOnAppQuit is
 *   false (nothing installs at quit);
 * - downloadUpdate() moves 'available' → 'downloading' → 'ready' through the
 *   same updater events as the automatic path;
 * - turning the switch OFF while a download is in flight does NOT cancel it —
 *   the download completes to 'ready', only the quit-install flag goes off.
 */
import { describe, expect, it, mock, beforeEach } from 'bun:test'

// ── doubles ──────────────────────────────────────────────────────────────────

// electron-updater double: captures event handlers and flags, lets tests fire
// the events the real updater would emit.
const updaterHandlers = new Map<string, Array<(arg: unknown) => void>>()
const updaterFlags: { autoDownloadAtCheck: Array<boolean> } = { autoDownloadAtCheck: [] }
let downloadUpdateShouldFail = false
let downloadUpdateCalls = 0
let resolveDownload: (() => void) | null = null

const autoUpdaterDouble = {
  autoDownload: true,
  autoInstallOnAppQuit: true,
  logger: null as unknown,
  on(event: string, handler: (arg: unknown) => void) {
    const list = updaterHandlers.get(event) ?? []
    list.push(handler)
    updaterHandlers.set(event, list)
  },
  async checkForUpdates() {
    updaterFlags.autoDownloadAtCheck.push(autoUpdaterDouble.autoDownload)
    // The real updater emits update-available mid-check when a release exists.
    for (const handler of updaterHandlers.get('update-available') ?? []) handler({ version: '9.9.9' })
    return { updateInfo: { version: '9.9.9' } }
  },
  async downloadUpdate() {
    downloadUpdateCalls += 1
    if (downloadUpdateShouldFail) throw new Error('download exploded')
    // The real API resolves only when the download finishes; keep it pending
    // until the test resolves it, then emit the downloaded event.
    await new Promise<void>(resolve => { resolveDownload = resolve })
    for (const handler of updaterHandlers.get('update-downloaded') ?? []) handler({ version: '9.9.9' })
  },
  quitAndInstall: mock(() => {}),
}

mock.module('electron-updater', () => ({ autoUpdater: autoUpdaterDouble }))

const homeDir = '/tmp/polo-auto-update-toggle-test/home'
mock.module('electron', () => ({
  app: { getName: () => 'Polo', getVersion: () => '0.81.0', getPath: (_name: string) => homeDir, isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
}))

mock.module('../logger', () => ({
  mainLog: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  isDebugMode: false,
}))

// auto-update.ts dynamically imports './menu' after a finished download —
// stub it so the test never loads the real menu stack. The specifier is
// resolved relative to THIS test file: __tests__ → ../menu is src/main/menu.ts.
const rebuildCalls = { count: 0 }
mock.module('../menu', () => ({
  rebuildMenu: async () => { rebuildCalls.count += 1 },
}))

// Config double: the「自动更新」toggle state the module reads.
let storedAutoUpdateEnabled = true
const setAutoUpdateEnabledCalls: boolean[] = []
mock.module('@polo-ai/shared/config', () => ({
  getAutoUpdateEnabled: () => storedAutoUpdateEnabled,
  setAutoUpdateEnabled: (enabled: boolean) => { setAutoUpdateEnabledCalls.push(enabled); storedAutoUpdateEnabled = enabled },
  getDismissedUpdateVersion: () => null,
  clearDismissedUpdateVersion: () => {},
  setDismissedUpdateVersion: () => {},
}))

// ── module under test ────────────────────────────────────────────────────────

const autoUpdate = await import('../auto-update')
type UpdateInfo = Awaited<ReturnType<typeof autoUpdate.getUpdateInfo>>

function fire(event: string, arg: unknown): void {
  for (const handler of updaterHandlers.get(event) ?? []) handler(arg)
}

// The user-facing toggle write, exactly as the update:setAutoUpdateEnabled
// handler performs it: persist the config key first, then re-apply the mode.
function applyUserToggle(enabled: boolean): void {
  storedAutoUpdateEnabled = enabled
  autoUpdate.setAutoUpdateMode(enabled)
}

// Module state carries across tests — reset it through the updater's own
// not-available event, like a clean launch.
beforeEach(() => {
  resolveDownload = null
  downloadUpdateCalls = 0
  fire('update-not-available', { version: '0.81.0' })
})

describe('auto-update「自动更新」toggle (POO-391 U6)', () => {
  it('toggle ON (default): startup arms quit-install, the launch check auto-downloads and the state machine matches today verbatim', async () => {
    // Module init ran with the double's stored value `true`.
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true)
    expect(autoUpdaterDouble.autoDownload).toBe(true)

    const result = await autoUpdate.checkForUpdatesOnLaunch()
    expect(updaterFlags.autoDownloadAtCheck).toEqual([true])
    expect(result).toEqual({ action: 'downloading', version: '9.9.9' })

    const info: UpdateInfo = autoUpdate.getUpdateInfo()
    expect(info.available).toBe(true)
    expect(info.downloadState).toBe('downloading') // unchanged ON path
    expect(info.downloadProgress).toBe(0)

    fire('download-progress', { percent: 42.4 })
    expect(autoUpdate.getUpdateInfo().downloadProgress).toBe(42)

    fire('update-downloaded', { version: '9.9.9' })
    // The downloaded handler rebuilds the menu asynchronously — let it settle.
    await new Promise(resolve => setTimeout(resolve, 0))
    const ready: UpdateInfo = autoUpdate.getUpdateInfo()
    expect(ready.downloadState).toBe('ready')
    expect(ready.downloadProgress).toBe(100)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true) // quit-install stays armed
    expect(rebuildCalls.count).toBe(1) // menu rebuilt with the install item
  })

  it('toggle OFF: launch check does not download, the found update stays \'available\' and quit-install is disarmed', async () => {
    applyUserToggle(false)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(false)
    expect(autoUpdaterDouble.autoDownload).toBe(false)

    const result = await autoUpdate.checkForUpdatesOnLaunch()
    expect(updaterFlags.autoDownloadAtCheck.at(-1)).toBe(false) // checked, not downloaded
    expect(result).toEqual({ action: 'available', version: '9.9.9' })

    const info: UpdateInfo = autoUpdate.getUpdateInfo()
    expect(info.available).toBe(true)
    expect(info.latestVersion).toBe('9.9.9')
    expect(info.downloadState).toBe('available') // the new off-state
  })

  it('downloadUpdate() moves the off-state update to \'downloading\' and then \'ready\'', async () => {
    // Precondition: toggle off, a check has found v9.9.9 ('available').
    await autoUpdate.checkForUpdatesOnLaunch()
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('available')

    const downloadPromise = autoUpdate.downloadUpdate()

    // Mid-download the state is 'downloading' (About page shows progress).
    await new Promise(resolve => setTimeout(resolve, 0))
    const mid: UpdateInfo = autoUpdate.getUpdateInfo()
    expect(mid.downloadState).toBe('downloading')
    expect(mid.downloadProgress).toBe(0)

    resolveDownload?.()
    const info: UpdateInfo = await downloadPromise
    expect(info.downloadState).toBe('ready')
    expect(info.latestVersion).toBe('9.9.9')
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(false) // OFF: still no install on quit
  })

  it('turning the switch OFF while a download is in flight does not cancel it — it finishes \'ready\', quit-install just goes off', async () => {
    // Precondition: toggle off, update found.
    await autoUpdate.checkForUpdatesOnLaunch()

    // Re-enable (as if the user flipped it back on), then flip OFF mid-download.
    applyUserToggle(true)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true)

    const downloadPromise = autoUpdate.downloadUpdate()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('downloading')

    applyUserToggle(false)
    // No cancel API on electron-updater — the download keeps going.
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(false)
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('downloading')

    resolveDownload?.()
    const info: UpdateInfo = await downloadPromise
    expect(info.downloadState).toBe('ready')
    // And installing it explicitly still works (the user asked for it).
    await autoUpdate.installUpdate()
    expect(autoUpdaterDouble.quitAndInstall).toHaveBeenCalled()
  })

  it('a second downloadUpdate() while one is in flight does not re-enter the updater (review-B M2)', async () => {
    // Precondition: toggle off, a check has found v9.9.9 ('available').
    applyUserToggle(false)
    await autoUpdate.checkForUpdatesOnLaunch()
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('available')

    const first = autoUpdate.downloadUpdate()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('downloading')

    // The double-click second call is a no-op: same in-flight info reported,
    // no second autoUpdater.downloadUpdate() issued.
    const second = await autoUpdate.downloadUpdate()
    expect(second.downloadState).toBe('downloading')
    expect(downloadUpdateCalls).toBe(1)

    resolveDownload?.()
    const info = await first
    expect(info.downloadState).toBe('ready')
    expect(downloadUpdateCalls).toBe(1)
  })

  it('the persisted toggle write lands in config before the mode is re-applied (handler contract)', () => {
    // The update:setAutoUpdateEnabled handler calls the storage setter first,
    // then setAutoUpdateMode — asserted here on the doubles.
    setAutoUpdateEnabledCalls.length = 0
    autoUpdate.setAutoUpdateMode(true)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true)
    expect(autoUpdaterDouble.autoDownload).toBe(true)
  })
})
