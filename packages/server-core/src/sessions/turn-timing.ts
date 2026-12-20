/**
 * POO-437 — the per-turn timing tracker for the send paths.
 *
 * ONE tracker per conversation turn; the send path marks the phase boundaries
 * (agent ready, chat starting, first activity, first text) and calls
 * `recordExit` exactly once at the turn's terminal exit (complete / aborted /
 * error). The tracker computes the duration record, dedupes on the turn
 * identity (`sessionId:generation` — a turn that completes and then errors
 * emits one record, never two) and hands it to
 * `recordTurnTiming` (packages/shared/src/diagnostics/error-event-sink.ts),
 * which gates on the "错误报告" switch, writes the local `turn_timing`
 * diagnostic record and queues the upload. Without a declared client identity
 * (`getAdminClientIdentity()` — the desktop main process injects it) the
 * tracker is not even created: non-desktop runtimes record nothing.
 *
 * `billing` detection: the protocol negotiation (one-step v2 vs the legacy
 * two-step) happens inside the billing module and is not observable from
 * outside it. This tracker reads what that module already publishes — the
 * `credential_proxy_admission` diagnostic records — READ-ONLY, via
 * `onDiagEvent`: a record stamped with `settledAt` proves the v2 settle path
 * ran; an `ok:true` record without it proves the legacy two-step. (Known
 * blind spot, accepted by the card: heavy `ok:true` coalescing can hide a
 * legacy record, and an admin-managed turn with no observed admission at all
 * is reported as `v2` — this build's transport is the v2 one.)
 *
 * All timestamps come from `performance.now()` (monotonic, one process), all
 * durations are non-negative integer milliseconds.
 */
import {
  getAdminClientIdentity,
} from '@polo-ai/shared/admin'
import {
  onDiagEvent,
  recordTurnTiming,
  TURN_TIMING_VERSION,
  type TurnTimingBilling,
  type TurnTimingModelFamily,
  type TurnTimingRecord,
  type TurnTimingSessionKind,
  type TurnTimingStopReason,
} from '@polo-ai/shared/diagnostics'

/** How a turn ended, at the send-path granularity. */
export type TurnTimingExitKind = 'complete' | 'aborted' | 'error'

/**
 * Bounded dedupe registry: `${sessionId}:${generation}` of every turn that
 * already emitted a record. One tracker per turn makes this a formality, but
 * the registry — not the tracker flag — is the contract: a turn identity can
 * never produce two records no matter how many times its exits are hit.
 */
const MAX_TRACKED_TURNS = 1024
const emittedTurns = new Set<string>()

/** Test seam: forget the dedupe registry. */
export function resetTurnTimingForTests(): void {
  emittedTurns.clear()
}

/** Test seam: how many turn identities have emitted a record. */
export function getEmittedTurnCountForTests(): number {
  return emittedTurns.size
}

/** Coarse family only — the model id itself never leaves the machine. */
function modelFamilyOf(modelId: string | undefined): TurnTimingModelFamily {
  const id = typeof modelId === 'string' ? modelId.toLowerCase() : ''
  if (id.includes('deepseek')) return 'deepseek'
  if (id.includes('glm')) return 'glm'
  return 'unknown'
}

function nonNegativeMs(duration: number): number {
  return duration > 0 ? Math.round(duration) : 0
}

export interface TurnTimingTrackerOptions {
  sessionKind?: TurnTimingSessionKind
  /** Whether this turn created a new agent runtime (a cold spawn). */
  newSession?: boolean
  /** Whether the turn's connection rides the admin-managed admission chain. */
  adminManagedConnection?: boolean
  /** The turn's model id; only its family is ever recorded. */
  modelId?: string
}

export class TurnTimingTracker {
  private readonly identity: string
  private readonly appVersion: string
  private readonly platform: string
  private readonly sessionKind: TurnTimingSessionKind
  private readonly startedAt = performance.now()
  private readonly unsubscribeDiag: () => void
  private agentReadyAt: number | null = null
  private chatStartingAt: number | null = null
  private firstActivityAt: number | null = null
  private firstTextAt: number | null = null
  private newSession: boolean
  private adminManagedConnection: boolean
  private modelId: string | undefined
  private sawV2Settle = false
  private sawLegacyAdmission = false
  private steps = 0
  private httpErrors = 0
  private exited = false

  constructor(identity: string, options: TurnTimingTrackerOptions = {}) {
    const clientIdentity = getAdminClientIdentity()
    if (!clientIdentity) throw new Error('TurnTimingTracker requires a declared admin client identity')
    this.identity = identity
    this.appVersion = clientIdentity.version
    this.platform = `${clientIdentity.os}/${clientIdentity.arch}`
    this.sessionKind = options.sessionKind ?? 'desktop'
    this.newSession = options.newSession ?? false
    this.adminManagedConnection = options.adminManagedConnection ?? false
    this.modelId = options.modelId
    // Read-only observation of the billing chain's own admission records
    // (see the module comment for the protocol split and its blind spot).
    this.unsubscribeDiag = onDiagEvent(record => {
      if (record.event !== 'credential_proxy_admission' || record.ok !== true) return
      if (record.settledAt !== undefined) this.sawV2Settle = true
      else this.sawLegacyAdmission = true
    })
  }

  /** The send reached a ready agent runtime (a new one was spawned). */
  markAgentReady(): void {
    this.agentReadyAt ??= performance.now()
  }

  /** The chat call is starting (post-preparation, pre-first-event). */
  markChatStarting(): void {
    this.chatStartingAt ??= performance.now()
  }

