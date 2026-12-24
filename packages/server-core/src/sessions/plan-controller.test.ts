import { describe, expect, it } from 'bun:test'
import {
  PLAN_DIRECTIVE_SENTENCES,
  PlanController,
  applyPlanSnapshotState,
  buildPlanReminder,
  countRemainingPlanItems,
  extractPlanWrittenPath,
  planPromptRecord,
  resolvePlanTurnState,
  type PlanControllerHost,
} from './plan-controller.ts'
import { LAST_SYSTEM_STOP_FOLLOWS_SENTENCE } from './last-stop-sanitize.ts'
import type { PlanFact, PlanProjection, PlanRecord } from '@polo-ai/shared/protocol'

// POO-481 U4 — the main-process plan controller's PURE contract:
//  - applyPlanSnapshot: whole-record replace on a new id, same-id merge that
//    keeps main-owned facts / writtenPaths, and the STICKY rule that never
//    lets a draining aborted snapshot un-pause a paused(user_stop) list;
//  - resolvePlanTurn: the plan §3 turn-start table (eligible × goal-bound ×
//    status), the awaiting flip, counter zeroing and directive derivation;
//  - buildPlanReminder: the seven verbatim directive sentences, the list
//    header/lines, and the single-frame composition with the POO-480 stop
//    body (stop body FIRST, plan list after).
// The controller class's host seam (persist / project) is exercised through
// an in-memory host at the bottom.

function makePlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-abc-1',
    status: 'active',
    objective: 'Build the app',
    items: [
      { id: 't1', content: 'Write the shell', status: 'completed', credited: true },
      { id: 't2', content: 'Write the pages', status: 'in_progress', credited: false },
      { id: 't3', content: 'Polish styles', status: 'pending', credited: false },
    ],
    noProgressRounds: 0,
    verificationFailures: 0,
    trace: [],
    writtenPaths: ['/ws/src/main.ts'],
    facts: [{ seq: 1, toolName: 'Write', inputSummary: 'write file /ws/src/main.ts (content 100 chars)' }],
    createdAt: 1000,
    updatedAt: 1000,
    revision: 5,
  }
}

const DESKTOP = { invocationSource: 'desktop', goalBound: false }

