/**
 * POO-265 U8 — the `polo-file:` protocol and the file-tab session policy
 * (Plan decision F, "本地 HTML").
 *
 * Layered defenses, outermost first (every layer has its own unit tests in
 * `browser-file-protocol.test.ts`):
 *
 *  1. CSP — the handler stamps every document-class response (html / xhtml /
 *     svg / xml) with the full policy; remote subresources are only allowed
 *     from the trusted CDN host allowlist, everything remote (connect, forms,
 *     workers, frames, objects) is denied at the engine level.
 *  2. `will-frame-navigate` — a file tab never leaves its first document:
 *     main-frame navigations are always denied, sub-frames only navigate to
 *     `polo-file:` targets inside the tab's own subtree and only when the
 *     initiator is itself local (`polo-file:` / `about:srcdoc` /
 *     `about:blank`). (Attached per tab by `BrowserPaneManager.createFileTab`.)
 *  3. `webRequest.onBeforeRequest` — the per-TAB subtree enforcement. The
 *     protocol handler cannot see the initiator (P3: no initiator fields),
 *     so "stays inside this tab's directory" is enforced here per
 *     `webContentsId`; remote subresources are limited to the four CSP
 *     resource classes and the same allowlist, per redirect hop.
 *  4. The protocol handler is the last line of defense: host must be
 *     `local`, the file must exist, the path must survive `fs.realpathSync`,
 *     fall inside ANY registered subtree and NOT match the sensitive-file
 *     list (server-core's shared list plus the file-tab additions below).
 *     Anything else is refused (403 out-of-bounds / sensitive with a log,
 *     404 missing).
 *
 * The scheme itself is registered globally before app ready
 * (`registerPoloFileScheme`, precedent `thumbnail-protocol.ts`); the handler
 * is installed per session on `session.fromPartition('browser-file-tab')`
 * only — other sessions cannot reach it (P3 F1).
 *
 * This module must NOT import `browser-pane-manager` — both
 * `webview-security` (the guard opening) and the pane manager import it.
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, normalize } from 'node:path'
import * as electron from 'electron'
import { mainLog } from './logger'
import { isPathWithinDirs, SENSITIVE_PATH_PATTERNS } from '@polo-ai/server-core/handlers'

// ---------------------------------------------------------------------------
// Constants (Plan decision F)
// ---------------------------------------------------------------------------

export const POLO_FILE_SCHEME = 'polo-file'

/** `polo-file://local/<absolute path, segment-encoded>` — the only host (P5 S14). */
export const POLO_FILE_HOST = 'local'

/**
 * The file-tab session partition. Deliberately WITHOUT the `persist:` prefix
 * (Plan decision F): storage only lives for the process lifetime, by design.
 */
export const FILE_TAB_SESSION_PARTITION = 'browser-file-tab'

/**
 * Trusted CDN host allowlist — ONE constant (Plan decision F). https, exact
 * hosts, no wildcards; CSP and the `webRequest` filter are both generated
 * from it. Widening or narrowing the list only ever changes this one place;
 * there is no setting and no environment override (the runtime must not be
 * able to loosen it). Supply-chain risk of the four open platforms
 * (jsDelivr / esm.run / unpkg / esm.sh) is tracked separately (POO-274) —
 * deliberately no extra confirmation, prompt or generation-side restriction
 * here (user decision 2026-12-04, "先宽松一点").
 */
export const TRUSTED_CDN_ORIGINS: readonly string[] = [
  'https://cdnjs.cloudflare.com',
  'https://code.jquery.com',
  'https://ajax.googleapis.com',
  'https://cdn.plot.ly',
  'https://cdn.tailwindcss.com',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://cdn.jsdelivr.net',
  'https://esm.run',
  'https://unpkg.com',
  'https://esm.sh',
]

/**
 * Validate an allowlist the same way no matter where it came from (Plan
 * decision F: the install function takes the list as a parameter, defaults
 * to the constant, and validates the input exactly like the constant —
 * otherwise a test double would silently neuter the validation). https,
 * exact host, no wildcard, no path/query/fragment. Returns the deduplicated
 * sorted list; throws on any violation.
 */
