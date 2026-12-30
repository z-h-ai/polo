/**
 * POO-265 U8b — the FILE tab's menu item DEFINITIONS as a pure function
 * module (dispatch revision: U7's context menu is not merged yet, so the
 * definitions live here, separated from every menu implementation).
 *
 * Two lists over the same tab input:
 * - `fileTabActionMenuItems` — the 「⋯」 menu at the nav row's ROW END, a
 *   sibling node AFTER the read-only address box (POO-323 moved it out of
 *   the address box; BrowserAreaNavRow renders it; U4a review m12: the file
 *   tab has exactly ONE 「⋯」, this one). POO-304 (D11 / FP-22) recomposes it per
 *   sub-state and eats the WHOLE tab; POO-585 (plan §1-⑩) regroups it —
 *   ① open/OS → ② project/entry → ③ history/source, separators in U10:
 *     · fact entry   = 「查看这条事实」 (POO-328 D11: renamed from 「在事实页
 *       打开」 — the facts page merged into the files page, so the jump lands
 *       there with the type filter on 事实)
 *     · project file = (once BOUND to its local copy) the OS trio, then
 *       「在文件页中显示」
 *     · local file   = the OS trio, 「保存到资料库」, 「历史版本」
 *       (+ 「查看源码」 for browser-rendered documents, last)
 *     · missing      = 「复制路径」 (POO-304 U2 review P2-UI: the final
 *       `final-q4-a-*` 定案图 keeps the ⋯ on the missing tab's address line)
 *   The jump items are dispatched by the renderer as
 *   `openFile({ sessionId, ref, reveal: true })` — Main stamps the one-shot
 *   `revealRequest` and the main window locates the row (D11).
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

import type { BrowserAreaTabInfo } from '../../../shared/types'

/** A file tab's address as it arrives in the mirror: browser-rendered documents carry the `polo-file://local/…` URL, viewer tabs the absolute path (U8a contract). */
export const POLO_FILE_URL_PREFIX = 'polo-file://'

/**
 * POO-304 (D4): the marker prefix of an UNBOUND reference tab
 * (`polo-ref://project/<assetId>` / `polo-ref://entry/<entryId>`). The guard
 * is the negation of the polo-file prefix — a marker must NEVER carry it
 * (asserted by browser-area-manager.file-ref.test.ts).
 */
export const POLO_REF_URL_PREFIX = 'polo-ref://'

/** True when this file tab renders as a browser document (the HTML embed slot), false for built-in-viewer tabs. */
export function isFileTabRenderedDocument(url: string): boolean {
  return url.startsWith(POLO_FILE_URL_PREFIX)
}

