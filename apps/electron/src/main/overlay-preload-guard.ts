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
  // U3b r2 (review minor): the old `NODE_ENV=test` bypass made the guard
  // answer "present" for ANY test-mode process — including a real Electron
  // run with a broken build pipeline (E2E variants could set NODE_ENV=test).
  // The seam is now the RUNTIME, not the env var: outside Electron (bun test
  // running BPM from its in-memory sources, headless tooling) there is no
  // overlay view to mis-allocate, so the artifact check is skipped; inside
  // Electron — production, dev AND the harness — the real filesystem check
  // always runs (the harness's build.mjs materializes the artifact next to
  // its main bundle, so it passes the real check).
  if (process.versions.electron == null) return true
  return existsSync(overlayPreloadPath())
}

/** Unit-test hook — never call from production code. */
export function setOverlayPreloadPresentOverrideForTests(value: boolean | null): void {
  presentOverride = value
}
