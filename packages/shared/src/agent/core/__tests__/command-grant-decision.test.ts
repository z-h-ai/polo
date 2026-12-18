/**
 * POO-425 review B1/M2/L6/L4/L5 — end to end: a remembered 「以后都不再问」
 * grant lands through `applyPermissionDecision` into a REAL temp-backed
 * store, and the pipeline consults it through a REAL PermissionManager. The
 * wrapper-command gaps the review found must NOT come back: a remembered
 * `npm test` never covers `env rm -rf x` or `env FOO=2 git push --force`,
 * and a remembered non-`-u` key never covers `sudo -u root cat /etc/shadow`.
 *
 * No module mocks: the store is created against a temp file, the
 * PermissionManager is the real class, and CONFIG_DIR is redirected before
 * import so the module singleton never touches `~/.polo-ai`.
 */
import { describe, it, expect, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo425-cmdgrant-config-'));
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR;

const { applyPermissionDecision } = await import('../permission-decision.ts');
const { PermissionManager } = await import('../permission-manager.ts');
const { createRememberedGrantsStore } = await import('../remembered-grants-store.ts');
type RememberedGrantsStore = import('../remembered-grants-store.ts').RememberedGrantsStore;
const { scopeKeyOf, commandRememberability } = await import('../remembered-grants.ts');
type RememberedGrantScope = import('../remembered-grants.ts').RememberedGrantScope;
const { shouldPromptInAskMode } = await import('../pre-tool-use.ts');

afterAll(() => {
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true });
});

const SCOPE: RememberedGrantScope = {
  kind: 'project', productSpaceId: 'space-e2e', projectId: 'proj-e2e', label: '端到端项目',
};

let store: RememberedGrantsStore;
let storePath: string;
let storeDir: string;
let permissionManager: InstanceType<typeof PermissionManager>;

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'poo425-cmdgrant-store-'));
  storePath = join(storeDir, 'remembered-grants.json');
  store = createRememberedGrantsStore({ filePath: storePath });
  permissionManager = new PermissionManager({
    workspaceId: 'e2e-workspace',
    sessionId: 'e2e-cmdgrant-session',
    workingDirectory: '/test/workspace',
    plansFolderPath: '/test/workspace/plans',
  });
});

/** The pipeline's ask-mode decision for `command` against the live store. */
function askCard(command: string) {
  return shouldPromptInAskMode(
    'Bash',
    { command },
    permissionManager,
    { workspaceRootPath: '/test/workspace', activeSourceSlugs: [] },
    undefined,
    undefined,
    {
      scope: SCOPE,
      hasFile: (absPath: string) => store.hasFile(SCOPE, absPath),
      hasCommand: (cmd: string) => store.hasCommand(SCOPE, cmd),
      hasTool: (toolName: string) => store.hasTool(SCOPE, toolName),
    },
  );
}

