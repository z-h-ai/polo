/**
 * POO-450 (U10, mechanism 5 — markdown guard): whether a markdown file may be
 * edited in the WYSIWYG face without ever writing content it cannot store
 * (假设 19「存不回去自动切源码」). The guard runs BEFORE the first write:
 *
 * 1. construct whitelist scan — raw HTML tags/comments, footnote syntax,
 *    YAML frontmatter and GFM pipe tables cannot round-trip through the
 *    editor's node set (no HTML/footnote/table nodes), so a source carrying
 *    them is edited as source text (fenced/inline code is exempt);
 * 2. round-trip stability — `ser(parse(s1)) === s1`: the first pass merely
 *    CANONICALIZES (ATX headings, `_em` → `*em`, ref links → inline links,
 *    math block whitespace, dropped trailing newline); idempotence is what
 *    proves a second pass writes nothing new;
 * 3. visible-text reconciliation — the token multiset of the source must
 *    survive canonicalization: a parse that silently drops content (e.g. a
 *    pipe table flattening to `ab12`) fails even without a scan hit.
 *
 * 任一不过 → the file edits as source, and the downgrade is REMEMBERED per
 * file (`markMarkdownDowngraded`) so the next mount opens in source mode
 * directly. The parse/serialize surface is the SAME extension set the
 * editing editor mounts (`createMarkdownGuardEditor` — single source of
 * truth in @polo-ai/ui/tiptap).
 */

import { createMarkdownGuardEditor } from '@polo-ai/ui/tiptap'

export type MarkdownGuardFailure =
  | { check: 'construct'; hits: string[] }
  | { check: 'unstable' }
  | { check: 'text-drift' }

export interface MarkdownGuardResult {
  ok: boolean
  /** ser(parse(src)) — the canonical form that seeds the WYSIWYG editor. */
  normalized: string
  failure: MarkdownGuardFailure | null
}

/* ------------------------------------------------------------------ */
/* Round trip through the editing editor's own node set                */
/* ------------------------------------------------------------------ */

interface GuardEditorSurface {
  commands: { setContent(content: string): unknown }
  storage: { markdown?: { getMarkdown?: () => string } }
  destroy(): void
}

let guardEditor: GuardEditorSurface | null = null

function guardSurface(): GuardEditorSurface {
  if (!guardEditor) {
    guardEditor = createMarkdownGuardEditor('') as unknown as GuardEditorSurface
  }
  return guardEditor
}

/** ser(parse(s)) through the editing editor's extensions (legacy engine). */
export function markdownRoundTrip(source: string): string {
  const editor = guardSurface()
  editor.commands.setContent(source)
  return editor.storage.markdown?.getMarkdown?.() ?? ''
}

/** Release the headless guard editor (test teardown). */
export function __disposeMarkdownGuardForTests(): void {
  guardEditor?.destroy()
  guardEditor = null
}

/* ------------------------------------------------------------------ */
/* Check 1: construct whitelist scan                                   */
/* ------------------------------------------------------------------ */

const HTML_TAG_RE = /<\/?[a-zA-Z][^>\n]*>|<!--|-->|<![a-zA-Z]/
const FOOTNOTE_RE = /\[\^[^\]\s]+\]/
const TABLE_ROW_RE = /^\s{0,3}\|.+\|\s*$/
const FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*\r?\n---[ \t]*(\r?\n|$)/

/**
 * Strip inline code spans (`…`) so scanning ignores code content; fenced
 * blocks are skipped line-wise before this runs.
 */