describe('applyPlanSnapshotState (POO-481 U4 merge rules)', () => {
  it('a different plan id replaces the whole record (fresh list owns nothing from the old one)', () => {
    const current = makePlan()
    const snapshot = { ...makePlan(), id: 'plan-def-2', revision: 1, writtenPaths: [], facts: [] }
    const merged = applyPlanSnapshotState(current, snapshot)
    expect(merged.id).toBe('plan-def-2')
    expect(merged.writtenPaths).toEqual([])
    expect(merged.facts).toEqual([])
    expect(merged.revision).toBe(1)
    // The current record is never mutated.
    expect(current.id).toBe('plan-abc-1')
    expect(current.writtenPaths).toHaveLength(1)
  })

  it('the same id keeps the main-owned facts and writtenPaths, accepts the worker-owned rest', () => {
    const current = makePlan()
    const snapshot = {
      ...makePlan(),
      status: 'stopped' as const,
      stopReason: 'no_progress' as const,
      noProgressRounds: 2,
      items: current.items.map(i => ({ ...i, status: (i.id === 't3' ? 'completed' : i.status) as never })),
      writtenPaths: [],
      facts: [],
      revision: 8,
    }
    const merged = applyPlanSnapshotState(current, snapshot)
    expect(merged.status).toBe('stopped')
    expect(merged.stopReason).toBe('no_progress')
    expect(merged.noProgressRounds).toBe(2)
    expect(merged.items.find(i => i.id === 't3')?.status).toBe('completed')
    expect(merged.writtenPaths).toEqual(['/ws/src/main.ts'])
    expect(merged.facts).toHaveLength(1)
    expect(merged.revision).toBe(8)
  })

  it('STICKY: a snapshot reporting the list active cannot un-pause a paused(user_stop) record — items only', () => {
    const current: PlanRecord = {
      ...makePlan(),
      status: 'paused',
      pauseReason: 'user_stop',
      noProgressRounds: 1,
      trace: [{ kind: 'nudge', done: 1 }],
      revision: 6,
    }
    // The worker's aborted-turn drain reports the pre-stop active state.
    const snapshot = { ...makePlan(), status: 'active' as const, revision: 9, noProgressRounds: 1 }
    const merged = applyPlanSnapshotState(current, snapshot)
    expect(merged.status).toBe('paused')
    expect(merged.pauseReason).toBe('user_stop')
    expect(merged.items).toEqual(snapshot.items)
    expect(merged.noProgressRounds).toBe(1)
    expect(merged.trace).toEqual([{ kind: 'nudge', done: 1 }])
  })

  it('review P2-6: the sticky merge never rolls the revision below the pause bump (Math.max of the two monotonic sequences)', () => {
    // The Stop paused the list and bumped 5 → 6; the aborted turn's last
    // pre-stop snapshot (revision 5) drains afterwards — merging it must not
    // drag the persisted revision backwards below what clients already saw.
    const paused: PlanRecord = { ...makePlan(), status: 'paused', pauseReason: 'user_stop', revision: 6 }
    const drained = { ...makePlan(), status: 'active' as const, revision: 5 }
    const merged = applyPlanSnapshotState(paused, drained)
    expect(merged.revision).toBe(6)
    // A drained snapshot AHEAD of the pause (worker kept counting) still wins.
    const aheadMerge = applyPlanSnapshotState(paused, { ...drained, revision: 9 })
    expect(aheadMerge.revision).toBe(9)
  })

  it('STICKY does not fire for a paused(app_quit) record — the worker-owned status flows', () => {
    const current: PlanRecord = { ...makePlan(), status: 'paused', pauseReason: 'app_quit' }
    const snapshot = { ...makePlan(), status: 'completed' as const, revision: 12 }
    const merged = applyPlanSnapshotState(current, snapshot)
    expect(merged.status).toBe('completed')
    expect(merged.writtenPaths).toEqual(['/ws/src/main.ts'])
  })

  it('the same id paused(user_stop) → paused merge is a normal same-id merge (status kept paused)', () => {
    const current: PlanRecord = { ...makePlan(), status: 'paused', pauseReason: 'user_stop' }
    const snapshot = { ...makePlan(), status: 'paused' as const, pauseReason: 'user_stop' as const, revision: 10 }
    const merged = applyPlanSnapshotState(current, snapshot)
    expect(merged.status).toBe('paused')
    expect(merged.pauseReason).toBe('user_stop')
  })
})

