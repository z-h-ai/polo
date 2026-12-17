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
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeModeState, cleanupModeState } from '../../mode-manager.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { runPreToolUseChecks, type PreToolUseInput, type PermissionManagerLike, type PrerequisiteManagerLike } from '../pre-tool-use.ts';
import { LOCAL_ACCESS_GUIDANCE } from '../local-access-scope.ts';

const SESSION_ID = 'poo412-folder-card-mode';
const originalConfigDir = process.env.POLO_AI_CONFIG_DIR;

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
  let configDir: string;

  beforeAll(() => {
    // The real mode check merges the app-level default permissions from
    // POLO_AI_CONFIG_DIR (see permissions-config.ts getAppPermissionsDir —
    // the env var is read when the config is first loaded, not at import).
    // Point it at a temp dir with a MINIMAL default.json so the read-only
    // allowlist is deterministic instead of reading this machine's real
    // ~/.polo-ai/permissions/default.json. The built-in SAFE_MODE_CONFIG
    // fallback has NO bash patterns by design, so without this file even
    // `ls` would be mode-blocked.
    configDir = mkdtempSync(join(tmpdir(), 'poo412-perms-'));
    mkdirSync(join(configDir, 'permissions'), { recursive: true });
    writeFileSync(
      join(configDir, 'permissions', 'default.json'),
      JSON.stringify({
        version: 'poo412-test',
        allowedBashPatterns: [{ pattern: '^ls\\b', comment: 'List directory contents' }],
      })
    );
    process.env.POLO_AI_CONFIG_DIR = configDir;
    // Review O1: a merged config cached by an earlier test in the same
    // process would shadow the temp default.json — drop it so the env var
    // above is picked up on the next read (same pattern as
    // permissions-config-polo-ai-cli-flag.test.ts).
    permissionsConfigCache.clear();
  });

  afterAll(() => {
    if (originalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
    else process.env.POLO_AI_CONFIG_DIR = originalConfigDir;
    permissionsConfigCache.clear();
    rmSync(configDir, { recursive: true, force: true });
  });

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

      expect(result.type).toBe('allow');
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
