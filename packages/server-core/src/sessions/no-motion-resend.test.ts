import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
type AgentEvent = import('@polo-ai/shared/agent').AgentEvent
const { sessionPersistenceQueue } = await import('@polo-ai/shared/sessions/persistence-queue')
const { AbortReason } = await import('@polo-ai/shared/agent')
const { enableDiagLog, disableDiagLog } = await import('@polo-ai/shared/diagnostics')
// The same module instance SessionManager reads — flipping `watchdogs` here
// drives the real P1-2 gate (single definition, review P1-2).
const { TURN_RUNTIME_FLAGS } = await import('../../../shared/src/turn-runtime-flags')
// The merged platform fences the session-event boundary on the committed
// ProductSpace — establish the same runtime space context the desktop
// runtime always has (same fixture shape as cancel-processing-delta-order
// .test.ts).
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')

const TEST_ACCOUNT_ID = 'account-no-motion'
const TEST_SPACE_ID = 'space-no-motion'

// POO-479 unit 4 (plan Q6) + unit 4 review — the no-motion watchdog, driven
// through the REAL event-ring dispatch (noteTurnEventForNoMotionWatch: the
// one branch every chat-loop event flows through) with real event shapes,
// because the 30 s constant is production tuning the tests must not sleep on
// (the deadline itself is simulated by invoking the timer's handler). The
// behaviours:
//   - 「prompt 写出 → started」window: armed from prompt_dispatched; at the
//     deadline with NO start sign the SAME user message is replayed through
//     the ordinary queue FRONT (same message id — no duplicate bubble) after
//     a silent queue-preserving cancel;
//   - the replayed round's second firing ends the turn no_response with the
//     stop note;
//   - the worker's `started` signal (ruling ⑦) PERMANENTLY disarms the watch
//     for the turn — a slow-thinking / pure-tool-args turn is never raced;
//   - `TURN_RUNTIME_FLAGS.watchdogs:false` gates the whole main-process
//     mechanism off (P1-2);
//   - a user stop that raced the deadline wins (review P3);
//   - goal-mode internal continuations (and auth retries) never arm it.
describe('no-motion watchdog: silent replay once, then no_response (POO-479)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>
  let diagPath: string
  const seededSessionIds = new Set<string>()

  const TEST_MESSAGE_ID = 'user-msg-1'
  const TEST_MESSAGE = 'please write the annual report'
  // The loop's arming context — the real send-site shape (P1-1: the turn's
  // OWN user message id, never "the last user bubble").
  const loopContext = () => ({ turnMessageId: TEST_MESSAGE_ID, message: TEST_MESSAGE })

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-no-motion-'))
    sm = new SessionManager()
    events = []
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    setTrustedProductSpaceAccountProvider(async () => TEST_ACCOUNT_ID)
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(event)
    }) as never)
    diagPath = join(tmpRoot, 'diag.log')
    enableDiagLog({ filePath: diagPath })
  })

  afterEach(() => {
    disableDiagLog()
    TURN_RUNTIME_FLAGS.watchdogs = true
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return {
      id: 'ws_no_motion',
      name: 'No Motion Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedSession(sessionId: string, aborts: string[] = []): Record<string, unknown> {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'no motion session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [
        { id: TEST_MESSAGE_ID, role: 'user', content: TEST_MESSAGE, timestamp: Date.now() },
      ],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    writeSessionJsonl(filePath, stored)

    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt },
      buildWorkspace(),
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
    // Minimal live-turn shape: the silent cancel only calls forceAbort.
    ;(managed as unknown as { agent: unknown }).agent = {
      forceAbort: () => { aborts.push('forceAbort') },
    }
    // The turn's user message (the send site created it before the loop).
    const messages = managed.messages as Array<{ id?: string; role?: string; content?: string; timestamp?: number }>
    messages.push({ id: TEST_MESSAGE_ID, role: 'user', content: TEST_MESSAGE, timestamp: Date.now() })
    // The turn was NOT user-interrupted before the watchdog fired — the
    // replay cancel must keep it that way (review P3).
    ;(managed as unknown as { wasInterrupted?: boolean }).wasInterrupted = false
    const sessions = (sm as unknown as { sessions: Map<string, unknown> }).sessions
    sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed as unknown as Record<string, unknown>
  }

  /** Queue a message the user sent while the wedged turn was running. */
  function queueBehindRunningTurn(managed: Record<string, unknown>, messageId: string, content: string): void {
    const typed = managed as unknown as {
      messageQueue: Array<{ message: string; messageId?: string }>
      messages: Array<{ id?: string; role?: string; content?: string; isQueued?: boolean; timestamp?: number }>
    }
    typed.messageQueue.push({ message: content, messageId })
    typed.messages.push({ id: messageId, role: 'user', content, isQueued: true, timestamp: Date.now() })
  }

  function diagLines(): Array<Record<string, unknown>> {
    try {
      return readFileSync(diagPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    } catch {
      return []
    }
  }

  it('first firing in the「prompt 写出 → started」window: replays the SAME message at the queue FRONT and cancels silently', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-first', aborts)
    const typedManaged = managed as unknown as {
      noMotionWatch?: { timer: ReturnType<typeof setTimeout>; messageId?: string }
      noMotionResendDoneFor?: string
      messageQueue: Array<{ message: string; messageId?: string; source?: string }>
      noMotionTerminal?: boolean
      messages: Array<{ id: string; role: string; statusType?: string }>
    }

    // The real event-ring path: pi-agent.ts enqueues prompt_dispatched right
    // after the prompt write; the loop's dispatch arms the watch.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch?.messageId).toBe(TEST_MESSAGE_ID)

    // The deadline fires (timer handler invoked directly — 30 s is production
    // tuning) with still no start sign.
    sm['handleNoMotionTimeout']('sess-no-motion-first')
    // handleNoMotionTimeout awaits the silent cancel before inserting the
    // replay entry.
    await new Promise(r => setTimeout(r, 30))

    // The wedged-generator case: the entry sits at the queue FRONT with the
    // SAME message id — the turn's own exit (loop drain or the 5s safety
    // timeout) reaches onProcessingStopped's step 5 and replays it via the
    // production processNextQueuedMessage path (existing-message branch →
    // no duplicate bubble).
    expect(typedManaged.messageQueue).toHaveLength(1)
    expect(typedManaged.messageQueue[0]!.message).toBe(TEST_MESSAGE)
    expect(typedManaged.messageQueue[0]!.messageId).toBe(TEST_MESSAGE_ID)
    expect(typedManaged.messageQueue[0]!.source).toBe('no-motion-resend')
    // The one-replay budget is bound to THIS message id.
    expect(typedManaged.noMotionResendDoneFor).toBe(TEST_MESSAGE_ID)
    // No terminal note on the FIRST firing — 界面不留痕.
    expect(typedManaged.messages.every(m => m.statusType !== 'no_response')).toBe(true)
    expect(typedManaged.noMotionTerminal).toBeUndefined()
    // The wedged turn is cancelled through the ordinary silent path.
    expect(aborts).toEqual(['forceAbort'])
    // The resend writes diag only.
    const resend = diagLines().find(line => line.event === 'turn_no_motion_resend')
    expect(resend).toBeDefined()
    expect(resend!.attempt).toBe(1)
    expect(resend!.messageId).toBe(TEST_MESSAGE_ID)
    expect(JSON.stringify(resend)).not.toContain('annual report')
    // The watch is consumed — a stale timer cannot fire twice.
    expect(typedManaged.noMotionWatch).toBeUndefined()
    // Review P3: the silent RESEND cancel must not brand the turn
    // user-interrupted (the「previous response was cut short」context note
    // keeps its prior value).
    expect((managed as unknown as { wasInterrupted?: boolean }).wasInterrupted).toBe(false)
  })

  it('review P1-1 —「A running, B queued」: the deadline replays A at the queue FRONT and B keeps its place, bubble and input box', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-queued', aborts)
    const typedManaged = managed as unknown as {
      noMotionWatch?: { timer: ReturnType<typeof setTimeout> }
      messageQueue: Array<{ message: string; messageId?: string; source?: string }>
      messages: Array<{ id?: string; role?: string; content?: string; isQueued?: boolean }>
    }
    queueBehindRunningTurn(managed, 'user-msg-2', 'and also the quarterly numbers')

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeDefined()

    sm['handleNoMotionTimeout']('sess-no-motion-queued')
    await new Promise(r => setTimeout(r, 30))

    // A is replayed FIRST (queue front), B follows untouched — FIFO order
    // preserved (A 先于 B 重放).
    expect(typedManaged.messageQueue.map(entry => entry.messageId)).toEqual([TEST_MESSAGE_ID, 'user-msg-2'])
    expect(typedManaged.messageQueue[0]!.source).toBe('no-motion-resend')
    expect(typedManaged.messageQueue[1]!.source).toBeUndefined()
    // B's bubble was NOT stripped from the persisted messages (不消失)…
    const bubble = typedManaged.messages.find(m => m.id === 'user-msg-2')
    expect(bubble).toBeDefined()
    expect(bubble!.content).toBe('and also the quarterly numbers')
    expect(bubble!.isQueued).toBe(true)
    // …and the silent interrupted event carries NO queuedMessages — nothing
    // pops back into the input box (不弹回输入框).
    const interrupted = events.find(event => event.type === 'interrupted') as { queuedMessages?: string[] } | undefined
    expect(interrupted).toBeDefined()
    expect(interrupted!.queuedMessages).toBeUndefined()
    // The replay has NOT run on this path — the wedged turn's own exit owns
    // it — so no queued entry was dequeued into a processing announce yet.
    expect(events.some(event =>
      event.type === 'user_message'
      && (event as { status?: string }).status === 'processing'
      && (event as { message?: { id?: string } }).message?.id === TEST_MESSAGE_ID,
    )).toBe(false)
  })

  it('an already-idle session kicks the replay immediately: the same message id goes back out', async () => {
    // The no-loop case: the wedged turn already drained (isProcessing false)
    // by the time the cancel settles — the watchdog kicks the replay itself.
    const managed = seedSession('sess-no-motion-kick')
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    const typedManaged = managed as unknown as {
      noMotionResendDoneFor?: string
      messageQueue: Array<{ message: string; messageId?: string }>
    }

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    sm['handleNoMotionTimeout']('sess-no-motion-kick')
    await new Promise(r => setTimeout(r, 60))

    // The budget is bound and the queue entry was consumed by the kicked
    // replay (sendMessage with the SAME messageId — the user_message event
    // carries the EXISTING persisted message, not a new bubble).
    expect(typedManaged.noMotionResendDoneFor).toBe(TEST_MESSAGE_ID)
    expect(typedManaged.messageQueue).toHaveLength(0)
    const replayAnnounce = events.find(event =>
      event.type === 'user_message'
      && (event as { message?: { id?: string }; status?: string }).message?.id === TEST_MESSAGE_ID
      && (event as { status?: string }).status === 'processing')
    expect(replayAnnounce).toBeDefined()
  })

  it('second firing for the same message: ends the turn no_response with the stop note, no second replay, queued B preserved', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-second', aborts)
    const typedManaged = managed as unknown as {
      noMotionResendDoneFor?: string
      noMotionTerminal?: boolean
      messageQueue: Array<{ messageId?: string }>
      messages: Array<{ id: string; role: string; statusType?: string }>
    }
    typedManaged.noMotionResendDoneFor = TEST_MESSAGE_ID
    queueBehindRunningTurn(managed, 'user-msg-2', 'queued while the replay wedged too')

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    sm['handleNoMotionTimeout']('sess-no-motion-second')
    await new Promise(r => setTimeout(r, 30))

    // No second replay of A — 不重复做事、不重复产生费用.
    expect(typedManaged.messageQueue.map(entry => entry.messageId)).toEqual(['user-msg-2'])
    // The terminal is flagged and the stop note is on the transcript.
    expect(typedManaged.noMotionTerminal).toBe(true)
    const note = typedManaged.messages.find(m => m.statusType === 'no_response')
    expect(note).toBeDefined()
    expect(note!.role).toBe('info')
    // The note reaches the renderer through the info event with its machine statusType.
    const infoEvent = events.find(event => event.type === 'info' && (event as { statusType?: string }).statusType === 'no_response')
    expect(infoEvent).toBeDefined()
    // The diag attempt is 2.
    const resend = diagLines().find(line => line.event === 'turn_no_motion_resend')
    expect(resend!.attempt).toBe(2)
    // The budget is consumed with the terminal.
    expect(typedManaged.noMotionResendDoneFor).toBeUndefined()
    expect(aborts).toEqual(['forceAbort'])
  })

  it('review ruling ⑦ — the worker started signal PERMANENTLY disarms the watch: the deadline never fires for a started turn', () => {
    // 「never races a slow-thinking model」: the worker issued its first
    // request (turn_started = mapped from polo_turn_status{phase:'started'});
    // from here the main process never resends and never terminates — the
    // thinking (or pure tool-call args) streaming delay is the worker's
    // first-event watchdog's business only.
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-started', aborts)
    const typedManaged = managed as unknown as {
      noMotionWatch?: { timer: ReturnType<typeof setTimeout> }
      noMotionStartedSeen?: boolean
      messageQueue: Array<unknown>
    }

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeDefined()

    // The first provider output (the adapter's belt-and-suspenders emits the
    // same signal on the first producing event — e.g. pure tool-call args
    // that produce NO other adapted event) latches the disarm.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'turn_started' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeUndefined()
    expect(typedManaged.noMotionStartedSeen).toBe(true)

    // At the deadline: nothing — no replay, no cancel, no diag.
    sm['handleNoMotionTimeout']('sess-no-motion-started')
    expect(typedManaged.messageQueue).toHaveLength(0)
    expect(aborts).toEqual([])
    expect(diagLines().filter(line => line.event === 'turn_no_motion_resend')).toHaveLength(0)

    // A late prompt_dispatched within the SAME turn cannot re-arm (the latch
    // refuses) — the disarm is permanent for this turn.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeUndefined()
  })

  it('any ordinary event after prompt_dispatched proves motion and cancels the armed watch (real dispatch, real event shapes)', () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-motion', aborts)
    const typedManaged = managed as unknown as { noMotionWatch?: { timer: ReturnType<typeof setTimeout> }; messageQueue: Array<unknown> }

    for (const event of [
      { type: 'thinking_activity', phase: 'start' },
      { type: 'text_delta', text: 'partial' },
      { type: 'tool_start', toolName: 'Read', toolUseId: 't1', input: {} },
      { type: 'status', message: 'Compacting context...', statusType: 'compacting' },
      { type: 'pi_turn_anchor', sdkMessageId: 'm1', sdkTurnAnchor: 'a1' },
      { type: 'usage_update', usage: { inputTokens: 1 } },
      { type: 'turn_outcome', outcome: 'completed', auto: {}, reasons: [] },
      { type: 'complete' },
    ] as Array<Pick<AgentEvent, 'type'>>) {
      sm['noteTurnEventForNoMotionWatch'](managed as never, event, loopContext())
      sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'text_delta', text: 'x' } as AgentEvent, loopContext())
      expect(typedManaged.noMotionWatch).toBeUndefined()
    }
    sm['handleNoMotionTimeout']('sess-no-motion-motion')
    // Disarmed watch: no replay, no cancel, nothing.
    expect(typedManaged.messageQueue).toHaveLength(0)
    expect(aborts).toEqual([])
    expect(diagLines().filter(line => line.event === 'turn_no_motion_resend')).toHaveLength(0)
  })

  it('POO-502 — steer_undelivered neither arms nor disarms the watch: the report must not clear the cold-start net', async () => {
    // The Pi worker's undelivered-steer report can arrive BEFORE the turn's
    // first sign of life (the steer it reports was rejected in the cold-start
    // window, before the turn even started). Counting it as motion would
    // clear the 30s fallback and leave a wedged worker without a net; arming
    // from it would key the replay budget to the wrong message.
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-steer-undelivered', aborts)
    const typedManaged = managed as unknown as { noMotionWatch?: { timer: ReturnType<typeof setTimeout> }; messageQueue: Array<{ messageId?: string }> }

    // Not armed: the report neither arms nor leaves replay state behind.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'steer_undelivered', message: 'rejected steer' } as AgentEvent, loopContext())
    expect(typedManaged.noMotionWatch).toBeUndefined()
    sm['handleNoMotionTimeout']('sess-no-motion-steer-undelivered')
    await new Promise(r => setTimeout(r, 30))
    expect(typedManaged.messageQueue).toHaveLength(0)

    // Armed in the cold-start window: the report does NOT disarm — the net
    // stays live for the wedged turn.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeDefined()
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'steer_undelivered', message: 'rejected steer' } as AgentEvent, loopContext())
    expect(typedManaged.noMotionWatch).toBeDefined()

    // The deadline still fires: the same user message is replayed at the
    // queue FRONT and the wedged turn cancelled silently.
    sm['handleNoMotionTimeout']('sess-no-motion-steer-undelivered')
    await new Promise(r => setTimeout(r, 30))
    expect(typedManaged.messageQueue).toHaveLength(1)
    expect(typedManaged.messageQueue[0]!.messageId).toBe(TEST_MESSAGE_ID)
    expect(aborts).toEqual(['forceAbort'])
  })

  it('POO-502 r3 — the watchdog replay re-queues the undelivered-steer records behind the wedged message (no loss on the silent path)', async () => {
    // The engine clears its ack registry silently on the watchdog's stop
    // (UserStop reason — no steer_undelivered report), so the record the
    // session holds is all that is left of the steered message. The silent
    // cancel PRESERVES the queue: the records re-queue there and replay
    // behind the wedged turn's own message.
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-steer-record', aborts)
    ;(managed as unknown as { pendingSteerSends?: Array<Record<string, unknown>> }).pendingSteerSends = [{
      text: '继续',
      messageId: 'steered-msg-1',
      message: '继续',
      options: undefined,
      attachments: undefined,
      storedAttachments: undefined,
      optimisticMessageId: undefined,
    }]
    ;(managed as unknown as { messages: Array<{ id?: string; role?: string; content?: string; steered?: boolean; timestamp?: number }> }).messages.push({ id: 'steered-msg-1', role: 'user', content: '继续', steered: true, timestamp: Date.now() })
    ;(managed as unknown as { steeredUserMessageId?: string }).steeredUserMessageId = 'steered-msg-1'

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    sm['handleNoMotionTimeout']('sess-no-motion-steer-record')
    await new Promise(r => setTimeout(r, 30))

    const typedManaged = managed as unknown as { messageQueue: Array<{ messageId?: string; message?: string }>; pendingSteerSends?: Array<unknown>; steeredUserMessageId?: string; messages: Array<{ id?: string; steered?: boolean }> }
    // The wedged message replays at the queue FRONT; the steered record
    // follows it (it was sent during the wedged turn).
    expect(typedManaged.messageQueue.map(entry => entry.messageId)).toEqual([TEST_MESSAGE_ID, 'steered-msg-1'])
    expect(typedManaged.messageQueue[1]!.message).toBe('继续')
    expect(typedManaged.pendingSteerSends).toHaveLength(0)
    // r4 P1-2: the replay is the steered message's OWN queued turn — the
    // admission stamp is shed and the single-slot fallback retired (same
    // semantics as the steer_undelivered handler's record path).
    expect(typedManaged.messages.find(m => m.id === 'steered-msg-1')!.steered).toBeFalsy()
    expect(typedManaged.steeredUserMessageId).toBeUndefined()
  })

  it('review P1-2 — TURN_RUNTIME_FLAGS.watchdogs:false gates the main process: no arming, no resend, no terminal', () => {
    TURN_RUNTIME_FLAGS.watchdogs = false
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-gated', aborts)
    const typedManaged = managed as unknown as {
      noMotionWatch?: unknown
      noMotionResendDoneFor?: string
      messageQueue: Array<unknown>
      messages: Array<{ statusType?: string }>
    }

    // prompt_dispatched with the flag off does NOT arm.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeUndefined()

    // Even a forced deadline finds nothing to do — no silent resend, no
    // no_response terminal, no diag.
    sm['handleNoMotionTimeout']('sess-no-motion-gated')
    expect(typedManaged.messageQueue).toHaveLength(0)
    expect(typedManaged.noMotionResendDoneFor).toBeUndefined()
    expect(typedManaged.messages.every(m => m.statusType !== 'no_response')).toBe(true)
    expect(aborts).toEqual([])
    expect(diagLines().filter(line => line.event === 'turn_no_motion_resend')).toHaveLength(0)
  })

  it('review P3 — a user stop that raced the deadline wins: the watchdog stands down', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-race', aborts)
    const typedManaged = managed as unknown as {
      noMotionWatch?: unknown
      noMotionResendDoneFor?: string
      noMotionTerminal?: boolean
      stopRequested?: boolean
      messageQueue: Array<unknown>
      messages: Array<{ statusType?: string }>
    }
    queueBehindRunningTurn(managed, 'user-msg-2', 'queued before the user clicked stop')

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, loopContext())
    expect(typedManaged.noMotionWatch).toBeDefined()

    // The user clicked Stop (cancelProcessing already set the flag) BEFORE
    // the deadline fired.
    typedManaged.stopRequested = true
    sm['handleNoMotionTimeout']('sess-no-motion-race')
    await new Promise(r => setTimeout(r, 30))

    // Nothing happened: no replay insert, no budget consume, no terminal
    // note, no second cancel, no diag — the user stop owns the exit.
    expect(typedManaged.noMotionWatch).toBeUndefined()
    expect(typedManaged.noMotionResendDoneFor).toBeUndefined()
    expect(typedManaged.noMotionTerminal).toBeUndefined()
    expect(typedManaged.messages.every(m => m.statusType !== 'no_response')).toBe(true)
    expect(diagLines().filter(line => line.event === 'turn_no_motion_resend')).toHaveLength(0)
  })

  it('goal-mode internal continuations and auth retries never arm the watchdog', () => {
    const managed = seedSession('sess-no-motion-goal')
    const typedManaged = managed as unknown as { noMotionWatch?: unknown }

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, {
      internalContinuation: { goalId: 'g1', runGeneration: 1, source: 'goal-claim' },
      message: 'internal continuation text',
    })
    expect(typedManaged.noMotionWatch).toBeUndefined()

    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, {
      isAuthRetry: true,
      message: 'auth retry text',
    })
    expect(typedManaged.noMotionWatch).toBeUndefined()

    // A user send still arms.
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, { message: 'user text' })
    expect(typedManaged.noMotionWatch).toBeDefined()
  })
})

