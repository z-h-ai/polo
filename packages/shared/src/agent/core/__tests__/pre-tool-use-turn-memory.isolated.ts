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

  // ----------------------------------------------------------
  // POO-425 review r3 高: a mixed-kind command used to pass WHOLE on
  // the covered kind's memory — the card now names ONLY the
  // uncovered roots.
  // ----------------------------------------------------------

  const OTHER_PROJECT_DIR = `${FILES_ROOT}/空间乙/别的项目`;

  const MIXED_COMMANDS: Array<{ toolName: string; input: Record<string, unknown> }> = [
    { toolName: 'Bash', input: { command: `diff -rq ${WECHAT_CONTAINER}/Data "${OTHER_PROJECT_DIR}"` } },
    { toolName: 'Bash', input: { command: `ls ${WECHAT_CONTAINER}/Data "${OTHER_PROJECT_DIR}"` } },
    { toolName: 'Bash', input: { command: `grep -rl 报价 ${WECHAT_CONTAINER}/Data "${OTHER_PROJECT_DIR}"` } },
    { toolName: 'Bash', input: { command: `find ${WECHAT_CONTAINER}/Data "${OTHER_PROJECT_DIR}" -name 报价表.xlsx` } },
  ];

  const expectCardNamesOnlyOtherProject = (result: ReturnType<typeof check>): void => {
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      // 只点名没覆盖的别的项目 — 微信已在本轮被允许过，不再上卡。
      expect(result.subject).toEqual({ kind: 'other_project', project: '别的项目' });
      expect(result.folderKeys).toEqual([OTHER_PROJECT_DIR]);
      expect(result.folderPaths).toEqual([OTHER_PROJECT_DIR]);
    }
  };

  it('turn-allowed WeChat + never-approved other project in ONE command still asks, naming only the other project', () => {
    const turn = scopeContext({ turnRememberedFolders: [WECHAT_CONTAINER] });
    for (const call of MIXED_COMMANDS) {
      expectCardNamesOnlyOtherProject(check({ ...call, localAccess: turn }));
    }
  });

  it('session memory with WeChat only: the same mixed commands still ask for the other project (session same-shape hole)', () => {
    const session = scopeContext({ rememberedFolders: [WECHAT_CONTAINER] });
    for (const call of MIXED_COMMANDS) {
      expectCardNamesOnlyOtherProject(check({ ...call, localAccess: session }));
    }
  });

  // ----------------------------------------------------------
  // review r3-2 高-R1: the heredoc BODY's result merges into the
  // top-level one — a turn-allowed top-level location plus a heredoc
  // script touching a never-approved location used to pass WHOLE.
  // ----------------------------------------------------------

  const HEREDOC_MIXED: Array<[string, string]> = [
    ['bash heredoc', `ls ${WECHAT_CONTAINER}/Data && bash <<'EOF'\ncat "${OTHER_PROJECT_DIR}/报价.xlsx"\nEOF`],
    ['sh heredoc', `ls ${WECHAT_CONTAINER}/Data && sh <<'EOF'\ncat "${OTHER_PROJECT_DIR}/报价.xlsx"\nEOF`],
    ['two heredocs', `bash <<'EOF'\nls ${WECHAT_CONTAINER}/Data\nEOF\nsh <<'EOF'\ncat "${OTHER_PROJECT_DIR}/报价.xlsx"\nEOF`],
    ['swapped direction', `cat "${OTHER_PROJECT_DIR}/报价.xlsx" && bash <<'EOF'\nls ${WECHAT_CONTAINER}/Data\nEOF`],
    ['newline separated', `ls ${WECHAT_CONTAINER}/Data\ncat "${OTHER_PROJECT_DIR}/报价.xlsx"`],
  ];

  it('turn-allowed top-level + heredoc-fed other project still asks, naming only the other project', () => {
    const turn = scopeContext({ turnRememberedFolders: [WECHAT_CONTAINER] });
    for (const [name, command] of HEREDOC_MIXED) {
      const result = check({ toolName: 'Bash', input: { command }, localAccess: turn });
      expect(result.type, name).toBe('prompt');
      if (result.type === 'prompt') {
        // 只点名没覆盖的别的项目 — 微信已被本轮允许。
        expect(result.subject, name).toEqual({ kind: 'other_project', project: '别的项目' });
        expect(result.folderKeys, name).toEqual([OTHER_PROJECT_DIR]);
      }
    }
  });

  it('both kinds uncovered → one cross-category card (app + withProject), session-only grant, no rememberKey', () => {
    const result = check({
      toolName: 'Bash',
      input: { command: `diff -rq ${MAIL_CONTAINER}/Data "${OTHER_PROJECT_DIR}"` },
      localAccess: scopeContext(),
    });
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.subject).toEqual({ kind: 'app_folder', app: '邮件', withProject: '别的项目' });
      // 一张卡多位置不给持久层（沿用 L8 保守口径）。
      expect(result.grant).toEqual({ session: true, project: false });
      expect(result.rememberKey).toBeUndefined();
      expect(result.folderKeys).toEqual([MAIL_CONTAINER, OTHER_PROJECT_DIR]);
    }
  });

  it('one root covered by this turn, the other by session memory → no card at all', () => {
    // 原实现两组 `roots.every(...)` 都不过 → 两边都重新出卡；逐根判定后放行。
    const split = scopeContext({
      turnRememberedFolders: [MAIL_CONTAINER],
      rememberedFolders: [OTHER_PROJECT_DIR],
    });
    expect(check({
      toolName: 'Bash',
      input: { command: `diff -rq ${MAIL_CONTAINER}/Data "${OTHER_PROJECT_DIR}"` },
      localAccess: split,
    }).type).toBe('allow');
  });

  // ----------------------------------------------------------
  // POO-425 review r3 中: the read card's 「允许一次」 covers READS
  // only — a Write/Edit into the same turn-allowed container asks,
  // with the neutral-access marker on the subject.
  // ----------------------------------------------------------

  it('read-card 允许一次 does not carry writes: Write/Edit ask again with access:true; Read still passes', () => {
    const turn = scopeContext({ turnRememberedFolders: [WECHAT_CONTAINER] });
    expect(check({
      toolName: 'Read',
      input: { file_path: `${WECHAT_CONTAINER}/Documents/报价表.txt` },
      localAccess: turn,
    }).type).not.toBe('prompt');

    const write = check({
      toolName: 'Write',
      input: { file_path: `${WECHAT_CONTAINER}/Documents/new.txt`, content: 'x' },
      localAccess: turn,
    });
    expect(write.type).toBe('prompt');
    if (write.type === 'prompt') {
      // access:true（中性措辞），无父目录变体；appId 照常保留。
      expect(write.subject).toEqual({ kind: 'app_folder', app: '微信', appId: 'wechat', access: true });
    }

    const edit = check({
      toolName: 'Edit',
      input: { file_path: `${WECHAT_CONTAINER}/Documents/new.txt`, old_string: 'a', new_string: 'b' },
      localAccess: turn,
    });
    expect(edit.type).toBe('prompt');
    if (edit.type === 'prompt') {
      expect(edit.subject).toEqual({ kind: 'app_folder', app: '微信', appId: 'wechat', access: true });
    }
  });

  it('session memory still covers a Write into the remembered container (读写都算, 既有设计)', () => {
    const session = scopeContext({ rememberedFolders: [WECHAT_CONTAINER] });
    expect(check({
      toolName: 'Write',
      input: { file_path: `${WECHAT_CONTAINER}/Documents/new.txt`, content: 'x' },
      localAccess: session,
    }).type).not.toBe('prompt');
  });
});
