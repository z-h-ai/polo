/**
 * POO-450 (U9, mechanism 6): the text highlight helpers on the CSS Custom
 * Highlight API (Electron 39 / Chromium 142 — `CSS.highlights` available;
 * the U0 spike verified the API). The docx and markdown viewers mark the
 * assistant's changed text by SEARCHING the rendered DOM for the change's
 * after-text and registering a named highlight over the first matching text
 * range; the pale marker color comes from a `::highlight()` rule the viewer
 * injects once.
 *
 * No React here: pure DOM in/out so the UI-package viewers and the
 * renderer-side markdown pane share one implementation.
 */

/** The registered highlight name (the ::highlight() rules key on it). */
export const FILE_EDITOR_CHANGE_HIGHLIGHT_NAME = 'polo-file-editor-change'

/** Ensure the ::highlight marker rules exist (once per document). */
export function ensureFileEditorHighlightStyles(): void {
  if (document.getElementById('polo-file-editor-highlight-style')) return
  const style = document.createElement('style')
  style.id = 'polo-file-editor-highlight-style'
  style.textContent = [
    `::highlight(${FILE_EDITOR_CHANGE_HIGHLIGHT_NAME}) {`,
    '  background-color: rgba(250, 204, 21, 0.4);',
    '  outline: 1px solid rgba(202, 138, 4, 0.55);',
    '}',
  ].join('\n')
  document.head.appendChild(style)
}

export interface TextRangeHit {
  range: Range
  /** The text node the hit starts in (callers keep the node alive for reveal). */
  startNode: Node
}

/**
 * Find the first occurrence of `searchText` inside `root`'s text nodes and
 * return its Range. Walks text nodes in document order, joining across node
 * boundaries lazily (a change may span styled spans). Returns null when the
 * text is absent (the viewer shows a different revision) or the API is
 * unavailable.
 */
export function findTextRange(root: Node, searchText: string): TextRangeHit | null {
  if (!searchText) return null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const chunks: string[] = []
  const nodes: Text[] = []
  let node = walker.nextNode() as Text | null
  let total = 0
  while (node) {
    const text = node.data
    if (text.length > 0) {
      chunks.push(text)
      nodes.push(node)
      total += text.length
      if (total >= searchText.length + 512) break
    }
    node = walker.nextNode() as Text | null
  }
  const haystack = chunks.join('')
  const index = haystack.indexOf(searchText)
  if (index < 0) return null
  const end = index + searchText.length
  try {
    const range = document.createRange()
    range.setStart(nodeAt(nodes, index), offsetIn(nodes, index))
    range.setEnd(nodeAt(nodes, end), offsetIn(nodes, end))
    if (range.collapsed) return null
    return { range, startNode: range.startContainer }
  } catch {
    return null
  }
}

function nodeAt(nodes: readonly Text[], charIndex: number): Node {
  let offset = 0
  for (const node of nodes) {
    if (charIndex < offset + node.data.length) return node
    offset += node.data.length
  }
  return nodes[nodes.length - 1] ?? document.body
}

function offsetIn(nodes: readonly Text[], charIndex: number): number {
  let offset = 0
  for (const node of nodes) {
    if (charIndex < offset + node.data.length) return charIndex - offset
    offset += node.data.length
  }
  return 0
}

/**
 * Register `ranges` under the shared highlight name (replacing any previous
 * batch). No-op on hosts without the API.
 */
export function applyChangeHighlights(ranges: readonly Range[]): void {
  if (typeof CSS === 'undefined' || typeof (CSS as unknown as { highlights?: unknown }).highlights === 'undefined') return
  const highlights = (CSS as unknown as { highlights: Map<string, unknown> }).highlights
  if (ranges.length === 0) {
    highlights.delete(FILE_EDITOR_CHANGE_HIGHLIGHT_NAME)
    return
  }
  try {
    const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
    if (typeof HighlightCtor !== 'function') return
    highlights.set(FILE_EDITOR_CHANGE_HIGHLIGHT_NAME, new HighlightCtor(...ranges))
  } catch {
    highlights.delete(FILE_EDITOR_CHANGE_HIGHLIGHT_NAME)
  }
}

/** Drop the shared highlight batch. */
export function clearChangeHighlights(): void {
  if (typeof CSS === 'undefined' || typeof (CSS as unknown as { highlights?: unknown }).highlights === 'undefined') return
  (CSS as unknown as { highlights: Map<string, unknown> }).highlights.delete(FILE_EDITOR_CHANGE_HIGHLIGHT_NAME)
}

/** Scroll the range's start into view (reveal). */
export function revealTextRange(range: Range): void {
  try {
    const rect = range.getBoundingClientRect()
    if (rect.top < 0 || rect.bottom > (window.innerHeight ?? 800)) {
      range.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  } catch {
    range.startContainer.parentElement?.scrollIntoView({ block: 'center' })
  }
}
