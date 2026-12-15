import { expect, test } from 'bun:test'
import {
  BrowserLocalSessionGrants,
  requiresInteractiveConfirmation,
  resolveBrowserPermissionMode,
  settleReasonNoticeKey,
} from '../browser-local-grants'
import type { BrowserActionSettleReason } from '@polo-ai/shared/agent/browser-action-authorization'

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
