/**
 * POO-565 U4 — Plan review host (D2 / D3).
 *
 * The ONE owner of plan-review state transitions. Both entry points — the
 * desktop renderer (sessionCommand `resolvePlanReview`) and the connector
 * (`acceptPlan`) — route through {@link resolvePlanReview}; the plan-submission
 * callback body extracted from SessionManager lives in
 * {@link handlePlanSubmitted}.
 *
 * The three exits (D3):
 * | exit    | overlay | base mode | message            | plan message marker | event                      |
 * |---------|---------|-----------|--------------------|---------------------|----------------------------|
 * | accept  | OFF     | untouched | none (caller sends)| `accepted`          | plan_review_resolved accept|
 * | revise  | kept ON | untouched | user msg = feedback| `superseded`        | plan_review_resolved revise|
 * | discard | OFF     | untouched | none               | `discarded`         | plan_review_resolved discard|
 *
 * All three clear `pendingPlanReview` and persist the session. NONE of them
 * touches the base permission mode and NONE writes
 * `previousPermissionMode`-restore logic (the overlay is not a base-mode
 * transition — Plan §1.1).
 *
 * Ordering invariant (review fix, LIN-01): the revise exit settles ALL state
 * for the old plan (marker → pending clear → persist → `plan_review_resolved`
 * with `supersededMessageId`) BEFORE it starts the revise turn, and does not
 * await `sendMessage` — the turn consumes the whole round and a resubmission
 * inside it writes a NEW pending record that must survive.
 */

import { readFile } from 'fs/promises'
import { createScopedLogger, CONSOLE_LOGGER, type Logger } from '@polo-ai/server-core/runtime'
import { AbortReason } from '@polo-ai/shared/agent'
import type { PlanSubmitToolOutcome } from '@polo-ai/session-tools-core'
import type { Message } from '@polo-ai/core/types'

const sessionLog: Logger = createScopedLogger(CONSOLE_LOGGER, 'session')

/**
 * Structural slice of SessionManager's private ManagedSession that the plan
 * review transitions touch. SessionManager's concrete type satisfies it —
 * plan-review stays decoupled from the SessionManager module (no circular
 * import), matching "SessionManager 只接线" (Plan §6).
 */
export interface ManagedSessionLike {
  id: string
  workspace: { id?: string }
  messages: Array<Partial<Message> & { id: string; role: string; planPath?: string; planReviewState?: 'superseded' | 'accepted' | 'discarded'; planReview?: { action: 'revise'; planPath: string }; toolName?: string; toolStatus?: string }>
  lastMessageRole?: string
  /** The base permission mode (POO-567 review P2-1: recorded at accept time). */
  permissionMode?: 'ask' | 'allow-all'
  /** The plan overlay (POO-565). */
  planMode?: boolean
  /** POO-565 U4: pending plan review record (persisted on the session header). */
  pendingPlanReview?: { planPath: string; planMessageId: string; submittedAt: number }
  /** POO-134: Goal-run plan review marker. */
  goalPlanReviewPending?: boolean
  isProcessing?: boolean
  agent?: { interruptForHandoff(reason: unknown): void } | null
  tokenUsage?: unknown
}

/** Minimal host surface — SessionManager wires its own methods in. */
export interface PlanReviewHost {
  sendEvent(event: unknown, workspaceId?: string): void
  monotonic(): number
  setProcessing(managed: ManagedSessionLike, value: boolean): void
  consumePendingTitleGeneration(managed: ManagedSessionLike): void
  getBrowserPaneManagerForSession(sessionId: string): unknown
  persistSession(managed: ManagedSessionLike): void
  /** Mirrors the domain helper's own parameter shape. */
  releaseBrowserOwnershipOnForcedStop(
    getManager: ((sessionId: string) => import('../domain/session-browser-release').BrowserOwnershipReleaser | null) | null | undefined,
    sessionId: string,
  ): Promise<void>
  /** POO-565: the overlay toggle (U2) — used by the accept/discard exits. */
  setSessionPlanMode(sessionId: string, value: boolean): void
  /** The standard send path — the revise feedback goes through it as a user message. */
  sendMessage(sessionId: string, message: string, attachments?: unknown, storedAttachments?: unknown, options?: { planReview?: { action: 'revise'; planPath: string } }): Promise<unknown>
}