describe('resolvePlanTurnState (plan §3 turn-start table)', () => {
  it('a NON-eligible turn carries NO plan field at all (worker zero-change contract)', () => {
    for (const eligibility of [
      { invocationSource: 'internal', goalBound: false },
      { invocationSource: 'automation', goalBound: false },
      { invocationSource: 'desktop', hidden: true, goalBound: false },
      { invocationSource: 'desktop', isMini: true, goalBound: false },
      { invocationSource: 'desktop', goalBound: true },
    ]) {
      const resolved = resolvePlanTurnState(makePlan(), eligibility, false, 2000)
      expect(resolved.planTurn).toBeUndefined()
      expect(resolved.injectReminder).toBe(false)
      expect(resolved.nextRecord).toBeUndefined()
    }
  })

  it('eligible + no list → record:null with continuation:true (a list created this turn applies)', () => {
    const resolved = resolvePlanTurnState(undefined, DESKTOP, false, 2000)
    expect(resolved.planTurn).toEqual({ record: null, continuation: true })
    expect(resolved.injectReminder).toBe(false)
  })

  it('eligible + terminal record → record:null with continuation:true', () => {
    for (const status of ['completed', 'superseded'] as const) {
      const resolved = resolvePlanTurnState({ ...makePlan(), status }, DESKTOP, false, 2000)
      expect(resolved.planTurn).toEqual({ record: null, continuation: true })
    }
  })

  it('paused(user_stop): continuation=false, NO reminder, record rides facts-stripped', () => {
    const resolved = resolvePlanTurnState({ ...makePlan(), status: 'paused', pauseReason: 'user_stop' }, DESKTOP, false, 2000)
    expect(resolved.planTurn?.continuation).toBe(false)
    expect(resolved.planTurn?.record?.status).toBe('paused')
    expect(resolved.injectReminder).toBe(false)
    expect(resolved.nextRecord).toBeUndefined()
    // The prompt record never carries main-owned facts.
    expect(resolved.planTurn?.record?.facts).toEqual([])
  })

  it('paused(app_quit): continuation=true, counters zeroed, directive resume_after_restart, nextRecord', () => {
    const plan: PlanRecord = { ...makePlan(), status: 'paused', pauseReason: 'app_quit', noProgressRounds: 1, verificationFailures: 1 }
    const resolved = resolvePlanTurnState(plan, DESKTOP, false, 2000)
    expect(resolved.planTurn?.continuation).toBe(true)
    expect(resolved.directive).toBe('resume_after_restart')
    expect(resolved.injectReminder).toBe(true)
    expect(resolved.nextRecord).toBeDefined()
    expect(resolved.nextRecord?.noProgressRounds).toBe(0)
    expect(resolved.nextRecord?.verificationFailures).toBe(0)
    expect(resolved.nextRecord?.revision).toBe(plan.revision + 1)
    expect(resolved.planTurn?.record?.noProgressRounds).toBe(0)
  })

  it('paused(error): directive resume_after_error', () => {
    const resolved = resolvePlanTurnState({ ...makePlan(), status: 'paused', pauseReason: 'error' }, DESKTOP, false, 2000)
    expect(resolved.directive).toBe('resume_after_error')
  })

  it('stopped(no_progress): directive change_approach, counters zeroed', () => {
    const plan: PlanRecord = { ...makePlan(), status: 'stopped', stopReason: 'no_progress', noProgressRounds: 2 }
    const resolved = resolvePlanTurnState(plan, DESKTOP, false, 2000)
    expect(resolved.planTurn?.continuation).toBe(true)
    expect(resolved.directive).toBe('change_approach')
    expect(resolved.nextRecord?.noProgressRounds).toBe(0)
  })

  it('stopped(other): directive resume_after_system_stop', () => {
    const resolved = resolvePlanTurnState({ ...makePlan(), status: 'stopped', stopReason: 'incomplete' }, DESKTOP, false, 2000)
    expect(resolved.directive).toBe('resume_after_system_stop')
  })

  it('active + awaiting items: they flip to pending, directive awaiting_answered, reminder re-injected', () => {
    const plan: PlanRecord = {
      ...makePlan(),
      items: [
        { id: 't1', content: 'done step', status: 'completed', credited: true },
        { id: 't2', content: 'waiting step', status: 'awaiting_confirmation', credited: false },
      ],
    }
    const resolved = resolvePlanTurnState(plan, DESKTOP, false, 2000)
    expect(resolved.directive).toBe('awaiting_answered')
    expect(resolved.nextRecord?.items.find(i => i.id === 't2')?.status).toBe('pending')
    expect(resolved.planTurn?.record?.items.find(i => i.id === 't2')?.status).toBe('pending')
    expect(resolved.injectReminder).toBe(true)
    expect(resolved.nextRecord?.revision).toBe(plan.revision + 1)
  })

  it('active, clean counters, no awaiting: continuation=true with NO mutation (no revision bump)', () => {
    const resolved = resolvePlanTurnState(makePlan(), DESKTOP, false, 2000)
    expect(resolved.planTurn?.continuation).toBe(true)
    expect(resolved.directive).toBeNull()
    expect(resolved.injectReminder).toBe(true)
    expect(resolved.nextRecord).toBeUndefined()
  })

  it('planResume one-shot: the just-activated list reports resume_after_user_stop', () => {
    const resolved = resolvePlanTurnState({ ...makePlan(), status: 'active' }, DESKTOP, true, 2000)
    expect(resolved.directive).toBe('resume_after_user_stop')
    expect(resolved.planTurn?.continuation).toBe(true)
  })

  // ---------------------------------------------------------------
  // Review P1-a: a resumed paused/stopped record returns to ACTIVE.
  // ---------------------------------------------------------------

  it('review P1-a: a paused(app_quit) record resumed by a plain message returns to active — reasons cleared on the record AND the prompt payload', () => {
    const plan: PlanRecord = { ...makePlan(), status: 'paused', pauseReason: 'app_quit', noProgressRounds: 1 }
    const resolved = resolvePlanTurnState(plan, DESKTOP, false, 2000)
    // This turn still says WHY it is resuming (the restart sentence).
    expect(resolved.directive).toBe('resume_after_restart')
    // The persisted record and the worker payload are ACTIVE — a later Stop
    // must find a pause-able list, never a stale paused(app_quit) one.
    expect(resolved.nextRecord?.status).toBe('active')
    expect(resolved.nextRecord?.pauseReason).toBeUndefined()
    expect(resolved.nextRecord?.stopReason).toBeUndefined()
    expect(resolved.planTurn?.record?.status).toBe('active')
    expect((resolved.planTurn?.record as PlanRecord).pauseReason).toBeUndefined()
  })

  it('review P1-a: a stopped(incomplete) record resumed by a plain message returns to active with the stop reason cleared', () => {
    const plan: PlanRecord = { ...makePlan(), status: 'stopped', stopReason: 'incomplete' }
    const resolved = resolvePlanTurnState(plan, DESKTOP, false, 2000)
    expect(resolved.directive).toBe('resume_after_system_stop')
    expect(resolved.nextRecord?.status).toBe('active')
    expect(resolved.nextRecord?.stopReason).toBeUndefined()
    expect(resolved.planTurn?.record?.status).toBe('active')
  })

  it('review P1-a: a clean ACTIVE record still mutates nothing (no revision bump)', () => {
    const resolved = resolvePlanTurnState(makePlan(), DESKTOP, false, 2000)
    expect(resolved.nextRecord).toBeUndefined()
    expect(resolved.directive).toBeNull()
  })

  it('review P1-a: the stall directive describes the CURRENT stall — stopped(no_progress) whose counter already reset does not claim change_approach', () => {
    // The worker resets noProgressRounds the moment a round makes progress;
    // a record that still reads stopped(no_progress) with 0 rounds made
    // progress since the stall — the「两轮没进展」sentence would be stale.
    const progressed: PlanRecord = { ...makePlan(), status: 'stopped', stopReason: 'no_progress', noProgressRounds: 0 }
    const afterProgress = resolvePlanTurnState(progressed, DESKTOP, false, 3000)
    expect(afterProgress.directive).not.toBe('change_approach')
    expect(afterProgress.directive).toBe('resume_after_system_stop')
    // A record still CARRYING the stall keeps the change_approach sentence.
    const stalled: PlanRecord = { ...makePlan(), status: 'stopped', stopReason: 'no_progress', noProgressRounds: 2 }
    expect(resolvePlanTurnState(stalled, DESKTOP, false, 3000).directive).toBe('change_approach')
  })

  it('an all-completed active list continues but injects NO reminder', () => {
    const plan: PlanRecord = { ...makePlan(), items: [{ id: 't1', content: 'only', status: 'completed', credited: true }] }
    const resolved = resolvePlanTurnState(plan, DESKTOP, false, 2000)
    expect(resolved.planTurn?.continuation).toBe(true)
    expect(resolved.injectReminder).toBe(false)
  })

  it('the prompt record is always facts-stripped (main-owned data never travels to the worker)', () => {
    const resolved = resolvePlanTurnState(makePlan(), DESKTOP, false, 2000)
    expect(resolved.planTurn?.record?.facts).toEqual([])
    expect(resolved.planTurn?.record?.writtenPaths).toEqual(makePlan().writtenPaths)
  })
})

