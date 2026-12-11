/**
 * POO-259 「积分与用量」embedded tab — Main-side payment center logic:
 *
 * - `installPaymentCenterPolicy` injects the configured admin origin into the
 *   webview gate (`webview-security.ts`) and wires the partition index
 *   registrar. Without a configured admin origin the gate fails CLOSED for
 *   payment partitions.
 * - `resolvePaymentCenterEntry` derives the trusted
 *   account+ProductSpace+Workspace scope (reusing the exact tab-browser
 *   derivation), reads the payment partition's `organization_session` cookie
 *   and answers direct/handoff.
 * - `setPaymentCenterTheme` mirrors the renderer theme into the `polo_theme`
 *   cookie the payment page reads via `document.cookie`.
 * - `revokePaymentCenterSessions` revokes the account's payment web sessions
 *   (remote logout + local `clearStorageData`) across the in-memory and the
 *   persisted partition index. Never throws to the caller.
 *
 * This module is deliberately NOT statically imported by webview-security.ts:
 * everything the gate needs flows through the injected setters, so the
 * gate's module graph (and every gate test's) stays free of the config
 * storage and the Admin client.
 */

import { session } from 'electron'
import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { getAdminUrl, loadStoredConfig, updateStoredConfig } from '@polo-ai/shared/config/storage'
import type { PaymentCenterEntryResolution } from '../shared/types'
import { isPaymentCenterPartition, paymentCenterPartitionForScope } from '../shared/tab-browser-partition'
import {
  deriveTrustedScopeTriple,
  type TrustedScopeTriple,
  type TrustedScopeWorkspaceResolver,
} from './handlers/tab-browser'
import { setPaymentCenterPartitionRegistrar, setPaymentCenterPolicy } from './webview-security'
import { windowLog } from './logger'

const ORGANIZATION_SESSION_COOKIE_NAME = 'organization_session'
const POLO_THEME_COOKIE_NAME = 'polo_theme'
// Chromium caps cookie lifetimes at 400 days; the plan pins the theme cookie
// to that same ceiling (POL-308 reads it with document.cookie).
const POLO_THEME_TTL_SECONDS = 400 * 24 * 60 * 60
const LOGOUT_REQUEST_TIMEOUT_MS = 3000

export type PaymentCenterDeps = TrustedScopeWorkspaceResolver

let paymentCenterDeps: PaymentCenterDeps = {}

/** The admin origin of the configured adminUrl, or null when unusable.
 * POO-326 U5: exported so the admin console module (admin-console.ts) reuses
 * the exact same origin resolution — the two embedded surfaces always gate
 * on the same configured origin. */
