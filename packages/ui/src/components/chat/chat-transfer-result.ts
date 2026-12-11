/**
 * POO-331 S5 (D7) — the renderer-side parser and view-model builder for the
 * machine-readable transfer marker line the chat-side write tools append to
 * their tool results:
 *
 *   CHAT_TRANSFER_RESULT_V1 {"v":1,"transferId":"…","kind":"install","status":"…",…}
 *
 * The marker IS the transport (structuredContent never reaches the renderer);
 * the app-decision lifecycle lands its snapshots by rewriting the SAME tool
 * message (D7 #3), so the row re-derives from the message result every time.
 *
 * This module lives in packages/ui ON PURPOSE and must not import
 * session-tools-core at runtime (D7 #2 — same discipline as project-refs.ts
 * twin of PC_REFS_V1): the marker string, the status vocabulary, the failure
 * reason vocabulary, and the payload shape are copied here and pinned on both
 * sides by fixture tests.
 *
 * Parsing rules (D7 #2): only COMPLETED tool messages of the known install
 * tool name count (bare and `mcp__session__` prefixed); the marker is looked
 * for inside the LAST 10,000 characters of the result text; a malformed or
 * wrong-shaped line is ignored (never breaks the turn); each qualifying
 * message yields at most one row model (the last valid marker line wins).
 */

/** Copied string twin of session-tools-core's CHAT_TRANSFER_RESULT_V1 (D7 #2). */
export const CHAT_TRANSFER_RESULT_MARKER = 'CHAT_TRANSFER_RESULT_V1'

/** The marker is only trusted inside this trailing window of the tool result. */
const CHAT_TRANSFER_TAIL_WINDOW_CHARS = 10_000

/** Copied status vocabulary twin (chat-transfer-types.ts CHAT_TRANSFER_STATUSES). */
export const CHAT_TRANSFER_STATUSES = [
  'awaiting_user',
  'executing',
  'done',
  'partial',
  'failed',
  'cancelled',
  'expired',
  'interrupted',
] as const

export type ChatTransferStatus = (typeof CHAT_TRANSFER_STATUSES)[number]

/** Copied failure-reason vocabulary twin (chat-transfer-types.ts). */
export const CHAT_TRANSFER_FAILURE_REASONS = [
  'source_unreadable',
  'invalid_package',
  'payload_too_large',
  'not_authorized',
  'manifest_changed',
  'slug_conflict',
  'service_unavailable',
  'executor_unavailable',
  'unknown',
] as const

export type ChatTransferFailureReason = (typeof CHAT_TRANSFER_FAILURE_REASONS)[number]

export type ChatTransferKind = 'install' | 'upload'

/** One manifest row on the WIRE (`n`名称 `s`字节 `t`状态 `r`原因 `a`资产 id `p`处理状态) — twin of ChatTransferResultRowSchema. */
export interface ChatTransferMarkerRowWire {
  n: string
  s?: number
  t: string
  r?: string
  a?: string
  p?: string
}

/** The view-ready manifest row the view model carries (wire keys mapped). */
export interface ChatTransferRowItem {
  name: string
  size?: number
  state: string
  reason?: string
  assetId?: string
  phase?: string
}

/** The wire shape twin of session-tools-core's ChatTransferResultPayloadSchema. */
export interface ChatTransferMarkerPayload {
  v: 1
  transferId: string
  kind: ChatTransferKind
  status: ChatTransferStatus
  choice?: string
  installed?: { name: string; fileCount: number }
  conflict?: { existingName: string; existingVersion: number; canDirectEdit: boolean; suggestedSlug?: string }
  reason?: ChatTransferFailureReason
  rows?: ChatTransferMarkerRowWire[]
}

/**
 * The pure-display row model the adapter hook feeds ChatTransferRow with
 * (D7 可替换接缝). Copy lives in the component; this carries only data.
 */
