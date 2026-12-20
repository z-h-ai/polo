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
 * POO-432 (BUG-001): resolve the share-service base URL at call time.
 *
 * Only an UNPACKAGED run pointing POLO_AI_VIEWER_URL at a LOOPBACK origin
 * (http://127.0.0.1 | localhost | [::1], with an explicit port, no path)
 * may override the production constant — acceptance uses this to drive the
 * pending-share-revoke queue against a local stub. Packaged builds
 * (POLO_AI_IS_PACKAGED 'true'/'1') and any other value always resolve to
 * VIEWER_URL, so a packaged client can never be redirected away from the
 * production share service.
 */
export function getViewerUrl(): string {
  const isPackaged = process.env.POLO_AI_IS_PACKAGED;
  if (isPackaged === 'true' || isPackaged === '1') return VIEWER_URL;
  const override = process.env.POLO_AI_VIEWER_URL;
  if (!override) return VIEWER_URL;
  try {
    const url = new URL(override);
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    if (url.protocol === 'http:' && loopback && url.port !== '' && url.pathname === '/' && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    // fall through to the production constant
  }
  return VIEWER_URL;
}