describe('remembered grants vs. wrapper commands (end to end)', () => {
  it('remembering `npm test` auto-allows `npm test` but NOT wrapper-hidden dangerous commands', () => {
    store.add(SCOPE, { kind: 'command_prefix', pattern: 'npm test', label: 'npm test' });

    // Control: the remembered class itself no longer prompts (rule 06).
    expect(askCard('npm test')).toBeNull();

    // The review's core attack: dangerous commands under wrappers must
    // still prompt — the remembered `npm test` class cannot cover them.
    expect(askCard('env rm -rf x')).not.toBeNull();
    expect(askCard('env FOO=2 git push --force')).not.toBeNull();
    expect(askCard('time rm -rf ./build')).not.toBeNull();
    expect(askCard('sudo -u root cat /etc/shadow')).not.toBeNull();

    // The store only contains the intended class.
    expect(store.list()[0]?.grants).toEqual([expect.objectContaining({ kind: 'command_prefix', pattern: 'npm test' })]);
  });

  it('the `env FOO=2 git push --force` card offers NO remember button and stores nothing', () => {
    expect(commandRememberability('env FOO=2 git push --force')).toEqual({
      session: false,
      project: false,
      reason: expect.any(String),
    });
    const card = askCard('env FOO=2 git push --force');
    expect(card).not.toBeNull();
    expect(card?.grant).toEqual({ session: false, project: false });
    expect(card?.rememberKey).toBeUndefined();
  });

  it('a `sudo -u deploy git pull` card remembers `git pull` — never the `-u` option value', () => {
    const card = askCard('sudo -u deploy git pull');
    expect(card).not.toBeNull();
    expect(card?.rememberKey?.pattern).toBe('git pull');

    // Land that answer as a project grant, then re-ask the sudo variant of
    // a DIFFERENT command: the remembered key must not cover it.
    applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'sudo -u deploy git pull',
      baseCommand: permissionManager.getBaseCommand('sudo -u deploy git pull'),
      grant: card?.grant,
      rememberKey: card?.rememberKey,
      permissionManager,
      scope: SCOPE,
      projectStore: store,
    });
    expect(store.hasCommand(SCOPE, 'sudo -u deploy git pull')).toBe(true);
    expect(store.hasCommand(SCOPE, 'sudo -u root cat /etc/shadow')).toBe(false);
    expect(askCard('sudo -u root cat /etc/shadow')).not.toBeNull();
  });

  it('remembering a NON-`-u` key (e.g. `ls`) leaves `sudo -u root cat /etc/shadow` prompting', () => {
    store.add(SCOPE, { kind: 'command_prefix', pattern: 'ls', label: 'ls' });
    expect(askCard('sudo -u root cat /etc/shadow')).not.toBeNull();
  });

  it('the pipeline card and the store agree on the key for a wrapper+assignment command', () => {
    const card = askCard('env FOO=1 npm test');
    expect(card?.rememberKey?.pattern).toBe('npm test');
    applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'env FOO=1 npm test',
      baseCommand: permissionManager.getBaseCommand('env FOO=1 npm test'),
      grant: card?.grant,
      rememberKey: card?.rememberKey,
      permissionManager,
      scope: SCOPE,
      projectStore: store,
    });
    // The stored class covers BOTH the wrapped and the plain spelling.
    expect(store.hasCommand(SCOPE, 'npm test')).toBe(true);
    expect(askCard('npm test')).toBeNull();
  });
});

describe('decision fallback gates (review L4, real PermissionManager)', () => {
  it('a project answer with NO scope and grant.session=false writes NO whitelist', () => {
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'npm run build',
      baseCommand: 'npm',
      grant: { session: false, project: true },
      rememberKey: { kind: 'command_prefix', pattern: 'npm run', label: 'npm run' },
      permissionManager,
      scope: null,
    });
    expect(result).toEqual({ level: 'project', projectWritten: false });
    expect(permissionManager.isCommandWhitelisted('npm')).toBe(false);
    expect(permissionManager.getWhitelistedDomains().size).toBe(0);
  });

  it('the same answer WITH grant.session=true still degrades to the session whitelist', () => {
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'npm run build',
      baseCommand: 'npm',
      grant: { session: true, project: true },
      rememberKey: { kind: 'command_prefix', pattern: 'npm run', label: 'npm run' },
      permissionManager,
      scope: null,
    });
    expect(result.projectWritten).toBe(false);
    expect(permissionManager.isCommandWhitelisted('npm')).toBe(true);
  });

  it('a FAILED project write with grant.session=false writes NO whitelist either', () => {
    const failingStore = {
      add: () => {
        throw new Error('disk on fire');
      },
    };
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'local_folder_access',
      toolName: 'Read',
      command: '/Users/test/Library/Containers/com.apple.mail',
      baseCommand: 'Read',
      folderKeys: ['/Users/test/Library/Containers/com.apple.mail'],
      grant: { session: false, project: true },
      rememberKey: { kind: 'app_folder', pattern: '/Users/test/Library/Containers/com.apple.mail', label: '邮件' },
      permissionManager,
      scope: SCOPE,
      projectStore: failingStore as unknown as Parameters<typeof applyPermissionDecision>[0]['projectStore'],
    });
    expect(result.projectWritten).toBe(false);
    expect(permissionManager.isFolderRemembered('/Users/test/Library/Containers/com.apple.mail')).toBe(false);
  });
});

