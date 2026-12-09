/**
 * POO-304 (D8 ① / FP-21) — the untrusted-document link guard:
 *
 * - `javascript:` hrefs are preventDefault-ed (no script, no navigation);
 * - `#anchor` hrefs go to the internal hook and NEVER navigate (no default);
 * - http / https / mailto reach the host's url branch, everything else is
 *   cancelled (file:, data:, polo-file:, relative junk);
 * - middle-button auxclick is guarded like click;
 * - `safeExternalUrl` gates the patched react-xlsx `onOpenLink` callback.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/office-link-guard.test.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { installLinkGuard, safeDocumentLink, safeExternalUrl } = await import('../office-link-guard')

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
