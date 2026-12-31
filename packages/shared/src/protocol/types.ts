/**
 * Wire protocol types for the WS-based RPC layer.
 *
 * Shared between server (main process / headless) and client (renderer / Node).
 */

import {
  LOCAL_APP_ERROR_CODES,
  LOCAL_APP_INSTALL_RPC_TIMEOUT_MS,
  type LocalAppErrorCode,
} from './local-apps'
// POO-422 (rules 02/03): every error-code import below resolves to a zod-free
// leaf module. The LOCAL families moved to `*-codes.ts` leaves (re-exported by
// their schema modules, so other importers are unaffected); the GENERATED
// contract families are mirrored in `../admin/contract-codes.ts` because their
// schema modules (all `zod`-importing, some GENERATED/do-not-edit) would drag
// the whole contract schema chain onto the Electron preload's startup path.
// Drift between the mirrors and the contracts is pinned by
// `__tests__/protocol-code-leaves.test.ts`.
import { PC_ERROR_CODES, type PcErrorCode } from '../admin/contract-codes'
import { PROJECT_ERROR_CODES, type ProjectErrorCode } from '../admin/contract-codes'
import {
  CLIENT_ENTERPRISE_ERROR_CODES,
  type ClientEnterpriseErrorCode,
} from '../admin/contract-codes'
import { PROJECT_SKILLS_ERROR_CODES, type ProjectSkillsErrorCode } from '../admin/contract-codes'
import { PAUTO_ERROR_CODES, type ProjectAutomationsErrorCode } from '../admin/contract-codes'
import { PC_LOCAL_ERROR_CODES, type PcLocalErrorCode } from './project-context-codes'
import {
  PROJECT_SKILLS_LOCAL_ERROR_CODES,
  type ProjectSkillsLocalErrorCode,
} from './project-skills-codes'
import {
  PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES,
  type ProjectAutomationsLocalErrorCode,
} from './project-automations-codes'
import { PM_LOCAL_ERROR_CODES, type PmLocalErrorCode } from './project-members-codes'
import { SESSION_PROJECT_ERROR_CODES, type SessionProjectErrorCode } from './session-project'
import { MYAPPS_LOCAL_ERROR_CODES, type MyAppsLocalErrorCode } from './my-apps-codes'
import { SUB_AGENTS_ERROR_CODES, type SubAgentErrorCode } from './sub-agent-codes'
// 能力直通 (POO-667 C0): the extAccess coded-error leaf (zero zod, same
// discipline as sub-agent-codes) + the push payload shapes of the extAccess
// family and projectMembers:changed (patch 36). The CapabilityInvokeResult
// here is the wire MIRROR of the canonical shape in
// @polo-ai/session-tools-core (capability-types.ts) — session-tools-core
// never imports @polo-ai/shared (leaf discipline), so the mirror travels
// this direction only; equality is type-pinned in
// __tests__/external-access-codes.test.ts.
import { EXT_ACCESS_ERROR_CODES, type ExtAccessErrorCode } from './external-access-codes'

// ---------------------------------------------------------------------------
// Message envelope
// ---------------------------------------------------------------------------

export type MessageType =
  | 'handshake'
  | 'handshake_ack'
  | 'request'
  | 'response'
  | 'event'
  | 'error'
  | 'sequence_ack'

export interface MessageEnvelope {
  /** Correlation ID. UUIDv4 for requests; echoed in responses. */
  id: string
  type: MessageType
  /** Required for request / response / event / error. */
  channel?: string
  /** Request args or event payload. */
  args?: unknown[]
  /** Response payload. */
  result?: unknown
  /** Structured error. */
  error?: WireError
  /** Sent on handshake / handshake_ack. */
  protocolVersion?: string
  /** Sent on handshake by the client. */
  workspaceId?: string
  /** Sent on handshake for remote auth. */
  token?: string
  /** Assigned by server in handshake_ack. */
  clientId?: string
  /** Server identity stamp on outgoing events. For MultiClient source disambiguation. */
  serverId?: string
  /** Electron webContents.id, sent on handshake by local clients. */
  webContentsId?: number
  /** Client capabilities advertised on handshake. */
  clientCapabilities?: string[]
  /** Server-registered channels, sent in handshake_ack. Clients use this to avoid calling unavailable channels. */
  registeredChannels?: string[]

