import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionManager, createManagedSession } from './SessionManager.ts'
import { createGoalRecord } from './goal-controller.ts'
import type { GoalPauseReason, GoalRecord } from '@polo-ai/shared/protocol'
import { RootedSessionStorage } from '@polo-ai/shared/sessions/session-storage.ts'
import { resetProductSpaceExecutionRegistryForTests, setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../handlers/rpc/trusted-product-space-account'

let root: string
let sm: SessionManager
let internal: any
let workspace: any
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sm-task-pubsub-'))
  workspace = { id: 'ws_test', name: 'Test', rootPath: root, createdAt: 0 }
  sm = new SessionManager({ workspace, sessionStorage: new RootedSessionStorage(join(root, 'sessions')) })
  internal = sm as any
  resetProductSpaceExecutionRegistryForTests()
  setSyncTrustedProductSpaceAccountId('account-a')
  setRuntimeActiveProductSpaceAccount('account-a')
  setRuntimeActiveProductSpace('space-a')
})
afterEach(() => {
  for (const m of internal.taskSubscriptionManagers.values()) m.dispose()
  rmSync(root, { recursive: true, force: true })
  resetProductSpaceExecutionRegistryForTests()
  setTrustedProductSpaceAccountProvider(async () => null)
})
function session(id: string, accountId = 'account-a') {
  const m = createManagedSession({ id, accountId, productSpaceId: 'space-a' } as never, workspace, { messagesLoaded: true })
  internal.sessions.set(id, m)
  return m
}
function hub() { return sm.getTaskSubscriptionManager(root, workspace.id) }
function callbacks(m: unknown) { return internal.buildManagedSessionToolCallbacks(m) }
async function settle() { await Bun.sleep(30) }

test('workspace subscription listing hides other account instructions', async () => {
  const main = session('main'); session('worker'); session('foreign', 'account-b')
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'foreign', instruction: 'private' })
  const result = await callbacks(main).listTaskSubscriptionsFn('all')
  expect(result.subscriptions).toHaveLength(1)
});

test('delivery refuses persisted cross-account subscriptions', async () => {
  session('worker'); session('foreign', 'account-b')
  let sends = 0
  internal.sendMessage = async () => { sends++ }
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'foreign' })
  expect(await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))).toBe(0)
  expect(sends).toBe(0)
});

test('subscribe to an already closed target wakes just the new listener', async () => {
  const main = session('main'); const worker = session('worker'); session('other')
  worker.sessionStatus = 'done'
  const sends: string[] = []
  internal.sendMessage = async (id: string, _message: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { sends.push(id); ack?.() }
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'other', mode: 'persistent' })
  expect((await callbacks(main).subscribeTaskFn({ targetSessionId: 'worker' })).ok).toBe(true)
  await settle()
  expect(sends).toEqual(['main'])
});

test('wake-up completes on durable acceptance without waiting for the model turn', async () => {
  session('main'); session('worker')
  let finish!: () => void
  const modelTurn = new Promise<void>(resolve => { finish = resolve })
  internal.sendMessage = async (_id: string, _message: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { ack?.(); await modelTurn }
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  const delivery = hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))
  const result = await Promise.race([delivery, Bun.sleep(50).then(() => 'blocked')])
  finish()
  await delivery
  expect(result).toBe(1)
});

test('real sendMessage queues wake-ups without steering the current turn', async () => {
  const main = session('main'); session('worker')
  main.isProcessing = true
  let redirects = 0
  main.agent = { redirect: () => { redirects++; return true } } as never
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  expect(await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))).toBe(1)
  expect(redirects).toBe(0)
  expect(main.messageQueue).toHaveLength(1)
  expect(main.messages[0]?.content).toContain('[Task event] completed')
});

test('accepted wake-up is persisted with the queue flag used by restart recovery', async () => {
  const main = session('main'); session('worker')
  main.isProcessing = true
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))
  const stored = internal.sessionStorage.load(root, 'main')
  expect(stored.messages[0].isQueued).toBe(true)
  // Exercise the actual cold-message recovery path in a fresh SessionManager.
  const restored = new SessionManager({ workspace, sessionStorage: internal.sessionStorage }) as any
  const cold = createManagedSession({ id: 'main' } as never, workspace)
  restored.sessions.set('main', cold)
  restored.processNextQueuedMessage = () => {}
  restored.hydrateMessagesForColdPersist(cold)
  expect(cold.messageQueue).toHaveLength(1)
});