export function normalizeTrustedCdnOrigins(list: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const entry of list) {
    let parsed: URL
    try {
      parsed = new URL(entry)
    } catch {
      throw new Error(`[browser-file-protocol] TRUSTED_CDN_ORIGINS entry is not a valid URL: "${entry}"`)
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`[browser-file-protocol] TRUSTED_CDN_ORIGINS entries must be https origins: "${entry}"`)
    }
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      throw new Error(`[browser-file-protocol] TRUSTED_CDN_ORIGINS entries must not carry a path: "${entry}"`)
    }
    if (parsed.search || parsed.hash || parsed.username || parsed.password || parsed.port) {
      throw new Error(`[browser-file-protocol] TRUSTED_CDN_ORIGINS entries must be bare exact-host origins: "${entry}"`)
    }
    if (parsed.hostname.includes('*') || parsed.hostname.includes('?')) {
      throw new Error(`[browser-file-protocol] TRUSTED_CDN_ORIGINS entries must not contain wildcards: "${entry}"`)
    }
    seen.add(`${parsed.protocol}//${parsed.hostname}`)
  }
  return [...seen].sort()
}

/**
 * The full CSP for document-class `polo-file:` responses (Plan decision F,
 * verbatim template). `<CDN>` = the trusted origins expanded as https host
 * sources. `secure` is deliberately not set on the scheme (avoid turning
 * local documents into secure contexts and changing mixed-content behavior
 * for http subresources); `corsEnabled: false` does NOT stop same-session
 * cross-origin fetches (P3 F6) — the boundary lives in `connect-src` and the
 * webRequest filter, not there.
 */
export function buildFileTabCsp(trustedOrigins: readonly string[]): string {
  const cdn = trustedOrigins.join(' ')
  return (
    `default-src polo-file: data: blob:; `
    + `script-src polo-file: 'unsafe-inline' ${cdn}; `
    + `style-src polo-file: 'unsafe-inline' ${cdn}; `
    + `img-src polo-file: data: blob: ${cdn}; `
    + `font-src polo-file: data: ${cdn}; `
    + `connect-src polo-file:; `
    + `worker-src polo-file: blob:; `
    + `frame-src polo-file:; `
    + `object-src 'none'; `
    + `base-uri 'none'; `
    + `form-action 'none'`
  )
}

/** The production CSP string, built from the shipped constant. */
export const FILE_TAB_CSP = buildFileTabCsp(normalizeTrustedCdnOrigins(TRUSTED_CDN_ORIGINS))

/**
 * Content types that get the CSP stamp: every document-class response
 * (Plan decision F: html / xhtml / svg / xml — svg loads as a top-level
 * document too, P3 supplement S4).
 */
const DOCUMENT_CSP_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml'])

/** True when opening this path yields a browser-rendered document (a file tab on `polo-file:`); everything else uses the built-in viewer (Spec D9). */
export function isBrowserRenderablePath(path: string): boolean {
  const ext = extname(path).toLowerCase()
  return DOCUMENT_CSP_EXTENSIONS.has(ext)
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xhtml': 'application/xhtml+xml',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.map': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
}