  // -- Reliable delivery fields --

  /** Per-client monotonic delivery sequence number, assigned when an event is targeted to that client. */
  seq?: number
  /** Client's last processed per-client seq — sent in sequence_ack and reconnect handshake. */
  lastSeq?: number
  /** Previous clientId — sent by client on reconnect handshake. */
  reconnectClientId?: string
  /** True when handshake_ack is for a reconnection (vs fresh connect). */
  reconnected?: boolean
  /** True when server buffer was evicted — client must do a full state refresh. */
  stale?: boolean
  /** Server app version, sent in handshake_ack. Clients can use this for compatibility checks. */
  serverVersion?: string
}

export interface WireError {
  code: ErrorCode
  message: string
  data?: unknown
}

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'HANDLER_ERROR'
  | 'CHANNEL_NOT_FOUND'
  | 'AUTH_FAILED'
  | 'PROTOCOL_VERSION_UNSUPPORTED'
  | 'SESSION_NOT_IDLE'
  | 'SESSION_ID_CONFLICT'
  // POO-205 C5 (X2): sendMessage refused because the session's persisted
  // content exists on disk but could not be loaded into memory — sending
  // would risk persisting over the unreadable history with an empty one.
  | 'SESSION_CONTENT_UNAVAILABLE'
  | 'ARTIFACT_NOT_PORTABLE'
  | 'TRANSFER_TOO_LARGE'
  | 'TRANSFER_TIMEOUT'
  | 'TRANSFER_VERIFICATION_FAILED'
  | 'REQUEST_TIMEOUT'
  | 'CAPABILITY_UNAVAILABLE'
  | 'CLIENT_DISCONNECTED'
  | 'CLIENT_REQUEST_TIMEOUT'
  | 'BROWSER_NO_CAPABLE_CLIENT'
  | 'BROWSER_INSTANCE_NOT_OWNED'
  // POO-265 U3b (decision E / Spec D8): the user-side browserPane navigate /
  // goBack / goForward / reload handlers refuse a tab the assistant is
  // currently operating (`agentControl.active && mode === 'none'`) — the
  // assistant itself keeps using the capability channel, which is never gated.
  | 'BROWSER_AGENT_OPERATING'
  | 'BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED'
  | 'BROWSER_REMOTE_EVALUATE_BLOCKED'
  | LocalAppErrorCode
  | PcErrorCode
  | ProjectSkillsErrorCode
  | ProjectSkillsLocalErrorCode
  | ProjectAutomationsErrorCode
  | ProjectAutomationsLocalErrorCode
  | ClientEnterpriseErrorCode
  | PmLocalErrorCode
  | ProjectErrorCode
  | SessionProjectErrorCode
  | MyAppsLocalErrorCode
  | SubAgentErrorCode
  | ExtAccessErrorCode

/**
 * Every code the transport preserves across the wire. This set MUST stay in
 * lock-step with the `ErrorCode` union above: a union member missing here is
 * silently rewritten to `HANDLER_ERROR` on the wire, which erases exactly the
 * distinction the receiver's error mapping branches on (POO-108 review fix
 * round B9 — the previously missing LocalApp members are the live example).
 * Domain unions (`LocalAppErrorCode`,
 * `PcErrorCode`) are spread in so the two can never drift apart again.
 */