test('reopening a target before subscribing does not replay its previous completion', async () => {
  const main = session('main'); const worker = session('worker')
  await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed', toStatus: 'done', emittedBy: 'system' }))
  let sends = 0
  internal.sendMessage = async (_id: string, _message: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { sends++; ack?.() }
  worker.sessionStatus = 'in-progress'
  const reopened = hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'status_changed', fromStatus: 'done', toStatus: 'in-progress' }))
  await callbacks(main).subscribeTaskFn({ targetSessionId: 'worker' })
  await reopened
  await settle()
  expect(sends).toBe(0)
  expect(hub().list('main')).toHaveLength(1)
});

test('YAML replays completed upstream once and stays consumed across restart', async () => {
  const worker = session('worker'); session('main')
  worker.sessionStatus = 'done'
  let sends = 0
  internal.sendMessage = async (_id: string, _message: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { sends++; ack?.() }
  mkdirSync(join(root, 'task-events/chains'), { recursive: true })
  writeFileSync(join(root, 'task-events/chains/test.yaml'), 'chain: c\nsteps:\n  - {id: a, session: worker}\n  - {id: b, session: main, after: a}')
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  await settle()
  expect(sends).toBe(1)
  hub().dispose()
  internal.taskSubscriptionManagers.clear()
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  await settle()
  expect(sends).toBe(1)
  expect(hub().list()).toHaveLength(0)
});

test('external status metadata changes publish task events', async () => {
  session('main'); const worker = session('worker')
  internal.persistSession = () => {}
  internal.sendEvent = () => {}
  const messages: string[] = []
  internal.sendMessage = async (_id: string, text: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { messages.push(text); ack?.() }
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  internal.applyExternalSessionMetadata(worker, { sessionStatus: 'done' })
  await settle()
  expect(messages).toHaveLength(1)
});

test('session deletion prunes listeners for target and subscriber', async () => {
  const worker = session('worker'); session('main')
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  await internal.declareSessionDeletedLocked(worker)
  expect(hub().list()).toHaveLength(0)
});

test('chain with a cross-account edge is entirely rejected', () => {
  session('worker'); session('main'); session('foreign', 'account-b')
  mkdirSync(join(root, 'task-events/chains'), { recursive: true })
  writeFileSync(join(root, 'task-events/chains/test.yaml'), 'chain: c\nsteps:\n  - {id: a, session: worker}\n  - {id: b, session: main, after: a}\n  - {id: c, session: foreign, after: b}')
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  expect(hub().list()).toHaveLength(0)
});

test('initialize restores sessions before resolving chain references', async () => {
  // Keep real initialize ordering, stub unrelated auth/config services.
  internal.runtimeProfile = 'cli-one-shot'
  internal.cliAuthority = null
  internal.setupConfigWatcher = () => {}
  internal.loadSessionsFromDisk = () => { session('worker'); session('main') }
  internal.runtimeProfile = 'default'
  internal.reinitializeAuth = async () => {}
  mkdirSync(join(root, 'task-events/chains'), { recursive: true })
  writeFileSync(join(root, 'task-events/chains/test.yaml'), 'chain: c\nsteps:\n  - {id: a, session: worker}\n  - {id: b, session: main, after: a}')
  await sm.initialize()
  expect(hub().list()).toHaveLength(1)
});

test('initialize autonomously recovers an acknowledged queued wake-up', async () => {
  const main = session('main'); session('worker')
  main.isProcessing = true
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))
  hub().dispose()
  const restored = new SessionManager({ workspace, sessionStorage: internal.sessionStorage }) as any
  restored.reinitializeAuth = async () => {}
  restored.setupConfigWatcher = () => {}
  let sends = 0
  restored.sendMessage = async (id: string, text: string) => { if (id === 'main' && text.startsWith('[Task event]')) sends++ }
  await restored.initialize()
  const deadline = Date.now() + 2500
  while (!sends && Date.now() < deadline) await Bun.sleep(25)
  for (const m of restored.taskSubscriptionManagers.values()) m.dispose()
  expect(sends).toBe(1)
});