function contentTypeForPath(path: string): string {
  return MIME_BY_EXTENSION[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

// ---------------------------------------------------------------------------
// URL shape (Plan decision F / P3 F10 / P5 S14)
// ---------------------------------------------------------------------------

/**
 * Encode an absolute path into the `polo-file://local/…` URL shape: every
 * path segment percent-encoded (drive-letter colons on Windows stay literal
 * so the documented `polo-file://local/C:/Users/…` shape holds).
 */
export function buildPoloFileUrl(absolutePath: string): string {
  // Drive-letter paths ("C:/…") are absolute even when the current host is
  // POSIX (resolvePoloFileUrlPath reconstructs them symmetrically).
  const drivePath = /^[A-Za-z]:[\\/]/.test(absolutePath)
  if (!isAbsolute(absolutePath) && !drivePath) {
    throw new Error(`[browser-file-protocol] buildPoloFileUrl requires an absolute path: "${absolutePath}"`)
  }
  const segments = absolutePath.split(/[\\/]/).filter((segment) => segment.length > 0)
  const encoded = segments.map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
  // `polo-file://local/<encoded segments>` — the leading slash makes the URL
  // pathname the encoded path itself for both shapes (`/Users/…` and
  // `/C:/Users/…`); {@link resolvePoloFileUrlPath} reconstructs the absolute
  // candidate from it symmetrically.
  return `${POLO_FILE_SCHEME}://${POLO_FILE_HOST}/${encoded.join('/')}`
}

export type PoloFileUrlResolution =
  | { ok: true; path: string }
  | { ok: false; reason: 'not-polo-file' | 'wrong-host' | 'not-absolute' }

/**
 * Decode a `polo-file:` URL back into an absolute candidate path. The path
 * is decoded SEGMENT BY SEGMENT (P3 F10: `..` is normalized away by the
 * engine before the handler sees the URL, while `%2F`-encoded slashes stay
 * literal in `request.url` — decoding whole-path first would change their
 * meaning; decoding per segment and re-joining preserves it, and
 * `fs.realpathSync` then resolves the restored `..` against the real
 * filesystem). The host must be `local` (P5 S14: protocol-relative URLs
 * resolve to `polo-file://<that host>/…` — refused here and by the filter).
 */
export function resolvePoloFileUrlPath(url: string): PoloFileUrlResolution {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, reason: 'not-polo-file' }
  }
  if (parsed.protocol !== `${POLO_FILE_SCHEME}:`) return { ok: false, reason: 'not-polo-file' }
  if (parsed.hostname.toLowerCase() !== POLO_FILE_HOST) return { ok: false, reason: 'wrong-host' }
  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0)
  let decoded: string[]
  try {
    decoded = segments.map((segment) => decodeURIComponent(segment))
  } catch {
    return { ok: false, reason: 'not-polo-file' }
  }
  const joined = decoded.join('/')
  // POSIX paths came with a leading slash in `pathname`; Windows drive paths did not.
  const candidate = joined.startsWith('/') || /^[A-Za-z]:/.test(joined) ? joined : `/${joined}`
  if (!isAbsolute(candidate)) return { ok: false, reason: 'not-absolute' }
  return { ok: true, path: candidate }
}

export type PoloFileRealPathResolution =
  | { ok: true; realPath: string }
  | { ok: false; status: 403 | 404; reason: Extract<PoloFileUrlResolution, { ok: false }>['reason'] | 'missing' | 'realpath-failed' }

/**
 * Steps 1–3 of the handler's last line of defense: host check, existence,
 * `fs.realpathSync`. Out-of-bounds decisions (step 4, subtree containment)
 * live with the caller, which knows the registered subtrees.
 */
export function resolvePoloFileRealPath(url: string): PoloFileRealPathResolution {
  const resolved = resolvePoloFileUrlPath(url)
  if (!resolved.ok) {
    return { ok: false, status: 403, reason: resolved.reason }
  }
  if (!existsSync(resolved.path)) {
    return { ok: false, status: 404, reason: 'missing' }
  }
  try {
    // r2 Major A-M1: `.native` — the plain form KEEPS the requester's spelling
    // on a case-insensitive + Unicode-folding filesystem (APFS), so a `.ENV`
    // request realpath'd to `.ENV` and slipped past the case-sensitive list.
    // The native form returns the on-disk (canonical) spelling.
    return { ok: true, realPath: realpathSync.native(resolved.path) }
  } catch {
    return { ok: false, status: 404, reason: 'realpath-failed' }
  }
}

// ---------------------------------------------------------------------------
// Per-tab registry (webContentsId → subtree roots)
// ---------------------------------------------------------------------------

/**
 * Registered file-tab webContents → the realpath'd subtree roots this tab
 * may load. Registration MUST happen before the tab's first `loadURL`
 * (Plan decision F: otherwise the first main-frame request is cancelled by
 * the filter, and a failed first navigation destroys the window).
 */
const subtreeRootsByWebContentsId = new Map<number, string[]>()

/** Realpath a subtree root; unresolvable roots throw (callers fail closed). */
function normalizeSubtreeRoot(root: string): string {
  // `.native` together with the candidate paths (r2 Major A-M1): containment
  // compares spellings, so root and candidate must be canonicalized by the
  // SAME resolver or a case-variant root spelling breaks `startsWith`.
  return realpathSync.native(root)
}

export function registerFileTabWebContents(webContentsId: number, subtreeRoots: readonly string[]): void {
  subtreeRootsByWebContentsId.set(webContentsId, subtreeRoots.map(normalizeSubtreeRoot))
}

export function unregisterFileTabWebContents(webContentsId: number): void {
  subtreeRootsByWebContentsId.delete(webContentsId)
}

export function isRegisteredFileTabWebContents(webContentsId: number | undefined | null): boolean {
  if (typeof webContentsId !== 'number' || webContentsId <= 0) return false
  return subtreeRootsByWebContentsId.has(webContentsId)
}

