import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readSessionHeader, readSessionJsonl, writeSessionJsonl } from '../jsonl.ts';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('session jsonl: permission mode normalization', () => {
  it('normalizes canonical permissionMode and previousPermissionMode in header reads', () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'session-mode-header-'));
    tempDirs.push(sessionDir);

    const sessionFile = join(sessionDir, 'session.jsonl');
    const header = {
      id: 's1',
      workspaceRootPath: '/tmp/ws',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messageCount: 0,
      tokenUsage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        contextTokens: 0,
        costUsd: 0,
      },
      permissionMode: 'execute',
      previousPermissionMode: 'explore',
    };

    writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, 'utf-8');

    const loadedHeader = readSessionHeader(sessionFile);
    expect(loadedHeader?.permissionMode).toBe('allow-all');
    // POO-565: the legacy explore/safe spellings decode to the 'ask' base mode
    // here; the plan-overlay half of the legacy state is restored by the
    // permission-state codec at the storage boundary.
    expect(loadedHeader?.previousPermissionMode).toBe('ask');
  });

  it('normalizes canonical mode values when loading full session', () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'session-mode-full-'));
    tempDirs.push(sessionDir);

    const sessionFile = join(sessionDir, 'session.jsonl');
    const header = {
      id: 's2',
      workspaceRootPath: '/tmp/ws',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messageCount: 1,
      tokenUsage: {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        contextTokens: 0,
        costUsd: 0,
      },
      permissionMode: 'explore',
      previousPermissionMode: 'execute',
    };

    const message = {
      id: 'm1',
      type: 'user',
      content: 'hello',
      timestamp: Date.now(),
    };

    writeFileSync(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, 'utf-8');

    const loaded = readSessionJsonl(sessionFile);
    // POO-565: legacy explore/safe reads back as the 'ask' base mode with the
    // plan overlay ON; a stored previousPermissionMode reads as 'ask'.
    expect(loaded?.permissionMode).toBe('ask');
    expect(loaded?.planMode).toBe(true);
    expect(loaded?.previousPermissionMode).toBe('allow-all');
  });

  it('POO-565 round-trip: a legacy safe header reads {ask, plan on} and writes back the legacy safe spelling', () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'session-mode-roundtrip-'));
    tempDirs.push(sessionDir);

    const sessionFile = join(sessionDir, 'session.jsonl');
    const header = {
      id: 's3',
      workspaceRootPath: '/tmp/ws',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messageCount: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      // Byte-exact legacy header written by a pre-POO-565 build.
      permissionMode: 'safe',
    };
    const message = { id: 'm2', type: 'user', content: 'hi', timestamp: Date.now() };
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, 'utf-8');

    // Read: the runtime gate is {ask, plan ON}.
    const loaded = readSessionJsonl(sessionFile);
    expect(loaded?.permissionMode).toBe('ask');
    expect(loaded?.planMode).toBe(true);

    // Write: the same runtime values encode back to the legacy spelling —
    // NO planMode field on disk, byte-compatible for old readers.
    writeSessionJsonl(sessionFile, loaded!);
    const rawFirstLine = readFileSync(sessionFile, 'utf-8').split('\n')[0]!;
    const writtenHeader = JSON.parse(rawFirstLine) as Record<string, unknown>;
    expect(writtenHeader.permissionMode).toBe('safe');
    expect(writtenHeader).not.toHaveProperty('planMode');

    // allow-all + plan ON writes the new-format pair.
    writeSessionJsonl(sessionFile, { ...loaded!, permissionMode: 'allow-all', planMode: true });
    const rawLine2 = readFileSync(sessionFile, 'utf-8').split('\n')[0]!;
    const header2 = JSON.parse(rawLine2) as Record<string, unknown>;
    expect(header2.permissionMode).toBe('allow-all');
    expect(header2.planMode).toBe(true);

    // allow-all + plan OFF writes no planMode field.
    writeSessionJsonl(sessionFile, { ...loaded!, permissionMode: 'allow-all', planMode: false });
    const rawLine3 = readFileSync(sessionFile, 'utf-8').split('\n')[0]!;
    const header3 = JSON.parse(rawLine3) as Record<string, unknown>;
    expect(header3.permissionMode).toBe('allow-all');
    expect(header3).not.toHaveProperty('planMode');
  });
});