export function resolveAdminOrigin(): string | null {
  const adminUrl = getAdminUrl()
  if (!adminUrl) return null
  try {
    const parsed = new URL(adminUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : null
  } catch {
    return null
  }
}

/**
 * Called once at startup (before `installWebviewSecurityHandlers`): reads the
 * configured admin origin (same resolution as the admin handoff code) and
 * injects the gate policy. When the admin origin is not configured the policy
 * stays null and the gate fails closed for every payment partition.
 */
export function installPaymentCenterPolicy(deps: PaymentCenterDeps = {}): void {
  paymentCenterDeps = deps
  const adminOrigin = resolveAdminOrigin()
  setPaymentCenterPolicy(adminOrigin ? { adminOrigin } : null)
  setPaymentCenterPartitionRegistrar(registerPaymentCenterPartition)
}

/**
 * Derives the trusted payment scope for a calling window. Any incomplete
 * scope (signed out, fence missing/foreign, unknown window or Workspace)
 * throws `PAYMENT_CENTER_SCOPE_REQUIRED`; an unconfigured admin origin
 * throws `AdminError('VALIDATION_ERROR')`.
 */
async function derivePaymentCenterScope(
  webContentsId: number | null | undefined,
  workspaceResolver?: TrustedScopeWorkspaceResolver,
): Promise<TrustedScopeTriple & { partition: string; adminOrigin: string }> {
  const resolver = workspaceResolver?.getWorkspaceForWindow ? workspaceResolver : paymentCenterDeps
  let triple: TrustedScopeTriple | null
  try {
    triple = await deriveTrustedScopeTriple(webContentsId, resolver)
  } catch {
    // The shared derivation signals an incomplete scope with its own code;
    // the payment surface must fail with the payment-specific one.
    throw new Error('PAYMENT_CENTER_SCOPE_REQUIRED')
  }
  if (!triple) {
    // Genuinely signed out — the payment center has no scope to serve.
    throw new Error('PAYMENT_CENTER_SCOPE_REQUIRED')
  }
  const adminOrigin = resolveAdminOrigin()
  if (!adminOrigin) {
    throw new AdminError('Admin URL is not configured', 'VALIDATION_ERROR')
  }
  return { ...triple, partition: paymentCenterPartitionForScope(triple), adminOrigin }
}

/**
 * Resolves the payment tab's entry point from the payment partition's live
 * `organization_session` cookie: present and unexpired → load the payment
 * center home (`/pay/<productSpaceId>`, the compute-goods page) directly;
 * gone or expired → the renderer runs the handoff flow (its landing path is
 * decided server-side via `redirectPath`; this module only builds the direct
 * URL).
 */
export async function resolvePaymentCenterEntry(
  webContentsId: number | null | undefined,
  workspaceResolver?: TrustedScopeWorkspaceResolver,
): Promise<PaymentCenterEntryResolution> {
  const scope = await derivePaymentCenterScope(webContentsId, workspaceResolver)
  const cookies = await session.fromPartition(scope.partition).cookies.get({
    url: scope.adminOrigin,
    name: ORGANIZATION_SESSION_COOKIE_NAME,
  })
  // `expirationDate` is undefined for session cookies (live until the app
  // closes); otherwise it is seconds since the epoch.
  const live = cookies.find(
    cookie =>
      typeof cookie.value === 'string'
      && cookie.value.length > 0
      && (cookie.expirationDate === undefined || cookie.expirationDate * 1000 > Date.now()),
  )
  if (!live) {
    return { mode: 'handoff' }
  }
  return {
    mode: 'direct',
    url: `${scope.adminOrigin}/pay/${encodeURIComponent(scope.productSpaceId)}`,
  }
}

/**
 * Mirrors the renderer theme into the payment partition's `polo_theme`
 * cookie (non-HttpOnly, Path=/, SameSite=Lax, Secure on https, 400 days) so
 * the page's inline script can pick it up.
 */
export async function setPaymentCenterTheme(
  theme: 'dark' | 'light',
  webContentsId: number | null | undefined,
  workspaceResolver?: TrustedScopeWorkspaceResolver,
): Promise<void> {
  if (theme !== 'dark' && theme !== 'light') {
    throw new Error('PAYMENT_CENTER_THEME_INVALID')
  }
  const scope = await derivePaymentCenterScope(webContentsId, workspaceResolver)
  await session.fromPartition(scope.partition).cookies.set({
    url: scope.adminOrigin,
    name: POLO_THEME_COOKIE_NAME,
    value: theme,
    path: '/',
    httpOnly: false,
    sameSite: 'lax',
    secure: new URL(scope.adminOrigin).protocol === 'https:',
    expirationDate: Math.floor(Date.now() / 1000) + POLO_THEME_TTL_SECONDS,
  })
}

// ── Partition index ─────────────────────────────────────────────────────────
// The gate registers every allowed payment partition here synchronously; the
// persisted copy (`config.tabBrowser.paymentCenterPartitions`) is written
// deferred and best-effort so the gate never waits on disk. Persistence merges
// additions per account so other accounts' pre-restart partitions are never
// dropped when a new account attaches.

const inMemoryPartitionsByAccount = new Map<string, Set<string>>()
const pendingPersistAdditions = new Map<string, Set<string>>()

let persistTimer: ReturnType<typeof setTimeout> | null = null

function flushPendingPartitionPersist(): void {
  persistTimer = null
  if (pendingPersistAdditions.size === 0) return
  const snapshot = new Map<string, string[]>()
  for (const [accountId, partitions] of pendingPersistAdditions) {
    snapshot.set(accountId, [...partitions])
  }
  pendingPersistAdditions.clear()
  try {
    updateStoredConfig(config => {
      config.tabBrowser ??= { installedApps: [] }
      const existing = { ...(config.tabBrowser.paymentCenterPartitions ?? {}) }
      for (const [accountId, added] of snapshot) {
        const merged = new Set<string>(existing[accountId] ?? [])
        for (const partition of added) merged.add(partition)
        existing[accountId] = [...merged]
      }
      config.tabBrowser.paymentCenterPartitions = existing
    })
  } catch (error) {
    windowLog.warn(
      '[payment-center] failed to persist the payment partition index:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

function schedulePartitionIndexPersist(): void {
  if (persistTimer !== null) return
  persistTimer = setTimeout(flushPendingPartitionPersist, 0)
}

/**
 * Registers one payment partition under its account (called by the webview
 * gate on every allowed payment attach). In-memory updates synchronously; the
 * persisted index write is deferred and best-effort.
 */
export function registerPaymentCenterPartition(
  partition: string,
  scope: { accountId: string; productSpaceId: string; workspaceId: string },
): void {
  if (!isPaymentCenterPartition(partition)) return
  let partitions = inMemoryPartitionsByAccount.get(scope.accountId)
  if (!partitions) {
    partitions = new Set()
    inMemoryPartitionsByAccount.set(scope.accountId, partitions)
  }
  if (partitions.has(partition)) return
  partitions.add(partition)

  let pending = pendingPersistAdditions.get(scope.accountId)
  if (!pending) {
    pending = new Set()
    pendingPersistAdditions.set(scope.accountId, pending)
  }
  pending.add(partition)
  schedulePartitionIndexPersist()
}

/** Every payment partition known for the account: memory + persisted index. */
function collectPartitionsForAccount(accountId: string): string[] {
  const partitions = new Set<string>()
  for (const partition of inMemoryPartitionsByAccount.get(accountId) ?? []) {
    partitions.add(partition)
  }
  const persisted = loadStoredConfig()?.tabBrowser?.paymentCenterPartitions?.[accountId]
  if (Array.isArray(persisted)) {
    for (const partition of persisted) {
      if (isPaymentCenterPartition(partition)) partitions.add(partition)
    }
  }
  return [...partitions]
}

/**
 * Revokes every payment center web session of an account: for each known
 * partition, a present `organization_session` cookie is logged out remotely
 * (3s timeout, failures logged only) and the partition storage is ALWAYS
 * cleared — the cookie must never outlive the account just because the
 * remote call failed. Finally ONLY this account's index entry is cleared.
 * This function NEVER throws to the caller: the logout flow is
 * fire-and-forget around it.
 */
export async function revokePaymentCenterSessions(accountId: string): Promise<void> {
  try {
    const partitions = collectPartitionsForAccount(accountId)
    const adminUrl = getAdminUrl()
    const adminOrigin = resolveAdminOrigin()
    for (const partition of partitions) {
      try {
        const ses = session.fromPartition(partition)
        const cookies = await ses.cookies.get(
          adminOrigin
            ? { url: adminOrigin, name: ORGANIZATION_SESSION_COOKIE_NAME }
            : { name: ORGANIZATION_SESSION_COOKIE_NAME },
        )
        const token = cookies.find(cookie => typeof cookie.value === 'string' && cookie.value.length > 0)?.value
        if (token && adminUrl) {
          try {
            await new AdminClient(adminUrl, { requestTimeoutMs: LOGOUT_REQUEST_TIMEOUT_MS }).logout(token)
          } catch (error) {
            windowLog.warn(
              '[payment-center] payment session revoke failed:',
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        // Always clear, even when the remote revoke failed or was skipped.
        await ses.clearStorageData()
      } catch (error) {
        windowLog.warn(
          '[payment-center] payment partition cleanup failed:',
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    inMemoryPartitionsByAccount.delete(accountId)
    pendingPersistAdditions.delete(accountId)
    try {
      updateStoredConfig(config => {
        if (!config.tabBrowser?.paymentCenterPartitions) return
        if (!(accountId in config.tabBrowser.paymentCenterPartitions)) return
        const next = { ...config.tabBrowser.paymentCenterPartitions }
        delete next[accountId]
        config.tabBrowser.paymentCenterPartitions = next
      })
    } catch (error) {
      windowLog.warn(
        '[payment-center] failed to clear persisted payment partition index:',
        error instanceof Error ? error.message : String(error),
      )
    }
  } catch (error) {
    // Logout must never fail because revocation did.
    windowLog.warn(
      '[payment-center] payment session revocation failed:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Schedules `revokePaymentCenterSessions` once `teardown` settles. The
 * POO-259 logout hook runs the revoke detached from (and only AFTER) the
 * account's runtime teardown chain: while that chain is still running, the
 * ProductSpace fence has not been revoked yet and the payment gate still
 * answers `scoped`, so revoking immediately could race a freshly registered
 * partition past the revocation's index cleanup. Never affects the teardown
 * outcome (the revoke runs on both fulfill and reject, and
 * `revokePaymentCenterSessions` never throws): logout can neither stall on
 * nor fail because of a remote payment revoke.
 */
export function schedulePaymentCenterRevokeAfter(accountId: string, teardown: Promise<unknown>): void {
  const start = () => { void revokePaymentCenterSessions(accountId) }
  void teardown.then(start, start)
}

/** Test seam: clears in-memory state and cancels any deferred persist timer. */
export function __resetPaymentCenterForTests(): void {
  paymentCenterDeps = {}
  inMemoryPartitionsByAccount.clear()
  pendingPersistAdditions.clear()
  if (persistTimer !== null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
}
