import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { flushTurnRuntimeDiagStderr, setTurnRuntimeDiagWriter, writeTurnRuntimeDiagEvent } from '../turn-runtime-diag.ts';

/**
 * POO-479 review P3 — the worker stderr sink for hook failures: consecutive
 * same-kind events merge into ONE line with a count, and a normal turn (no
 * hook failures) writes zero lines. The installed-writer path (Electron main)
 * bypasses stderr entirely.
 */

function lines(written: string[]): string[] {
  return written.join('').split('\n').filter(line => line.length > 0);
}

describe('turn-runtime-diag stderr sink (review P3)', () => {
  let stderr: ReturnType<typeof spyOn> | undefined;

  /** bun's mock.calls entries are untyped; normalize each captured write to a string. */
  function capturedLines(): string[] {
    return lines((stderr!.mock.calls as unknown[][]).map(call => String(call[0])));
  }

  beforeEach(() => {
    setTurnRuntimeDiagWriter(null); // force the stderr branch
    stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    flushTurnRuntimeDiagStderr(); // drop any streak a previous test left pending
    stderr!.mockClear();
  });

  afterEach(() => {
    flushTurnRuntimeDiagStderr();
    stderr?.mockRestore();
    setTurnRuntimeDiagWriter(null);
  });

  it('a normal turn writes zero lines (no events, no writes)', () => {
    expect(stderr!.mock.calls).toHaveLength(0); // no hook failures → nothing, not even a flush
    flushTurnRuntimeDiagStderr();
    expect(stderr!.mock.calls).toHaveLength(0);
  });

  it('consecutive same-kind events merge into one counted line when the streak ends', () => {
    for (let i = 0; i < 5; i++) writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'boom' });
    expect(stderr!.mock.calls).toHaveLength(0); // streak held, not one line each
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onRequestEnd', reason: 'different' });
    const written = capturedLines();
    // Only the ENDED streak is flushed (with its count); the new streak stays pending.
    expect(written).toEqual(['[turn-runtime] hook failed: onProviderEvent: boom (x5)']);
    expect(stderr!.mock.calls).toHaveLength(1);
    flushTurnRuntimeDiagStderr(); // the new streak flushes un-counted (count 1)
    expect(capturedLines()).toContain('[turn-runtime] hook failed: onRequestEnd: different');
  });

  it('a single event stays a single un-counted line', () => {
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onRequestIssued', reason: 'once' });
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onRequestIssued', reason: 'other reason' });
    const written = capturedLines();
    expect(written).toEqual(['[turn-runtime] hook failed: onRequestIssued: once']);
  });

  it('a long streak flushes at the cap so nothing waits forever', () => {
    for (let i = 0; i < 250; i++) writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'flood' });
    const written = capturedLines();
    // 100 + 100 flushed at the cap, 50 still pending at the end.
    expect(written.filter(line => line.includes('(x100)'))).toHaveLength(2);
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'other', reason: 'end' });
    expect(capturedLines()).toContain('[turn-runtime] hook failed: onProviderEvent: flood (x50)');
  });

  it('the held streak is flushed on demand (the exit handlers share this path)', () => {
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'held' });
    expect(stderr!.mock.calls).toHaveLength(0);
    flushTurnRuntimeDiagStderr();
    expect(capturedLines()).toEqual(['[turn-runtime] hook failed: onProviderEvent: held']);
  });

  it('the installed writer path never touches stderr', () => {
    const seen: string[] = [];
    setTurnRuntimeDiagWriter(event => { seen.push(`${event.hook}:${event.reason}`); });
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'boom' });
    expect(seen).toEqual(['onProviderEvent:boom']);
    expect(stderr!.mock.calls).toHaveLength(0);
  });
});
