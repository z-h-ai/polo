/**
 * POO-437 — the per-turn timing tracker for the send paths.
 *
 * ONE tracker per conversation turn; the send path marks the phase boundaries
 * (agent ready, chat starting, first activity, first text) and calls
 * `recordExit` exactly once at the turn's terminal exit (complete / aborted /
 * error). The tracker computes the duration record, dedupes on the turn
 * identity (`sessionId:generation:turnStartTick` — the tick keeps the
 * identity stable across a same-id session rebuild, whose managed record
 * restarts generations at 0) and hands it to `recordTurnTiming`
 * (packages/shared/src/diagnostics/timing-sink.ts), which gates on the
 * "错误报告" switch, writes the local `turn_timing` diagnostic record and
 * queues the upload. Without a declared client identity
 * (`getAdminClientIdentity()` — the desktop main process injects it) the
 * tracker is not even created: non-desktop runtimes record nothing.
 *
 * `billing` attribution: the admission protocol is whatever the billing
 * module itself recorded for this turn's journal scope when its `beforeSend`
 * negotiated (POO-409's combined prepare, or the legacy two-step — including
 * the "v2 route answered 404/405, run the legacy admission" fallback). The
 * tracker reads that value read-only via `readAssistantBillingProtocol`; an
 * admin-managed turn whose scope never negotiated in this process produces
 * NO record at all — never a guessed `v2`. A turn whose connection does not
 * ride the admin admission chain (a desktop-managed CLI proxy owns its own
 * billing) reads `none`. App-SDK sessions do not ride the assistant
 * admission chain at all (their per-step app-request bridge is a different
 * mechanism), so their records carry `none` and the assistant `v2`/`legacy`
 * dimension does not apply to them.
 *
 * Phase durations the turn never reached are `null` (the contract's "not
 * reached" — the backend aggregates only non-null values); the exit moment
 * is never substituted for a phase that did not happen. `totalMs` is always
 * a number.
 *
 * All timestamps come from `performance.now()` (monotonic, one process), all
 * durations are non-negative integer milliseconds.
 */
import {
  getAdminClientIdentity,
} from '@polo-ai/shared/admin'
import type { AssistantBillingJournalScope } from '@polo-ai/shared/admin/billing-outbox'
// The dependency-free protocol registry — deliberately NOT the billing
// module, whose transport/config surface must stay out of this module's
// importers (the app-SDK session deep-imports turn-timing for exactly that
// reason).
import { readAssistantBillingProtocol } from '../runtime/assistant-billing-protocol'
import {
  recordTurnTiming,
  TURN_TIMING_VERSION,
  type TurnTimingBilling,
  type TurnTimingModelFamily,
  type TurnTimingRecord,
  type TurnTimingSessionKind,
  type TurnTimingStopReason,
} from '@polo-ai/shared/diagnostics'

export type { TurnTimingStopReason } from '@polo-ai/shared/diagnostics'

/** How a turn ended, at the send-path granularity. */
export type TurnTimingExitKind = 'complete' | 'aborted' | 'error'

/**
 * Bounded dedupe registry: the identity of every turn that already emitted a
 * record. One tracker per turn makes this a formality, but the registry —
 * not the tracker flag — is the contract: a turn identity can never produce
 * two records no matter how many times its exits are hit.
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

function nonNegativeMs(duration: number): number | null {
  return duration > 0 ? Math.round(duration) : 0
}

export interface TurnTimingTrackerOptions {
  sessionKind?: TurnTimingSessionKind
  /** Whether this turn created a new agent runtime (a cold spawn). */
  newSession?: boolean
  /** Whether the turn's connection rides the admin-managed admission chain. */
  adminManagedConnection?: boolean
  /**
   * The billing journal scope this turn's admission rides — the key the
   * billing module recorded its negotiated protocol under. Required to
   * attribute `v2`/`legacy`; an admin-managed turn without it (or whose
   * scope never negotiated) emits no record.
   */
  billingScope?: AssistantBillingJournalScope
  /** The turn's model id; only its family is ever recorded. */
  modelId?: string
}

