/**
 * POO-486 U0 — Connector domain types (shared, renderer-safe).
 *
 * A "connector" bundles ONE external service (or a local folder) into the
 * ProductSpace: the market page lists the built-in catalog (catalog.ts) and
 * per account+ProductSpace the user connects instances of them. Connection
 * state lives per SPACE — "连接按空间各自独立" — so every instance is keyed
 * by the triple accountId::productSpaceId::connectorId (connectorInstanceKey).
 *
 * Secrets never live here: connector credentials ride the existing encrypted
 * credential store under the `connector` key type
 * (`connector::{accountId}::{spaceId}::{connectorId}`, credentials/types.ts).
 * This module carries the non-secret instance/status model only.
 */

/** The eight built-in connector bundles (POO-486 U0 catalog). */
export type ConnectorId =
  | 'feishu'
  | 'dingtalk'
  | 'wecom'
  | 'wechat'
  | 'folder-downloads'
  | 'folder-desktop'
  | 'folder-documents'
  | 'folder-custom'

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
  /**
   * POO-486 U1: the device-local absolute root path of a CONNECTED folder
   * bundle (folder-* instances only). The fixed folders re-derive it from the
   * OS on every boot; only `folder-custom` PERSISTS the user-chosen directory
   * so the connection survives a restart. Never secret — it names a directory
   * the user explicitly connected.
   */
  path?: string
}

/** The four local-folder bundles (POO-486 U1). */
export const FOLDER_CONNECTOR_IDS = [
  'folder-downloads',
  'folder-desktop',
  'folder-documents',
  'folder-custom',
] as const satisfies readonly ConnectorId[]

export type FolderConnectorId = (typeof FOLDER_CONNECTOR_IDS)[number]

/** True when the id names one of the four local-folder bundles. */
export function isFolderConnectorId(id: string): id is FolderConnectorId {
  return (FOLDER_CONNECTOR_IDS as readonly string[]).includes(id)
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
 * How ONE folder connect attempt ended without 'connected' (POO-486 U1).
 * `user_denied` = the OS authorization was refused (macOS TCC), `timeout` =
 * no answer within the probe budget, `path_missing` = the directory is gone.
 */
export type FolderConnectFailureReason = 'user_denied' | 'timeout' | 'path_missing'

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
 * bundles (U1 folders + U3 dingtalk/wecom). One union so the renderer's
 * single toast mapping stays exhaustive.
 */
export type ConnectorConnectFailureReason =
  | FolderConnectFailureReason
  | DingtalkConnectFailureReason
  | WecomConnectFailureReason

/** Payload of the `connectors:changed` push (main → every renderer). */
export interface ConnectorInstancesChanged {
  accountId: string
  productSpaceId: string
  /** The FULL instance list of that scope after the change (small: ≤ 8 rows). */
  instances: ConnectionInstance[]
  /**
   * POO-486 U1: the terminal failure of the connect flow that CAUSED this
   * push (the row already went back to idle in `instances`). Absent for
   * plain connect/disconnect pushes — the renderer turns it into one toast.
   */
  lastConnectFailure?: { connectorId: ConnectorId; reason: ConnectorConnectFailureReason }
}