export const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  'HANDLER_ERROR',
  'CHANNEL_NOT_FOUND',
  'AUTH_FAILED',
  'PROTOCOL_VERSION_UNSUPPORTED',
  'SESSION_NOT_IDLE',
  'SESSION_ID_CONFLICT',
  // POO-205 C5 (X2): the session's on-disk content exists but failed to
  // load; sends are refused rather than risking an empty-history overwrite.
  'SESSION_CONTENT_UNAVAILABLE',
  'ARTIFACT_NOT_PORTABLE',
  'TRANSFER_TOO_LARGE',
  'TRANSFER_TIMEOUT',
  'TRANSFER_VERIFICATION_FAILED',
  'REQUEST_TIMEOUT',
  'CAPABILITY_UNAVAILABLE',
  'CLIENT_DISCONNECTED',
  'CLIENT_REQUEST_TIMEOUT',
  'BROWSER_NO_CAPABLE_CLIENT',
  'BROWSER_INSTANCE_NOT_OWNED',
  // POO-265 U3b (decision E / Spec D8): see the ErrorCode union above.
  'BROWSER_AGENT_OPERATING',
  'BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED',
  'BROWSER_REMOTE_EVALUATE_BLOCKED',
  // LocalAppErrorCode, spelled out for the pre-union members the set carried
  // before it; the union-only members follow via the spread below.
  ...LOCAL_APP_ERROR_CODES,
  // PcErrorCode (POO-196): the project-context channels carry these pc_* codes
  // to the renderer; without the spread the transport would rewrite them all
  // to HANDLER_ERROR.
  ...PC_ERROR_CODES,
  // PcLocalErrorCode (POO-196): raised client-side at the workspace scope
  // gate, so it never rides the admin wire — but the transport still must not
  // rewrite it to HANDLER_ERROR or the renderer's recovery copy loses the
  // "enterprise project required" distinction.
  ...PC_LOCAL_ERROR_CODES,
  // ProjectSkillsErrorCode & ProjectSkillsLocalErrorCode (POO-253): the
  // pskill_* channels carry these stable codes across the IPC boundary.
  ...PROJECT_SKILLS_ERROR_CODES,
  ...PROJECT_SKILLS_LOCAL_ERROR_CODES,
  // ProjectAutomationsErrorCode & ProjectAutomationsLocalErrorCode (POO-496):
  // the automations:create/update/runNow/listProject/claimRun channels carry
  // the pauto_* codes across the IPC boundary — both the generated contract's
  // wire codes and the adapter's own unavailable/signed-out codes must survive
  // the transport, or the renderer's per-code recovery copy collapses.
  ...PAUTO_ERROR_CODES,
  ...PROJECT_AUTOMATIONS_LOCAL_ERROR_CODES,
  // ClientEnterpriseErrorCode (POO-196 追加轮): the project-members channels
  // surface the generated contract's stable codes (phone_verification_required,
  // account_enterprise_exists, target_already_member, …). The admin client's
  // alias table still normalizes seven of them to legacy uppercase spellings
  // and server-core maps those back — both spellings must survive the
  // transport, or the renderer's recovery copy collapses to a generic failure.
  ...CLIENT_ENTERPRISE_ERROR_CODES,
  // PmLocalErrorCode (POO-196 追加轮): raised at the trusted side's own gate
  // (personal space, signed out, scope moved mid-command) so the renderer can
  // tell "no project here" and "switching accounts" apart from a down service.
  ...PM_LOCAL_ERROR_CODES,
  // ProjectErrorCode (POO-205, poo205-contract-r1): the project & my-apps
  // channels answer with these prj_*/myapps_* codes; without the spread the
  // transport rewrites every one of them to HANDLER_ERROR and the renderer's
  // per-code recovery copy (prj_last_owner, prj_member_not_in_organization…)
  // can never branch.
  ...PROJECT_ERROR_CODES,
  // SessionProjectErrorCode (POO-205 C6 + POO-269 D1): the session layer
  // raises these at its own project-binding gate (create/branch/import).
  // Without the spread the transport rewrites every one of them to
  // HANDLER_ERROR and the renderer's per-code recovery copy (project
  // required in any committed space, branch across projects) can never
  // branch. PROJECT_BINDING_REJECTED_IN_PERSONAL_SPACE is retired in this
  // repo but stays whitelisted: an OLD remote workspace server can still
  // raise it against a personal-space binding.
  ...SESSION_PROJECT_ERROR_CODES,
  // MyAppsLocalErrorCode (POO-205 C12): the myapps channels' own boundary
  // codes. Two of the three also ride PROJECT_ERROR_CODES, but
  // `myapps_scope_changed` is raised ONLY at the trusted side's own committed
  // fence — without this spread the transport rewrites it to HANDLER_ERROR
  // and the renderer's "the active space changed" recovery copy can never
  // branch.
  ...MYAPPS_LOCAL_ERROR_CODES,
  // SubAgentErrorCode (POO-612 C5a): the sub-agents settings channels' own
  // boundary codes (payload shape, not-found / revision conflict, store
  // unusable / write failed, offline read-only). All raised Main-side; the
  // renderer's per-code recovery copy (C5b) needs them to survive the
  // transport — field-level draft failures ride the ok:false issues[] result,
  // never these codes.
  ...SUB_AGENTS_ERROR_CODES,
  // ExtAccessErrorCode (POO-667 C0): the extAccess family's own boundary
  // codes (pairing lifecycle, caller-class policy, high-risk confirmation
  // outcomes, library.upload conflict). C1's handlers raise them and the
  // CLI/renderer per-code recovery copy (C2/C3) branches on them — without
  // this spread the transport rewrites every one to HANDLER_ERROR and the
  // code → exit-code / i18n mappings collapse. Bad secrets keep riding the
  // existing AUTH_FAILED; field-level argument failures ride validation_error
  // / service-layer codes (patch 05), never these.
  ...EXT_ACCESS_ERROR_CODES,
])

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && KNOWN_ERROR_CODES.has(value)
}