// POO-479 unit 4 review (P2-1) — the goal-bound turn continued by the silent
// replay must not be read as an abnormal end: the cancelled turn's
// onProcessingStopped step 8 skips the goal failure pause for exactly the
// flagged binding.
describe('no-motion replay continues a goal-bound turn (P2-1)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  const seededSessionIds = new Set<string>()
  const BINDING = { goalId: 'goal-1', runGeneration: 3, generation: 42 }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-no-motion-goal-'))
    sm = new SessionManager()
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seedStoppedTurn(sessionId: string): Record<string, unknown> {
    const managed = createManagedSession(
      { id: sessionId, name: 'goal no motion', createdAt: Date.now() },
      { id: 'ws_goal_nm', name: 'Goal NM', rootPath: tmpRoot, createdAt: Date.now() } as never,
      { productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID },
    )
    const typed = managed as unknown as Record<string, unknown>
    typed.isProcessing = false
    typed.messagesLoaded = true
    typed.goalRuntime = { turn: { ...BINDING } }
    // Spy on the goal controller's abort handling (the private getter is
    // backed by _goalController — pre-seeding it skips construction).
    const abortCalls: Array<unknown> = []
    ;(sm as unknown as { _goalController?: unknown })._goalController = {
      onTurnAborted: async (...args: Array<unknown>) => { abortCalls.push(args) },
      onTurnComplete: async () => { },
    }
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    ;(managed as unknown as { _abortCalls?: Array<unknown> })._abortCalls = abortCalls
    return managed as unknown as Record<string, unknown>
  }

  it('the flagged binding skips onTurnAborted — the goal stays running into the replay', async () => {
    const managed = seedStoppedTurn('sess-goal-replay')
    const typed = managed as unknown as { noMotionReplayForGoalTurn?: unknown; goalRuntime?: { turn?: unknown }; _abortCalls?: Array<unknown> }
    // The watchdog's first firing captured the binding it is continuing —
    // the SAME object reference the goal runtime holds (identity comparison,
    // exactly like production).
    typed.noMotionReplayForGoalTurn = typed.goalRuntime!.turn

    await sm['onProcessingStopped']('sess-goal-replay', 'interrupted')
    await new Promise(r => setTimeout(r, 20))

    expect(typed._abortCalls).toHaveLength(0)
  })

  it('without the flag (or after the replay bound its own turn) the failure pause still fires', async () => {
    const managed = seedStoppedTurn('sess-goal-no-replay')
    const typed = managed as unknown as { noMotionReplayForGoalTurn?: unknown; goalRuntime?: { turn?: unknown }; _abortCalls?: Array<unknown> }
    // The replay already bound a NEW turn identity — the stale marker no
    // longer matches, so an abnormal end of THAT turn pauses the goal.
    typed.noMotionReplayForGoalTurn = { goalId: 'goal-1', runGeneration: 3, generation: 41 }

    await sm['onProcessingStopped']('sess-goal-no-replay', 'interrupted')
    await new Promise(r => setTimeout(r, 20))

    expect(typed._abortCalls).toHaveLength(1)
    // The stale marker is consumed.
    expect(typed.noMotionReplayForGoalTurn).toBeUndefined()
  })

  it('the skip is one-shot: a SECOND abnormal exit on the same (still unbound) binding fires the failure pause', async () => {
    // P3: the replayed send can fail BEFORE binding its own goal turn (e.g.
    // a pre-chat bootstrap failure) — the exit then carries the SAME stale
    // binding, and the skip consumed above must not swallow its failure
    // pause too (the goal may not keep running with nobody driving it).
    const managed = seedStoppedTurn('sess-goal-replay-twice')
    const typed = managed as unknown as { noMotionReplayForGoalTurn?: unknown; goalRuntime?: { turn?: unknown }; _abortCalls?: Array<unknown> }
    typed.noMotionReplayForGoalTurn = typed.goalRuntime!.turn

    // First exit: the flagged binding skips onTurnAborted…
    await sm['onProcessingStopped']('sess-goal-replay-twice', 'interrupted')
    await new Promise(r => setTimeout(r, 20))
    expect(typed._abortCalls).toHaveLength(0)
    // …and consumes the marker with the skip.
    expect(typed.noMotionReplayForGoalTurn).toBeUndefined()

    // Second exit (the replay failed before binding its own turn): the SAME
    // binding now gets the failure pause.
    await sm['onProcessingStopped']('sess-goal-replay-twice', 'error')
    await new Promise(r => setTimeout(r, 20))
    expect(typed._abortCalls).toHaveLength(1)
  })
})

