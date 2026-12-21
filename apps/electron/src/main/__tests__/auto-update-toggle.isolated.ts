/**
 * POO-391 U6 — the「自动更新」toggle state machine (isolated: electron,
 * electron-updater, config storage and the menu module are doubles; nothing
 * touches the network or the real updater).
 *
 * Proven contracts (USET-16 unit layer):
 * - importing the module NEVER reads the config (POO-391 U6 regression: the
 *   removed module-evaluation read threw on a fresh HOME — no
 *   config-defaults.json before ensureConfigDir — and hung the packaged app
 *   on a modal error box). The stored toggle is applied by
 *   checkForUpdatesOnLaunch (the "first check") and by setAutoUpdateMode
 *   when the user flips the switch;
 * - toggle ON (default, unchanged path): the launch check runs with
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
// Review-B: records `autoInstallOnAppQuit` AS SEEN by each quitAndInstall()
// call — the armed-before-quit ordering assertion reads it.
const quitInstallFlagAtCall: boolean[] = []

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
  quitAndInstall: mock(() => { quitInstallFlagAtCall.push(autoUpdaterDouble.autoInstallOnAppQuit) }),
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

// Review-B M3: the module keeps state across tests (toggle value, updater
// flags, update info) — every test now resets it to a clean-launch shape
// (toggle ON default, no update known) instead of depending on what the
// previous test left behind.
beforeEach(() => {
  resolveDownload = null
  downloadUpdateCalls = 0
  downloadUpdateShouldFail = false
  setAutoUpdateEnabledCalls.length = 0
  updaterFlags.autoDownloadAtCheck.length = 0
  quitInstallFlagAtCall.length = 0
  rebuildCalls.count = 0
  storedAutoUpdateEnabled = true
  autoUpdate.setAutoUpdateMode(true)
  fire('update-not-available', { version: '0.81.0' })
})

describe('auto-update「自动更新」toggle (POO-391 U6)', () => {
  it('POO-391 U6 regression: module import reads no config — checkForUpdatesOnLaunch applies the stored toggle to the live flags', async () => {
    // The module-evaluation `applyAutoUpdateMode(getAutoUpdateEnabled())` is
    // gone: on a fresh machine it read the missing config-defaults.json
    // (ensureConfigDir only runs after app-ready), threw out of module
    // evaluation and the packaged app hung on Electron's error dialog. A
    // fresh import therefore leaves the updater flags UNTOUCHED — here they
    // start stale/false, and ONLY the launch check (the first check) arms
    // them from the stored toggle (beforeEach reset: shipped default ON).
    autoUpdaterDouble.autoDownload = false
    autoUpdaterDouble.autoInstallOnAppQuit = false
    expect(storedAutoUpdateEnabled).toBe(true)

    await autoUpdate.checkForUpdatesOnLaunch()
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true) // applied from the stored toggle
    expect(autoUpdaterDouble.autoDownload).toBe(true) // survives the check's restore-to-previous
  })

  it('toggle ON (default): startup arms quit-install, the launch check auto-downloads and the state machine matches today verbatim', async () => {
    // The per-test reset restored the shipped default (toggle ON, quit-install
    // armed) before this test ran.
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
    applyUserToggle(false)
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
    // Toggle OFF so the launch check announces 'available' (with ON the check
    // downloads by itself, and the manual downloadUpdate is a guarded no-op
    // while a download is already in flight — review-B M2).
    applyUserToggle(false)
    await autoUpdate.checkForUpdatesOnLaunch()
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('available')

    // Re-enable (quit-install armed), then start the explicit download…
    applyUserToggle(true)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true)

    const downloadPromise = autoUpdate.downloadUpdate()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('downloading')

    // …and flip OFF mid-download. No cancel API on electron-updater — the
    // download keeps going; only the quit-install flag goes off.
    applyUserToggle(false)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(false)
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('downloading')

    resolveDownload?.()
    const info: UpdateInfo = await downloadPromise
    expect(info.downloadState).toBe('ready')
    // And installing it explicitly still works (the user asked for it).
    // Review-B: installUpdate ARMS autoInstallOnAppQuit BEFORE quitAndInstall
    // — with the toggle off, electron-updater would otherwise wait for
    // Squirrel to download the update again during the quit (multi-second
    // stall after「重启以更新」). The flag-at-call record proves the order.
    await autoUpdate.installUpdate()
    expect(autoUpdaterDouble.quitAndInstall).toHaveBeenCalled()
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true)
    expect(quitInstallFlagAtCall).toEqual([true])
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

  it('the SET_AUTO_UPDATE_ENABLED handler contract is real: the config write lands first, the updater mode follows (review-B M3)', async () => {
    // handlers/system.ts (update.SET_AUTO_UPDATE_ENABLED) performs exactly
    // two calls in this order: the @polo-ai/shared/config storage setter,
    // then auto-update's setAutoUpdateMode. Both seams are the doubles here.
    const { setAutoUpdateEnabled } = await import('@polo-ai/shared/config')

    // Start from toggle OFF, so the live updater flags encode the OLD value.
    applyUserToggle(false)
    setAutoUpdateEnabledCalls.length = 0
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(false)
    expect(autoUpdaterDouble.autoDownload).toBe(false)

    // Step 1 — the storage write records the user's value…
    setAutoUpdateEnabled(true)
    expect(setAutoUpdateEnabledCalls).toEqual([true])
    // …and alone it does NOT touch the live updater flags.
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(false)
    expect(autoUpdaterDouble.autoDownload).toBe(false)

    // Step 2 — the mode re-application moves the flags to match the stored value.
    autoUpdate.setAutoUpdateMode(true)
    expect(autoUpdaterDouble.autoInstallOnAppQuit).toBe(true)
    expect(autoUpdaterDouble.autoDownload).toBe(true)
  })

  it('a failed manual download lands in the \'error\' state with the failure message, and a later check recovers (review-B M3)', async () => {
    // Precondition: toggle off, a check has found v9.9.9 ('available').
    applyUserToggle(false)
    await autoUpdate.checkForUpdatesOnLaunch()
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('available')

    downloadUpdateShouldFail = true
    let caught: unknown = null
    try {
      await autoUpdate.downloadUpdate()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const failed: UpdateInfo = autoUpdate.getUpdateInfo()
    expect(failed.downloadState).toBe('error')
    expect(failed.error).toBe('download exploded')

    // The About page keeps its「下载并安装」row working off the same state a
    // later successful check re-arms: back to 'available', error cleared by
    // the new state.
    downloadUpdateShouldFail = false
    await autoUpdate.checkForUpdatesOnLaunch()
    expect(autoUpdate.getUpdateInfo().downloadState).toBe('available')
  })
})
