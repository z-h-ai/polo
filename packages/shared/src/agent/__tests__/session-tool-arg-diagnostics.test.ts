import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportSessionToolArgsRejected } from '../session-tool-arg-diagnostics.ts';
import { createClaudeContext } from '../claude-context.ts';
import { disableDiagLog, enableDiagLog, readDiagTail } from '../../diagnostics/diag-log.ts';
import type { SessionToolArgsRejectedInfo } from '@polo-ai/session-tools-core';

// POO-361 (rule 05): the host-side bridge from SessionToolContext.onArgsRejected
// to the diagnostic log. Mapping only — the writer's field whitelist, array
// truncation and value scrubbing are the diag log's own tests. Nothing here
// touches the real ~/.polo-ai (temp dir per test, log disabled afterwards).

const tempDirs: string[] = [];

function enableTempDiagLog(): string {
  const dir = mkdtempSync(join(tmpdir(), 'polo-tool-arg-diag-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'logs', 'diag.log');
  enableDiagLog({ filePath });
  return filePath;
}

afterEach(() => {
  disableDiagLog();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function recordsOf(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function infoOf(overrides?: Partial<SessionToolArgsRejectedInfo>): SessionToolArgsRejectedInfo {
  return {
    toolName: 'project_context_search',
    kind: 'unknown_keys',
    unknownKeys: ['displayName', 'intent'],
    issues: ["args: Unrecognized key(s) in object: 'displayName', 'intent'"],
    strippedMetadataKeys: ['displayName', 'intent'],
    ...overrides,
  };
}

describe('reportSessionToolArgsRejected (POO-361 rule 05)', () => {
  it('writes the whitelisted session_tool_args_rejected record with names and categories', () => {
    const filePath = enableTempDiagLog();
    reportSessionToolArgsRejected(infoOf(), { model: 'deepseek-chat' });
    const [record] = readDiagTail(10).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(record).toEqual({
      ts: expect.any(String),
      event: 'session_tool_args_rejected',
      toolName: 'project_context_search',
      kind: 'unknown_keys',
      unknownKeys: ['displayName', 'intent'],
      issues: ["args: Unrecognized key(s) in object: 'displayName', 'intent'"],
      model: 'deepseek-chat',
    });
    // The observability payload never carries argument values — only the
    // names the host handed over, and none of those here are values.
    expect(JSON.stringify(record)).not.toContain('Build Hour');
    expect(recordsOf(filePath)).toHaveLength(1);
  });

  it('carries at most the first 5 issues (upper-bound defense; the model gets the complete list)', () => {
    enableTempDiagLog();
    const issues = Array.from({ length: 12 }, (_, index) => `args.field_${index}: bad`);
    reportSessionToolArgsRejected(infoOf({ kind: 'invalid', unknownKeys: [], issues }));
    const [record] = readDiagTail(10).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(record?.issues).toHaveLength(5);
    expect(record?.issues).toEqual(issues.slice(0, 5));
  });

  it('omits the model field when the host has none (and trims an empty one away)', () => {
    enableTempDiagLog();
    reportSessionToolArgsRejected(infoOf());
    reportSessionToolArgsRejected(infoOf({ toolName: 'project_context_read' }), { model: '   ' });
    const records = readDiagTail(10).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records.every(record => record.model === undefined)).toBe(true);
    expect(records.map(record => record.toolName)).toEqual(['project_context_search', 'project_context_read']);
  });

  it('is a no-op while the diagnostic log is disabled (tests / non-desktop runtimes)', () => {
    disableDiagLog();
    expect(() => reportSessionToolArgsRejected(infoOf())).not.toThrow();
  });
});

describe('createClaudeContext onArgsRejected option (POO-361)', () => {
  // The context factory is exercised directly — the same lightweight harness
  // as session-tool-context-store-dir.test.ts (no Electron needed).
  const WORKSPACE = '/tmp/polo-ctx-args-test';
  const SESSION = 'session-args';

  it('mounts the host callback on the context so handlers can report rejections', () => {
    const seen: SessionToolArgsRejectedInfo[] = [];
    const ctx = createClaudeContext({
      sessionId: SESSION,
      workspacePath: WORKSPACE,
      workspaceId: 'ws-test',
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
      onArgsRejected: (info) => { seen.push(info); },
    });
    ctx.onArgsRejected?.(infoOf());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.toolName).toBe('project_context_search');
    expect(seen[0]!.kind).toBe('unknown_keys');
  });

  it('stays absent without the option (hosts without diagnostic wiring)', () => {
    const ctx = createClaudeContext({
      sessionId: SESSION,
      workspacePath: WORKSPACE,
      workspaceId: 'ws-test',
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
    });
    expect(ctx.onArgsRejected).toBeUndefined();
  });
});