// POO-479 unit 4 review — the ruling-⑦ started latch must die with the turn
// on EVERY exit, including the UI handoff exits. Plan submission / auth
// request / structured question leave the chat loop through
// interruptForHandoff + setProcessing(false) and NEVER reach
// onProcessingStopped (the only place that cleared noMotionStartedSeen), so
// the latch survived a handoff and the NEXT turn's prompt_dispatched refused
// to arm the watchdog (the maybeArmNoMotionWatch gate) — a wedged next turn
// would hang silently with no resend and no no_response. Driven through the
// REAL send path with a fake agent (sendmessage-turn-timing harness shape);
// the structured-question shape is the one this harness can drive end to
// end — the generator first yields the real arming/latching events, then
// emulates what the loop's question-handoff handler leaves behind
// (isProcessing already false) before throwing the abort the handler's
// interruptForHandoff produces.
describe('no-motion started latch dies with the handoff exit (unit 4 review)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let seen: Record<string, unknown>
  const seededSessionIds = new Set<string>()

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-no-motion-handoff-'))
    sm = new SessionManager()
    seen = {}
    sm.setEventSink(((_channel: string, _target: unknown, _event: Record<string, unknown>) => { }) as never)
    enableDiagLog({ filePath: join(tmpRoot, 'diag.log') })
  })

  afterEach(async () => {
    disableDiagLog()
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
    for (const id of seededSessionIds) {
      try { queue.cancel(id) } catch { /* ignore */ }
    }
    seededSessionIds.clear()
    // The send path has fire-and-forget lifecycle writes whose last hops can
    // land after this test returned — flush while the directory still exists
    // (same hygiene as sendmessage-turn-timing.test.ts).
    await sessionPersistenceQueue.flushAll().catch(() => { })
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('a turn that signaled started and exits through a question handoff leaves NO latch: the next turn prompt_dispatched arms the watch', async () => {
    const sessionId = 'sess-no-motion-handoff'
    const managed = createManagedSession(
      { id: sessionId, name: 'handoff latch test' },
      { id: 'ws_no_motion_handoff', name: 'Handoff', rootPath: tmpRoot, createdAt: Date.now() } as never,
      { messagesLoaded: true },
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    const typedManaged = managed as unknown as {
      noMotionWatch?: unknown
      noMotionStartedSeen?: boolean
    }
    ;(sm as unknown as { getOrCreateAgent: (m: { agent?: unknown }) => Promise<unknown> }).getOrCreateAgent = async m => {
      if (m.agent) return m.agent
      const agent = {
        allowRequestUserInput: false,
        allowRenderUi: false,
        allowGenerateApp: false,
        allowGoalUpdate: false,
        allowLocalFolderAsking: false,
        allowProjectContext: false,
        supportsBranching: true,
        setCurrentTurnInvocationSource: () => { },
        getModel: () => 'fake-model',
        getSessionId: () => null,
        isProcessing: () => false,
        setAllSources: () => { },
        setSourceServers: async () => { },
        getSummarizeCallback: () => undefined,
        setSessionTurnGeneration: () => { },
        interruptForHandoff: () => { },
        forceAbort: () => { },
        chat: async function* () {
          yield { type: 'prompt_dispatched' }
          seen.armedAfterDispatch = typedManaged.noMotionWatch !== undefined
          yield { type: 'turn_started' }
          seen.latchedAfterStarted = typedManaged.noMotionStartedSeen === true
          seen.disarmedAfterStarted = typedManaged.noMotionWatch === undefined
          // The structured-question handoff: the loop's handler has already
          // torn down processing (setProcessing(false)) and its
          // interruptForHandoff aborts this generator — the exit that skips
          // onProcessingStopped entirely.
          ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
          const abort = new Error('Request was aborted.')
          abort.name = 'AbortError'
          ;(abort as unknown as { cause: unknown }).cause = AbortReason.QuestionRequested
          throw abort
        },
      }
      m.agent = agent
      return agent
    }

    await sm.sendMessage(sessionId, 'first message', undefined, undefined, { invocationSource: 'desktop' })

    // The turn armed from prompt_dispatched, then the worker's started signal
    // latched and disarmed — exactly the state a handoff exit inherits.
    expect(seen.armedAfterDispatch).toBe(true)
    expect(seen.latchedAfterStarted).toBe(true)
    expect(seen.disarmedAfterStarted).toBe(true)
    // The fix: the latch died with the handoff exit in send's finally.
    expect(typedManaged.noMotionStartedSeen).toBeUndefined()
    // 交接后的下一回合：prompt_dispatched 会起表（不再被遗留的闩拦下）。
    sm['noteTurnEventForNoMotionWatch'](managed as never, { type: 'prompt_dispatched' }, { turnMessageId: 'user-msg-2', message: 'next turn after the handoff' })
    expect(typedManaged.noMotionWatch).toBeDefined()
  })
})
