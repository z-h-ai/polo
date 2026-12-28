/**
 * POO-425 integration: personal folders vs the REAL permission-mode check.
 *
 * `pre-tool-use-checks.isolated.ts` mocks `shouldAllowToolInMode` into always
 * allowing, so it cannot prove that reads of the personal folders really pass
 * the mode check and the local-access guard without a card in EVERY mode
 * (POO-425 decision 1: the folder cards are gone). These tests run
 * `runPreToolUseChecks()` with the real `mode-manager` state (no mocks),
 * initializing it per case like `mode-session-state.test.ts` does, and
 * cleaning up in every finally.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeModeState, cleanupModeState, setPlanMode, } from '../../mode-manager.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { runPreToolUseChecks, type PreToolUseInput, type PermissionManagerLike, type PrerequisiteManagerLike } from '../pre-tool-use.ts';

const SESSION_ID = 'poo425-folder-card-mode';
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
    permissionMode: 'ask',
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

describe('POO-425 personal folders never card, against the real permission-mode check', () => {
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
    configDir = mkdtempSync(join(tmpdir(), 'poo425-perms-'));
    mkdirSync(join(configDir, 'permissions'), { recursive: true });
    writeFileSync(
      join(configDir, 'permissions', 'default.json'),
      JSON.stringify({
        version: 'poo425-test',
        allowedBashPatterns: [{ pattern: '^ls\\b', comment: 'List directory contents' }],
      })
    );
    process.env.POLO_AI_CONFIG_DIR = configDir;
    // A merged config cached by an earlier test in the same process would
    // shadow the temp default.json — drop it so the env var above is picked
    // up on the next read (same pattern as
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

  it('safe mode + attended: a read-only Bash command on a personal folder passes the mode check and is not prompted', () => {
    initializeModeState(SESSION_ID, 'ask');
    setPlanMode(SESSION_ID, true); // POO-565: Explore -> plan overlay
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'ls ~/Downloads' },
        permissionMode: 'ask',
        localAccess: { allowAskingUser: true },
      }));

      expect(result.type).toBe('allow');
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });

  it('ask mode + attended: reading a personal folder is not prompted (the folder cards are gone)', () => {
    initializeModeState(SESSION_ID, 'ask');
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '~/Documents/a.md' },
        permissionMode: 'ask',
        localAccess: { allowAskingUser: true },
      }));

      expect(result.type).toBe('modify');
      if (result.type === 'modify') {
        // The REAL expandPath (no mocks here) expands `~` to this machine's
        // home — only assert the expansion happened.
        const expanded = result.input.file_path as string;
        expect(expanded).not.toBe('~/Documents/a.md');
        expect(expanded.endsWith('/Documents/a.md')).toBe(true);
      }
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });

  it('allow-all mode + attended: reading a personal folder is not prompted', () => {
    initializeModeState(SESSION_ID, 'allow-all');
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '~/Downloads/report.pdf' },
        permissionMode: 'allow-all',
        localAccess: { allowAskingUser: true },
      }));

      expect(result.type).toBe('modify');
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });

  it('unattended (capability bit missing): the same reads still return the prompt the agent denies', () => {
    initializeModeState(SESSION_ID, 'allow-all');
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '~/Downloads/report.pdf' },
        permissionMode: 'allow-all',
        localAccess: {},
      }));

      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') {
        expect(result.promptType).toBe('local_folder_access');
        expect(result.folderKeys).toEqual(['~/Downloads']);
      }
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });

  it('safe mode: rm -rf of a personal folder is blocked by the MODE check, not by the guard', () => {
    initializeModeState(SESSION_ID, 'ask');
    setPlanMode(SESSION_ID, true); // POO-565: Explore -> plan overlay
    try {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf ~/Downloads' },
        permissionMode: 'ask',
        localAccess: { allowAskingUser: true },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        // The denial wording comes from shouldAllowToolInMode (the real
        // read-only-allowlist rejection + mode diagnostics), never from the
        // guard — and the catastrophic card does not appear in plan mode
        // (the mode check runs first).
        expect(result.reason).toContain('not in the read-only allowlist');
        // POO-565: the base mode shows in the diagnostics line; the overlay
        // surfaces through the Plan-mode rejection copy above.
        expect(result.reason).toContain('Effective mode: Ask to Edit');
      }
    } finally {
      cleanupModeState(SESSION_ID);
    }
  });
});
