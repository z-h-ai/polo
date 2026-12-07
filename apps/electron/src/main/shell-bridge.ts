/**
 * POO-300 — main-process bridge for the Finder reveal / open-with-default
 * shell capabilities.
 *
 * `shell.*` are browser/renderer shared native bindings: called from the
 * preload, the NSWorkspace request leaves from the renderer helper process
 * instead of the app process. For `shell.showItemInFolder` that is the
 * trigger of electron/electron#38540 (Finder "Not Responding" for ~60s);
 * the same call in the main process returns immediately. `shell.openPath`
 * is not reported there (it returns instantly from the preload) and moves
 * along only so both handlers share one execution context.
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
