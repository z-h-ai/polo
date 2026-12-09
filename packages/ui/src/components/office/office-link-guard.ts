/**
 * POO-304 (D8 ① / FP-21) — untrusted-document link guard for the Office
 * preview roots.
 *
 * Document content is UNTRUSTED (Spec 第四节): a `javascript:` hyperlink in a
 * docx executes script on click under Polo's CSP (`'unsafe-inline'`), so the
 * renderer must never let an anchor navigation happen. Ported from ZCode's
 * `office-runtime/ui/dom.ts` (MIT, per the spike REPORT Q4 「照着做」):
 *
 * - a CAPTURE-phase click (and middle-click auxclick) listener on the preview
 *   root; every hit on `a, [href]` is preventDefault-ed FIRST — nothing in a
 *   rendered document may move the app;
 * - `#fragment` hrefs go to the `internal` hook (in-document anchor scroll),
 *   and only when it CLAIMS the target is the event also stopped;
 * - http / https / mailto reach `external` — the host's url branch
 *   (`createChatLinkOpener`: browser-area tab for http(s), external open for
 *   the registered schemes);
 * - everything else (`javascript:`, `file:`, `data:`, `polo-file:`, relative
 *   junk) is silently cancelled;
 * - the SAME `safeExternalUrl` gates react-xlsx's patched `onOpenLink`
 *   callback (canvas cells bypass anchors entirely, so the click guard alone
 *   cannot cover them).
 */

/** Only http(s) and mailto leave the document; everything else is blocked. */
export function safeExternalUrl(href: string | null | undefined): string | null {
  if (!href) return null
  try {
    const url = new URL(href, 'https://invalid.invalid/')
    // A href that only resolves against a base (relative junk) never passes.
    if (url.hostname === 'invalid.invalid') return null
    return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:'
      ? url.href
      : null
  } catch {
    return null
  }
}

/**
 * Route clicks (capture phase) on links inside a rendered document: external
 * links go to `external`, in-document anchors (`#bookmark`) to `internal`
 * (return true when the anchor EXISTS — the event is then stopped), anything
 * else is cancelled. Returns the uninstall function.
 */
export function installLinkGuard(
  root: HTMLElement,
  external: (url: string) => void,
  internal?: (hash: string, link: Element) => boolean,
): () => void {
  const handle = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest('a, [href]') : null
    if (!link || !root.contains(link)) return
    const href = link.getAttribute('href') ?? link.getAttribute('xlink:href')
    if (!href) return
    // Nothing inside a document may navigate the app — cancel BEFORE routing.
    event.preventDefault()
    if (href.startsWith('#')) {
      if (internal?.(href.slice(1), link)) event.stopPropagation()
      return
    }
    const url = safeExternalUrl(href)
    if (url) {
      event.stopPropagation()
      external(url)
    }
  }
  // click covers left-clicks and keyboard activation; auxclick covers the
  // middle button (a document link must not open a second target either).
  root.addEventListener('click', handle, true)
  root.addEventListener('auxclick', handle, true)
  return () => {
    root.removeEventListener('click', handle, true)
    root.removeEventListener('auxclick', handle, true)
  }
}

/** Validate a hyperlink handed over by a viewer library (react-xlsx's patched
 * `onOpenLink`): http/https/mailto pass, anything else returns null. */
export function safeDocumentLink(href: string): string | null {
  return safeExternalUrl(href)
}
