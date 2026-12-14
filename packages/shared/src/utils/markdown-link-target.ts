/**
 * POO-304 (D1) — deterministic classification of chat markdown link targets.
 *
 * The conversation file-link contract (Spec §一):
 * - local files are written as absolute paths as-is (angle brackets when the
 *   path contains spaces);
 * - project files are written as `polo-file://project/<assetId>?v=<version>`;
 * - fact entries are written as `polo-file://entry/<entryId>?v=<version>`.
 *
 * Classification happens ONLY at display/click time — stored messages are
 * never rewritten (Spec 规则 01). The seven steps below run in order; the
 * first match wins:
 *
 *   ① `polo-file://project|entry/<id>` (with optional `?v=`)
 *   ② `file://` (existing `resolveFileUrlPath` semantics incl. `/C:/` → `C:/`)
 *   ③ starts with `/`, `~/`, `./`, `../`, a drive letter (`C:\`, `C:/`) or `\\`
 *   ④ no scheme header and not starting with `#` → file resolved relative to
 *      the session directory (the catch-all for legacy messages and
 *      off-contract output)
 *   ⑤ `http://` / `https://`
 *   ⑥ any other scheme: only `mailto:`, `tel:` and the registered internal
 *      deep link `poloai:` stay external opens — every UNREGISTERED scheme
 *      (`foo:`, `unknown-app:` …) renders as plain text (复查修订 2026-12-09,
 *      the FP-05 reading of D1⑥: a typo'd or hostile scheme must never reach
 *      an OS handler)
 *   ⑦ `#…` anchors and anything unparsable → none (render as plain text,
 *      never an error)
 */

import { classifyExternalUrl } from './url-safety.ts'

/** The classified target of one markdown link. */
export type MarkdownLinkTarget =
  | { kind: 'file'; path: string; relativeToSession: boolean; raw?: string }
  | { kind: 'project-file'; assetId: string; version: string | null }
  | { kind: 'fact-entry'; entryId: string; version: string | null }
  | { kind: 'url'; url: string }
  | { kind: 'external'; url: string }
  | { kind: 'none' }

/** The reference kinds that use the `polo-file://` scheme (Spec: only these two). */
export type PoloFileLinkKind = 'project-file' | 'fact-entry'

/**
 * Scheme header detection. Real drive-letter paths (`C:\Users`, `C:/Users`)
 * never reach this check — step ③ excludes them first (the drive test requires
 * a `/` or `\` after the colon). A bare `letter:token` form that is NOT a
 * drive path (`c:foo`) DOES match this regex and flows to steps ⑤–⑦, where it
 * ends as `none` (plain text) — never an external open.
 */
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/

