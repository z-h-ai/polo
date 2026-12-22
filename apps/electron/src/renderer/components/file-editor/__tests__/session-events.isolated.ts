/**
 * POO-450 (U7, interface D) — the session-event bridge:
 * reference-counted subscription, local event types narrowing the shared
 * union, and per-realPath dispatch into the registry (queued events survive
 * until U6/U8 land their consumers).
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/session-events.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

import * as registry from '../fileEditorRegistry'
import {
  ensureFileEditorEventBridge,
  dispatchFileEditorSessionEvent,
  isFileEditorSessionEvent,
  __bridgeRefCountForTests,
} from '../session-events'
import type { FileEditResultEvent } from '../session-events'

const PATH = '/tmp/session/notes.md'

let handlers: ((event: unknown) => void)[]
let unsubscribeCount: number

function installElectronApi() {
  handlers = []
  unsubscribeCount = 0
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onSessionEvent(callback: (event: unknown) => void) {
        handlers.push(callback)
        return () => { unsubscribeCount += 1 }
      },
    },
  })
}

beforeEach(() => {
  registry.__resetForTests()
  installElectronApi()
})

afterEach(() => {
  registry.__resetForTests()
})

function appliedEvent(overrides: Partial<FileEditResultEvent> = {}): FileEditResultEvent {
  return {
    type: 'file_edit_result',
    sessionId: 's1',
    toolUseId: 'tu-1',
    path: PATH,
    status: 'applied',
    changes: [],
    rev: 'a'.repeat(64),
    ...overrides,
  }
}

describe('POO-450 U7 session-event bridge: reference counting', () => {
  it('subscribes once for many references and tears down with the last release', () => {
    const releaseA = ensureFileEditorEventBridge()
    const releaseB = ensureFileEditorEventBridge()
    expect(handlers.length).toBe(1)
    expect(__bridgeRefCountForTests()).toBe(2)

    releaseA()
    expect(unsubscribeCount).toBe(0)
    expect(handlers.length).toBe(1)

    releaseB()
    expect(unsubscribeCount).toBe(1)
    expect(__bridgeRefCountForTests()).toBe(0)

    // Double release is inert.
    releaseB()
    expect(unsubscribeCount).toBe(1)

    // A later ensure re-subscribes fresh.
    const releaseC = ensureFileEditorEventBridge()
    expect(handlers.length).toBe(2)
    releaseC()
    expect(unsubscribeCount).toBe(2)
  })

  it('tolerates a missing electronAPI', () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {} })
    const release = ensureFileEditorEventBridge()
    expect(__bridgeRefCountForTests()).toBe(1)
    release()
    expect(__bridgeRefCountForTests()).toBe(0)
  })
})

describe('POO-450 U7 session-event bridge: narrowing + dispatch', () => {
  it('recognizes only the two file-editor event types', () => {
    expect(isFileEditorSessionEvent({ type: 'file_edit_result' })).toBe(true)
    expect(isFileEditorSessionEvent({ type: 'open_file_in_sidebar' })).toBe(true)
    expect(isFileEditorSessionEvent({ type: 'tool_result' })).toBe(false)
    expect(isFileEditorSessionEvent({ type: 'complete' })).toBe(false)
    expect(isFileEditorSessionEvent(null)).toBe(false)
    expect(isFileEditorSessionEvent('nope')).toBe(false)
  })

  it('delivers file_edit_result to the registry by realPath (change set + queue)', () => {
    const release = ensureFileEditorEventBridge()
    registry.setPendingInstruction(PATH, { point: '改', sentAt: 1 })

    handlers[0]!(appliedEvent())

    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.changeSets.length).toBe(1)
    expect(snapshot?.quietBadgeCount).toBe(1)
    expect(snapshot?.pendingInstruction).toBeNull()
    release()
  })

  it('queues open_file_in_sidebar until U8 wires browserArea.openFile', () => {
    const release = ensureFileEditorEventBridge()
    handlers[0]!({ type: 'open_file_in_sidebar', sessionId: 's1', path: PATH, title: 'notes' })
    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.queuedEvents.length).toBe(1)
    expect(snapshot?.queuedEvents[0]).toMatchObject({ type: 'open_file_in_sidebar', path: PATH, title: 'notes' })
    release()
  })

  it('ignores unrelated session events (no registry entry created)', () => {
    const release = ensureFileEditorEventBridge()
    handlers[0]!({ type: 'complete', sessionId: 's1' })
    handlers[0]!({ type: 'text_delta', sessionId: 's1', delta: 'x' })
    expect(registry.getSnapshot(PATH)).toBeNull()
    release()
  })

  it('routes deferred results without touching pending state', () => {
    registry.register(PATH)
    registry.setPendingInstruction(PATH, { point: '改', sentAt: 1 })
    dispatchFileEditorSessionEvent(appliedEvent({ status: 'deferred', heldBy: 'alice', changes: undefined, rev: undefined }))
    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.pendingInstruction).toMatchObject({ point: '改' })
    expect(snapshot?.changeSets.length).toBe(0)
    expect(snapshot?.queuedEvents.length).toBe(1)
  })
})
