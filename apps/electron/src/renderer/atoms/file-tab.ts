/**
 * POO-265 U8b — file tab UI state that crosses the chrome/content boundary.
 *
 * The 「⋯」 menu lives in the nav row (chrome — BrowserAreaNavRow) while the
 * view-source overlay lives in the content slot (FileTabContent). The menu
 * item only flips this atom-family entry keyed by the tab id; the content
 * slot reads it and withdraws / re-attaches the native view around the
 * source overlay. Same ambient-store discipline as the rest of the atoms:
 * entries are read through `useAtomValue` / the `<JotaiProvider>` store, and
 * stale entries for closed tabs are garbage-collected by jotai's default
 * atomFamily ref-counting (no manual lifecycle — nothing persists beyond the
 * tab).
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'

/** View-source overlay shown instead of the native document (per file tab; default off). */
export const fileTabSourceModeAtomFamily = atomFamily((tabId: string) => atom(false))

/**
 * POO-450 (U11): the file area's history-versions panel (local/session file
 * tabs only — the 「⋯」 menu's last item flips this per-tab entry; the content
 * slot reads it and overlays the panel INSIDE the file area DOM, never a body
 * portal). Same lifecycle discipline as the source-mode family above.
 */
export const fileTabHistoryPanelAtomFamily = atomFamily((tabId: string) => atom(false))