export type PlanReviewAction =
  | { action: 'accept'; planPath: string }
  | { action: 'revise'; planPath: string; feedback: string }
  | { action: 'discard'; planPath: string }

/**
 * Options for {@link handlePlanSubmitted}.
 */
export interface HandlePlanSubmittedOptions {
  /**
   * POO-565 U5 (D17): whether anyone on THIS turn can review/approve plans
   * (computed by SessionManager via computePlanReviewEligibility). Default
   * true (the attended handoff). False = UNATTENDED: the plan message is
   * still written and persisted (the WeChat notice points desktop users at
   * it), the `plan_submitted {review:'unattended'}` event goes out, but the
   * turn is NOT interrupted, `goalPlanReviewPending` stays unset and NO
   * `complete` is emitted — the SubmitPlan handler answers with the
   * unattended notice and the model keeps working.
   */
  reviewEligible?: boolean
}

/**
 * Extracted from SessionManager's onPlanSubmitted callback (U4). Writes the
 * plan message, stamps `pendingPlanReview`, sends `plan_submitted
 * {review:'awaiting_review'}` and interrupts the turn for the handoff.
 *
 * U5 (D17): with `reviewEligible: false` the unattended branch runs instead —
 * write + persist + `review:'unattended'` event only, and the caller returns
 * `{kind:'unattended'}` so the tool result tells the model to keep going.
 */