function stripInlineCode(line: string): string {
  return line.replace(/`[^`]*`/g, (match) => ' '.repeat(match.length))
}

/** The non-whitelisted constructs found OUTSIDE fenced/inline code. */
export function scanMarkdownConstructs(source: string): string[] {
  const hits: string[] = []
  const lines = source.split('\n')
  let fence: { char: string; length: number } | null = null
  lines.forEach((line, index) => {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (fence) {
      const marker = fenceMatch?.[1]
      if (marker && marker.charAt(0) === fence.char && marker.length >= fence.length) fence = null
      return
    }
    if (fenceMatch && fenceMatch[1]) {
      fence = { char: fenceMatch[1].charAt(0), length: fenceMatch[1].length }
      return
    }
    const bare = stripInlineCode(line)
    if (HTML_TAG_RE.test(bare)) hits.push(`html@L${index + 1}`)
    else if (FOOTNOTE_RE.test(bare)) hits.push(`footnote@L${index + 1}`)
    else if (TABLE_ROW_RE.test(line)) hits.push(`table@L${index + 1}`)
  })
  if (FRONTMATTER_RE.test(source)) hits.push('frontmatter@L1')
  return hits
}

/* ------------------------------------------------------------------ */
/* Check 3: visible-text reconciliation                                */
/* ------------------------------------------------------------------ */

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
}

/** Decode the entities the serializer emits so both sides tokenize alike. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (body.startsWith('#')) {
      const code = parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return HTML_ENTITIES[body] ?? match
  })
}

/** Word-ish tokens — the visible content a reader would miss if it vanished. */
function visibleTokens(text: string): string[] {
  return decodeEntities(text).match(/[\p{L}\p{N}]+/gu) ?? []
}

/**
 * Reference-style link syntax canonicalizes away (`[t][1]` + `[1]: url` →
 * `[t](url)`) — strip it from the SOURCE side so the reconciliation judges
 * content, not link-idiom rewriting. Definition lines vanish entirely; the
 * label id in `[text][id]` goes while `text` stays.
 */
function stripReferenceSyntax(source: string): string {
  const withoutDefs = source
    .split('\n')
    .map((line) => {
      const def = line.match(/^\s{0,3}\[[^\]]+\]:\s*(.*)$/)
      return def ? (def[1] ?? '') : line
    })
    .join('\n')
  return withoutDefs.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
}

/** Token multiset equality — order free, loss sensitive. */
export function visibleTextMatches(source: string, normalized: string): boolean {
  const a = visibleTokens(stripReferenceSyntax(source))
  const b = visibleTokens(normalized)
  if (a.length !== b.length) return false
  const bag = new Map<string, number>()
  for (const token of a) bag.set(token, (bag.get(token) ?? 0) + 1)
  for (const token of b) {
    const left = bag.get(token)
    if (!left) return false
    bag.set(token, left - 1)
  }
  return true
}

/* ------------------------------------------------------------------ */
/* The guard                                                           */
/* ------------------------------------------------------------------ */

/**
 * Run all three checks on `source`. Pure apart from the shared headless
 * editor. `normalized` is ALWAYS ser(parse(source)) — on failure the caller
 * stays in source mode and never needs it, on success it seeds the editor
 * AND rebases the registry baseline (未编辑不写回).
 */
export function runMarkdownGuard(source: string): MarkdownGuardResult {
  if (source.length === 0) return { ok: true, normalized: '', failure: null }

  const hits = scanMarkdownConstructs(source)
  if (hits.length > 0) return { ok: false, normalized: '', failure: { check: 'construct', hits } }

  let normalized: string
  try {
    normalized = markdownRoundTrip(source)
  } catch {
    return { ok: false, normalized: '', failure: { check: 'unstable' } }
  }
  // ser(parse(s1)) === s1 — the first pass is allowed to canonicalize; the
  // second must be a fixed point or the file would drift on every save.
  let second: string
  try {
    second = markdownRoundTrip(normalized)
  } catch {
    return { ok: false, normalized: '', failure: { check: 'unstable' } }
  }
  if (second !== normalized) return { ok: false, normalized: '', failure: { check: 'unstable' } }
  if (!visibleTextMatches(source, normalized)) return { ok: false, normalized: '', failure: { check: 'text-drift' } }
  return { ok: true, normalized, failure: null }
}

/* ------------------------------------------------------------------ */
/* Per-file downgrade memory                                           */
/* ------------------------------------------------------------------ */

/** Files the guard downgraded — module level, survives tab unmount/remount. */
const downgradedPaths = new Set<string>()

export function markMarkdownDowngraded(realPath: string): void {
  downgradedPaths.add(realPath)
}

export function isMarkdownDowngraded(realPath: string): boolean {
  return downgradedPaths.has(realPath)
}

/** Test isolation. */
export function __resetMarkdownDowngradesForTests(): void {
  downgradedPaths.clear()
}

/* ------------------------------------------------------------------ */
/* Selection helpers (mechanism 2 — line/col in SOURCE coordinates)    */
/* ------------------------------------------------------------------ */

/** 1-based { line, col } of a string offset (LF-normalized text). */
export function lineColFromOffset(text: string, offset: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(offset, text.length))
  const before = text.slice(0, clamped)
  const line = (before.match(/\n/g)?.length ?? 0) + 1
  const lastBreak = before.lastIndexOf('\n')
  return { line, col: clamped - lastBreak }
}
