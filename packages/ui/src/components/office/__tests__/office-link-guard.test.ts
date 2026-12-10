/**
 * POO-304 (D8 ① / FP-21) — the untrusted-document link guard:
 *
 * - `javascript:` hrefs are preventDefault-ed (no script, no navigation);
 * - an EMPTY href (docx-preview's `href=""` for missing relations) is
 *   cancelled too — it would otherwise navigate to the CURRENT url;
 * - `#anchor` hrefs go to the internal hook and NEVER navigate (no default);
 * - http / https / mailto reach the host's url branch, everything else is
 *   cancelled (file:, data:, polo-file:, relative junk);
 * - middle-button auxclick is guarded like click;
 * - the listeners are pinned to the CAPTURE phase (a target-phase
 *   stopPropagation — the pptx library's own handler — cannot hide clicks);
 * - `scrollToDocumentAnchor` resolves Word bookmark ids/names;
 * - `safeExternalUrl` gates the patched react-xlsx `onOpenLink` callback.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/office-link-guard.test.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { installLinkGuard, safeDocumentLink, safeExternalUrl, scrollToDocumentAnchor } = await import(
  '../office-link-guard'
)

afterEach(() => {
  document.body.replaceChildren()
})

/** A minimal document root with one anchor per href. */
function mountRoot(href: string): { root: HTMLDivElement; link: HTMLAnchorElement } {
  const root = document.createElement('div')
  const link = document.createElement('a')
  link.setAttribute('href', href)
  link.textContent = 'trigger'
  root.appendChild(link)
  document.body.appendChild(root)
  return { root, link }
}

function click(link: Element, type: 'click' | 'auxclick' = 'click'): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'auxclick' ? 1 : 0 })
  link.dispatchEvent(event)
  return event
}