/**
 * Sender-side helper for throwing transport errors with a typed `code`.
 *
 * Class identity is lost across the wire — the transport reconstructs a plain
 * `Error` with `.code` on the receiving side. Receivers MUST branch on
 * `err.code === 'X'`, never `err instanceof CodedError`.
 */
export class CodedError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = 'CodedError'
  }
}

// ---------------------------------------------------------------------------
// 能力直通 (POO-667 C0) — extAccess / projectMembers:changed payloads
//
// Contract-only card: these shapes are the patch-36 payload table. No
// handler exists yet (C1). The CapabilityInvokeResult is the wire MIRROR of
// the canonical type in @polo-ai/session-tools-core/capability-types.ts
// (that package never imports @polo-ai/shared — leaf discipline); the
// mirror's equality is type-pinned in __tests__/external-access-codes.test.ts.
// ---------------------------------------------------------------------------

/** Where one capability invocation came from (audit `source` / confirm source). */
export type CapabilitySource = 'cli-direct' | 'cli-turn' | 'chat'

/** One line of `~/.polo-ai/external-access/audit.jsonl` (plan「CLI 安全门机制」). */
export interface AuditLine {
  v: 1
  seq: number
  ts: string
  source: CapabilitySource
  pairId?: string
  pairName?: string
  sessionId?: string
  /** Capability id from the manifest. */
  capability: string
  risk: 'standard' | 'high'
  /** summarizeArgs-generated one-liner, ≤200 chars, never raw args/secrets. */
  summary: string
  /**
   * Structured summary i18n key (review P2-7):
   * `capability.<id>.summary.<leaf>`, all seven locales. `summary` stays
   * the server-rendered zh fallback so old consumers keep working.
   */
  summaryKey?: string
  /** Interpolation params for `summaryKey`; values are string | number only. */
  summaryParams?: Record<string, string | number>
  outcome:
    | 'allowed'
    | 'denied'
    | 'confirm_approved'
    | 'confirm_denied'
    | 'confirm_timeout'
    | 'confirm_unavailable'
    | 'failed'
  errorCode?: string
  durationMs: number
}

/**
 * Response of `extAccess:auditTail` (C3). `filePath` is the SERVER-resolved
 * real audit file path — it honors `POLO_AI_CONFIG_DIR`; the renderer must
 * not assemble `~/.polo-ai` paths itself (review P2-4, AGENTS.md「每次都要
 * 守的 #2」：路径不由前端猜).
 */
export interface AuditTailResponse {
  lines: AuditLine[]
  /** Absolute path of the audit JSONL file the tail came from. */
  filePath?: string
}

/**
 * Main → renderer push `extAccess:pairRequested` (all): a CLI asked to pair.
 * Everything except pairId and the timestamps is caller self-reported — the
 * overlay labels it as such (C3).
 */
export interface PairRequestedEvent {
  pairId: string
  name: string
  pid: number
  cliVersion: string
  workspaceId: string
  requestedAt: string
  /** 5-minute TTL from requestedAt. */
  expiresAt: string
}

/** Terminal status of one pairing request (push `extAccess:pairResolved`). */
export interface PairResolvedEvent {
  pairId: string
  status: 'approved' | 'denied' | 'expired'
  workspaceId?: string
}

/**
 * One pairing record for the settings page (response of
 * `extAccess:listPairs`). NEVER carries the secret or its hash — those stay
 * in the pair store (C1).
 */
export interface PairRecord {
  pairId: string
  name: string
  status: 'pending' | 'approved' | 'denied' | 'revoked' | 'expired'
  createdAt: string
  expiresAt?: string
  approvedAt?: string
  approvedByAccountId?: string
  approvedByWorkspaceId?: string
  revokedAt?: string
  lastSeenAt?: string
}

