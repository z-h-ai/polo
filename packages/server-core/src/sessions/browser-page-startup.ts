/**
 * POO-286 addendum B1: bounded startup retry for browser fact probes.
 *
 * A lazily created background browser window loads its blank state page
 * asynchronously (`pageStartup`). The manager's own navigate/snapshot/click
 * methods await that startup, but the pre-dispatch fact probe
 * (`inspectBrowserAction`) does not — on a fresh window it runs
 * `document.activeElement || document.body` against the initial empty
 * document, gets no object id, and the underlying CDP call fails with
 * `Either nodeId, backendNodeId or objectId must be specified`. This helper
 * retries ONLY that startup-window error class, briefly (≈3s by default), and
 * rethrows everything else untouched. The probe is read-only, so retrying has
 * no side effects.
 */

/** How many probe attempts before giving up (default ≈3s at 150ms apart). */
const DEFAULT_ATTEMPTS = 20;
const DEFAULT_INTERVAL_MS = 150;

/**
 * Startup-window failure signatures:
 * - The CDP node-resolution error from probing a document with no <body> yet.
 * - The authorization layer's own "cannot verify target" guard fired for the
 *   same reason (no inspectable document yet).
 */
const PAGE_STARTING_ERROR = /Either nodeId, backendNodeId or objectId must be specified|Cannot verify browser target before dispatch/;

/**
 * Run `probe`, retrying only while the browser page is still starting up.
 * Any other error propagates immediately; when the attempts are exhausted the
 * LAST startup error is thrown.
 */
export async function retryWhileBrowserPageStarting<T>(
  probe: () => Promise<T>,
  options?: { attempts?: number; intervalMs?: number },
): Promise<T> {
  const attempts = options?.attempts ?? DEFAULT_ATTEMPTS;
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await probe();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : '';
      if (!PAGE_STARTING_ERROR.test(message) || attempt === attempts) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
  // Unreachable: every iteration either returns or throws.
  throw lastError;
}
