/**
 * POO-265 U8b — the FILE tab's menu item DEFINITIONS as a pure function
 * module (dispatch revision: U7's context menu is not merged yet, so the
 * definitions live here, separated from every menu implementation).
 *
 * Two lists over the same tab input:
 * - `fileTabActionMenuItems` — the 「⋯」 menu in the nav row's read-only
 *   address (BrowserAreaNavRow renders it; U4a review m12: the file tab has
 *   exactly ONE 「⋯」, this one). Open with the default application / show in
 *   the file manager / view source (browser-rendered HTML documents only).
 * - `fileTabContextMenuItems` — the U7 right-click menu's file additions
 *   (「用默认浏览器打开」 etc.). WIRED since U9: BPM's
 *   `buildAreaContextMenuTemplate` builds these for `isFileTab` instances
 *   (shell-based handlers on the decoded absolute path). None of these may
 *   navigate the file tab itself away from its first document — every item
 *   acts on the OS or opens another window.
 *
 * Nothing here reads the environment: input is the tab mirror fields, output
 * is declarative items (id + i18n key + scope). Handlers stay with the
 * renderer surfaces that own the bridges.
 */

/** A file tab's address as it arrives in the mirror: browser-rendered documents carry the `polo-file://local/…` URL, viewer tabs the absolute path (U8a contract). */
export const POLO_FILE_URL_PREFIX = 'polo-file://'

/** True when this file tab renders as a browser document (the HTML embed slot), false for built-in-viewer tabs. */
export function isFileTabRenderedDocument(url: string): boolean {
  return url.startsWith(POLO_FILE_URL_PREFIX)
}

/**
 * The tab's absolute path, decoded from the mirror address: viewer tabs carry
 * the path verbatim, rendered documents the `polo-file://local/<segments>`
 * URL — decode it segment by segment, mirroring Main's
 * `buildPoloFileUrl`/`resolvePoloFileUrlPath` pair (each path segment is
 * percent-encoded; `%2F` stays literal and decoding per segment preserves
 * that). Anything unparsable or foreign-hosted returns the input unchanged —
 * the callers fail closed on it (handlers reject it like any other path).
 */
export function fileTabPathFromUrl(url: string): string {
  if (!isFileTabRenderedDocument(url)) return url
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'polo-file:' || parsed.hostname.toLowerCase() !== 'local') return url
    const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0)
    const decoded = segments.map((segment) => decodeURIComponent(segment))
    const joined = decoded.join('/')
    // POSIX paths keep their leading slash (URL pathname provides it); Windows
    // drive paths (`polo-file://local/C:/Users/…`) reconstruct without one.
    return /^[A-Za-z]:/.test(joined) ? joined : `/${joined}`
  } catch {
    return url
  }
}

export type FileTabMenuItemId =
  /** Launch the file in the OS default application (electronAPI.openFile). */
  | 'open-default-app'
  /** Reveal the file in Finder / Explorer (electronAPI.showInFolder). */
  | 'reveal-in-folder'
  /** Toggle the view-source overlay over the rendered document (HTML tabs only). */
  | 'view-source'
  /** U7: open the document in the system's default browser (a NEW window — the file tab never leaves its first document). */
  | 'open-in-system-browser'

export interface FileTabMenuItem {
  id: FileTabMenuItemId
  /** i18n key — `browserArea.file.*` (view source reuses the existing `browserPane.sidebar.viewSource`). */
  i18nKey: string
  /** The key carries a `{{fileManager}}` interpolation — resolve with `getFileManagerName()` (lib/platform). */
  fileManagerInterpolated?: boolean
  /** The item only applies to browser-rendered document tabs (the `polo-file:` URL shape). */
  renderedDocumentOnly?: boolean
}

const OPEN_DEFAULT_APP: FileTabMenuItem = { id: 'open-default-app', i18nKey: 'browserArea.file.openWithDefaultApp' }
const REVEAL_IN_FOLDER: FileTabMenuItem = { id: 'reveal-in-folder', i18nKey: 'browserArea.file.revealInFolder', fileManagerInterpolated: true }
const VIEW_SOURCE: FileTabMenuItem = { id: 'view-source', i18nKey: 'browserPane.sidebar.viewSource', renderedDocumentOnly: true }
const OPEN_IN_SYSTEM_BROWSER: FileTabMenuItem = { id: 'open-in-system-browser', i18nKey: 'browserArea.file.openInSystemBrowser', renderedDocumentOnly: true }

/**
 * The 「⋯」 action menu for a file tab (U8b — rendered by the nav row).
 * Viewer tabs (non-browser-renderable files) show no view source: their
 * content IS the source. Order: act on the file, then look at it.
 */
export function fileTabActionMenuItems(tabUrl: string): FileTabMenuItem[] {
  const rendered = isFileTabRenderedDocument(tabUrl)
  return [
    OPEN_DEFAULT_APP,
    REVEAL_IN_FOLDER,
    ...(rendered ? [VIEW_SOURCE] : []),
  ]
}

/**
 * U7's context-menu additions for file tabs — consumed by BPM's
 * `buildAreaContextMenuTemplate` for `isFileTab` instances since U9 (the
 * menu pops in Main; the handlers there shell out on the decoded path).
 * `open-in-system-browser` hands the document to the OS browser via a
 * NEW window; the file tab itself never navigates away from its first
 * document (Plan decision F). The preload lets right-clicks through to the
 * context menu, no navigation.
 */
export function fileTabContextMenuItems(tabUrl: string): FileTabMenuItem[] {
  const rendered = isFileTabRenderedDocument(tabUrl)
  return [
    ...(rendered ? [OPEN_IN_SYSTEM_BROWSER] : []),
    OPEN_DEFAULT_APP,
    REVEAL_IN_FOLDER,
  ]
}