/** How a pending high-risk confirmation settled (push `extAccess:confirmResolved`). */
export type CapabilityConfirmOutcome = 'approved' | 'denied' | 'timeout' | 'unavailable'

/**
 * Main → renderer push `extAccess:confirmRequested` (all): ONE pending
 * high-risk confirmation. `summary` is the manifest's summarizeArgs
 * one-liner (≤200 chars, no raw args); `titleKey` resolves per locale.
 */
export interface CapabilityConfirmRequest {
  requestId: string
  /** Capability id from the manifest. */
  capabilityId: string
  titleKey: string
  summary: string
  /**
   * Structured summary i18n key (review P2-7):
   * `capability.<id>.summary.<leaf>`, all seven locales. `summary` stays
   * the server-rendered zh fallback so old consumers keep working.
   */
  summaryKey?: string
  /** Interpolation params for `summaryKey`; values are string | number only. */
  summaryParams?: Record<string, string | number>
  source: CapabilitySource
  pairId: string
  pairName?: string
  sessionId?: string
  workspaceId: string
  createdAt: string
  /** 120-second confirm window from createdAt. */
  expiresAt: string
}

/** Terminal state of ONE pending confirmation (push `extAccess:confirmResolved`). */
export interface CapabilityConfirmResolvedEvent {
  requestId: string
  outcome: CapabilityConfirmOutcome
}

/**
 * One row of the `extAccess:capabilities` catalog (CLI `polo cap list`).
 * `summaryKey` = `capability.<id>.summary`; `supportsWait` ⇔ the manifest
 * entry carries a `wait` probe.
 */
export interface CapabilityListEntry {
  id: string
  domain: 'project' | 'library' | 'connector' | 'system'
  risk: 'standard' | 'high'
  /** Usable from conversation session tools (13 first-batch entries). */
  chat: boolean
  /** Usable via `polo cap` (all 17 first-batch entries). */
  cli: boolean
  status: 'exposed' | 'not_exposed' | 'ui_action'
  supportsWait: boolean
  summaryKey: string
}

/**
 * Wire MIRROR of @polo-ai/session-tools-core `CapabilityInvokeResult`
 * (patch 05). Business failures answer `ok:false` and never throw; `error`
 * is EXT_ACCESS_* (16 codes) | 'validation_error' | the service-layer code
 * verbatim (pm_* / prj_* / pc_* …); `message` is the service text verbatim
 * with field paths and allowed values (POO-361); `data` carries structured
 * supplements — conflict rows only today (patch 27).
 */
export type CapabilityInvokeResult =
  | { ok: true; data: unknown; message: string }
  | { ok: false; error: string; message: string; data?: unknown }

/**
 * Main → renderer push `projectMembers:changed` (all; patch 32). Sent by
 * C4's change executors after EVERY successful project/member mutation so
 * the renderer directory/roster stores reload; `scope` lets windows of other
 * account+space combinations ignore it.
 */
export interface ProjectMembersChangedEvent {
  v: 1
  scope: { accountId: string; productSpaceId: string }
  kind: 'project' | 'member'
  reason: 'create' | 'update' | 'archive' | 'restore' | 'member_add' | 'member_update_role' | 'member_remove'
  projectIds: string[]
  source: CapabilitySource
}

// ---------------------------------------------------------------------------
// Push target (server → clients)
// ---------------------------------------------------------------------------

export type PushTarget =
  | { to: 'all'; exclude?: string }
  | { to: 'workspace'; workspaceId: string; exclude?: string }
  | { to: 'client'; clientId: string }

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

export const PROTOCOL_VERSION = '1.0'

/** Heartbeat interval in ms. Server pings every 30s. */
export const HEARTBEAT_INTERVAL_MS = 30_000

/** Client that misses this many pongs gets terminated. */
export const HEARTBEAT_MAX_MISSED = 2

/** Default request timeout in ms. */
export const REQUEST_TIMEOUT_MS = 30_000
export const LONG_RUNNING_REQUEST_TIMEOUT_MS = LOCAL_APP_INSTALL_RPC_TIMEOUT_MS

/**
 * POO-330 (D1): `file:storeAttachmentByPath` stream-copies the user's local
 * file into the session attachment dir — up to hundreds of MB — so it gets a
 * dedicated RPC timeout ceiling instead of the 30 s default.
 */
