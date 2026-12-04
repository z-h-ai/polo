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
  resolveDeepLinkSchemeName,
  BrowserNavigationBlockedError,
  POLO_AI_DEEPLINK_SCHEME_PREFIX,
  isPageNavigationProtocolAllowed,
} from '../browser-navigation-scheme'
import { BROWSER_NAVIGATE_BLOCKED_TAG, hasUrlScheme } from '../../shared/browser-navigation'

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

// Review M-3: decision-table gap closures. Every entry was measured against
// the resolver and is annotated with its verdict class — 拒绝 (blocked),
// 放行 (allowed), 转搜索 (search fallback).
describe('resolveBrowserNavigationUrl — gap regression table (review M-3)', () => {
  type Verdict = 'blocked' | 'allowed' | 'search'
  const gap: Array<[input: string, verdict: Verdict, expectation: string]> = [
    // Control characters are NOT trimmed by String#trim, so they poison the
    // host/scheme heuristics — they fall through to the (harmless) search.
    ['\u0001file:///etc/hosts', 'search', 'https://duckduckgo.com/?q=%01file%3A%2F%2F%2Fetc%2Fhosts'],
    ['\u0000file:///etc/hosts', 'search', 'https://duckduckgo.com/?q=%00file%3A%2F%2F%2Fetc%2Fhosts'],
    // NBSP / BOM / line separator ARE trimmed — the bare file: input is judged.
    ['\u00a0file:///etc/hosts', 'blocked', 'file:'],
    ['\ufefffile:///etc/hosts', 'blocked', 'file:'],
    ['\u2028file:///etc/hosts', 'blocked', 'file:'],
    // Backslash shapes: scheme extraction keys on the colon, not `//`.
    ['file:\\x', 'blocked', 'file:'],
    ['\\host\\x', 'search', 'https://duckduckgo.com/?q=%5Chost%5Cx'],
    ['//host/x', 'search', 'https://duckduckgo.com/?q=%2F%2Fhost%2Fx'],
    // https stays https no matter the slash mess — the allowlist is protocol-based.
    ['https:\\host\\x', 'allowed', 'https:\\host\\x'],
    ['https:/\\evil.com', 'allowed', 'https:/\\evil.com'],
    // Host heuristic runs before scheme extraction: host:port keeps legacy https wrapping.
    ['x.y:1234', 'allowed', 'https://x.y:1234'],
    // Deep-link prefix matches case-insensitively; input passes verbatim.
    ['POLOAI://x/y', 'allowed', 'POLOAI://x/y'],
    // Single-slash deep link is NOT the deep-link prefix → judged as scheme `poloai:`.
    ['poloai:/x', 'blocked', 'poloai:'],
    // Bare allowed protocols still count as allowed (protocol-based allowlist).
    ['https:', 'allowed', 'https:'],
    ['http:', 'allowed', 'http:'],
    // A Windows drive path carries a `c:` scheme — rejected, never loadURL'd.
    ['c:\\Users\\me', 'blocked', 'c:'],
  ]

  for (const [input, verdict, expectation] of gap) {
    it(`${verdict === 'blocked' ? '拒绝' : verdict === 'allowed' ? '放行' : '转搜索'}: ${JSON.stringify(input)}`, () => {
      const result = resolveBrowserNavigationUrl(input)
      if (verdict === 'blocked') {
        expect(result).toEqual({ ok: false, protocol: expectation })
      } else {
        expect(result).toEqual({ ok: true, url: expectation })
      }
    })
  }
})

// The renderer-side scheme sniff must judge the same string shape the main
// resolver judges: trim + strip inner tabs/newlines (Chromium drops them when
// parsing), so `fi\tle:///etc/hosts` is passed through verbatim to the
// allowlist (specialized block message) instead of wrapped in `https://`.
describe('hasUrlScheme — judges the same shape as the main resolver', () => {
  it('strips inner tabs and newlines before judging, like resolveBrowserNavigationUrl', () => {
    expect(hasUrlScheme('fi\tle:///etc/hosts')).toBe(true)
    expect(hasUrlScheme('fi\nle:///etc/hosts')).toBe(true)
    expect(hasUrlScheme('fi\rle:///etc/hosts')).toBe(true)
    // Sanity: consistent with the resolver on plain shapes too.
    expect(hasUrlScheme('file:///etc/hosts')).toBe(true)
    expect(hasUrlScheme('  https://example.com  ')).toBe(true)
    expect(hasUrlScheme('localhost:3000')).toBe(true)
    expect(hasUrlScheme('example.com')).toBe(false)
    expect(hasUrlScheme('hello world')).toBe(false)
  })
})

describe('resolveDeepLinkSchemeName — POLO_AI_DEEPLINK_SCHEME validation', () => {
  it('keeps valid, non-forbidden scheme names', () => {
    expect(resolveDeepLinkSchemeName('poloai')).toBe('poloai')
    expect(resolveDeepLinkSchemeName('poloai1')).toBe('poloai1')
    expect(resolveDeepLinkSchemeName('poloai2')).toBe('poloai2')
    expect(resolveDeepLinkSchemeName('my-app')).toBe('my-app')
    expect(resolveDeepLinkSchemeName('a+b.c')).toBe('a+b.c')
  })

  it('falls back to poloai for absent or malformed values', () => {
    expect(resolveDeepLinkSchemeName(undefined)).toBe('poloai')
    expect(resolveDeepLinkSchemeName('')).toBe('poloai')
    expect(resolveDeepLinkSchemeName('123app')).toBe('poloai') // must start with a letter
    expect(resolveDeepLinkSchemeName('po lo')).toBe('poloai') // space breaks the scheme shape
    expect(resolveDeepLinkSchemeName('file://x')).toBe('poloai') // not a bare scheme name
  })

  it('falls back to poloai for forbidden schemes, in any casing', () => {
    for (const forbidden of ['file', 'javascript', 'data', 'blob', 'filesystem', 'view-source', 'about', 'http', 'https', 'chrome', 'devtools']) {
      expect(resolveDeepLinkSchemeName(forbidden)).toBe('poloai')
      expect(resolveDeepLinkSchemeName(forbidden.toUpperCase())).toBe('poloai')
    }
    // `POLO_AI_DEEPLINK_SCHEME=file` must never make `file://` pass the
    // deep-link branch.
    expect(resolveDeepLinkSchemeName('file')).not.toBe('file')
  })

  it('keeps the exported prefix shape (:// suffix)', () => {
    expect(POLO_AI_DEEPLINK_SCHEME_PREFIX.endsWith('://')).toBe(true)
    expect(POLO_AI_DEEPLINK_SCHEME_PREFIX).toBe(`${resolveDeepLinkSchemeName(process.env.POLO_AI_DEEPLINK_SCHEME)}://`)
  })
})
