import { describe, it, expect } from 'bun:test';
import {
  cleanupModeState,
  formatSessionState,
  getPermissionModeDiagnostics,
  hydratePreviousPermissionMode,
  initializeModeState,
  restorePermissionState,
  setPermissionMode,
  setPlanMode,
  togglePlanMode,
} from '../mode-manager.ts';

describe('mode transition session_state context', () => {
  it('includes explicit transition metadata after a mode change', () => {
    const sessionId = `mode-transition-${Date.now()}`;

    initializeModeState(sessionId, 'ask');
    setPermissionMode(sessionId, 'allow-all', {
      changedBy: 'user',
      changedAt: '2026-03-02T08:00:00.000Z',
    });

    const diagnostics = getPermissionModeDiagnostics(sessionId);
    expect(diagnostics.permissionMode).toBe('allow-all');
    expect(diagnostics.previousPermissionMode).toBe('ask');
    expect(diagnostics.transitionDisplay).toBe('Ask to Edit -> Execute');

    const stateBlock = formatSessionState(sessionId, {
      plansFolderPath: '/tmp/plans',
      dataFolderPath: '/tmp/data',
    });

    expect(stateBlock).toContain('permissionMode: execute');
    expect(stateBlock).toContain('modeTransition: Ask to Edit -> Execute');
    expect(stateBlock).toContain('modeChangedBy: user');
    expect(stateBlock).toContain('modeChangedAt: 2026-03-02T08:00:00.000Z');
    expect(stateBlock).toContain('modeVersion: 2');
    expect(stateBlock).toContain('modeChangeSummary: Last mode change by user at 2026-03-02T08:00:00.000Z (Ask to Edit -> Execute, modeVersion=2)');
    expect(stateBlock).toContain('modeChangeUserSignal: The user changed mode manually. Apply this mode immediately for this turn.');
    // Plan overlay defaults off — no planMode line.
    expect(stateBlock).not.toContain('planMode:');

    cleanupModeState(sessionId);
  });

  it('omits modeTransition when no previous mode exists', () => {
    const sessionId = `mode-no-transition-${Date.now()}`;

    const stateBlock = formatSessionState(sessionId, {
      plansFolderPath: '/tmp/plans',
    });

    // POO-363: the pre-init fallback is the shared default 'allow-all' (execute).
    expect(stateBlock).toContain('permissionMode: execute');
    expect(stateBlock).not.toContain('modeTransition:');
    expect(stateBlock).toContain('modeVersion: 0');
    expect(stateBlock).toContain('modeChangeSummary: Last mode change by');
    expect(stateBlock).not.toContain('modeChangeUserSignal:');

    cleanupModeState(sessionId);
  });

  it('does not emit a synthetic modeTransition on initial restore', () => {
    const sessionId = `mode-restore-${Date.now()}`;

    initializeModeState(sessionId, 'ask');

    const diagnostics = getPermissionModeDiagnostics(sessionId);
    expect(diagnostics.permissionMode).toBe('ask');
    expect(diagnostics.transitionDisplay).toBeUndefined();

    const stateBlock = formatSessionState(sessionId);
    expect(stateBlock).toContain('permissionMode: ask');
    expect(stateBlock).not.toContain('modeTransition:');
    expect(stateBlock).toContain('modeChangedBy: restore');
    expect(stateBlock).toContain('modeChangeSummary: Last mode change by restore');
    expect(stateBlock).not.toContain('modeChangeUserSignal:');

    cleanupModeState(sessionId);
  });

  it('restores modeTransition after rehydrating persisted previous mode', () => {
    const sessionId = `mode-rehydrate-${Date.now()}`;

    // POO-363: the pre-init fallback is now 'allow-all', so restoring
    // 'allow-all' directly would be an unchanged-mode no-op. Initialize a real
    // previous mode first (persisted current mode differs from the default) so
    // the restore below performs an actual transition with changedBy 'restore'.
    initializeModeState(sessionId, 'ask');
    // Simulate restored current mode after app restart.
    setPermissionMode(sessionId, 'allow-all', { changedBy: 'restore' });
    hydratePreviousPermissionMode(sessionId, 'ask');

    const diagnostics = getPermissionModeDiagnostics(sessionId);
    expect(diagnostics.permissionMode).toBe('allow-all');
    expect(diagnostics.previousPermissionMode).toBe('ask');
    expect(diagnostics.transitionDisplay).toBe('Ask to Edit -> Execute');

    const stateBlock = formatSessionState(sessionId);
    expect(stateBlock).toContain('permissionMode: execute');
    expect(stateBlock).toContain('modeTransition: Ask to Edit -> Execute');
    expect(stateBlock).toContain('modeChangeSummary: Last mode change by restore');
    expect(stateBlock).not.toContain('modeChangeUserSignal:');

    cleanupModeState(sessionId);
  });

  it('emits modeChangeUserSignal once when consume option is enabled', () => {
    const sessionId = `mode-consume-once-${Date.now()}`;

    initializeModeState(sessionId, 'ask');
    setPermissionMode(sessionId, 'allow-all', {
      changedBy: 'user',
      changedAt: '2026-03-02T09:00:00.000Z',
    });

    const first = formatSessionState(sessionId, {
      consumeModeChangeUserSignal: true,
    });
    expect(first).toContain('modeChangeUserSignal: The user changed mode manually. Apply this mode immediately for this turn.');

    const second = formatSessionState(sessionId, {
      consumeModeChangeUserSignal: true,
    });
    expect(second).not.toContain('modeChangeUserSignal:');

    cleanupModeState(sessionId);
  });
});

