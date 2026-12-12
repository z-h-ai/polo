/**
 * POO-326 U5: Main-side embedded admin console logic (「企业管理后台」 /
 * 「创作者中心」 / 「新建企业空间」).
 *
 * - `installAdminConsolePolicy` injects the configured admin origin into the
 *   webview gate (`webview-security.ts`) and registers the download
 *   installer. Without a configured admin origin the gate fails CLOSED for
 *   admin-console partitions. Called from window-manager right after the
 *   payment policy, before the gate installs.
 * - `attachAdminConsoleDownloadHandler` arms the partition's `will-download`
 *   ONCE: it only calls `setSaveDialogOptions({ defaultPath })` — never
 *   `setSavePath`, never `preventDefault` — so a download (invoice, export)
 *   raises the system save dialog at the user-chosen location (rule 13).
 * - `revokeAdminConsoleSessions` revokes BOTH console sides of an account:
 *   read the side's session cookie (`enterprise_session` / `creator_session`),
 *   remote logout with `x-logout-client` (3s timeout, failures logged only),
 *   then ALWAYS `clearStorageData`. Never throws to the caller. There is no
 *   partition index to clean: both partitions derive directly from the
 *   account (plan decision 8 — writing an index like payment's was rejected).
 *
 * This module mirrors payment-center.ts's injection discipline: it is NOT
 * statically imported by webview-security.ts — everything the gate needs
 * flows through the injected setters.
 */

import { session } from 'electron'
import { AdminClient } from '@polo-ai/shared/admin'
import { getAdminUrl } from '@polo-ai/shared/config/storage'
import {
  adminConsolePartitionForAccount,
  isAdminConsolePartition,
  type AdminConsoleSide,
} from '../shared/tab-browser-partition'
import { setAdminConsolePolicy, setAdminConsoleDownloadInstaller } from './webview-security'
import { resolveAdminOrigin } from './payment-center'
import { windowLog } from './logger'

const ENTERPRISE_SESSION_COOKIE_NAME = 'enterprise_session'
const CREATOR_SESSION_COOKIE_NAME = 'creator_session'
const LOGOUT_REQUEST_TIMEOUT_MS = 3000

/** Cookie that authenticates each console side against the admin origin. */
const SIDE_COOKIE_NAMES: Record<AdminConsoleSide, string> = {
  enterprise: ENTERPRISE_SESSION_COOKIE_NAME,
  creator: CREATOR_SESSION_COOKIE_NAME,
}

/** The `x-logout-client` value the server expects per side. */
const SIDE_LOGOUT_CLIENTS: Record<AdminConsoleSide, 'enterprise-admin' | 'creator-workbench'> = {
  enterprise: 'enterprise-admin',
  creator: 'creator-workbench',
}

/**
 * Called once at startup (before `installWebviewSecurityHandlers`, from the
 * same setup step as `installPaymentCenterPolicy`): injects the gate policy.
 * When the admin origin is not configured the policy stays null and the gate
 * fails closed for every admin-console partition.
 */
export function installAdminConsolePolicy(): void {
  const adminOrigin = resolveAdminOrigin()
  setAdminConsolePolicy(adminOrigin ? { adminOrigin } : null)
  setAdminConsoleDownloadInstaller(attachAdminConsoleDownloadHandler)
}

// Admin partitions whose download handler is installed (once per partition).
const downloadHandledPartitions = new Set<string>()

/**
 * Arms the save-dialog download policy on an admin-console partition — ONCE
 * per partition per process. Only `setSaveDialogOptions({ defaultPath })`:
 * the system save dialog appears, the user picks the location, and Electron's
 * default download pipeline handles the rest (no setSavePath, no
 * preventDefault, no silent auto-save).
 */
export function attachAdminConsoleDownloadHandler(partition: string): void {
  if (!isAdminConsolePartition(partition)) return
  if (downloadHandledPartitions.has(partition)) return
  downloadHandledPartitions.add(partition)
  try {
    session.fromPartition(partition).on('will-download', (_event, item) => {
      // Log the redacted descriptor only — never the URL, and a download has
      // no ticket fragment anyway; the filename is not a secret.
      windowLog.info(
        '[admin-console] download save dialog for guest file',
        item.getFilename(),
      )
      item.setSaveDialogOptions({ defaultPath: item.getFilename() })
    })
  } catch (error) {
    downloadHandledPartitions.delete(partition)
    windowLog.warn(
      '[admin-console] failed to install the download handler:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Revokes both embedded console sessions of an account: for each side, the
 * side cookie (if present and non-empty) is logged out remotely via
 * `logoutConsoleSession` (cookie value as the request credential + the side's
 * `x-logout-client` header, 3s timeout, failures logged only) and the
 * partition storage is ALWAYS cleared — a console cookie must never outlive
 * the account just because the remote call failed. Both partitions derive
 * from the account alone, so there is no index to consult or clean. This
 * function NEVER throws to the caller: the logout flow is fire-and-forget
 * around it. (POO-326 U7 will also clear the per-account+kind handoff
 * rejection memory here once that state exists.)
 */
export async function revokeAdminConsoleSessions(accountId: string): Promise<void> {
  try {
    const adminUrl = getAdminUrl()
    const adminOrigin = resolveAdminOrigin()
    for (const side of ['enterprise', 'creator'] as const) {
      const partition = adminConsolePartitionForAccount(accountId, side)
      try {
        const ses = session.fromPartition(partition)
        const cookies = await ses.cookies.get(
          adminOrigin
            ? { url: adminOrigin, name: SIDE_COOKIE_NAMES[side] }
            : { name: SIDE_COOKIE_NAMES[side] },
        )
        const token = cookies.find(cookie => typeof cookie.value === 'string' && cookie.value.length > 0)?.value
        if (token && adminUrl) {
          try {
            await new AdminClient(adminUrl, { requestTimeoutMs: LOGOUT_REQUEST_TIMEOUT_MS })
              .logoutConsoleSession(token, SIDE_LOGOUT_CLIENTS[side])
          } catch (error) {
            windowLog.warn(
              '[admin-console] console session revoke failed:',
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        // Always clear, even when the remote revoke failed or was skipped.
        await ses.clearStorageData()
      } catch (error) {
        windowLog.warn(
          '[admin-console] console partition cleanup failed:',
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  } catch (error) {
    // Logout must never fail because revocation did.
    windowLog.warn(
      '[admin-console] console session revocation failed:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Schedules `revokeAdminConsoleSessions` once `teardown` settles — the exact
 * hook shape as the payment revoke: detached from (and strictly AFTER) the
 * account's runtime teardown chain, on both fulfill and reject, never
 * affecting the teardown outcome.
 */
export function scheduleAdminConsoleRevokeAfter(accountId: string, teardown: Promise<unknown>): void {
  const start = () => { void revokeAdminConsoleSessions(accountId) }
  void teardown.then(start, start)
}

/** Test seam: clears the in-memory download-handler bookkeeping. */
export function __resetAdminConsoleForTests(): void {
  downloadHandledPartitions.clear()
}