/** POO-304 (D4): true while a reference tab has not yet bound its local copy (the address is still the `polo-ref://` marker). */
export function isFileTabUnboundReference(url: string): boolean {
  return url.startsWith(POLO_REF_URL_PREFIX)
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
  /** POO-367 Q3-B: upload the tab's local file into the project library (the chat host's upload controller). */
  | 'upload-to-project-files'
  /** Launch the file in the OS default application (electronAPI.openFile). */
  | 'open-default-app'
  /** Reveal the file in Finder / Explorer (electronAPI.showInFolder). */
  | 'reveal-in-folder'
  /** Toggle the view-source overlay over the rendered document (HTML tabs only). */
  | 'view-source'
  /** U7: open the document in the system's default browser (a NEW window — the file tab never leaves its first document). */
  | 'open-in-system-browser'
  /** POO-304 (D11): locate this project file's row in the main window's files page. */
  | 'show-in-files-page'
  /** POO-304 (D11): open this fact entry in the main window's files page
   * (POO-328: the entry's detail opens there — the facts page merged in). */
  | 'show-in-facts-page'
  /** POO-304 (D11 / FP-22): copy the file's absolute path. */
  | 'copy-path'
  /** POO-450 (U11): open the file area's history-versions panel (local/session
   * files only — project tabs keep the project versions surface,裁决 3). */
  | 'history-versions'

export interface FileTabMenuItem {
  id: FileTabMenuItemId
  /** i18n key — `browserArea.file.*` (view source reuses the existing `browserPane.sidebar.viewSource`; the POO-367 upload item reuses `projectContext.saveToProject.entryMenu`). */
  i18nKey: string
  /** The key carries a `{{fileManager}}` interpolation — resolve with `getFileManagerName()` (lib/platform). */
  fileManagerInterpolated?: boolean
  /** The item only applies to browser-rendered document tabs (the `polo-file:` URL shape). */
  renderedDocumentOnly?: boolean
}

const UPLOAD_TO_PROJECT_FILES: FileTabMenuItem = { id: 'upload-to-project-files', i18nKey: 'projectContext.saveToProject.entryMenu' }
const OPEN_DEFAULT_APP: FileTabMenuItem = { id: 'open-default-app', i18nKey: 'browserArea.file.openWithDefaultApp' }
const REVEAL_IN_FOLDER: FileTabMenuItem = { id: 'reveal-in-folder', i18nKey: 'browserArea.file.revealInFolder', fileManagerInterpolated: true }
const VIEW_SOURCE: FileTabMenuItem = { id: 'view-source', i18nKey: 'browserPane.sidebar.viewSource', renderedDocumentOnly: true }
const OPEN_IN_SYSTEM_BROWSER: FileTabMenuItem = { id: 'open-in-system-browser', i18nKey: 'browserArea.file.openInSystemBrowser', renderedDocumentOnly: true }
const SHOW_IN_FILES_PAGE: FileTabMenuItem = { id: 'show-in-files-page', i18nKey: 'browserArea.file.showInFilesPage' }
const SHOW_IN_FACTS_PAGE: FileTabMenuItem = { id: 'show-in-facts-page', i18nKey: 'browserArea.file.viewFactEntry' }
const COPY_PATH: FileTabMenuItem = { id: 'copy-path', i18nKey: 'browserArea.file.copyPath' }
/** POO-450 (U11): LAST item on local/session file tabs — the file area's own
 * history panel (never on project tabs: their versions stay the existing
 * read-only/download records, 裁决 3). */
const HISTORY_VERSIONS: FileTabMenuItem = { id: 'history-versions', i18nKey: 'fileEditor.history.title' }

/**
 * The 「⋯」 action menu for a file tab (U8b; recomposed by POO-304 D11 /
 * FP-22 — order is part of the acceptance; POO-304 U2 review P2-UI aligns
 * the missing tab with the `final-q4-a-*` 定案图, which keeps the ⋯ on its
 * address line):
 * fact entry = 「查看这条事实」 (POO-328 D11 rename — the jump lands on the
 * merged files page); project file = 「在文件页中显示」 first, the
 * OS trio only once the local copy is BOUND; local file = POO-367's
 * 「上传到项目文件」 FIRST (Q3-B: 顶栏零新增图标，上传只进 ⋯ 菜单首项),
 * then the OS trio, with 「查看源码」 kept after them for browser-rendered
 * documents and POO-450 U11's 「历史版本」 at the very END (local/session
 * files only — project tabs keep the existing project versions records,
 * 裁决 3); a `missing` tab = 「复制路径」 only (its face carries the
 * session folder).
 */
/**
 * POO-585 (plan §1-⑩): the action menu is now GROUPED —
 * ① open/OS (用默认应用打开 · 在 Finder 中显示 · 复制路径),
 * ② project/entry (在文件页中显示 · 保存到资料库 / 查看这条事实),
 * ③ history/source (历史版本 · 查看源码). `FileTabMenu` renders the group
 * boundaries as separators (U10); `groupFileTabMenuItems` is the grouping
 * this module's own order is written against.
 */
export function fileTabActionMenuItems(tab: Pick<BrowserAreaTabInfo, 'url' | 'file'>): FileTabMenuItem[] {
  const state = tab.file?.state
  if (state === 'missing') return [COPY_PATH]
  if (state === 'entry') return [SHOW_IN_FACTS_PAGE]
  if (state === 'project') {
    // The OS trio acts on the LOCAL COPY — absent until U3 binds it, and it
    // comes FIRST (group ①), the files-page jump second (group ②).
    // POO-450 (裁决 3): NO history-versions item — project tabs never show
    // LOCAL history; their version records stay the existing surface.
    return [
      ...(isFileTabUnboundReference(tab.url) ? [] : [OPEN_DEFAULT_APP, REVEAL_IN_FOLDER, COPY_PATH]),
      SHOW_IN_FILES_PAGE,
    ]
  }
  const rendered = isFileTabRenderedDocument(tab.url)
  return [
    // ① the OS trio first
    OPEN_DEFAULT_APP,
    REVEAL_IN_FOLDER,
    COPY_PATH,
    // ② the project action (upload this local file into the library)
    UPLOAD_TO_PROJECT_FILES,
    // ③ history, then view source for browser-rendered documents
    HISTORY_VERSIONS,
    ...(rendered ? [VIEW_SOURCE] : []),
  ]
}

/**
 * POO-585 (plan §1-⑩): partition the flat action list into the menu's visual
 * groups, in canonical order ① open/OS → ② project/entry → ③ history/source.
 * Stable: items keep their relative order inside each group; empty groups are
 * omitted (the consumer renders one separator between consecutive groups);
 * ids outside the known groups keep their production place as a trailing
 * extra group (never dropped).
 */
export function groupFileTabMenuItems(items: FileTabMenuItem[]): FileTabMenuItem[][] {
  const buckets: FileTabMenuItem[][] = [[], [], [], []]
  const groupOfId = new Map<FileTabMenuItemId, number>()
  ACTION_MENU_GROUP_IDS.forEach((ids, group) => {
    for (const id of ids) groupOfId.set(id, group)
  })
  for (const item of items) buckets[groupOfId.get(item.id) ?? buckets.length - 1].push(item)
  return buckets.filter((bucket) => bucket.length > 0)
}

/** The canonical action-menu groups (POO-585 plan §1-⑩); group index = separator rank. */
const ACTION_MENU_GROUP_IDS: readonly FileTabMenuItemId[][] = [
  ['open-default-app', 'reveal-in-folder', 'copy-path'],
  ['show-in-files-page', 'upload-to-project-files', 'show-in-facts-page'],
  ['history-versions', 'view-source'],
]

/**
 * POO-304 (D11): the reveal reference behind the jump items — the renderer
 * dispatches `openFile({ sessionId, ref, reveal: true })` with it; null for
 * tabs that carry no reference identity.
 */
export function fileTabRevealRef(tab: Pick<BrowserAreaTabInfo, 'file'>): { type: 'project-file' | 'fact-entry'; id: string } | null {
  const file = tab.file
  if (file?.state === 'project') return { type: 'project-file', id: file.assetId }
  if (file?.state === 'entry') return { type: 'fact-entry', id: file.entryId }
  return null
}

/**
 * U7's context-menu additions for file tabs — consumed by BPM's
 * `buildAreaContextMenuTemplate` for `isFileTab` instances since U9 (the
 * menu pops in Main; the handlers there shell out on the decoded path).
 * `open-in-system-browser` hands the document to the OS browser via a
 * NEW window; the file tab itself never navigates away from its first
 * document (Plan decision F).
 */
export function fileTabContextMenuItems(tabUrl: string): FileTabMenuItem[] {
  const rendered = isFileTabRenderedDocument(tabUrl)
  return [
    ...(rendered ? [OPEN_IN_SYSTEM_BROWSER] : []),
    OPEN_DEFAULT_APP,
    REVEAL_IN_FOLDER,
  ]
}
