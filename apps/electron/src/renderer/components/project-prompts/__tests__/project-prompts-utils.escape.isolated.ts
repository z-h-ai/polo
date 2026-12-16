import { describe, expect, it } from 'bun:test'
import {
  resolveProjectPromptsEscapeTarget,
  resolveProjectPromptsSelection,
} from '../project-prompts-utils'

/**
 * POO-393 U3 — the prompts-view Esc layering as a PURE unit (no DOM mount),
 * same discipline as the skills-view resolvers. Paired with the desktop
 * default-select reducer (asserted here once as the premise): desktop has NO
 * list-only main area, so Esc on a desktop detail closes the view outright;
 * compact has the real list state, so detail → list → close is a three-step
 * walk.
 */

describe('resolveProjectPromptsSelection premise (POO-305 D5)', () => {
  it('desktop default-selects the FIRST prompt (no list-only state exists); compact never selects', () => {
    expect(resolveProjectPromptsSelection({
      isCompact: false,
      viewOpen: true,
      selectedPromptId: null,
      prompts: [{ id: 'pp-1' }, { id: 'pp-2' }],
    })).toEqual({ promptId: 'pp-1' })
    expect(resolveProjectPromptsSelection({
      isCompact: true,
      viewOpen: true,
      selectedPromptId: null,
      prompts: [{ id: 'pp-1' }],
    })).toEqual({ promptId: null })
  })
})

describe('resolveProjectPromptsEscapeTarget (POO-393 U3 逐层退)', () => {
  it('层 1（防御）：创建编辑器开着 → 关它（运行时该态被 overlay 闸禁用、Radix 自己持有 Esc）', () => {
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: false,
      createEditorOpen: true,
      main: 'detail',
      overlayState: 'detail',
    })).toBe('close-create-editor')
  })

  it('层 2：review 主区 → 回 detail（desktop / compact 同判）', () => {
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: false,
      createEditorOpen: false,
      main: 'review',
      overlayState: 'review',
    })).toBe('back-to-detail')
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: true,
      createEditorOpen: false,
      main: 'review',
      overlayState: 'review',
    })).toBe('back-to-detail')
  })

  it('层 3（仅 compact）：detail → 清选中回列表（hidden 前景）', () => {
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: true,
      createEditorOpen: false,
      main: 'detail',
      overlayState: 'detail',
    })).toBe('back-to-list')
  })

  it('desktop 无纯列表主区（reducer 自动选第一项）：detail 直达 close-view', () => {
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: false,
      createEditorOpen: false,
      main: 'detail',
      overlayState: 'detail',
    })).toBe('close-view')
  })

  it('层 4：列表即视图（compact hidden）/ 桌面 empty → 关视图回对话', () => {
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: true,
      createEditorOpen: false,
      main: 'detail',
      overlayState: 'hidden',
    })).toBe('close-view')
    expect(resolveProjectPromptsEscapeTarget({
      isCompact: false,
      createEditorOpen: false,
      main: 'detail',
      overlayState: 'empty',
    })).toBe('close-view')
  })
})