export function registeredSubtreeRootsFor(webContentsId: number | undefined | null): readonly string[] {
  if (!isRegisteredFileTabWebContents(webContentsId)) return []
  return subtreeRootsByWebContentsId.get(webContentsId as number) ?? []
}

/** Containment with a separator boundary (`/dir` must not match `/dir-x`). */
function isWithin(candidate: string, root: string): boolean {
  return isPathWithinDirs(candidate, [root])
}

/**
 * The subtree root for a file tab: the file's own directory, realpath'd
 * (Spec D9 "该文件所在目录" — same-directory relative resources work,
 * parents and siblings do not).
 */
export function subtreeRootForFile(filePath: string): string {
  return normalizeSubtreeRoot(dirname(filePath))
}

// ---------------------------------------------------------------------------
// The sensitive-file boundary (r1 Major 2 — Plan "敏感名单内的文件读不到")
// ---------------------------------------------------------------------------

/**
 * File-tab-specific ADDITIONS to server-core's shared sensitive list
 * (`isSensitiveFilePath` — the same list the `openFile` ENTRY decision
 * applies). The shared list is deliberately NOT widened here (the file
 * tools' behavior must not change, r1 ruling); these patterns only govern
 * what an OPEN file tab may load from its own directory subtree:
 * everything under `.git/` (config carries remote credentials), the common
 * credential stores, and private keys wherever they live. F8 (final review)
 * widens the private-key / credential coverage: the remaining common key
 * formats (`id_dsa`, the FIDO/hardware variants `*_sk`, PuTTY `.ppk`,
 * PKCS#12 `.p12` / `.pfx`), the plaintext-password stores (`.htpasswd`,
 * `.pgpass`), and the cluster/registry/service-account credential files
 * (`.kube/config` — embedded client keys + tokens, `.docker/config.json` —
 * base64 registry auths, `service-account*.json` — GCP private keys).
 * NOT added, on purpose: `.aws/config` — profile/region/SSO-session
 * settings without embedded long-term credentials (those live in
 * `.aws/credentials`, already on the SHARED list); blocking it would
 * refuse a legitimately viewable config. `.aws/credentials` is likewise
 * shared-list territory, not duplicated here.
 */
const FILE_TAB_SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /\.git[\\/]/,
  /\.git-credentials$/,
  /\.npmrc$/,
  /\.netrc$/,
  /(^|[\\/])id_rsa$/,
  /(^|[\\/])id_ed25519$/,
  /(^|[\\/])id_ecdsa$/,
  // F8 (final review): the rest of the common private-key / credential set.
  /(^|[\\/])id_dsa$/,
  /(^|[\\/])id_ed25519_sk$/,
  /(^|[\\/])id_ecdsa_sk$/,
  /\.ppk$/,
  /\.p12$/,
  /\.pfx$/,
  /(^|[\\/])\.htpasswd$/,
  /(^|[\\/])\.pgpass$/,
  /\.kube[\\/]config$/,
  /\.docker[\\/]config\.json$/,
  /(^|[\\/])service-account[^\\/]*\.json$/,
]

/**
 * r2 Major A-M1: the shared + file-tab lists re-compiled with case-insensitive
 * (and Unicode case-folding, `u`) flags. On a case-insensitive filesystem the
 * requester's spelling (`.ENV`, `.ſsh`) resolves to the same bytes the plain
 * `realpathSync` kept verbatim, so the match itself must not depend on case.
 * The entry-level judges go through server-core's shared verdict
 * (`isSensitiveFilePath`), which has since become case-insensitive the same
 * way — the shared LIST's contents are unchanged (the file tools' behavior
 * must not move, r1 ruling); this local re-compilation covers the file-tab
 * boundary (shared + additions) only.
 */
const FILE_TAB_SENSITIVE_MATCHERS: readonly RegExp[] = [
  ...SENSITIVE_PATH_PATTERNS,
  ...FILE_TAB_SENSITIVE_PATH_PATTERNS,
].map((pattern) => {
  const flags = pattern.flags.includes('i') ? pattern.flags : `${pattern.flags}i`
  return new RegExp(pattern.source, flags.includes('u') ? flags : `${flags}u`)
})

