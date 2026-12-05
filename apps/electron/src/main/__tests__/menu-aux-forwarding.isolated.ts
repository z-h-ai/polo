/**
 * POO-265 U6 (decision G) — menu pushes aimed at an AUX window forward to the
 * OWNING main window. `resolveMenuTargetWindow` is the exact rule
 * `sendToRenderer` applies before resolving the RPC client; keeping it pure
 * makes the aux rule testable without driving a real Menu.
 */

import { describe, expect, it, mock } from 'bun:test'

const owned = new Map<number, number>()
const alive = new Set<number>()
const byId = new Map<number, Electron.BrowserWindow>()
function fakeWindow(id: number, destroyed = false) {
  const existing = byId.get(id)
  if (existing) return existing
  alive.add(id)
  const win = {
    webContents: { id },
    isDestroyed: () => destroyed || !alive.has(id),
  } as unknown as Electron.BrowserWindow
  byId.set(id, win)
  return win
}
const getOwner = (webContentsId: number): Electron.BrowserWindow | null => {
  const ownerId = owned.get(webContentsId)
  return ownerId ? fakeWindow(ownerId) : null
}

mock.module('electron', () => ({
  app: { getName: () => 'Polo AI', isPackaged: true, on: () => {} },
  BrowserWindow: { getFocusedWindow: () => null },
  Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) },
  shell: {},
  dialog: {},
}))
mock.module('../logger', () => ({
  mainLog: { info() {}, warn() {}, error() {} },
  isDebugMode: false,
}))
mock.module('../terminal-command-dialog', () => ({
  runTerminalCommandDialog: async () => {},
}))
mock.module('../shared/terminal-integration', () => ({
  getTerminalIntegrationStatusMessage: () => '',
  getTerminalIntegrationErrorMessage: () => '',
}))
mock.module('./new-window-launch', () => ({ createMainWindowWithOutcome: async () => ({ ok: true }) }))

const { resolveMenuTargetWindow } = await import('../menu')

describe('POO-265 U6: sendToRenderer aux forwarding (decision G)', () => {
  it('a focused AUX window forwards the push to its OWNING main window', () => {
    const main = fakeWindow(1)
    const carrier = fakeWindow(2)
    owned.set(2, 1)
    expect(resolveMenuTargetWindow(carrier, getOwner)).toBe(main)
  })

  it('a focused MAIN window is its own target (no owner recorded)', () => {
    const main = fakeWindow(1)
    expect(resolveMenuTargetWindow(main, getOwner)).toBe(main)
  })

  it('a destroyed owner keeps the target on the focused window rather than a dead window', () => {
    const carrier = fakeWindow(2)
    fakeWindow(1)
    owned.set(2, 1)
    // The owner lookup models the real one: destroyed owners resolve null.
    const realGetOwner = (webContentsId: number): Electron.BrowserWindow | null => {
      const ownerId = owned.get(webContentsId)
      if (!ownerId || !alive.has(ownerId)) return null
      return fakeWindow(ownerId)
    }
    alive.delete(1)
    expect(resolveMenuTargetWindow(carrier, realGetOwner)).toBe(carrier)
  })

  it('no focused window → no target (unchanged baseline)', () => {
    expect(resolveMenuTargetWindow(null, getOwner)).toBeNull()
  })
})