describe('buildPlanReminder (plan §6 回灌, verbatim sentences)', () => {
  const plan = makePlan()

  it('renders the list header with done/total and one line per item', () => {
    const reminder = buildPlanReminder(plan, null)
    expect(reminder).toContain('<system-reminder>')
    expect(reminder).toContain('Current task list (1 of 3 done):')
    expect(reminder).toContain('- [x] t1: Write the shell')
    expect(reminder).toContain('- [~] t2: Write the pages')
    expect(reminder).toContain('- [ ] t3: Polish styles')
    expect(reminder).toContain(`Continue from the remaining steps if the message above relates to this task; do not redo completed steps. ${LAST_SYSTEM_STOP_FOLLOWS_SENTENCE}`)
  })

  it('each of the six directives renders its verbatim sentence', () => {
    const cases: Array<[Parameters<typeof buildPlanReminder>[1], string]> = [
      ['resume_after_user_stop', PLAN_DIRECTIVE_SENTENCES.resume_after_user_stop],
      ['resume_after_restart', PLAN_DIRECTIVE_SENTENCES.resume_after_restart],
      ['resume_after_error', PLAN_DIRECTIVE_SENTENCES.resume_after_error],
      ['change_approach', PLAN_DIRECTIVE_SENTENCES.change_approach],
      ['resume_after_system_stop', PLAN_DIRECTIVE_SENTENCES.resume_after_system_stop],
      ['awaiting_answered', PLAN_DIRECTIVE_SENTENCES.awaiting_answered],
    ]
    for (const [directive, sentence] of cases) {
      const reminder = buildPlanReminder(plan, directive)
      expect(reminder).toContain(sentence)
      expect(reminder).toContain(LAST_SYSTEM_STOP_FOLLOWS_SENTENCE)
    }
  })

  it('awaiting_confirmation renders the [!] marker', () => {
    const planWithAwaiting = { ...makePlan(), items: [{ id: 't1', content: 'needs you', status: 'awaiting_confirmation' as const, credited: false }] }
    const reminder = buildPlanReminder(planWithAwaiting, 'awaiting_answered')
    expect(reminder).toContain('- [!] t1: needs you')
  })

  it('composes ONE frame with the stop body FIRST, list after, and skips nothing else', () => {
    const stopBody = 'Your previous reply stopped before finishing (output limit reached). Continue from the exact point.'
    const reminder = buildPlanReminder(plan, 'resume_after_system_stop', stopBody)
    expect(reminder).not.toBeNull()
    expect(reminder!.indexOf('<system-reminder>')).toBe(0)
    // Exactly one opening and one closing frame.
    expect(reminder!.match(/<system-reminder>/g)).toHaveLength(1)
    expect(reminder!.match(/<\/system-reminder>/g)).toHaveLength(1)
    expect(reminder!.indexOf(stopBody)).toBeLessThan(reminder!.indexOf('Current task list'))
    expect(reminder).toContain('Current task list (1 of 3 done):')
    expect(reminder).toContain(PLAN_DIRECTIVE_SENTENCES.resume_after_system_stop)
  })

  it('null when there is no list, an empty list, or no uncompleted steps', () => {
    expect(buildPlanReminder(undefined, null)).toBeNull()
    expect(buildPlanReminder(null, null)).toBeNull()
    expect(buildPlanReminder({ ...plan, items: [] }, null)).toBeNull()
    expect(buildPlanReminder({
      ...plan,
      items: [{ id: 't1', content: 'only', status: 'completed', credited: true }],
    }, null)).toBeNull()
  })
})

