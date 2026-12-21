/**
 * POO-449 U3 (BUG-053) — where a ⌘F nudge goes, by ACTIVE TAB kind.
 *
 * Today both area hosts open the find bar for ANY tab while the actual
 * search only runs on `kind === 'web'` — ⌘F on a file/pdf/code tab summons
 * a bar that can never match (BUG-053). Main stays untouched (it cannot
 * know renderer viewer capabilities); the ROUTING lives here, pure and
 * shared by both hosts (UEV-13 parity).
 *
 * `web`   → open the BrowserFindBar (现状).
 * `pptx`  → the PPT search panel request (the panel subscribes the
 *           `viewerFindRequestAtomFamily` nonce in U6b; this unit only bumps).
 * `none`  → no operation — the nudge has no receiver on this tab kind.
 */

import type { BrowserAreaTabInfo } from '../../../shared/types'

export type FindRequestTarget = 'web' | 'pptx' | 'none'

/**
 * The NEW Office presentation extension (POO-304's viewer kind). The LEGACY
 * `.ppt` is NOT a target: those tabs carry the conversion face (U10), never
 * the viewer.
 */
const PPTX_EXTENSION = /\.pptx$/i

export function resolveFindRequestTarget(
  tab: Pick<BrowserAreaTabInfo, 'kind' | 'url' | 'title'> | null | undefined,
): FindRequestTarget {
  if (!tab) return 'none'
  if (tab.kind === 'web') return 'web'
  if (tab.kind !== 'file-html') return 'none'
  // File-tab titles are user-facing file names (`isPreviewableFileName` and
  // `legacyOfficeKind` key on them) — the extension decision rides the title
  // first, the url second (an unbound reference marker keeps the extension
  // only there).
  if (PPTX_EXTENSION.test(tab.title ?? '')) return 'pptx'
  if (PPTX_EXTENSION.test(tab.url ?? '')) return 'pptx'
  return 'none'
}