export async function handlePlanSubmitted(
  host: PlanReviewHost,
  managed: ManagedSessionLike,
  planPath: string,
  options?: HandlePlanSubmittedOptions,
): Promise<PlanSubmitToolOutcome> {
  const reviewEligible = options?.reviewEligible !== false
  sessionLog.info(`Plan submitted for session ${managed.id}:`, planPath, reviewEligible ? '(awaiting review)' : '(unattended)')
  try {
    // Read the plan file content
    const planContent = await readFile(planPath, 'utf-8')

    // Mark the SubmitPlan tool message as completed (it won't get a tool_result due to forceAbort)
    const submitPlanMsg = managed.messages.find(
      m => m.toolName?.includes('SubmitPlan') && m.toolStatus === 'executing'
    )
    if (submitPlanMsg) {
      submitPlanMsg.toolStatus = 'completed' as never
      submitPlanMsg.content = 'Plan submitted for review'
      submitPlanMsg.toolResult = 'Plan submitted for review'
    }

    // Any EARLIER awaiting-review plan becomes superseded (a resubmission).
    for (const m of managed.messages) {
      if (m.role === 'plan' && m.planPath && m.planReviewState === undefined) {
        m.planReviewState = 'superseded'
      }
    }

    // Create a plan message (absent planReviewState = awaiting review)
    const planMessage = {
      id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'plan',
      content: planContent,
      timestamp: host.monotonic(),
      planPath,
    } as Partial<Message> & { id: string; role: string; timestamp: number; planPath: string }

    // Add to session messages
    managed.messages.push(planMessage)

    // Update lastMessageRole for badge display
    managed.lastMessageRole = 'plan'

    // POO-565 U4: persist the review-pending record so a restart restores the
    // review surface (and resolvePlanReview can clear it). Also stamped on the
    // unattended branch: the plan message stays awaiting, so a desktop user
    // arriving later (the WeChat notice's promise) can still resolve it.
    managed.pendingPlanReview = {
      planPath,
      planMessageId: planMessage.id,
      submittedAt: planMessage.timestamp,
    }

    // Send event to renderer — the `review` discriminates the two branches.
    host.sendEvent({
      type: 'plan_submitted',
      sessionId: managed.id,
      message: planMessage,
      ...(reviewEligible ? { review: 'awaiting_review' } : { review: 'unattended' }),
    }, managed.workspace.id)

    if (!reviewEligible) {
      // POO-565 U5 (D17): UNATTENDED — nobody can review or approve plans on
      // this turn. Do NOT interrupt, do NOT set goalPlanReviewPending, do NOT
      // send `complete`: the turn keeps running and the SubmitPlan tool result
      // (the unattended notice) flows back to the model.
      host.persistSession(managed)
      return { kind: 'unattended' }
    }

    // Interrupt execution - plan presentation is a stopping point
    // The user needs to review and respond before continuing
    if (managed.isProcessing && managed.agent) {
      sessionLog.info(`Interrupting for plan submission in session ${managed.id}`)
      managed.agent.interruptForHandoff(AbortReason.PlanSubmitted)
      host.setProcessing(managed, false)
      // POO-439: a first turn that ends in a plan handoff ends the turn
      // without onProcessingStopped — consume the pending title here
      // (exactly once; no-op when the turn already streamed text).
      host.consumePendingTitleGeneration(managed)
      // POO-134 F2: a plan review is part of the Goal run, not a
      // failure — the goal stays running and the plan approval resumes
      // the turn. Mark it so the goal's non-complete turn-end hook does
      // not mis-attribute this interrupt as an error.
      managed.goalPlanReviewPending = true

      // Release browser overlay + session binding because the agent is no longer running.
      // Plan submission pauses execution until user review, so browser ownership should not remain locked.
      await host.releaseBrowserOwnershipOnForcedStop(
        (sid: string) => host.getBrowserPaneManagerForSession(sid) as never,
        managed.id,
      )

      // Send complete event so renderer knows processing stopped (include tokenUsage for real-time updates)
      host.sendEvent({ type: 'complete', sessionId: managed.id, tokenUsage: managed.tokenUsage }, managed.workspace.id)
    }

    // Persist session state (also when the turn had already ended).
    host.persistSession(managed)
    return { kind: 'awaiting_review' }
  } catch (error) {
    sessionLog.error(`Failed to read plan file:`, error)
    // The plan message never landed — nothing is awaiting review. The handler
    // falls back to the waiting text (the historical failure behavior).
    // POO-565 review P2-5: the fallback must follow the SAME eligibility as
    // the happy path — returning 'awaiting_review' for an UNATTENDED turn
    // would make the SubmitPlan handler report the waiting text while the
    // caller keeps the turn running and nobody can ever approve it.
    return reviewEligible ? { kind: 'awaiting_review' } : { kind: 'unattended' }
  }
}

