/**
 * POO-267: unit tests for the toolbar's navigation-hint decision logic.
 *
 * The rejection crosses boundaries that only preserve `message`, so the
 * realistic shapes here are exactly what Electron IPC / the WS transport
 * produce.
 */

import { describe, it, expect } from 'bun:test'
import { resolveNavigationHint, NAVIGATE_SCHEME_BLOCKED_KEY } from '../browser-toolbar-navigation'

const translate = (key: string, options: { protocol: string }) =>
  key === NAVIGATE_SCHEME_BLOCKED_KEY ? `hint:${options.protocol}` : `missing:${key}`

describe('resolveNavigationHint', () => {
  it('recognizes a scheme block wrapped by toolbar IPC', () => {
    const error = new Error(
      "Error invoking remote method 'browser-toolbar:navigate': BrowserNavigationBlockedError: " +
      '[BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "file:" URLs. ' +
      'Allowed: http:, https:, about: and poloai:// deep links. ' +
      'Nothing was loaded and the page is unchanged; use an http(s) URL instead.',
    )
    expect(resolveNavigationHint(error, translate)).toBe('hint:file:')
  })

  it('recognizes a scheme block wrapped by the remote browser:invoke IPC', () => {
    const error = new Error(
      "Error invoking remote method '__browser:invoke': BrowserNavigationBlockedError: " +
      '[BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "javascript:" URLs. ' +
      'Allowed: http:, https:, about: and poloai:// deep links. ' +
      'Nothing was loaded and the page is unchanged; use an http(s) URL instead.',
    )
    expect(resolveNavigationHint(error, translate)).toBe('hint:javascript:')
  })

  it('recognizes a bare (local-session) blocked error message', () => {
    const error = new Error(
      '[BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "data:" URLs. ' +
      'Allowed: http:, https:, about: and poloai:// deep links. ' +
      'Nothing was loaded and the page is unchanged; use an http(s) URL instead.',
    )
    expect(resolveNavigationHint(error, translate)).toBe('hint:data:')
  })

  it('ignores unrelated rejections: navigation timeout over IPC', () => {
    const error = new Error(
      "Error invoking remote method 'browser-toolbar:navigate': Error: " +
      'Navigation to "https://example.com" timed out after 30s',
    )
    expect(resolveNavigationHint(error, translate)).toBeUndefined()
  })

  it('ignores plain errors without the tag', () => {
    expect(resolveNavigationHint(new Error('Navigation failed: net::ERR'), translate)).toBeUndefined()
  })

  it('ignores non-Error rejections (string payload)', () => {
    expect(resolveNavigationHint('something broke', translate)).toBeUndefined()
  })

  it('does not treat the tag appearing after other text as absent', () => {
    // Transport may prefix arbitrary text before the message we look for.
    const error = new Error('wrap: [BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "ftp:" URLs.')
    expect(resolveNavigationHint(error, translate)).toBe('hint:ftp:')
  })
})