describe('controller helpers', () => {
  it('countRemainingPlanItems counts non-completed steps', () => {
    expect(countRemainingPlanItems(makePlan().items)).toBe(2)
    expect(countRemainingPlanItems([{ status: 'completed' }, { status: 'awaiting_confirmation' }] as never)).toBe(1)
  })

  it('extractPlanWrittenPath recognizes Write/Edit (any case, mcp-qualified) and reads the path', () => {
    expect(extractPlanWrittenPath('Write', { file_path: '/ws/a.ts' })).toBe('/ws/a.ts')
    expect(extractPlanWrittenPath('Edit', { path: '/ws/b.ts' })).toBe('/ws/b.ts')
    expect(extractPlanWrittenPath('mcp__session__Write', { file_path: '/ws/c.ts' })).toBe('/ws/c.ts')
    expect(extractPlanWrittenPath('Bash', { command: 'echo hi' })).toBeUndefined()
    expect(extractPlanWrittenPath('Write', {})).toBeUndefined()
  })

  it('planPromptRecord deep-copies and strips facts', () => {
    const plan = makePlan()
    const prompt = planPromptRecord(plan)
    expect(prompt?.facts).toEqual([])
    expect(prompt?.items).not.toBe(plan.items)
    prompt!.items[0]!.status = 'pending'
    expect(plan.items[0]!.status).toBe('completed')
  })
})