describe('POO-565 plan-mode overlay state', () => {
  it('setPlanMode bumps modeVersion, stamps the actor, and never touches previousPermissionMode', () => {
    const sessionId = `plan-mode-set-${Date.now()}`;

    initializeModeState(sessionId, 'ask');
    setPermissionMode(sessionId, 'allow-all', { changedBy: 'user' });
    const before = getPermissionModeDiagnostics(sessionId);
    expect(before.previousPermissionMode).toBe('ask');

    const changed = setPlanMode(sessionId, true, {
      changedBy: 'user',
      changedAt: '2026-03-02T10:00:00.000Z',
    });
    expect(changed).toBe(true);

    const after = getPermissionModeDiagnostics(sessionId);
    expect(after.planMode).toBe(true);
    expect(after.modeVersion).toBe(before.modeVersion + 1);
    expect(after.lastChangedBy).toBe('user');
    expect(after.lastChangedAt).toBe('2026-03-02T10:00:00.000Z');
    // The overlay is not a base-mode transition.
    expect(after.previousPermissionMode).toBe('ask');
    expect(after.permissionMode).toBe('allow-all');
    // The user signal is pending for the overlay change too.
    expect(after.userModeSignalPending).toBe(true);

    // No-op when unchanged.
    expect(setPlanMode(sessionId, true)).toBe(false);
    expect(getPermissionModeDiagnostics(sessionId).modeVersion).toBe(after.modeVersion);

    cleanupModeState(sessionId);
  });

  it('togglePlanMode round-trips with changedBy user', () => {
    const sessionId = `plan-mode-toggle-${Date.now()}`;

    initializeModeState(sessionId, 'ask');
    expect(getPermissionModeDiagnostics(sessionId).planMode).toBe(false);

    expect(togglePlanMode(sessionId)).toBe(true);
    expect(getPermissionModeDiagnostics(sessionId).planMode).toBe(true);
    expect(getPermissionModeDiagnostics(sessionId).lastChangedBy).toBe('user');

    expect(togglePlanMode(sessionId)).toBe(false);
    expect(getPermissionModeDiagnostics(sessionId).planMode).toBe(false);

    // Base mode untouched by both toggles.
    expect(getPermissionModeDiagnostics(sessionId).permissionMode).toBe('ask');

    cleanupModeState(sessionId);
  });

  it('restorePermissionState restores mode + overlay in one transition', () => {
    const sessionId = `plan-mode-restore-${Date.now()}`;

    initializeModeState(sessionId, 'allow-all');
    const changed = restorePermissionState(sessionId, {
      permissionMode: 'ask',
      planMode: true,
      previousPermissionMode: 'allow-all',
    }, { changedBy: 'restore' });
    expect(changed).toBe(true);

    const diagnostics = getPermissionModeDiagnostics(sessionId);
    expect(diagnostics.permissionMode).toBe('ask');
    expect(diagnostics.planMode).toBe(true);
    expect(diagnostics.previousPermissionMode).toBe('allow-all');
    expect(diagnostics.lastChangedBy).toBe('restore');

    // Restoring the identical state is a no-op.
    expect(restorePermissionState(sessionId, {
      permissionMode: 'ask',
      planMode: true,
      previousPermissionMode: 'allow-all',
    })).toBe(false);

    cleanupModeState(sessionId);
  });

  it('formatSessionState includes planMode: true only when the overlay is on', () => {
    const sessionId = `plan-mode-state-${Date.now()}`;

    initializeModeState(sessionId, 'allow-all');
    expect(formatSessionState(sessionId)).not.toContain('planMode:');

    setPlanMode(sessionId, true, { changedBy: 'user' });
    const stateBlock = formatSessionState(sessionId);
    expect(stateBlock).toContain('planMode: true');
    expect(stateBlock).toContain('permissionMode: execute');

    cleanupModeState(sessionId);
  });
});