test('YAML refuses stale terminal downstream steps rather than skipping dependencies', async () => {
  const a = session('a'); const b = session('b'); session('c')
  a.sessionStatus = 'done'; b.sessionStatus = 'done'
  let sends = 0
  internal.sendMessage = async (_id: string, _text: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { sends++; ack?.() }
  mkdirSync(join(root, 'task-events/chains'), { recursive: true })
  writeFileSync(join(root, 'task-events/chains/new.yaml'), 'chain: new\nsteps:\n  - {id: a, session: a}\n  - {id: b, session: b, after: a}\n  - {id: c, session: c, after: b}')
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  await settle()
  expect(hub().list()).toHaveLength(0)
  expect(sends).toBe(0)
});

test('YAML edit replaces old instruction and file removal disarms its edges', () => {
  session('worker'); session('main')
  mkdirSync(join(root, 'task-events/chains'), { recursive: true })
  const file = join(root, 'task-events/chains/test.yaml')
  const yaml = 'chain: c\nsteps:\n  - {id: a, session: worker}\n  - {id: b, session: main, after: a, prompt: OLD}'
  writeFileSync(file, yaml)
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  writeFileSync(file, yaml.replace('OLD', 'REVIEW ONLY'))
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  expect(hub().list().map(s => s.instruction)).toEqual(['REVIEW ONLY'])
  rmSync(file)
  sm.loadTaskChainsForWorkspace(root, workspace.id)
  expect(hub().list()).toHaveLength(0)
});


test('initialize replays an existing listener after status commit without an event snapshot', async () => {
  const main = session('main'); const worker = session('worker')
  worker.sessionStatus = 'done'
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: main.id })
  hub().dispose()
  internal.taskSubscriptionManagers.clear()
  internal.reinitializeAuth = async () => {}
  internal.setupConfigWatcher = () => {}
  internal.loadSessionsFromDisk = () => {}
  const sends: string[] = []
  internal.sendMessage = async (id: string, _text: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { sends.push(id); ack?.() }
  await sm.initialize()
  await settle()
  expect(sends).toEqual(['main'])
  expect(hub().list()).toHaveLength(0)
});

test('idle wake-up keeps a durable recovery marker while agent bootstrap is pending', async () => {
  setTrustedProductSpaceAccountProvider(async () => 'account-a')
  session('main'); session('worker')
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  internal.getOrCreateAgent = async () => { await blocked; throw new Error('test bootstrap failure') }
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  expect(await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))).toBe(1)
  const stored = internal.sessionStorage.load(root, 'main')
  release()
  await settle()
  expect(stored.messages[0].isQueued).toBe(true)
});

test('dequeued task wake-up retains its durable marker before sendMessage starts', async () => {
  const main = session('main'); session('worker')
  main.isProcessing = true
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))
  main.isProcessing = false
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  internal.sendMessage = async () => { await blocked }
  internal.processNextQueuedMessage('main')
  await internal.flushSession('main')
  const stored = internal.sessionStorage.load(root, 'main')
  release()
  expect(stored.messages[0].isQueued).toBe(true)
});


test('persistent closed-state replay retains event identity across restarts', async () => {
  session('main'); const worker = session('worker')
  worker.sessionStatus = 'done'
  let sends = 0
  internal.sendMessage = async (_id: string, _text: string, _a: unknown, _b: unknown, _opts: unknown, _existing: unknown, _retry: unknown, ack: () => void) => { sends++; ack?.() }
  await callbacks(internal.sessions.get('main')).subscribeTaskFn({ targetSessionId: 'worker', mode: 'persistent' })
  await settle()
  hub().dispose()
  internal.taskSubscriptionManagers.clear()
  internal.reinitializeAuth = async () => {}
  internal.setupConfigWatcher = () => {}
  internal.loadSessionsFromDisk = () => {}
  await sm.initialize()
  await settle()
  expect(sends).toBe(1)
});

