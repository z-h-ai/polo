import './hermetic-config-root.ts'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { handlePlanSubmitted, resolvePlanReview, type PlanReviewHost, type ManagedSessionLike } from '../plan-review'
import { computePlanReviewEligibility, SessionManager } from '../SessionManager'
import { readSessionJsonl } from '@polo-ai/shared/sessions/jsonl'

// POO-565 U4 (PLAN-03 / PLAN-04): the three-exit plan review. The overlay is
// the only thing accept/discard close — the base mode is NEVER touched and NO
// permission_mode_changed ever fires; revise keeps the overlay on and turns
// the feedback into a user message through the standard send path.

function makeManaged(overrides: Partial<ManagedSessionLike> = {}): ManagedSessionLike {
  return {
    id: 's-plan-review',
    workspace: { id: 'ws-1' },
    messages: [],
    planMode: true,
    pendingPlanReview: undefined,
    goalPlanReviewPending: true,
    isProcessing: true,
    agent: { interruptForHandoff: (_reason: unknown) => {} },
    ...overrides,
  }
}

function makeHost(managed?: ManagedSessionLike) {
  const calls: Array<{ kind: string; detail?: Record<string, unknown> }> = []
  let messageId = 0
  const host: PlanReviewHost & { sentUserMessages: Array<{ message: string; planReview?: unknown }> } = {
    sentUserMessages: [],
    sendEvent: (event) => calls.push({ kind: 'event', detail: event as Record<string, unknown> }),
    monotonic: () => 1000 + (messageId += 1),
    setProcessing: () => calls.push({ kind: 'setProcessing' }),
    consumePendingTitleGeneration: () => calls.push({ kind: 'consumeTitle' }),
    getBrowserPaneManagerForSession: () => null,
    persistSession: () => calls.push({ kind: 'persist' }),
    // Mirrors the real SessionManager.setSessionPlanMode: the overlay flips on
    // the managed session.
    setSessionPlanMode: (_sessionId, value) => {
      if (managed) managed.planMode = value
      calls.push({ kind: 'setPlanMode', detail: { value } })
    },
    sendMessage: (_sessionId, message, _a, _b, options) => {
      host.sentUserMessages.push({ message, planReview: options?.planReview })
      calls.push({ kind: 'sendMessage', detail: { message } })
      return Promise.resolve()
    },
    releaseBrowserOwnershipOnForcedStop: ((_getManager: unknown, sessionId: string) => {
      calls.push({ kind: 'releaseBrowser', detail: { sessionId } })
      return Promise.resolve()
    }) as unknown as PlanReviewHost['releaseBrowserOwnershipOnForcedStop'],
  }
  return { host, calls }
}

const events = (calls: Array<{ kind: string; detail?: Record<string, unknown> }>) =>
  calls.filter(c => c.kind === 'event').map(c => c.detail!)

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
const tempDirs: string[] = []

