/**
 * POO-425 review round 1 (H1 / L8 / M4 / M5 / command field): the LOCATION
 * card shape produced by `runPreToolUseChecks()` step 1.5.
 *
 * H1: a shared parent directory (an app-data catalog parent, the project-files
 * root, a space directory) must never offer the persistent 「以后都不再问」 —
 * one click would exempt every app or every project at once. The card stays
 * session-scoped and carries no `rememberKey`; session memory keys are exact
 * paths, so remembering a parent never covers the apps under it.
 *
 * M4: `grant.projectTarget` states what the project button would remember.
 * M5: `subject.appId` carries the stable display-name ID (known containers
 * only). The `command` field is only filled when the caller really passed a
 * shell command — a file-tool location card no longer pretends the raw path
 * is a command.
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import { homedir } from 'node:os';

// ============================================================
// Module mocks (must be before imports of the module under test)
// — same seams as pre-tool-use-checks.isolated.ts
// ============================================================

let mockEffectivePermissionMode: 'safe' | 'ask' | 'allow-all' = 'allow-all';

mock.module('../../mode-manager.ts', () => ({
  shouldAllowToolInMode: () => ({ allowed: true, reason: '' }),
  isApiEndpointAllowed: () => false,
  isReadOnlyBashCommandWithConfig: () => false,
  getPermissionModeDiagnostics: () => ({
    permissionMode: mockEffectivePermissionMode,
    modeVersion: 7,
    lastChangedAt: '2026-02-28T18:00:00.000Z',
    lastChangedBy: 'user',
  }),
}));

mock.module('../../permissions-config.ts', () => ({
  permissionsConfigCache: {
    getMergedConfig: () => ({ readOnlyBashPatterns: [] }),
  },
}));

mock.module('../../../utils/paths.ts', () => ({
  expandPath: (p: string) => p.replace(/^~/, '/Users/test'),
}));

// Keep the classifier's filesystem probes inert (no /Volumes entries,
// realpath = identity, home-level entries stat as directories).
mock.module('node:fs', () => ({
  existsSync: () => false,
  readFileSync: () => '',
  realpathSync: (path: string) => path,
  readdirSync: () => [] as string[],
  statSync: () => ({ dev: 1, isFile: () => false, isDirectory: () => true }),
  lstatSync: () => ({ isFile: () => false, isDirectory: () => true }),
}));

mock.module('../remembered-grants-store.ts', () => ({
  rememberedGrantsStore: {
    list: () => [],
    hasFile: () => false,
    hasCommand: () => false,
    hasTool: () => false,
    hasLocation: () => false,
    add: () => {
      throw new Error('rememberedGrantsStore.add is not supported by this mock');
    },
    remove: () => ({ removed: false }),
  },
}));

mock.module('../../../config/validators.ts', () => ({
  detectConfigFileType: () => null,
  detectAppConfigFileType: () => null,
  validateConfigFileContent: () => null,
  formatValidationResult: () => '',
}));

mock.module('../../../skills/types.ts', () => ({
  AGENTS_PLUGIN_NAME: '.agents',
}));

mock.module('../../../skills/storage.ts', () => ({
  GLOBAL_AGENT_SKILLS_DIR: '/Users/test/.agents/skills',
  PROJECT_AGENT_SKILLS_DIR: '.agents/skills',
}));

mock.module('../../../feature-flags.ts', () => ({
  FEATURE_FLAGS: {
    get poloAiCli() {
      return false;
    },
    get developerFeedback() {
      return false;
    },
    fastMode: false,
  },
}));

// ============================================================
// Import module under test (after mocks)
// ============================================================

import {
  runPreToolUseChecks,
  type PreToolUseInput,
  type PermissionManagerLike,
  type LocalAccessGuardInput,
} from '../pre-tool-use.ts';
import { normalizeAccessPath } from '../local-access-scope.ts';

const HOME = homedir();
const CONTAINERS_PARENT = normalizeAccessPath('~/Library/Containers');
const MAIL_CONTAINER = `${CONTAINERS_PARENT}/com.apple.mail`;
const WECHAT_CONTAINER = `${CONTAINERS_PARENT}/com.tencent.xinWeChat`;
const FILES_ROOT = normalizeAccessPath('~/Polo/项目文件');
const SPACE_DIR = `${FILES_ROOT}/空间甲`;
const REMEMBER_SCOPE = { kind: 'project' as const, productSpaceId: 'space-1', projectId: 'proj-1', label: '预算项目' };

function createMockPermissionManager(): PermissionManagerLike {
  return {
    isCommandWhitelisted: () => false,
    isDangerousCommand: () => false,
    getBaseCommand: (cmd: string) => cmd.split(/\s+/)[0] || cmd,
    extractDomainFromNetworkCommand: () => null,
    isDomainWhitelisted: () => false,
  };
}

function createInput(overrides?: Partial<PreToolUseInput>): PreToolUseInput {
  return {
    toolName: 'Read',
    input: { file_path: '/test/file.ts' },
    sessionId: 'loc-card-session',
    permissionMode: 'allow-all',
    workspaceRootPath: '/test/workspace',
    workspaceId: 'test-ws',
    activeSourceSlugs: [],
    allSourceSlugs: [],
    hasSourceActivation: true,
    permissionManager: createMockPermissionManager(),
    ...overrides,
  };
}

function scopeContext(overrides?: Partial<LocalAccessGuardInput>): LocalAccessGuardInput {
  return { allowAskingUser: true, ...overrides };
}

describe('POO-425 location cards: parent directories, projectTarget, appId, command', () => {
  beforeEach(() => {
    mockEffectivePermissionMode = 'allow-all';
  });

  // ----------------------------------------------------------
  // H1: parent-directory cards stay session-scoped, no rememberKey
  // ----------------------------------------------------------

  it('ls of the Containers catalog parent: session-only grant, no rememberKey, generic subject', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `ls ${CONTAINERS_PARENT}` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject).toEqual({ kind: 'app_folder', app: '应用容器', appId: 'containers', parentDir: true });
      // Even with a bound scope: no persistent level for a shared parent.
      expect(result.grant).toEqual({ session: true, project: false });
      expect(result.rememberKey).toBeUndefined();
      expect(result.folderKeys).toEqual([CONTAINERS_PARENT]);
    }
  });

  it('ls of the project-files root: session-only grant, no rememberKey', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `ls ${FILES_ROOT}` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.subject).toEqual({ kind: 'other_project', project: '项目文件', parentDir: true });
      expect(result.grant).toEqual({ session: true, project: false });
      expect(result.rememberKey).toBeUndefined();
      expect(result.folderKeys).toEqual([FILES_ROOT]);
    }
  });

  it('a space directory says which space it touches and keys the session at the SPACE dir', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `ls ${SPACE_DIR}` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.subject).toEqual({ kind: 'other_project', project: '空间 空间甲 的项目文件', parentDir: true });
      expect(result.grant).toEqual({ session: true, project: false });
      expect(result.rememberKey).toBeUndefined();
      expect(result.folderKeys).toEqual([SPACE_DIR]);
    }
  });

  it('rm -rf of a space directory names the space but offers NO memory (review r2 Q-C)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `rm -rf ${SPACE_DIR}` },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject).toEqual({ kind: 'other_project', project: '空间 空间甲 的项目文件', parentDir: true });
      // Q-C 定案：删除/移动类的位置卡每次都问 — no session level, no project level.
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
      expect(result.folderKeys).toEqual([SPACE_DIR]);
    }
  });

  it('remembering the catalog parent for the session does NOT cover one container', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${MAIL_CONTAINER}/Data/Library/Caches/x` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedFolders: [CONTAINERS_PARENT] }),
    }));

    // 「这次对话都允许」 on the parent card remembers the parent's exact path;
    // the Mail container is a different key and keeps asking.
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
    }
  });

  // ----------------------------------------------------------
  // M4 + M5: projectTarget on persistable cards, appId on subjects
  // ----------------------------------------------------------

  it('a Mail container card with a bound scope offers the project level and states what it remembers', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${MAIL_CONTAINER}/Data/y` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.subject).toEqual({ kind: 'app_folder', app: '邮件', appId: 'mail' });
      expect(result.grant).toEqual({
        session: true,
        project: true,
        projectTarget: { kind: 'app_folder', app: '邮件' },
      });
      expect(result.rememberKey).toBeDefined();
    }
  });

  it('a WeChat container card carries appId wechat', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${WECHAT_CONTAINER}/Data/x.txt` },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.subject).toEqual({ kind: 'app_folder', app: '微信', appId: 'wechat' });
    }
  });

  it('an unknown container carries no appId', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${CONTAINERS_PARENT}/com.example.app/Data/file.txt` },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.subject).toEqual({ kind: 'app_folder', app: 'com.example.app' });
      expect((result.subject as { appId?: string }).appId).toBeUndefined();
    }
  });

  it('an other-project card with a bound scope states the remembered project', () => {
    const projectDir = `${FILES_ROOT}/其他空间/预算项目`;
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `cat ${projectDir}/notes.md` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.grant).toEqual({
        session: true,
        project: true,
        projectTarget: { kind: 'project', name: '预算项目' },
      });
    }
  });

  // ----------------------------------------------------------
  // L8: several same-kind targets on one card
  // ----------------------------------------------------------

  it('cp between Mail and Messages names both apps and offers NO memory (review r2 Q-C)', () => {
    const multi = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `cp -r "${HOME}/Library/Mail/V9" "${HOME}/Library/Messages/backup"` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(multi.type).toBe('prompt');
    if (multi.type === 'prompt') {
      expect(multi.subject).toEqual({ kind: 'app_folder', app: '邮件、信息' });
      // Q-C 定案: cp is a delete/move-class head — every click asks again.
      expect(multi.grant).toEqual({ session: false, project: false });
      expect(multi.rememberKey).toBeUndefined();
      expect([...multi.folderKeys ?? []].sort()).toEqual([normalizeAccessPath('~/Library/Mail'), normalizeAccessPath('~/Library/Messages')].sort());
    }
  });

  it('a multi-root READ passes without a card once EVERY root is remembered for the session; a copy still asks', () => {
    const bothRemembered = scopeContext({
      rememberedFolders: [normalizeAccessPath('~/Library/Mail'), normalizeAccessPath('~/Library/Messages')],
    });
    const read = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `ls "${HOME}/Library/Mail" "${HOME}/Library/Messages"` },
      permissionMode: 'allow-all',
      localAccess: bothRemembered,
    }));
    // Bash carries no path expansion, so the no-card path is a plain allow.
    expect(read.type).toBe('allow');

    // Real-client follow-up (review r2 Q-C): a copy into the same remembered
    // roots consults no location memory — it asks every time.
    const copy = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `cp -r "${HOME}/Library/Mail/V9" "${HOME}/Library/Messages/backup"` },
      permissionMode: 'allow-all',
      localAccess: bothRemembered,
    }));
    expect(copy.type).toBe('prompt');
    if (copy.type === 'prompt') expect(copy.grant).toEqual({ session: false, project: false });
  });

  // ----------------------------------------------------------
  // command field: only real shell commands fill it
  // ----------------------------------------------------------

  it('a Bash-triggered location card keeps the command', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `ls ${CONTAINERS_PARENT}` },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.command).toBe(`ls ${CONTAINERS_PARENT}`);
    }
  });

  it('a file-tool-triggered location card carries NO command fallback', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${MAIL_CONTAINER}/Data/y` },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.command).toBeUndefined();
    }
  });

  // ----------------------------------------------------------
  // review r2 Q-C: delete/move heads on Bash location cards ask EVERY time
  // (two buttons — no session level, no project level, no rememberKey);
  // read-only heads keep the four-button card.
  // ----------------------------------------------------------

  it.each([
    ['rm under Mail', `rm -rf ${normalizeAccessPath('~/Library/Mail')}/x`],
    ['mv a container out', `mv ${CONTAINERS_PARENT}/com.a/Data /tmp/`],
    ['time-wrapped rm inside a project', `time rm -rf ${normalizeAccessPath('~/Polo/项目文件')}/s/p/x`],
    ['cp -r of the Mail root', `cp -r ${normalizeAccessPath('~/Library/Mail')} ~/tmp`],
  ])('%s: two-button location card (no memory)', (_name, command) => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it.each([
    ['ls of Mail', `ls ${normalizeAccessPath('~/Library/Mail')}`],
    ['cat under Mail', `cat ${normalizeAccessPath('~/Library/Mail')}/x`],
    ['find inside a container', `find ${CONTAINERS_PARENT}/com.a -name x`],
  ])('%s: read-only location card keeps the session level', (_name, command) => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.grant).toEqual({ session: true, project: false });
    }
  });

  // ----------------------------------------------------------
  // review r2 中-3: a wrapped whole-machine search shows the TWO-button
  // computer-search card, not the ordinary four-button ask card.
  // ----------------------------------------------------------

  it('timeout-wrapped rg over home asks as a computer search (two buttons)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'timeout 10 rg -l secret ~' },
      permissionMode: 'ask',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('computer_search');
      expect(result.grant).toEqual({ session: false, project: false });
    }
  });
});
