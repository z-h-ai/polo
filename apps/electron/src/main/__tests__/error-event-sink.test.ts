import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-343 — the client-error mirror sink (queue, compaction, dedupe, flush).
 *
 * Pure unit tests over `error-event-sink.ts`: no Electron, no Sentry, no
 * network — the sink's ports (admin URL, toggle, submit) are injected, and
 * the diagnostic log is pointed at a throwaway directory. The submit port
 * resolves immediately by default (a full queue drains on its own within a
 * settle()); the overflow test switches it to a deferred promise so a flush
 * can be held stuck. A queue below `FLUSH_AT` is flushed with an explicit
 * `flushErrorEventQueue()` — exactly what the timer does.
 */
import {
  clearErrorEventSinkQueue,
  ERROR_EVENT_SINK_FLUSH_AT,
  ERROR_EVENT_SINK_FLUSH_INTERVAL_MS,
  ERROR_EVENT_SINK_MAX_MESSAGE_LENGTH,
  ERROR_EVENT_SINK_MAX_PER_SIGNATURE_PER_HOUR,
  ERROR_EVENT_SINK_MAX_STACK_FRAMES,
  ERROR_EVENT_SINK_MAX_STACK_LENGTH,
  ERROR_EVENT_SINK_QUEUE_LIMIT,
  compactSinkErrorEvent,
  enqueueErrorEvent,
  flushErrorEventQueue,
  getSinkSignatureWindowCountForTests,
  initErrorEventSink,
  isErrorEventSinkConfigured,
  resetErrorEventSinkForTests,
  type ErrorEventSinkPorts,
  type SinkErrorEvent,
} from '../error-event-sink'
import { disableDiagLog, enableDiagLog } from '@polo-ai/shared/diagnostics'
import type { ClientErrorEventPayload } from '@polo-ai/shared/admin'

/** What the fake admin received, one entry per submit call, in order. */
interface RecordedSubmit {
  adminUrl: string
  events: ClientErrorEventPayload[]
}

/** A submit port the test controls. */
interface SubmitControl {
  recorded: RecordedSubmit[]
  /** Hold every submit open until `resolveAll()`. */
  setDeferred: (deferred: boolean) => void
  resolveAll: () => void
  /** Make the NEXT call throw instead of resolving. */
  failNextWith: (error: unknown) => void
}

function makeSubmitControl(): SubmitControl {
  const recorded: RecordedSubmit[] = []
  const pending: Array<() => void> = []
  let deferred = false
  let nextFailure: { error: unknown } | null = null
  return {
    recorded,
    setDeferred(next: boolean): void { deferred = next },
    resolveAll(): void { for (const resolve of pending.splice(0)) resolve() },
    failNextWith(error: unknown): void { nextFailure = { error } },
    async submit(adminUrl: string, events: readonly ClientErrorEventPayload[]): Promise<{ accepted: number; rejected: number }> {
      if (nextFailure) {
        const failure = nextFailure
        nextFailure = null
        throw failure.error
      }
      recorded.push({ adminUrl, events: [...events] })
      if (deferred) await new Promise<void>((resolve) => { pending.push(resolve) })
      return { accepted: events.length, rejected: 0 }
    },
  } as SubmitControl & { submit: unknown }
}

/** Ports wired to a submit control, with the URL and toggle from the test. */
function sinkPorts(control: SubmitControl, overrides: Partial<ErrorEventSinkPorts> = {}): ErrorEventSinkPorts {
  const resolveAdminUrl = () => 'https://admin.example.test'
  const base: ErrorEventSinkPorts = {
    resolveAdminUrl,
    // Same source for both read disciplines; the sink follows an override of
    // `resolveAdminUrl` with the readonly knob when none is given.
    resolveAdminUrlReadonly: resolveAdminUrl,
    isReportingEnabled: () => true,
    // Tests exercise the production (packaged) path; the dev-gate test
    // overrides this knob.
    isPackagedBuild: () => true,
    submitClientErrors: (adminUrl: string, events: readonly ClientErrorEventPayload[]) => {
      const port = control as SubmitControl & {
        submit: (adminUrl: string, events: readonly ClientErrorEventPayload[]) => Promise<{ accepted: number; rejected: number }>
      }
      return port.submit(adminUrl, events)
    },
  }
  return { ...base, ...overrides } as ErrorEventSinkPorts
}