describe('plan-review: handlePlanSubmitted (extracted body)', () => {
  it('writes the plan message, stamps pendingPlanReview, and interrupts with review=awaiting_review', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged({ planMode: true })
    managed.messages.push({ id: 't1', role: 'tool', toolName: 'mcp__session__SubmitPlan', toolStatus: 'executing' })

    const dir = mkdtempSync(join(tmpdir(), 'plan-review-'))
    tempDirs.push(dir)
    const planPath = join(dir, 'plan.md')
    writeFileSync(planPath, '# The Plan', 'utf-8')

    await handlePlanSubmitted(host, managed, planPath)

    const planMessage = managed.messages.find(m => m.role === 'plan')
    expect(planMessage?.planPath).toBe(planPath)
    expect((planMessage as { planReviewState?: string }).planReviewState).toBeUndefined()
    expect(managed.pendingPlanReview).toEqual({
      planPath,
      planMessageId: planMessage!.id,
      submittedAt: planMessage!.timestamp as number,
    })
    // The SubmitPlan tool message got its completion stamp.
    expect((managed.messages[0] as { toolStatus?: string }).toolStatus).toBe('completed')

    const submitted = events(calls).find(e => e.type === 'plan_submitted') as { review?: string } | undefined
    expect(submitted?.review).toBe('awaiting_review')
    // Turn interrupted for the handoff.
    expect(calls.some(c => c.kind === 'setProcessing')).toBe(true)
    expect(managed.goalPlanReviewPending).toBe(true)
    expect(calls.some(c => c.kind === 'persist')).toBe(true)
  })

  it('a resubmission supersedes the earlier awaiting-review plan', async () => {
    const { host } = makeHost()
    const managed = makeManaged()
    managed.messages.push({ id: 'p-old', role: 'plan', planPath: '/tmp/old-plan.md' })

    const dir = mkdtempSync(join(tmpdir(), 'plan-review-resub-'))
    tempDirs.push(dir)
    const planPath = join(dir, 'plan-2.md')
    writeFileSync(planPath, '# Plan 2', 'utf-8')

    await handlePlanSubmitted(host, managed, planPath)
    expect((managed.messages.find(m => m.id === 'p-old') as { planReviewState?: string }).planReviewState).toBe('superseded')
  })
})