/** Resolve a pending plan review (U4, D3). Returns when the transition is complete. */
export async function resolvePlanReview(
  host: PlanReviewHost,
  managed: ManagedSessionLike,
  action: PlanReviewAction,
): Promise<void> {
  let pending = managed.pendingPlanReview
  if (!pending) {
    // Review fix (P1-3): sessions persisted by pre-U4 builds carry awaiting
    // plan messages but NO pendingPlanReview header — the early return made
    // the accept exit a no-op while the renderer still sent its approval
    // message (the turn ran read-only). Derive the record from the awaiting
    // plan message for the action's planPath; keep the early return only when
    // there is genuinely nothing awaiting.
    // findLast: legacy sessions carry every historical plan message without
    // planReviewState; the user can only be acting on the LATEST one.
    const awaiting = action.planPath
      ? managed.messages.findLast(m => m.role === 'plan' && m.planPath === action.planPath && m.planReviewState === undefined)
      : managed.messages.findLast(m => m.role === 'plan' && m.planReviewState === undefined)
    if (!awaiting?.planPath) {
      sessionLog.warn(`resolvePlanReview: session ${managed.id} has no pendingPlanReview (action=${action.action})`)
      return
    }
    pending = {
      planPath: awaiting.planPath,
      planMessageId: awaiting.id,
      submittedAt: typeof awaiting.timestamp === 'number' ? awaiting.timestamp : host.monotonic(),
    }
    managed.pendingPlanReview = pending
  }
  const planPath = action.planPath || pending.planPath

  // The plan message this resolution targets — the awaiting-review one for
  // the planPath (falls back to the recorded pending entry's message id).
  const planMessage = managed.messages.findLast(
    m => m.role === 'plan' && m.planPath === planPath && m.planReviewState === undefined
  ) ?? managed.messages.find(m => m.id === pending.planMessageId)

  switch (action.action) {
    case 'accept': {
      // D2: approving only CLOSES the overlay; the base mode is untouched.
      if (managed.planMode === true) {
        host.setSessionPlanMode(managed.id, false)
      }
      if (planMessage) {
        planMessage.planReviewState = 'accepted'
        // POO-567 review P2-1: record the base mode AT ACCEPT TIME on the
        // plan message — the approved card header reads the recorded value
        // so a later base-mode switch never rewrites history.
        if (managed.permissionMode === 'ask' || managed.permissionMode === 'allow-all') {
          ;(planMessage as { planApprovedBaseMode?: 'ask' | 'allow-all' }).planApprovedBaseMode = managed.permissionMode
        }
      }
      sessionLog.info(`Plan accepted in session ${managed.id} (planMode off, base mode untouched, approvedBaseMode=${managed.permissionMode})`)
      break
    }
    case 'revise': {
      // The overlay STAYS ON; the feedback becomes a user message through the
      // standard send path (starts the turn) carrying the revise marker.
      if (planMessage) planMessage.planReviewState = 'superseded'
      sessionLog.info(`Plan revise in session ${managed.id}: feedback -> user message (overlay stays on)`)

      // Review fix (LIN-01): sendMessage consumes the WHOLE revise turn — the
      // model may resubmit inside it, and handlePlanSubmitted then writes a
      // NEW pendingPlanReview. Land every state transition for the OLD plan
      // BEFORE the turn starts (marker above → clear pending → persist →
      // event), and start the turn WITHOUT awaiting it: nothing may touch the
      // review state after sendMessage returns. The event carries
      // supersededMessageId so the renderer marks the OLD plan message by id —
      // a same-planPath resubmission inside the turn would otherwise be
      // mislabelled by planPath matching.
      managed.pendingPlanReview = undefined
      host.persistSession(managed)
      host.sendEvent({
        type: 'plan_review_resolved',
        sessionId: managed.id,
        action: 'revise',
        planPath,
        feedback: action.feedback,
        ...(planMessage ? { supersededMessageId: planMessage.id } : {}),
      }, managed.workspace.id)
      const reviseTurn = host.sendMessage(managed.id, action.feedback, undefined, undefined, {
        planReview: { action: 'revise', planPath },
      })
      // The turn outlives this transition — a rejection must not surface as a
      // failed resolvePlanReview after the state already settled. Log it.
      void reviseTurn.catch((error: unknown) => {
        sessionLog.error(`Plan revise turn failed in session ${managed.id}:`, error)
      })
      return
    }
    case 'discard': {
      // 不做了: the overlay closes, nothing is sent, no new turn starts.
      if (managed.planMode === true) {
        host.setSessionPlanMode(managed.id, false)
      }
      if (planMessage) planMessage.planReviewState = 'discarded'
      sessionLog.info(`Plan discarded in session ${managed.id}`)
      break
    }
  }

  // The revise exit returned above with its own settled-state-then-turn
  // ordering (its goal marker stays — the Goal run keeps waiting for the
  // resubmission). accept/discard share this tail:
  // a Goal run's plan review is resolved — clear the goal marker.
  managed.goalPlanReviewPending = undefined

  // Both exits clear the pending record and persist.
  managed.pendingPlanReview = undefined
  host.persistSession(managed)

  host.sendEvent({
    type: 'plan_review_resolved',
    sessionId: managed.id,
    action: action.action,
    planPath,
  }, managed.workspace.id)
}