describe('store input validation (review L5, end to end)', () => {
  it('rejects every invalid add input and the file stays valid', () => {
    expect(() => store.add(SCOPE, { kind: 'not-a-kind' as never, pattern: '/x', label: 'x' })).toThrow(/kind/);
    expect(() => store.add(SCOPE, { kind: 'file', pattern: '', label: 'x' })).toThrow(/pattern/);
    expect(() => store.add(SCOPE, { kind: 'file', pattern: `/${'a'.repeat(4097)}`, label: 'x' })).toThrow(/pattern/);
    expect(() => store.add(SCOPE, { kind: 'file', pattern: '/x', label: 42 as unknown as string })).toThrow(/label/);
    expect(() => store.add(SCOPE, { kind: 'file', pattern: '/x', label: 'x', match: 'sometimes' as never })).toThrow(/match/);

    // The valid grant written first is intact and readable.
    store.add(SCOPE, { kind: 'command_prefix', pattern: 'npm test', label: 'npm test' });
    expect(store.hasCommand(SCOPE, 'npm test')).toBe(true);
    expect(store.list()[0]?.grants).toHaveLength(1);
    expect(scopeKeyOf(SCOPE)).toBeDefined();
  });
});

describe('「允许一次」 on a location card covers the rest of the turn (real-client follow-up)', () => {
  const pm = new PermissionManager({
    sessionId: 'allow-once-turn',
    permissionMode: 'allow-all',
    workspaceRootPath: tmpdir(),
    workingDirectory: tmpdir(),
    activeSourceSlugs: [],
  } as never);

  function decide(overrides: Partial<Parameters<typeof applyPermissionDecision>[0]>) {
    const seen: string[][] = [];
    applyPermissionDecision({
      allowed: true,
      alwaysAllow: false,
      toolName: 'Read',
      command: '',
      baseCommand: '',
      permissionManager: pm,
      scope: null,
      onAllowOnceForTurn: (keys) => seen.push(keys),
      ...overrides,
    });
    return seen;
  }

  it('a memory-capable location card hands its folder keys to the agent', () => {
    expect(decide({
      promptType: 'local_folder_access',
      folderKeys: ['/Users/me/Library/Containers/com.a'],
      grant: { session: true, project: false },
    })).toEqual([['/Users/me/Library/Containers/com.a']]);
  });

  it('ask-once-only cards (delete / move, whole-computer search) hand over nothing', () => {
    expect(decide({
      promptType: 'local_folder_access',
      folderKeys: ['/Users/me/Library/Containers/com.a'],
      grant: { session: false, project: false },
    })).toEqual([]);
    expect(decide({ promptType: 'computer_search', folderKeys: ['/x'], grant: { session: false, project: false } })).toEqual([]);
  });

  it('legacy cards (no grant) and non-location cards are unchanged', () => {
    expect(decide({ promptType: 'local_folder_access', folderKeys: ['/Users/me/Downloads'] })).toEqual([]);
    expect(decide({ promptType: 'bash', command: 'npm test', baseCommand: 'npm', grant: { session: true, project: false } })).toEqual([]);
  });

  it('session / project levels never use the turn path', () => {
    expect(decide({
      allowed: true,
      alwaysAllow: true,
      promptType: 'local_folder_access',
      folderKeys: ['/Users/me/Library/Containers/com.a'],
      grant: { session: true, project: false },
    })).toEqual([]);
  });
});