describe('plan-review: U5 unattended branch (D17)', () => {
  it('computePlanReviewEligibility: desktop×visible=yes, hidden/mini=no, messaging only when capable, automation/headless/internal/child=no', () => {
    const YES = true
    expect(computePlanReviewEligibility('desktop', false, false, undefined)).toBe(YES)
    expect(computePlanReviewEligibility('desktop', true, false, undefined)).toBe(false)
    expect(computePlanReviewEligibility('desktop', false, true, undefined)).toBe(false)
    // messaging: rides SendMessageOptions.planReviewCapable (default false).
    expect(computePlanReviewEligibility('messaging', false, false, true)).toBe(YES)
    expect(computePlanReviewEligibility('messaging', false, false, false)).toBe(false)
    expect(computePlanReviewEligibility('messaging', false, false, undefined)).toBe(false)
    // Unreviewable entry points — automation, headless, internal (spawn_session
    // children ride 'internal'), unknown.
    expect(computePlanReviewEligibility('automation', false, false, true)).toBe(false)
    expect(computePlanReviewEligibility('headless', false, false, true)).toBe(false)
    expect(computePlanReviewEligibility('internal', false, false, true)).toBe(false)
    expect(computePlanReviewEligibility(undefined, false, false, true)).toBe(false)
  })

  // POO-565 review P2-5: the plan-file read failure falls back to the SAME
  // eligibility as the happy path — an unattended failure must NOT report
  // 'awaiting_review' (the tool result would tell the model to wait for an
  // approval that can never come while the turn keeps running).
  it('a plan-file read failure on an unattended turn reports unattended (P2-5)', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged({ goalPlanReviewPending: undefined })
    const missingPath = join(tmpdir(), `plan-review-missing-${Date.now()}`, 'nope.md')

    const outcome = await handlePlanSubmitted(host, managed, missingPath, { reviewEligible: false })

    expect(outcome).toEqual({ kind: 'unattended' })
    // Nothing landed — no plan message, no review surface, no interruption.
    expect(managed.messages.find(m => m.role === 'plan')).toBeUndefined()
    expect(managed.pendingPlanReview).toBeUndefined()
    expect(calls.some(c => c.kind === 'setProcessing')).toBe(false)
    expect(events(calls).some(e => e.type === 'plan_submitted')).toBe(false)
  })

  it('a plan-file read failure with review keeps the desktop awaiting_review fallback (unchanged)', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged()
    const missingPath = join(tmpdir(), `plan-review-missing-${Date.now()}`, 'nope.md')

    const outcome = await handlePlanSubmitted(host, managed, missingPath)

    expect(outcome).toEqual({ kind: 'awaiting_review' })
    expect(managed.messages.find(m => m.role === 'plan')).toBeUndefined()
    expect(events(calls).some(e => e.type === 'plan_submitted')).toBe(false)
  })

  it('an unattended submission writes + persists the plan but does NOT interrupt, complete, or set the goal marker', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged({ planMode: true, goalPlanReviewPending: undefined })

    const dir = mkdtempSync(join(tmpdir(), 'plan-review-unattended-'))
    tempDirs.push(dir)
    const planPath = join(dir, 'plan.md')
    writeFileSync(planPath, '# Unattended Plan', 'utf-8')

    const outcome = await handlePlanSubmitted(host, managed, planPath, { reviewEligible: false })

    // The tool outcome tells the handler to hand back the unattended notice.
    expect(outcome).toEqual({ kind: 'unattended' })
    // The plan message landed and stays awaiting (a desktop user arriving
    // later — the WeChat notice's promise — can still resolve it).
    const planMessage = managed.messages.find(m => m.role === 'plan')
    expect(planMessage?.planPath).toBe(planPath)
    expect(managed.pendingPlanReview?.planPath).toBe(planPath)
    // review:'unattended' on the event.
    const submitted = events(calls).find(e => e.type === 'plan_submitted') as { review?: string } | undefined
    expect(submitted?.review).toBe('unattended')
    // NO turn interruption (no setProcessing / consumeTitle / browser release)
    // and NO complete event — the turn keeps running.
    expect(calls.some(c => c.kind === 'setProcessing')).toBe(false)
    expect(calls.some(c => c.kind === 'consumeTitle')).toBe(false)
    expect(calls.some(c => c.kind === 'releaseBrowser')).toBe(false)
    expect(events(calls).some(e => e.type === 'complete')).toBe(false)
    // The Goal run is untouched — nothing is waiting for review.
    expect(managed.goalPlanReviewPending).toBeUndefined()
    // State was still persisted.
    expect(calls.some(c => c.kind === 'persist')).toBe(true)
  })

  it('a messaging turn: capable platform keeps the attended handoff, incapable platform goes unattended (wired via eligibility)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-review-messaging-'))
    tempDirs.push(dir)
    const planPath = join(dir, 'plan.md')
    writeFileSync(planPath, '# Messaging Plan', 'utf-8')

    // Telegram/Lark turn (planReviewCapable=true) → attended handoff.
    const attended = makeHost()
    const attendedOutcome = await handlePlanSubmitted(
      attended.host,
      makeManaged(),
      planPath,
      { reviewEligible: computePlanReviewEligibility('messaging', false, false, true) },
    )
    expect(attendedOutcome).toEqual({ kind: 'awaiting_review' })
    expect(attended.calls.some(c => c.kind === 'setProcessing')).toBe(true)
    expect((events(attended.calls).find(e => e.type === 'plan_submitted') as { review?: string })?.review).toBe('awaiting_review')

    // WeChat turn (planReviewCapable=false, default) → unattended.
    const unattended = makeHost()
    const unattendedOutcome = await handlePlanSubmitted(
      unattended.host,
      makeManaged(),
      planPath,
      { reviewEligible: computePlanReviewEligibility('messaging', false, false, false) },
    )
    expect(unattendedOutcome).toEqual({ kind: 'unattended' })
    expect((events(unattended.calls).find(e => e.type === 'plan_submitted') as { review?: string })?.review).toBe('unattended')
  })

  it('an internal-source turn (CLI exec / spawn_session child) is unattended — plan submission no longer throws for CLI sessions', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged()
    const dir = mkdtempSync(join(tmpdir(), 'plan-review-cli-'))
    tempDirs.push(dir)
    const planPath = join(dir, 'plan.md')
    writeFileSync(planPath, '# CLI Plan', 'utf-8')

    // The wiring computes eligibility from the ACTIVE turn source; an owned
    // CLI session's turns ride 'internal' → reviewEligible=false. The old
    // CLI_INTERACTIVE_REQUEST_UNSUPPORTED throw is GONE — this resolves.
    const outcome = await handlePlanSubmitted(
      host,
      managed,
      planPath,
      { reviewEligible: computePlanReviewEligibility('internal', false, false, undefined) },
    )
    expect(outcome).toEqual({ kind: 'unattended' })
    expect(calls.some(c => c.kind === 'setProcessing')).toBe(false)
    expect(events(calls).some(e => e.type === 'complete')).toBe(false)
  })

  it('the desktop attended handoff is unchanged (interrupt + goal marker + complete + awaiting_review)', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged()
    const dir = mkdtempSync(join(tmpdir(), 'plan-review-desktop-'))
    tempDirs.push(dir)
    const planPath = join(dir, 'plan.md')
    writeFileSync(planPath, '# Desktop Plan', 'utf-8')

    const outcome = await handlePlanSubmitted(
      host,
      managed,
      planPath,
      { reviewEligible: computePlanReviewEligibility('desktop', false, false, undefined) },
    )
    expect(outcome).toEqual({ kind: 'awaiting_review' })
    expect(calls.some(c => c.kind === 'setProcessing')).toBe(true)
    expect(managed.goalPlanReviewPending).toBe(true)
    expect(events(calls).some(e => e.type === 'complete')).toBe(true)
    expect((events(calls).find(e => e.type === 'plan_submitted') as { review?: string })?.review).toBe('awaiting_review')
  })
})

