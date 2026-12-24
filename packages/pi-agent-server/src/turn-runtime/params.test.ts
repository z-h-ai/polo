import { beforeEach, afterEach, describe, expect, it } from 'bun:test';
import { PLAN_LIMITS, TURN_RUNTIME, resolveTurnRuntimeParams } from './params.ts';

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

  it('POO-481: planVerifyTimeoutMs is a params-vocabulary key (env-overridable, default 300s per plan §5)', () => {
    expect(TURN_RUNTIME.planVerifyTimeoutMs).toBe(300_000);
    process.env[ENV_KEY] = JSON.stringify({ planVerifyTimeoutMs: 1500 });
    expect(resolveTurnRuntimeParams().planVerifyTimeoutMs).toBe(1500);
    delete process.env[ENV_KEY];
    expect(resolveTurnRuntimeParams().planVerifyTimeoutMs).toBe(300_000);
  });

  it('POO-481: PLAN_LIMITS pins the plan counting contract (plan §2/§4 U1)', () => {
    expect(PLAN_LIMITS.maxItems).toBe(50);
    expect(PLAN_LIMITS.noProgressRounds).toBe(2);
    expect(PLAN_LIMITS.verifyFailures).toBe(2);
    expect(PLAN_LIMITS.trace).toBe(40);
    expect(PLAN_LIMITS.facts).toBe(40);
  });
});
