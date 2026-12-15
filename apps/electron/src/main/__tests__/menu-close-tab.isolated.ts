/** POO-392 U4 / POO-289: the mac native File group's close items.
 *
 * ⌘W must belong to the TAB STRIP: the Close Tab leaf is declared with
 * `registerAccelerator: false` (the key reaches the page and TabShell closes
 * the active tab) while its CLICK relays `menu:closeTab` through the menu
 * broadcast — so the menu path and the key path run the same renderer code.
 * The old `role:'close'` leaf (which registered the native ⌘W accelerator
 * and closed the whole window) moves to ⌘⇧W as the Close Window leaf. The
 * non-mac branch keeps `role:'quit'` (that menu is never built; the branch
 * only shapes the shared template).
 */
import { describe, expect, it, mock, beforeEach } from 'bun:test'

const menuSetApplicationMenu = mock(() => {})
const buildFromTemplateCalls: Array<unknown[]> = []

mock.module('electron', () => ({
  app: { on: mock(() => {}), isPackaged: true },
  Menu: {
    buildFromTemplate: mock((template: unknown) => {
      buildFromTemplateCalls.push([template])
      return {}
    }),
    setApplicationMenu: menuSetApplicationMenu,
  },
  shell: { openExternal: () => {} },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
}))

mock.module('../logger', () => ({
  mainLog: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  isDebugMode: false,
}))

mock.module('../auto-update', () => ({
  getUpdateInfo: () => ({ available: false, downloadState: 'idle', latestVersion: '0.0.0' }),
  installUpdate: async () => {},
  checkForUpdates: async () => ({ available: false }),
}))

const { createApplicationMenu } = await import('../menu')
const { RPC_CHANNELS } = await import('../../shared/types')
const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')

setupI18n()

/** Pin process.platform so the isMac branches are deterministic.
 * POO-392 fix2 (C4): `return await run()` — the callers pass ASYNC bodies,
 * and a bare `return run()` restored the platform in `finally` before the
 * promise settled, leaking the pinned value into concurrently-running suites
 * of the same process. */
async function withPlatform<T>(platform: string, run: () => T | Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await run()
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
}

/** Builds the menu (rebuildMenu is async — settle it) and returns the File
 * submenu template. */
async function fileSubmenu(): Promise<Record<string, unknown>[]> {
  buildFromTemplateCalls.length = 0
  createApplicationMenu({} as never)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const template = buildFromTemplateCalls.at(-1)?.[0] as Array<{ label?: unknown; submenu?: unknown[] }>
  const fileMenu = template.find((item) => item.label === i18n.t('menu.file'))
  expect(fileMenu).toBeTruthy()
  return (fileMenu!.submenu ?? []) as Record<string, unknown>[]
}

beforeEach(() => {
  buildFromTemplateCalls.length = 0
  menuSetApplicationMenu.mockClear()
})

describe('mac File group close items (POO-392 U4 / POO-289)', () => {
  it('closeTab: registerAccelerator:false, ⌘W accelerator, click relays menu:closeTab', async () => {
    await withPlatform('darwin', async () => {
      const submenu = await fileSubmenu()
      const closeTab = submenu.find((item) => item.label === i18n.t('menu.closeTab'))
      expect(closeTab).toBeTruthy()
      expect(closeTab!.accelerator).toBe('CmdOrCtrl+W')
      // THE POO-289 fix: the key must NOT be claimed by the menu — the
      // renderer's TabShell keydown closes the active tab instead.
      expect(closeTab!.registerAccelerator).toBe(false)
      expect(typeof closeTab!.click).toBe('function')
      // The click target is the broadcast channel, asserted via the template
      // source contract below (the sink is cached module state not exposed
      // here; the wiring assertion keeps the channel honest).
    })
  })

  it('the click handler relays RPC_CHANNELS.menu.CLOSE_TAB (source contract on the same template)', async () => {
    // Read the built source once and pin the relay: the leaf's click must
    // sendToRenderer the CLOSE_TAB channel — the same channel the renderer's
    // onMenuCloseTab listener consumes.
    const menuSource = (await import('../menu.ts?raw')).default
    expect(menuSource).toContain('click: () => sendToRenderer(RPC_CHANNELS.menu.CLOSE_TAB)')
    expect(RPC_CHANNELS.menu.CLOSE_TAB).toBe('menu:closeTab')
  })

  it('closeWindow: role close with ⌘⇧W (the old window-close behavior moves here)', async () => {
    await withPlatform('darwin', async () => {
      const submenu = await fileSubmenu()
      const closeWindow = submenu.find((item) => item.label === i18n.t('menu.closeWindow'))
      expect(closeWindow).toBeTruthy()
      expect(closeWindow!.accelerator).toBe('CmdOrCtrl+Shift+W')
      expect(closeWindow!.role).toBe('close')
      // The old plain `role:'close'` leaf is gone — closeTab and closeWindow
      // are the only close-shaped entries.
      const closeShaped = submenu.filter((item) => item.role === 'close' || item.label === i18n.t('menu.closeTab'))
      expect(closeShaped).toHaveLength(2)
    })
  })

  it('the close items sit at the END of the File group (after the new-window entries)', async () => {
    await withPlatform('darwin', async () => {
      const submenu = await fileSubmenu()
      const labels = submenu.map((item) => item.label)
      const closeTabIndex = labels.indexOf(i18n.t('menu.closeTab'))
      expect(closeTabIndex).toBeGreaterThan(0)
      expect(closeTabIndex).toBe(labels.length - 2)
      expect(labels[labels.length - 1]).toBe(i18n.t('menu.closeWindow'))
    })
  })

  it('non-mac never builds a menu at all (the template branch is dead code kept for shape parity)', async () => {
    await withPlatform('win32', async () => {
      createApplicationMenu({} as never)
      await new Promise((resolve) => setTimeout(resolve, 0))
      // rebuildMenu exits before buildFromTemplate on non-mac.
      expect(buildFromTemplateCalls).toHaveLength(0)
      expect(menuSetApplicationMenu).toHaveBeenCalledWith(null)
    })
  })
})
