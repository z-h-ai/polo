/**
 * POO-265 U4b r1 M3 — transition-period handoff (U8b deletes this together
 * with the file-preview slot).
 *
 * Spec D3: presenting the conversation's browser area must display its tab —
 * the legacy file-preview slot may not keep occupying the right pane while
 * the area is open. The baseline expressed this as `onBrowserPresented:
 * contextValue.onHideFilePreview` on the retired `useSidebarBrowserSync`;
 * the area link path (App openUrl → Main openUrl) has no presentation
 * callback, so AppShellContent derives the handoff from the mirror: whenever
 * the area is open AND a preview is visible, hide the preview.
 *
 * Deliberately no dependency array: the invariant is re-checked on every
 * render (a no-op once the preview is gone), which also covers clicking a
 * link while the area is ALREADY open — there is no open transition to
 * observe in that flow.
 */

import { useEffect, useRef } from 'react'

export function useFilePreviewAreaHandoff(input: {
  sessionAreaOpen: boolean
  filePreviewVisible: boolean
  onHideFilePreview?: (() => void) | undefined
}): void {
  const inputRef = useRef(input)
  inputRef.current = input
  useEffect(() => {
    const { sessionAreaOpen, filePreviewVisible, onHideFilePreview } = inputRef.current
    if (sessionAreaOpen && filePreviewVisible) onHideFilePreview?.()
  })
}
