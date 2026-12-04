/**
 * POO-267: decision table + invariant for resolveBrowserNavigationUrl.
 *
 * Invariant under test: the string handed to loadURL by navigate() is ALWAYS
 * one of —
 *   ① a string whose protocol is http: / https:
 *   ② a string starting with `about:` (any case)
 *   ③ a string starting with the deep-link scheme prefix
 *   ④ an `https://…` string the resolver itself assembled (host / search)
 * Any input carrying a protocol prefix outside the allowlist resolves to
 * `{ ok: false }` and never produces a URL at all.
 */

import { describe, it, expect } from 'bun:test'
import {
  resolveBrowserNavigationUrl,
  BrowserNavigationBlockedError,
  POLO_AI_DEEPLINK_SCHEME_PREFIX,
  isPageNavigationProtocolAllowed,
} from '../browser-navigation-scheme'
import { BROWSER_NAVIGATE_BLOCKED_TAG } from '../../shared/browser-navigation'

const DEEPLINK_PREFIX_LOWER = POLO_AI_DEEPLINK_SCHEME_PREFIX.toLowerCase()
const deeplink = (rest: string) => `${POLO_AI_DEEPLINK_SCHEME_PREFIX}${rest}`

/** True when a resolved URL satisfies invariant ①–④ from the design. */
function satisfiesLoadUrlInvariant(url: string): boolean {
  if (/^about:/i.test(url)) return true
  if (url.toLowerCase().startsWith(DEEPLINK_PREFIX_LOWER)) return true
  if (/^https?:/i.test(url)) return true
  return false
}

describe('resolveBrowserNavigationUrl — allowed inputs', () => {
  const allowed: Array<[string, string]> = [
    ['https://example.com', 'https://example.com'],
    ['http://example.com/a?b=1', 'http://example.com/a?b=1'],
    ['about:blank', 'about:blank'],
    ['ABOUT:blank', 'ABOUT:blank'],
    [deeplink('x/y'), deeplink('x/y')],
    ['localhost:3000', 'https://localhost:3000'],
    ['127.0.0.1:8080', 'https://127.0.0.1:8080'],
    ['example.com', 'https://example.com'],
    ['example.com:8443/x', 'https://example.com:8443/x'],
    ['example.com/path', 'https://example.com/path'],
    // No `//` after the scheme — still an allowed protocol.
    ['https:example.com', 'https:example.com'],
  ]

  for (const [input, expectedUrl] of allowed) {
    it(`allows ${JSON.stringify(input)}`, () => {
      const result = resolveBrowserNavigationUrl(input)
      expect(result).toEqual({ ok: true, url: expectedUrl })
    })
  }

  it('strips whitespace and line breaks before judging schemes', () => {
    expect(resolveBrowserNavigationUrl('  https://example.com  ')).toEqual({ ok: true, url: 'https://example.com' })
  })
})

describe('resolveBrowserNavigationUrl — search fallback (legacy behavior)', () => {
  it('turns plain text into a DuckDuckGo search', () => {
    expect(resolveBrowserNavigationUrl('hello world')).toEqual({
      ok: true,
      url: 'https://duckduckgo.com/?q=hello%20world',
    })
  })

  it('turns multi-word queries into a DuckDuckGo search', () => {
    expect(resolveBrowserNavigationUrl('npm react')).toEqual({
      ok: true,
      url: 'https://duckduckgo.com/?q=npm%20react',
    })
  })
})

