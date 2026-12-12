import { sha256HexFromUtf8 } from './sha256'

/**
 * Shared derivation of the ProductSpace-scoped session partition for tab
 * webapps. The renderer (TabShellContext) and the Main process
 * (webview-security) MUST compute the identical name: Main re-derives the
 * partition from its own trusted state (Admin account + committed fence +
 * window workspace) and enforces it at `will-attach-webview` — the renderer
 * never reports the partition itself.
 *
 * The digest is a full SHA-256 (truncated to 128 bits, hex). Persistence
 * isolation is an identity guarantee: a collision would make two different
 * account+ProductSpace+Workspace tuples share cookies and storage, so the
 * earlier 32-bit FNV-1a scheme was replaced after a demonstrable collision
 * between distinct synthetic workspace IDs. `legacyTabAppPartitionForScope`
 * reproduces the superseded name purely so Main can clear the orphaned
 * storage once.
 */

export const TAB_APP_PARTITION_PREFIX = 'persist:tab-app-'

/**
 * The superseded 425e90a1 naming, reproduced EXACTLY (same 32-bit FNV-1a
 * variant, same `JSON.stringify` triple input, same base36 encoding, same
 * prefix) so the orphaned storage of every workspace of a tuple can be
 * located and cleared once. Kept for cleanup only.
 */
export function legacyTabAppPartitionForScope(input: {
  accountId: string
  productSpaceId: string
  workspaceId: string
}): string {
  let hash = 0x811c9dc5
  const inputString = JSON.stringify([
    input.accountId,
    input.productSpaceId,
    input.workspaceId,
  ])
  for (let index = 0; index < inputString.length; index += 1) {
    hash ^= inputString.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `persist:tab-app-${hash.toString(36).padStart(7, '0')}`
}

/**
 * The scoped partition for one account+ProductSpace+Workspace tuple: the
 * SHA-256 digest is truncated to 128 bits — a 2^-128 collision bound for
 * the identity tuples, so two different tuples never share cookies/storage.
 */
export function tabAppPartitionForScope(input: {
  accountId: string
  productSpaceId: string
  workspaceId: string
}): string {
  // Length-prefixed fields make the encoding unambiguous.
  const encoded = [
    input.accountId.length, input.accountId,
    input.productSpaceId.length, input.productSpaceId,
    input.workspaceId.length, input.workspaceId,
  ].join('\u0000')
  return `${TAB_APP_PARTITION_PREFIX}${sha256HexFromUtf8(encoded).slice(0, 32)}`
}

/** Matches every scoped tab-app partition (never the assistant pane one). */
export function isTabAppPartition(partition: string | undefined | null): boolean {
  return typeof partition === 'string' && partition.startsWith(TAB_APP_PARTITION_PREFIX)
}

// ── POO-259: payment center (「积分与用量」embedded tab) ────────────────────
// The payment tab gets its OWN partition namespace, deliberately disjoint
// from the tab-app one: its guest runs on the configured admin origin, and
// the `organization_session` cookie living in this partition must never be
// shared with (or readable from) a third-party webapp tab. The Main gate
// (webview-security) accepts a webview on a payment partition only when the
// partition equals the value re-derived here from Main's trusted state.

export const PAYMENT_CENTER_PARTITION_PREFIX = 'persist:payment-center-'

/**
 * The payment-center partition for one account+ProductSpace+Workspace tuple.
 * Encoding mirrors `tabAppPartitionForScope` byte-for-byte (length-prefixed
 * fields joined with NUL, SHA-256 truncated to 128 bits of hex) with the SAME
 * input shape, so the renderer (TabShellContext) and Main (webview-security,
 * logout revocation) derive the identical name for the same scope — the
 * disjoint prefix is what keeps the two namespaces from colliding.
 */
export function paymentCenterPartitionForScope(input: {
  accountId: string
  productSpaceId: string
  workspaceId: string
}): string {
  // Length-prefixed fields make the encoding unambiguous (same as tab-app).
  const encoded = [
    input.accountId.length, input.accountId,
    input.productSpaceId.length, input.productSpaceId,
    input.workspaceId.length, input.workspaceId,
  ].join('\u0000')
  return `${PAYMENT_CENTER_PARTITION_PREFIX}${sha256HexFromUtf8(encoded).slice(0, 32)}`
}

/** Matches every payment-center partition (never the tab-app ones). */
export function isPaymentCenterPartition(partition: string | undefined | null): boolean {
  return typeof partition === 'string' && partition.startsWith(PAYMENT_CENTER_PARTITION_PREFIX)
}

// ── POO-326 U5: embedded admin console (后台内嵌标签) ───────────────────────
// Each console side gets its OWN partition namespace, disjoint from the
// tab-app, payment-center and browser-pane ones: the enterprise console and
// the creator center hold DIFFERENT session kinds (enterprise_session vs
// creator_session cookies) that must never share cookies or storage with each
// other or with any third-party webapp. The create-enterprise tab rides the
// ENTERPRISE side (same end, same session, same partition). Partitions are
// derived from the ACCOUNT ALONE (never the space or workspace — both console
// sessions are account-level), so the renderer (TabShellContext / view) and
// Main (webview-security, logout revocation) can each compute the identical
// name, and Main re-derives it from its own trusted account at attach time.

export type AdminConsoleSide = 'enterprise' | 'creator'

export const ADMIN_CONSOLE_ENTERPRISE_PARTITION_PREFIX = 'persist:admin-console-enterprise-'
export const ADMIN_CONSOLE_CREATOR_PARTITION_PREFIX = 'persist:admin-console-creator-'

/**
 * The admin-console partition for one account and side. Encoding mirrors
 * `paymentCenterPartitionForScope` (length-prefixed fields joined with NUL,
 * SHA-256 truncated to 128 bits of hex) with the (account, side) input pair.
 */
export function adminConsolePartitionForAccount(accountId: string, side: AdminConsoleSide): string {
  const encoded = [
    accountId.length, accountId,
    side.length, side,
  ].join('\u0000')
  const prefix = side === 'enterprise'
    ? ADMIN_CONSOLE_ENTERPRISE_PARTITION_PREFIX
    : ADMIN_CONSOLE_CREATOR_PARTITION_PREFIX
  return `${prefix}${sha256HexFromUtf8(encoded).slice(0, 32)}`
}

/** Matches every admin-console partition of either side. */
export function isAdminConsolePartition(partition: string | undefined | null): boolean {
  return adminConsoleSideFromPartition(partition) !== null
}

/** The console side a partition name belongs to, or null for foreign names. */
export function adminConsoleSideFromPartition(partition: string | undefined | null): AdminConsoleSide | null {
  if (typeof partition !== 'string') return null
  if (partition.startsWith(ADMIN_CONSOLE_ENTERPRISE_PARTITION_PREFIX)) return 'enterprise'
  if (partition.startsWith(ADMIN_CONSOLE_CREATOR_PARTITION_PREFIX)) return 'creator'
  return null
}