describe('plan-review: the three exits (D3)', () => {
  it('accept closes the overlay, keeps the base mode, marks accepted, and NEVER emits permission_mode_changed', async () => {
    const managed = makeManaged({ planMode: true, permissionMode: 'ask' })
    const { host, calls } = makeHost(managed)
    managed.messages.push({ id: 'p1', role: 'plan', planPath: '/tmp/p.md' })
    managed.pendingPlanReview = { planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 1 }

    await resolvePlanReview(host, managed, { action: 'accept', planPath: '/tmp/p.md' })

    expect(managed.planMode).toBe(false)
    expect(calls.some(c => c.kind === 'setPlanMode' && c.detail?.value === false)).toBe(true)
    expect((managed.messages.find(m => m.id === 'p1') as { planReviewState?: string }).planReviewState).toBe('accepted')
    // POO-567 review P2-1: the accept-time base mode rides the plan message —
    // the approved card header never drifts after a later base-mode switch.
    expect((managed.messages.find(m => m.id === 'p1') as { planApprovedBaseMode?: string }).planApprovedBaseMode).toBe('ask')
    // No message sent by the exit itself (the caller sends the approval text).
    expect(host.sentUserMessages).toHaveLength(0)
    // PLAN-03: NO permission_mode_changed anywhere in the transition.
    expect(events(calls).some(e => e.type === 'permission_mode_changed')).toBe(false)
    expect(events(calls).some(e => e.type === 'plan_review_resolved' && e.action === 'accept')).toBe(true)
    expect(managed.pendingPlanReview).toBeUndefined()
    expect(managed.goalPlanReviewPending).toBeUndefined()
    expect(calls.some(c => c.kind === 'persist')).toBe(true)
  })

  it('accept records the approval-time base mode even when it is allow-all (P2-1)', async () => {
    const managed = makeManaged({ planMode: true, permissionMode: 'allow-all' })
    const { host } = makeHost(managed)
    managed.messages.push({ id: 'p2', role: 'plan', planPath: '/tmp/q.md' })
    managed.pendingPlanReview = { planPath: '/tmp/q.md', planMessageId: 'p2', submittedAt: 2 }

    await resolvePlanReview(host, managed, { action: 'accept', planPath: '/tmp/q.md' })
    expect((managed.messages.find(m => m.id === 'p2') as { planApprovedBaseMode?: string }).planApprovedBaseMode).toBe('allow-all')
  })

  it('accept on a plan-off session is a no-op for the overlay (no setPlanMode call)', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged({ planMode: false })
    managed.messages.push({ id: 'p1', role: 'plan', planPath: '/tmp/p.md' })
    managed.pendingPlanReview = { planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 1 }

    await resolvePlanReview(host, managed, { action: 'accept', planPath: '/tmp/p.md' })
    expect(calls.some(c => c.kind === 'setPlanMode')).toBe(false)
    expect(managed.planMode).toBe(false)
  })

  it('revise keeps the overlay ON, sends the feedback VERBATIM as a user message with the revise marker, and supersedes the plan', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged({ planMode: true })
    managed.messages.push({ id: 'p1', role: 'plan', planPath: '/tmp/p.md' })
    managed.pendingPlanReview = { planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 1 }
    const feedback = '  第二步改成先跑测试再改代码 '
    const trimmed = feedback.trim()

    await resolvePlanReview(host, managed, { action: 'revise', planPath: '/tmp/p.md', feedback })

    // Overlay untouched.
    expect(managed.planMode).toBe(true)
    expect(calls.some(c => c.kind === 'setPlanMode')).toBe(false)
    // The feedback went through the standard send path VERBATIM with the marker.
    expect(host.sentUserMessages).toHaveLength(1)
    expect(host.sentUserMessages[0]!.message).toBe(feedback)
    expect(host.sentUserMessages[0]!.planReview).toEqual({ action: 'revise', planPath: '/tmp/p.md' })
    // Old plan superseded.
    expect((managed.messages.find(m => m.id === 'p1') as { planReviewState?: string }).planReviewState).toBe('superseded')
    expect(events(calls).some(e => e.type === 'permission_mode_changed')).toBe(false)
    expect(events(calls).some(e => e.type === 'plan_review_resolved' && e.action === 'revise')).toBe(true)
    expect(managed.pendingPlanReview).toBeUndefined()
  })

  it('revise settles the OLD plan BEFORE the turn: an in-turn resubmission keeps its pending record, the event precedes the turn events, and the new plan stays acceptable (LIN-01)', async () => {
    const managed = makeManaged({ planMode: true })
    const { host, calls } = makeHost(managed)
    managed.messages.push({ id: 'p1', role: 'plan', planPath: '/tmp/plan-1.md' })
    managed.pendingPlanReview = { planPath: '/tmp/plan-1.md', planMessageId: 'p1', submittedAt: 1 }

    const dir = mkdtempSync(join(tmpdir(), 'plan-review-revise-order-'))
    tempDirs.push(dir)
    const plan2Path = join(dir, 'plan-2.md')
    writeFileSync(plan2Path, '# Plan 2', 'utf-8')

    // Model the REAL sendMessage: it consumes the whole turn, and the model
    // re-submits (handlePlanSubmitted → plan message + NEW pendingPlanReview)
    // inside it. The exit must NOT await the turn — signal its completion so
    // the assertions run after the in-turn resubmission landed.
    let turnDone!: () => void
    const turnCompleted = new Promise<void>(resolve => { turnDone = resolve })
    host.sendMessage = async (_sessionId, message, _a, _b, options) => {
      host.sentUserMessages.push({ message, planReview: options?.planReview })
      calls.push({ kind: 'sendMessage', detail: { message } })
      managed.isProcessing = true
      await handlePlanSubmitted(host, managed, plan2Path)
      turnDone()
      return {}
    }

    await resolvePlanReview(host, managed, { action: 'revise', planPath: '/tmp/plan-1.md', feedback: 'step 2 first' })
    // resolvePlanReview returned WITHOUT the revise turn (the state settled
    // first) — wait for the turn's in-turn resubmission to land.
    await turnCompleted

    // The resubmission's pending record SURVIVED the revise exit.
    expect(managed.pendingPlanReview).toEqual({
      planPath: plan2Path,
      planMessageId: managed.messages.find(m => m.planPath === plan2Path)!.id,
      submittedAt: managed.messages.find(m => m.planPath === plan2Path)!.timestamp as number,
    })
    // Old plan superseded; the resubmitted plan is still awaiting review.
    expect((managed.messages.find(m => m.id === 'p1') as { planReviewState?: string }).planReviewState).toBe('superseded')
    expect((managed.messages.find(m => m.planPath === plan2Path) as { planReviewState?: string }).planReviewState).toBeUndefined()

    // Event order: plan_review_resolved:revise landed BEFORE the in-turn
    // plan_submitted / complete events.
    const orderedTypes = events(calls).map(e => e.type)
    expect(orderedTypes.indexOf('plan_review_resolved')).toBeGreaterThanOrEqual(0)
    expect(orderedTypes.indexOf('plan_review_resolved')).toBeLessThan(orderedTypes.indexOf('plan_submitted'))
    expect(orderedTypes.indexOf('plan_review_resolved')).toBeLessThan(orderedTypes.indexOf('complete'))
    // The event pins the OLD plan message by id.
    const reviseEvent = events(calls).find(e => e.type === 'plan_review_resolved' && e.action === 'revise')
    expect(reviseEvent?.supersededMessageId).toBe('p1')

    // The resubmitted plan 2 can be accepted (the overlay closes, p2 accepted).
    events(calls).length = 0
    await resolvePlanReview(host, managed, { action: 'accept', planPath: plan2Path })
    expect(managed.planMode).toBe(false)
    expect((managed.messages.find(m => m.planPath === plan2Path) as { planReviewState?: string }).planReviewState).toBe('accepted')
    expect(managed.pendingPlanReview).toBeUndefined()
  })

  it('discard closes the overlay, marks discarded, sends nothing, and starts no turn', async () => {
    const managed = makeManaged({ planMode: true })
    const { host, calls } = makeHost(managed)
    managed.messages.push({ id: 'p1', role: 'plan', planPath: '/tmp/p.md' })
    managed.pendingPlanReview = { planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 1 }

    await resolvePlanReview(host, managed, { action: 'discard', planPath: '/tmp/p.md' })

    expect(managed.planMode).toBe(false)
    expect((managed.messages.find(m => m.id === 'p1') as { planReviewState?: string }).planReviewState).toBe('discarded')
    expect(host.sentUserMessages).toHaveLength(0)
    expect(calls.some(c => c.kind === 'sendMessage')).toBe(false)
    expect(events(calls).some(e => e.type === 'plan_review_resolved' && e.action === 'discard')).toBe(true)
    expect(managed.pendingPlanReview).toBeUndefined()
  })

  it('a resolution without a pending record is a logged no-op', async () => {
    const { host, calls } = makeHost()
    const managed = makeManaged({ planMode: true })
    await resolvePlanReview(host, managed, { action: 'accept', planPath: '/tmp/p.md' })
    expect(calls.some(c => c.kind === 'persist')).toBe(false)
    expect(managed.planMode).toBe(true)
  })

  it('a pre-U4 session (awaiting plan message, NO pendingPlanReview header) still accepts (review P1-3)', async () => {
    const managed = makeManaged({ planMode: true })
    const { host, calls } = makeHost(managed)
    // Old-version jsonl: the awaiting plan message exists, but the session
    // header has no pendingPlanReview record.
    managed.messages.push({ id: 'p-old', role: 'plan', planPath: '/tmp/old.md', timestamp: 7 })

    await resolvePlanReview(host, managed, { action: 'accept', planPath: '/tmp/old.md' })

    // The record was derived from the transcript, then the exit ran normally.
    expect(managed.pendingPlanReview).toBeUndefined()
    expect(managed.planMode).toBe(false)
    expect(calls.some(c => c.kind === 'setPlanMode' && c.detail?.value === false)).toBe(true)
    expect((managed.messages.find(m => m.id === 'p-old') as { planReviewState?: string }).planReviewState).toBe('accepted')
    expect(events(calls).some(e => e.type === 'plan_review_resolved' && e.action === 'accept')).toBe(true)
    expect(calls.some(c => c.kind === 'persist')).toBe(true)
  })
})

