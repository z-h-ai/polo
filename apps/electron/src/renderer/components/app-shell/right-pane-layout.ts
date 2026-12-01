export const MIN_CHAT_WIDTH = 360

/** Collapse navigation before a side resource squeezes the editable chat below 360px.
 * Use expanded navigation widths so the decision remains stable after collapsing. */
export function shouldAutoHideNavigation(shellWidth: number, navigationWidth: number, rightPaneRatio: number): boolean {
  return shellWidth > 0 && (shellWidth < 768 || shellWidth * (1 - rightPaneRatio) - navigationWidth < MIN_CHAT_WIDTH)
}

/** POO-221 D7/D8: below this shell width the session list collapses into an overlay (unless pinned) and the right pane is clamped so the conversation keeps room. */
export const SMALL_DESKTOP_THRESHOLD = 1280

/** Conversation column floor while the right pane is open on a small desktop. */
export const SMALL_DESKTOP_MIN_CHAT_WIDTH = 560

/** The right pane never collapses below this while visible (the 768–800 band trades ≤32px of conversation for it). */
export const RIGHT_PANE_MIN_WIDTH = 240

/** Desktop but small: at/above the compact threshold (mirrors AppShell MOBILE_THRESHOLD), below SMALL_DESKTOP_THRESHOLD. */
export function isSmallDesktopWidth(shellWidth: number): boolean {
  return shellWidth >= 768 && shellWidth < SMALL_DESKTOP_THRESHOLD
}

/** Max right-pane width on a small desktop so the conversation keeps SMALL_DESKTOP_MIN_CHAT_WIDTH after `leftColumns` (sidebar + list + gaps + edge inset). Never below RIGHT_PANE_MIN_WIDTH. */
export function smallDesktopRightPaneMaxWidth(shellWidth: number, leftColumns: number): number {
  return Math.max(RIGHT_PANE_MIN_WIDTH, shellWidth - leftColumns - SMALL_DESKTOP_MIN_CHAT_WIDTH)
}
