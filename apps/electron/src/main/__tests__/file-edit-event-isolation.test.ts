/**
 * POO-450 (U6) isolation gate: the `file_edit_result` and
 * `open_file_in_sidebar` SessionEvents (interface D) are RENDERER-INTERNAL
 * channels for the file editor (U7/U8/U9). They must NEVER reach tab
 * protocol pages (the poloai:// bidirectional whitelist / fan-out) and are
 * never persisted. Mirrors genui-tool-input-delta-isolation.test.ts — the
 * dto members landing makes this test the forever-green guard: any
 * regression that adds them to the protocol page surface fails here.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'

const ipcOn = mock(() => {})
const ipcOff = mock(() => {})

mock.module('electron', () => ({
  ipcMain: {
    on: ipcOn,
    off: ipcOff,
  },
  webContents: {
    fromId: mock(() => undefined),
  },
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return {
    mainLog: stubLog,
  }
})

const { DeepLinkCallbackBridge } = await import('../deep-link-callback-bridge')
import type { PoloaiProtocolEvent, SessionEvent } from '@polo-ai/shared/protocol'

interface FakeWebContents {
  url: string
  destroyed: boolean
  messages: Array<{ payload: unknown; origin: string }>
  isDestroyed(): boolean
  getURL(): string
  executeJavaScript(script: string): Promise<void>
}

function createWebContents(url = 'https://app.example/page'): FakeWebContents {
  return {
    url,
    destroyed: false,
    messages: [],
    isDestroyed() {
      return this.destroyed
    },
    getURL() {
      return this.url
    },
    async executeJavaScript(script: string) {
      const match = /^window\.postMessage\((.*), ("(?:[^"\\]|\\.)*")\)$/.exec(script)
      if (!match) throw new Error(`Unexpected script: ${script}`)
      this.messages.push({
        payload: JSON.parse(match[1]),
        origin: JSON.parse(match[2]),
      })
    },
  }
}

describe('file-editor event protocol-page isolation (POO-450 U6)', () => {
  let webContentsById: Map<number, FakeWebContents>
  let bridge: InstanceType<typeof DeepLinkCallbackBridge>

  beforeEach(() => {
    webContentsById = new Map()
    bridge = new DeepLinkCallbackBridge({
      registerIpc: false,
      cleanupIntervalMs: 0,
      now: () => 1_000,
      ttlMs: 1_000,
      maxCallbacksPerWebContents: 2,
      getWebContentsById: (id) => webContentsById.get(id),
    })
  })

  it('NEVER fans file_edit_result out to a bound protocol page', () => {
    const wc = createWebContents()
    webContentsById.set(42, wc)

    bridge.registerCallback('callback-1', 42)
    bridge.handleActionResult({ callbackId: 'callback-1', sessionId: 'session-1' })
    wc.messages.length = 0

    // Sanity: the whitelist itself still works for a whitelisted family member.
    bridge.handleSessionEvent({ type: 'text_delta', sessionId: 'session-1', delta: 'hi' })
    expect(wc.messages).toHaveLength(1)

    // The isolation contract: file_edit_result is dropped by the fan-out.
    bridge.handleSessionEvent({
      type: 'file_edit_result',
      sessionId: 'session-1',
      toolUseId: 'fe-1',
      path: '/tmp/w/report.md',
      status: 'applied',
      changes: [],
      notDone: [],
    } as SessionEvent)
    expect(wc.messages).toHaveLength(1) // still only the text_delta

    // And the deferred variant is equally invisible.
    bridge.handleSessionEvent({
      type: 'file_edit_result',
      sessionId: 'session-1',
      toolUseId: 'fe-1',
      path: '/tmp/w/report.md',
      status: 'deferred',
    } as SessionEvent)
    expect(wc.messages).toHaveLength(1)
  })

  it('NEVER fans open_file_in_sidebar out to a bound protocol page', () => {
    const wc = createWebContents()
    webContentsById.set(42, wc)

    bridge.registerCallback('callback-2', 42)
    bridge.handleActionResult({ callbackId: 'callback-2', sessionId: 'session-1' })
    wc.messages.length = 0

    bridge.handleSessionEvent({ type: 'text_complete', sessionId: 'session-1', text: 'done' })
    expect(wc.messages).toHaveLength(1)

    bridge.handleSessionEvent({
      type: 'open_file_in_sidebar',
      sessionId: 'session-1',
      path: '/tmp/w/report（助手的版本）.md',
      title: '对照',
    } as SessionEvent)
    expect(wc.messages).toHaveLength(1) // still only the text_complete
  })

  it('keeps both events out of the PoloaiProtocolEvent union (compile-time)', () => {
    // Type-level guard: assigning either event to PoloaiProtocolEvent must
    // be a compile error — the union is the whitelist. If someone adds the
    // members, these @ts-expect-error go unused and typecheck fails.
    const notAProtocolEvent1: PoloaiProtocolEvent = {
      // @ts-expect-error file_edit_result is intentionally NOT a protocol page event
      type: 'file_edit_result',
      sessionId: 'session-1',
    }
    void notAProtocolEvent1
    const notAProtocolEvent2: PoloaiProtocolEvent = {
      // @ts-expect-error open_file_in_sidebar is intentionally NOT a protocol page event
      type: 'open_file_in_sidebar',
      sessionId: 'session-1',
    }
    void notAProtocolEvent2
    expect(true).toBe(true)
  })
})
