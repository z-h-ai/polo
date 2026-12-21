/**
 * POO-433 (BUG-002): protocol-source permission clamp for poloai:// deep
 * links — THE one implementation, shared by both OPEN_URL entry paths:
 *
 * - `apps/electron/src/main/deep-link.ts` (handleDeepLink — system open-url,
 *   OS round trips, second-instance args);
 * - `packages/server-core/src/handlers/rpc/system.ts` (the LIVE OPEN_URL RPC
 *   handler that routes poloai:// links straight to `deeplink:navigate`).
 *
 * Rewrite `mode=allow-all` / `mode=execute` to `mode=ask` on `new-session` and
 * `set-mode` deep links — with or without a callbackId — so a webpage can
 * never open the client (or a session) directly into full access. `safe` /
 * `explore` / `ask` / unknown values pass through unchanged; non-action URLs
 * and other actions pass through unchanged. Callers that opt into
 * `origin: 'internal'` (the app's own assembled URLs — EditPopover,
 * SidebarMenu, the playground sample prompt) must NOT apply this clamp;
 * every unlabeled source is external and gets it (fail safe).
 */

/**
 * Actions whose `mode` query parameter must never resolve to full access when
 * the URL arrives from a protocol source.
 */
export const CLAMP_PERMISSION_MODE_ACTIONS = new Set(['new-session', 'set-mode'])

/**
 * Full-access mode values accepted on the wire: `allow-all` is the internal
 * mode key and `execute` is its canonical name (see
 * packages/shared/src/agent/mode-types.ts). Matching is case-insensitive —
 * the renderer parses mode values through `parsePermissionMode`, which
 * lowercases.
 */
export const FULL_ACCESS_MODE_VALUES = new Set(['allow-all', 'execute'])

/**
 * The action this URL targets, if the clamp applies to it. Mirrors the
 * host/path grammar the main `parseDeepLink` uses for actions
 * (`poloai://action/{name}` and `poloai://workspace/{id}/action/{name}`);
 * every other shape (compound views, join, circle-return, the legacy
 * `polo://open` launch entry) is out of scope.
 */
function clampTargetAction(parsed: URL): string | null {
  const protocol = parsed.protocol.replace(/:$/, '').toLowerCase()
  // Same multi-instance scheme the main parser accepts; the legacy `polo://`
  // scheme only ever carries the no-target `open` shape, never an action.
  const configuredScheme = (process.env.POLO_AI_DEEPLINK_SCHEME || 'poloai').replace(/:$/, '').toLowerCase()
  if (protocol !== 'poloai' && protocol !== configuredScheme) return null

  const host = parsed.hostname
  const pathParts = parsed.pathname.split('/').filter(Boolean)

  if (host === 'action') return pathParts[0] ?? null

  if (host === 'workspace') {
    if (pathParts[1] === 'action') return pathParts[2] ?? null
  }

  return null
}

/**
 * Rewrite full-access `mode` values to `ask` on clamp-target action URLs.
 * Returns the original string untouched when nothing needs rewriting — a
 * malformed URL (or a bad percent-escape) also returns it untouched; the
 * caller's own parse reports that once.
 */
export function clampDeepLinkPermissionMode(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }

  const action = clampTargetAction(parsed)
  if (!action || !CLAMP_PERMISSION_MODE_ACTIONS.has(action)) return url

  const entries = [...parsed.searchParams.entries()]
  let clamped = false
  const rewritten = new URLSearchParams()
  for (const [key, value] of entries) {
    if (key === 'mode' && FULL_ACCESS_MODE_VALUES.has(value.trim().toLowerCase())) {
      rewritten.append(key, 'ask')
      clamped = true
    } else {
      rewritten.append(key, value)
    }
  }
  if (!clamped) return url

  parsed.search = rewritten.toString()
  return parsed.toString()
}