export const ATTACHMENT_STORE_RPC_TIMEOUT_MS = 10 * 60 * 1000

/**
 * POO-329: `pc:uploadFile` streams the user's local file to the granted
 * upload URL inside the single RPC — large files on a real network routinely
 * run past the 30 s default, so it shares the attachment-store ceiling.
 */
export const PROJECT_FILE_UPLOAD_RPC_TIMEOUT_MS = 10 * 60 * 1000

/**
 * POO-637 card B (评审修复 P0): the 应用连接 wizard's two long RPCs ride the
 * WS transport's per-channel ceiling (client.ts and server.ts both consult
 * getRpcRequestTimeoutMs), so the ceiling must exceed the SLOWEST step the
 * main-process handler legitimately awaits:
 * - `connectors:startToolOAuth` awaits the USER's authorization in the opened
 *   browser — PoloOAuth's own watchdog gives the flow 5 minutes (300s), so the
 *   transport ceiling must be strictly larger or the renderer sees a 30s
 *   "Request timeout" while the handler is still waiting for the grant.
 * - `connectors:connectTool` runs the real-connect probe: a cold
 *   `npx`/`uvx`/`pipx` stdio install routinely runs past 30s, and an HTTP
 *   probe's worst case stacks to ~120s.
 * 10 minutes = the 5-minute OAuth watchdog + generous margin on both legs.
 */
export const TOOL_CONNECTOR_RPC_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 能力直通 (POO-667 C0): `extAccess:invoke` — the ONE audited capability
 * execution entry. The CLI's worst legitimate await stacks a high-risk
 * confirmation (server 120s card, CLI --confirm-timeout up to 600s) on top
 * of long-running executors, and `library.upload` alone owns a 10-minute
 * budget (patch 23: CLI request timeout for that capability = 600_000, the
 * same value). 10 minutes mirrors the attachment-store / tool-connector
 * ceilings above.
 */
export const EXT_ACCESS_INVOKE_RPC_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Per-channel MINIMUM RPC timeouts. Only channels whose work is unboundedly
 * long (local installs, large local file copies, user-driven OAuth flows)
 * appear here; every other channel keeps the caller's default.
 */
const LONG_RPC_CHANNELS: Record<string, number> = {
  // Runtime installation may include a large download and dependency preparation.
  'local-apps:install': LONG_RUNNING_REQUEST_TIMEOUT_MS,
  // POO-330 (D1): path-based attachment storage (stream copy of local files).
  'file:storeAttachmentByPath': ATTACHMENT_STORE_RPC_TIMEOUT_MS,
  // POO-329: project-file upload (create/replace/batch all ride this one RPC).
  'pc:uploadFile': PROJECT_FILE_UPLOAD_RPC_TIMEOUT_MS,
  // POO-637 (评审修复 P0): the tool-connector wizard's OAuth wait and the
  // real-connect probe — see TOOL_CONNECTOR_RPC_TIMEOUT_MS above.
  'connectors:startToolOAuth': TOOL_CONNECTOR_RPC_TIMEOUT_MS,
  'connectors:connectTool': TOOL_CONNECTOR_RPC_TIMEOUT_MS,
  // 能力直通 (POO-667 C0): the audited capability invoke entry — see
  // EXT_ACCESS_INVOKE_RPC_TIMEOUT_MS above.
  'extAccess:invoke': EXT_ACCESS_INVOKE_RPC_TIMEOUT_MS,
}

export function getRpcRequestTimeoutMs(channel: string, defaultTimeoutMs: number): number {
  const minimum = LONG_RPC_CHANNELS[channel]
  return minimum ? Math.max(defaultTimeoutMs, minimum) : defaultTimeoutMs
}

// -- Reliable delivery constants --

/** Max events to retain per client in the ring buffer. */
export const EVENT_BUFFER_MAX_SIZE = 500

/** Events older than this are evicted from the buffer. */
export const EVENT_BUFFER_TTL_MS = 30_000

/** How long to retain a disconnected client's buffer for potential reconnect. */
export const DISCONNECTED_CLIENT_TTL_MS = 60_000

/** Client sends a sequence_ack every N ms. */
export const SEQUENCE_ACK_INTERVAL_MS = 5_000
