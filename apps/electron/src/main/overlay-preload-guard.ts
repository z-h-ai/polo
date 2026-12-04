/**
 * POO-265 U3b r1 (review M2): runtime guard for the overlay preload artifact.
 *
 * The overlay BrowserView is useless — worse, harmful — without its preload:
 * in the operating state it would be a full-size transparent view blocking
 * every page click with no capsule buttons to be seen. Before allocating the
 * view, the manager checks that `dist/browser-overlay-preload.cjs` actually
 * exists next to the running main bundle; if it does not (a broken release /
 * dev build pipeline), the overlay is NOT created and the failure is logged
 * loudly instead.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Test hook: pin the check (null restores the default resolution). The guard
 * test pins `false` to exercise the manager's skip path; suites that build
 * real instances pin nothing.
 */
let presentOverride: boolean | null = null

export function overlayPreloadPath(): string {
  return join(__dirname, 'browser-overlay-preload.cjs')
}

export function isOverlayPreloadPresent(): boolean {
  if (presentOverride !== null) return presentOverride
  // Unit tests run BPM from its in-memory sources — there is no dist bundle
  // next to `__dirname`, and the artifact check is M2's build-pipeline
  // concern, not the unit tests'. Production and dev runs (any other
  // NODE_ENV) always hit the real filesystem check.
  if (process.env.NODE_ENV === 'test') return true
  return existsSync(overlayPreloadPath())
}

/** Unit-test hook — never call from production code. */
export function setOverlayPreloadPresentOverrideForTests(value: boolean | null): void {
  presentOverride = value
}