describe('installLinkGuard', () => {
  it('cancels javascript: clicks — no navigation, no external hand-off', () => {
    const { root, link } = mountRoot('javascript:alert(1)')
    const externals: string[] = []
    installLinkGuard(root, (url) => externals.push(url))
    const event = click(link)
    expect(event.defaultPrevented).toBe(true)
    expect(externals).toEqual([])
    document.body.replaceChildren()
  })

  it('routes http and https and mailto to the url branch and stops propagation', () => {
    // url.href normalizes (non-ASCII percent-encodes) — the pure-ASCII ones
    // come back verbatim, the CJK one by its https prefix.
    for (const [href, routed] of [
      ['http://example.com/a?b=1', 'http://example.com/a?b=1'],
      ['https://example.cn/文档', 'https://example.cn/%E6%96%87%E6%A1%A3'],
      ['mailto:someone@example.com', 'mailto:someone@example.com'],
    ] as const) {
      const { root, link } = mountRoot(href)
      const externals: string[] = []
      installLinkGuard(root, (url) => externals.push(url))
      const event = click(link)
      expect(event.defaultPrevented).toBe(true)
      expect(externals).toEqual([routed])
      document.body.replaceChildren()
    }
  })

  it('cancels file:, data:, polo-file: and relative hrefs without routing', () => {
    for (const href of ['file:///etc/passwd', 'data:text/html,<script>alert(1)</script>', 'polo-file://project/x', 'other-document.docx', '/local/path']) {
      const { root, link } = mountRoot(href)
      const externals: string[] = []
      installLinkGuard(root, (url) => externals.push(url))
      const event = click(link)
      expect(event.defaultPrevented).toBe(true)
      expect(externals).toEqual([])
      document.body.replaceChildren()
    }
  })

  it('an #anchor goes to the internal hook and never navigates', () => {
    const { root, link } = mountRoot('#summary-2')
    const externals: string[] = []
    const internals: string[] = []
    installLinkGuard(root, (url) => externals.push(url), (hash) => {
      internals.push(hash)
      return true
    })
    const event = click(link)
    expect(event.defaultPrevented).toBe(true)
    expect(internals).toEqual(['summary-2'])
    expect(externals).toEqual([])
    document.body.replaceChildren()
  })

  it('an #anchor the internal hook cannot claim stays cancelled and lets the event bubble', () => {
    const { root, link } = mountRoot('#missing')
    installLinkGuard(root, () => {}, () => false)
    const event = click(link)
    expect(event.defaultPrevented).toBe(true)
    document.body.replaceChildren()
  })

  it('the middle button (auxclick) is guarded like a click', () => {
    const { root, link } = mountRoot('https://example.com/middle')
    const externals: string[] = []
    installLinkGuard(root, (url) => externals.push(url))
    const event = click(link, 'auxclick')
    expect(event.defaultPrevented).toBe(true)
    expect(externals).toEqual(['https://example.com/middle'])

    const blocked = mountRoot('javascript:alert(1)')
    installLinkGuard(blocked.root, (url) => externals.push(url))
    expect(click(blocked.link, 'auxclick').defaultPrevented).toBe(true)
    expect(externals).toEqual(['https://example.com/middle'])
    document.body.replaceChildren()
  })

  it('a click outside any link and outside the root is left alone', () => {
    const { root } = mountRoot('https://example.com/')
    const externals: string[] = []
    installLinkGuard(root, (url) => externals.push(url))
    const elsewhere = document.createElement('span')
    document.body.appendChild(elsewhere)
    const event = click(elsewhere)
    expect(event.defaultPrevented).toBe(false)
    expect(externals).toEqual([])
    document.body.replaceChildren()
  })

  it('the uninstaller restores native behaviour', () => {
    const { root, link } = mountRoot('https://example.com/')
    const externals: string[] = []
    const unguard = installLinkGuard(root, (url) => externals.push(url))
    unguard()
    expect(click(link).defaultPrevented).toBe(false)
    expect(externals).toEqual([])
    document.body.replaceChildren()
  })

  it('an EMPTY href is cancelled, not passed through (docx-preview href="" shape)', () => {
    // docx-preview emits `href=""` for a missing / non-External relationship
    // (dist/docx-preview.mjs renderHyperlink) — an empty href would otherwise
    // navigate to the CURRENT url (a full page reload; Polo's will-navigate
    // lets app URLs through).
    const { root, link } = mountRoot('')
    const externals: string[] = []
    const internals: string[] = []
    installLinkGuard(root, (url) => externals.push(url), (hash) => {
      internals.push(hash)
      return false
    })
    const event = click(link)
    expect(event.defaultPrevented).toBe(true)
    expect(externals).toEqual([])
    expect(internals).toEqual([])
    document.body.replaceChildren()
  })

  it('the guard runs in the CAPTURE phase — a target-phase stopPropagation cannot hide the event', () => {
    // The pptx renderer's own text-link handler stops propagation at the
    // TARGET (library code) — a bubble-phase guard would never see those
    // clicks. This test goes red if the listeners ever move to the bubble
    // phase.
    const { root, link } = mountRoot('https://example.com/behind-stop')
    link.addEventListener('click', (event) => event.stopPropagation())
    const externals: string[] = []
    installLinkGuard(root, (url) => externals.push(url))
    const event = click(link)
    expect(event.defaultPrevented).toBe(true)
    expect(externals).toEqual(['https://example.com/behind-stop'])
    document.body.replaceChildren()
  })
})

