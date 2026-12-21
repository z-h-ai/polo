/**
 * POO-437 — the client-timing upload sink: switch gate, field whitelist at
 * the record boundary, hourly and queue caps, 404 backoff, no-retry failures
 * and the exact one-record-per-turn wire shape.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_TIMINGS_FLUSH_AT,
  CLIENT_TIMINGS_FLUSH_INTERVAL_MS,
  CLIENT_TIMINGS_MAX_PER_HOUR,
  CLIENT_TIMINGS_MAX_PER_REQUEST,
  CLIENT_TIMINGS_NOT_FOUND_BACKOFF_MS,
  CLIENT_TIMINGS_QUEUE_LIMIT,
  enqueueTimingEvent,
  flushTimingQueue,
  getTimingHourlyCountForTests,
  getTimingQueueLengthForTests,
  initTimingSink,
  recordTurnTiming,
  resetTimingSinkForTests,
} from '../timing-sink.ts';
import { disableDiagLog, enableDiagLog, normalizeTurnTimingRecord, onDiagEvent, type DiagLogRecord } from '../diag-log.ts';

let tempDir: string;
let originalConfigDir: string | undefined;
let unsubscribeDiagListener: (() => void) | undefined;
/** Records the sink submitted, in order; entries are the wire batches. */
let submitted: Array<Array<Record<string, unknown>>>;
/** When non-null, the submit port rejects with this value instead. */
let submitRejection: unknown | null = null;
/** When true, the submit port pins in flight until `releaseFlush()` runs. */
let pinFlush = false;
let releaseFlush: (() => void) | undefined;
let resolveAdminUrl: () => string | undefined | null = () => 'https://admin.example.invalid';
let isReportingEnabled = () => true;
let nowMs = 1_700_000_000_000;
/** Every record actually written to the local diag log (listener view). */
let writtenDiagRecords: DiagLogRecord[];

/** One valid turn-timing record, overridable per test. */
function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    appVersion: '0.83.0',
    platform: 'darwin-arm64',
    sessionKind: 'desktop',
    billing: 'v2',
    newSession: false,
    modelFamily: 'deepseek',
    stopReason: 'end_turn',
    sendToAgentReadyMs: 120,
    agentReadyToChatStartingMs: 80,
    chatStartingToFirstActivityMs: 610,
    chatStartingToFirstTextMs: 1400,
    totalMs: 5200,
    steps: 3,
    retries: 0,
    httpErrors: 0,
    ...overrides,
  };
}

async function drainMicrotasks(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'polo-timing-sink-'));
  originalConfigDir = process.env.POLO_AI_CONFIG_DIR;
  process.env.POLO_AI_CONFIG_DIR = tempDir;
  submitted = [];
  submitRejection = null;
  pinFlush = false;
  releaseFlush = undefined;
  resolveAdminUrl = () => 'https://admin.example.invalid';
  isReportingEnabled = () => true;
  nowMs = 1_700_000_000_000;
  writtenDiagRecords = [];
  enableDiagLog({ filePath: join(tempDir, 'logs', 'diag.log') });
  unsubscribeDiagListener = onDiagEvent(record => writtenDiagRecords.push(record));
  initTimingSink({
    isReportingEnabled: () => isReportingEnabled(),
    resolveAdminUrl: () => resolveAdminUrl(),
    isPackagedBuild: () => true,
    now: () => nowMs,
    async submitClientTimings(adminUrl, records) {
      if (pinFlush) {
        await new Promise<void>(resolve => { releaseFlush = resolve });
      }
      if (submitRejection !== null) throw submitRejection;
      submitted.push([...records] as unknown as Array<Record<string, unknown>>);
      return { accepted: records.length, rejected: 0 };
    },
  });
});

