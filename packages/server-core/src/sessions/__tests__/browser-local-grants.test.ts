import { expect, test } from 'bun:test'
import {
  BrowserAuthorizationGrants,
  BrowserLocalSessionGrants,
  requiresInteractiveConfirmation,
  resolveBrowserPermissionMode,
  settleReasonNoticeKey,
  websiteGrantLevel,
} from '../browser-local-grants'
import type { BrowserActionSettleReason } from '@polo-ai/shared/agent/browser-action-authorization'
import type { WebsiteGrantCategory } from '@polo-ai/shared/agent/core/remembered-grants'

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
