import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BrowserAuthorizationGrants,
  BrowserLocalSessionGrants,
  createLocalSiteForeverGrantHost,
  createWebsiteGrantHints,
  requiresInteractiveConfirmation,
  resolveBrowserPermissionMode,
  settleReasonNoticeKey,
  websiteGrantLevel,
} from '../browser-local-grants'
import type { BrowserActionSettleReason } from '@polo-ai/shared/agent/browser-action-authorization'
import type { WebsiteGrantCategory } from '@polo-ai/shared/agent/core/remembered-grants'
import { createRememberedGrantsStore, type RememberedGrantsStore } from '@polo-ai/shared/agent/core/remembered-grants-store'

const ORIGIN = 'http://127.0.0.1:5173'
const OTHER_ORIGIN = 'http://localhost:3000'

test('a grant lives across turns and is isolated per session and per origin', () => {
  const grants = new BrowserLocalSessionGrants()
  expect(grants.has('s1', ORIGIN)).toBe(false)
  grants.add('s1', ORIGIN)
  // Same session, later "turn" (the store has no turn concept — that is the point).
  expect(grants.has('s1', ORIGIN)).toBe(true)
  // Another origin in the same session is NOT covered.
  expect(grants.has('s1', OTHER_ORIGIN)).toBe(false)
  // Another session is NOT covered.
  expect(grants.has('s2', ORIGIN)).toBe(false)
})

test('clearing a session drops its grants', () => {
  const grants = new BrowserLocalSessionGrants()
  grants.add('s1', ORIGIN)
  grants.add('s1', OTHER_ORIGIN)
  grants.add('s2', ORIGIN)
  grants.clear('s1')
  expect(grants.has('s1', ORIGIN)).toBe(false)
  expect(grants.has('s1', OTHER_ORIGIN)).toBe(false)
  // Clearing one session never touches another.
  expect(grants.has('s2', ORIGIN)).toBe(true)
})

test('settle reasons map to timeout, changed and outcome-unknown notices; other reasons map to none', () => {
  const reasons: BrowserActionSettleReason[] = ['timeout', 'page_or_policy_changed', 'outcome_unknown', 'aborted', 'native_refused']
  expect(reasons.map(settleReasonNoticeKey)).toEqual([
    'browserAuthorization.notice.timeout',
    'browserAuthorization.notice.pageChanged',
    'browserAuthorization.notice.outcomeUnknown',
    null,
    null,
  ])
})

test('unattended turn sources are refused without a pending card; desktop turns are not', () => {
  // Extracted verbatim from the SessionManager confirm guard (behavior unchanged):
  // a visible desktop turn has an interactive user; everything else does not.
  expect(requiresInteractiveConfirmation('desktop', false)).toBe(false)
  expect(requiresInteractiveConfirmation('desktop', true)).toBe(true)
  expect(requiresInteractiveConfirmation('messaging', false)).toBe(true)
  expect(requiresInteractiveConfirmation(undefined, false)).toBe(true)
})

test('the mode resolves to the managed mirror and falls back to the mode store', () => {
  // Managed mirror wins even when the store disagrees.
  expect(resolveBrowserPermissionMode('allow-all', 's', () => 'safe')).toBe('allow-all')
  // No mirror → mode store.
  expect(resolveBrowserPermissionMode(undefined, 's', () => 'safe')).toBe('safe')
  // Store failure → undefined (fail-safe: the authorization keeps asking).
  expect(resolveBrowserPermissionMode(undefined, 's', () => { throw new Error('store unavailable') })).toBeUndefined()
})

// ---------------------------------------------------------------------------
// POO-472 (spec §4): session-scoped 「这次对话都允许」 grants for real
// websites — 每会话 × 每账号 × 每origin × 每类别, in-memory only. The
// local-page host above keeps its own semantics untouched (AUTHZ-GRANT-05
// 一半：本机页三通道原样).
// ---------------------------------------------------------------------------
const SITE = 'https://app.example.test'

