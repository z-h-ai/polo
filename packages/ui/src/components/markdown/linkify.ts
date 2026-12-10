import LinkifyIt from 'linkify-it'

/**
 * Linkify - URL and file path detection for markdown preprocessing
 *
 * POO-304 (Spec D1): bare-text auto-detection is deliberately NARROW. Only
 * two families turn into links:
 *
 * 1. Paths that begin with `/` or `~/` (up to the first whitespace — Chinese
 *    and spaces inside the path are fine), and
 * 2. explicit `http(s)://` and `www.` URLs (`www.` gains a `https://` scheme).
 *
 * Bare filenames (`main.py`, `README.md`, `需求.md`) and bare domains
 * (`example.com`) are NOT links anymore. Bare paths ARE links when their LAST
 * segment carries a dot (复查修订 2026-12-09: `/tmp/a.md` yes, `/help` no) and
 * stop at CJK sentence punctuation. HTML tags are protected ranges — markup
 * is never linkified (复查 P1-1). Existing markdown links, code blocks and
 * titled links (`[t](url "title")`) are left untouched.
 */

const linkify = new LinkifyIt()
// Fuzzy detection is OFF: no bare domains, no bare emails, no bare IPs.
// Explicit schemes (https://, mailto:) are still recognized by linkify-it.
linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false })

/**
 * Bare-text path/URL regexes.
 *
 * Boundary: start of line, whitespace, or a left bracket-class character
 * (ASCII `(` `[` `{`, the full-width `（`, and the bold/italic `*`). `<` is
 * deliberately NOT a boundary (复查 P1-1: `</strong>` etc. are markup, and
 * tag ranges are protected wholesale below).
 * Body: never contains whitespace, `<`, `>`, backtick, quotes, `|` — or a
 * CJK sentence-punctuation run (复查修订 2026-12-09: `，。、；：！？（）…`
 * terminate a bare path, so Chinese prose glued to the tail is not swallowed).
 */
const BOUNDARY_SOURCE = '(?:^|[\\s(\\[{*（])'
const BODY_SOURCE = "[^\\s<>`\"'|，。、；：！？（）【】《》「」『』“”‘’…—]"
const PATH_REGEX = new RegExp(`(${BOUNDARY_SOURCE})((?:/|~/)${BODY_SOURCE}+)`, 'g')
const PATH_PRETEST_REGEX = new RegExp(`(?:^|[\\s(\\[{<*（])(?:/|~/)`, 'i')
const WWW_REGEX = new RegExp(`(${BOUNDARY_SOURCE})(www\\.${BODY_SOURCE}+)`, 'gi')
const WWW_PRETEST_REGEX = /(?:^|[\s(\[{<*（])www\./i

/**
 * Trailing characters that never belong to a bare path/URL: CJK and ASCII
 * sentence punctuation plus closing brackets/quotes (D1; the full-width `）`
 * added back per 复查 P2-1).
 */
const TRAILING_STRIP_RE = /[。，、；：！？.,;:!?)\]}”’»>）]$/

interface DetectedLink {
  type: 'url' | 'email' | 'file'
  text: string
  url: string
  start: number
  end: number
}

interface CodeRange {
  start: number
  end: number
}

/**
 * Trim the trailing punctuation/closing-bracket run from a detected path or
 * URL. A trailing `)` is only stripped when the text has unbalanced parens
 * (e.g. `(see https://example.com/x)` keeps the closing paren).
 */
function trimTrailing(raw: string): string {
  let text = raw
  while (text.length > 0) {
    if (text.endsWith(')')) {
      const opens = (text.match(/\(/g) ?? []).length
      const closes = (text.match(/\)/g) ?? []).length
      if (closes > opens) {
        text = text.slice(0, -1)
        continue
      }
      break
    }
    if (TRAILING_STRIP_RE.test(text)) {
      text = text.slice(0, -1)
      continue
    }
    break
  }
  return text
}

/**
 * Find all code block and inline code ranges in text
 * These ranges should be excluded from link detection
 */
function findCodeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = []

  // Find fenced code blocks (```...``` and, per 复查 P1-2, ~~~...~~~)
  const fencedRegex = /```[\s\S]*?```/g
  let match
  while ((match = fencedRegex.exec(text)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length })
  }
  const tildeFencedRegex = /~~~[\s\S]*?~~~/g
  while ((match = tildeFencedRegex.exec(text)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length })
  }

  // Find indented code blocks (CommonMark): consecutive lines indented 4+
  // spaces, opened at text start or after a blank line (an indented line
  // cannot interrupt a paragraph). Blank lines INSIDE a block keep it open.
  const lines = text.split('\n')
  let offset = 0
  let blockStart = -1
  let prevBlank = true
  for (const line of lines) {
    const isIndented = /^ {4,}\S/.test(line)
    if (blockStart !== -1 && (line.trim() === '' || isIndented)) {
      // Block continues through blanks and further indented lines.
    } else if (blockStart === -1 && isIndented && prevBlank) {
      blockStart = offset
    } else if (blockStart !== -1) {
      ranges.push({ start: blockStart, end: offset })
      blockStart = -1
    }
    prevBlank = line.trim() === ''
    offset += line.length + 1
  }
  if (blockStart !== -1) {
    ranges.push({ start: blockStart, end: offset - 1 })
  }

  // Find inline code (`...`)
  // But skip escaped backticks and code inside fenced blocks
  const inlineRegex = /(?<!`)`(?!`)([^`\n]+)`(?!`)/g
  while ((match = inlineRegex.exec(text)) !== null) {
    const pos = match.index
    // Check if this is inside a fenced block
    const insideFenced = ranges.some(r => pos >= r.start && pos < r.end)
    if (!insideFenced) {
      ranges.push({ start: pos, end: pos + match[0].length })
    }
  }

  return ranges
}

/**
 * Find inline HTML tag ranges (`<strong>`, `</strong>`, `<details …>`) —
 * 复查 P1-1: markup is never path text. Detection does not run inside a tag,
 * and `<` is no path boundary, so `</strong> 普通文本` stays untouched.
 */
function findHtmlTagRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = []
  const tagRegex = /<[^>]*>/g
  let match
  while ((match = tagRegex.exec(text)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length })
  }
  return ranges
}

/**
 * Check if a position is inside any code range
 */
function isInsideCode(pos: number, ranges: CodeRange[]): boolean {
  return ranges.some(r => pos >= r.start && pos < r.end)
}

/**
 * Find all markdown link ranges in text: both [text](...) and [text][ref] patterns.
 * Returns ranges covering the entire link syntax so any URL detected within
 * these spans is skipped by preprocessLinks() — preventing nested/broken links.
 */
function findMarkdownLinkRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = []

  // Match [text](url) — inline links
  const inlineLinkRegex = /\[(?:[^\[\]]|\\\[|\\\])*\]\([^)]*\)/g
  let match
  while ((match = inlineLinkRegex.exec(text)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length })
  }

  // Match [text][ref] — reference links
  const refLinkRegex = /\[(?:[^\[\]]|\\\[|\\\])*\]\[[^\]]*\]/g
  while ((match = refLinkRegex.exec(text)) !== null) {
    // Avoid duplicates with inline links that already matched
    const r = { start: match.index, end: match.index + match[0].length }
    const alreadyCovered = ranges.some(existing => rangesOverlap(existing, r))
    if (!alreadyCovered) {
      ranges.push(r)
    }
  }

  return ranges
}

/**
 * Check if a position falls inside any markdown link range
 */
function isInsideMarkdownLink(pos: number, ranges: CodeRange[]): boolean {
  return ranges.some(r => pos >= r.start && pos < r.end)
}

/**
 * Check if ranges overlap
 */
function rangesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end
}

/**
 * Detect `/` and `~/` paths in bare text. A path runs from its `/` or `~/`
 * prefix to the first whitespace or CJK sentence punctuation; trailing
 * punctuation and bold/italic markers are trimmed. Per the 复查修订
 * (2026-12-09) the LAST segment must contain a dot — bare prefixes without a
 * filename (`/help`, `/api/v1/users`, `/dev/null`, `/^\d+$/`) stay prose.
 */
