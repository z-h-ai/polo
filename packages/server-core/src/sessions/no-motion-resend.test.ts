import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
type StoredSession = import('@polo-ai/shared/sessions').StoredSession
const { enableDiagLog, disableDiagLog } = await import('@polo-ai/shared/diagnostics')
// The merged platform fences the session-event boundary on the committed
// ProductSpace — establish the same runtime space context the desktop
// runtime always has (same fixture shape as cancel-processing-delta-order
// .test.ts).
const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')

const TEST_ACCOUNT_ID = 'account-no-motion'
const TEST_SPACE_ID = 'space-no-motion'

// POO-479 unit 4 (plan Q6) — the no-motion watchdog. Real SessionManager,
// real event sink, session seeded on disk; the watchdog is driven through
// its real entry points (maybeArmNoMotionWatch / noteNoMotionActivity /
// handleNoMotionTimeout) because the 30 s constant is production tuning the
// tests must not sleep on. The four behaviours:
//   - 到点未开始 → the SAME user message is replayed through the ordinary
//     queue (same message id — no duplicate bubble) after a silent cancel;
//   - the replayed round's second firing ends the turn no_response with the
//     stop note;
//   - a started turn never fires;
//   - goal-mode internal continuations (and auth retries) never arm it.
describe('no-motion watchdog: silent replay once, then no_response (POO-479)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof import('./SessionManager').SessionManager>
  let events: Array<Record<string, unknown>>
  let diagPath: string
  const seededSessionIds = new Set<string>()

  const TEST_MESSAGE_ID = 'user-msg-1'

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

  function seedSession(sessionId: string, aborts: string[] = []): unknown {
    const filePath = getSessionFilePath(tmpRoot, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'no motion session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [
        { id: TEST_MESSAGE_ID, role: 'user', content: 'please write the annual report', timestamp: Date.now() },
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
    // The turn's user message is the last user bubble.
    const messages = managed.messages as Array<{ id?: string; role?: string; content?: string; timestamp?: number }>
    messages.push({ id: TEST_MESSAGE_ID, role: 'user', content: 'please write the annual report', timestamp: Date.now() })
    const sessions = (sm as unknown as { sessions: Map<string, unknown> }).sessions
    sessions.set(sessionId, managed)
    seededSessionIds.add(sessionId)
    return managed
  }

  function diagLines(): Array<Record<string, unknown>> {
    try {
      return readFileSync(diagPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    } catch {
      return []
    }
  }

  it('first firing with no start sign: replays the SAME message through the queue and cancels silently', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-first', aborts) as Record<string, unknown>
    const typedManaged = managed as unknown as {
      noMotionWatch?: { timer: ReturnType<typeof setTimeout>; messageId?: string }
      noMotionResendDoneFor?: string
      messageQueue: Array<{ message: string; messageId?: string }>
      noMotionTerminal?: boolean
      messages: Array<{ id: string; role: string; statusType?: string }>
    }

    sm['maybeArmNoMotionWatch'](managed as never, {
      message: 'please write the annual report',
    })
    expect(typedManaged.noMotionWatch?.messageId).toBe(TEST_MESSAGE_ID)

    sm['handleNoMotionTimeout']('sess-no-motion-first')
    // handleNoMotionTimeout awaits the silent cancel before pushing the
    // replay entry (cancelProcessing wipes the queue first — a user stop
    // never replays queued messages).
    await new Promise(r => setTimeout(r, 30))

    // The wedged-generator case: the entry sits in the ordinary queue with
    // the SAME message id — the turn's own exit (loop drain or the 5s safety
    // timeout) reaches onProcessingStopped's step 5 and replays it via the
    // production processNextQueuedMessage path (existing-message branch →
    // no duplicate bubble).
    expect(typedManaged.messageQueue).toHaveLength(1)
    expect(typedManaged.messageQueue[0]!.message).toBe('please write the annual report')
    expect(typedManaged.messageQueue[0]!.messageId).toBe(TEST_MESSAGE_ID)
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
  })

  it('an already-idle session kicks the replay immediately: the same message id goes back out', async () => {
    // The no-loop case: the wedged turn already drained (isProcessing false)
    // by the time the cancel settles — the watchdog kicks the replay itself.
    const managed = seedSession('sess-no-motion-kick') as Record<string, unknown>
    ;(managed as unknown as { isProcessing: boolean }).isProcessing = false
    const typedManaged = managed as unknown as {
      noMotionResendDoneFor?: string
      messageQueue: Array<{ message: string; messageId?: string }>
    }

    sm['maybeArmNoMotionWatch'](managed as never, { message: 'please write the annual report' })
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

  it('second firing for the same message: ends the turn no_response with the stop note, no second replay', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-second', aborts) as Record<string, unknown>
    const typedManaged = managed as unknown as {
      noMotionResendDoneFor?: string
      noMotionTerminal?: boolean
      messageQueue: Array<unknown>
      messages: Array<{ id: string; role: string; statusType?: string }>
    }
    typedManaged.noMotionResendDoneFor = TEST_MESSAGE_ID

    sm['maybeArmNoMotionWatch'](managed as never, {
      message: 'please write the annual report',
    })
    sm['handleNoMotionTimeout']('sess-no-motion-second')
    await new Promise(r => setTimeout(r, 30))

    // No second replay — 不重复做事、不重复产生费用.
    expect(typedManaged.messageQueue).toHaveLength(0)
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

  it('a started turn never fires: any event cancels the armed watch', async () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-started', aborts) as Record<string, unknown>
    const typedManaged = managed as unknown as {
      noMotionWatch?: { timer: ReturnType<typeof setTimeout> }
      messageQueue: Array<unknown>
    }

    sm['maybeArmNoMotionWatch'](managed as never, {
      message: 'please write the annual report',
    })
    expect(typedManaged.noMotionWatch).toBeDefined()
    // The first event after prompt_dispatched proves motion — including the
    // thinking-progress signal, so the watchdog never races a slow-thinking
    // model.
    for (const eventType of ['thinking_activity', 'text_delta', 'tool_start', 'status', 'pi_turn_anchor', 'usage_update', 'turn_outcome', 'complete']) {
      sm['maybeArmNoMotionWatch'](managed as never, { message: 'x' })
      sm['noteNoMotionActivity'](managed as never)
      expect(typedManaged.noMotionWatch).toBeUndefined()
    }
    sm['handleNoMotionTimeout']('sess-no-motion-started')
    // Disarmed watch: no replay, no cancel, nothing.
    expect(typedManaged.messageQueue).toHaveLength(0)
    expect(aborts).toEqual([])
    expect(diagLines().filter(line => line.event === 'turn_no_motion_resend')).toHaveLength(0)
  })

  it('goal-mode internal continuations and auth retries never arm the watchdog', () => {
    const aborts: string[] = []
    const managed = seedSession('sess-no-motion-goal', aborts) as Record<string, unknown>
    const typedManaged = managed as unknown as { noMotionWatch?: unknown }

    sm['maybeArmNoMotionWatch'](managed as never, {
      internalContinuation: { goalId: 'g1', runGeneration: 1, source: 'goal-claim' },
      message: 'internal continuation text',
    })
    expect(typedManaged.noMotionWatch).toBeUndefined()

    sm['maybeArmNoMotionWatch'](managed as never, {
      isAuthRetry: true,
      message: 'auth retry text',
    })
    expect(typedManaged.noMotionWatch).toBeUndefined()

    // A user send still arms.
    sm['maybeArmNoMotionWatch'](managed as never, { message: 'user text' })
    expect(typedManaged.noMotionWatch).toBeDefined()
  })
})
