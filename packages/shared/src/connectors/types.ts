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

/** Payload of the `connectors:changed` push (main → every renderer). */
export interface ConnectorInstancesChanged {
  accountId: string
  productSpaceId: string
  /** The FULL instance list of that scope after the change (small: ≤ 8 rows). */
  instances: ConnectionInstance[]
}
