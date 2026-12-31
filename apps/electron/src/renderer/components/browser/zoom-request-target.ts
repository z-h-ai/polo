/**
 * POO-585 (plan §1-③) — which BUILT-IN VIEWER a zoom shortcut nudge lands on,
 * pure. Main's `dispatchAreaShortcut` re-routes ⌘+/−/0 away from
 * `bpm.setTabZoom` when the area's active tab is a file tab that is NOT a
 * browser-rendered document (a rendered document still owns zoom through its
 * pageView; web/canvas tabs keep the old channel entirely) — the renderer
 * host resolves the tab to a viewer kind with this function and forwards the
 * nudge to the viewer chrome registry (`registry.requestZoom`), which the
 * mounted viewer answers through `useViewerChromeZoom` (seen-`n` discipline —
 * no replay of pre-mount requests).
 *
 * The verdict is BY EXTENSION over the tab's absolute path: pdf → the paged
 * PDF viewer, image → the image overlay, the NEW office formats → the office
 * renderer. Everything else (markdown, plain text, code/JSON, unknown
 * binaries, rendered documents, web/canvas tabs) is `'none'` — a nudge for it
 * is a renderer-side no-op (Main already decided not to setTabZoom it).
 */

import { classifyFile } from '@polo-ai/ui'
import type { BrowserAreaTabInfo } from '../../../shared/types'
import { officePreviewKind } from './OfficeDocumentView'
import { isFileTabRenderedDocument, fileTabPathFromUrl } from './file-tab-menu-items'

/** The viewer a zoom nudge targets: the three zoomable built-ins, or none. */
export type ZoomRequestTarget = 'pdf' | 'image' | 'office' | 'none'

/** The tab fields the resolution reads (the mirror's BrowserAreaTabInfo shape). */
export type ZoomRequestTab = Pick<BrowserAreaTabInfo, 'url' | 'kind'>

/**
 * The zoom target for a tab. `polo-file://` rendered documents and every
 * non-`file-html` tab are `'none'`; viewer tabs classify by extension
 * (`officePreviewKind` wins nothing over classifyFile — the two sets are
 * disjoint; order is only readability).
 */
export function resolveZoomRequestTarget(tab: ZoomRequestTab | null | undefined): ZoomRequestTarget {
  if (!tab || tab.kind !== 'file-html') return 'none'
  if (isFileTabRenderedDocument(tab.url)) return 'none'
  const path = fileTabPathFromUrl(tab.url)
  if (officePreviewKind(path)) return 'office'
  const classification = classifyFile(path)
  if (classification.type === 'pdf') return 'pdf'
  if (classification.type === 'image') return 'image'
  return 'none'
}
