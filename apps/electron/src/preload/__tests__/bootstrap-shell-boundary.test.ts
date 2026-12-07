/**
 * POO-300 — structural guard: the preload must not call `shell.showItemInFolder`
 * / `shell.openPath` directly.
 *
 * This is an intentional source-level guard rather than an import-level unit
 * test: bootstrap.ts has import-time side effects (Sentry preload init,
 * `ipcRenderer.sendSync('__get-web-contents-id')`, client connection setup),
 * so loading it inside a test would need the Electron runtime. The calls are
 * forbidden because `shell.*` are browser/renderer shared native bindings —
 * calling them from the preload (renderer process) is the trigger of
 * electron/electron#38540 (Finder "Not Responding" for ~60s). They must go
 * through the main-process shell bridge (src/main/shell-bridge.ts) instead.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const BOOTSTRAP_SOURCE = readFileSync(join(import.meta.dir, '../bootstrap.ts'), 'utf8')

describe('bootstrap.ts shell process boundary (POO-300 / electron#38540)', () => {
  test('does not call shell.showItemInFolder directly', () => {
    expect(BOOTSTRAP_SOURCE.includes('shell.showItemInFolder(')).toBe(false)
  })

  test('does not call shell.openPath directly', () => {
    expect(BOOTSTRAP_SOURCE.includes('shell.openPath(')).toBe(false)
  })

  test('routes show-in-folder through the main-process shell bridge', () => {
    expect(BOOTSTRAP_SOURCE.includes('ipcRenderer.invoke(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, path)')).toBe(true)
  })

  test('routes open-path through the main-process shell bridge', () => {
    expect(BOOTSTRAP_SOURCE.includes('ipcRenderer.invoke(SHELL_OPEN_PATH_CHANNEL, path)')).toBe(true)
  })
})
