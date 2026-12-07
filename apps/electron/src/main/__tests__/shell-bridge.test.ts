/**
 * POO-300 — registerShellBridge unit tests.
 *
 * Fakes the ipcMain.handle boundary (channel → listener Map) and the electron
 * `shell` binding to cover: channel registration, argument pass-through,
 * openPath's `{ error: string | undefined }` return shape, and the absolute
 * path guard (show throws, openPath returns an error without touching shell).
 */

import { describe, expect, test } from 'bun:test'
import { isAbsolute } from 'node:path'
import { registerShellBridge } from '../shell-bridge'
import { SHELL_OPEN_PATH_CHANNEL, SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL } from '../../shared/types'

interface FakeShell {
  showItemInFolder: (path: string) => void
  openPath: (path: string) => Promise<string>
  calls: { showItemInFolder: string[]; openPath: string[] }
}

function createFakeShell(openPathResult = ''): FakeShell {
  const calls = { showItemInFolder: [] as string[], openPath: [] as string[] }
  return {
    calls,
    showItemInFolder: (path: string) => {
      calls.showItemInFolder.push(path)
    },
    openPath: async (path: string) => {
      calls.openPath.push(path)
      return openPathResult
    },
  }
}

function register(shell: FakeShell) {
  const listeners = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  registerShellBridge({
    handle: (channel, listener) => {
      listeners.set(channel, listener)
    },
    shell,
  })
  return listeners
}

describe('registerShellBridge', () => {
  test('registers a listener for both shell channels', () => {
    const listeners = register(createFakeShell())
    expect(listeners.has(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL)).toBe(true)
    expect(listeners.has(SHELL_OPEN_PATH_CHANNEL)).toBe(true)
    expect(listeners.size).toBe(2)
  })

  describe('showItemInFolder', () => {
    test('calls shell.showItemInFolder exactly once with the path, returns undefined', async () => {
      const shell = createFakeShell()
      const listeners = register(shell)
      const listener = listeners.get(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL)!
      const result = await listener({}, '/Users/me/file.txt')
      expect(shell.calls.showItemInFolder).toEqual(['/Users/me/file.txt'])
      expect(shell.calls.showItemInFolder.length).toBe(1)
      expect(result).toBeUndefined()
    })

    test.each([undefined, null, 42, 'relative/x.txt'])('throws on invalid path %p', (path) => {
      const shell = createFakeShell()
      const listeners = register(shell)
      const listener = listeners.get(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL)!
      expect(() => listener({}, path)).toThrow('showItemInFolder requires an absolute path')
      expect(shell.calls.showItemInFolder.length).toBe(0)
    })
  })

  describe('openPath', () => {
    test('returns { error: undefined } when shell reports success', async () => {
      const shell = createFakeShell('')
      const listeners = register(shell)
      const listener = listeners.get(SHELL_OPEN_PATH_CHANNEL)!
      expect(await listener({}, '/Users/me/file.txt')).toEqual({ error: undefined })
      expect(shell.calls.openPath).toEqual(['/Users/me/file.txt'])
    })

    test('returns { error: message } when shell reports a failure', async () => {
      const shell = createFakeShell('Failed to open path')
      const listeners = register(shell)
      const listener = listeners.get(SHELL_OPEN_PATH_CHANNEL)!
      expect(await listener({}, '/Users/me/file.txt')).toEqual({ error: 'Failed to open path' })
    })

    test.each([undefined, null, 42, 'relative/x.txt'])('returns an error without calling shell for invalid path %p', async (path) => {
      const shell = createFakeShell()
      const listeners = register(shell)
      const listener = listeners.get(SHELL_OPEN_PATH_CHANNEL)!
      expect(await listener({}, path)).toEqual({ error: 'openPath requires an absolute path' })
      expect(shell.calls.openPath.length).toBe(0)
    })

    test('guard matches node:path isAbsolute on an absolute POSIX path', () => {
      // Sanity check that the invalid-path fixtures above really are relative.
      expect(isAbsolute('/Users/me/file.txt')).toBe(true)
      expect(isAbsolute('relative/x.txt')).toBe(false)
    })
  })
})