export interface ChatTransferRowModel {
  /** Stable React key: the backing message's id when the caller supplies one. */
  key: string
  transferId: string
  kind: ChatTransferKind
  status: ChatTransferStatus
  /** Display name when the payload carries one (installed name or the conflict's existing name). */
  name?: string
  /** The `done` outcome (the row renders nothing for done — 定案题1-B — but the data stays available to hosts). */
  installed?: { name: string; fileCount: number }
  /** Fixed failure-reason vocabulary value (copy resolved per key in the row). */
  reason?: ChatTransferFailureReason
  /** Manifest rows the producer wrote (the expanded list summary); usually absent for skill installs. */
  items: ChatTransferRowItem[]
}

/**
 * The structural slice of a chat message / TurnCard ActivityItem the parser
 * reads — the raw message shape (`role`/`content`) and TurnCard's ActivityItem
 * (`type`/`toolName`/`status`/`content`) both satisfy it, so callers can pass
 * either without mapping (same convention as ProjectRefSourceMessage).
 */
export interface ChatTransferRowSourceMessage {
  id?: string
  role?: string
  type?: string
  status?: string
  toolName?: string
  content?: string
}

/** Tool-name predicate (D7 #2): the install tool under its registry name and the session MCP prefix. */
export function isChatTransferRowToolName(name: string | undefined | null): boolean {
  return name === 'install_project_skill'
    || name === 'mcp__session__install_project_skill'
}

function isFailureReason(value: unknown): value is ChatTransferFailureReason {
  return typeof value === 'string' && (CHAT_TRANSFER_FAILURE_REASONS as readonly string[]).includes(value)
}

function isStatus(value: unknown): value is ChatTransferStatus {
  return typeof value === 'string' && (CHAT_TRANSFER_STATUSES as readonly string[]).includes(value)
}

/** Structural guard for one manifest row — a wrong-shaped row voids the row, not the line. */
function isMarkerRow(value: unknown): value is ChatTransferMarkerRowWire {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  if (typeof row.n !== 'string' || row.n.length === 0) return false
  if (typeof row.t !== 'string' || row.t.length === 0) return false
  if (row.s !== undefined && (typeof row.s !== 'number' || !Number.isFinite(row.s) || row.s < 0)) return false
  if (row.r !== undefined && (typeof row.r !== 'string' || row.r.length === 0 || row.r.length > 64)) return false
  if (row.a !== undefined && (typeof row.a !== 'string' || row.a.length === 0 || row.a.length > 256)) return false
  if (row.p !== undefined && (typeof row.p !== 'string' || row.p.length === 0 || row.p.length > 64)) return false
  return true
}

/** Structural guard for the payload — anything outside the twin shape voids the LINE. */
function isChatTransferPayload(value: unknown): value is ChatTransferMarkerPayload {
  if (typeof value !== 'object' || value === null) return false
  const payload = value as Record<string, unknown>
  if (payload.v !== 1) return false
  if (typeof payload.transferId !== 'string' || payload.transferId.length === 0 || payload.transferId.length > 128) return false
  if (payload.kind !== 'install' && payload.kind !== 'upload') return false
  if (!isStatus(payload.status)) return false
  if (payload.choice !== undefined && (typeof payload.choice !== 'string' || payload.choice.length === 0 || payload.choice.length > 64)) return false
  if (payload.installed !== undefined) {
    const installed = payload.installed as Record<string, unknown> | null
    if (typeof installed !== 'object' || installed === null) return false
    if (typeof installed.name !== 'string' || installed.name.length === 0 || installed.name.length > 256) return false
    if (typeof installed.fileCount !== 'number' || !Number.isInteger(installed.fileCount) || installed.fileCount < 0) return false
  }
  if (payload.conflict !== undefined) {
    const conflict = payload.conflict as Record<string, unknown> | null
    if (typeof conflict !== 'object' || conflict === null) return false
    if (typeof conflict.existingName !== 'string' || conflict.existingName.length === 0 || conflict.existingName.length > 256) return false
    if (typeof conflict.existingVersion !== 'number' || !Number.isInteger(conflict.existingVersion) || conflict.existingVersion < 1) return false
    if (typeof conflict.canDirectEdit !== 'boolean') return false
    if (conflict.suggestedSlug !== undefined && (typeof conflict.suggestedSlug !== 'string' || conflict.suggestedSlug.length === 0 || conflict.suggestedSlug.length > 128)) return false
  }
  if (payload.reason !== undefined && !isFailureReason(payload.reason)) return false
  if (payload.retryable !== undefined && typeof payload.retryable !== 'boolean') return false
  if (payload.rows !== undefined) {
    if (!Array.isArray(payload.rows) || payload.rows.length > 200) return false
    for (const row of payload.rows) {
      if (!isMarkerRow(row)) return false
    }
  }
  return true
}

