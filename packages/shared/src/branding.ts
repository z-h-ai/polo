/**
 * Centralized branding assets for Polo AI
 * Used by OAuth callback pages
 */

export const POLO_AI_LOGO = [
  '  ████████ █████████    ██████   ██████████ ██████████',
  '██████████ ██████████ ██████████ █████████  ██████████',
  '██████     ██████████ ██████████ ████████   ██████████',
  '██████████ ████████   ██████████ ███████      ██████  ',
  '  ████████ ████  ████ ████  ████ █████        ██████  ',
] as const;

/** Logo as a single string for HTML templates */
export const POLO_AI_LOGO_HTML = POLO_AI_LOGO.map((line) => line.trimEnd()).join('\n');

/** Session viewer base URL */
export const VIEWER_URL = 'https://app.polo.z-h-ai.com';

/**
 * POO-432 (BUG-001): the ONE definition of an acceptable share-service
 * override — an http LOOPBACK origin (127.0.0.1 | localhost | [::1]) with an
 * explicit port and no path/query/hash. Returns the canonical origin, or null
 * when the value is not acceptable. Shared by getViewerUrl() (product side)
 * and the acceptance launcher's validateViewerUrl() so the two rule sets
 * cannot drift.
 */
export function parseLoopbackViewerOverride(override: string): string | null {
  try {
    const url = new URL(override);
    const loopback =
      url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    if (url.protocol === 'http:' && loopback && url.port !== '' && url.pathname === '/' && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    // not a URL — fall through
  }
  return null;
}

/**
 * Fail-safe packaging detection: ONLY unset / empty / '0' / 'false' (case-
 * and whitespace-insensitive) means unpackaged. EVERY other value — 'true',
 * 'TRUE', '1', 'yes', garbage — is treated as packaged, so an unknown or
 * attacker-chosen POLO_AI_IS_PACKAGED value can never unlock the override
 * below.
 */
function isUnpackagedRun(): boolean {
  const raw = process.env.POLO_AI_IS_PACKAGED;
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized === '' || normalized === '0' || normalized === 'false';
}

/**
 * POO-432 (BUG-001): resolve the share-service base URL at call time.
 *
 * Only an UNPACKAGED run pointing POLO_AI_VIEWER_URL at a LOOPBACK origin
 * (see parseLoopbackViewerOverride) may override the production constant —
 * acceptance uses this to drive the pending-share-revoke queue against a
 * local stub. Packaged builds and any other value always resolve to
 * VIEWER_URL, so a packaged client can never be redirected away from the
 * production share service.
 */
export function getViewerUrl(): string {
  if (!isUnpackagedRun()) return VIEWER_URL;
  const override = process.env.POLO_AI_VIEWER_URL;
  if (!override) return VIEWER_URL;
  return parseLoopbackViewerOverride(override) ?? VIEWER_URL;
}
