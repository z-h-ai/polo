/**
 * POO-449 U3 (BUG-053) — the ⌘F request channel for VIEWER tabs.
 *
 * Main nudges the hosting renderer on every ⌘F fired on one of the area's
 * webContents (it does not know renderer-side viewer capabilities — the
 * ROUTING decision lives in `resolveFindRequestTarget`). A web tab opens the
 * `BrowserFindBar` (现状); a pptx file tab bumps the nonce of its atom here,
 * and the PPT search panel (U6b) subscribes with the same family key to
 * open/focus per bump. Every other tab kind has no find receiver.
 */

import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'

/** One request counter per tab id — bumps are the find requests. */
export const viewerFindRequestAtomFamily = atomFamily((tabId: string) => atom(0))