/**
 * True when a path must never be served to a file tab: server-core's shared
 * sensitive list (`.env*`, `credentials.json`, `secrets.*`, `.ssh/`, `.gnupg/`,
 * `.pem`, `.key`, …) plus the file-tab additions above — matched
 * CASE-INSENSITIVELY (r2 Major A-M1: APFS resolves `.ENV` to `.env`; the
 * spelling a request arrives with must not decide the verdict). Applied to
 * REAL paths (post-`realpathSync.native`) AFTER the subtree decision — the
 * boundary a request must pass right before bytes leave the process, in all
 * three judges: the webRequest filter ({@link decideLocalPoloFileTarget}), the
 * frame navigation matrix ({@link decideFileTabFrameNavigation}) and the
 * protocol handler. Entry-level consumers keep using the shared list alone.
 */
export function isFileTabSensitivePath(realPath: string): boolean {
  const candidate = normalize(realPath)
  return FILE_TAB_SENSITIVE_MATCHERS.some((pattern) => pattern.test(candidate))
}

// ---------------------------------------------------------------------------
// Defense 3 — the per-tab webRequest filter
// ---------------------------------------------------------------------------

/** Resource types a remote (CDN) URL may use — the four CSP directives, one-to-one (Plan decision F). */
const REMOTE_ALLOWED_RESOURCE_TYPES = new Set(['script', 'stylesheet', 'image', 'font'])

export interface FileTabRequestDetails {
  url: string
  resourceType: string
  webContentsId?: number
  /** URL of the frame the request is issued from (sub-resources only; empty for frame navigations, P3 S1). */
  frameUrl?: string
  referrer?: string
}

export interface FileTabRequestDecision {
  allowed: boolean
  reason?: string
}

/**
 * Pure decision function behind the file-tab session's
 * `webRequest.onBeforeRequest` (Plan decision F "按标签页限定子树", three
 * branches by `resourceType`):
 *
 * - frames (`mainFrame` / `subFrame`): only `polo-file:` URLs with host
 *   `local` whose realpath lands inside THIS tab's registered subtree; the
 *   referrer of a deeper nested frame (a remote frame nesting a further
 *   frame) is non-empty and not `polo-file:` → cancel.
 * - sub-resources: the issuing frame must be `polo-file:` /
 *   `about:srcdoc` / `about:blank`; local `polo-file:` targets are subtree
 *   checked like frames; remote URLs only pass as script / stylesheet /
 *   image / font AND only when their origin is on the trusted list (every
 *   redirect hop is its own request); a non-empty referrer must itself be
 *   `polo-file:` or a trusted origin (CDN modules import nested dependencies
 *   carrying the importing module URL as referrer, P5 S11/S12 — dropping
 *   that would cut the whole dependency graph).
 * - anything else (data:/blob:/about: in any branch) passes — the CSP
 *   governs those, and cancelling blob:/data: would break inert inline
 *   resources.
 *
 * Every request in this session must belong to a registered file tab: the
 * partition is exclusively file-tab territory.
 */
export function decideFileTabRequest(
  details: FileTabRequestDetails,
  trustedOrigins: ReadonlySet<string>,
): FileTabRequestDecision {
  if (!isRegisteredFileTabWebContents(details.webContentsId)) {
    return { allowed: false, reason: 'unregistered-webcontents' }
  }

  const isFrame = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame'

  let parsed: URL
  try {
    parsed = new URL(details.url)
  } catch {
    return { allowed: false, reason: 'invalid-url' }
  }

  const scheme = parsed.protocol

  // Frame branch (P3 S1: frame and referrer are both empty for these).
  if (isFrame) {
    if (scheme === 'about:' || scheme === 'data:' || scheme === 'blob:') {
      return { allowed: true }
    }
    if (scheme !== `${POLO_FILE_SCHEME}:`) {
      return { allowed: false, reason: 'frame-scheme-not-polo-file' }
    }
    // r1 Minor1: the frame branch is back on the Plan F wording — a non-empty
    // referrer that is not `polo-file:` cancels the frame load. The
    // trusted-CDN allowance stays a SUB-RESOURCE rule (CDN modules' nested
    // dependency graph); it never widens frame navigation.
    const frameReferrerDecision = decideFileTabFrameReferrer(details.referrer)
    if (!frameReferrerDecision.allowed) return frameReferrerDecision
    return decideLocalPoloFileTarget(details.url, details.webContentsId as number)
  }

  // Sub-resource branch.
  const frameContext = details.frameUrl ?? ''
  const frameIsLocalContext = frameContext === 'about:srcdoc'
    || frameContext === 'about:blank'
    || frameContext.startsWith(`${POLO_FILE_SCHEME}://`)
  if (!frameIsLocalContext) {
    return { allowed: false, reason: 'subresource-frame-not-local' }
  }

  if (scheme === 'about:' || scheme === 'data:' || scheme === 'blob:') {
    return { allowed: true }
  }

  const referrerDecision = decideFileTabReferrer(details.referrer, trustedOrigins)
  if (!referrerDecision.allowed) return referrerDecision

  if (scheme === `${POLO_FILE_SCHEME}:`) {
    if (parsed.hostname.toLowerCase() !== POLO_FILE_HOST) {
      return { allowed: false, reason: 'polo-file-host-not-local' }
    }
    return decideLocalPoloFileTarget(details.url, details.webContentsId as number)
  }

  if (scheme === 'http:' || scheme === 'https:') {
    if (!REMOTE_ALLOWED_RESOURCE_TYPES.has(details.resourceType)) {
      return { allowed: false, reason: 'remote-resource-type-not-allowed' }
    }
    const origin = `${scheme}//${parsed.host}`
    if (!trustedOrigins.has(origin)) {
      return { allowed: false, reason: 'remote-origin-not-trusted' }
    }
    return { allowed: true }
  }

  // chrome-extension:, ws:, wss:, custom schemes — never expected; fail closed.
  return { allowed: false, reason: 'scheme-not-allowed' }
}

