import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { flushTurnRuntimeDiagStderr, setTurnRuntimeDiagWriter, writeTurnRuntimeDiagEvent } from '../turn-runtime-diag.ts';

/**
 * POO-479 review P3 — the worker stderr sink for hook failures: the FIRST
 * occurrence of a line writes DIRECTLY (a SIGKILLed worker runs no exit
 * handler, so a single failure must not wait in a streak buffer), and only
 * consecutive DUPLICATES merge into one counted line; a normal turn (no hook
 * failures) writes zero lines. The installed-writer path (Electron main)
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

  it('the first occurrence writes directly; only consecutive duplicates merge', () => {
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'boom' });
    expect(capturedLines()).toEqual(['[turn-runtime] hook failed: onProviderEvent: boom']);
    for (let i = 0; i < 4; i++) writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'boom' });
    expect(stderr!.mock.calls).toHaveLength(1); // duplicates held, not one line each
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onRequestEnd', reason: 'different' });
    const written = capturedLines();
    // The ended streak's duplicate count flushes, then the new first writes directly.
    expect(written).toEqual([
      '[turn-runtime] hook failed: onProviderEvent: boom',
      '[turn-runtime] hook failed: onProviderEvent: boom (x4)',
      '[turn-runtime] hook failed: onRequestEnd: different',
    ]);
  });

  it('a single event is written at once — a SIGKILL cannot take it (N4)', () => {
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onRequestIssued', reason: 'once' });
    expect(capturedLines()).toEqual(['[turn-runtime] hook failed: onRequestIssued: once']);
    // A different line also writes at once — nothing is held across kinds.
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onRequestIssued', reason: 'other reason' });
    expect(capturedLines()).toEqual([
      '[turn-runtime] hook failed: onRequestIssued: once',
      '[turn-runtime] hook failed: onRequestIssued: other reason',
    ]);
  });

  it('a long streak flushes at the cap so nothing waits forever', () => {
    for (let i = 0; i < 250; i++) writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'flood' });
    const written = capturedLines();
    // First write direct, then 100 + 100 duplicates flushed at the cap, 49 still held.
    expect(written.filter(line => line.includes('(x100)'))).toHaveLength(2);
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'other', reason: 'end' });
    expect(capturedLines()).toContain('[turn-runtime] hook failed: onProviderEvent: flood (x49)');
  });

  it('held duplicates flush on demand (the exit handlers share this path)', () => {
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'held' });
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'held' });
    expect(capturedLines()).toEqual(['[turn-runtime] hook failed: onProviderEvent: held']);
    flushTurnRuntimeDiagStderr();
    expect(capturedLines()).toEqual([
      '[turn-runtime] hook failed: onProviderEvent: held',
      '[turn-runtime] hook failed: onProviderEvent: held (x1)',
    ]);
  });

  it('the installed writer path never touches stderr', () => {
    const seen: string[] = [];
    // POO-568: the event union widened (microcompact_failed joined); the
    // writer narrows by discriminator — the assertion intent is unchanged.
    setTurnRuntimeDiagWriter(event => {
      if (event.event !== 'turn_runtime_hook_failed') return;
      seen.push(`${event.hook}:${event.reason}`);
    });
    writeTurnRuntimeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'onProviderEvent', reason: 'boom' });
    expect(seen).toEqual(['onProviderEvent:boom']);
    expect(stderr!.mock.calls).toHaveLength(0);
  });

  it('POO-568: a microcompact_failed event reaches the installed writer and stays off stderr', () => {
    const seen: Array<{ event: string; reason: string }> = [];
    setTurnRuntimeDiagWriter(event => {
      if (event.event === 'microcompact_failed') seen.push({ event: event.event, reason: event.reason });
    });
    writeTurnRuntimeDiagEvent({ event: 'microcompact_failed', reason: 'transform blew up' });
    expect(seen).toEqual([{ event: 'microcompact_failed', reason: 'transform blew up' }]);
    expect(stderr!.mock.calls).toHaveLength(0);
  });
});