describe('resolveBrowserNavigationUrl — blocked protocols', () => {
  const blocked: Array<[string, string]> = [
    ['file:///etc/hosts', 'file:'],
    ['file:/etc/hosts', 'file:'],
    ['FILE:///etc/hosts', 'file:'],
    [' file:///etc/hosts', 'file:'],
    ['\tfile:///etc/hosts', 'file:'],
    // Chromium strips embedded tabs/newlines when parsing — must not bypass.
    ['fi\tle:///etc/hosts', 'file:'],
    ['fi\nle:///etc/hosts', 'file:'],
    ['javascript:alert(1)', 'javascript:'],
    ['javascript://x', 'javascript:'],
    ['data:text/html,<script>1</script>', 'data:'],
    ['blob:https://example.com/x', 'blob:'],
    ['ftp://example.com', 'ftp:'],
    ['mailto:a@b.c', 'mailto:'],
    ['view-source:file:///etc/hosts', 'view-source:'],
    ['view-source:https://example.com', 'view-source:'],
    ['chrome://settings', 'chrome:'],
    ['devtools://devtools', 'devtools:'],
    // Single-slash scheme: no `://`, rejected (previously fell into host/search guessing).
    ['foo:bar', 'foo:'],
  ]

  for (const [input, protocol] of blocked) {
    it(`blocks ${JSON.stringify(input)} as ${protocol}`, () => {
      const result = resolveBrowserNavigationUrl(input)
      expect(result).toEqual({ ok: false, protocol })
    })
  }
})

describe('resolveBrowserNavigationUrl — loadURL invariant', () => {
  // Deliberately hostile mix: casing tricks, control characters, prefix
  // stacking, host look-alikes, whitespace, and plain garbage.
  const hostileInputs = [
    'https://example.com',
    'HTTP://EXAMPLE.COM/PATH',
    'https:example.com',
    'http:/single-slash.example.com',
    'about:blank',
    '  about:blank  ',
    'ABOUT:BLANK',
    deeplink('join/some-token'),
    `  ${POLO_AI_DEEPLINK_SCHEME_PREFIX}settings`,
    'localhost',
    'localhost:3000/admin',
    '10.0.0.1:9000',
    'sub.domain.example.com/a/b?c=d',
    'hello world',
    'npm react',
    'file:///etc/hosts',
    'file:/etc/passwd',
    'FILE:///C:/Windows/system32/config',
    ' file:///etc/hosts',
    '\tfile:///etc/hosts',
    '\nfile:///etc/hosts',
    'fi\tle:///etc/hosts',
    'fi\rle:///etc/hosts',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'javascript://comment%0aalert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:text/html,<script>1</script>',
    'blob:https://example.com/uuid',
    'ftp://example.com',
    'mailto:a@b.c',
    'view-source:file:///etc/hosts',
    'view-source:https://example.com',
    'view-source:javascript:alert(1)',
    'chrome://settings',
    'devtools://devtools',
    'foo:bar',
    'file ://x',
    ':not-a-scheme',
    '123',
    'file',
    '',
    '   ',
  ]

  for (const input of hostileInputs) {
    it(`keeps ${JSON.stringify(input)} within the invariant`, () => {
      const result = resolveBrowserNavigationUrl(input)
      if (result.ok) {
        expect(satisfiesLoadUrlInvariant(result.url)).toBe(true)
      } else {
        expect(result.protocol).toMatch(/^[a-z][a-z0-9+.-]*:$/)
        expect(isPageNavigationProtocolAllowed(result.protocol)).toBe(false)
      }
    })
  }
})

describe('BrowserNavigationBlockedError', () => {
  it('carries the shared tag, protocol, and no raw input', () => {
    const error = new BrowserNavigationBlockedError('file:')
    expect(error.code).toBe('BROWSER_NAVIGATE_BLOCKED')
    expect(error.protocol).toBe('file:')
    expect(error.name).toBe('BrowserNavigationBlockedError')
    expect(error.message.startsWith(BROWSER_NAVIGATE_BLOCKED_TAG)).toBe(true)
    expect(error.message).toContain('"file:"')
    expect(error.message).toContain('http:')
    expect(error.message).toContain('https:')
    expect(error.message).toContain('about:')
    expect(error.message).toContain(`${POLO_AI_DEEPLINK_SCHEME_PREFIX.replace(/:\/\/$/, '')}:// deep links`)
    // The message never echoes user input (may contain local paths).
    expect(error.message).not.toContain('/etc/hosts')
  })

  it('is an Error instance so existing tool error wrapping applies', () => {
    expect(new BrowserNavigationBlockedError('file:')).toBeInstanceOf(Error)
  })
})