/** A non-empty referrer must be `polo-file:` or a trusted CDN origin (P5 S11/S12) — SUB-RESOURCES only. */
function decideFileTabReferrer(referrer: string | undefined, trustedOrigins: ReadonlySet<string>): FileTabRequestDecision {
  if (!referrer) return { allowed: true }
  try {
    const parsed = new URL(referrer)
    if (parsed.protocol === `${POLO_FILE_SCHEME}:`) return { allowed: true }
    const origin = `${parsed.protocol}//${parsed.host}`
    if (trustedOrigins.has(origin)) return { allowed: true }
  } catch {
    // fall through to denial
  }
  return { allowed: false, reason: 'referrer-not-allowed' }
}

/**
 * The FRAME-branch referrer rule (Plan decision F verbatim, r1 Minor1): a
 * non-empty referrer that is not `polo-file:` cancels — no trusted-origin
 * allowance. An unparseable referrer is non-empty and provably not
 * `polo-file:` → cancel (fail closed).
 */
function decideFileTabFrameReferrer(referrer: string | undefined): FileTabRequestDecision {
  if (!referrer) return { allowed: true }
  try {
    if (new URL(referrer).protocol === `${POLO_FILE_SCHEME}:`) return { allowed: true }
  } catch {
    // fall through to denial
  }
  return { allowed: false, reason: 'frame-referrer-not-polo-file' }
}

/** Host-local `polo-file:` target: realpath must land inside THIS tab's subtree, and never on the sensitive list (r1 Major 2). */
function decideLocalPoloFileTarget(url: string, webContentsId: number): FileTabRequestDecision {
  const resolved = resolvePoloFileUrlPath(url)
  if (!resolved.ok) {
    return { allowed: false, reason: `polo-file-${resolved.reason}` }
  }
  let realPath: string
  try {
    if (!existsSync(resolved.path)) return { allowed: false, reason: 'polo-file-missing' }
    // `.native` (r2 Major A-M1) — see {@link resolvePoloFileRealPath}.
    realPath = realpathSync.native(resolved.path)
  } catch {
    return { allowed: false, reason: 'polo-file-realpath-failed' }
  }
  const roots = registeredSubtreeRootsFor(webContentsId)
  if (!roots.some((root) => isWithin(realPath, root))) {
    return { allowed: false, reason: 'outside-tab-subtree' }
  }
  // r1 Major 2: inside the subtree is not enough — an open page must not
  // read `.env*`, keys, `.git/config`, … as a sub-resource, exactly like the
  // openFile ENTRY refuses them.
  if (isFileTabSensitivePath(realPath)) {
    return { allowed: false, reason: 'sensitive-file' }
  }
  return { allowed: true }
}

// ---------------------------------------------------------------------------
// Per-session installation
// ---------------------------------------------------------------------------

export interface PoloFileInstallOptions {
  /**
   * The trusted CDN origins for CSP + webRequest filter. Defaults to the
   * shipped constant; an invalid input list is REJECTED (throws) — the same
   * validation runs no matter who supplied the list (Plan decision F).
   */
  trustedOrigins?: readonly string[]
}

