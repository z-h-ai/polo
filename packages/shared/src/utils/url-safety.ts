/**
 * Classification of external URLs for `shell.openExternal`-style handlers.
 *
 * We use a blocklist instead of an allowlist: the OS only dispatches URL
 * schemes that have a registered handler, so passing through
 * `obsidian://`, `vscode://`, etc. is safe in practice. Known-dangerous
 * schemes (XSS primitives and `file:` as an RCE vector on Windows) stay
 * explicitly blocked, with a per-scheme STABLE REASON CODE (POO-304 D1) so
 * callers can map the outcome to localized UI copy without matching on
 * English prose. `formatBlockedUrlError` still renders the English sentence —
 * that output is for main-process logs, never for the interface.
 */

/** Stable reason codes for blocked URLs (POO-304 D1). Never localized. */
export type UrlBlockedReason =
  | 'empty'
  | 'malformed'
  | 'javascript'
  | 'data'
  | 'vbscript'
  | 'blob'
  | 'file'

export type UrlClassification =
  | { kind: 'dangerous'; scheme?: string; reason: UrlBlockedReason }
  | { kind: 'internal-deeplink' }
  | { kind: 'safe-external' }

/**
 * Blocked URL schemes (including trailing `:`) mapped to their stable reason
 * code. The English prose lives in `REASON_MESSAGES` and only ever reaches
 * logs via `formatBlockedUrlError`.
 */
const DANGEROUS_SCHEMES: ReadonlyMap<string, UrlBlockedReason> = new Map([
  ['javascript:', 'javascript'],
  ['data:', 'data'],
  ['vbscript:', 'vbscript'],
  ['blob:', 'blob'],
  ['file:', 'file'],
])

const INTERNAL_DEEPLINK_SCHEME = 'poloai:'

/**
 * English sentences behind the stable codes. Main-process log output only —
 * the renderer maps the codes through i18n instead of showing these.
 * Kept verbatim from the pre-POO-304 reasons so existing log-based
 * assertions (system.open-url.test.ts) keep holding.
 */
const REASON_MESSAGES: Readonly<Record<UrlBlockedReason, string>> = {
  empty: 'URL is empty or whitespace-only.',
  malformed: 'URL is malformed and cannot be parsed.',
  javascript: 'JavaScript URLs can execute arbitrary code in the renderer (XSS vector).',
  data: 'data: URLs can embed executable content and bypass scheme restrictions.',
  vbscript: 'VBScript URLs are a legacy script-execution vector.',
  blob: 'blob: URLs are renderer-scoped and do not resolve outside this window.',
  file: 'file: URLs are blocked because shell.openExternal can launch local executables on Windows (Electron RCE class). Use an in-app preview block (html-preview, pdf-preview, image-preview, markdown-preview) or open the file from your OS file manager.',
}

export function classifyExternalUrl(rawUrl: string): UrlClassification {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    return { kind: 'dangerous', reason: 'empty' }
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { kind: 'dangerous', reason: 'malformed' }
  }

  const protocol = parsed.protocol.toLowerCase()

  const blockedReason = DANGEROUS_SCHEMES.get(protocol)
  if (blockedReason) {
    return { kind: 'dangerous', scheme: protocol, reason: blockedReason }
  }

  if (protocol === INTERNAL_DEEPLINK_SCHEME) {
    return { kind: 'internal-deeplink' }
  }

  return { kind: 'safe-external' }
}

export function isSafeExternalUrl(rawUrl: string): boolean {
  return classifyExternalUrl(rawUrl).kind === 'safe-external'
}

/**
 * Format a `dangerous` classification into a log-facing error message
 * (English, stable). Returns an empty string for non-dangerous
 * classifications. User-facing copy must use the `reason` code with i18n.
 */
export function formatBlockedUrlError(classification: UrlClassification): string {
  if (classification.kind !== 'dangerous') return ''
  const suffix = classification.scheme ? ` (${classification.scheme})` : ''
  return `URL blocked${suffix}. ${REASON_MESSAGES[classification.reason]}`
}
