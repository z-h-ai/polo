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
} from '../error-event-sink.ts';
import { disableDiagLog, enableDiagLog, onDiagEvent, type DiagLogRecord } from '../diag-log.ts';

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
    platform: 'darwin/arm64',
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
  it('drops records beyond 120 per device per hour, and opens a fresh window after it', async () => {
    for (let index = 0; index < CLIENT_TIMINGS_MAX_PER_HOUR; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: index }) as never);
    }
    expect(getTimingHourlyCountForTests()).toBe(CLIENT_TIMINGS_MAX_PER_HOUR);
    enqueueTimingEvent(validRecord({ totalMs: 999 }) as never);
    expect(getTimingHourlyCountForTests()).toBe(CLIENT_TIMINGS_MAX_PER_HOUR);

    await drainMicrotasks();
    await flushTimingQueue();
    await drainMicrotasks();
    const totalSubmitted = submitted.reduce((sum, batch) => sum + batch.length, 0);
    expect(totalSubmitted).toBeLessThanOrEqual(CLIENT_TIMINGS_MAX_PER_HOUR);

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
    for (let index = 0; index < CLIENT_TIMINGS_QUEUE_LIMIT + 10; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: index }) as never);
    }
    expect(getTimingQueueLengthForTests()).toBeLessThanOrEqual(CLIENT_TIMINGS_QUEUE_LIMIT);
    expect(getTimingQueueLengthForTests()).toBeGreaterThan(0);
    // Release the pin: the in-flight flush drains the surviving tail.
    pinFlush = false;
    releaseFlush?.();
    await flush;
    await flushTimingQueue();
    await drainMicrotasks();
    const totalSubmitted = submitted.reduce((sum, batch) => sum + batch.length, 0);
    // First batch + the surviving tail; the overflow-oldest were shifted off.
    expect(totalSubmitted).toBeLessThanOrEqual(1 + CLIENT_TIMINGS_QUEUE_LIMIT);
  });

  it('batches at most 50 records per request', async () => {
    for (let index = 0; index < CLIENT_TIMINGS_FLUSH_AT + 5; index += 1) {
      enqueueTimingEvent(validRecord({ totalMs: index }) as never);
    }
    await flushTimingQueue();
    await drainMicrotasks();
    expect(submitted.length).toBeGreaterThanOrEqual(1);
    for (const batch of submitted) {
      expect(batch.length).toBeLessThanOrEqual(CLIENT_TIMINGS_MAX_PER_REQUEST);
      expect(batch.length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('POO-437 flushTimingQueue — endpoint failures', () => {
  it('a 404 backs off for one hour: queue dropped, nothing queued meanwhile, no error surfaced', async () => {
    submitRejection = { status: 404, errorCode: 'NOT_FOUND' };
    recordTurnTiming(validRecord());
    await expect(flushTimingQueue()).resolves.toBeUndefined();
    expect(submitted).toHaveLength(0);
    expect(getTimingQueueLengthForTests()).toBe(0);

    // During the backoff nothing is queued and nothing is sent.
    recordTurnTiming(validRecord());
    expect(getTimingQueueLengthForTests()).toBe(0);
    await flushTimingQueue();
    expect(submitted).toHaveLength(0);

    // One hour later (and with the endpoint answering normally) the sink
    // flows again.
    submitRejection = null;
    nowMs += CLIENT_TIMINGS_NOT_FOUND_BACKOFF_MS + 1;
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
});
