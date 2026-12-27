/**
 * POO-568 A1 — compaction-envelope wiring (structural, source-level).
 *
 * The worker's envelope branch lives inside session-server.ts, which runs
 * main() at module load and cannot be imported by a test (same constraint as
 * system-permission-hint-wiring.test.ts — the repo's established pattern).
 * The behavioural pieces are covered where they ARE importable:
 *  - handleLargeResponse without a summarize callback → preview+path message
 *    (shared/src/utils/__tests__/large-response.test.ts);
 *  - appendCompactionEvent entry writing (turn-runtime/compaction.test.ts).
 * This file asserts the wiring decisions structurally.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..', '..');
const SESSION_SERVER_SOURCE = readFileSync(
  join(ROOT, 'packages', 'pi-agent-server', 'src', 'session-server.ts'),
  'utf-8',
);
const MCP_POOL_SOURCE = readFileSync(
  join(ROOT, 'packages', 'shared', 'src', 'mcp', 'mcp-pool.ts'),
  'utf-8',
);
const API_TOOLS_SOURCE = readFileSync(
  join(ROOT, 'packages', 'shared', 'src', 'sources', 'api-tools.ts'),
  'utf-8',
);

/** Strip line comments so comment prose can't be mistaken for code tokens. */
function stripComments(source: string): string {
  return source
    .split('\n')
    .map(line => {
      const index = line.indexOf('//');
      return index >= 0 ? line.slice(0, index) : line;
    })
    .join('\n');
}

describe('session-server envelope branch (POO-568 A1)', () => {
  const body = stripComments(SESSION_SERVER_SOURCE);

  it('the envelope mode gates on the engineering flag, the RUNTIME operational switch and a non-empty sessionPath', () => {
    expect(body).toContain(
      'TURN_RUNTIME_FLAGS.compactionAutomation',
    );
    // P1-3: the operational switch is the RUNTIME value (refreshed per
    // prompt), not the init snapshot.
    expect(body).toContain('runtimeCompactionAutomation');
    // P1-4: an empty sessionPath would save the envelope to a relative path.
    expect(body).toContain('!!initConfig.sessionPath');
  });

  it('switch ON: no summarize callback is passed (preview+path, no mini call)', () => {
    // The conditional spread omits summarize in envelope mode; the ONLY
    // unconditional summarize wiring would fail the off-path assertion below.
    expect(body).toContain('...(envelopeMode ? {} : { summarize: runMiniCompletion })');
  });

  it('switch ON: the poloEnvelope marker carries path/bytes/estTokens/toolName', () => {
    expect(body).toContain('path: largeResult.filePath');
    expect(body).toContain('bytes: Buffer.byteLength(resultText');
    expect(body).toContain('estTokens: estimateTokensDensityAware(resultText)');
    expect(body).toContain('toolName: sdkToolName');
    // The marker rides on the RETURNED details (protocol data, unchanged).
    expect(body).toContain('details: { ...baseDetails, poloEnvelope }');
  });

  it('switch ON: the envelope save lands in the session jsonl', () => {
    expect(body).toContain("appendCompactionEvent(piSession, { kind: 'envelope', ...poloEnvelope })");
    // Marker + event only when the file actually landed.
    expect(body).toContain('if (envelopeMode && largeResult.filePath)');
  });

  it('switch OFF: byte-identical legacy path (summarize + untouched details)', () => {
    const envelopeReturn = body.indexOf('details: { ...baseDetails, poloEnvelope }');
    expect(envelopeReturn).toBeGreaterThanOrEqual(0);
    const legacyReturn = body.indexOf(
      'content: [{ type: \'text\', text: largeResult.message }],\n            details: result.details,',
    );
    expect(legacyReturn).toBeGreaterThanOrEqual(0);
  });

  it('the worker does NOT import config/storage (single-file bundle contract)', () => {
    expect(body).not.toContain("from '../../shared/src/config/storage.ts'");
  });
});