test('a website session grant survives turn rebuilds and is isolated per session/account/origin/category', () => {
  const grants = new BrowserAuthorizationGrants()
  expect(grants.has('s1', 'a1', SITE, 'script')).toBe(false)
  grants.add('s1', 'a1', SITE, 'script')
  // Later "turn" of the same session (the host has no turn concept — that is
  // the point: per-turn authorization rebuilds must not lose it).
  expect(grants.has('s1', 'a1', SITE, 'script')).toBe(true)
  // Another category of the same site is NOT covered.
  expect(grants.has('s1', 'a1', SITE, 'outbound')).toBe(false)
  expect(grants.has('s1', 'a1', SITE, 'upload')).toBe(false)
  // Another site, another account, another session: not covered.
  expect(grants.has('s1', 'a1', 'https://other.example.test', 'script')).toBe(false)
  expect(grants.has('s1', 'a2', SITE, 'script')).toBe(false)
  expect(grants.has('s2', 'a1', SITE, 'script')).toBe(false)
  // All three recordable categories can be hosted independently.
  grants.add('s1', 'a1', SITE, 'outbound')
  grants.add('s1', 'a1', SITE, 'upload')
  expect(grants.has('s1', 'a1', SITE, 'outbound') && grants.has('s1', 'a1', SITE, 'upload')).toBe(true)
})

test('clearing a session drops its website grants and never touches other sessions', () => {
  const grants = new BrowserAuthorizationGrants()
  grants.add('s1', 'a1', SITE, 'script')
  grants.add('s2', 'a1', SITE, 'script')
  grants.clear('s1')
  expect(grants.has('s1', 'a1', SITE, 'script')).toBe(false)
  expect(grants.has('s2', 'a1', SITE, 'script')).toBe(true)
})

test('websiteGrantLevel names session over forever and null when nothing is remembered', () => {
  expect(websiteGrantLevel(true, false)).toBe('session')
  expect(websiteGrantLevel(true, true)).toBe('session')
  expect(websiteGrantLevel(false, true)).toBe('forever')
  expect(websiteGrantLevel(false, false)).toBeNull()
})

test('the session level of a type-checked category compiles from the shared category set', () => {
  // The host keys by the model's recordable categories only — the type import
  // is the guard; this pins the runtime membership the wiring may pass.
  const categories: WebsiteGrantCategory[] = ['outbound', 'script', 'upload']
  const grants = new BrowserAuthorizationGrants()
  for (const category of categories) grants.add('s', 'a', SITE, category)
  expect(categories.every((category) => grants.has('s', 'a', SITE, category))).toBe(true)
})

// ---------------------------------------------------------------------------
// POO-472: the real authzSignalHints factory — GRANT-06 无人值守不认记住的
// 授权（有人在场才查库），双层级联查询（会话宿主 + 持久库），一切守卫
// 朝「无授权」兜底。
// ---------------------------------------------------------------------------
function hintsFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'poo472-hints-'))
  const store: RememberedGrantsStore = createRememberedGrantsStore({ filePath: join(dir, 'remembered-grants.json') })
  const host = new BrowserAuthorizationGrants()
  host.add('s1', 'a1', SITE, 'script')
  store.addWebsiteGrant('a1', SITE, 'outbound')
  return {
    store, host,
    dispose() { rmSync(dir, { recursive: true, force: true }) },
  }
}

test('an unattended turn answers the empty grant even with remembered grants present (AUTHZ-GRANT-06)', () => {
  const { store, host, dispose } = hintsFixture()
  try {
    const hints = createWebsiteGrantHints({
      sessionId: 's1',
      accountId: () => 'a1',
      attended: () => false,
      sessionHost: host,
      store,
    })
    // Remembered (session script + forever outbound) — but nobody is present.
    expect(hints({ origin: SITE, categories: ['script', 'outbound'] })).toEqual({ grant: { session: false, forever: false }, deniedThisTurn: false })
  } finally { dispose() }
})

