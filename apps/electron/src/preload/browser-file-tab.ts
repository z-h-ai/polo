/**
 * Preload script for FILE tabs (POO-265 U8, Plan decision F "可信点击").
 *
 * Runs in the ISOLATED world of every frame of a file tab's page view
 * (main frame, local iframes and `srcdoc` frames — `nodeIntegrationInSubFrames`
 * is only there to put THIS preload into sub frames; sandbox and
 * contextIsolation stay on and no Node is exposed).
 *
 * Deliberately does NOT call `contextBridge.exposeInMainWorld` — the page's
 * main world gains NO new global (Spec D9 "不获得任何桥接 preload"). The
 * only channel to Main is `ipcRenderer.send` on one channel:
 *
 *   browser-file-tab:trusted-click  { url, occurredAt, frameUrl }
 *
 * Capture-phase `click` / `auxclick` listeners catch REAL user activations
 * (`event.isTrusted`) on http(s) / `polo-file:` anchors and `preventDefault()`
 * them BEFORE any navigation starts, then report to Main — which validates
 * the sender and performs the follow-up (http(s) → new web tab, `polo-file:`
 * → openFile). Script-initiated navigations (location.href, .click(),
 * meta refresh, window.open, mailto: etc.) never produce a trusted event,
 * so they find no record and are denied by the pure-deny navigation rules.
 * Middle clicks arrive as `auxclick` button 1; ⌘/Ctrl-clicks as `click`
 * with modifiers — both handled exactly like a plain click. Right clicks
 * (button 2) stay with the context menu.
 */

import { ipcRenderer } from 'electron'

/** Exported for the unit test's shape assertion — the bundle uses it internally. */
export const TRUSTED_CLICK_CHANNEL = 'browser-file-tab:trusted-click'

/** Anchor targets this preload reports — http(s) and the file scheme only. */
function isReportableUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:' || protocol === 'polo-file:'
  } catch {
    return false
  }
}

/**
 * r1 Minor2: a href that only changes the fragment (or the query — both are
 * meaningless on `polo-file:` URLs, the handler serves the pathname) targets
 * THIS document. Reporting it would preventDefault the click and kill the
 * engine's own same-document behavior (in-page anchor scrolling), so such
 * anchors are left entirely to the engine — no preventDefault, no report.
 */
function isSameDocumentTarget(resolved: string): boolean {
  try {
    const target = new URL(resolved)
    const current = new URL(window.location.href)
    target.hash = ''
    target.search = ''
    current.hash = ''
    current.search = ''
    return target.href === current.href
  } catch {
    return false
  }
}

/**
 * The base URL this frame's anchor hrefs resolve against. `about:srcdoc` (and
 * `about:blank`) frames have no usable hierarchical base of their own — the
 * HTML spec gives such a document its PARENT's base URL, so relative anchors
 * in embedded content resolve against the embedding document. Resolving
 * against `about:srcdoc` throws, which silently disabled reporting (and
 * therefore trusted-click handling) for every relative anchor in a srcdoc
 * frame — found by BROWSER-02 (r1 follow-up; P4's probe only used absolute
 * srcdoc hrefs and missed it). A cross-origin parent is unreadable and leaves
 * the resolution to fail closed.
 */
function documentBase(): string {
  try {
    if (window !== window.parent) return window.parent.location.href
  } catch { /* cross-origin parent — no usable base */ }
  return window.location.href
}

/** The closest anchor href (attribute, not the resolved property) or null. */
function anchorHref(target: EventTarget | null): string | null {
  const element = target as Element | null
  if (!element || typeof (element as Element).closest !== 'function') return null
  const anchor = element.closest('a[href]')
  if (!anchor) return null
  const href = anchor.getAttribute('href')
  return href && href.length > 0 ? href : null
}

/** One listener for click AND auxclick — capture phase, every frame. */
function handleAnchorActivation(event: MouseEvent): void {
  // Right button belongs to the context menu; nothing else is a link activation.
  if (event.button !== 0 && event.button !== 1) return
  // Only REAL user activations are recorded — script .click() is isTrusted:false.
  if (!event.isTrusted) return
  const href = anchorHref(event.target)
  if (!href) return
  // Resolve against this frame's document base (relative links,
  // protocol-relative; srcdoc/about:blank frames inherit the parent's base).
  let resolved: string
  try {
    resolved = new URL(href, documentBase()).href
  } catch {
    return
  }
  if (!isReportableUrl(resolved)) return
  // Fragment/query-only targets are this document — the engine's own
  // same-document navigation must not be prevented (r1 Minor2).
  if (isSameDocumentTarget(resolved)) return
  // The anchor must never navigate on its own — Main performs the follow-up
  // (new web tab / openFile) once the report passes sender validation.
  event.preventDefault()
  ipcRenderer.send(TRUSTED_CLICK_CHANNEL, {
    url: resolved,
    occurredAt: Date.now(),
    frameUrl: window.location.href,
  })
}

window.addEventListener('click', handleAnchorActivation, true)
window.addEventListener('auxclick', handleAnchorActivation, true)