/**
 * Install the `polo-file:` handler + the per-tab request filter on ONE
 * session (the file-tab partition). Must be called after app ready
 * (`session.protocol` is per-session). The scheme registration itself is
 * global and earlier — see {@link registerPoloFileScheme}.
 */
export function installPoloFileProtocol(ses: Electron.Session, options?: PoloFileInstallOptions): void {
  const trustedOrigins = normalizeTrustedCdnOrigins(options?.trustedOrigins ?? TRUSTED_CDN_ORIGINS)
  const trustedOriginSet = new Set(trustedOrigins)
  const csp = buildFileTabCsp(trustedOrigins)

  ses.protocol.handle(POLO_FILE_SCHEME, async (request) => {
    // Last line of defense (Plan decision F): host → exists → realpathSync
    // → inside ANY registered subtree. Any failure refuses the request.
    const real = resolvePoloFileRealPath(request.url)
    if (!real.ok) {
      if (real.status === 403) {
        mainLog.warn('[browser-file-protocol] refused polo-file request (403)', request.url)
      }
      return new Response(null, { status: real.status })
    }
    const roots = [...subtreeRootsByWebContentsId.values()].flat()
    if (!roots.some((root) => isWithin(real.realPath, root))) {
      mainLog.warn('[browser-file-protocol] refused polo-file request outside every registered subtree (403)', request.url)
      return new Response(null, { status: 403 })
    }
    // r1 Major 2: the LAST boundary — a subtree-inside sensitive file is 403
    // (the entry decision and the filter above both already refuse it; this
    // is the line the bytes actually cross). The log carries the path only,
    // never content.
    if (isFileTabSensitivePath(real.realPath)) {
      mainLog.warn('[browser-file-protocol] refused polo-file request for a sensitive file (403)', real.realPath)
      return new Response(null, { status: 403 })
    }
    let content: Buffer
    try {
      statSync(real.realPath)
      content = await readFile(real.realPath)
    } catch {
      return new Response(null, { status: 404 })
    }
    const headers = new Headers({
      'Content-Type': contentTypeForPath(real.realPath),
      // Plan decision F response headers — DNS prefetch off, no referrer.
      // (The engine sends no Referer for polo-file: documents anyway, P5 S8;
      // the header is the backstop.)
      'X-DNS-Prefetch-Control': 'off',
      'Referrer-Policy': 'no-referrer',
    })
    if (DOCUMENT_CSP_EXTENSIONS.has(extname(real.realPath).toLowerCase())) {
      headers.set('Content-Security-Policy', csp)
    }
    return new Response(new Uint8Array(content), { status: 200, headers })
  })

  ses.webRequest.onBeforeRequest((details, callback) => {
    const decision = decideFileTabRequest(
      {
        url: details.url,
        resourceType: String(details.resourceType ?? ''),
        webContentsId: details.webContentsId,
        // Electron details carry `frame` (a WebFrameMain); tests pass the
        // resolved `frameUrl` string directly.
        frameUrl: (details as { frameUrl?: string }).frameUrl ?? details.frame?.url ?? undefined,
        referrer: details.referrer || undefined,
      },
      trustedOriginSet,
    )
    if (!decision.allowed) {
      mainLog.warn(
        `[browser-file-protocol] cancelled ${details.resourceType} request (${decision.reason})`,
        details.url,
      )
      callback({ cancel: true })
      return
    }
    callback({})
  })

  mainLog.info(`[browser-file-protocol] installed ${POLO_FILE_SCHEME}:// handler on the file-tab session`)
}

/**
 * Session-level policy for the file-tab partition — deny-all permissions
 * (same shape as the canvas-guest handlers in `webview-security.ts`; the
 * canvas NETWORK FENCE is deliberately NOT copied: it would cancel every
 * `polo-file:` request). Downloads / proxy / logout storage clearing are
 * owned by `BrowserPaneManager` / `network-proxy` and reuse the browser
 * partition's behavior (Plan decision F "会话级安装").
 */
export function installFileTabSessionPolicies(ses: Electron.Session): void {
  if (typeof ses.setPermissionCheckHandler === 'function') {
    ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
      mainLog.warn(
        '[browser-file-protocol] file-tab permission denied (check):',
        permission,
        requestingOrigin,
      )
      return false
    })
  }
  if (typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      const requestingOrigin = (details as { requestingOrigin?: string } | undefined)?.requestingOrigin ?? 'unknown'
      mainLog.warn(
        '[browser-file-protocol] file-tab permission denied (request):',
        permission,
        requestingOrigin,
      )
      callback(false)
    })
  }
}

