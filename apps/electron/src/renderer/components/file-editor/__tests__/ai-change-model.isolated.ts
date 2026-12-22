/**
 * POO-450 U9 — ai-change-model.isolated: the pure change-record model.
 *
 * - inverseOf: replace-text reverses (find=after → text=before), set-style
 *   restores styleBefore, set-value restores before; truncated records are
 *   refused (清单该行置灰并说明 — plan 机制 3);
 * - splitDiffParts colors ONLY the changed middle of the after-text;
 * - buildUndoOps assembles ONE applyEdits batch in REVERSE order with
 *   point=record.id so notDone maps back to rows;
 * - the change-set reads (flatten/count/filter) and the locate labels.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/ai-change-model.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import {
  buildUndoOps,
  canInvertChangeRecord,
  countActiveChangeRecords,
  filterActiveChangeRecords,
  flattenActiveChangeRecords,
  formatChangeLocate,
  inverseOf,
  isChangeRecordUndone,
  splitDiffParts,
} from '../ai-change-model'
import type { FileEditChangeRecord, FileEditChangeSet } from '@polo-ai/shared/protocol'

function record(overrides: Partial<FileEditChangeRecord> = {}): FileEditChangeRecord {
  return {
    id: 'rec-1',
    anchor: { kind: 'pptx', slideIndex: 2, shapeId: 'shape-9' },
    before: '2026',
    after: '2027',
    op: 'replace-text',
    locate: { slideIndex: 2, shapeName: '标题' },
    ...overrides,
  }
}

const stubT = (key: string, values?: Record<string, unknown>) => {
  if (!values || Object.keys(values).length === 0) return key
  const parts = Object.entries(values).map(([name, value]) => `${name}:${String(value)}`)
  return `${key}{${parts.join('|')}}`
}

describe('POO-450 U9 inverseOf (mechanism 3/5)', () => {
  it('replace-text reverses: find the after text, write the before text back', () => {
    const op = inverseOf(record())
    expect(op).toEqual({
      anchor: { kind: 'pptx', slideIndex: 2, shapeId: 'shape-9' },
      find: '2027',
      set: { text: '2026' },
    })
  })

  it('a pure deletion is NOT invertible (its insertion would carry no find — the engine refuses it)', () => {
    // P2 review (撤销保真): the inverse of after==='' has no find text, the
    // engine answers unsupported — the row must be refused up front.
    const pureDeletion = record({ before: '附注', after: '' })
    expect(canInvertChangeRecord(pureDeletion)).toBe(false)
    expect(inverseOf(pureDeletion)).toBeNull()
    // A replace (non-empty after) stays invertible.
    expect(canInvertChangeRecord(record({ before: '附注', after: '标题' }))).toBe(true)
  })

  it('set-style restores styleBefore (docx anchors keep a find hint)', () => {
    const op = inverseOf(record({
      op: 'set-style',
      before: '标题',
      after: '标题',
      anchor: { kind: 'docx', contextBefore: '前文' },
      styleBefore: { bold: false, fontSize: 12 },
      styleAfter: { bold: true, fontSize: 18 },
    }))
    expect(op).toEqual({
      anchor: { kind: 'docx', contextBefore: '前文' },
      find: '标题',
      set: { bold: false, fontSize: 12 },
    })
  })

  it('set-style on non-text anchors carries no find hint', () => {
    const op = inverseOf(record({ op: 'set-style', before: '默认蓝', after: '品牌蓝', styleBefore: { color: '#888888' } }))
    expect(op).toEqual({
      anchor: { kind: 'pptx', slideIndex: 2, shapeId: 'shape-9' },
      set: { color: '#888888' },
    })
  })

  it('P2 (撤销保真): valueBefore restores the cell value WITH its JSON type', () => {
    // A number cell undone from the display string alone would turn the
    // cell into TEXT (downstream formulas break) — the engine's original
    // value rides valueBefore and is restored verbatim.
    const op = inverseOf(record({
      op: 'set-value',
      anchor: { kind: 'xlsx', sheetName: '预算', range: 'B3' },
      before: '12',
      after: '1.2万',
      locate: { sheetName: '预算', cell: 'B3' },
      valueBefore: 12,
    }))
    expect(op).toEqual({
      anchor: { kind: 'xlsx', sheetName: '预算', range: 'B3' },
      set: { value: 12 },
    })
    // Boolean cells too.
    const flag = inverseOf(record({
      op: 'set-value',
      anchor: { kind: 'xlsx', sheetName: '预算', range: 'C1' },
      before: 'TRUE',
      after: 'FALSE',
      locate: { sheetName: '预算', cell: 'C1' },
      valueBefore: true,
    }))
    expect((flag as { set: { value: unknown } }).set.value).toBe(true)
    // Pre-fix records (no valueBefore) fall back to the string form.
    const legacy = inverseOf(record({
      op: 'set-value',
      anchor: { kind: 'xlsx', sheetName: '预算', range: 'B3' },
      before: '12',
      after: '1.2万',
      locate: { sheetName: '预算', cell: 'B3' },
    }))
    expect((legacy as { set: { value: unknown } }).set.value).toBe('12')
  })

  it('set-value restores the literal before value', () => {
    const op = inverseOf(record({
      op: 'set-value',
      anchor: { kind: 'xlsx', sheetName: '预算', range: 'B3' },
      before: '12',
      after: '1.2万',
      locate: { sheetName: '预算', cell: 'B3' },
    }))
    expect(op).toEqual({
      anchor: { kind: 'xlsx', sheetName: '预算', range: 'B3' },
      set: { value: '12' },
    })
  })

  it('truncated records are refused (该行「还原」置灰并说明)', () => {
    expect(canInvertChangeRecord(record({ truncated: true }))).toBe(false)
    expect(inverseOf(record({ truncated: true }))).toBeNull()
  })

  it('set-style without any styleBefore field is refused (nothing to restore)', () => {
    expect(canInvertChangeRecord(record({ op: 'set-style', styleBefore: undefined }))).toBe(false)
    expect(canInvertChangeRecord(record({ op: 'set-style', styleBefore: {} }))).toBe(false)
    expect(inverseOf(record({ op: 'set-style', styleBefore: {} }))).toBeNull()
  })
})

describe('POO-450 U9 buildUndoOps (one batch, reverse order, point=record.id)', () => {
  it('applies the inverses in reverse application order and tags the points', () => {
    const records = [
      record({ id: 'rec-a', before: '2026', after: '2027' }),
      record({ id: 'rec-b', before: '市场概览', after: '市场概览与趋势', anchor: { kind: 'pptx', slideIndex: 2, shapeId: 'shape-2' } }),
    ]
    const { ops, answered, skipped } = buildUndoOps(records)
    expect(skipped).toEqual([])
    expect(answered.map((entry) => entry.id)).toEqual(['rec-b', 'rec-a'])
    expect(ops.map((op) => op.point)).toEqual(['rec-b', 'rec-a'])
    expect(ops[0]).toMatchObject({ find: '市场概览与趋势', set: { text: '市场概览' } })
    expect(ops[1]).toMatchObject({ find: '2027', set: { text: '2026' } })
  })

  it('skipped records ride out separately (the checklist keeps and explains them)', () => {
    const { ops, skipped } = buildUndoOps([
      record({ id: 'rec-a', truncated: true }),
      record({ id: 'rec-b' }),
    ])
    expect(ops.length).toBe(1)
    expect(ops[0]!.point).toBe('rec-b')
    expect(skipped.map((entry) => entry.id)).toEqual(['rec-a'])
  })
})

describe('POO-450 U9 splitDiffParts (只给变化的词上色)', () => {
  it('finds the changed middle (longest common prefix first)', () => {
    expect(splitDiffParts('星野科技 2026 年度市场计划', '星野科技 2027 年度市场计划')).toEqual([
      '星野科技 202',
      '7',
      ' 年度市场计划',
    ])
    expect(splitDiffParts('2026', '2027')).toEqual(['202', '7', ''])
  })

  it('handles pure insertions, deletions and identical text', () => {
    expect(splitDiffParts('市场部', '市场部 · 2026')).toEqual(['市场部', ' · 2026', ''])
    // A deletion has nothing changed in the AFTER text — nothing to color.
    expect(splitDiffParts('市场部 · 2026', '市场部')).toEqual(['市场部', '', ''])
    expect(splitDiffParts('一样', '一样')).toEqual(['一样', '', ''])
    expect(splitDiffParts('', '新内容')).toEqual(['', '新内容', ''])
  })

  it('does not cut shared prefix into the suffix when the strings diverge mid-way', () => {
    expect(splitDiffParts('内部讨论稿', '内部讨论稿（修订）')).toEqual(['内部讨论稿', '（修订）', ''])
  })
})

describe('POO-450 U9 change-set reads (quiet marker N / checklist rows)', () => {
  const sets: FileEditChangeSet[] = [
    {
      id: 'set-1', toolUseId: 'tu-1', createdAt: 1, path: '/tmp/a.md',
      records: [record({ id: 'r1' }), record({ id: 'r2' })],
      undoneIds: ['r1'],
    },
    {
      id: 'set-2', toolUseId: 'tu-2', createdAt: 2, path: '/tmp/a.md',
      records: [record({ id: 'r3' })],
      undoneIds: [],
    },
  ]

  it('flatten keeps the active records oldest-set first', () => {
    expect(flattenActiveChangeRecords(sets).map((entry) => entry.id)).toEqual(['r2', 'r3'])
    expect(countActiveChangeRecords(sets)).toBe(2)
    expect(isChangeRecordUndone(sets, 'r1')).toBe(true)
    expect(isChangeRecordUndone(sets, 'r3')).toBe(false)
  })

  it('filter keeps a display list intact minus the undone rows', () => {
    expect(filterActiveChangeRecords(sets, [record({ id: 'r1' }), record({ id: 'r3' })]).map((entry) => entry.id)).toEqual(['r3'])
  })
})

describe('POO-450 U9 locate labels (位置标签本地化)', () => {
  it('PPT: 第 N 页 · 形状名 (N 是 1 基页码)', () => {
    expect(formatChangeLocate(record({ locate: { slideIndex: 2, shapeName: '标题' } }), stubT))
      .toBe('fileEditor.locate.pageShape{page:3|shape:标题}')
    expect(formatChangeLocate(record({ locate: { slideIndex: 5 } }), stubT))
      .toBe('fileEditor.locate.page{page:6}')
  })

  it('Word: 第 N 段 · 段落前缀', () => {
    expect(formatChangeLocate(record({ locate: { paragraph: 4, paragraphLead: '市场部 · 20' } }), stubT))
      .toBe('fileEditor.locate.paragraphLead{paragraph:4|lead:市场部 · 20}')
    expect(formatChangeLocate(record({ locate: { paragraph: 4 } }), stubT))
      .toBe('fileEditor.locate.paragraph{paragraph:4}')
  })

  it('Excel: 工作表 · 单元格', () => {
    expect(formatChangeLocate(record({ locate: { sheetName: '预算', cell: 'B3' } }), stubT))
      .toBe('fileEditor.locate.sheetCell{sheet:预算|cell:B3}')
  })

  it('文本: 第 N 行; 空定位兜底', () => {
    expect(formatChangeLocate(record({ locate: { line: 7 } }), stubT))
      .toBe('fileEditor.locate.line{line:7}')
    expect(formatChangeLocate(record({ locate: {} }), stubT))
      .toBe('fileEditor.locate.unknown')
  })
})