  /**
   * The first user-visible text of the turn. This is ALSO the first-activity
   * mark for now: no thinking-activity event exists in this tree yet, so the
   * first text delta is the earliest observable activity — the "thinking
   * progress" card (POO-436) will supply the earlier mark through
   * `markFirstActivity` once its event lands.
   */
  markFirstText(): void {
    this.firstTextAt ??= performance.now()
    this.firstActivityAt ??= this.firstTextAt
  }

  /** An earlier-than-text activity mark (thinking progress). Reserved for POO-436. */
  markFirstActivity(): void {
    this.firstActivityAt ??= performance.now()
  }

  /** Whether the turn created a new agent runtime (set once, before the mark). */
  noteNewSession(newSession: boolean): void {
    this.newSession = newSession
  }

  /** Whether this turn's model connection is admin-managed (admission rides). */
  noteAdminManagedConnection(adminManaged: boolean): void {
    this.adminManagedConnection = adminManaged
  }

  /** The turn's model id; only its family is ever recorded. */
  noteModel(modelId: string | undefined): void {
    this.modelId = modelId
  }

  /** One completed assistant step (pi step ≈ one `pi_turn_anchor`). */
  noteStep(): void {
    this.steps += 1
  }

  /** One surfaced model/HTTP failure (`error` or `typed_error` event). */
  noteHttpError(): void {
    this.httpErrors += 1
  }

  /**
   * Emit the turn's ONE record. Later calls are no-ops, as is any exit of a
   * turn identity that already emitted (the shared registry, not this flag,
   * is the dedupe). The switch-off and validation gates live downstream in
   * `recordTurnTiming` — a gated turn still counts as emitted.
   */
  recordExit(kind: TurnTimingExitKind, options: { steps?: number; stopReason?: TurnTimingStopReason } = {}): void {
    if (this.exited) return
    this.exited = true
    this.unsubscribeDiag()
    if (emittedTurns.has(this.identity)) return
    emittedTurns.add(this.identity)
    if (emittedTurns.size > MAX_TRACKED_TURNS) {
      const oldest = emittedTurns.values().next().value
      if (oldest !== undefined) emittedTurns.delete(oldest)
    }

    const exitAt = performance.now()
    // Phase durations. An un-reached boundary contributes the exit time as an
    // upper bound (the `stopReason` lets aggregates segment error/abort turns
    // out); a reused agent contributes 0 for the agent-ready phase by
    // definition ("没有新建助手时为 0").
    const sendToAgentReadyMs = this.newSession
      ? nonNegativeMs((this.agentReadyAt ?? exitAt) - this.startedAt)
      : 0
    const agentReadyToChatStartingMs = this.agentReadyAt !== null && this.chatStartingAt !== null
      ? nonNegativeMs(this.chatStartingAt - this.agentReadyAt)
      : 0
    const chatStartingToFirstActivityMs = this.chatStartingAt !== null
      ? nonNegativeMs((this.firstActivityAt ?? exitAt) - this.chatStartingAt)
      : 0
    const chatStartingToFirstTextMs = this.chatStartingAt !== null
      ? nonNegativeMs((this.firstTextAt ?? exitAt) - this.chatStartingAt)
      : 0
    const totalMs = nonNegativeMs(exitAt - this.startedAt)

    const billing: TurnTimingBilling = !this.adminManagedConnection
      ? 'none'
      : this.sawV2Settle
        ? 'v2'
        : this.sawLegacyAdmission && !this.sawV2Settle
          ? 'legacy'
          : 'v2'

    const record: TurnTimingRecord = {
      v: TURN_TIMING_VERSION,
      appVersion: this.appVersion,
      platform: this.platform,
      sessionKind: this.sessionKind,
      billing,
      newSession: this.newSession,
      modelFamily: modelFamilyOf(this.modelId),
      stopReason: options.stopReason ?? (kind === 'complete' ? 'end_turn' : kind === 'aborted' ? 'aborted' : 'error'),
      sendToAgentReadyMs,
      agentReadyToChatStartingMs,
      chatStartingToFirstActivityMs,
      chatStartingToFirstTextMs,
      totalMs,
      steps: Math.max(0, Math.min(options.steps ?? this.steps, 1_000_000)),
      // pi's automatic retries are not observable client-side yet (the
      // auto_retry events do not cross the event adapter); the field exists
      // for the wire contract and stays 0 until an event carries them.
      retries: 0,
      httpErrors: Math.max(0, Math.min(this.httpErrors, 1_000_000)),
    }
    recordTurnTiming(record)
  }
}

/**
 * Start tracking one send-path turn. Returns `undefined` when the process has
 * no declared client identity (non-desktop runtimes): nothing is recorded.
 * The identity is `${sessionId}:${generation}` — one record per turn, per the
 * shared dedupe registry.
 */
export function startTurnTiming(sessionId: string, generation: number, options: TurnTimingTrackerOptions = {}): TurnTimingTracker | undefined {
  if (!getAdminClientIdentity()) return undefined
  return new TurnTimingTracker(`${sessionId}:${generation}`, options)
}

/**
 * Start tracking one app-SDK session turn (`sessionKind: 'sdk'`). Same
 * identity discipline, with the turn id as the generation: one record per
 * `sessionId:turnId`, whatever the exit count. An SDK turn has no agent
 * creation inside `prompt` (the worker spawns at session create), so
 * `newSession` stays false and the agent-ready phase is 0 by definition.
 */
export function startSdkTurnTiming(sessionId: string, turnId: string, options: Omit<TurnTimingTrackerOptions, 'sessionKind' | 'newSession'> = {}): TurnTimingTracker | undefined {
  if (!getAdminClientIdentity()) return undefined
  return new TurnTimingTracker(`${sessionId}:${turnId}`, { ...options, sessionKind: 'sdk', newSession: false })
}