// ---------------------------------------------------------------------------
// Global scheme registration (before app ready)
// ---------------------------------------------------------------------------

/**
 * Register the `polo-file:` scheme globally. MUST be called before
 * `app.whenReady()` (precedent `registerThumbnailScheme`, main/index.ts).
 * Privileges per Plan decision F: `standard` for relative-URL resolution,
 * NOT `secure`, fetch API allowed, CORS disabled (does not stop same-session
 * fetches — the CSP/filter do), stream for efficient delivery.
 */
export function registerPoloFileScheme(): void {
  electron.protocol.registerSchemesAsPrivileged([
    {
      scheme: POLO_FILE_SCHEME,
      privileges: {
        standard: true,
        secure: false,
        supportFetchAPI: true,
        corsEnabled: false,
        stream: true,
      },
    },
  ])
}

// ---------------------------------------------------------------------------
// Defense 2 — the frame navigation matrix (`will-frame-navigate`)
// ---------------------------------------------------------------------------

export interface FileFrameNavigateInput {
  webContentsId: number
  url: string
  isMainFrame: boolean
  /** `initiator?.url` — the initiating frame's URL (P3 supplement S2). */
  initiatorUrl?: string | null
}

export interface FileFrameNavigateDecision {
  allow: boolean
  reason?: string
}

const LOCAL_FRAME_INITIATOR_ABOUT = new Set(['about:srcdoc', 'about:blank'])

/**
 * The `will-frame-navigate` matrix for a file tab (Plan decision F):
 *
 * - main frame: NEVER (a file tab never leaves its first document; initial
 *   `loadURL` does not emit this event, so the first load is unaffected).
 * - sub frame: only when the tab is registered, the target is `polo-file:`
 *   with host `local` whose realpath is inside THIS tab's subtree, and the
 *   initiating frame is itself local (`polo-file:` / `about:srcdoc` /
 *   `about:blank`). The initial local iframe / srcdoc loads ride this same
 *   path (they must not be blanket-denied, P3 supplement S5).
 */
export function decideFileTabFrameNavigation(input: FileFrameNavigateInput): FileFrameNavigateDecision {
  if (!isRegisteredFileTabWebContents(input.webContentsId)) {
    return { allow: false, reason: 'unregistered-webcontents' }
  }
  if (input.isMainFrame) {
    return { allow: false, reason: 'main-frame-never-leaves-first-document' }
  }
  if (!input.initiatorUrl) {
    return { allow: false, reason: 'no-initiator' }
  }
  let initiator: URL
  try {
    initiator = new URL(input.initiatorUrl)
  } catch {
    return { allow: false, reason: 'invalid-initiator' }
  }
  const initiatorIsLocal = initiator.protocol === `${POLO_FILE_SCHEME}:`
    || LOCAL_FRAME_INITIATOR_ABOUT.has(initiator.href)
  if (!initiatorIsLocal) {
    return { allow: false, reason: 'initiator-not-local' }
  }
  const resolved = resolvePoloFileUrlPath(input.url)
  if (!resolved.ok) {
    return { allow: false, reason: `target-${resolved.reason}` }
  }
  let realPath: string
  try {
    if (!existsSync(resolved.path)) return { allow: false, reason: 'target-missing' }
    // `.native` (r2 Major A-M1) — see {@link resolvePoloFileRealPath}.
    realPath = realpathSync.native(resolved.path)
  } catch {
    return { allow: false, reason: 'target-realpath-failed' }
  }
  const roots = registeredSubtreeRootsFor(input.webContentsId)
  if (!roots.some((root) => isWithin(realPath, root))) {
    return { allow: false, reason: 'target-outside-tab-subtree' }
  }
  // r1 Major 2: the same sensitive boundary as the webRequest filter — an
  // iframe never loads a sensitive file from the tab's own subtree either.
  if (isFileTabSensitivePath(realPath)) {
    return { allow: false, reason: 'target-sensitive-file' }
  }
  return { allow: true }
}

// ---------------------------------------------------------------------------
// Test hooks (never call from production code)
// ---------------------------------------------------------------------------

/** Clear every registered tab — unit-test isolation only. */
export function resetFileTabRegistryForTests(): void {
  subtreeRootsByWebContentsId.clear()
}
