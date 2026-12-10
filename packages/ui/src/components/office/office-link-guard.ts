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
 *   rendered document may move the app, and an EMPTY href (`href=""`, what
 *   docx-preview emits for a missing / non-External relationship) is a
 *   cancellation too, not a pass-through;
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
 * Resolve a `#hash` click INSIDE a rendered document: scroll to the element
 * carrying the target as its `id` (docx-preview renders Word bookmarks as
 * `<span id="{name}">`, and an internal hyperlink comes out as
 * `href="#{anchor}"`) or as a `name` attribute. Returns false when no target
 * exists — the caller keeps the event cancelled, nothing scrolls.
 *
 * U4b 复查 随批改进 6: document content is UNTRUSTED — a bookmark name can
 * carry raw control characters (`&#10;` in the docx XML becomes a literal
 * newline in the id/href). A newline inside the attribute-selector string is
 * a CSS syntax error and querySelector THREW an uncaught SyntaxError; the
 * control characters are now escaped for the selector AND the lookup is
 * wrapped — an unparseable selector just means "no target".
 */
export function scrollToDocumentAnchor(root: HTMLElement, hash: string): boolean {
  if (!hash) return false
  // Attribute-selector form with quote AND control-character escaping — no
  // CSS.escape dependency.
  const escaped = hash
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    // `\a ` is the CSS escape for a literal newline; the other C0 controls
    // use their hex form. Without this, a raw `\n` inside the string is a
    // selector syntax error.
    .replaceAll('\n', '\\a ')
    .replaceAll('\r', '\\d ')
    .replaceAll('\t', '\\9 ')
    // Remaining C0/C1 controls (except the ones above) → hex escapes.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, (char) => `\\${char.charCodeAt(0).toString(16)} `)
  let target: Element | null = null
  try {
    target = root.querySelector(`[id="${escaped}"], [name="${escaped}"]`)
  } catch {
    // An unparseable selector is just "no target" — never an uncaught throw
    // on the click path.
    return false
  }
  if (!target) return false
  target.scrollIntoView({ block: 'start' })
  return true
}

/**
 * Route clicks (CAPTURE phase — pinned: the pptx renderer's own text-link
 * handler stops propagation at the target, so a bubble-phase guard would
 * never see those events) on links inside a rendered document: external links
 * go to `external`, in-document anchors (`#bookmark`) to `internal` (return
 * true when the anchor EXISTS — the event is then stopped), anything else is
 * cancelled. Every hit is preventDefault-ed FIRST — including an empty href
 * (U4 review P1: docx-preview emits `href=""` for a missing / non-External
 * relationship, and an empty href navigates to the CURRENT url, i.e. a full
 * page reload). Returns the uninstall function.
 */
export function installLinkGuard(
  root: HTMLElement,
  external: (url: string) => void,
  internal?: (hash: string, link: Element) => boolean,
): () => void {
  const handle = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest('a, [href]') : null
    if (!link || !root.contains(link)) return
    // Nothing inside a document may navigate the app — cancel BEFORE any
    // routing decision, and before the empty-href bail-out below.
    event.preventDefault()
    const href = link.getAttribute('href') ?? link.getAttribute('xlink:href')
    if (!href) return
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
