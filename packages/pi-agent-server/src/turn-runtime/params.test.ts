import { beforeEach, afterEach, describe, expect, it } from 'bun:test';
import { TURN_RUNTIME, resolveTurnRuntimeParams } from './params.ts';

/**
 * POO-479 unit 3 (review I4) — the POLO_TURN_RUNTIME_PARAMS test seam: the
 * shipped defaults are the single source of truth, the env override merges
 * only known positive finite numbers, everything else falls back cleanly.
 */

const ENV_KEY = 'POLO_TURN_RUNTIME_PARAMS';
let saved: string | undefined;

beforeEach(() => {
  saved = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
});

afterEach(() => {
  if (saved === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = saved;
});

describe('resolveTurnRuntimeParams', () => {
  it('without the env var the shipped defaults win', () => {
    expect(resolveTurnRuntimeParams()).toEqual({ ...TURN_RUNTIME });
    expect(TURN_RUNTIME.firstEventTimeoutMs).toBe(30_000);
    expect(TURN_RUNTIME.streamIdleTimeoutMs).toBe(600_000);
    expect(TURN_RUNTIME.compactResendStartTimeoutMs).toBe(10_000);
    expect(TURN_RUNTIME.drainDeadlineMs).toBe(10_000);
    expect(TURN_RUNTIME.compactionDeadlineMs).toBe(300_000);
  });

  it('overrides merge per key; unspecified keys keep their defaults', () => {
    process.env[ENV_KEY] = JSON.stringify({ firstEventTimeoutMs: 2500 });
    const params = resolveTurnRuntimeParams();
    expect(params.firstEventTimeoutMs).toBe(2500);
    expect(params.streamIdleTimeoutMs).toBe(TURN_RUNTIME.streamIdleTimeoutMs);
    expect(params.compactionDeadlineMs).toBe(TURN_RUNTIME.compactionDeadlineMs);
  });

  it('unknown keys, non-positive, non-finite and non-number values are ignored', () => {
    process.env[ENV_KEY] = JSON.stringify({
      firstEventTimeoutMs: 1234,
      notAConstant: 5000,
      streamIdleTimeoutMs: 0,
      drainDeadlineMs: -5,
      compactResendStartTimeoutMs: Number.POSITIVE_INFINITY,
      compactionDeadlineMs: '300000',
    });
    const params = resolveTurnRuntimeParams();
    expect(params.firstEventTimeoutMs).toBe(1234); // the one valid override
    expect(params.notAConstant).toBeUndefined(); // vocabulary stays closed
    expect(params.streamIdleTimeoutMs).toBe(TURN_RUNTIME.streamIdleTimeoutMs);
    expect(params.drainDeadlineMs).toBe(TURN_RUNTIME.drainDeadlineMs);
    expect(params.compactResendStartTimeoutMs).toBe(TURN_RUNTIME.compactResendStartTimeoutMs);
    expect(params.compactionDeadlineMs).toBe(TURN_RUNTIME.compactionDeadlineMs);
  });

  it('invalid JSON falls back to the defaults instead of throwing', () => {
    process.env[ENV_KEY] = '{not json';
    expect(resolveTurnRuntimeParams()).toEqual({ ...TURN_RUNTIME });
  });
});
