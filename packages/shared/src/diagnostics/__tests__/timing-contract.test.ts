/**
 * POO-437 — the contract-consistency test: the local turn-timing validator
 * (`normalizeTurnTimingRecord`) must agree with the SHARED contract file
 * (`packages/shared/src/admin/__fixtures__/client-timings-contract.v1.json`,
 * byte-identical with the backend's copy) field by field. The backend and the
 * client were aligned from this one file after the review found the client
 * accepting records the backend's parser refused (the whole batch silently
 * vanished); this test pins the agreement so the two sides cannot drift again.
 *
 * The fixture is read at runtime (not compiled in) so a vendor refresh of the
 * contract file alone tightens or loosens these assertions with it.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeTurnTimingRecord, TURN_TIMING_STOP_REASONS, TURN_TIMING_SESSION_KINDS, TURN_TIMING_BILLING_PROTOCOLS, TURN_TIMING_MODEL_FAMILIES } from '../diag-log.ts';
import { CLIENT_TIMINGS_MAX_PER_REQUEST } from '../timing-sink.ts';

interface ContractInteger {
  min: number;
  max: number;
  nullable: boolean;
}
interface TimingsContract {
  version: number;
  endpoint: string;
  identifierPattern: string;
  platformFormat: string;
  platformExamples: string[];
  stopReasonPattern: string;
  enums: Record<'sessionKind' | 'billing' | 'modelFamily', string[]>;
  integers: Record<string, ContractInteger>;
  batch: { minRecords: number; maxRecords: number };
}

const CONTRACT: TimingsContract = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'admin', '__fixtures__', 'client-timings-contract.v1.json'), 'utf8'),
) as TimingsContract;

/** One record that passes the validator; individual fields are overridden. */
function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    appVersion: '0.83.0',
    platform: CONTRACT.platformExamples[0]!,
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

test('the contract file is the v1 client-timings contract', () => {
  expect(CONTRACT.version).toBe(1);
  expect(CONTRACT.endpoint).toBe('POST /api/client-timings');
});

test('platform: accepts every contract example, refuses the legacy slash shape', () => {
  // The validator must enforce EXACTLY the contract's identifierPattern —
  // the review's high finding: the client validated `darwin/arm64` while the
  // backend's SAFE_IDENTIFIER_PATTERN refused it, so every record was
  // silently dropped server-side.
  expect(CONTRACT.identifierPattern).toBe('^[A-Za-z0-9._+-]{1,64}$');
  for (const example of CONTRACT.platformExamples) {
    expect(normalizeTurnTimingRecord(validRecord({ platform: example }))).not.toBeNull();
  }
  expect(normalizeTurnTimingRecord(validRecord({ platform: 'darwin/arm64' }))).toBeNull();
  // Off the `<os>-<arch>` vocabulary: empty, too long, or separator-less.
  expect(normalizeTurnTimingRecord(validRecord({ platform: '' }))).toBeNull();
  expect(normalizeTurnTimingRecord(validRecord({ platform: 'a'.repeat(65) }))).toBeNull();
  expect(normalizeTurnTimingRecord(validRecord({ platform: 'darwin arm64' }))).toBeNull();
});

test('stopReason: the closed enum, and every enum value matches the contract pattern', () => {
  expect(CONTRACT.stopReasonPattern).toBe('^[a-z_]{1,32}$');
  const pattern = new RegExp(CONTRACT.stopReasonPattern);
  // Each enum value the validator accepts must itself be a pattern-conform
  // identifier for the backend.
  for (const reason of TURN_TIMING_STOP_REASONS) {
    expect(pattern.test(reason)).toBe(true);
    expect(normalizeTurnTimingRecord(validRecord({ stopReason: reason }))).not.toBeNull();
  }
  // Anything outside the closed enum is refused even when it matches the
  // pattern — the client never invents stop reasons.
  const rejected = ['', 'END_TURN', 'end-turn', 'end turn', 'x'.repeat(33), '1st', 'finished_normally'];
  for (const reason of rejected) {
    expect(normalizeTurnTimingRecord(validRecord({ stopReason: reason }))).toBeNull();
  }
});

test('the three enums match the contract value sets exactly', () => {
  const vocabularyOf = (values: readonly string[]): string[] => [...values];
  expect(vocabularyOf(TURN_TIMING_SESSION_KINDS)).toEqual(CONTRACT.enums.sessionKind);
  expect(vocabularyOf(TURN_TIMING_BILLING_PROTOCOLS)).toEqual(CONTRACT.enums.billing);
  expect(vocabularyOf(TURN_TIMING_MODEL_FAMILIES)).toEqual(CONTRACT.enums.modelFamily);
  for (const [field, values] of Object.entries(CONTRACT.enums) as Array<[keyof typeof CONTRACT.enums, string[]]>) {
    for (const value of values) {
      expect(normalizeTurnTimingRecord(validRecord({ [field]: value }))).not.toBeNull();
    }
    expect(normalizeTurnTimingRecord(validRecord({ [field]: 'not_in_contract' }))).toBeNull();
  }
});

test('every integer field follows the contract bounds: min and max pass, everything around them fails', () => {
  for (const [field, spec] of Object.entries(CONTRACT.integers) as Array<[string, ContractInteger]>) {
    const base = validRecord();
    expect(normalizeTurnTimingRecord({ ...base, [field]: spec.min })).not.toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, [field]: spec.max })).not.toBeNull();
    // Past the upper bound the backend refuses the record — so must we,
    // BEFORE it burns any of the hourly budget.
    expect(normalizeTurnTimingRecord({ ...base, [field]: spec.max + 1 })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, [field]: -1 })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, [field]: 1.5 })).toBeNull();
    expect(normalizeTurnTimingRecord({ ...base, [field]: Number.NaN })).toBeNull();
    // `null` passes exactly when the contract declares the field nullable —
    // "not reached" is honest data, a null totalMs is not.
    if (spec.nullable) {
      expect(normalizeTurnTimingRecord({ ...base, [field]: null })).not.toBeNull();
    } else {
      expect(normalizeTurnTimingRecord({ ...base, [field]: null })).toBeNull();
    }
  }
});

test('the nullable fields are exactly the four phase durations; totalMs is never null', () => {
  const nullableFields = Object.entries(CONTRACT.integers)
    .filter(([, spec]) => spec.nullable)
    .map(([field]) => field)
    .sort();
  expect(nullableFields).toEqual([
    'agentReadyToChatStartingMs',
    'chatStartingToFirstActivityMs',
    'chatStartingToFirstTextMs',
    'sendToAgentReadyMs',
  ]);
  expect(normalizeTurnTimingRecord(validRecord({ totalMs: null }))).toBeNull();
});

test('a record with all four phases null (nothing reached) still passes', () => {
  const record = validRecord({
    sendToAgentReadyMs: null,
    agentReadyToChatStartingMs: null,
    chatStartingToFirstActivityMs: null,
    chatStartingToFirstTextMs: null,
  });
  expect(normalizeTurnTimingRecord(record)).not.toBeNull();
});

test('the batch bounds match the contract: one request carries 1..50 records', () => {
  expect(CONTRACT.batch).toEqual({ minRecords: 1, maxRecords: 50 });
  // The sink's per-request cap must equal the contract's maxRecords literal.
  expect(CLIENT_TIMINGS_MAX_PER_REQUEST).toBe(CONTRACT.batch.maxRecords);
  expect(CLIENT_TIMINGS_MAX_PER_REQUEST).toBe(50);
});
