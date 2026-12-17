/**
 * POO-412 integration: the folder card vs the REAL permission-mode check.
 *
 * `pre-tool-use-checks.isolated.ts` mocks `shouldAllowToolInMode` into always
 * allowing, so it cannot prove that in Explore (safe) mode a read-only Bash
 * command actually reaches the local-access guard after passing the mode
 * check — or that a mode-blocked write is denied by the MODE check and not
 * by the folder guard. These tests run `runPreToolUseChecks()` with the real
 * `mode-manager` state (no mocks), initializing it per case like
 * `mode-session-state.test.ts` does, and cleaning up in every finally.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { initializeModeState, cleanupModeState } from '../../mode-manager.ts';
import { runPreToolUseChecks, type PreToolUseInput, type PermissionManagerLike, type PrerequisiteManagerLike } from '../pre-tool-use.ts';
import { LOCAL_ACCESS_GUIDANCE } from '../local-access-scope.ts';

const SESSION_ID = 'poo412-folder-card-mode';

function createMockPermissionManager(): PermissionManagerLike {
  return {
    isCommandWhitelisted: () => false,
    isDangerousCommand: () => false,
    getBaseCommand: (cmd: string) => cmd.split(/\s+/)[0] || cmd,
    extractDomainFromNetworkCommand: () => null,
    isDomainWhitelisted: () => false,
  };
}

function createMockPrerequisiteManager(): PrerequisiteManagerLike {
  return {
    checkPrerequisites: () => ({ allowed: true }),
    trackBashSkillRead: () => false,
  };
}

function createInput(overrides?: Partial<PreToolUseInput>): PreToolUseInput {
  return {
    toolName: 'Read',
    input: { file_path: '/test/file.ts' },
    sessionId: SESSION_ID,
    permissionMode: 'safe',
    workspaceRootPath: '/test/workspace',
    workspaceId: 'test-ws',
    activeSourceSlugs: [],
    allSourceSlugs: [],
    hasSourceActivation: true,
    permissionManager: createMockPermissionManager(),
    prerequisiteManager: createMockPrerequisiteManager(),
    ...overrides,
  };
}

describe('POO-412 folder card vs the real permission-mode check', () => {
  beforeEach(() => {
    cleanupModeState(SESSION_ID);
  });

  it('safe mode + attended: a read-only Bash command on a personal folder passes the mode check and is not prompted (rule 13)', () => {
    initializeModeState(SESSION_ID, 'safe');
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'ls ~/Downloads' },
        permissionMode: 'safe',
        localAccess: { allowAskingUser: true },
      }));

      expect(result.type).not.toBe('prompt');
      expect(result.type).not.toBe('block');
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });

  it('safe mode: rm -rf of a personal folder is blocked by the MODE check, not by the folder guard', () => {
    initializeModeState(SESSION_ID, 'safe');
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf ~/Downloads' },
        permissionMode: 'safe',
        localAccess: { allowAskingUser: true },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        // The denial wording comes from shouldAllowToolInMode (the real
        // read-only-allowlist rejection + mode diagnostics), never from the
        // guard guidance.
        expect(result.reason).toContain('not in the read-only allowlist');
        expect(result.reason).toContain('Effective mode: Explore');
        expect(result.reason).not.toBe(LOCAL_ACCESS_GUIDANCE.blanketScan);
        expect(result.reason).not.toContain('Blocked by Polo');
      }
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });
});