describe('PlanController host seam', () => {
  type PublishedProjection = { sessionId: string; projection: PlanProjection }
  function makeHost() {
    const persisted: string[] = []
    const published: PublishedProjection[] = []
    const host: PlanControllerHost = {
      now: () => 5000,
      info: () => {},
      warn: () => {},
      error: () => {},
      persistSession: sessionId => persisted.push(sessionId),
      persistPlanMetadataCold: async () => {},
      publishProjection: (sessionId, projection) => published.push({ sessionId, projection }),
    }
    return { host, persisted, published }
  }

  function makeManaged(overrides: { plan?: PlanRecord } = {}): { id: string; plan?: PlanRecord; planProjectionRevision?: number } {
    return { id: 's1', plan: overrides.plan, planProjectionRevision: 0 }
  }

  it('applyPlanSnapshot merges, persists and publishes with a monotonically advancing revision', () => {
    const { host, persisted, published } = makeHost()
    const controller = new PlanController(host)
    const managed = makeManaged({ plan: makePlan() })
    controller.applyPlanSnapshot(managed, { ...makePlan(), revision: 9, status: 'completed' })
    expect(managed.plan?.status).toBe('completed')
    expect(persisted).toEqual(['s1'])
    expect(published).toHaveLength(1)
    expect(published[0]!.projection.revision).toBe(1)
    controller.applyPlanSnapshot(managed, { ...makePlan(), revision: 10, status: 'completed' })
    expect(published[1]!.projection.revision).toBe(2)
    expect(published[1]!.projection.plan?.id).toBe('plan-abc-1')
  })

  it('mergeTurnFacts appends renumbered facts and dedupes written paths, bounded', () => {
    const { host, published } = makeHost()
    const controller = new PlanController(host)
    const existing: PlanFact = { seq: 3, toolName: 'Bash', inputSummary: 'run command: ls' }
    const managed = makeManaged({ plan: { ...makePlan(), facts: [existing], writtenPaths: ['/ws/src/main.ts'] } })
    controller.mergeTurnFacts(managed, [
      { seq: 0, toolName: 'Write', inputSummary: 'write file /ws/new.ts (content 5 chars)', resultSummary: 'ok' },
    ], ['/ws/src/main.ts', '/ws/new.ts'])
    expect(managed.plan?.facts).toHaveLength(2)
    expect(managed.plan?.facts[1]).toMatchObject({ seq: 4, toolName: 'Write', resultSummary: 'ok' })
    expect(managed.plan?.writtenPaths).toEqual(['/ws/src/main.ts', '/ws/new.ts'])
    expect(published).toHaveLength(1)
    // Nothing new → no-op, no publish.
    controller.mergeTurnFacts(managed, [], ['/ws/src/main.ts'])
    expect(published).toHaveLength(1)
  })

  it('mergeTurnFacts caps facts at 40 and paths at 20', () => {
    const { host } = makeHost()
    const controller = new PlanController(host)
    const managed = makeManaged({ plan: makePlan() })
    const facts: PlanFact[] = Array.from({ length: 45 }, (_, i) => ({ seq: i, toolName: 'Bash', inputSummary: `cmd ${i}` }))
    controller.mergeTurnFacts(managed, facts, Array.from({ length: 25 }, (_, i) => `/ws/p${i}.ts`))
    expect(managed.plan?.facts).toHaveLength(40)
    expect(managed.plan?.writtenPaths).toHaveLength(20)
    // The OLDEST facts are dropped (keep the most recent window): the record
    // starts with one fact (seq 1), the 45 staged facts renumber to 2..46,
    // and the 40-item window keeps seq 7..46.
    expect(managed.plan?.facts[0]?.seq).toBe(7)
    expect(managed.plan?.facts[39]?.seq).toBe(46)
  })

  it('pauseForUserStop only fires on an active record and publishes the paused projection', () => {
    const { host, published } = makeHost()
    const controller = new PlanController(host)
    const managed = makeManaged({ plan: makePlan() })
    const paused = controller.pauseForUserStop(managed)
    expect(paused?.status).toBe('paused')
    expect(paused?.pauseReason).toBe('user_stop')
    expect(paused?.revision).toBe(makePlan().revision + 1)
    expect(published.at(-1)?.projection.plan?.status).toBe('paused')
    // Stopped records are not pausable this way.
    const stopped = makeManaged({ plan: { ...makePlan(), status: 'stopped', stopReason: 'no_progress' } })
    expect(controller.pauseForUserStop(stopped)).toBeUndefined()
  })

  it('resume clears reasons, zeroes counters, refuses terminal records', () => {
    const { host, published } = makeHost()
    const controller = new PlanController(host)
    const managed = makeManaged({
      plan: { ...makePlan(), status: 'paused', pauseReason: 'user_stop', noProgressRounds: 2, verificationFailures: 1, stopReason: undefined },
    })
    const resumed = controller.resume(managed)
    expect(resumed?.status).toBe('active')
    expect(resumed?.pauseReason).toBeUndefined()
    expect(resumed?.noProgressRounds).toBe(0)
    expect(resumed?.verificationFailures).toBe(0)
    expect(published.at(-1)?.projection.plan?.status).toBe('active')
    const terminal = makeManaged({ plan: { ...makePlan(), status: 'completed' } })
    expect(controller.resume(terminal)).toBeUndefined()
  })

  it('resolvePlanTurn applies the mutations and publishes only when the record changed', () => {
    const { host, published } = makeHost()
    const controller = new PlanController(host)
    const dirty: PlanRecord = { ...makePlan(), status: 'stopped', stopReason: 'no_progress', noProgressRounds: 2 }
    const managed = makeManaged({ plan: dirty })
    controller.resolvePlanTurn(managed, DESKTOP, false)
    expect(managed.plan?.noProgressRounds).toBe(0)
    expect(published).toHaveLength(1)
    // Second send on the already-clean record: no mutation, no publish.
    controller.resolvePlanTurn(managed, DESKTOP, false)
    expect(published).toHaveLength(1)
  })

  it('recoverOnColdStart pauses an active list app_quit with a header-only write and a revision advance', async () => {
    const coldWrites: Array<{ sessionId: string; plan?: PlanRecord; revision?: number }> = []
    const published: PlanProjection[] = []
    const host: PlanControllerHost = {
      now: () => 9000,
      info: () => {},
      warn: () => {},
      error: () => {},
      persistSession: () => {},
      persistPlanMetadataCold: async (sessionId, plan, revision) => {
        coldWrites.push({ sessionId, plan, revision })
      },
      publishProjection: (_sessionId, projection) => published.push(projection),
    }
    const controller = new PlanController(host)
    const managed = { id: 's1', plan: makePlan(), planProjectionRevision: 7 }
    await controller.recoverOnColdStart(managed)
    expect(managed.plan?.status).toBe('paused')
    expect(managed.plan?.pauseReason).toBe('app_quit')
    expect(managed.plan?.revision).toBe(makePlan().revision + 1)
    expect(coldWrites).toEqual([{ sessionId: 's1', plan: managed.plan, revision: 8 }])
    expect(managed.planProjectionRevision).toBe(8)
    expect(published).toEqual([{
      revision: 8,
      sessionId: 's1',
      plan: managed.plan,
    }])
    // A non-active list is untouched.
    const paused = { id: 's2', plan: { ...makePlan(), status: 'paused' as const, pauseReason: 'user_stop' as const } }
    await controller.recoverOnColdStart(paused)
    expect(paused.plan?.pauseReason).toBe('user_stop')
    expect(coldWrites).toHaveLength(1)
  })
})