describe('main-process envelope summary skip (POO-568 A1)', () => {
  it('mcp-pool passes the callback as-is and resolves the switch lazily in the large branch (P2-1)', () => {
    const source = stripComments(MCP_POOL_SOURCE);
    expect(source).toContain('summarize: this.summarizeCallback');
    expect(source).toContain('envelopeMode: () => isCompactionAutomationActive()');
    expect(source).toContain("import { isCompactionAutomationActive } from '../config/storage.ts'");
    // No eager per-call switch read left in the call options.
    expect(source).not.toContain('summarize: isCompactionAutomationActive()');
  });

  it('api-tools passes the callback as-is and resolves the switch lazily in the large branch (P2-1)', () => {
    const source = stripComments(API_TOOLS_SOURCE);
    expect(source).toContain('envelopeMode: () => isCompactionAutomationActive()');
    expect(source).toContain("import { isCompactionAutomationActive } from '../config/storage.ts'");
    expect(source).not.toContain('summarize: isCompactionAutomationActive()');
  });
});

describe('microcompact request-time wiring (POO-568 A3)', () => {
  const body = stripComments(SESSION_SERVER_SOURCE);

  it('the install point sits directly after installPoloOutputLimit (the transform then wraps UPSTREAM of it)', () => {
    const installIndex = body.indexOf('mainSessionOutputLimitPolicy = installPoloOutputLimit(session, turnRuntimeBridgeHooks());');
    expect(installIndex).toBeGreaterThanOrEqual(0);
    const microIndex = body.indexOf('installMicrocompactStream(session, {');
    expect(microIndex).toBeGreaterThan(installIndex);
    // The two installs are adjacent wiring in the same session-create block —
    // nothing may run between them that could issue a request.
    const between = body.slice(installIndex, microIndex);
    expect(between).not.toContain('session.prompt');
    expect(between).not.toContain('streamFn');
  });

  it('the install gates: engineering flag, explicit app-sandbox exclusion (P2-8), non-empty sessionPath (P1-4)', () => {
    // The operational switch is NOT an install gate anymore — it is judged
    // per request (P1-3), so a mid-run flip works in BOTH directions.
    expect(body).toContain(
      'if (\n    TURN_RUNTIME_FLAGS.compactionAutomation\n    && initConfig?.toolExecutionPolicy !== \'app-sandbox\'\n    && !!initConfig?.sessionPath\n  ) {',
    );
    expect(body).toContain('installMicrocompactStream(session, {');
    // The per-request operational judgment rides the deps.
    expect(body).toContain('enabled: () => runtimeCompactionAutomation');
  });

  it('P1-3: the operational switch is seeded at init and refreshed by EVERY prompt message', () => {
    expect(body).toContain('runtimeCompactionAutomation = msg.compactionAutomation === true;');
    expect(body).toContain('if (msg.compactionAutomation !== undefined) {');
    // The prompt message type carries the optional switch field.
    expect(body).toContain('compactionAutomation?: boolean;');
  });

  it('the cleared-result writer persists under long_responses/ with the deterministic name and refuses an empty sessionPath', () => {
    expect(body).toContain('const clearedDir = join(sessionPath, LONG_RESPONSES_DIR)');
    expect(body).toContain('clearedResultFileName(candidate.toolCallId)');
    // P1-4: an empty sessionPath would join to a RELATIVE path — fail closed.
    expect(body).toContain('if (!sessionPath) return () => null;');
    // P1-2: an existing file with the same size is not rewritten.
    expect(body).toContain('existing.size === Buffer.byteLength(candidate.text, \'utf8\')');
    // Write failure → null (the caller keeps the result uncleared).
    expect(body).toContain('createClearedResultWriter(initConfig.sessionPath)');
    expect(body).toMatch(/catch \(error\) \{\s*debugLog\(`Microcompact cleared-result write failed/);
  });

  it('an applied clear lands in the session jsonl as a polo.compaction-event', () => {
    expect(body).toContain("kind: 'microcompact'");
    expect(body).toContain('appendCompactionEvent(piSession, {');
  });

  it('the pressure knobs are the SAME sources as the compaction threshold', () => {
    expect(body).toContain('contextWindow: () => piSession?.agent.state.model?.contextWindow ?? 0');
    // POO-569 B0: the threshold reserve reads the per-model policy (the
    // settings manager's SUMMARY reserve is a different value on purpose).
    expect(body).toContain('reserveTokens: () => activeThresholdReserveTokens()');
  });
});
