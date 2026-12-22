/**
 * POO-450 (U7) — the module-level file editor registry:
 * state survives unmount/remount, event queues stay bounded, change sets and
 * quiet badges are derived from `file_edit_result`, conflicts are reported
 * for U13/U9, and `whenIdle` chains the in-flight write.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/file-editor-registry.isolated.ts`
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import * as registry from '../fileEditorRegistry'
import type { FileEditResultEvent, OpenFileInSidebarEvent } from '../session-events'
import { deferred } from './manual-clock'
import type { FileWriteTextResult } from '@polo-ai/shared/protocol'

const writtenResult = (): FileWriteTextResult => ({ status: 'written', rev: 'a'.repeat(64), sizeBytes: 2, historyId: null })

const PATH = '/tmp/session/notes.md'

function appliedEvent(overrides: Partial<FileEditResultEvent> = {}): FileEditResultEvent {
  return {
    type: 'file_edit_result',
    sessionId: 's1',
    toolUseId: 'tu-1',
    path: PATH,
    status: 'applied',
    changes: [{
      id: 'r1',
      anchor: { kind: 'text', line: 1, col: 1 },
      before: 'a',
      after: 'b',
      op: 'replace-text',
      locate: { line: 1 },
    }],
    rev: 'a'.repeat(64),
    ...overrides,
  }
}

beforeEach(() => {
  registry.__resetForTests()
})

describe('POO-450 U7 registry: registration and state survival', () => {
  it('registers a hosted editor and keeps every piece of state across unregister', () => {
    registry.register(PATH)
    expect(registry.getSnapshot(PATH)?.hosted).toBe(true)

    registry.markLoaded(PATH, { content: 'v1', rev: 'a'.repeat(64), eol: 'crlf', bom: true, describe: null })
    registry.setPendingContent(PATH, 'v2-draft')

    registry.unregister(PATH)
    const afterUnmount = registry.getSnapshot(PATH)
    expect(afterUnmount?.hosted).toBe(false)
    // State persists: baseline, write metadata and the unsaved draft.
    expect(registry.getWrittenBaseline(PATH)).toEqual({ content: 'v1', rev: 'a'.repeat(64) })
    expect(registry.getWriteMeta(PATH)).toEqual({ eol: 'crlf', bom: true, baseRev: 'a'.repeat(64) })
    expect(registry.getPendingContent(PATH)).toBe('v2-draft')
    expect(afterUnmount?.hasUnwrittenChanges).toBe(true)

    // 回首页再回来 — the same entry restores.
    registry.register(PATH)
    expect(registry.getSnapshot(PATH)?.hosted).toBe(true)
    expect(registry.tryRestore(PATH)).toEqual({ content: 'v1', rev: 'a'.repeat(64), eol: 'crlf', bom: true })
  })

  it('tryRestore is null without a content baseline', () => {
    registry.register(PATH)
    expect(registry.tryRestore(PATH)).toBeNull()
  })
})

describe('POO-450 U7 registry: dirty definition (mechanism 4 string compare)', () => {
  it('flips hasUnwrittenChanges only when content differs from the written baseline', () => {
    const emissions: boolean[] = []
    registry.register(PATH)
    registry.markLoaded(PATH, { content: 'v1', rev: null, eol: 'lf', bom: false, describe: null })
    registry.subscribe(PATH, () => {
      emissions.push(registry.getSnapshot(PATH)?.hasUnwrittenChanges ?? false)
    })

    registry.setPendingContent(PATH, 'v2')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(true)

    // Keystroke-frequency updates do not emit while the flag stays true.
    const emissionsBefore = emissions.length
    registry.setPendingContent(PATH, 'v3')
    expect(emissions.length).toBe(emissionsBefore)

    // Editing back to the written content flips the flag (and emits once).
    registry.setPendingContent(PATH, 'v1')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
    expect(emissions[emissions.length - 1]).toBe(false)
  })
})

describe('POO-450 U7 registry: assistant change sets + quiet badge', () => {
  it('derives a change set from an applied result and grows the quiet badge', () => {
    registry.register(PATH)
    registry.setPendingInstruction(PATH, { point: '改一下', sentAt: 1 })
    registry.queueFileEditResult(appliedEvent())

    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.changeSets.length).toBe(1)
    expect(snapshot?.changeSets[0]).toMatchObject({
      toolUseId: 'tu-1',
      path: PATH,
      records: snapshot?.changeSets[0].records,
      undoneIds: [],
    })
    expect(snapshot?.quietBadgeCount).toBe(1)
    expect(snapshot?.queuedEvents.length).toBe(1)
    // A settled result closes the pending instruction.
    expect(snapshot?.pendingInstruction).toBeNull()
  })

  it('does not derive a change set from nothing-to-do / failed / blocked', () => {
    registry.register(PATH)
    registry.queueFileEditResult(appliedEvent({ status: 'nothing-to-do', changes: undefined, rev: undefined }))
    registry.queueFileEditResult(appliedEvent({ toolUseId: 'tu-2', status: 'failed' }))
    registry.queueFileEditResult(appliedEvent({ toolUseId: 'tu-3', status: 'blocked' }))
    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.changeSets.length).toBe(0)
    expect(snapshot?.quietBadgeCount).toBe(0)
    expect(snapshot?.queuedEvents.length).toBe(3)
  })

  it('keeps the pending instruction alive while the result is deferred', () => {
    registry.register(PATH)
    registry.setPendingInstruction(PATH, { point: '改一下', sentAt: 1 })
    registry.queueFileEditResult(appliedEvent({ status: 'deferred', heldBy: 'alice' }))
    expect(registry.getSnapshot(PATH)?.pendingInstruction).toMatchObject({ point: '改一下' })
  })

  it('resets the quiet badge when the consumer marks the sets seen', () => {
    registry.register(PATH)
    registry.queueFileEditResult(appliedEvent())
    registry.queueFileEditResult(appliedEvent({ toolUseId: 'tu-2' }))
    expect(registry.getSnapshot(PATH)?.quietBadgeCount).toBe(2)
    registry.markChangeSetsSeen(PATH)
    expect(registry.getSnapshot(PATH)?.quietBadgeCount).toBe(0)
    // The sets themselves survive (⌘Z / 清单 rebuild from them).
    expect(registry.getSnapshot(PATH)?.changeSets.length).toBe(2)
  })
})

describe('POO-450 U7 registry: event queues are bounded and dispatched by realPath', () => {
  it('queues events for paths without a mounted editor', () => {
    const openEvent: OpenFileInSidebarEvent = {
      type: 'open_file_in_sidebar',
      sessionId: 's1',
      path: '/tmp/other/report.docx',
      title: 'report',
    }
    registry.queueOpenFileRequest(openEvent)
    const snapshot = registry.getSnapshot('/tmp/other/report.docx')
    expect(snapshot?.hosted).toBe(false)
    expect(snapshot?.queuedEvents).toEqual([openEvent])
  })

  it('caps queued events per path and drops the oldest', () => {
    registry.register(PATH)
    for (let index = 0; index < 60; index += 1) {
      registry.queueFileEditResult(appliedEvent({ toolUseId: `tu-${index}`, changes: undefined, rev: undefined }))
    }
    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.queuedEvents.length).toBe(50)
    expect((snapshot?.queuedEvents[0] as FileEditResultEvent).toolUseId).toBe('tu-10')
  })
})

describe('POO-450 U7 registry: conflict report (U13/U9 consume)', () => {
  it('reports and clears a rev conflict', () => {
    registry.register(PATH)
    registry.reportConflict(PATH, 'b'.repeat(64))
    const conflict = registry.getSnapshot(PATH)?.conflict
    expect(conflict?.currentRev).toBe('b'.repeat(64))
    expect(typeof conflict?.reportedAt).toBe('number')
    registry.clearConflict(PATH)
    expect(registry.getSnapshot(PATH)?.conflict).toBeNull()
  })

  it('records grant-required requests for U12', () => {
    registry.register(PATH)
    registry.recordGrantRequired(PATH)
    expect(registry.getSnapshot(PATH)?.grantRequests.length).toBe(1)
    registry.clearGrantRequests(PATH)
    expect(registry.getSnapshot(PATH)?.grantRequests.length).toBe(0)
  })
})

describe('POO-450 U7 registry: in-flight write wait (whenIdle)', () => {
  /** Flush every pending microtask before asserting. */
  const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  it('resolves only after the in-flight write settles', async () => {
    const gate1 = deferred<void>()
    const write1 = gate1.promise.then(() => writtenResult())
    registry.register(PATH)
    registry.claimPendingWrite(PATH, write1)

    let idle = false
    void registry.whenIdle(PATH).then(() => { idle = true })
    await settleMicrotasks()
    expect(idle).toBe(false)

    gate1.resolve()
    await settleMicrotasks()
    expect(idle).toBe(true)
  })

  it('chains onto a successor claim made before the first write settles', async () => {
    const gate1 = deferred<void>()
    const gate2 = deferred<void>()
    registry.register(PATH)
    registry.claimPendingWrite(PATH, gate1.promise.then(() => writtenResult()))

    let idle = false
    void registry.whenIdle(PATH).then(() => { idle = true })

    // Merged-successor pattern: the successor is claimed while write 1 is
    // still the live claim, so the wait must chain onto it.
    gate1.resolve()
    registry.claimPendingWrite(PATH, gate2.promise.then(() => writtenResult()))
    await settleMicrotasks()
    expect(idle).toBe(false)

    gate2.resolve()
    await settleMicrotasks()
    expect(idle).toBe(true)
  })

  it('resolves through a FAILED in-flight write (the read still queues behind the lock)', async () => {
    const gate1 = deferred<never>()
    registry.register(PATH)
    registry.claimPendingWrite(PATH, gate1.promise.then(() => writtenResult()))

    let idle = false
    void registry.whenIdle(PATH).then(() => { idle = true })
    await settleMicrotasks()
    expect(idle).toBe(false)

    gate1.reject(new Error('boom'))
    await settleMicrotasks()
    expect(idle).toBe(true)
  })
})

