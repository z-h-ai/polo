/**
 * POO-450 (U7, interface C) — send parameter assembly:
 * selection → persisted reference snapshot (≤500 chars), target/fork
 * pass-through, verbatim user text, and the pending-instruction handoff.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/build-instruction.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { buildFileEditSendParams } from '../build-instruction'
import { toFileSelectionReference, FILE_SELECTION_TEXT_MAX, FILE_SELECTION_REFERENCE_TEXT_MAX } from '../file-selection'
import type { FileSelection } from '../file-selection'
import { sendFileEditInstruction } from '../send-instruction'
import * as registry from '../fileEditorRegistry'
import type { FileSelectionReference } from '@polo-ai/shared/protocol'

const PATH = '/tmp/session/report.md'

function selectionFixture(overrides: Partial<FileSelection> = {}): FileSelection {
  return {
    realPath: PATH,
    fileName: 'report.md',
    format: 'markdown',
    anchor: { kind: 'text', line: 3, col: 1 },
    text: '选中的文字',
    truncated: false,
    locate: { line: 3 },
    ...overrides,
  }
}

beforeEach(() => {
  registry.__resetForTests()
})

afterEach(() => {
  registry.__resetForTests()
})

describe('POO-450 U7 selection → reference snapshot (interface C)', () => {
  it('reduces the selection to the persisted wire shape', () => {
    const reference = toFileSelectionReference(selectionFixture())
    expect(reference.fileName).toBe('report.md')
    expect(reference.filePath).toBe(PATH)
    expect(reference.format).toBe('markdown')
    expect(reference.anchor).toEqual({ kind: 'text', line: 3, col: 1 })
    expect(reference.text).toBe('选中的文字')
    expect(reference.locate).toEqual({ line: 3 })
    expect(reference.id).toMatch(/^fsr-/)
  })

  it('truncates reference text at 500 chars independently of the selection cap', () => {
    const longText = 'x'.repeat(FILE_SELECTION_TEXT_MAX + 100)
    const selection = selectionFixture({ text: longText, truncated: true })
    const reference = toFileSelectionReference(selection)
    expect(selection.text.length).toBe(FILE_SELECTION_TEXT_MAX + 100)
    expect(reference.text.length).toBe(FILE_SELECTION_REFERENCE_TEXT_MAX)
  })

  it('mints unique ids', () => {
    const one = toFileSelectionReference(selectionFixture())
    const two = toFileSelectionReference(selectionFixture())
    expect(one.id).not.toBe(two.id)
  })
})

describe('POO-450 U7 buildFileEditSendParams', () => {
  it('carries the target, project identity, fork flag and reference snapshot', () => {
    const params = buildFileEditSendParams({
      target: { path: PATH, fileName: 'report.md', project: { productSpaceId: 'ps', projectId: 'p', assetId: 'a' } },
      selection: selectionFixture(),
      forkOnWrite: true,
    })
    expect(params.fileEdit).toEqual({
      target: { path: PATH, fileName: 'report.md', project: { productSpaceId: 'ps', projectId: 'p', assetId: 'a' } },
      forkOnWrite: true,
    })
    expect(params.fileSelectionReferences?.length).toBe(1)
    expect(params.fileSelectionReferences?.[0].text).toBe('选中的文字')
  })

  it('omits the project key and references when not applicable', () => {
    const withoutSelection = buildFileEditSendParams({ target: { path: PATH, fileName: 'report.md' } })
    expect(withoutSelection.fileEdit).toEqual({ target: { path: PATH, fileName: 'report.md' } })
    expect(withoutSelection.fileSelectionReferences).toBeUndefined()

    const withSelection = buildFileEditSendParams({ target: { path: PATH, fileName: 'r.md' }, selection: selectionFixture() })
    expect('forkOnWrite' in (withSelection.fileEdit ?? {})).toBe(false)
    expect(withSelection.fileSelectionReferences?.length).toBe(1)
  })
})

describe('POO-450 U7 sendFileEditInstruction', () => {
  it('sends the verbatim user text with the assembled params and records the pending instruction', async () => {
    const sent: { sessionId: string; message: string; fileEditSend: unknown }[] = []
    const params = await sendFileEditInstruction({
      sessionId: 's1',
      target: { path: PATH, fileName: 'report.md' },
      selection: selectionFixture(),
      userText: '把这段改成过去时',
    }, (request) => {
      sent.push(request)
    })

    expect(sent.length).toBe(1)
    expect(sent[0].sessionId).toBe('s1')
    // 消息正文 = 用户原话 — the send bridge receives the text untouched.
    expect(sent[0].message).toBe('把这段改成过去时')
    expect((sent[0].fileEditSend as { fileSelectionReferences?: FileSelectionReference[] }).fileSelectionReferences?.length).toBe(1)
    expect(params.fileEdit?.target.path).toBe(PATH)

    // The 「正在改…」 card's data is in the registry until the result event.
    expect(registry.getSnapshot(PATH)?.pendingInstruction).toMatchObject({ point: '把这段改成过去时' })
  })

  it('throws without a session (project-file overlay binds one first — U8)', async () => {
    await expect(sendFileEditInstruction({
      sessionId: '',
      target: { path: PATH, fileName: 'report.md' },
      userText: 'hi',
    }, () => {})).rejects.toThrow('requires a sessionId')
    expect(registry.getSnapshot(PATH)?.pendingInstruction ?? null).toBeNull()
  })
})
