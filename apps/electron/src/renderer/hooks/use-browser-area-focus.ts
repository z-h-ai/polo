/**
 * POO-265 U7 (Plan decision J): report 「焦点在区域」 to Main.
 *
 * The area root carries `tabIndex={-1}` — clicking blank chrome (content-slot
 * whitespace, the tab row background) lands focus ON the root, which counts as
 * inside the area. `focusin` / `focusout` are tracked on the DOCUMENT so a
 * focus move BETWEEN two area descendants never flickers false; `focusout`'s
 * relatedTarget is checked first and, when it is null (programmatic focus to
 * `body`), the post-move `document.activeElement` settles it. Main answers
 * ⌘W with the default window-close when the last report was false — the
 * reports are the ONLY renderer-side shortcut involvement (the keys
 * themselves are matched in the main-process `before-input-event`).
 *
 * Unmount reports `focused: false` (the pane folding / the carrier closing
 * must not leave Main believing the area still holds focus).
 *
 * `sync` is the host's EXISTING `useBrowserAreaSync` instance — this hook must
 * not mount a second one (the ⌘F / ⌘L nudge subscriptions are options on the
 * host's instance; a second instance would double-fire them).
 */

import { useEffect, useRef } from 'react'
import type { BrowserAreaSyncControls } from './use-browser-area-sync'

export interface UseBrowserAreaFocusReportingOptions {
  sessionId: string | null
  /** The area root (`tabIndex={-1}` is the caller's markup job). */
  rootRef: React.RefObject<HTMLElement | null>
  /** The host's existing sync surface (only `setAreaFocus` is used). */
  sync: Pick<BrowserAreaSyncControls, 'setAreaFocus'>
}

export function useBrowserAreaFocusReporting({
  sessionId,
  rootRef,
  sync,
}: UseBrowserAreaFocusReportingOptions): void {
  const syncRef = useRef(sync)
  syncRef.current = sync
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let focused = false

    const report = (next: boolean): void => {
      if (focused === next) return
      focused = next
      const sid = sessionRef.current
      if (!sid) return
      void syncRef.current.setAreaFocus(sid, next).catch(() => {})
    }

    const isInside = (node: EventTarget | null): boolean =>
      node instanceof Node && root.contains(node)

    const onFocusIn = (event: FocusEvent): void => {
      if (!isInside(event.target)) return
      report(true)
    }
    const onFocusOut = (event: FocusEvent): void => {
      if (!focused) return
      if (!isInside(event.target)) return
      // A move into a sibling area descendant is not a leave — focusout fires
      // BEFORE the new focusin, so consult relatedTarget; when it is null
      // (programmatic focus to body) the settled activeElement decides.
      if (isInside(event.relatedTarget)) return
      if (event.relatedTarget === null) {
        setTimeout(() => {
          if (!isInside(document.activeElement)) report(false)
        }, 0)
      } else {
        report(false)
      }
    }

    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      // The area surface going away always ends the focused period.
      if (focused) {
        const sid = sessionRef.current
        if (sid) void syncRef.current.setAreaFocus(sid, false).catch(() => {})
        focused = false
      }
    }
  }, [rootRef])
}
