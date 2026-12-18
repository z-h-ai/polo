/**
 * POO-425 real-client follow-up: 「允许一次」 on a location card covers the
 * rest of the CURRENT human turn, and delete/move-class commands consult no
 * location memory at all.
 *
 * Found on the real client: one user ask («read the quote in WeChat») raised
 * three cards in a row — the listing, the search inside the container, the
 * read — because 「允许一次」 was per tool call.
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import { homedir } from 'node:os';

let mockProjectGrants: Array<{ scopeKey: string; label: string; grants: Array<{ kind: string; pattern: string; label: string }> }> = [];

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
    list: () => mockProjectGrants,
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

const REMEMBER_SCOPE_KEY = JSON.stringify(['remembered-grant-scope', 1, 'project', REMEMBER_SCOPE.productSpaceId, REMEMBER_SCOPE.projectId]);

const check = (overrides: Partial<PreToolUseInput>) =>
  runPreToolUseChecks(createInput({ permissionMode: 'allow-all', ...overrides }));

describe('POO-425 real-client follow-up: 「允许一次」 covers the rest of the turn', () => {
  beforeEach(() => {
    mockEffectivePermissionMode = 'allow-all';
    mockProjectGrants = [];
  });

  it('after 允许一次 on the WeChat container, the listing, the search and the read in the same turn raise no card', () => {
    const turn = scopeContext({ turnRememberedFolders: [WECHAT_CONTAINER] });
    for (const call of [
      { toolName: 'Bash', input: { command: `ls ${WECHAT_CONTAINER}/Data` } },
      { toolName: 'Bash', input: { command: `find ${WECHAT_CONTAINER} -name "AUF-*.txt"` } },
      { toolName: 'Read', input: { file_path: `${WECHAT_CONTAINER}/Data/Library/Application Support/FakeWeChat/msg/file/AUF-微信报价表.txt` } },
    ]) {
      expect(check({ ...call, localAccess: turn }).type).not.toBe('prompt');
    }
  });

  it('the turn allowance is per root: a sibling app still asks', () => {
    const result = check({
      toolName: 'Read',
      input: { file_path: `${MAIL_CONTAINER}/Data/Library/x.txt` },
      localAccess: scopeContext({ turnRememberedFolders: [WECHAT_CONTAINER] }),
    });
    expect(result.type).toBe('prompt');
  });

  it('the turn allowance never covers a delete or a move — those ask every time', () => {
    for (const command of [
      `rm -rf ${WECHAT_CONTAINER}/Data/Library/Caches`,
      `mv ${WECHAT_CONTAINER}/Data/Library/Caches /tmp/`,
      `time rm -rf ${WECHAT_CONTAINER}/Data/x`,
    ]) {
      const result = check({
        toolName: 'Bash',
        input: { command },
        localAccess: scopeContext({ turnRememberedFolders: [WECHAT_CONTAINER] }),
      });
      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') expect(result.grant).toEqual({ session: false, project: false });
    }
  });

  it('the turn allowance is an attended privilege (rule 06/12)', () => {
    const result = check({
      toolName: 'Read',
      input: { file_path: `${WECHAT_CONTAINER}/Data/x.txt` },
      localAccess: scopeContext({ allowAskingUser: false, turnRememberedFolders: [WECHAT_CONTAINER] }),
    });
    expect(result.type).toBe('prompt');
  });

  it('a delete ignores the SESSION location memory; a read under the same memory is allowed', () => {
    const sessionMemory = { has: (_key: string) => true };
    expect(check({
      toolName: 'Bash',
      input: { command: `rm -rf ${WECHAT_CONTAINER}/Data/Library/Caches` },
      localAccess: scopeContext({ rememberedFolders: sessionMemory }),
    }).type).toBe('prompt');
    expect(check({
      toolName: 'Read',
      input: { file_path: `${WECHAT_CONTAINER}/Data/x.txt` },
      localAccess: scopeContext({ rememberedFolders: sessionMemory }),
    }).type).not.toBe('prompt');
  });

  it('a delete ignores the PROJECT location grants as well', () => {
    mockProjectGrants = [{
      scopeKey: REMEMBER_SCOPE_KEY,
      label: REMEMBER_SCOPE.label,
      grants: [{ kind: 'app_folder', pattern: WECHAT_CONTAINER, label: '微信' }],
    }];
    const deleted = check({
      toolName: 'Bash',
      input: { command: `rm -rf ${WECHAT_CONTAINER}/Data/Library/Caches` },
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    });
    expect(deleted.type).toBe('prompt');
    if (deleted.type === 'prompt') expect(deleted.grant).toEqual({ session: false, project: false });

    expect(check({
      toolName: 'Read',
      input: { file_path: `${WECHAT_CONTAINER}/Data/x.txt` },
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }).type).not.toBe('prompt');
  });
});
