/**
 * POO-450 U9 — ai-change-undo.isolated: the undo executor. ONE
 * `file:edit applyEdits` (reason 'undo') per batch; the succeeded records are
 * marked in the registry (undoneIds + contentRevision + the post-undo rev),
 * notDone maps back through the op `point`s, and conflict surfaces honestly
 * without marking anything.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/ai-change-undo.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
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
import { undoChangeRecords } from '../ai-change-undo'
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'

const PATH = '/tmp/session/report.pptx'
const REV = 'a'.repeat(64)
const REV2 = 'b'.repeat(64)

type ApplyHandler = (request: { path: string; edits: Array<{ point?: string; find?: string; set: Record<string, unknown> }>; reason: string; baseRev?: string }) => unknown

function installElectronApi(handler: ApplyHandler, baseRevAtLoad?: string) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      fileEdit: async (request: { op: string }) => {
        if (request.op === 'describe') {
          return {
            op: 'describe',
            result: { realPath: PATH, kind: 'binary', sizeBytes: 100, mtimeMs: 0, textEditable: false, writeScope: 'own', rev: baseRevAtLoad ?? null },
          }
        }
        if (request.op === 'applyEdits') {
          return { op: 'applyEdits', result: handler(request as never) }
        }
        throw new Error(`unexpected op ${request.op}`)
      },
      onSessionEvent: () => () => {},
    },
  })
}

function record(id: string, overrides: Partial<FileEditChangeRecord> = {}): FileEditChangeRecord {
  return {
    id,
    anchor: { kind: 'pptx', slideIndex: 0, shapeId: `shape-${id}` },
    before: '旧',
    after: '新',
    op: 'replace-text',
    locate: { slideIndex: 0, shapeName: '标题' },
    ...overrides,
  }
}

beforeEach(() => {
  registry.__resetForTests()
  registry.register(PATH)
  registry.markLoadedWithoutContent(PATH, { kind: 'binary', textEditable: false, writeScope: 'own', sizeBytes: 100, rev: REV })
})

afterEach(() => {
  registry.__resetForTests()
  // @ts-expect-error test cleanup
  delete window.electronAPI
})

describe('POO-450 U9 undoChangeRecords', () => {
  it('sends ONE applyEdits (reason undo, point=record id) and marks the succeeded ids', async () => {
    let seen: { path: string; reason: string; baseRev?: string; points: (string | undefined)[] } | null = null
    installElectronApi((request) => {
      seen = {
        path: request.path,
        reason: request.reason,
        baseRev: request.baseRev,
        points: request.edits.map((edit) => edit.point),
      }
      return { status: 'applied', rev: REV2, changes: [], notDone: [] }
    })
    const outcome = await undoChangeRecords(PATH, [record('r1'), record('r2')])
    expect(seen!.path).toBe(PATH)
    expect(seen!.reason).toBe('undo')
    // The registry's known rev rides as baseRev (the AI event adopted REV).
    expect(seen!.baseRev).toBe(REV)
    expect(seen!.points).toEqual(['r2', 'r1'])

    expect(outcome.status).toBe('applied')
    // undoneIds mirrors the batch order (reverse application order — a set,
    // order is not semantic).
    expect(outcome.undoneIds).toEqual(['r2', 'r1'])
    const snapshot = registry.getSnapshot(PATH)!
    expect(snapshot.lastWrittenRev).toBe(REV2)
    const before = snapshot.contentRevision
    registry.queueFileEditResult({
      type: 'file_edit_result', sessionId: 's', toolUseId: 't', path: PATH, status: 'applied',
      changes: [record('r1'), record('r2')], rev: REV,
    })
    const afterEvent = registry.getSnapshot(PATH)!.contentRevision
    expect(afterEvent).toBe(before + 1)
  })

  it('partial undo maps notDone points back — only matched records are marked', async () => {
    installElectronApi(() => ({
      status: 'partial', rev: REV2, changes: [], notDone: [{ point: 'r1', reason: 'anchor_not_found' }],
    }))
    const outcome = await undoChangeRecords(PATH, [record('r1'), record('r2')])
    expect(outcome.status).toBe('partial')
    expect(outcome.undoneIds).toEqual(['r2'])
    expect(outcome.notDone).toEqual([{ point: 'r1', reason: 'anchor_not_found' }])
  })

  it('conflict marks nothing and reports honestly (later writes are protected)', async () => {
    installElectronApi(() => ({ status: 'conflict', currentRev: 'c'.repeat(64) }))
    const outcome = await undoChangeRecords(PATH, [record('r1')])
    expect(outcome.status).toBe('failed')
    expect(outcome.failure?.kind).toBe('conflict')
    expect(outcome.undoneIds).toEqual([])
    expect(registry.getSnapshot(PATH)!.conflict).toMatchObject({ currentRev: 'c'.repeat(64) })
  })

  it('nothing-to-do and transport faults surface as failures without marks', async () => {
    installElectronApi(() => ({ status: 'nothing-to-do', rev: REV, changes: [], notDone: [] }))
    const none = await undoChangeRecords(PATH, [record('r1')])
    expect(none.status).toBe('failed')
    expect(none.failure?.kind).toBe('no-match')

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { fileEdit: async () => { throw new Error('transport down') }, onSessionEvent: () => () => {} },
    })
    const thrown = await undoChangeRecords(PATH, [record('r1')])
    expect(thrown.status).toBe('failed')
    expect(thrown.failure?.kind).toBe('failed')
  })

  it('non-invertible records ride out as skipped; an all-skipped batch never calls the engine', async () => {
    let calls = 0
    installElectronApi(() => {
      calls += 1
      return { status: 'applied', rev: REV2, changes: [], notDone: [] }
    })
    const outcome = await undoChangeRecords(PATH, [record('r1', { truncated: true })])
    expect(calls).toBe(0)
    expect(outcome.status).toBe('partial')
    expect(outcome.skipped.map((entry) => entry.id)).toEqual(['r1'])
    expect(outcome.undoneIds).toEqual([])
  })
})
