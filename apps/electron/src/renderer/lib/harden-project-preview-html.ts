/**
 * POO-304 (D10 / 拍板点 1) — the shared hardening for UNTRUSTED project-file
 * HTML, extracted verbatim from ProjectAssetPreviewOverlay so the TAB path and
 * the overlay path run the SAME protection (U3: a project HTML in a file tab
 * renders through this hardened sandbox instead of widening the
 * `polo-file:` web-render scope — the cache directory is outside it by design).
 *
 * Isolation contract (POO-196 adjudication D3.1.7): a shared project file is
 * UNTRUSTED content. The document is rendered from `srcDoc` into a frame whose
 * sandbox keeps only `allow-scripts`, and a Content-Security-Policy `<meta>` is
 * injected as the first node of the document's own `<head>` (see
 * {@link hardenProjectPreviewHtml}) — a page cannot relax a policy that arrived
 * before it (browsers intersect policies, so a later `<meta>` can only tighten
 * it). The policy allows self-contained HTML to render (inline markup, inline
 * styles, inline scripts, data:/blob: images) and denies everything else —
 * remote fetch, images, frames, fonts, forms and base URLs all fall back to
 * `default-src 'none'`.
 *
 * An inline bootstrap script additionally blocks the vectors CSP cannot see:
 * `window.open`, `target=_blank/_top` link activation, form submits and
 * parent/top navigation attempts. Self-navigation of the frame itself has no
 * CSP lever, so link activation is prevented at the source.
 */

/** The policy string injected into every project HTML preview. */
export const PC_PREVIEW_CSP = [
  "default-src 'none'",
  "img-src data: blob:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

/**
 * Blocks the navigation/pop-up vectors a CSP cannot express. Runs first in the
 * document (injected before the content), so the page's own handlers can never
 * win the race.
 */
const PC_PREVIEW_GUARD_SCRIPT = `
(function () {
  try {
    window.open = function () {
      console.error('[preview-guard] window.open blocked');
      return null;
    };
    document.addEventListener('click', function (event) {
      var node = event.target;
      while (node && node !== document) {
        if (node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement) {
          event.preventDefault();
          event.stopPropagation();
          console.error('[preview-guard] link navigation blocked');
          return;
        }
        node = node.parentNode;
      }
    }, true);
    document.addEventListener('submit', function (event) {
      event.preventDefault();
      event.stopPropagation();
      console.error('[preview-guard] form submit blocked');
    }, true);
    document.addEventListener('auxclick', function (event) {
      if (event.button === 1) {
        event.preventDefault();
        event.stopPropagation();
        console.error('[preview-guard] middle-click navigation blocked');
      }
    }, true);
    // R-4: refresh metas are stripped before the sandbox sees the document;
    // this observer catches one re-appended after boot (script or parser).
    var removeRefreshMeta = function () {
      var metas = document.querySelectorAll('meta[http-equiv="refresh"], meta[http-equiv="Refresh"]');
      for (var i = 0; i < metas.length; i++) {
        metas[i].parentNode.removeChild(metas[i]);
        console.error('[preview-guard] meta refresh removed');
      }
    };
    removeRefreshMeta();
    try {
      new MutationObserver(removeRefreshMeta).observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {}
  } catch (error) {
    console.error('[preview-guard] init failed: ' + String(error));
  }
})();
`

/**
 * Hardens untrusted HTML: the policy `<meta>` and the guard script are
 * injected as the FIRST nodes of the document's OWN `<head>` (via DOMParser,
 * which never executes scripts or loads subresources), so a shared file that
 * ships a complete `<!doctype html><html><head>…` document keeps its shape and
 * cannot push our policy out of the head — browsers ignore CSP metas found in
 * the body, and intersect policies that do apply, so a page cannot relax one
 * that arrived before it.
 */
export function hardenProjectPreviewHtml(content: string): string {
  // A leading byte-order mark would precede the doctype and confuse parsing.
  const doc = new DOMParser().parseFromString(content.replace(/^﻿/, ''), 'text/html')
  // R-4 (POO-196 review): a `<meta http-equiv="refresh">` in untrusted HTML
  // navigates the sandboxed frame with no script and no CSP lever. The
  // main-process sub-frame guard is the second net (window-manager), but the
  // event it relies on is not guaranteed to fire for every refresh-scheduled
  // commit — so the deterministic fix happens here, in the document itself:
  // refresh metas never reach the sandbox at all.
  doc.querySelectorAll('meta[http-equiv], meta[httpEquiv]').forEach((node) => {
    if ((node.getAttribute('http-equiv') ?? '').trim().toLowerCase() === 'refresh') node.remove()
  })
  const head = doc.head
  if (head) {
    const guard = doc.createElement('script')
    guard.textContent = PC_PREVIEW_GUARD_SCRIPT
    const meta = doc.createElement('meta')
    meta.setAttribute('http-equiv', 'Content-Security-Policy')
    meta.setAttribute('content', PC_PREVIEW_CSP)
    head.insertBefore(meta, head.firstChild)
    // The guard is the second head node: it executes before any body script,
    // so the page's own handlers can never win the race.
    if (meta.nextSibling) head.insertBefore(guard, meta.nextSibling)
    else head.appendChild(guard)
  }
  return `<!doctype html>${doc.documentElement.outerHTML}`
}