const POLO_FILE_RE = /^polo-file:\/\/(project|entry)\/([^\s?#]+)(?:\?|#|$)/i

/**
 * `encodeURIComponent` leaves `! ( ) * '` unencoded; the conservative
 * conversation-contract encoding adds those five on top (D1/D7). Also used by
 * `buildPoloFileLink` because `PcAssetIdSchema` only guarantees non-blank —
 * ids are not guaranteed URL-safe.
 */
function encodePoloFileId(value: string): string {
  return encodeURIComponent(value).replace(/[()!*']/g, (ch) => {
    switch (ch) {
      case '!': return '%21'
      case '(': return '%28'
      case ')': return '%29'
      case '*': return '%2A'
      case "'": return '%27'
      default: return ch
    }
  })
}

/**
 * Decode one id path segment. Ids are stored raw; encoding only exists to
 * keep them unambiguous inside the URL, so a decode failure falls back to the
 * raw text instead of rejecting the link.
 */
function decodePoloFileId(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Build a `polo-file://` link for the conversation contract (D7). The version
 * segment is appended as `?v=` when provided (numbers from the tool layer are
 * stringified). Ids are percent-encoded (plus `( ) ! * '`).
 */
export function buildPoloFileLink(
  kind: PoloFileLinkKind,
  id: string,
  version?: number | string | null,
): string {
  const segment = kind === 'project-file' ? 'project' : 'entry'
  const encodedId = encodePoloFileId(id)
  if (version === undefined || version === null || `${version}` === '') {
    return `polo-file://${segment}/${encodedId}`
  }
  return `polo-file://${segment}/${encodedId}?v=${encodePoloFileId(`${version}`)}`
}

/**
 * Shape check for a DECODED `polo-file://` id: ids are single path segments —
 * non-empty, no `/`, never a `..` traversal (复查 P3: `..%2F..%2Fetc` decodes
 * to `../../etc`; downstream consumers must never see a usable filesystem
 * escape through a reference id).
 */
function isValidPoloFileId(id: string): boolean {
  return id.length > 0 && !id.includes('/') && !id.includes('..')
}

/**
 * Parse a `polo-file://project|entry/…` target. Returns null for anything
 * else — including `polo-file://` without an id and ids that decode to an
 * invalid shape (`../../etc`) — so the target falls through to `none`.
 */
export function parsePoloFileLink(target: string): Extract<MarkdownLinkTarget, { kind: PoloFileLinkKind }> | null {
  const match = POLO_FILE_RE.exec(target)
  if (!match) return null
  const id = decodePoloFileId(match[2] ?? '')
  if (!isValidPoloFileId(id)) return null
  const version = readPoloFileVersion(target)
  if (match[1] === 'entry') {
    return { kind: 'fact-entry', entryId: id, version }
  }
  return { kind: 'project-file', assetId: id, version }
}

/** Read the `?v=` query value of a `polo-file://` target (null when absent). */
function readPoloFileVersion(target: string): string | null {
  const queryIndex = target.indexOf('?')
  if (queryIndex === -1) return null
  const query = target.slice(queryIndex + 1).replace(/#.*$/, '')
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=')
    if (eq === -1) continue
    if (pair.slice(0, eq) !== 'v') continue
    const raw = pair.slice(eq + 1)
    if (!raw) return null
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  return null
}

function normalizeFileUrlPath(path: string): string {
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path
}

/** `file://` → local filesystem path (moved from ui/link-target.ts verbatim). */
export function resolveFileUrlPath(target: string): string | null {
  if (!/^file:/i.test(target)) return null

  try {
    const parsed = new URL(target)
    if (parsed.protocol !== 'file:') return null

    const pathname = decodeURIComponent(parsed.pathname || '')
    if (!pathname && !parsed.hostname) return null

    if (parsed.hostname) {
      const hostname = decodeURIComponent(parsed.hostname)
      return normalizeFileUrlPath(`//${hostname}${pathname}`)
    }

    return normalizeFileUrlPath(pathname)
  } catch {
    return null
  }
}

/**
 * Strip a trailing `#fragment` from a FILE target (steps ②③④) — the fragment
 * is display metadata, never part of the path. `#` only starts a fragment
 * after the path proper has begun, so a leading `#anchor` is untouched.
 * Trailing whitespace left behind by the cut is removed with it
 * (复查 P3: `</tmp/计划 #2.md>` must not keep a dangling space).
 */
function stripFileFragment(target: string): string {
  const hashIndex = target.indexOf('#', 1)
  if (hashIndex === -1) return target
  return target.slice(0, hashIndex).trimEnd()
}

/**
 * Trim the wrapping angle brackets some writers use (`<https://…>`,
 * `</a b/c.md>`). Only a matched pair at both ends is removed.
 */
function unwrapAngleBrackets(value: string): string {
  if (value.length >= 2 && value.startsWith('<') && value.endsWith('>')) {
    return value.slice(1, -1)
  }
  return value
}

const DRIVE_LETTER_RE = /^[A-Za-z]:[/\\]/
const RELATIVE_PREFIX_RE = /^\.\.?(?:[/\\]|$)/

/**
 * Decode one path segment. A segment whose percent sequences are all legal
 * decodes (`%20` → space, `%E7…` → the UTF-8 character); a segment that throws
 * `URIError` (an illegal sequence like `100%.md`) is kept as-is — POO-366.
 */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * POO-366 — percent-decode a FILE link target one pass.
 *
 * react-markdown (remark-rehype) percent-encodes non-ASCII characters, spaces
 * and `%` inside `<a href>`, so steps ③④ receive an ENCODED spelling and must
 * decode it before the path reaches the filesystem. The decode walks `/` and
 * `\` segment by segment — a `URIError` in one segment (an illegal `%`
 * sequence, e.g. a literal `100%.md`) leaves THAT segment untouched and never
 * poisons the rest of the path. The whole string decodes exactly once, never
 * recursively (`%25E7` → `%E7`, not `策`) — a name that really contains `%XX`
 * text stays reachable, and steps ①② keep their own existing single decode.
 */
export function decodeFileLinkTarget(raw: string): string {
  let out = ''
  let segmentStart = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '/' || ch === '\\') {
      if (i > segmentStart) out += decodePathSegment(raw.slice(segmentStart, i))
      out += ch
      segmentStart = i + 1
    }
  }
  if (segmentStart < raw.length) out += decodePathSegment(raw.slice(segmentStart))
  return out
}

/**
 * Classify one markdown link target (the seven-step D1 order). Input is
 * trimmed and unwrapped from angle brackets first; whitespace inside the
 * target is preserved (a `[text](/a b/c.md)` link keeps its spaces).
 */
export function classifyMarkdownLinkTarget(target: string): MarkdownLinkTarget {
  const trimmed = unwrapAngleBrackets(target.trim())
  if (!trimmed) return { kind: 'none' }

  // ① polo-file://project|entry/<id> — a reference, not a filesystem path.
  const polo = parsePoloFileLink(trimmed)
  if (polo) return polo
  // A `polo-file:` target that does not parse (missing id, invalid id shape,
  // or a `//`-less form like `polo-file:/project/x`) is not a usable
  // reference and must not leak out as an external open — the guard catches
  // the scheme WITH or WITHOUT the `//` (复查 P2-2: the legacy mapping would
  // otherwise hand `polo-file:/project/x` to shell.openExternal).
  if (/^polo-file:/i.test(trimmed)) return { kind: 'none' }

  // ② file:// URLs keep the existing normalization (/C:/ → C:/).
  if (/^file:/i.test(trimmed)) {
    const path = resolveFileUrlPath(trimmed)
    if (path !== null) {
      return { kind: 'file', path: stripFileFragment(path), relativeToSession: false }
    }
    // A malformed file:// URL is not openable and not external either.
    return { kind: 'none' }
  }

  // ③ Absolute / home / explicit-relative / Windows path forms.
  const startsWithSlash = trimmed.startsWith('/')
  const startsWithHome = trimmed.startsWith('~/')
  const startsWithDrive = DRIVE_LETTER_RE.test(trimmed)
  const startsWithUnc = trimmed.startsWith('\\\\')
  const startsWithExplicitRelative = RELATIVE_PREFIX_RE.test(trimmed)
  if (startsWithSlash || startsWithHome || startsWithDrive || startsWithUnc || startsWithExplicitRelative) {
    // POO-366: the fragment cut runs on the RAW spelling first — a `%23`
    // decodes only afterwards, so it can never be mistaken for a fragment —
    // then the percent-encoded segments (non-ASCII, spaces, `%`) decode. The
    // undecoded spelling rides along as `raw` so the open chain can retry it
    // when the decoded name is missing on disk (a name that really contains
    // `%XX` text).
    const rawPath = stripFileFragment(trimmed)
    return {
      kind: 'file',
      path: decodeFileLinkTarget(rawPath),
      relativeToSession: startsWithExplicitRelative,
      raw: rawPath,
    }
  }

  // ⑦ (early) `#…` anchors render as plain text — never an error.
  if (trimmed.startsWith('#')) return { kind: 'none' }

  // ④ No scheme header → a session-relative file path (catch-all for legacy
  //    messages and off-contract output, e.g. `docs/brief.docx`).
  if (!SCHEME_RE.test(trimmed)) {
    // POO-366: same decode as step ③ — the encoded spelling react-markdown
    // hands over (`data/md_1219_%E7%AD%96%E5%88%92.md`) must reach the
    // filesystem as the original name; `raw` carries the undecoded spelling
    // for the Main-side retry (see step ③).
    const rawPath = stripFileFragment(trimmed)
    return { kind: 'file', path: decodeFileLinkTarget(rawPath), relativeToSession: true, raw: rawPath }
  }

  // ⑤ http(s)://
  let parsed: URL | null = null
  try {
    parsed = new URL(trimmed)
  } catch {
    parsed = null
  }
  if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return { kind: 'url', url: trimmed }
  }

  // ⑥ Other schemes. The external-open allowlist is CLOSED (复查修订
  //    2026-12-09, FP-05 口径): only `mailto:` and `tel:` may reach an OS
  //    handler, plus the app's registered internal deep link `poloai:`.
  //    Every unregistered scheme (`foo:bar`, `obsidian:` …) renders as plain
  //    text — never clickable, never an error toast.
  const classification = classifyExternalUrl(trimmed)
  if (classification.kind === 'dangerous') return { kind: 'none' }
  if (classification.kind === 'internal-deeplink') return { kind: 'external', url: trimmed }
  if (/^(mailto|tel):/i.test(trimmed)) return { kind: 'external', url: trimmed }
  return { kind: 'none' }
}
