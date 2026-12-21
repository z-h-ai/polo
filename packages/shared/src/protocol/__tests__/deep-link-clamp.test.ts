/**
 * POO-433 (BUG-002, hotfix): unit tests for the SHARED protocol-source
 * permission clamp (`clampDeepLinkPermissionMode`). This module is the ONE
 * implementation behind BOTH entry paths — the electron `handleDeepLink`
 * boundary and the LIVE server-core OPEN_URL handler that routes poloai://
 * links straight to `deeplink:navigate` — so its rewrite grammar is pinned
 * here directly (the entry-point tests assert the wiring, these assert the
 * grammar).
 *
 * Run per-file: `bun test ./packages/shared/src/protocol/__tests__/deep-link-clamp.test.ts`
 */
import { describe, expect, it } from 'bun:test'
import { clampDeepLinkPermissionMode } from '../deep-link-clamp'

describe('clampDeepLinkPermissionMode (shared protocol clamp, POO-433)', () => {
  it('rewrites mode=allow-all to ask on new-session, with or without callbackId', () => {
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?input=hi&send=true&mode=allow-all')).toBe(
      'poloai://action/new-session?input=hi&send=true&mode=ask',
    )
    expect(
      clampDeepLinkPermissionMode('poloai://action/new-session?input=hi&mode=allow-all&callbackId=cb-12345678'),
    ).toBe('poloai://action/new-session?input=hi&mode=ask&callbackId=cb-12345678')
  })

  it('rewrites the canonical execute name and case variants', () => {
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?mode=execute')).toBe(
      'poloai://action/new-session?mode=ask',
    )
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?mode=ALLOW-ALL')).toBe(
      'poloai://action/new-session?mode=ask',
    )
  })

  it('rewrites percent-encoded full-access values (mode=allow%2Dall, %6Dode=EXECUTE)', () => {
    // URLSearchParams percent-decodes keys AND values, so encoding must not
    // smuggle full access past the clamp.
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?mode=allow%2Dall')).toBe(
      'poloai://action/new-session?mode=ask',
    )
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?%6Dode=EXECUTE')).toBe(
      'poloai://action/new-session?mode=ask',
    )
  })

  it('rewrites a full-access duplicate so the effective value is ask (mode=safe&mode=allow-all)', () => {
    // Same as the pre-hotfix electron clamp: per-entry rewrite keeps both
    // entries; the effective (last) value becomes ask, `safe` stays inert.
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?mode=safe&mode=allow-all')).toBe(
      'poloai://action/new-session?mode=safe&mode=ask',
    )
  })

  it('clamps set-mode, including the path-id and workspace-prefixed shapes', () => {
    expect(clampDeepLinkPermissionMode('poloai://action/set-mode/session-1?mode=allow-all')).toBe(
      'poloai://action/set-mode/session-1?mode=ask',
    )
    expect(clampDeepLinkPermissionMode('poloai://workspace/ws1/action/set-mode/session-1?mode=execute')).toBe(
      'poloai://workspace/ws1/action/set-mode/session-1?mode=ask',
    )
    expect(clampDeepLinkPermissionMode('poloai://workspace/ws1/action/new-session?input=hi&mode=allow-all')).toBe(
      'poloai://workspace/ws1/action/new-session?input=hi&mode=ask',
    )
  })

  it('leaves safe, explore, ask and unknown mode values untouched', () => {
    for (const mode of ['safe', 'explore', 'ask', 'yolo']) {
      expect(clampDeepLinkPermissionMode(`poloai://action/new-session?input=hi&mode=${mode}`)).toBe(
        `poloai://action/new-session?input=hi&mode=${mode}`,
      )
    }
  })

  it('leaves non-action URLs, other actions and view routes untouched', () => {
    expect(clampDeepLinkPermissionMode('poloai://allSessions')).toBe('poloai://allSessions')
    expect(clampDeepLinkPermissionMode('poloai://settings/permissions')).toBe('poloai://settings/permissions')
    expect(clampDeepLinkPermissionMode('poloai://action/delete-session/s1?mode=allow-all')).toBe(
      'poloai://action/delete-session/s1?mode=allow-all',
    )
    expect(clampDeepLinkPermissionMode('https://example.com/?mode=allow-all')).toBe('https://example.com/?mode=allow-all')
  })

  it('preserves the meaning of untouched params while clamping', () => {
    // form-urlencoded serialization: %20 becomes '+' — the same round trip
    // URLSearchParams.get performs when the URL is consumed.
    expect(clampDeepLinkPermissionMode('poloai://action/new-session?input=hello%20world&badges=%5B1%5D&mode=execute')).toBe(
      'poloai://action/new-session?input=hello+world&badges=%5B1%5D&mode=ask',
    )
  })

  it('accepts the configured multi-instance scheme', () => {
    const previousScheme = process.env.POLO_AI_DEEPLINK_SCHEME
    process.env.POLO_AI_DEEPLINK_SCHEME = 'poloai-test'
    try {
      expect(clampDeepLinkPermissionMode('poloai-test://action/new-session?mode=allow-all')).toBe(
        'poloai-test://action/new-session?mode=ask',
      )
    } finally {
      if (previousScheme == null) delete process.env.POLO_AI_DEEPLINK_SCHEME
      else process.env.POLO_AI_DEEPLINK_SCHEME = previousScheme
    }
  })

  it('returns malformed URLs untouched (the caller reports them once)', () => {
    expect(clampDeepLinkPermissionMode('not a url')).toBe('not a url')
  })
})
