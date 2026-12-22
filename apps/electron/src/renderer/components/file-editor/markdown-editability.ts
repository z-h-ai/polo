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

/**
 * P2: HTML detection WITHOUT the ordinary-text false positives
 * (`Map<String, Int>`, autolinks like `<https://…>`): a bare tag token only
 * counts when its NAME is a known HTML tag, or when the same non-code source
 * carries a PAIRED closing tag (`<foo>…</foo>` — an arbitrary-name HTML
 * fragment). Comments and doctypes stay hits.
 */
const FOOTNOTE_RE = /\[\^[^\]\s]+\]/
const TABLE_ROW_RE = /^\s{0,3}\|.+\|\s*$/
const FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*\r?\n---[ \t]*(\r?\n|$)/
const KNOWN_HTML_TAG_NAMES = new Set([
  'a', 'abbr', 'acronym', 'address', 'applet', 'area', 'article', 'aside', 'audio', 'b', 'base',
  'basefont', 'bdi', 'bdo', 'big', 'blockquote', 'body', 'br', 'button', 'canvas', 'caption',
  'center', 'cite', 'code', 'col', 'colgroup', 'data', 'datalist', 'dd', 'del', 'details', 'dfn',
  'dialog', 'dir', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset', 'figcaption', 'figure', 'font',
  'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header',
  'hgroup', 'hr', 'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li',
  'link', 'main', 'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noframes', 'noscript', 'object',
  'ol', 'optgroup', 'option', 'output', 'p', 'param', 'picture', 'pre', 'progress', 'q', 'rp',
  'rt', 'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'slot', 'small', 'source',
  'span', 'strike', 'strong', 'style', 'sub', 'summary', 'sup', 'svg', 'table', 'tbody', 'td',
  'template', 'textarea', 'tfoot', 'th', 'thead', 'time', 'title', 'tr', 'track', 'tt', 'u', 'ul',
  'var', 'video', 'wbr',
])
/** `<tag …>` / `</tag>` / `<tag/>` tokens — the name is captured for the pair check. */
const HTML_TAG_TOKEN_RE = /<(\/)?([a-zA-Z][a-zA-Z0-9]*)(?:\s?[^<>]*)?>|<!--|-->|<!DOCTYPE/gi

interface BareLine {
  text: string
  index: number
}

/** Line indexes carrying an HTML construct (known tag, paired arbitrary
 * fragment, comment or doctype). */
function scanHtmlHitIndexes(bareLines: BareLine[]): Set<number> {
  const hits = new Set<number>()
  const openNames = new Set<string>()
  const closeNames = new Set<string>()
  for (const { text, index } of bareLines) {
    for (const match of text.matchAll(HTML_TAG_TOKEN_RE)) {
      const token = match[0].toUpperCase()
      if (token.startsWith('<!--') || token === '-->' || token.startsWith('<!DOCTYPE')) {
        hits.add(index)
        continue
      }
      const name = match[2]!.toLowerCase()
      if (KNOWN_HTML_TAG_NAMES.has(name)) {
        hits.add(index)
        continue
      }
      (match[1] === '/' ? closeNames : openNames).add(name)
    }
  }
  // Arbitrary-name fragments pair up (`<foo>…</foo>`) — an unpaired stray
  // like `Map<String, Int>` or an autolink `<https://…>` stays prose.
  if (openNames.size > 0) {
    for (const { text, index } of bareLines) {
      if (hits.has(index)) continue
      for (const name of openNames) {
        if (closeNames.has(name) && new RegExp(`<${name}(?:\\s[^<>]*)?>`, 'i').test(text)) {
          hits.add(index)
          break
        }
      }
    }
  }
  return hits
}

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
  const bareLines: BareLine[] = []
  const footnoteLines: number[] = []
  const tableLines: number[] = []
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
    bareLines.push({ text: bare, index })
    if (FOOTNOTE_RE.test(bare)) footnoteLines.push(index)
    else if (TABLE_ROW_RE.test(line)) tableLines.push(index)
  })
  const htmlHitIndexes = scanHtmlHitIndexes(bareLines)
  for (const index of htmlHitIndexes) hits.push(`html@L${index + 1}`)
  // Preserve the original priority chain: a line reported as html is not
  // re-reported as footnote/table.
  for (const index of footnoteLines) {
    if (!htmlHitIndexes.has(index)) hits.push(`footnote@L${index + 1}`)
  }
  for (const index of tableLines) {
    if (!htmlHitIndexes.has(index)) hits.push(`table@L${index + 1}`)
  }
  if (FRONTMATTER_RE.test(source)) hits.push('frontmatter@L1')
  return hits.sort((a, b) => {
    const lineA = Number(a.match(/L(\d+)/)?.[1] ?? 0)
    const lineB = Number(b.match(/L(\d+)/)?.[1] ?? 0)
    return lineA - lineB
  })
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
