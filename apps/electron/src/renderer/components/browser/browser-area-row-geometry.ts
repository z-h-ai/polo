/**
 * POO-323 — the browser sidebar's TWO rows (the tab strip and the nav /
 * address row) share one row geometry: the row CONTAINER base classes and the
 * row-end icon button box. Both rows must keep the SAME values so their LAST
 * icons share one right edge — changing one side alone breaks the alignment,
 * and these constants (imported by both components and pinned by both sides'
 * tests) make any single-sided drift fail. Each row's divergent classes —
 * its own background tint, bottom border, state overlays, etc. — stay OUT of
 * these constants and are composed alongside them at the call site.
 *
 * POO-585 extends the shared-both-rows charter with the FILE tab's row-2
 * label facts: the nav row's 来源灰字 (folder NAME face, plan §2.2) and the
 * tab strip's hover title (filename + location, plan §1-⑥). Still pure and
 * dependency-light — the strip must not inherit the nav row's component
 * graph just to label a tab.
 */

import type { BrowserAreaTabInfo } from '../../../shared/types'
import { fileTabPathFromUrl, isFileTabUnboundReference } from './file-tab-menu-items'

/** Row container base both browser-area rows render with (flex row, h-9, gap-1, px-1.5 right/left inset). */
export const BROWSER_AREA_ROW_BASE_CLASSNAME = 'flex h-9 items-center gap-1 px-1.5'

/** Row-end icon button box both rows' last icons render with (28 tall × 24 wide, 14px glyph inside). */
export const BROWSER_AREA_TRAILING_ICON_CLASSNAME = 'h-7 w-6'

// ---------------------------------------------------------------------------
// POO-585 — the FILE tab's row-2 label facts, shared by BOTH rows.
// ---------------------------------------------------------------------------

/** The absolute path's segments over BOTH separators (Windows session mirrors use `\`). */
function pathSegments(path: string): string[] {
  return path.split(/[\\/]/).filter((segment) => segment.length > 0)
}

/**
 * POO-585 (plan §2.2) — the FILE tab's source label face: project =
 * 「项目资料库 · vN」 (the cache path is NEVER shown — same discipline as
 * the nav row's `addressTitleFor`), local / missing / recovered = the clicked
 * path's folder NAME (second-to-last segment over `/` and `\`), entry /
 * unbound reference = empty (the row keeps the ⋯ only). The parent dir of a
 * single-segment path (a bare filename) is empty too.
 *
 * POO-585 复查 (SBH-16/24): the UNBOUND-reference check runs FIRST — an
 * unbound tab's address is still the `polo-ref://` marker while its mirror
 * already carries `file.state='project'|'entry'` (browser-area-manager
 * openReferenceFile), so the state branches alone would speak for a tab that
 * has no source info yet (the e2e caught the NoVersion 「项目资料库」 face).
 * The URL is the binding truth: the marker means empty.
 */
export function fileTabSourceLabel(tab: BrowserAreaTabInfo, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (isFileTabUnboundReference(tab.url)) return ''
  if (tab.file?.state === 'project') {
    const version = tab.file.version
    return version != null
      ? t('browserArea.file.projectAddress', { version })
      : t('browserArea.file.projectAddressNoVersion')
  }
  if (tab.file?.state === 'entry') return ''
  const segments = pathSegments(fileTabPathFromUrl(tab.url))
  return segments.length >= 2 ? segments[segments.length - 2]! : ''
}

/**
 * POO-585 (plan §1-⑥) — a file path's PARENT DIRECTORY (full path, both
 * separators), the strip tab hover title's location half. POSIX roots keep
 * their leading slash; a Windows drive path reconstructs without one. Empty
 * when the path has no directory half (a bare filename).
 */
export function fileTabParentDir(url: string): string {
  const decoded = fileTabPathFromUrl(url)
  const segments = pathSegments(decoded)
  if (segments.length < 2) return ''
  const joined = segments.slice(0, -1).join('/')
  return /^[\\/]/.test(decoded) ? `/${joined}` : joined
}

/**
 * POO-585 (plan §1-⑥) — the strip TAB's hover title for file tabs: the full
 * filename + the location line (local / missing / recovered: the parent
 * directory of tab.url; project: 「项目资料库 · vN」 — never the bound cache
 * path; entry / unbound: the name only). Mirrors `addressTitleFor`'s
 * discipline at the strip's two-line shape. Same ordering as
 * `fileTabSourceLabel`: the unbound marker wins over the mirror's file state
 * (an unbound reference shows the NAME only — plan §1-⑥「条目/未绑定只给名字」).
 */
export function fileTabHoverTitle(tab: BrowserAreaTabInfo, t: (key: string, options?: Record<string, unknown>) => string): string {
  const name = tab.title
  if (isFileTabUnboundReference(tab.url)) return name
  if (tab.file?.state === 'project') {
    const version = tab.file.version
    const place = version != null
      ? t('browserArea.file.projectAddress', { version })
      : t('browserArea.file.projectAddressNoVersion')
    return `${name}\n${place}`
  }
  if (tab.file?.state === 'entry') return name
  const dir = fileTabParentDir(tab.url)
  return dir ? `${name}\n${dir}` : name
}