describe('POO-450 U7 registry: subscriptions', () => {
  it('notifies listeners on state changes and survives unsubscribe', () => {
    let notifications = 0
    const unsubscribe = registry.subscribe(PATH, () => { notifications += 1 })
    registry.register(PATH)
    expect(notifications).toBe(1)
    unsubscribe()
    registry.unregister(PATH)
    expect(notifications).toBe(1)
  })
})

describe('POO-450 review B: stale-overwrite guard + queue consumption + session binding', () => {
  it('R3 #3: a dirty face keeps the STALE rev after a checklist undo — the follow-up self-save conflicts instead of overwriting', () => {
    // The checklist undo lands on disk (post-undo rev ccc…) while the face
    // holds unwritten edits (its resync was skipped as dirty). Adopting the
    // post-undo rev here would make the NEXT self-save's CAS PASS and write
    // the undone content right back while the records say 已撤销.
    registry.markLoaded(PATH, { content: 'v1', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    registry.queueFileEditResult(appliedEvent()) // change set with record r1
    registry.setPendingContent(PATH, 'my draft') // dirty
    registry.markChangeRecordsUndone(PATH, ['r1'], 'c'.repeat(64))

    // The undo MARKS landed (the quiet marker's N and the panel read them).
    expect(registry.getSnapshot(PATH)?.changeSets[0]?.undoneIds).toEqual(['r1'])
    // …but the rev stays STALE: the follow-up self-save writes with this
    // baseRev, misses against the post-undo disk bytes and answers
    // `conflict` (the same-baseRev race is pinned in write-pipeline.isolated).
    expect(registry.getWriteMeta(PATH).baseRev).toBe('a'.repeat(64))

    // Clean face → the post-undo rev IS adopted (a follow-up undo validates
    // against the post-edit bytes). Office entries carry no pendingContent
    // and stay on the clean path.
    registry.__resetForTests()
    registry.markLoaded(PATH, { content: 'v1', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    registry.queueFileEditResult(appliedEvent())
    registry.markChangeRecordsUndone(PATH, ['r1'], 'c'.repeat(64))
    expect(registry.getWriteMeta(PATH).baseRev).toBe('c'.repeat(64))
  })

  it('P1-8: an applied event adopts the event rev ONLY while the editor is clean', () => {
    registry.markLoaded(PATH, { content: 'v1', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })

    // Clean → the applied rev is adopted (the undo batch validates against
    // the post-edit bytes).
    registry.queueFileEditResult(appliedEvent())
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe('a'.repeat(64))

    // Dirty (unsaved edits) → the rev stays STALE so the next self-save
    // fails its CAS check and lands in the three-option conflict.
    registry.__resetForTests()
    registry.markLoaded(PATH, { content: 'v1', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })
    registry.setPendingContent(PATH, 'my draft')
    registry.queueFileEditResult(appliedEvent())
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe('a'.repeat(64))
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(true)
    // The content bump and the change set still landed (quiet badge, face re-read).
    expect(registry.getSnapshot(PATH)?.contentRevision).toBe(1)
    expect(registry.getSnapshot(PATH)?.quietBadgeCount).toBe(1)
  })

  it('D7 review: a FORKED event names the original path but must NOT adopt the fork rev into its baseline', () => {
    const FORK_PATH = '/tmp/session/notes（助手的版本）.md'
    registry.markLoaded(PATH, { content: 'v1', rev: 'a'.repeat(64), eol: 'lf', bom: false, describe: null })

    // The forked applied event: `path` = the file the user asked on, `rev` =
    // the FORK's post-write checksum, `forkedPath` = the fork.
    registry.queueFileEditResult(appliedEvent({ forkedPath: FORK_PATH, rev: 'f'.repeat(64) }))

    // Pre-fix: the fork's rev landed in the ORIGINAL's lastWrittenRev and its
    // next self-save CAS-checked against a rev it never held (false conflict).
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe('a'.repeat(64))
    expect(registry.getWriteMeta(PATH).baseRev).toBe('a'.repeat(64))
    // The notice machinery still landed on the original (U9 rule 3 consumes
    // the queued fork event for the 「已另出一份新文件」 card).
    expect(registry.getSnapshot(PATH)?.queuedEvents).toHaveLength(1)
    expect(registry.getSnapshot(PATH)?.quietBadgeCount).toBe(1)

    // A same-path event (no fork) still adopts its rev — the guard is scoped
    // to cross-path fork events only.
    registry.queueFileEditResult(appliedEvent({ rev: 'b'.repeat(64) }))
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe('b'.repeat(64))
  })

  it('P2: consumed events clear — a remount does not replay old result cards', () => {
    registry.queueOpenFileRequest({ type: 'open_file_in_sidebar', sessionId: 's1', path: PATH })
    registry.queueFileEditResult(appliedEvent())
    expect(registry.getSnapshot(PATH)?.queuedEvents.length).toBe(2)
    registry.clearQueuedEvents(PATH)
    expect(registry.getSnapshot(PATH)?.queuedEvents).toEqual([])
    // Clearing an empty queue is a no-op that still does not throw.
    registry.clearQueuedEvents(PATH)
    expect(registry.getSnapshot(PATH)?.queuedEvents).toEqual([])
  })

  it('P1-11: register binds the sessionId the module-level engines read back', () => {
    registry.register(PATH, { sessionId: 'sess-9' })
    expect(registry.getSessionId(PATH)).toBe('sess-9')
    // Unmount/remount keeps the binding; a register without one leaves it.
    registry.unregister(PATH)
    registry.register(PATH)
    expect(registry.getSessionId(PATH)).toBe('sess-9')
  })

  it('P3: a failed send clears the pending instruction AND its no-result timer', () => {
    registry.setPendingInstruction(PATH, { point: '改这里', sentAt: 1 })
    expect(registry.getSnapshot(PATH)?.pendingInstruction).not.toBeNull()
    registry.clearPendingInstruction(PATH)
    expect(registry.getSnapshot(PATH)?.pendingInstruction).toBeNull()
    expect(registry.getSnapshot(PATH)?.noResultNotice).toBeNull()
    expect(registry.__getTimersForTests(PATH).noResult).toBeNull()
  })
})