describe('plan-review: persistence round trip', () => {
  it('a header with pendingPlanReview and a superseded plan message reads back unchanged (restart restores the review surface)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-review-reload-'))
    tempDirs.push(dir)
    const sessionFile = join(dir, 'session.jsonl')
    const header = {
      id: 's-reload',
      workspaceRootPath: '/tmp/ws',
      createdAt: 1,
      lastUsedAt: 2,
      messageCount: 1,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      permissionMode: 'safe',
      planMode: undefined,
      pendingPlanReview: { planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 5 },
    }
    const planMessage = { id: 'p1', role: 'plan', content: '# Plan', timestamp: 5, planPath: '/tmp/p.md' }
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(planMessage)}\n`, 'utf-8')

    const loaded = readSessionJsonl(sessionFile)
    // The old jsonl plan message reads back unchanged (absent state = awaiting).
    expect(loaded?.permissionMode).toBe('ask')
    expect(loaded?.planMode).toBe(true)
    expect(loaded?.pendingPlanReview).toEqual({ planPath: '/tmp/p.md', planMessageId: 'p1', submittedAt: 5 })
    const messages = (loaded as unknown as { messages: Array<Record<string, unknown>> }).messages
    expect(messages.find(m => m.id === 'p1')).toEqual(planMessage)
    expect(messages.find(m => m.id === 'p1')?.planReviewState).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// POO-565 review P1-1: the acceptPlan CONTINUATION turn. acceptPlan's only
// callers are the connector's two accept paths (button press + post-compaction
// accept) — messaging turns. The continuation send must carry
// {invocationSource:'messaging', planReviewCapable:true}, otherwise a plan
// submitted DURING the approved turn degrades to unattended (D17/Q19
// regression).
// ---------------------------------------------------------------------------

describe('plan-review: acceptPlan continuation (connector path)', () => {
  it('sends PLAN_APPROVAL_MESSAGE with {invocationSource:"messaging", planReviewCapable:true}', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-review-accept-'))
    tempDirs.push(dir)
    const sm = new SessionManager({ workspace: { id: 'ws_accept', name: 'Accept WS', rootPath: dir, createdAt: Date.now() } as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()

    // Seed a session with a pending review the same way a messaging turn left
    // it: a plan message + pendingPlanReview + the overlay ON.
    const session = await sm.createSession('ws_accept', { permissionMode: 'ask', planMode: true })
    const managed = (sm as unknown as { sessions: Map<string, { planMode?: boolean; messages: Array<Record<string, unknown>>; pendingPlanReview?: unknown }> }).sessions.get(session.id)!
    const planMessage = { id: 'p-accept-1', role: 'plan', content: '# Plan', timestamp: 1, planPath: '/tmp/p.md' }
    managed.messages.push(planMessage)
    managed.pendingPlanReview = { planPath: '/tmp/p.md', planMessageId: 'p-accept-1', submittedAt: 1 }

    // Spy on the REAL sendMessage: acceptPlan must call it with the
    // review-capable messaging options (the assertion target).
    const sent: Array<{ message: string; options: Record<string, unknown> | undefined }> = []
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage = async (_sid, message, _a, _b, options) => {
      sent.push({ message: message as string, options: options as Record<string, unknown> })
    }

    await sm.acceptPlan(session.id, '/tmp/p.md')

    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toBeTruthy() // PLAN_APPROVAL_MESSAGE
    expect(sent[0]!.options).toEqual({ invocationSource: 'messaging', planReviewCapable: true })
    // The accept exit itself already closed the overlay and cleared the record.
    expect(managed.planMode).toBe(false)
    expect(managed.pendingPlanReview).toBeUndefined()
  })
})
