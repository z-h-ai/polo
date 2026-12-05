/**
 * POO-265 U8a (dispatch revision 1): runtime guard for the file-tab preload
 * artifact, same shape as `overlay-preload-guard.ts`.
 *
 * A file tab WITHOUT its preload still renders the page — CSP, webRequest
 * filtering and the navigation rules are session/webContents-side and stay
 * fully effective — but trusted clicks are never reported, so in-page
 * http(s) / local links simply stay denied (nothing breaks, nothing opens).
 * The tab must therefore NOT be refused when the artifact is missing; the
 * failure is logged loudly instead so a broken release / dev pipeline is
 * visible.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Test hook: pin the check (null restores the default resolution). Suites
 * that run the manager from in-memory sources pin nothing — like the overlay
 * guard, unit tests run without a dist bundle and default to "present".
 */
let presentOverride: boolean | null = null

export function fileTabPreloadPath(): string {
  return join(__dirname, 'browser-file-tab-preload.cjs')
}

export function isFileTabPreloadPresent(): boolean {
  if (presentOverride !== null) return presentOverride
  // Unit tests run BPM from its in-memory sources — there is no dist bundle
  // next to `__dirname`; the artifact check is a build-pipeline concern
  // (validate-final-artifacts asserts the file). Production and dev runs
  // always hit the real filesystem check.
  if (process.env.NODE_ENV === 'test') return true
  return existsSync(fileTabPreloadPath())
}

/** Unit-test hook — never call from production code. */
export function setFileTabPreloadPresentOverrideForTests(value: boolean | null): void {
  presentOverride = value
}
