/**
 * POO-450 (U10): which direct-edit face a preview pane renders, from the
 * editor controller's capability verdict + the preview's content type. Pure;
 * structural over the controller slice so tests need no full host. `none`
 * keeps the read-only viewer byte-identical (UEE-33): no host context, still
 * loading, a load failure, or a blocked format.
 */

export type DirectEditFace = 'markdown' | 'plain-text' | 'none'

export interface DirectEditFaceControllerSlice {
  status: 'loading' | 'ready'
  policy: { directEditMode: 'wysiwyg' | 'source' | 'plain-text' | 'none'; selectionAllowed: boolean }
  snapshot: { loadError: string | null } | null
  getContent(): string | null
}

export function resolveDirectEditFace(
  editor: DirectEditFaceControllerSlice | null,
  previewType: string,
): DirectEditFace {
  if (!editor) return 'none'
  if (editor.status !== 'ready') return 'none'
  if (editor.snapshot?.loadError) return 'none'
  if (editor.getContent() === null) return 'none'
  const mode = editor.policy.directEditMode
  if (previewType === 'markdown') {
    if (mode === 'wysiwyg' || mode === 'source') return 'markdown'
    // D8 (staging acceptance): a held lease (or another non-size blocker)
    // sets directEditMode 'none' but keeps selection capture allowed — the
    // lease only ever gated DIRECT edit (editability's matrix), 指着说 must
    // stay reachable. The markdown editor face doubles as the read-only
    // capture surface: MarkdownFileEditor renders Tiptap editable:false when
    // directEdit is false and gates its capture on selectionAllowed only.
    if (mode === 'none' && editor.policy.selectionAllowed) return 'markdown'
  }
  if ((previewType === 'code' || previewType === 'text' || previewType === 'json') && mode === 'plain-text') return 'plain-text'
  return 'none'
}
