/**
 * POO-300 — main-process bridge for the Finder reveal / open-with-default
 * shell capabilities.
 *
 * `shell.showItemInFolder` / `shell.openPath` are browser/renderer shared
 * native bindings. When called from the preload (renderer process) the
 * NSWorkspace request leaves from a non-app process, which is the trigger of
 * electron/electron#38540 (Finder "Not Responding" for ~60s). The preload
 * capability handlers therefore forward over IPC to the handlers registered
 * here, so the calls execute in the browser process.
 *
 * Channels live in ../shared/types so the main handler and the preload
 * controller cannot drift.
 */

import { isAbsolute } from 'node:path'
import { SHELL_OPEN_PATH_CHANNEL, SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL } from '../shared/types'

export type ShellBridgeShell = Pick<typeof import('electron').shell, 'showItemInFolder' | 'openPath'>

export interface ShellBridgeDeps {
  handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void
  shell: ShellBridgeShell
}

export function registerShellBridge(deps: ShellBridgeDeps): void {
  deps.handle(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, (_event, path: unknown) => {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw new Error('showItemInFolder requires an absolute path')
    }
    deps.shell.showItemInFolder(path)
    return undefined
  })

  deps.handle(SHELL_OPEN_PATH_CHANNEL, async (_event, path: unknown) => {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      return { error: 'openPath requires an absolute path' }
    }
    const error = await deps.shell.openPath(path)
    return { error: error || undefined }
  })
}
