/**
 * POO-450 (U10) — direct-edit-face.isolated: the pane's face dispatch, a pure
 * function over the controller slice + the preview type. markdown → the
 * markdown face (wysiwyg OR source-only); text family (text/code/json) → the
 * plain-text face; office/pdf/other and every blocked/no-context/loading
 * state → `none` (the read-only viewer stays byte-identical, UEE-33).
 *
 * D8 (staging acceptance): directEditMode 'none' with selection capture still
 * allowed (the lease held by another user — the lease gates ONLY direct
 * edit) takes the markdown editor face as the read-only capture surface;
 * capture-blocked states (over-cap / not-utf8) keep the read-only viewer.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/direct-edit-face.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import { resolveDirectEditFace } from '../direct-edit-face'
import type { DirectEditFaceControllerSlice } from '../direct-edit-face'

function controller(overrides: Partial<DirectEditFaceControllerSlice> = {}): DirectEditFaceControllerSlice {
  return {
    status: 'ready',
    policy: { directEditMode: 'wysiwyg', selectionAllowed: true },
    snapshot: { loadError: null },
    getContent: () => '# doc',
    ...overrides,
  }
}

describe('POO-450 U10 face dispatch', () => {
  it('markdown wysiwyg and source-only both take the markdown face', () => {
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'wysiwyg', selectionAllowed: true } }), 'markdown')).toBe('markdown')
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'source', selectionAllowed: true } }), 'markdown')).toBe('markdown')
  })

  it('the text family (text/code/json) takes the plain-text face', () => {
    const plain = controller({ policy: { directEditMode: 'plain-text', selectionAllowed: true } })
    expect(resolveDirectEditFace(plain, 'text')).toBe('plain-text')
    expect(resolveDirectEditFace(plain, 'code')).toBe('plain-text')
    expect(resolveDirectEditFace(plain, 'json')).toBe('plain-text')
  })

  it('office/pdf never render an editing face (指着说已有)', () => {
    expect(resolveDirectEditFace(controller(), 'pdf')).toBe('none')
    expect(resolveDirectEditFace(controller(), 'pptx')).toBe('none')
    expect(resolveDirectEditFace(controller(), 'html')).toBe('none')
    expect(resolveDirectEditFace(controller(), 'image')).toBe('none')
  })

  it('every blocked state keeps the read-only viewer', () => {
    expect(resolveDirectEditFace(null, 'markdown')).toBe('none')
    expect(resolveDirectEditFace(controller({ status: 'loading' }), 'markdown')).toBe('none')
    expect(resolveDirectEditFace(controller({ snapshot: { loadError: 'EACCES' } }), 'markdown')).toBe('none')
    expect(resolveDirectEditFace(controller({ getContent: () => null }), 'markdown')).toBe('none')
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'none', selectionAllowed: false } }), 'markdown')).toBe('none')
    // A mismatched pair (plain-text verdict on a markdown pane) stays none.
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'plain-text', selectionAllowed: true } }), 'markdown')).toBe('none')
  })

  it('D8: directEditMode none with capture allowed (lease held by another) still takes the markdown editor face', () => {
    // The capability matrix under lease-held-by-other: direct edit closed
    // (mode 'none'), selection capture untouched (指着说与租约无关).
    const held = controller({ policy: { directEditMode: 'none', selectionAllowed: true } })
    expect(resolveDirectEditFace(held, 'markdown')).toBe('markdown')
    // The editor face renders read-only (editableNow=false inside
    // MarkdownFileEditor) — the dispatch only decides WHICH face, the
    // capability verdict decides its affordances.
  })

  it('D8: capture-blocked none states (over-cap / not-utf8) keep the read-only viewer', () => {
    const blocked = controller({ policy: { directEditMode: 'none', selectionAllowed: false } })
    expect(resolveDirectEditFace(blocked, 'markdown')).toBe('none')
    // The text family has no read-only editor face — 'none' regardless.
    expect(resolveDirectEditFace(blocked, 'text')).toBe('none')
  })
})
