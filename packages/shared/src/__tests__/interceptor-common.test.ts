import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  getLastApiError,
  installWarmAdoptBridge,
  POLO_WARM_ADOPT_BRIDGE_GLOBAL,
  setStoredError,
  toolMetadataStore,
} from '../interceptor-common.ts';

describe('interceptor-common', () => {
  let sessionDirA: string;
  let sessionDirB: string;

  beforeEach(() => {
    sessionDirA = mkdtempSync(join(tmpdir(), 'interceptor-a-'));
    sessionDirB = mkdtempSync(join(tmpdir(), 'interceptor-b-'));
  });

  afterEach(() => {
    toolMetadataStore._clearForTesting();
    // POO-438: the warm-adopt bridge global must not leak across cases.
    delete (globalThis as unknown as Record<string, unknown>)[POLO_WARM_ADOPT_BRIDGE_GLOBAL];
    rmSync(sessionDirA, { recursive: true, force: true });
    rmSync(sessionDirB, { recursive: true, force: true });
  });

  it('keeps API errors session-scoped when session dir is switched', () => {
    toolMetadataStore.setSessionDir(sessionDirA);
    setStoredError({
      status: 401,
      statusText: 'Unauthorized',
      message: 'Session A auth failed',
      timestamp: Date.now(),
    });

    toolMetadataStore.setSessionDir(sessionDirB);
    setStoredError({
      status: 429,
      statusText: 'Too Many Requests',
      message: 'Session B rate limit',
      timestamp: Date.now(),
    });

    toolMetadataStore.setSessionDir(sessionDirA);
    const errA = getLastApiError();
    expect(errA?.status).toBe(401);

    toolMetadataStore.setSessionDir(sessionDirB);
    const errB = getLastApiError();
    expect(errB?.status).toBe(429);
  });

  it('merges new metadata with existing on-disk entries', () => {
    const existing = {
      existingTool: {
        intent: 'Existing',
        displayName: 'Existing Tool',
        timestamp: Date.now() - 1000,
      },
    };

    writeFileSync(join(sessionDirA, 'tool-metadata.json'), JSON.stringify(existing), 'utf-8');
    toolMetadataStore.setSessionDir(sessionDirA);

    toolMetadataStore.set('newTool', {
      intent: 'New intent',
      displayName: 'New Tool',
      timestamp: Date.now(),
    });

    const persisted = JSON.parse(readFileSync(join(sessionDirA, 'tool-metadata.json'), 'utf-8')) as Record<string, unknown>;
    expect(persisted.existingTool).toBeDefined();
    expect(persisted.newTool).toBeDefined();
  });

  // POO-438: the warm-adopt bridge — the interceptor bundle exposes its
  // session-dir redirect to the pi-server entry under this global, and the
  // init handshake calls it. After install, calling the global must re-point
  // the SAME module instance's _sessionDir (api-error + tool-metadata paths).
  it('the warm-adopt bridge global redirects the interceptor session dir after install', () => {
    installWarmAdoptBridge();
    const redirect = (globalThis as unknown as Record<string, unknown>)[POLO_WARM_ADOPT_BRIDGE_GLOBAL];
    expect(typeof redirect).toBe('function');

    (redirect as (dir: string) => void)(sessionDirA);
    setStoredError({
      status: 401,
      statusText: 'Unauthorized',
      message: 'warm-adopt bridge lands here',
      timestamp: Date.now(),
    });
    expect(existsSync(join(sessionDirA, 'api-error.json'))).toBe(true);
    expect(getLastApiError()?.status).toBe(401);
  });

  it('the warm-adopt bridge install is idempotent and never clobbers an existing hook', () => {
    let calls = 0;
    (globalThis as unknown as Record<string, unknown>)[POLO_WARM_ADOPT_BRIDGE_GLOBAL] = () => { calls += 1 };
    installWarmAdoptBridge();
    installWarmAdoptBridge();
    const hook = (globalThis as unknown as Record<string, unknown>)[POLO_WARM_ADOPT_BRIDGE_GLOBAL] as (dir: string) => void;
    hook(sessionDirB);
    expect(calls).toBe(1);
  });
});