test('an attended turn queries both levels and keeps deniedThisTurn false for the core list', () => {
  const { store, host, dispose } = hintsFixture()
  try {
    const hints = createWebsiteGrantHints({
      sessionId: 's1',
      accountId: () => 'a1',
      attended: () => true,
      sessionHost: host,
      store,
    })
    expect(hints({ origin: SITE, categories: ['script', 'outbound'] })).toEqual({ grant: { session: true, forever: true }, deniedThisTurn: false })
    // Per-category: only the outbound query sees the store record.
    expect(hints({ origin: SITE, categories: ['outbound'] }).grant).toEqual({ session: false, forever: true })
    // Another session or account: nothing.
    const other = createWebsiteGrantHints({ sessionId: 's2', accountId: () => 'a2', attended: () => true, sessionHost: host, store })
    expect(other({ origin: SITE, categories: ['script', 'outbound'] }).grant).toEqual({ session: false, forever: false })
  } finally { dispose() }
})

test('an empty origin, an empty category set or an unavailable account answer empty (fail-safe)', () => {
  const { store, host, dispose } = hintsFixture()
  try {
    const hints = createWebsiteGrantHints({
      sessionId: 's1',
      accountId: () => { throw new Error('trusted scope unavailable') },
      attended: () => true,
      sessionHost: host,
      store,
    })
    expect(hints({ origin: SITE, categories: ['script'] }).grant).toEqual({ session: false, forever: false })
    const withAccount = createWebsiteGrantHints({ sessionId: 's1', accountId: () => 'a1', attended: () => true, sessionHost: host, store })
    expect(withAccount({ origin: '', categories: ['script'] }).grant).toEqual({ session: false, forever: false })
    expect(withAccount({ origin: SITE, categories: [] }).grant).toEqual({ session: false, forever: false })
  } finally { dispose() }
})

// ---------------------------------------------------------------------------
// POO-473 (spec §7): the local preview page's FOREVER level host — the
// persistent remembered-grants store's `localSite` kind, guarded like
// createWebsiteGrantHints (无人值守不认记住的授权; account/origin failures
// answer false), with the write path validating through the store.
// ---------------------------------------------------------------------------
test('the localSite forever host reads the store only for attended turns and valid accounts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poo473-localsite-'))
  try {
    const store = createRememberedGrantsStore({ filePath: join(dir, 'remembered-grants.json') })
    const host = createLocalSiteForeverGrantHost({
      sessionId: 's1',
      accountId: () => 'account-a',
      attended: () => true,
      store,
    })
    // Empty store and foreign origins answer false.
    expect(host.has(ORIGIN)).toBe(false)
    expect(host.has('')).toBe(false)
    // Write validates and upserts; the read is exact-origin.
    host.add(ORIGIN)
    expect(host.has(ORIGIN)).toBe(true)
    expect(host.has(OTHER_ORIGIN)).toBe(false)
    // A different account never inherits the grant.
    const other = createLocalSiteForeverGrantHost({ sessionId: 's1', accountId: () => 'account-b', attended: () => true, store })
    expect(other.has(ORIGIN)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('the localSite forever host refuses unattended reads and invalid origins on write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poo473-localsite-guard-'))
  try {
    const store = createRememberedGrantsStore({ filePath: join(dir, 'remembered-grants.json') })
    store.addLocalSiteGrant('account-a', ORIGIN)
    const unattended = createLocalSiteForeverGrantHost({ sessionId: 's1', accountId: () => 'account-a', attended: () => false, store })
    // 无人值守不认记住的授权: a stored grant never frees an action.
    expect(unattended.has(ORIGIN)).toBe(false)
    // An unavailable trusted account answers false, never throws.
    const brokenAccount = createLocalSiteForeverGrantHost({ sessionId: 's1', accountId: () => { throw new Error('no account') }, attended: () => true, store })
    expect(brokenAccount.has(ORIGIN)).toBe(false)
    // The write path validates: a non-http(s) origin throws (the wiring logs it).
    const host = createLocalSiteForeverGrantHost({ sessionId: 's1', accountId: () => 'account-a', attended: () => true, store })
    expect(() => host.add('file:///etc')).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