afterEach(() => {
  unsubscribeDiagListener?.();
  unsubscribeDiagListener = undefined;
  if (originalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = originalConfigDir;
  resetTimingSinkForTests();
  disableDiagLog();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('POO-437 recordTurnTiming — the switch gate and the field whitelist', () => {
  it('records and queues a valid record: exactly one diag record, exactly one queued wire record', async () => {
    recordTurnTiming(validRecord());
    await flushTimingQueue();

    expect(writtenDiagRecords).toHaveLength(1);
    expect(writtenDiagRecords[0]!.event).toBe('turn_timing');
    expect(Object.keys(writtenDiagRecords[0]!).filter(key => key !== 'ts').sort()).toEqual([
      'appVersion', 'agentReadyToChatStartingMs', 'billing', 'chatStartingToFirstActivityMs',
      'chatStartingToFirstTextMs', 'event', 'httpErrors', 'modelFamily', 'newSession', 'platform',
      'retries', 'sendToAgentReadyMs', 'sessionKind', 'steps', 'stopReason', 'totalMs', 'v',
    ].sort());
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toHaveLength(1);
    // The wire record is numbers and enums only: every field is a number,
    // boolean or one of the bounded enum/identifier strings.
    for (const [key, value] of Object.entries(submitted[0]![0]!)) {
      if (['appVersion', 'platform', 'sessionKind', 'billing', 'modelFamily', 'stopReason'].includes(key)) {
        expect(typeof value === 'string' && value.length <= 32).toBe(true);
      } else if (key === 'newSession' || key === 'v') {
        expect(['boolean', 'number']).toContain(typeof value);
      } else {
        expect(typeof value).toBe('number');
        expect(Number.isInteger(value)).toBe(true);
        expect(value as number).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('with the switch off, nothing is recorded and nothing is sent', async () => {
    isReportingEnabled = () => false;
    recordTurnTiming(validRecord());
    await flushTimingQueue();

    expect(writtenDiagRecords).toHaveLength(0);
    expect(submitted).toHaveLength(0);
    expect(getTimingQueueLengthForTests()).toBe(0);
  });

  it('a switch turned off between record and flush drops the queue instead of sending', async () => {
    for (let index = 0; index < 5; index += 1) {
      recordTurnTiming(validRecord({ totalMs: 100 + index }));
    }
    expect(getTimingQueueLengthForTests()).toBe(5);
    isReportingEnabled = () => false;
    await flushTimingQueue();

    expect(submitted).toHaveLength(0);
    expect(getTimingQueueLengthForTests()).toBe(0);
  });

  it('discards the whole record when any field is invalid — nothing written, nothing sent', async () => {
    recordTurnTiming(validRecord({ chatStartingToFirstTextMs: -1 }));
    recordTurnTiming(validRecord({ stopReason: 'user_walked_away' }));
    recordTurnTiming(validRecord({ extraField: 'free text rides along?' }));
    recordTurnTiming(validRecord({ appVersion: '0.83.0-beta with prose and /Users/alice/notes.md' }));
    recordTurnTiming(null);
    recordTurnTiming('turn_timing');
    await flushTimingQueue();

    expect(writtenDiagRecords).toHaveLength(0);
    expect(submitted).toHaveLength(0);
    expect(getTimingQueueLengthForTests()).toBe(0);
  });

  it('keeps the local diag record flowing when the upload channel was never initialized', () => {
    // No initTimingSink call: the desktop wiring skipped it (e.g. no build-time
    // ingest URL). The local log still gets the record; nothing is queued.
    resetTimingSinkForTests(false, {
      isReportingEnabled: () => isReportingEnabled(),
      now: () => nowMs,
    });
    recordTurnTiming(validRecord());

    expect(writtenDiagRecords).toHaveLength(1);
    expect(getTimingQueueLengthForTests()).toBe(0);
    expect(submitted).toHaveLength(0);
  });
});

describe('POO-437 enqueueTimingEvent — caps', () => {
  // The four budget constants are asserted against WRITTEN LITERALS on
  // purpose (review: a constant re-defined next to the assertion proves
  // nothing — the literals are the contract). This one test additionally
  // pins the exported constants themselves to those literals, so an export
  // can never silently drift either.
  it('the exported budget constants equal the documented literals', () => {
    expect(CLIENT_TIMINGS_MAX_PER_HOUR).toBe(120);
    expect(CLIENT_TIMINGS_QUEUE_LIMIT).toBe(50);
    expect(CLIENT_TIMINGS_NOT_FOUND_BACKOFF_MS).toBe(60 * 60 * 1000);
    expect(CLIENT_TIMINGS_FLUSH_INTERVAL_MS).toBe(10_000);
    expect(CLIENT_TIMINGS_MAX_PER_REQUEST).toBe(50);
    expect(CLIENT_TIMINGS_FLUSH_AT).toBe(10);
  });
  it('drops records beyond 120 per device per hour, and opens a fresh window after it', async () => {
    for (let index = 0; index < 120; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: index }) as never);
    }
    expect(getTimingHourlyCountForTests()).toBe(120);
    enqueueTimingEvent(validRecord({ totalMs: 999 }) as never);
    expect(getTimingHourlyCountForTests()).toBe(120);

    await drainMicrotasks();
    await flushTimingQueue();
    await drainMicrotasks();
    const totalSubmitted = submitted.reduce((sum, batch) => sum + batch.length, 0);
    expect(totalSubmitted).toBeLessThanOrEqual(120);

    // One millisecond past the hour, a fresh window admits records again.
    nowMs += 60 * 60 * 1000 + 1;
    enqueueTimingEvent(validRecord({ totalMs: 42 }) as never);
    expect(getTimingHourlyCountForTests()).toBe(1);
    await flushTimingQueue();
    await drainMicrotasks();
    const flattened = submitted.flat() as Array<Record<string, unknown>>;
    expect(flattened.some(record => record.totalMs === 42)).toBe(true);
  });

  it('caps the queue at 50, dropping the oldest, while a flush is in flight', async () => {
    // The first submit pins in flight; the queue fills behind it.
    pinFlush = true;
    recordTurnTiming(validRecord({ totalMs: 0 }));
    const flush = flushTimingQueue();
    await drainMicrotasks();
    for (let index = 0; index < 50 + 10; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: index }) as never);
    }
    expect(getTimingQueueLengthForTests()).toBe(50);
    // Release the pin: the in-flight flush drains the surviving tail.
    pinFlush = false;
    releaseFlush?.();
    await flush;
    await flushTimingQueue();
    await drainMicrotasks();
    const totalSubmitted = submitted.reduce((sum, batch) => sum + batch.length, 0);
    // First batch + the surviving 50; the overflow-oldest were shifted off.
    expect(totalSubmitted).toBeLessThanOrEqual(1 + 50);
  });

  it('a record over the contract bounds is dropped BEFORE it consumes the hourly budget', async () => {
    // steps 1001 is past the contract max (1000): the record must be refused
    // at the queue boundary and must not burn any of the 120/hour budget.
    enqueueTimingEvent(validRecord({ steps: 1001 }) as never);
    expect(getTimingQueueLengthForTests()).toBe(0);
    expect(getTimingHourlyCountForTests()).toBe(0);
    enqueueTimingEvent(validRecord({ httpErrors: 51 }) as never);
    enqueueTimingEvent(validRecord({ totalMs: 86_400_001 }) as never);
    expect(getTimingQueueLengthForTests()).toBe(0);
    expect(getTimingHourlyCountForTests()).toBe(0);
    // The boundary values themselves are admitted.
    enqueueTimingEvent(validRecord({ steps: 1000, httpErrors: 50, totalMs: 86_400_000 }) as never);
    expect(getTimingQueueLengthForTests()).toBe(1);
    expect(getTimingHourlyCountForTests()).toBe(1);
  });

  it('re-validates at the queue boundary: a record that was mutated after validation never queues', async () => {
    // The record was valid when recorded but arrives at the queue corrupt
    // (a caller bypassing `recordTurnTiming`): the boundary check alone must
    // refuse it.
    const record = validRecord();
    expect(normalizeTurnTimingRecord(record)).not.toBeNull();
    enqueueTimingEvent({ ...record, steps: 'three' } as never);
    enqueueTimingEvent({ ...record, platform: 'darwin/arm64' } as never);
    expect(getTimingQueueLengthForTests()).toBe(0);
    expect(getTimingHourlyCountForTests()).toBe(0);
  });

  it('a dev (non-packaged) build never queues — the enqueue gate', async () => {
    initTimingSink({
      isReportingEnabled: () => true,
      resolveAdminUrl: () => 'https://admin.example.invalid',
      isPackagedBuild: () => false,
      now: () => nowMs,
      async submitClientTimings(_adminUrl, records) {
        submitted.push([...records] as unknown as Array<Record<string, unknown>>);
        return { accepted: records.length, rejected: 0 };
      },
    });
    recordTurnTiming(validRecord());
    enqueueTimingEvent(validRecord() as never);
    expect(getTimingQueueLengthForTests()).toBe(0);
    await flushTimingQueue();
    expect(submitted).toHaveLength(0);
    // The local diag record still flowed (only the upload channel is gated).
    expect(writtenDiagRecords).toHaveLength(1);
  });

  it('the queue gate itself re-checks the switch: a record enqueued before toggle-off never sends', async () => {
    // Enqueue while ON, then flip OFF: the queue gate must refuse the record.
    enqueueTimingEvent(validRecord() as never);
    expect(getTimingQueueLengthForTests()).toBe(1);
    isReportingEnabled = () => false;
    enqueueTimingEvent(validRecord({ totalMs: 2 }) as never);
    expect(getTimingQueueLengthForTests()).toBe(1);
    await flushTimingQueue();
    expect(submitted).toHaveLength(0);
    expect(getTimingQueueLengthForTests()).toBe(0);
  });

  it('flushes as soon as the queue reaches 10 records, without waiting for the timer', async () => {
    for (let index = 0; index < 10; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: index }) as never);
    }
    // The 10th record itself triggers the flush — no manual flush call.
    await drainMicrotasks();
    await drainMicrotasks();
    expect(submitted.length).toBeGreaterThanOrEqual(1);
    expect(submitted[0]).toHaveLength(10);
    expect(submitted[0]![0]!.totalMs).toBe(0);
    expect(submitted[0]![9]!.totalMs).toBe(9);
  });

  it('arms exactly one 10000 ms flush timer for a queued record, with no stacked timers', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const armed: Array<{ delay: number; run: () => void }> = [];
    // Intercept ONLY the sink's 10 s arm path; every other timer (including
    // this test driver's own drains) passes through to the real clock.
    globalThis.setTimeout = ((fn: () => void, delay?: number, ...rest: unknown[]) => {
      if (delay === 10_000) {
        armed.push({ delay, run: fn });
        return realSetTimeout(() => {}, 60_000) as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn as never, delay as never, ...rest as never) as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      enqueueTimingEvent(validRecord() as never);
      enqueueTimingEvent(validRecord({ totalMs: 1 }) as never);
      expect(armed).toHaveLength(1);
      expect(armed[0]!.delay).toBe(10_000);
      // The timer's callback flushes the queue.
      armed[0]!.run();
      await drainMicrotasks();
      await drainMicrotasks();
      expect(submitted.length).toBeGreaterThanOrEqual(1);
      expect(getTimingQueueLengthForTests()).toBe(0);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});

describe('POO-437 flushTimingQueue — endpoint failures', () => {
  it('a 404 backs off one hour: the whole queue is dropped, nothing is queued meanwhile, no error surfaced', async () => {
    // The first batch must be IN FLIGHT when the 404 answers, with records
    // still queued behind it — only then is "drop everything queued" an
    // observable act (the in-flight batch itself was already spliced out).
    submitRejection = { status: 404, errorCode: 'NOT_FOUND' };
    pinFlush = true;
    recordTurnTiming(validRecord({ totalMs: 5 }));
    const flush = flushTimingQueue();
    await drainMicrotasks();
    enqueueTimingEvent(validRecord({ totalMs: 6 }) as never);
    enqueueTimingEvent(validRecord({ totalMs: 7 }) as never);
    expect(getTimingQueueLengthForTests()).toBe(2);
    pinFlush = false;
    releaseFlush?.();
    await expect(flush).resolves.toBeUndefined();
    // The 404 dropped EVERYTHING queued — the queue is verifiably empty, not
    // merely "nothing was submitted".
    expect(getTimingQueueLengthForTests()).toBe(0);
    expect(submitted).toHaveLength(0);

    // During the backoff (even 1 ms before the hour is up) nothing is queued
    // and nothing is sent.
    nowMs += 60 * 60 * 1000 - 1;
    recordTurnTiming(validRecord());
    expect(getTimingQueueLengthForTests()).toBe(0);
    await flushTimingQueue();
    expect(submitted).toHaveLength(0);

    // One hour later (and with the endpoint answering normally) the sink
    // flows again.
    submitRejection = null;
    nowMs += 1;
    recordTurnTiming(validRecord({ totalMs: 77 }));
    expect(getTimingQueueLengthForTests()).toBe(1);
    await flushTimingQueue();
    await drainMicrotasks();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]![0]!.totalMs).toBe(77);
  });

  it('a network failure drops the batch once and never retries', async () => {
    submitRejection = new Error('fetch failed');
    recordTurnTiming(validRecord());
    await flushTimingQueue();
    await flushTimingQueue();
    await flushTimingQueue();

    expect(submitted).toHaveLength(0);
    // The failed batch is gone: no re-queue, no retry, nothing to send.
    expect(getTimingQueueLengthForTests()).toBe(0);
  });

  it('an inert admin URL drops the batch silently and never throws', async () => {
    resolveAdminUrl = () => undefined;
    recordTurnTiming(validRecord());
    await expect(flushTimingQueue()).resolves.toBeUndefined();
    expect(submitted).toHaveLength(0);
    expect(getTimingQueueLengthForTests()).toBe(0);
  });

  it('a rejected receipt still resolves — the refused records are dropped, not retried', async () => {
    initTimingSink({
      isReportingEnabled: () => true,
      resolveAdminUrl: () => 'https://admin.example.invalid',
      isPackagedBuild: () => true,
      now: () => nowMs,
      async submitClientTimings(_adminUrl, records) {
        submitted.push([...records] as unknown as Array<Record<string, unknown>>);
        return { accepted: 0, rejected: records.length };
      },
    });
    recordTurnTiming(validRecord());
    await expect(flushTimingQueue()).resolves.toBeUndefined();
    expect(submitted).toHaveLength(1);
  });

  it('a 202 with rejected > 0 writes one counts-only local diag record (contract drift is visible)', async () => {
    initTimingSink({
      isReportingEnabled: () => true,
      resolveAdminUrl: () => 'https://admin.example.invalid',
      isPackagedBuild: () => true,
      now: () => nowMs,
      async submitClientTimings(_adminUrl, records) {
        submitted.push([...records] as unknown as Array<Record<string, unknown>>);
        return { accepted: 1, rejected: 2 };
      },
    });
    recordTurnTiming(validRecord({ totalMs: 1 }));
    recordTurnTiming(validRecord({ totalMs: 2 }));
    recordTurnTiming(validRecord({ totalMs: 3 }));
    await flushTimingQueue();
    await drainMicrotasks();

    expect(submitted[0]).toHaveLength(3);
    const rejectedRecords = writtenDiagRecords.filter(record => record.event === 'timing_upload_rejected');
    expect(rejectedRecords).toHaveLength(1);
    expect(rejectedRecords[0]!.accepted).toBe(1);
    expect(rejectedRecords[0]!.rejected).toBe(2);
    // Counts only — no record content rides along.
    expect(Object.keys(rejectedRecords[0]!).filter(key => key !== 'ts').sort()).toEqual(['accepted', 'event', 'rejected']);
  });

  it('a fully accepted 202 writes no timing_upload_rejected record', async () => {
    recordTurnTiming(validRecord());
    await flushTimingQueue();
    await drainMicrotasks();
    expect(submitted).toHaveLength(1);
    expect(writtenDiagRecords.some(record => record.event === 'timing_upload_rejected')).toBe(false);
  });

  it('the per-batch gate re-checks the switch mid-flush: batches after the flip are dropped, not sent', async () => {
    // The first batch (10 records) goes out while ON; the switch flips while
    // the multi-batch flush is still in flight; the remaining batch (45
    // records — two real batches at the 50-cap request size) must be cleared,
    // never sent.
    let submitCalls = 0;
    initTimingSink({
      isReportingEnabled: () => isReportingEnabled(),
      resolveAdminUrl: () => 'https://admin.example.invalid',
      isPackagedBuild: () => true,
      now: () => nowMs,
      async submitClientTimings(_adminUrl, records) {
        submitCalls += 1;
        submitted.push([...records] as unknown as Array<Record<string, unknown>>);
        if (pinFlush) {
          await new Promise<void>(resolve => { releaseFlush = resolve });
        }
        // Flip the switch while the flush loop is between batches.
        if (submitCalls === 1) isReportingEnabled = () => false;
        return { accepted: records.length, rejected: 0 };
      },
    });
    pinFlush = true;
    for (let index = 0; index < 10; index += 1) {
      recordTurnTiming(validRecord({ totalMs: index }));
    }
    await drainMicrotasks();
    // The flush is pinned inside the first submit; pile the rest behind it.
    expect(submitCalls).toBe(1);
    for (let index = 0; index < 45; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: 100 + index }) as never);
    }
    expect(getTimingQueueLengthForTests()).toBe(45);
    pinFlush = false;
    releaseFlush?.();
    await drainMicrotasks();
    await drainMicrotasks();

    // Exactly one batch left the machine; the rest was dropped at the
    // per-batch gate after the flip.
    expect(submitCalls).toBe(1);
    expect(submitted[0]).toHaveLength(10);
    expect(getTimingQueueLengthForTests()).toBe(0);
  });
});