/** Resolve anything held, then let the flush's microtasks settle. */
async function drain(control: SubmitControl): Promise<void> {
  control.resolveAll()
  await new Promise((resolve) => setTimeout(resolve, 0))
  control.resolveAll()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Keep resolving until the flush loop has stopped issuing batches (or the
 * round budget is spent): the drain loop alternates resolve/settle, each
 * round unblocking exactly one deferred batch.
 */
async function drainUntil(control: SubmitControl, expectedSubmits: number): Promise<void> {
  for (let round = 0; round < 30 && control.recorded.length < expectedSubmits; round += 1) {
    control.resolveAll()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  control.resolveAll()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** One scrubbed-looking Sentry event, the shape `beforeSend` hands over. */
function sinkEvent(overrides: Partial<SinkErrorEvent> = {}): SinkErrorEvent {
  return {
    level: 'error',
    message: undefined,
    timestamp: 1_765_500_000,
    tags: {},
    exception: {
      values: [{
        type: 'Error',
        value: 'e2e sink probe',
        mechanism: { type: 'onuncaughtexception' },
        stacktrace: {
          frames: [
            { filename: '/app/dist/main.cjs', lineno: 10, colno: 20, function: 'boot' },
            { filename: '/app/dist/main.cjs', lineno: 11, colno: 21, function: 'start' },
            { filename: '/app/dist/main.cjs', lineno: 12, colno: 22, function: 'run' },
          ],
        },
      }],
    },
    ...overrides,
  }
}

/**
 * A distinct event per index — distinct in the SIGNATURE space, which the
 * sink normalizes (digits become placeholders, and the opaque-run redaction
 * would collapse long same-character runs): the index maps onto distinct
 * plain-word pairs, which survive both.
 */
const SINK_WORDS = [
  'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet',
  'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango',
  'uniform', 'victor', 'whiskey', 'xray', 'yankee', 'zulu',
] as const

function distinctSinkMessage(index: number): string {
  return `probe ${SINK_WORDS[index % SINK_WORDS.length]!} ${SINK_WORDS[Math.floor(index / SINK_WORDS.length) % SINK_WORDS.length]!}`
}

/** The inverse of `distinctSinkMessage` for assertions on what was sent. */
function indexOfSinkMessage(message: string): number {
  const [, first, second] = message.split(' ')
  const firstIndex = SINK_WORDS.indexOf((first ?? '') as typeof SINK_WORDS[number])
  const secondIndex = SINK_WORDS.indexOf((second ?? '') as typeof SINK_WORDS[number])
  return secondIndex * SINK_WORDS.length + firstIndex
}

function distinctSinkEvent(index: number): SinkErrorEvent {
  return sinkEvent({
    exception: {
      values: [{ type: 'Error', value: distinctSinkMessage(index), mechanism: { type: 'onuncaughtexception' } }],
    },
  })
}

afterEach(() => {
  resetErrorEventSinkForTests()
})

describe('error event sink compaction (POO-343, CERR-05)', () => {
  it('compacts a scrubbed event to the wire shape: occurredAt, level, kind, name, tags', () => {
    const payload = compactSinkErrorEvent(sinkEvent({
      tags: { error_code: 'INVALID_CREDENTIALS', auth_stage: 'server', build: 'e2e-build', os: 'darwin', account_hash: 'a'.repeat(32) },
    }))
    expect(payload.occurredAt).toBe(new Date(1_765_500_000 * 1000).toISOString())
    expect(payload.level).toBe('error')
    expect(payload.kind).toBe('uncaught_exception')
    expect(payload.name).toBe('Error')
    expect(payload.message).toBe('e2e sink probe')
    expect(payload.tags).toEqual({ error_code: 'INVALID_CREDENTIALS', auth_stage: 'server', account_hash: 'a'.repeat(32) })
    // The allowlist is closed: RUM-only tags (`build`, `os`, …) never ride.
    expect(JSON.stringify(payload)).not.toContain('e2e-build')
  })

  it('lets only the minted account_hash tag through the scrub, nothing else (POO-343 review P3)', () => {
    // A 32-hex run under ANY other tag is an opaque identifier, not a minted
    // account hash: the text rules rewrite it.
    const mistaken = compactSinkErrorEvent(sinkEvent({
      tags: { error_code: 'f'.repeat(32), request_id: '550e8400-e29b-41d4-a716-446655440000' },
    }))
    expect(mistaken.tags!.error_code).toBe('[REDACTED]')
    // A non-32-hex `account_hash` is NOT exempt: the full 64-hex digest and
    // arbitrary text both go through the scrub.
    const fullDigest = compactSinkErrorEvent(sinkEvent({
      tags: { account_hash: 'b'.repeat(64) },
    }))
    expect(fullDigest.tags!.account_hash).toBe('[REDACTED]')
    const arbitrary = compactSinkErrorEvent(sinkEvent({
      tags: { account_hash: 'not-a-minted-hash password=hunter2' },
    }))
    expect(arbitrary.tags!.account_hash).toBe('not-a-minted-hash password=[REDACTED]')
  })

  it('derives the kind from the capture mechanism, console arguments and message-only captures', () => {
    expect(compactSinkErrorEvent(sinkEvent()).kind).toBe('uncaught_exception')
    expect(compactSinkErrorEvent(sinkEvent({
      exception: { values: [{ type: 'Error', value: 'x', mechanism: { type: 'auto.browser.global_handlers.onunhandledrejection' } }] },
    })).kind).toBe('unhandled_rejection')
    // This process's node SDK global handlers (`auto.node.*`, the strings
    // @sentry/node-core 10.x puts on unhandled rejections / uncaught
    // exceptions) map like their browser counterparts.
    expect(compactSinkErrorEvent(sinkEvent({
      exception: { values: [{ type: 'Error', value: 'x', mechanism: { type: 'auto.node.onunhandledrejection' } }] },
    })).kind).toBe('unhandled_rejection')
    expect(compactSinkErrorEvent(sinkEvent({
      exception: { values: [{ type: 'Error', value: 'x', mechanism: { type: 'auto.node.onuncaughtexception' } }] },
    })).kind).toBe('uncaught_exception')
    // The explicit node mapping must also win over the console-arguments
    // fallback below it: an `auto.node.onuncaughtexception` event carrying
    // console-shaped `extra.arguments` is an uncaught exception, not a
    // console_error.
    expect(compactSinkErrorEvent(sinkEvent({
      extra: { arguments: ['mislabeled as console'] },
      exception: { values: [{ type: 'Error', value: 'x', mechanism: { type: 'auto.node.onuncaughtexception' } }] },
    })).kind).toBe('uncaught_exception')
    expect(compactSinkErrorEvent(sinkEvent({
      message: 'console.error line',
      extra: { arguments: ['console.error line'] },
      exception: { values: [{ type: 'Error', value: 'x' }] },
    })).kind).toBe('console_error')
    // A forwarded business failure (a tagged captureMessage) has no exception.
    expect(compactSinkErrorEvent(sinkEvent({
      message: 'Login failed (server check)',
      exception: undefined,
      tags: { auth_stage: 'server' },
    })).kind).toBe('business_failure')
  })

  it('caps the message at exactly 300 characters after redaction (CERR-04, POO-343 review P3)', () => {
    const secretValue = 'abc123def456ghi789'
    const payload = compactSinkErrorEvent(sinkEvent({
      exception: { values: [{ type: 'Error', value: `${'boom '.repeat(60)}token=${secretValue}` }] },
    }))
    // The cap is exact — 300 including the truncation ellipsis, no off-by-one.
    expect(payload.message.length).toBeLessThanOrEqual(ERROR_EVENT_SINK_MAX_MESSAGE_LENGTH)
    expect(payload.message.length).toBe(ERROR_EVENT_SINK_MAX_MESSAGE_LENGTH)
    // The message is redacted BEFORE it is capped: the labeled token's value
    // is already gone when the truncation lands.
    expect(payload.message).not.toContain(secretValue)
    expect(payload.message.startsWith('boom boom boom')).toBe(true)
  })

  it('keeps at most the head 5 stack frames and caps the stack at exactly 600 characters', () => {
    const frames = Array.from({ length: 12 }, (_, index) => ({
      filename: `/app/frame-${index}.cjs`,
      lineno: index + 1,
      colno: 2,
      function: `fn${index}`,
    }))
    const payload = compactSinkErrorEvent(sinkEvent({ exception: { values: [{ type: 'Error', value: 'boom', stacktrace: { frames } }] } }))
    expect(payload.stack).toBeDefined()
    const lines = payload.stack!.split('\n')
    expect(lines.length).toBeLessThanOrEqual(ERROR_EVENT_SINK_MAX_STACK_FRAMES)
    expect(lines[0]).toBe('/app/frame-0.cjs:1:2 (fn0)')
    expect(payload.stack!.length).toBeLessThanOrEqual(ERROR_EVENT_SINK_MAX_STACK_LENGTH)
    expect(payload.stack).not.toContain('frame-11')
    // A stack whose head 5 frames exceed the cap is cut to exactly 600.
    // Word-based overlong filenames: a single long character run would be
    // rewritten to [REDACTED] by the opaque-run rule before the cap applies.
    const longFrames = Array.from({ length: 5 }, (_, index) => ({
      filename: `/app/${'frame '.repeat(50)}${index}.cjs`,
      lineno: index + 1,
      colno: 2,
      function: `fn${index}`,
    }))
    const longPayload = compactSinkErrorEvent(sinkEvent({ exception: { values: [{ type: 'Error', value: 'boom', stacktrace: { frames: longFrames } }] } }))
    expect(longPayload.stack!.length).toBe(ERROR_EVENT_SINK_MAX_STACK_LENGTH)
  })

  it('runs the stack through redactDiagText again (CERR-05)', () => {
    const payload = compactSinkErrorEvent(sinkEvent({
      exception: {
        values: [{
          type: 'Error',
          value: 'boom',
          stacktrace: { frames: [{ filename: 'at /home/alice/x.cjs?token=abcdef123456', lineno: 1 }] },
        }],
      },
    }))
    expect(payload.stack).not.toContain('token=')
    expect(payload.stack).toContain('at ~/x.cjs')
  })

  it('caps the name and every tag value at exactly 200 characters', () => {
    // Word-based overlong values: single long character runs would be
    // rewritten to [REDACTED] by the opaque-run rule before the cap applies.
    const longName = 'a very long exception type name '.repeat(12)
    const longTag = 'plain tag value words '.repeat(15)
    const payload = compactSinkErrorEvent(sinkEvent({
      exception: { values: [{ type: longName, value: 'boom', mechanism: { type: 'onuncaughtexception' } }] },
      tags: { error_code: longTag },
    }))
    expect(payload.name!.length).toBe(200)
    expect(payload.name!.endsWith('…')).toBe(true)
    expect(payload.tags!.error_code.length).toBe(200)
  })

  it('reports the sink as configured only when initialized AND the admin URL resolves', () => {
    expect(isErrorEventSinkConfigured()).toBe(false)
    initErrorEventSink({ resolveAdminUrl: () => undefined })
    expect(isErrorEventSinkConfigured()).toBe(false)
    initErrorEventSink({ resolveAdminUrl: () => 'https://admin.example.test' })
    expect(isErrorEventSinkConfigured()).toBe(true)
  })
})

describe('error event sink queue and flush (POO-343, CERR-04)', () => {
  it('flushes a full queue of 10 as one batch through the admin client', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    for (let index = 0; index < ERROR_EVENT_SINK_FLUSH_AT; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
    await drain(control)
    expect(control.recorded).toHaveLength(1)
    expect(control.recorded[0]!.adminUrl).toBe('https://admin.example.test')
    expect(control.recorded[0]!.events).toHaveLength(ERROR_EVENT_SINK_FLUSH_AT)
    expect(control.recorded[0]!.events[0]!.message).toBe(distinctSinkMessage(0))
  })

  it('flushes through the timer when the queue stays below the batch size', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    // Capture the timer instead of waiting the real interval.
    const originalSetTimeout = globalThis.setTimeout
    let timerCallback: (() => void) | null = null
    let timerMs: number | undefined
    ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
      timerCallback = fn
      timerMs = ms
      return { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    try {
      enqueueErrorEvent(distinctSinkEvent(1))
      enqueueErrorEvent(distinctSinkEvent(2))
      // No settle() here: with setTimeout mocked, an await on it would hang.
      // Nothing has been submitted yet — only the timer is armed.
      expect(control.recorded).toHaveLength(0)
      expect(timerCallback).not.toBeNull()
      expect(timerMs).toBe(ERROR_EVENT_SINK_FLUSH_INTERVAL_MS)
      // Restore the real timers before anything can drain.
      ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout
      // The 10 seconds elapse: the timer fires and the pair goes out.
      timerCallback!()
      await drain(control)
      expect(control.recorded).toHaveLength(1)
      expect(control.recorded[0]!.events.map(event => event.message)).toEqual([distinctSinkMessage(1), distinctSinkMessage(2)])
    } finally {
      ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout
    }
  })

  it('drops the oldest events when the queue overflows while a flush is stuck (CERR-04)', async () => {
    const control = makeSubmitControl()
    control.setDeferred(true)
    initErrorEventSink(sinkPorts(control))
    // One full batch goes into the stuck flush; QUEUE_LIMIT + 5 more fill the
    // queue past its cap, so the oldest five of THOSE are dropped.
    for (let index = 0; index < ERROR_EVENT_SINK_FLUSH_AT + ERROR_EVENT_SINK_QUEUE_LIMIT + 5; index += 1) {
      enqueueErrorEvent(distinctSinkEvent(index))
    }
    expect(control.recorded).toHaveLength(1)
    expect(control.recorded[0]!.events).toHaveLength(ERROR_EVENT_SINK_FLUSH_AT)
    // 115 events: one stuck batch of 10 + the capped 100, in batches of 10
    // (the last one of 100 events spans 10 batches; 10 + 100 = 110 events).
    await drainUntil(control, 11)
    const received = control.recorded.flatMap(submit => submit.events.map(event => indexOfSinkMessage(event.message ?? '')))
    // Exactly the oldest five (indices 10..14) were lost to the cap.
    expect(received).toHaveLength(ERROR_EVENT_SINK_FLUSH_AT + ERROR_EVENT_SINK_QUEUE_LIMIT)
    for (const dropped of [10, 11, 12, 13, 14]) expect(received).not.toContain(dropped)
    expect(received.at(-1)).toBe(ERROR_EVENT_SINK_FLUSH_AT + ERROR_EVENT_SINK_QUEUE_LIMIT + 4)
  })

  it('sends at most 5 events per signature per hour and drops the rest, distinct signatures unaffected', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    const clock = spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000)
    try {
      for (let index = 0; index < 8; index += 1) enqueueErrorEvent(sinkEvent()) // one signature
      for (let index = 0; index < 3; index += 1) enqueueErrorEvent(distinctSinkEvent(index)) // another
      // Eight of the eleven were queued (5 + 3), below the batch size.
      await flushErrorEventQueue()
      await drain(control)
      const same = control.recorded.flatMap(submit => submit.events).filter(event => event.message === 'e2e sink probe')
      const distinct = control.recorded.flatMap(submit => submit.events).filter(event => event.message !== 'e2e sink probe')
      expect(same).toHaveLength(ERROR_EVENT_SINK_MAX_PER_SIGNATURE_PER_HOUR)
      expect(distinct).toHaveLength(3)
      // A new hour reopens the allowance.
      clock.mockImplementation(() => 1_700_000_000_000 + 3_601_000)
      enqueueErrorEvent(sinkEvent())
      await flushErrorEventQueue()
      await drain(control)
      const afterWindow = control.recorded.flatMap(submit => submit.events).filter(event => event.message === 'e2e sink probe')
      expect(afterWindow).toHaveLength(ERROR_EVENT_SINK_MAX_PER_SIGNATURE_PER_HOUR + 1)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('error event sink gating and failures (POO-343, CERR-03/06)', () => {
  it('sends nothing while the reporting toggle is off, and drops what was queued', async () => {
    let toggledOn = true
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control, { isReportingEnabled: () => toggledOn }))
    // While on, an event goes out.
    enqueueErrorEvent(distinctSinkEvent(1))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(1)
    // Toggle off: neither a fresh enqueue nor the flush sends anything.
    toggledOn = false
    enqueueErrorEvent(distinctSinkEvent(2))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(1)
    // Back on: the event queued (well, dropped) while off never resurrects;
    // fresh events flow again.
    toggledOn = true
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(1)
    enqueueErrorEvent(distinctSinkEvent(3))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(2)
    expect(control.recorded[1]!.events.map(event => event.message)).toEqual([distinctSinkMessage(3)])
  })

  it('never sends what the toggle-off cleared, even through the timer armed before it (CERR-03, POO-343 review P2-4, round 2 N11)', async () => {
    let toggledOn = true
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control, { isReportingEnabled: () => toggledOn }))
    // Capture the flush timer instead of waiting the real interval.
    const originalSetTimeout = globalThis.setTimeout
    let timerCallback: (() => void) | null = null
    ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
      timerCallback = fn
      return { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    try {
      // While ON: two events queue (below the batch size), their flush timer
      // is armed — nothing has left yet.
      enqueueErrorEvent(distinctSinkEvent(1))
      enqueueErrorEvent(distinctSinkEvent(2))
      expect(control.recorded).toHaveLength(0)
      expect(timerCallback).not.toBeNull()
      ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout
      // What the real toggle-off does (applyErrorReportingToggle →
      // clearErrorEventSinkQueue): the queue is dropped and the timer
      // disarmed. No explicit flush runs here — the queue's fate is decided
      // by the clear alone, so firing the timer afterwards is a meaningful
      // assertion: if the clear missed anything, the timer would send it.
      toggledOn = false
      clearErrorEventSinkQueue()
      toggledOn = true
      timerCallback!()
      await drain(control)
      expect(control.recorded).toHaveLength(0)
      // Fresh events flow again after re-enabling.
      enqueueErrorEvent(distinctSinkEvent(3))
      await flushErrorEventQueue()
      await drain(control)
      expect(control.recorded).toHaveLength(1)
      expect(control.recorded[0]!.events.map(event => event.message)).toEqual([distinctSinkMessage(3)])
    } finally {
      ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout
    }
  })

  it('mirrors only raw error/fatal events, and a message-less exception by its type (POO-343 review round 2, N9 / round 3, R1)', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    // An unknown level must not be coerced onto the mirror: `levelOf` maps
    // it to 'error' for the wire shape, but the raw level gates admission.
    enqueueErrorEvent(sinkEvent({ level: 'critical', exception: { values: [{ type: 'Error', value: 'critical probe' }] } }))
    enqueueErrorEvent(sinkEvent({ level: undefined, exception: { values: [{ type: 'Error', value: 'levelless probe' }] } }))
    // Round 3 (R1): an admitted level whose exception says nothing but its
    // type is mirrored under that type name — not silently dropped.
    enqueueErrorEvent(sinkEvent({ level: 'error', message: '', exception: { values: [{ type: 'Error', value: '' }] } }))
    enqueueErrorEvent(sinkEvent({ level: 'error', message: undefined, exception: undefined })) // no exception at all
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(1)
    expect(control.recorded[0]!.events[0]!.message).toBe('Error')
    // A real error with a message flows.
    enqueueErrorEvent(sinkEvent({ level: 'error', exception: { values: [{ type: 'Error', value: 'real error probe' }] } }))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(2)
    expect(control.recorded[1]!.events[0]!.message).toBe('real error probe')
  })

  it('mirrors a message-less exception by its type name, drops only when nothing is left (POO-343 review round 3, R1)', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    // A bare `new TypeError()`: no message, so the type name becomes the
    // mirrored message instead of a silent drop.
    enqueueErrorEvent(sinkEvent({
      message: undefined,
      exception: { values: [{ type: 'TypeError', value: '', mechanism: { type: 'onuncaughtexception' } }] },
    }))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(1)
    expect(control.recorded[0]!.events[0]!.message).toBe('TypeError')
    expect(control.recorded[0]!.events[0]!.name).toBe('TypeError')
    // A coded error with an empty message mirrors once too — the type groups
    // it and the allowlisted code still rides as its tag.
    enqueueErrorEvent(sinkEvent({
      message: '',
      exception: { values: [{ type: 'Error', value: '', stacktrace: { frames: [{ filename: '/app/dist/main.cjs', lineno: 3 }] } }] },
      tags: { error_code: 'EACCES' },
    }))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(2)
    expect(control.recorded[1]!.events[0]!.message).toBe('Error')
    expect(control.recorded[1]!.events[0]!.tags!.error_code).toBe('EACCES')
    // Neither message nor exception type: still dropped (both shapes — no
    // exception at all, and an exception without a type or value).
    enqueueErrorEvent(sinkEvent({ level: 'error', message: undefined, exception: undefined }))
    enqueueErrorEvent(sinkEvent({ level: 'error', message: '', exception: { values: [{ type: '', value: '' }] } }))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(2)
  })

  it('records one admin_url_unreadable, gives up after 60 passes, recovers on a readable config (round 2, N10)', async () => {
    const control = makeSubmitControl()
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-unreadable-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    try {
      let resolverThrows = true
      initErrorEventSink(sinkPorts(control, {
        resolveAdminUrl: () => {
          if (resolverThrows) throw new Error('config-defaults.json not found')
          return 'https://admin.example.test'
        },
        resolveAdminUrlReadonly: () => {
          if (resolverThrows) throw new Error('config-defaults.json not found')
          return 'https://admin.example.test'
        },
      }))
      enqueueErrorEvent(distinctSinkEvent(1))
      enqueueErrorEvent(distinctSinkEvent(2))
      enqueueErrorEvent(distinctSinkEvent(3))
      // 59 failed passes: the queue rides out, exactly ONE record so far.
      for (let attempt = 0; attempt < 59; attempt += 1) {
        await expect(flushErrorEventQueue()).resolves.toBeUndefined()
      }
      await settleOnly()
      expect(control.recorded).toHaveLength(0)
      let lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('admin_url_unreadable'))
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toEqual({ ts: expect.any(String), event: 'error_event_sink_failed', errorCode: 'admin_url_unreadable' })
      // The 60th pass gives up: the queue is dropped with one record.
      await expect(flushErrorEventQueue()).resolves.toBeUndefined()
      await settleOnly()
      expect(control.recorded).toHaveLength(0)
      lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('admin_url_unreadable'))
      expect(lines).toHaveLength(2)
      expect(JSON.parse(lines[1]!)).toEqual({ ts: expect.any(String), event: 'error_event_sink_failed', errorCode: 'admin_url_unreadable', droppedEvents: 3 })
      // Given up: further enqueues stay inert while the config stays
      // unreadable — no new records, no more retries.
      enqueueErrorEvent(distinctSinkEvent(4))
      await flushErrorEventQueue()
      await settleOnly()
      lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('admin_url_unreadable'))
      expect(lines).toHaveLength(2)
      // The config becomes readable: the sink re-arms and sends.
      resolverThrows = false
      enqueueErrorEvent(distinctSinkEvent(5))
      await flushErrorEventQueue()
      await drain(control)
      expect(control.recorded).toHaveLength(1)
      expect(control.recorded[0]!.events.map(event => event.message)).toEqual([distinctSinkMessage(5)])
    } finally {
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })

  it('is inert without an admin URL: nothing queued, nothing sent, nothing recorded', async () => {
    const control = makeSubmitControl()
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-inert-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    try {
      // Both read disciplines resolve to nothing: enqueue (read-only) and
      // the flush must both see "no admin URL".
      initErrorEventSink(sinkPorts(control, { resolveAdminUrl: () => undefined, resolveAdminUrlReadonly: () => undefined }))
      for (let index = 0; index < 12; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
      await flushErrorEventQueue()
      await drain(control)
      expect(control.recorded).toHaveLength(0)
      // Inert means not even a failure record was written (the log file may
      // not exist at all — nothing was ever written).
      expect(existsSync(logPath) && readFileSync(logPath, 'utf8').includes('error_event_sink_failed')).toBe(false)
    } finally {
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })

  it('drops a failed batch without retrying and records one coalesced failure (CERR-06)', async () => {
    const control = makeSubmitControl()
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-fail-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    try {
      initErrorEventSink(sinkPorts(control))
      control.failNextWith(Object.assign(new Error('refused'), { errorCode: 'rate_limited', status: 429 }))
      for (let index = 0; index < ERROR_EVENT_SINK_FLUSH_AT; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
      await drain(control)
      // The batch was dropped, not retried: one attempt, one record. The
      // lost batch rides `droppedEvents` — `suppressedCount` stays reserved
      // for the coalescer's closure records (POO-343 review P3).
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('error_event_sink_failed'))
      expect(lines).toHaveLength(1)
      const record = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(record.errorCode).toBe('rate_limited')
      expect(record.status).toBe(429)
      expect(record.droppedEvents).toBe(ERROR_EVENT_SINK_FLUSH_AT)
      expect(record).not.toHaveProperty('suppressedCount')
      // A later flush after recovery sends fresh events normally.
      enqueueErrorEvent(distinctSinkEvent(100))
      await flushErrorEventQueue()
      await drain(control)
      expect(control.recorded).toHaveLength(1)
    } finally {
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })

  it('records the 202 receipt\'s refused events as rejected, not dropped (POO-343 review P3)', async () => {
    const control = makeSubmitControl()
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-rejected-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    try {
      let receipt = { accepted: 8, rejected: 2 }
      initErrorEventSink(sinkPorts(control, {
        submitClientErrors: async () => receipt,
      }))
      for (let index = 0; index < ERROR_EVENT_SINK_FLUSH_AT; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
      await drain(control)
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('error_event_sink_failed'))
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toEqual({
        ts: expect.any(String),
        event: 'error_event_sink_failed',
        rejected: 2,
      })
      // An all-accepted receipt writes nothing.
      receipt = { accepted: 10, rejected: 0 }
      enqueueErrorEvent(distinctSinkEvent(50))
      await flushErrorEventQueue()
      await drain(control)
      const linesAfter = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('error_event_sink_failed'))
      expect(linesAfter).toHaveLength(1)
    } finally {
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })

  it('rides out a throwing admin-URL resolver: never rejects, retries lazily (POO-343 review P2-1)', async () => {
    const control = makeSubmitControl()
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-resolver-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    try {
      let resolverThrows = true
      initErrorEventSink(sinkPorts(control, {
        resolveAdminUrl: () => {
          if (resolverThrows) throw new Error('config-defaults.json not found')
          return 'https://admin.example.test'
        },
        resolveAdminUrlReadonly: () => {
          if (resolverThrows) throw new Error('config-defaults.json not found')
          return 'https://admin.example.test'
        },
      }))
      // Enqueue while the config is unreadable: the events are queued, not
      // dropped (the unreadable state is "not known yet", POO-343 review P3).
      enqueueErrorEvent(distinctSinkEvent(1))
      enqueueErrorEvent(distinctSinkEvent(2))
      await settleOnly()
      expect(control.recorded).toHaveLength(0)
      // The flush resolves lazily and never rejects — an unguarded throw used
      // to surface as an unhandled rejection that Sentry captured (and the
      // mirror mirrored) again.
      await expect(flushErrorEventQueue()).resolves.toBeUndefined()
      await settleOnly()
      expect(control.recorded).toHaveLength(0)
      // The first throw carries its own coalesced record (round 2, N10), but
      // nothing was attempted or dropped yet.
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('admin_url_unreadable'))
      expect(lines).toHaveLength(1)
      expect(readFileSync(logPath, 'utf8')).not.toContain('droppedEvents')
      // The config appears (ensureConfigDir ran): the next flush sends both
      // queued events.
      resolverThrows = false
      await flushErrorEventQueue()
      await drain(control)
      expect(control.recorded).toHaveLength(1)
      expect(control.recorded[0]!.events.map(event => event.message)).toEqual([distinctSinkMessage(1), distinctSinkMessage(2)])
    } finally {
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })

  it('never throws — not on a poisoned event, not on a throwing submit', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    const poisoned = Object.defineProperty({}, 'exception', { get() { throw new Error('unreadable event') } }) as unknown as SinkErrorEvent
    expect(() => enqueueErrorEvent(poisoned)).not.toThrow()
    // A submit that throws synchronously is swallowed by the flush.
    control.failNextWith(new Error('synchronous refusal'))
    enqueueErrorEvent(distinctSinkEvent(1))
    await expect(flushErrorEventQueue()).resolves.toBeUndefined()
    await drain(control)
    expect(control.recorded).toHaveLength(0)
  })

  it('does not enqueue info or warning level events, only error and fatal', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    enqueueErrorEvent(sinkEvent({ level: 'info', exception: { values: [{ type: 'Error', value: 'info probe' }] } }))
    enqueueErrorEvent(sinkEvent({ level: 'warning', exception: { values: [{ type: 'Error', value: 'warn probe' }] } }))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded).toHaveLength(0)
    enqueueErrorEvent(sinkEvent({ level: 'fatal', exception: { values: [{ type: 'Error', value: 'fatal probe' }] } }))
    await flushErrorEventQueue()
    await drain(control)
    expect(control.recorded[0]!.events[0]!.level).toBe('fatal')
  })

  it('refuses to queue or send in a dev (non-packaged) build (POO-343 review P3)', async () => {
    const control = makeSubmitControl()
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-dev-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    try {
      initErrorEventSink(sinkPorts(control, { isPackagedBuild: () => false }))
      for (let index = 0; index < ERROR_EVENT_SINK_FLUSH_AT + 2; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
      await drain(control)
      // Nothing queued, nothing sent, no failure record: a dev build must
      // never mirror to the bundled production admin URL.
      expect(control.recorded).toHaveLength(0)
      await flushErrorEventQueue()
      await drain(control)
      expect(control.recorded).toHaveLength(0)
      expect(existsSync(logPath) && readFileSync(logPath, 'utf8').includes('error_event_sink_failed')).toBe(false)
    } finally {
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })
})

describe('signature window cap and sweep (POO-343 review round 2, N8)', () => {
  it('caps live windows at 512, drops further new signatures, and sweeps expired ones for room', async () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    const logPath = join(mkdtempSync(join(tmpdir(), 'poo343-sink-cap-')), 'logs', 'diag.log')
    enableDiagLog({ filePath: logPath })
    const clock = spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000)
    try {
      // More distinct signatures than the cap: the first 512 open windows,
      // the rest are dropped with their record.
      for (let index = 0; index < 520; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
      expect(getSinkSignatureWindowCountForTests()).toBe(512)
      // An existing signature keeps flowing at the cap (up to its allowance).
      enqueueErrorEvent(distinctSinkEvent(0))
      expect(getSinkSignatureWindowCountForTests()).toBe(512)
      await flushErrorEventQueue()
      await drain(control)
      const received = control.recorded.flatMap(submit => submit.events.map(event => indexOfSinkMessage(event.message ?? '')))
      expect(received).toContain(0)
      for (const dropped of [513, 517, 519]) expect(received).not.toContain(dropped)
      // The drops carry their own record.
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('signature_window_cap'))
      expect(lines.length).toBeGreaterThan(0)
      const record = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(record.errorCode).toBe('signature_window_cap')
      expect(record.droppedEvents).toBe(1)
      // An hour later every window has expired; the next enqueue sweeps them
      // all and opens fresh ones instead of staying locked at the cap.
      clock.mockImplementation(() => 1_700_000_000_000 + 3_601_000)
      enqueueErrorEvent(distinctSinkEvent(600))
      expect(getSinkSignatureWindowCountForTests()).toBe(1)
    } finally {
      clock.mockRestore()
      disableDiagLog()
      rmSync(join(logPath, '..'), { recursive: true, force: true })
    }
  })

  it('keeps unexpired windows below the cap untouched', () => {
    const control = makeSubmitControl()
    initErrorEventSink(sinkPorts(control))
    const clock = spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000)
    try {
      for (let index = 0; index < 12; index += 1) enqueueErrorEvent(distinctSinkEvent(index))
      // All twelve windows are live; no sweep runs below the cap.
      expect(getSinkSignatureWindowCountForTests()).toBe(12)
    } finally {
      clock.mockRestore()
    }
  })
})

/** Let pending microtasks run without resolving anything. */
async function settleOnly(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}