test('task wake-up replay queues if a user turn wins the dequeue race', async () => {
  let forced: boolean | undefined
  const midstream = internal.steerOrQueueMidStreamSend.bind(internal)
  internal.steerOrQueueMidStreamSend = async (args: any) => { forced = args.forceQueue; await midstream(args) }
  const main = session('main'); session('worker')
  main.isProcessing = true
  hub().subscribe({ targetSessionId: 'worker', subscriberSessionId: 'main' })
  await hub().handleTaskEvent(hub().buildEvent({ sessionId: 'worker', type: 'completed' }))
  main.isProcessing = false
  internal.processNextQueuedMessage('main')
  main.isProcessing = true
  let redirects = 0
  main.agent = { redirect: () => { redirects++; return true } } as never
  await settle()
  expect(redirects).toBe(0)
  expect(forced).toBe(true)
  expect(main.messageQueue).toHaveLength(1)
  expect(main.messages[0].isQueued).toBe(true)
});


test('completed wake-up clears its marker even if the next generation has already started', async () => {
  setTrustedProductSpaceAccountProvider(async () => 'account-a')
  const main = session('main')
  internal.getOrCreateAgent = async () => ({
    setSessionTurnGeneration() {}, setAllSources() {}, getModel() { return 'test-model' },
    // POO-417: the send path applies the POO-365 turn-source binding before
    // the rest of the turn — a stub without it dies with TypeError.
    setCurrentTurnInvocationSource() {},
    // POO-639 D1: a zero-source send now clears the agent's source set via
    // setSourceServers({}, {}, []) — a stub without it dies with TypeError.
    async setSourceServers() {},
    getSessionId() { return undefined },
    async *chat() { yield { type: 'complete' } },
  })
  internal.processEvent = async () => {}
  internal.onProcessingStopped = async () => { main.isProcessing = false; main.processingGeneration++ }
  await sm.sendMessage('main', '[Task event] completed', undefined, undefined, undefined, undefined, undefined, undefined, { forceQueue: true })
  expect(internal.sessionStorage.load(root, 'main').messages[0].isQueued).toBe(false)
})

// ============================================================
// POO-493 GOALW-01: zero-burn waiting. While the session's Goal is paused
// awaiting_user/awaiting_permission, a [Task event] wake whose content is
// byte-identical to one still queued-but-unconsumed is dropped (logged,
// acked — never a second turn over the same text). Different content
// delivers; a running goal and ordinary user sends see zero change.
// ============================================================

const WAKE_A = '[Task event] completed — session "worker" (worker)\n\n(subscription sub_1, event evt_aaa)'
const WAKE_B = '[Task event] completed — session "worker" (worker)\n\n(subscription sub_1, event evt_bbb)'

function pausedGoal(reason: GoalPauseReason): GoalRecord {
  const goal = createGoalRecord({ sessionId: 'main', anchorMessageId: 'm-anchor', objective: 'Watch the worker', criteria: ['done'], now: 0 })
  return { ...goal, status: 'paused', pauseReason: reason, runningSince: undefined, pauseDetail: 'waiting' }
}

/** Deliver one wake exactly like the hub does: forceQueue + ack. */
async function deliverWake(text: string) {
  const acked: string[] = []
  await sm.sendMessage('main', text, undefined, undefined, undefined, undefined, undefined, (id) => { acked.push(id) }, { forceQueue: true })
  return acked
}

function wakeMessages(m: { messages: Array<{ id: string; role: string; content: string; isQueued?: boolean }> }) {
  return m.messages.filter(x => x.role === 'user' && x.content.startsWith('[Task event]'))
}