function detectPaths(text: string): DetectedLink[] {
  const links: DetectedLink[] = []
  PATH_REGEX.lastIndex = 0
  let match
  while ((match = PATH_REGEX.exec(text)) !== null) {
    const boundary = match[1] ?? ''
    const rawPath = match[2] ?? ''
    const path = trimTrailing(rawPath).replace(/\*+$/, '')
    if (!path) continue
    // Deterministic gate: a bare path is only a FILE candidate when its last
    // segment carries a dot (an extension, version, or dotted name).
    const lastSlash = path.lastIndexOf('/')
    const lastSegment = lastSlash === -1 ? path : path.slice(lastSlash + 1)
    if (!lastSegment.includes('.')) continue
    // The boundary character is not part of the path.
    const start = match.index + boundary.length
    const end = start + path.length
    links.push({
      type: 'file',
      text: path,
      url: path, // File paths are passed as-is to onFileClick handler
      start,
      end,
    })
    // Continue scanning after the match (zero-length safety).
    PATH_REGEX.lastIndex = end > match.index ? end : match.index + 1
  }
  return links
}

/**
 * Detect `www.` URLs in bare text and give them an `https://` scheme.
 * Matching is case-insensitive (基线行为: `WWW.EXAMPLE.COM` is a link too);
 * trailing bold/italic markers are stripped (D1: keep the tail-`*` strip).
 */
function detectWwwUrls(text: string): DetectedLink[] {
  const links: DetectedLink[] = []
  WWW_REGEX.lastIndex = 0
  let match
  while ((match = WWW_REGEX.exec(text)) !== null) {
    const boundary = match[1] ?? ''
    const rawUrl = match[2] ?? ''
    const urlText = trimTrailing(rawUrl).replace(/\*+$/, '')
    if (!urlText || !/^www\.[^\s./]/i.test(urlText)) continue
    const start = match.index + boundary.length
    const end = start + urlText.length
    links.push({
      type: 'url',
      text: urlText,
      url: `https://${urlText}`,
      start,
      end,
    })
    WWW_REGEX.lastIndex = end > match.index ? end : match.index + 1
  }
  return links
}

/**
 * Detect all links (explicit URLs, bare paths) in text
 */
export function detectLinks(text: string): DetectedLink[] {
  const links: DetectedLink[] = []

  // 1. Explicit-scheme URLs with linkify-it (http(s)://, mailto:, …).
  const urlMatches = linkify.match(text) || []
  // linkify-it doesn't strip trailing asterisks from bold/italic markdown,
  // which causes broken links when URLs are wrapped like **url** or *url*
  // Note: _ and ~ are valid URL chars so we only strip *
  const trailingMarkdownRe = /\*+$/
  for (const match of urlMatches) {
    let matchText = match.text
    let matchUrl = match.url
    let matchEnd = match.lastIndex

    const stripped = matchText.replace(trailingMarkdownRe, '')
    if (stripped !== matchText) {
      const diff = matchText.length - stripped.length
      matchText = stripped
      matchUrl = matchUrl.replace(trailingMarkdownRe, '')
      matchEnd -= diff
    }

    links.push({
      type: match.schema === 'mailto:' ? 'email' : 'url',
      text: matchText,
      url: matchUrl,
      start: match.index,
      end: matchEnd
    })
  }

  // 2. Bare `/`- and `~/`-paths (D1) — URLs take precedence on overlap.
  const pathMatches = detectPaths(text)
  for (const path of pathMatches) {
    const overlapsUrl = links.some(link => rangesOverlap(path, link))
    if (overlapsUrl) continue
    links.push(path)
  }

  // 3. Bare `www.` URLs (D1) — explicit URLs and paths take precedence.
  const wwwMatches = detectWwwUrls(text)
  for (const www of wwwMatches) {
    const overlaps = links.some(link => rangesOverlap(www, link))
    if (overlaps) continue
    links.push(www)
  }

  // Sort by position
  return links.sort((a, b) => a.start - b.start)
}

/**
 * Detect placeholder/fabricated URLs that the AI generated without knowing the real URL.
 * These are URLs like `https://github.com/...` or `https://example.com/...`
 * that should be stripped back to inline code instead of rendered as links.
 */
const PLACEHOLDER_URL_PATTERN = /\/\.\.\.(?:[)/\s#?]|$)/

/**
 * Check if a URL looks like a placeholder/fabricated URL.
 * Returns true for URLs containing path segments like `/...`
 */
export function isPlaceholderUrl(url: string): boolean {
  return PLACEHOLDER_URL_PATTERN.test(url)
}

/**
 * Strip markdown links with placeholder URLs back to plain text.
 * Converts `[text](https://github.com/...)` → `text`
 * Respects code blocks — links inside fenced or inline code are not touched.
 */
function stripPlaceholderLinks(text: string): string {
  const codeRanges = findCodeRanges(text)
  // Match markdown links [text](url) where url contains placeholder patterns
  return text.replace(
    /\[([^\[\]]*)\]\(([^)]*)\)/g,
    (fullMatch, linkText: string, url: string, offset: number) => {
      // Don't modify links inside code blocks
      if (isInsideCode(offset, codeRanges)) return fullMatch

      if (isPlaceholderUrl(url)) {
        // Strip the link, keep just the display text as plain text
        if (!linkText.trim()) return fullMatch
        return linkText
      }
      return fullMatch
    }
  )
}

