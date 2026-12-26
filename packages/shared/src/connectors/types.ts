/**
 * POO-486 U0 — Connector domain types (shared, renderer-safe).
 *
 * A "connector" bundles ONE external service into the ProductSpace: the
 * market page lists the built-in catalog (catalog.ts) and
 * per account+ProductSpace the user connects instances of them. Connection
 * state lives per SPACE — "连接按空间各自独立" — so every instance is keyed
 * by the triple accountId::productSpaceId::connectorId (connectorInstanceKey).
 *
 * Secrets never live here: connector credentials ride the existing encrypted
 * credential store under the `connector` key type
 * (`connector::{accountId}::{spaceId}::{connectorId}`, credentials/types.ts).
 * This module carries the non-secret instance/status model only.
 */

/** The four built-in cloud connector bundles (POO-486 U0 catalog). */
export type ConnectorId =
  | 'feishu'
  | 'dingtalk'
  | 'wecom'
  | 'wechat'

/** Three-state lifecycle of ONE connector instance in ONE space. */
export type ConnectorStatus = 'idle' | 'connecting' | 'connected'

/**
 * Non-secret connection state of ONE bundle in ONE ProductSpace. `idle` is
 * the ABSENCE of a stored instance — consumers only ever see stored rows
 * ('connecting'/'connected') and treat a missing row as idle.
 */
export interface ConnectionInstance {
  connectorId: ConnectorId
  status: ConnectorStatus
  /** ISO timestamp of the moment the instance reached 'connected'. */
  connectedAt?: string
  /** Non-secret failure note for a failed/stalled connect attempt (U2+). */
  error?: string
}

/** Scope tuple every connector instance belongs to. */
export interface ConnectorScope {
  accountId: string
  productSpaceId: string
}

/**
 * The instance key: accountId::productSpaceId::connectorId. Kept in ONE
 * place so storage partitioning, credentials keys and future tool gating
 * quote the same shape.
 */
export function connectorInstanceKey(
  accountId: string,
  productSpaceId: string,
  connectorId: ConnectorId,
): string {
  return `${accountId}::${productSpaceId}::${connectorId}`
}

/**
 * POO-486 U3: how the DingTalk device-code flow can end without 'connected'.
 * `admin_pending` = the session ended while still waiting for the admin's
 * one-click approval of the org's CLI access (the CLI exited / the user gave
 * up first), `cli_error` = the bundled dws CLI itself failed.
 */
export type DingtalkConnectFailureReason =
  | 'user_cancelled'
  | 'timeout'
  | 'admin_pending'
  | 'cli_error'
  | 'spawn_failed'

/**
 * POO-486 U3: how the WeCom robot long-connection attempt can end without
 * 'connected'. `auth_failed` = the BotID/Secret handshake was refused,
 * `network_error` = the WebSocket channel never came up.
 */
export type WecomConnectFailureReason = 'user_cancelled' | 'timeout' | 'auth_failed' | 'network_error'

/**
 * Every terminal connect failure the CHANGED push can carry across the
 * bundles (U3/U4 dingtalk/wecom/wechat families). One union so the
 * renderer's single toast mapping stays exhaustive.
 */
export type ConnectorConnectFailureReason =
  | DingtalkConnectFailureReason
  | WecomConnectFailureReason

/** Payload of the `connectors:changed` push (main → every renderer). */
export interface ConnectorInstancesChanged {
  accountId: string
  productSpaceId: string
  /** The FULL instance list of that scope after the change (small: ≤ 4 rows). */
  instances: ConnectionInstance[]
  /**
   * POO-486: the terminal failure of the connect flow that CAUSED this
   * push (the row already went back to idle in `instances`). Absent for
   * plain connect/disconnect pushes — the renderer turns it into one toast.
   */
  lastConnectFailure?: { connectorId: ConnectorId; reason: ConnectorConnectFailureReason }
}
