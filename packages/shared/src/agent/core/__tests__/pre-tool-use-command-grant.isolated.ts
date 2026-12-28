/**
 * POO-425 review B1/M2/L10: the ask-mode ordinary card through the FULL
 * pipeline (`runPreToolUseChecks`) with a REAL PermissionManager — the
 * review flagged that the existing pipeline tests mock `getBaseCommand`
 * without the sudo strip, so the wrapper-command gaps never showed.
 *
 * Every row of the review probe table is pinned here: which remember
 * buttons the card offers (`grant`), what the 「始终允许」 would
 * remember (`rememberKey.pattern`) and whether the project level exists at
 * all (bound to the remembered-grant scope, review L10).
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';

// ============================================================
// Module mocks (must be registered before the imports below)
// ============================================================

let mockEffectivePermissionMode: 'safe' | 'ask' | 'allow-all' = 'ask';

mock.module('../../mode-manager.ts', () => ({
  // Mutations (MCP write tools) are detected by the pipeline by re-running
  // the check against a read-only gate — POO-565 passes the READ_ONLY_PROBE
  // object (planMode true) instead of the legacy 'safe' string. Mirror that:
  // everything allows under ask / allow-all, nothing allows under the
  // read-only gate.
  shouldAllowToolInMode: (_toolName: string, _input: Record<string, unknown>, mode: string | { permissionMode?: string; planMode?: boolean }, _opts?: unknown) => {
    const gate = typeof mode === 'string' ? { permissionMode: mode, planMode: false } : mode
    const readOnly = gate.planMode === true || gate.permissionMode === 'safe'
    return readOnly ? { allowed: false, reason: 'mutation under read-only gate' } : { allowed: true, reason: '' }
  },
  isApiEndpointAllowed: () => false,
  isReadOnlyBashCommandWithConfig: () => false,
  getBashRejectionReason: () => null,
  formatBashRejectionMessage: () => '',
  getPermissionMode: () => mockEffectivePermissionMode,
  setPermissionMode: () => {},
  cyclePermissionMode: () => mockEffectivePermissionMode,
  getPermissionModeDiagnostics: () => ({
    permissionMode: mockEffectivePermissionMode,
    planMode: false,
    modeVersion: 7,
    lastChangedAt: '2026-12-18T09:00:00.000Z',
    lastChangedBy: 'user',
  }),
  PERMISSION_MODE_CONFIG: {},
}));

mock.module('../../permissions-config.ts', () => ({
  permissionsConfigCache: {
    getMergedConfig: () => ({ readOnlyBashPatterns: [] }),
  },
}));

mock.module('../../../utils/paths.ts', () => ({
  expandPath: (p: string) => p.replace(/^~/, '/Users/test'),
}));

// Filesystem probes (catastrophic detector + access classifier) stay inert
// and deterministic: every probed path reports as a directory.
mock.module('node:fs', () => ({
  existsSync: () => false,
  readFileSync: () => '',
  realpathSync: (path: string) => path,
  readdirSync: () => [] as string[],
  statSync: () => ({ dev: 1, isFile: () => false, isDirectory: () => true }),
  lstatSync: () => ({ isFile: () => false, isDirectory: () => true }),
}));

// POO-425: in-memory remembered-grants store seam (the real singleton binds
// CONFIG_DIR — the end-to-end file covers the real store).
let mockRememberedGrants: Array<{
  scopeKey: string;
  kind: string;
  pattern: string;
  label: string;
  match?: 'prefix' | 'exact';
}> = [];

mock.module('../remembered-grants-store.ts', () => ({
  rememberedGrantsStore: {
    list: () => [],
    hasFile: (scope: import('../remembered-grants.ts').RememberedGrantScope, absPath: string) => {
      const key = scopeKeyOf(scope);
      const want = absPath.replace(/\/+$/, '').toLowerCase();
      return mockRememberedGrants.some(
        (grant) => grant.scopeKey === key && grant.kind === 'file'
          && grant.pattern.replace(/\/+$/, '').toLowerCase() === want,
      );
    },
    hasCommand: (scope: import('../remembered-grants.ts').RememberedGrantScope, command: string) => {
      const key = scopeKeyOf(scope);
      const grantKey = commandGrantKey(command);
      if (!grantKey.pattern) return false;
      return mockRememberedGrants.some((grant) => {
        if (grant.scopeKey !== key || grant.kind !== 'command_prefix') return false;
        if (grantKey.match === 'exact') return grant.match === 'exact' && grant.pattern === grantKey.pattern;
        return (grant.match ?? 'prefix') === 'prefix' && grant.pattern === grantKey.pattern;
      });
    },
    hasTool: (scope: import('../remembered-grants.ts').RememberedGrantScope, toolName: string) =>
      mockRememberedGrants.some(
        (grant) => grant.scopeKey === scopeKeyOf(scope) && grant.kind === 'mcp_tool' && grant.pattern === toolName,
      ),
    hasLocation: () => false,
    add: () => {
      throw new Error('rememberedGrantsStore.add is not supported by the pipeline-test mock');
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
  FEATURE_FLAGS: { poloAiCli: false, developerFeedback: false, fastMode: false },
}));

// ============================================================
// Imports (AFTER the mocks) — the REAL PermissionManager this time
// ============================================================

import { runPreToolUseChecks, type PreToolUseInput } from '../pre-tool-use.ts';
import { PermissionManager } from '../permission-manager.ts';
import { commandGrantKey, scopeKeyOf, type RememberedGrantScope } from '../remembered-grants.ts';

const SCOPE: RememberedGrantScope = {
  kind: 'project', productSpaceId: 'space-cmd', projectId: 'proj-cmd', label: '命令项目',
};

let permissionManager: PermissionManager;

function createInput(overrides?: Partial<PreToolUseInput>): PreToolUseInput {
  return {
    toolName: 'Bash',
    input: { command: 'ls' },
    sessionId: 'cmd-grant-session',
    permissionMode: 'ask',
    workspaceRootPath: '/test/workspace',
    workspaceId: 'test-ws',
    activeSourceSlugs: [],
    allSourceSlugs: [],
    hasSourceActivation: true,
    permissionManager,
    localAccess: { allowAskingUser: true, rememberedGrantScope: SCOPE },
    ...overrides,
  };
}

/** The bash card of `command`, run through the full pipeline. */
function bashCard(command: string, overrides?: Partial<PreToolUseInput>) {
  const result = runPreToolUseChecks(createInput({ input: { command }, ...overrides }));
  expect(result.type).toBe('prompt');
  if (result.type !== 'prompt') throw new Error(`expected a prompt, got ${result.type}`);
  expect(result.promptType).toBe('bash');
  return result;
}