export class TurnTimingTracker {
  private readonly identity: string
  private readonly appVersion: string
  private readonly platform: string
  private readonly sessionKind: TurnTimingSessionKind
  private readonly startedAt = performance.now()
  private agentReadyAt: number | null = null
  private chatStartingAt: number | null = null
  private firstActivityAt: number | null = null
  private firstTextAt: number | null = null
  private newSession: boolean
  private adminManagedConnection: boolean
  private billingScope: AssistantBillingJournalScope | undefined
  private modelId: string | undefined
  private steps = 0
  private httpErrors = 0
  private exited = false

  constructor(identity: string, options: TurnTimingTrackerOptions = {}) {
    const clientIdentity = getAdminClientIdentity()
    if (!clientIdentity) throw new Error('TurnTimingTracker requires a declared admin client identity')
    this.identity = identity
    this.appVersion = clientIdentity.version
    // `<os>-<arch>` — the contract's `platformFormat` (the backend's parser
    // refuses the legacy slash shape).
    this.platform = `${clientIdentity.os}-${clientIdentity.arch}`
    this.sessionKind = options.sessionKind ?? 'desktop'
    this.newSession = options.newSession ?? false
    this.adminManagedConnection = options.adminManagedConnection ?? false
    this.billingScope = options.billingScope
    this.modelId = options.modelId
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
   * The first user-visible text of the turn. For a turn with NO earlier
   * activity (no thinking segment — e.g. the thinking level is off, or the
   * backend never opened one), this is also the first-activity mark: the two
   * timestamps share one instant, so the record's activity and text phases
   * read equal. A turn WITH thinking was already marked earlier through
   * `markFirstActivity` (the SessionManager send loop wires the first
   * `thinking_activity:start` there), whose `??=` this fold can never move.
   */
  markFirstText(): void {
    this.firstTextAt ??= performance.now()
    this.firstActivityAt ??= this.firstTextAt
  }

  /**
   * An earlier-than-text activity mark — the first thinking-segment start of
   * the turn (the SessionManager send loop calls it on POO-436's content-free
   * `thinking_activity:start`; the app-SDK backend surface carries no such
   * event, so its turns stay on the first-text fold). `??=` gives exactly-once
   * semantics per turn: later stretches and the `markFirstText` fold cannot
   * move an already-taken boundary.
   */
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

  /**
   * The billing journal scope this turn's admission rides. Noted when the
   * send path resolves the turn's backend context (the same resolution
   * `assistantBillingFor` uses), before the exit reads the protocol.
   */
  noteBillingScope(scope: AssistantBillingJournalScope | undefined): void {
    this.billingScope = scope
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
  recordExit(kind: TurnTimingExitKind, options: { steps?: number; stopReason?: TurnTimingStopReason; exitAt?: number; retries?: number } = {}): void {
    if (this.exited) return
    this.exited = true
    if (emittedTurns.has(this.identity)) return
    emittedTurns.add(this.identity)
    if (emittedTurns.size > MAX_TRACKED_TURNS) {
      const oldest = emittedTurns.values().next().value
      if (oldest !== undefined) emittedTurns.delete(oldest)
    }

    // Billing attribution. An admin-managed turn must know the protocol its
    // admission actually negotiated; when this process never negotiated one
    // for the scope, the record is not produced at all — a guessed protocol
    // would poison the v2/legacy comparison the dimension exists for.
    let billing: TurnTimingBilling = 'none'
    if (this.adminManagedConnection) {
      const protocol = this.billingScope ? readAssistantBillingProtocol(this.billingScope) : null
      if (protocol === null) return
      billing = protocol
    }

    // The caller seals the exit timestamp at CLASSIFICATION time; taking it
    // here would pull post-complete tail work (ICR-4 verification, flush)
    // into `totalMs` (review suggestion 3).
    const exitAt = options.exitAt ?? performance.now()
    // Phase durations. A phase the turn never reached stays `null` (the
    // contract's "not reached" — the backend aggregates only non-null
    // values); the exit moment is never substituted for it. A reused agent
    // contributes 0 for the agent-ready phase by definition
    // ("没有新建助手时为 0"); a new agent whose ready boundary was never
    // marked contributes null (the turn ended before the assistant was
    // ready).
    const sendToAgentReadyMs = !this.newSession
      ? 0
      : this.agentReadyAt !== null
        ? nonNegativeMs(this.agentReadyAt - this.startedAt)
        : null
    const agentReadyToChatStartingMs = this.agentReadyAt !== null && this.chatStartingAt !== null
      ? nonNegativeMs(this.chatStartingAt - this.agentReadyAt)
      : null
    const chatStartingToFirstActivityMs = this.chatStartingAt !== null && this.firstActivityAt !== null
      ? nonNegativeMs(this.firstActivityAt - this.chatStartingAt)
      : null
    const chatStartingToFirstTextMs = this.chatStartingAt !== null && this.firstTextAt !== null
      ? nonNegativeMs(this.firstTextAt - this.chatStartingAt)
      : null
    // Always a number — the one duration the contract never allows null.
    const totalMs = Math.max(0, Math.round(exitAt - this.startedAt))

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
      // Bounded at the contract's maxima, so one pathological turn can never
      // push the record past the validator (which would drop it whole).
      steps: Math.max(0, Math.min(options.steps ?? this.steps, 1_000)),
      // POO-479 unit 4: the REAL retry count — the worker's auto model
      // requests this turn made beyond the user's own (plan Q7), arriving on
      // `turn_outcome.auto` as continuations + thinkingRetries + emptyRetries
      // + limitDowngrades + overflowResends + planNudges (compactions are not
      // model retries of the reply). POO-439 still pins the conversation-layer
      // retry OFF (pi-agent-server/retry-policy.ts), so pi's auto_retry
      // events never fire here; the model-call layer's retries (pinned ≤2)
      // run inside the provider SDK before the first event, carrying nothing
      // observable.
      retries: Math.max(0, Math.min(options.retries ?? 0, 50)),
      httpErrors: Math.max(0, Math.min(this.httpErrors, 50)),
    }
    recordTurnTiming(record)
  }
}

/**
 * Start tracking one send-path turn. Returns `undefined` when the process has
 * no declared client identity (non-desktop runtimes): nothing is recorded.
 * The identity carries the turn's start tick
 * (`sessionId:generation:tick`) so a session rebuilt under the same id —
 * whose managed record restarts generations at 0 — is a NEW identity, never
 * silently deduped against the previous instance's turns.
 */
export function startTurnTiming(sessionId: string, generation: number, options: TurnTimingTrackerOptions = {}): TurnTimingTracker | undefined {
  if (!getAdminClientIdentity()) return undefined
  return new TurnTimingTracker(`${sessionId}:${generation}:${Math.round(performance.now())}`, options)
}

/**
 * Start tracking one app-SDK session turn (`sessionKind: 'sdk'`). Same
 * identity discipline, with the turn id as the generation: one record per
 * `sessionId:turnId`, whatever the exit count. An SDK turn has no agent
 * creation inside `prompt` (the worker spawns at session create), so
 * `newSession` stays false and the agent-ready phase is 0 by definition. An
 * SDK turn does not ride the assistant admission chain (its per-step
 * app-request bridge is a different mechanism), so `adminManagedConnection`
 * is not even accepted here and its records carry `billing: 'none'`.
 */
export function startSdkTurnTiming(sessionId: string, turnId: string, options: Omit<TurnTimingTrackerOptions, 'sessionKind' | 'newSession' | 'adminManagedConnection' | 'billingScope'> = {}): TurnTimingTracker | undefined {
  if (!getAdminClientIdentity()) return undefined
  return new TurnTimingTracker(`${sessionId}:${turnId}`, { ...options, sessionKind: 'sdk', newSession: false })
}