test('GOALW-01: while paused awaiting_user, N identical wakes collapse to ONE queued wake', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_user')
  main.isProcessing = true
  const versionBefore = main.goal.version

  const ack1 = await deliverWake(WAKE_A)
  const ack2 = await deliverWake(WAKE_A)
  const ack3 = await deliverWake(WAKE_A)

  // Exactly one wake exists, exactly one queue entry, and EVERY delivery
  // completed (acked) — a dropped duplicate must not arm a retry loop.
  expect(wakeMessages(main)).toHaveLength(1)
  expect(main.messageQueue).toHaveLength(1)
  expect(ack1).toHaveLength(1)
  expect(ack2).toEqual([ack1[0]])
  expect(ack3).toEqual([ack1[0]])
  // The paused goal was not touched by any of the three wakes.
  expect(main.goal?.status).toBe('paused')
  expect(main.goal?.pauseReason).toBe('awaiting_user')
  expect(main.goal?.version).toBe(versionBefore)

  // Once the pending wake IS consumed (its turn cleared the queued flag), the
  // same content delivers again as a new wake.
  const pending = wakeMessages(main)[0]!
  pending.isQueued = false
  const ack4 = await deliverWake(WAKE_A)
  expect(wakeMessages(main)).toHaveLength(2)
  expect(ack4).toHaveLength(1)
  expect(ack4[0]).not.toBe(pending.id)
})

test('GOALW-01: while paused awaiting_permission, identical wakes dedupe the same way', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_permission')
  main.isProcessing = true

  await deliverWake(WAKE_A)
  await deliverWake(WAKE_A)
  await deliverWake(WAKE_A)

  expect(wakeMessages(main)).toHaveLength(1)
  expect(main.messageQueue).toHaveLength(1)
  expect(main.goal?.status).toBe('paused')
  expect(main.goal?.pauseReason).toBe('awaiting_permission')
})

test('GOALW-01: different wake content delivers each time even while paused', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_user')
  main.isProcessing = true

  const ackA = await deliverWake(WAKE_A)
  const ackB = await deliverWake(WAKE_B)

  expect(wakeMessages(main)).toHaveLength(2)
  expect(main.messageQueue).toHaveLength(2)
  expect(ackA).toHaveLength(1)
  expect(ackB).toHaveLength(1)
  expect(ackB[0]).not.toBe(ackA[0])
})

test('GOALW-01: a running (active) goal never dedupes identical wakes — zero change', async () => {
  const main = session('main')
  const goal = createGoalRecord({ sessionId: 'main', anchorMessageId: 'm-anchor', objective: 'Active goal', criteria: ['done'], now: 0 })
  main.goal = { ...goal, status: 'active', runningSince: 1_000 }
  main.isProcessing = true

  await deliverWake(WAKE_A)
  await deliverWake(WAKE_A)

  // Both wakes queued, exactly like before POO-493.
  expect(wakeMessages(main)).toHaveLength(2)
  expect(main.messageQueue).toHaveLength(2)
  expect(main.goal?.status).toBe('active')
})

test('GOALW-01: ordinary user messages are never dropped, even matching a pending wake byte-for-byte', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_user')
  main.isProcessing = true

  await deliverWake(WAKE_A)
  expect(wakeMessages(main)).toHaveLength(1)

  // The same text WITHOUT the forceQueue transport context is an ordinary
  // user send (the user retyping the event, a feishu relay, …): queued
  // normally, never dropped.
  const acked: string[] = []
  await sm.sendMessage('main', WAKE_A, undefined, undefined, undefined, undefined, undefined, (id) => { acked.push(id) })
  expect(acked).toHaveLength(1)
  expect(main.messages.filter(m => m.role === 'user' && m.content === WAKE_A)).toHaveLength(2)
  expect(main.messageQueue).toHaveLength(2)
  // The structured answer channel is likewise untouched: a questionAnswer
  // reply rides its own metadata, not the forceQueue wake channel.
});

// ------------------------------------------------------------
// POO-493 review pins: the drop's three boundary defenses, each proven
// explicitly (the block comment above claimed two of them without an
// assertion).
// ------------------------------------------------------------

