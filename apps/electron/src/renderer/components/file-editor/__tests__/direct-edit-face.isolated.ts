/**
 * POO-450 (U10) — direct-edit-face.isolated: the pane's face dispatch, a pure
 * function over the controller slice + the preview type. markdown → the
 * markdown face (wysiwyg OR source-only); text family (text/code/json) → the
 * plain-text face; office/pdf/other and every blocked/no-context/loading
 * state → `none` (the read-only viewer stays byte-identical, UEE-33).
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
    policy: { directEditMode: 'wysiwyg' },
    snapshot: { loadError: null },
    getContent: () => '# doc',
    ...overrides,
  }
}

describe('POO-450 U10 face dispatch', () => {
  it('markdown wysiwyg and source-only both take the markdown face', () => {
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'wysiwyg' } }), 'markdown')).toBe('markdown')
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'source' } }), 'markdown')).toBe('markdown')
  })

  it('the text family (text/code/json) takes the plain-text face', () => {
    const plain = controller({ policy: { directEditMode: 'plain-text' } })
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
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'none' } }), 'markdown')).toBe('none')
    // A mismatched pair (plain-text verdict on a markdown pane) stays none.
    expect(resolveDirectEditFace(controller({ policy: { directEditMode: 'plain-text' } }), 'markdown')).toBe('none')
  })
})
