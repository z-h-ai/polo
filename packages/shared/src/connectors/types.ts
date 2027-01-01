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
 *
 * POO-635/636: the instance-row id widens to AnyConnectorId
 * (ConnectorId | ToolConnectorId) so the SAME store and the SAME
 * connectors:changed push carry 应用连接 rows; the messaging four-id world
 * itself stays untouched (isConnectorId still guards CONNECT/CLAIM_CODE).
 */

import type { AnyConnectorId } from './tool-package'

/** POO-635/636: re-exported so the widened row id rides the types module too. */
export type { AnyConnectorId }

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
  /**
   * POO-635/636: AnyConnectorId — messaging rows keep their four ids, tool
   * rows carry their seat id. The on-disk check stays `typeof string`, so
   * existing rows need no migration.
   */
  connectorId: AnyConnectorId
  status: ConnectorStatus
  /** ISO timestamp of the moment the instance reached 'connected'. */
  connectedAt?: string
  /** Non-secret failure note for a failed/stalled connect attempt (U2+). */
  error?: string
  /**
   * POO-512/513: who may talk to Polo through the connected channel.
   * Absent = the owner is not known yet (every row written before POO-512/513,
   * and every freshly connected row until an identity is established).
   */
  owner?: ConnectorOwner
  /**
   * POO-512/513: lifecycle of the messaging channel riding on the connection.
   * Absent = channel state unknown (every row written before POO-512/513).
   */
  messaging?: ConnectorMessagingState
}

/**
 * POO-512/513: the OWNER of a connected channel — the one platform-side
 * conversation Polo serves through it. `ids` are platform-side sender
 * identifiers (the FIRST item is the primary one used to route replies);
 * `source` records how ownership was established: the account that ran the
 * connect flow itself ('connect_identity') or a stranger redeeming a claim
 * code ('claim_code').
 */
export interface ConnectorOwner {
  /** Platform-side sender identifiers; the FIRST item is the primary one. */
  ids: string[]
  source: 'connect_identity' | 'claim_code'
  /** ISO timestamp of the moment ownership was established. */
  claimedAt: string
}

/**
 * POO-512/513: lifecycle of the messaging channel riding on ONE connection.
 * `firstInboundAt` is the moment the owner's FIRST message was accepted
 * (the PAGE-03 "已开始" flag) — it only ever disappears together with the
 * whole row (disconnect), never on its own.
 */
export interface ConnectorMessagingState {
  /**
   * POO-664: `reconnecting` = a TRANSIENT channel interruption inside the
   * connected row (feishu consumer restart backoff / bus bounce, wecom
   * bounded reconnect window, wechat worker respawn) — the card must show
   * 「连接中断，正在重连」 instead of pretending online. The boot paths never
   * write it (a fresh process starts on 'starting' → 'ready'), so the value
   * never survives a restart.
   */
  state: 'starting' | 'ready' | 'unavailable' | 'reconnecting'
  /** ISO timestamp of the first accepted owner message (PAGE-03 flag). */
  firstInboundAt?: string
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
  connectorId: AnyConnectorId,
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
 * `network_error` = the WebSocket channel never came up. POO-495 adds two
 * channel-level terminal states: `permission_denied` = the org admin never
 * enabled the 智能机器人 long-connection permission (the subscribe was
 * rejected), `kicked` = the robot connected to ANOTHER Polo and this
 * channel was kicked (互踢).
 */
export type WecomConnectFailureReason =
  | 'user_cancelled'
  | 'timeout'
  | 'auth_failed'
  | 'network_error'
  | 'permission_denied'
  | 'kicked'

/**
 * POO-512/513: how the MESSAGING channel riding a connection can fail the
 * connect flow or die after 'connected'. `messaging_unavailable` = the
 * connection's data/auth half is fine but the messaging half never came up
 * (e.g. Feishu message permissions were never granted, the event consumer
 * never became ready); `revoked` = the platform-side authorization was
 * revoked after the fact — Polo disconnects the row, the collected library
 * data stays.
 */
export type ConnectorMessagingFailureReason = 'messaging_unavailable' | 'revoked'

/**
 * Every terminal connect failure the CHANGED push can carry across the
 * bundles (U3/U4 dingtalk/wecom/wechat families + the POO-512/513 messaging
 * channel). One union so the renderer's single toast mapping stays exhaustive.
 * POO-576/579: `cli_exit` joins for the Feishu device-code flow (the bundled
 * lark-cli exited before a grant — POO-576 review: the failed push now also
 * carries the flow's `reason`).
 */
export type ConnectorConnectFailureReason =
  | DingtalkConnectFailureReason
  | WecomConnectFailureReason
  | ConnectorMessagingFailureReason
  | 'cli_exit'
  /**
   * POO-635/636: the tool-connector families. `tool_oauth_failed` = the
   * oauth sub-flow for a tool seat never produced a token, `auth_expired` =
   * a stored token expired and the read-time refresh failed (the row and the
   * credential go, the push explains why).
   */
  | 'tool_oauth_failed'
  | 'auth_expired'

/**
 * POO-576/579: WHY a connect attempt ended without 'connected', in the
 * renderer's five explanatory-bucket vocabulary (the raw per-family
 * `reason` above stays the machine truth). `not_confirmed` = the user never
 * confirmed inside the connector app, `network` = unstable connectivity,
 * `permission_missing` = the chat/messaging permission was never granted,
 * `tool_error` = the connector's official component failed, `path_too_long`
 * = the local storage location exceeds an OS limit, `qr_expired` = the QR
 * code timed out without a scan.
 */
export type ConnectorFailureDetail =
  | 'not_confirmed'
  | 'network'
  | 'permission_missing'
  | 'tool_error'
  | 'path_too_long'
  | 'qr_expired'
  /**
   * POO-635/636: the API key an application connection presented was
   * rejected (七语桶 connector.fail.detail.keyInvalid).
   */
  | 'key_invalid'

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
   * POO-576/579: `detail` optionally carries the coarse failure bucket above
   * so the toast can explain WHY (absent = the generic copy).
   */
  lastConnectFailure?: {
    /** POO-635/636: AnyConnectorId — tool seats ride the same failure push. */
    connectorId: AnyConnectorId
    reason: ConnectorConnectFailureReason
    detail?: ConnectorFailureDetail
  }
}