test('GOALW-01: the owner path (isProcessing=false) drops the duplicate wake AND releases the turn-start reservation', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_user')
  main.isProcessing = true

  const ack1 = await deliverWake(WAKE_A)
  expect(main.messageQueue).toHaveLength(1)
  const pendingId = ack1[0]!

  // A released reservation kicks the FIFO drain once for queued followers —
  // pre-existing releaseTurnStartReservation behavior, stubbed so this pin
  // stays hermetic (the drain would otherwise replay the pending wake into
  // real turn machinery).
  const drains: string[] = []
  internal.processNextQueuedMessage = (sessionId: string) => { drains.push(sessionId) }

  // Now idle: the next identical wake takes the OWNER path — it claims the
  // turn-start reservation at entry, then hits the drop. Nothing may be
  // persisted, and the claimed reservation must be RELEASED by the cleanup
  // boundary so the session is not left with a phantom reservation.
  main.isProcessing = false
  const ack2: string[] = []
  await sm.sendMessage('main', WAKE_A, undefined, undefined, undefined, undefined, undefined, (id) => { ack2.push(id) }, { forceQueue: true })

  expect(wakeMessages(main)).toHaveLength(1)
  expect(main.messageQueue).toHaveLength(1)
  expect(ack2).toEqual([pendingId])
  expect(main.goal?.status).toBe('paused')
  expect(main.goal?.pauseReason).toBe('awaiting_user')
  // Reservation released, no turn started.
  expect(main.turnStartReserved).toBe(false)
  expect(main.isProcessing).toBe(false)
  await settle()
  // The released reservation kicked the drain for the stranded follower.
  expect(drains).toEqual(['main'])
})

test('GOALW-01: a paused-state REPLAY (existingMessageId) is never dropped even byte-identical to a pending wake', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_user')
  main.isProcessing = true

  const ack1 = await deliverWake(WAKE_A)
  const pendingId = ack1[0]!

  // The replay transport (existingMessageId — crash recovery, resend,
  // answer→resume) of the SAME text WITH the forceQueue context: the
  // `!existingMessageId` clause at the drop gate is the only thing standing
  // between a replay and the dedup. It must win: the replay re-queues the
  // already-persisted message for its FIFO turn instead of being swallowed.
  const ack2: string[] = []
  await sm.sendMessage('main', WAKE_A, undefined, undefined, undefined, pendingId, undefined, (id) => { ack2.push(id) }, { forceQueue: true })

  // No duplicate message was created; the SAME message was re-queued.
  expect(wakeMessages(main)).toHaveLength(1)
  expect(main.messageQueue).toHaveLength(2)
  expect(main.messageQueue.at(-1)?.messageId).toBe(pendingId)
  expect(ack2).toEqual([pendingId])
  expect(main.goal?.status).toBe('paused')
})

test('GOALW-01: the structured authorization answer channel is never collateral damage — a questionResponse-marked replay of wake text delivers', async () => {
  const main = session('main')
  main.goal = pausedGoal('awaiting_user')
  main.isProcessing = true

  const ack1 = await deliverWake(WAKE_A)
  const pendingId = ack1[0]!

  // A structured answer message (questionResponse metadata, the marker the
  // question/auth resolution path writes) whose FORMATTED content happens to
  // byte-match the pending wake — worst possible collision. It travels the
  // answer→resume transport: existingMessageId + invocationSource, NO
  // forceQueue (verified: resumePendingAgent calls sendMessage without
  // rpcContext). Neither the drop's transport gate nor its replay gate may
  // touch it.
  const answerId = 'm-answer-1'
  main.messages.push({
    id: answerId,
    role: 'user',
    content: WAKE_A,
    timestamp: 1,
    questionResponse: { requestId: 'req-1', answers: [{ questionId: 'q1', selectedOptionIds: ['opt-continue'] }] },
  } as never)
  const ack2: string[] = []
  await sm.sendMessage('main', WAKE_A, [], [], { invocationSource: 'internal' }, answerId, undefined, (id) => { ack2.push(id) })

  // Delivered (re-queued for its FIFO replay turn), metadata intact, and the
  // pending wake itself untouched — the drop acked nothing here. (The answer
  // message itself starts with the wake text, so the message-id set is the
  // exact non-duplication proof.)
  expect(main.messages.filter(m => m.role === 'user' && m.content === WAKE_A).map(m => m.id)).toEqual([pendingId, answerId])
  expect(main.messageQueue).toHaveLength(2)
  expect(main.messageQueue.at(-1)?.messageId).toBe(answerId)
  expect(ack2).toEqual([answerId])
  const answerMessage = main.messages.find(m => m.id === answerId) as { questionResponse?: unknown }
  expect(answerMessage.questionResponse).toBeDefined()
  expect(main.goal?.status).toBe('paused')
})