/**
 * POO-304 (D1) tolerance: an assistant that writes a spaced path WITHOUT the
 * contract's angle brackets (`[需求 v2.md](/a b/c.md)`) still renders and
 * opens correctly — the display-time rewrite wraps the target in `<>`
 * (`[需求 v2.md](</a b/c.md>)`). Stored messages are never rewritten; this
 * only shapes what markdown sees. Code blocks and already-wrapped/quoted
 * targets are left alone.
 *
 * 复查 P1-2: a target ending in a quoted string is a CommonMark TITLE —
 * `[文档](https://example.com "标题")`. The rewrite would fold the title into
 * the URL (`new URL` throws, the link dies), so titled targets — links and
 * images alike — are handed to CommonMark untouched (it parses them
 * natively, spaced path destination included).
 */
function wrapSpacedLinkTargets(text: string): string {
  const codeRanges = findCodeRanges(text)
  const htmlRanges = findHtmlTagRanges(text)
  const protectedRanges = [...codeRanges, ...htmlRanges]
  return text.replace(
    /\[([^\[\]]*)\]\(([^)\s][^)]*)\)/g,
    (fullMatch, linkText: string, target: string, offset: number) => {
      if (isInsideCode(offset, protectedRanges)) return fullMatch
      if (!/\s/.test(target)) return fullMatch
      const trimmedTarget = target.trim()
      if (!trimmedTarget) return fullMatch
      if (
        trimmedTarget.startsWith('<') ||
        trimmedTarget.startsWith('"') ||
        trimmedTarget.startsWith("'")
      ) {
        return fullMatch
      }
      // A trailing quoted string is a TITLE (`[t](url "title")`) — never
      // rewritten (复查 P1-2).
      if (/\s(?:"[^"]*"|'[^']*')$/.test(trimmedTarget)) return fullMatch
      return `[${linkText}](<${trimmedTarget}>)`
    }
  )
}

function looksLinkable(text: string): boolean {
  return linkify.pretest(text) || PATH_PRETEST_REGEX.test(text) || WWW_PRETEST_REGEX.test(text)
}

/**
 * Preprocess text to convert raw URLs and file paths into markdown links
 * Skips code blocks, HTML tags, and already-linked content
 */
export function preprocessLinks(text: string): string {
  // First pass: strip markdown links with placeholder/fabricated URLs
  // (e.g., AI-generated `[commit](https://github.com/...)` → `\`commit\``)
  text = stripPlaceholderLinks(text)

  // D1 tolerance: wrap spaced link targets in angle brackets (display only).
  text = wrapSpacedLinkTargets(text)

  // Quick check - if no potential links, return early
  if (!looksLinkable(text)) {
    return text
  }

  const codeRanges = findCodeRanges(text)
  const htmlRanges = findHtmlTagRanges(text)
  const protectedRanges = [...codeRanges, ...htmlRanges]
  const markdownLinkRanges = findMarkdownLinkRanges(text)
  const links = detectLinks(text)

  if (links.length === 0) return text

  // Build result, converting raw links to markdown links
  let result = ''
  let lastIndex = 0

  for (const link of links) {
    // Skip if inside a code block or an HTML tag (复查 P1-1)
    if (isInsideCode(link.start, protectedRanges)) continue

    // Skip if inside an existing markdown link (text or href portion)
    if (isInsideMarkdownLink(link.start, markdownLinkRanges)) continue

    // Add text before this link
    result += text.slice(lastIndex, link.start)

    // Convert to markdown link
    result += `[${link.text}](${link.url})`

    lastIndex = link.end
  }

  // Add remaining text
  result += text.slice(lastIndex)

  return result
}

/**
 * Test if text contains any detectable links
 * Useful for optimization - skip preprocessing if no links present
 */
export function hasLinks(text: string): boolean {
  return looksLinkable(text)
}