/**
 * Extract this message's marker payload from the trailing CHAT_TRANSFER_RESULT_V1
 * line, or null when the message carries no (valid) marker. The producer
 * appends the line as the LAST line; the scan runs bottom-up and takes the
 * first (== last) line that carries the marker prefix and parses clean.
 */
export function parseChatTransferResultMarker(content: string | undefined | null): ChatTransferMarkerPayload | null {
  if (typeof content !== 'string' || content.length === 0) return null
  const tail = content.length > CHAT_TRANSFER_TAIL_WINDOW_CHARS
    ? content.slice(-CHAT_TRANSFER_TAIL_WINDOW_CHARS)
    : content
  const lines = tail.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (line === undefined || !line.startsWith(`${CHAT_TRANSFER_RESULT_MARKER} `)) continue
    try {
      const parsed: unknown = JSON.parse(line.slice(CHAT_TRANSFER_RESULT_MARKER.length + 1))
      if (isChatTransferPayload(parsed)) return parsed
    } catch {
      // A malformed line is ignored (D7 #2: bad line → no row from this
      // message) and the scan keeps looking upward for an earlier marker.
    }
  }
  return null
}

/**
 * Build one view model per qualifying tool message (chronological input
 * order). Messages that are not completed install tool results (streaming,
 * errored, other tools, user/assistant text) contribute nothing; a turn with
 * no transfer marker yields an empty list — the row simply does not render.
 */
export function buildChatTransferRowModels(messages: readonly ChatTransferRowSourceMessage[] | undefined | null): ChatTransferRowModel[] {
  if (!messages) return []
  const models: ChatTransferRowModel[] = []
  for (const message of messages) {
    const isToolMessage = message.type === 'tool' || message.role === 'tool'
    if (!isToolMessage) continue
    if (!isChatTransferRowToolName(message.toolName)) continue
    if (message.status !== 'completed') continue
    const payload = parseChatTransferResultMarker(message.content)
    if (!payload) continue
    const displayName = payload.installed?.name ?? payload.conflict?.existingName
    models.push({
      key: message.id ?? `${payload.transferId}:${models.length}`,
      transferId: payload.transferId,
      kind: payload.kind,
      status: payload.status,
      ...(displayName !== undefined ? { name: displayName } : {}),
      ...(payload.installed !== undefined ? { installed: payload.installed } : {}),
      ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
      items: (payload.rows ?? []).map(row => ({
        name: row.n,
        ...(row.s !== undefined ? { size: row.s } : {}),
        state: row.t,
        ...(row.r !== undefined ? { reason: row.r } : {}),
        ...(row.a !== undefined ? { assetId: row.a } : {}),
        ...(row.p !== undefined ? { phase: row.p } : {}),
      })),
    })
  }
  return models
}

/**
 * Cheap fingerprint of the transfer tool messages' RESULT content and
 * lifecycle status, for TurnCard's memo comparator (D7 #5): the「落定」rewrite
 * re-delivers `tool_result` for the SAME message — when a parent preserves the
 * activities array identity and mutates a message in place, a changed marker
 * (or a pending→completed flip) must still re-render the row.
 */
export function chatTransferMemoSignature(messages: readonly ChatTransferRowSourceMessage[] | undefined | null): string {
  if (!messages) return ''
  let signature = ''
  for (const message of messages) {
    const isToolMessage = message.type === 'tool' || message.role === 'tool'
    if (!isToolMessage || !isChatTransferRowToolName(message.toolName)) continue
    const content = typeof message.content === 'string' ? message.content : ''
    signature += `${message.id ?? ''}:${message.status ?? ''}:${content.length}:${content.slice(-80)};`
  }
  return signature
}
