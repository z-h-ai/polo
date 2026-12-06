/**
 * POO-265 U8 — the trusted-click IPC receiver (handlers/browser-area.ts,
 * Plan decision F "可信点击", dispatch item 3).
 *
 * Covers the sender-validation matrix:
 *  - registers exactly one plain ipcMain listener on the dedicated channel;
 *  - drops senders that are NOT registered file-tab webContents (registry
 *    keyed — the ONLY proof of identity);
 *  - drops reports whose frame document is not local (http frame, destroyed
 *    frame that throws on .url) and accepts about:srcdoc / about:blank;
 *  - drops malformed payloads, invalid urls, foreign-host polo-file targets
 *    and unsupported schemes;
 *  - the sender's WEBCONTENTS id is resolved to the live file-tab INSTANCE
 *    id through the manager's narrow read-only seam (r1 Major 1 — the two
 *    id spaces must not be conflated); unresolvable senders are dropped;
 *  - http(s) → manager.openUrlForTab(instanceId, url) — new web tab;
 *  - polo-file://local → decoded path → manager.openFileForTab(instanceId,
 *    path) — the same openFile pipeline (dedup / scope / viewer fallback);
 *  - one validated report is acted on exactly once ("记录单次有效").
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const ipcHandlers = new Map<string, (...args: unknown[]) => void>()

mock.module('electron', () => ({
  ipcMain: {
    on: mock((channel: string, handler: (...args: unknown[]) => void) => {
      ipcHandlers.set(channel, handler)
    }),
  },
  BrowserWindow: { getAllWindows: () => [] },
}))

mock.module('../../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})

// The browser-file-protocol registry is real — register test tabs in it.
const {
  registerFileTabWebContents,
  unregisterFileTabWebContents,
  resetFileTabRegistryForTests,
} = await import('../../browser-file-protocol')

const { registerBrowserFileTabClickIpc, BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL } = await import('../browser-area')

/** Build a fake IpcMainEvent. */
function makeEvent(senderId: number, frameUrl: string | null): unknown {
  return {
    sender: { id: senderId },
    get senderFrame() {
      if (frameUrl === '__DESTROYED__') throw new Error('frame no longer exists')
      return { url: frameUrl }
    },
  }
}

function makeManager() {
  return {
    // r1 Major 1: the receiver resolves the sender's WEBCONTENTS id to the
    // live file-tab INSTANCE id through this narrow read-only seam — the
    // open APIs stay keyed on the instance id space (`browser-N`).
    fileTabInstanceIdForWebContents: mock((wcId: number | undefined | null) =>
      wcId === 71 ? 'browser-1'
        : wcId === 81 ? 'browser-2'
          : wcId === 91 ? 'browser-3'
            : wcId === 101 ? 'browser-4'
              : null),
    openUrlForTab: mock((_tabId: string, _url: string) => true),
    openFileForTab: mock((_tabId: string, _path: string) => true),
  }
}

beforeEach(() => {
  ipcHandlers.clear()
  resetFileTabRegistryForTests()
})

describe('trusted-click IPC receiver (POO-265 U8)', () => {
  it('registers exactly one plain ipcMain listener on the dedicated channel', () => {
    const manager = makeManager()
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    expect(ipcHandlers.has(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)).toBe(true)
    expect(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL.startsWith('browser-file-tab:')).toBe(true)
  })

  it('registers nothing without a manager (fail closed)', () => {
    registerBrowserFileTabClickIpc({ browserAreaManager: undefined })
    expect(ipcHandlers.has(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)).toBe(false)
  })

  it('drops senders that are not registered file tabs, acts once on registered ones', () => {
    const manager = makeManager()
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!

    // Unregistered sender — dropped.
    handler(makeEvent(999, 'polo-file://local/x/index.html'), { url: 'https://example.com/' })
    expect(manager.openUrlForTab).not.toHaveBeenCalled()

    // Registered sender — acted on exactly once. The receiver passes the
    // INSTANCE id (`browser-1`), never the webContents id `71` (r1 Major 1).
    registerFileTabWebContents(71, [])
    handler(makeEvent(71, 'polo-file://local/x/index.html'), { url: 'https://example.com/' })
    expect(manager.openUrlForTab).toHaveBeenCalledTimes(1)
    expect(manager.openUrlForTab).toHaveBeenCalledWith('browser-1', 'https://example.com/')

    // After unregistration the same webContents is dropped again.
    unregisterFileTabWebContents(71)
    handler(makeEvent(71, 'polo-file://local/x/index.html'), { url: 'https://example.com/' })
    expect(manager.openUrlForTab).toHaveBeenCalledTimes(1)
  })

  it('validates the frame document is local: http frames and destroyed frames are dropped, srcdoc/blank accepted', () => {
    const manager = makeManager()
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!
    registerFileTabWebContents(81, [])

    handler(makeEvent(81, 'https://evil.example/frame.html'), { url: 'https://example.com/' })
    expect(manager.openUrlForTab).not.toHaveBeenCalled()

    handler(makeEvent(81, '__DESTROYED__'), { url: 'https://example.com/' })
    expect(manager.openUrlForTab).not.toHaveBeenCalled()

    handler(makeEvent(81, 'about:srcdoc'), { url: 'https://example.com/srcdoc-target' })
    expect(manager.openUrlForTab).toHaveBeenCalledTimes(1)

    handler(makeEvent(81, 'about:blank'), { url: 'https://example.com/blank-target' })
    expect(manager.openUrlForTab).toHaveBeenCalledTimes(2)

    handler(makeEvent(81, 'polo-file://local/x/page.html'), { url: 'https://example.com/local-frame' })
    expect(manager.openUrlForTab).toHaveBeenCalledTimes(3)
  })

  it('routes polo-file://local targets through openFileForTab with the DECODED path', () => {
    const manager = makeManager()
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!
    registerFileTabWebContents(91, [])

    handler(makeEvent(91, 'polo-file://local/x/page.html'), { url: 'polo-file://local/tmp/x/other%20page.html' })
    expect(manager.openFileForTab).toHaveBeenCalledTimes(1)
    expect(manager.openFileForTab).toHaveBeenCalledWith('browser-3', '/tmp/x/other page.html')
  })

  it('drops malformed payloads, invalid urls, foreign-host polo-file targets and other schemes', () => {
    const manager = makeManager()
    registerBrowserFileTabClickIpc({ browserAreaManager: manager as never })
    const handler = ipcHandlers.get(BROWSER_FILE_TAB_TRUSTED_CLICK_CHANNEL)!
    registerFileTabWebContents(101, [])

    handler(makeEvent(101, 'polo-file://local/x/page.html'), undefined)
    handler(makeEvent(101, 'polo-file://local/x/page.html'), { url: 42 })
    handler(makeEvent(101, 'polo-file://local/x/page.html'), { url: 'not a url' })
    handler(makeEvent(101, 'polo-file://local/x/page.html'), { url: 'polo-file://evil.example/steal.html' })
    handler(makeEvent(101, 'polo-file://local/x/page.html'), { url: 'mailto:x@y.z' })
    expect(manager.openUrlForTab).not.toHaveBeenCalled()
    expect(manager.openFileForTab).not.toHaveBeenCalled()
  })
})