/** Narrow a pipeline result to its prompt shape (expect() does not narrow). */
function expectPrompt(result: ReturnType<typeof runPreToolUseChecks>) {
  expect(result.type).toBe('prompt');
  if (result.type !== 'prompt') throw new Error(`expected a prompt, got ${result.type}`);
  return result;
}

beforeEach(() => {
  mockEffectivePermissionMode = 'ask';
  mockRememberedGrants = [];
  permissionManager = new PermissionManager({
    workspaceId: 'test-workspace',
    sessionId: 'cmd-grant-session',
    workingDirectory: '/test/workspace',
    plansFolderPath: '/test/workspace/plans',
  });
});

// ============================================================
// Review probe table (B1): the grant key comes from the REAL head word
// ============================================================

describe('bash card rememberability through the pipeline (real PermissionManager)', () => {
  it('wrapper-hidden rm gets NO remember button at all', () => {
    for (const command of [
      'time rm -rf ./build',
      'nohup rm x',
      'command rm x',
      'timeout 10 rm -rf x',
      'env rm -rf x',
      'xargs rm',
    ]) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it('a wrapped curl gets NO remember button (the domain escape stays closed)', () => {
    const result = bashCard('time curl https://a.com');
    expect(result.grant).toEqual({ session: false, project: false });
    expect(result.rememberKey).toBeUndefined();
  });

  it('sudo -u remembers the REAL command class, not the option value (B1 core)', () => {
    for (const command of ['sudo -u deploy git pull', 'sudo --user=deploy git pull']) {
      const result = bashCard(command);
      expect(result.grant?.session).toBe(true);
      expect(result.grant?.project).toBe(true);
      expect(result.grant?.projectTarget).toEqual({ kind: 'command_prefix', command: 'git pull' });
      expect(result.rememberKey?.pattern).toBe('git pull');
    }
  });

  it('sudo -u root cat offers the plain `cat` class', () => {
    const result = bashCard('sudo -u root cat /etc/shadow');
    expect(result.grant?.session).toBe(true);
    expect(result.grant?.project).toBe(true);
    expect(result.rememberKey?.pattern).toBe('cat');
  });

  it('wrapper + assignment prefixes resolve onto the real tool', () => {
    for (const command of [
      'env FOO=1 npm test',
      'FOO=bar npm test',
      'nice -n 10 npm test',
      'timeout 30s npm test',
    ]) {
      const result = bashCard(command);
      expect(result.grant?.session).toBe(true);
      expect(result.grant?.project).toBe(true);
      expect(result.grant?.projectTarget).toEqual({ kind: 'command_prefix', command: 'npm test' });
      expect(result.rememberKey?.pattern).toBe('npm test');
    }
  });

  it('a dangerous segment among safe ones kills BOTH buttons (review M2)', () => {
    for (const command of ['ls && rm -rf ~/Documents/old', 'npm run clean && rm -rf ./build']) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it('an all-safe multi-segment command remembers the exact whole command', () => {
    const command = 'npm test && npm run lint';
    const result = bashCard(command);
    expect(result.grant?.session).toBe(true);
    expect(result.grant?.project).toBe(true);
    expect(result.grant?.projectTarget).toEqual({ kind: 'command_exact', command });
    expect(result.rememberKey).toEqual({ kind: 'command_prefix', pattern: command, label: command, match: 'exact' });
  });

  it('destructive git forms get NO button; plain forms remember the two-word class (review L6)', () => {
    for (const command of ['git push --force origin main', 'git push +main', 'git reset --hard HEAD~1']) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
    const push = bashCard('git push origin main');
    expect(push.grant?.project).toBe(true);
    expect(push.rememberKey?.pattern).toBe('git push');

    const reset = bashCard('git reset HEAD~1');
    expect(reset.grant?.project).toBe(true);
    expect(reset.rememberKey?.pattern).toBe('git reset');
  });

  it('shells, interpreters and the assignment-only prefix get NO button', () => {
    for (const command of ['bash -c "npm test"', 'python3 x.py', 'sudo -i', 'env', 'FOO=bar']) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it('more wrappers land on the real head and remember it', () => {
    for (const [command, key] of [
      ['watch -n 5 npm test', 'npm test'],
      ['flock /tmp/lk npm test', 'npm test'],
      ['stdbuf -o0 npm test', 'npm test'],
    ] as const) {
      const result = bashCard(command);
      expect(result.grant?.project).toBe(true);
      expect(result.rememberKey?.pattern).toBe(key);
    }
  });

  it('a path-qualified multi-subcommand tool keeps the two-word class', () => {
    const result = bashCard('/usr/bin/git status');
    expect(result.grant?.project).toBe(true);
    expect(result.rememberKey?.pattern).toBe('git status');
  });

  it('a wrapper spelled with a full path gets NO button and no wrapper key (review r2 高-1)', () => {
    for (const command of [
      '/usr/bin/env rm -rf ./build',
      '/usr/bin/time rm -rf ./build',
      '/usr/bin/nohup rm -rf ./build',
      '/usr/bin/nice rm -rf ./build',
      '/usr/bin/arch -arm64 rm -rf ./build',
      '/usr/bin/caffeinate rm -rf ./build',
      'arch -x86_64 /usr/bin/env rm -rf ./build',
      '/usr/bin/time curl https://a.com',
      '/USR/BIN/ENV rm -rf ./build',
    ]) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it('a path-form wrapper resolving to a safe tool remembers the REAL tool class', () => {
    for (const command of ['/usr/bin/env npm test', '/usr/bin/time npm test']) {
      const result = bashCard(command);
      expect(result.grant?.session).toBe(true);
      expect(result.grant?.project).toBe(true);
      expect(result.rememberKey?.pattern).toBe('npm test');
    }
    const bash = bashCard('/usr/bin/env bash scripts/build.sh');
    expect(bash.grant).toEqual({ session: false, project: false });
    expect(bash.rememberKey).toBeUndefined();
  });

  it('shell keyword segments get NO button (review r2 中-1)', () => {
    for (const command of [
      'for f in ./cache/*; do rm -rf "$f"; done',
      'if true; then rm -rf ./build; fi',
      '! rm -rf x',
      '{ rm -rf x; }',
    ]) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it('a negated harmless command remembers the real command (review r2 中-1)', () => {
    const result = bashCard('! npm test');
    expect(result.grant?.session).toBe(true);
    expect(result.grant?.project).toBe(true);
    expect(result.rememberKey?.pattern).toBe('npm test');
  });

  it('balanced $(…) substitutions keep the buttons on the exact whole command (review r2 低-1)', () => {
    for (const command of ['git commit -m "$(cat VERSION)"', 'tar -czf backup-$(date +%F).tgz src']) {
      const result = bashCard(command);
      expect(result.grant?.session).toBe(true);
      expect(result.grant?.project).toBe(true);
    }
  });

  it('sudo options outside the sudo tables get NO button (review r2 低-2)', () => {
    for (const command of ['sudo -a auth rm -rf ./build', 'sudo -e /etc/hosts']) {
      const result = bashCard(command);
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.rememberKey).toBeUndefined();
    }
  });

  it('a remember key longer than the store limit gets NO project button (review r2 低-5)', () => {
    // Exact multi-segment key of 4200 chars — the store would silently refuse
    // the write, so the card must not offer the project level at all.
    const long = `cat a && cat ${'x'.repeat(4200)}`;
    const result = bashCard(long);
    expect(result.grant?.project).toBe(false);
    expect(result.rememberKey).toBeUndefined();
  });

  it('a key at the store limit still gets the project button (review r2 低-5 boundary)', () => {
    const boundary = `cat a && cat ${'x'.repeat(4096 - 'cat a && cat '.length)}`;
    expect(boundary.length).toBe(4096);
    const result = bashCard(boundary);
    expect(result.grant?.project).toBe(true);
    expect(result.rememberKey?.pattern).toBe(boundary);
  });
});

// ============================================================
// Review L10: the project level is bound to the remembered-grant scope
// ============================================================

describe('project level bound to the grant scope (review L10)', () => {
  it('bash card: no scope → no project button and no remember key', () => {
    const result = bashCard('npm install left-pad', {
      localAccess: { allowAskingUser: true, rememberedGrantScope: null },
    });
    expect(result.grant?.session).toBe(true);
    expect(result.grant?.project).toBe(false);
    expect(result.grant?.projectTarget).toBeUndefined();
    expect(result.rememberKey).toBeUndefined();
  });

  it('bash card: unattended session consults no scope → no project button', () => {
    const result = bashCard('npm install left-pad', {
      localAccess: { allowAskingUser: false },
    });
    expect(result.grant?.project).toBe(false);
    expect(result.rememberKey).toBeUndefined();
  });

  it('file_write card: project button and remember key ride the scope', () => {
    const withScope = expectPrompt(runPreToolUseChecks(createInput({
      toolName: 'Write',
      input: { file_path: '/test/workspace/report.md', content: 'x' },
    })));
    expect(withScope.grant?.project).toBe(true);
    expect(withScope.rememberKey?.kind).toBe('file');

    const withoutScope = expectPrompt(runPreToolUseChecks(createInput({
      toolName: 'Write',
      input: { file_path: '/test/workspace/report.md', content: 'x' },
      localAccess: { allowAskingUser: true, rememberedGrantScope: null },
    })));
    expect(withoutScope.grant?.project).toBe(false);
    expect(withoutScope.rememberKey).toBeUndefined();
  });

  it('mcp_mutation card: project button rides the scope', () => {
    const withScope = expectPrompt(runPreToolUseChecks(createInput({
      toolName: 'mcp__linear__createIssue',
      input: { title: 'Bug' },
      activeSourceSlugs: ['linear'],
      allSourceSlugs: ['linear'],
    })));
    expect(withScope.promptType).toBe('mcp_mutation');
    expect(withScope.grant?.project).toBe(true);
    expect(withScope.rememberKey?.pattern).toBe('mcp__linear__createIssue');

    const withoutScope = expectPrompt(runPreToolUseChecks(createInput({
      toolName: 'mcp__linear__createIssue',
      input: { title: 'Bug' },
      activeSourceSlugs: ['linear'],
      allSourceSlugs: ['linear'],
      localAccess: { allowAskingUser: true, rememberedGrantScope: null },
    })));
    expect(withoutScope.grant?.project).toBe(false);
    expect(withoutScope.rememberKey).toBeUndefined();
  });

  it('a remembered grant still suppresses the card through the same key', () => {
    mockRememberedGrants.push({
      scopeKey: scopeKeyOf(SCOPE), kind: 'command_prefix', pattern: 'npm test', label: 'npm test',
    });
    const result = runPreToolUseChecks(createInput({ input: { command: 'env FOO=1 npm test' } }));
    expect(result.type).toBe('allow');
  });
});

// Re-export guards: the grant key helper used by the store mock above.
describe('mock-store key consistency', () => {
  it('commandGrantKey matches the real-head key the cards carry', () => {
    expect(commandGrantKey('env FOO=1 npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('sudo -u deploy git pull')).toEqual({ pattern: 'git pull', match: 'prefix' });
  });
});