describe('scrollToDocumentAnchor (docx #bookmark 文档内定位)', () => {
  it('scrolls to the bookmark element and claims the hash', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>前言</p><span id="summary-2">第二章</span>'
    document.body.appendChild(root)
    let scrolled: Element | null = null
    const target = root.querySelector('#summary-2')!
    target.scrollIntoView = ((options?: unknown) => {
      scrolled = target
      void options
    }) as typeof target.scrollIntoView
    expect(scrollToDocumentAnchor(root, 'summary-2')).toBe(true)
    expect(scrolled).toBe(target)
    document.body.replaceChildren()
  })

  it('resolves a name attribute too, and rejects missing targets', () => {
    const root = document.createElement('div')
    root.innerHTML = '<a name="tbl-price"></a>'
    document.body.appendChild(root)
    const named = root.querySelector('[name="tbl-price"]')!
    named.scrollIntoView = () => {}
    expect(scrollToDocumentAnchor(root, 'tbl-price')).toBe(true)
    expect(scrollToDocumentAnchor(root, 'missing-anchor')).toBe(false)
    expect(scrollToDocumentAnchor(root, '')).toBe(false)
    document.body.replaceChildren()
  })

  it('U4b 随批改进 6: a bookmark name carrying control characters never throws (docx &#10; → literal newline)', () => {
    // Untrusted document content: a Word bookmark name can carry raw control
    // characters after entity decoding. In REAL Chromium a raw newline inside
    // the attribute-selector string is a CSS syntax error — the lookup now
    // both escapes the characters and catches any unparseable selector.
    const root = document.createElement('div')
    root.innerHTML = '<p>前言</p>'
    document.body.appendChild(root)
    expect(() => scrollToDocumentAnchor(root, 'book\nmark')).not.toThrow()
    expect(scrollToDocumentAnchor(root, 'book\nmark')).toBe(false)
    expect(() => scrollToDocumentAnchor(root, 'weird\r\t\u0001name')).not.toThrow()
    expect(scrollToDocumentAnchor(root, 'weird\r\t\u0001name')).toBe(false)
    document.body.replaceChildren()
  })

  it('U4b 随批改进 6: a bookmark whose id DOES carry a newline is still found through the escaped selector', () => {
    const root = document.createElement('div')
    root.innerHTML = '<span id="broken&#10;anchor">第二章</span>'
    document.body.appendChild(root)
    const target = root.querySelector('span')!
    let scrolled: Element | null = null
    target.scrollIntoView = ((options?: unknown) => {
      scrolled = target
      void options
    }) as typeof target.scrollIntoView
    expect(scrollToDocumentAnchor(root, 'broken\nanchor')).toBe(true)
    expect(scrolled).toBe(target)
    // Quote-escaped names stay on the no-throw path too (a selector parser
    // that rejects the escaped form — happy-dom does; Chromium resolves it —
    // just answers "no target"; the click never crashes).
    const quoted = document.createElement('span')
    quoted.setAttribute('id', 'say "hi"')
    root.appendChild(quoted)
    expect(() => scrollToDocumentAnchor(root, 'say "hi"')).not.toThrow()
    document.body.replaceChildren()
  })
})

describe('safeExternalUrl / safeDocumentLink (xlsx onOpenLink gate)', () => {
  it('passes only http, https and mailto', () => {
    // url.href normalizes (non-ASCII paths percent-encode) — judge by prefix
    // and by NOT being null.
    expect(safeDocumentLink('https://example.com/报表')?.startsWith('https://example.com/')).toBe(true)
    expect(safeExternalUrl('http://example.com')).toBe('http://example.com/')
    expect(safeExternalUrl('mailto:a@b.c')).toBe('mailto:a@b.c')
  })

  it('rejects script-ish, local and relative targets', () => {
    expect(safeDocumentLink('javascript:alert(1)')).toBeNull()
    expect(safeExternalUrl('file:///etc/passwd')).toBeNull()
    expect(safeExternalUrl('data:text/html,x')).toBeNull()
    expect(safeExternalUrl('polo-file://project/x')).toBeNull()
    expect(safeExternalUrl('relative.html')).toBeNull()
    expect(safeExternalUrl('')).toBeNull()
    expect(safeExternalUrl(null)).toBeNull()
    // Control characters cannot smuggle a scheme past a lenient parser.
    expect(safeDocumentLink('java\nscript:alert(1)')).toBeNull()
  })
})
