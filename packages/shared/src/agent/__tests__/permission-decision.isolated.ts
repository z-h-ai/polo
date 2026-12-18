/**
 * POO-425 U6: `applyPermissionDecision` — the ONE landing place for a
 * permission answer, shared by BOTH backends (spec rule 14).
 *
 * Part A pins the decision matrix at the unit level (fake session store +
 * dedicated temp project store). Part B proves the rule-14 parity: a real
 * PiAgent and a real ClaudeAgent, seeded with the SAME pending request and
 * answered with the SAME `(allowed, alwaysAllow, options)`, end up with the
 * SAME memory — session folder keys, command whitelist, and a project-store
 * entry each — and that a project answer with NO bound scope falls back to
 * the session level on both.
 *
 * The persistent store is redirected into a temp CONFIG_DIR (the module
 * singleton binds CONFIG_DIR at import time), so no test touches the real
 * `~/.polo-ai`.
 */
import { describe, it, expect, afterAll, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homedir } from 'node:os';

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo425-decision-config-'));
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR;

const { PermissionManager } = await import('../core/permission-manager.ts');
const { applyPermissionDecision, rememberedGrantScopeOf } = await import('../core/permission-decision.ts');
const { rememberedGrantsStore } = await import('../core/remembered-grants-store.ts');
const { scopeKeyOf } = await import('../core/remembered-grants.ts');
const { createMockBackendConfig, createMockWorkspace, createMockSession } = await import('./test-utils.ts');
// The redirected CONFIG_DIR needs the config-defaults file ClaudeAgent reads
// at construction (ensureConfigDir normally seeds it at app startup).
const { ensureConfigDir } = await import('../../config/storage.ts');
ensureConfigDir();

afterAll(() => {
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true });
});

const HOME = homedir();
const APP_FOLDER_ROOT = `${HOME}/Library/Containers/com.tencent.xinWeChat`;

// ============================================================
// Real Claude SDK mock — respondToPermission never queries, but the
// constructor wires hooks through the module.
// ============================================================

const sdk = await import('@anthropic-ai/claude-agent-sdk');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: () => ({
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'result',
        subtype: 'success',
        result: 'unit',
        usage: { input_tokens: 0, output_tokens: 0 },
        total_cost_usd: 0,
        duration_ms: 0,
        duration_api_ms: 0,
        num_turns: 1,
        session_id: 'poo425-decision-sdk-unit',
      };
    },
    close() {},
  }),
}));

const { ClaudeAgent } = await import('../claude-agent.ts');
const { PiAgent } = await import('../pi-agent.ts');

/** The dynamically-imported PermissionManager class as a type. */
type PMInstance = InstanceType<typeof PermissionManager>;

// ============================================================
// Test doubles
// ============================================================

/** Recording session store standing in for the PermissionManager slice. */
function makeRecordingStore() {
  const folders: string[] = [];
  const commands: string[] = [];
  const domains: string[] = [];
  return {
    folders,
    commands,
    domains,
    rememberFolder(folderKey: string) {
      folders.push(folderKey);
    },
    resolveLegacyAlwaysAllowTarget(baseCommand: string, _command: string) {
      if (baseCommand === 'curl' || baseCommand === 'wget') {
        return baseCommand === 'curl' ? { kind: 'domain' as const, key: 'example.com' } : null;
      }
      const DANGEROUS = new Set(['rm', 'sudo']);
      return DANGEROUS.has(baseCommand) ? null : { kind: 'command' as const, key: baseCommand };
    },
    whitelistCommand(baseCommand: string) {
      commands.push(baseCommand);
    },
    whitelistDomain(domain: string) {
      domains.push(domain);
    },
  };
}

type RecordingStore = ReturnType<typeof makeRecordingStore>;

const WORKSPACE_SCOPE = { kind: 'workspace' as const, workspaceId: 'ws-decision', label: 'Decision WS' };

describe('POO-425 applyPermissionDecision (decision matrix)', () => {
  it('deny and once write NOTHING anywhere', () => {
    for (const [allowed, alwaysAllow, options] of [
      [false, false, undefined],
      [false, true, undefined],
      [true, false, undefined],
      [true, false, { persistent: true }],
    ] as const) {
      const store = makeRecordingStore();
      const result = applyPermissionDecision({
        allowed,
        alwaysAllow,
        ...(options ? { options } : {}),
        promptType: 'local_folder_access',
        toolName: 'Read',
        command: APP_FOLDER_ROOT,
        baseCommand: 'Read',
        folderKeys: [APP_FOLDER_ROOT],
        grant: { session: true, project: true },
        rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
        permissionManager: store,
        scope: WORKSPACE_SCOPE,
      });
      expect(result.projectWritten).toBe(false);
      expect(store.folders).toEqual([]);
      expect(store.commands).toEqual([]);
      expect(store.domains).toEqual([]);
    }
    // The dedicated temp store stays empty too.
    expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(WORKSPACE_SCOPE))).toBeUndefined();
  });

  it('session on a location card writes the FOLDER KEYS only', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      promptType: 'local_folder_access',
      toolName: 'Read',
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      folderKeys: [APP_FOLDER_ROOT],
      grant: { session: true, project: true },
      rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(result).toEqual({ level: 'session', projectWritten: false });
    expect(store.folders).toEqual([APP_FOLDER_ROOT]);
    expect(store.commands).toEqual([]);
    expect(store.domains).toEqual([]);
  });

  it('session on an ordinary bash card keeps the legacy command whitelist write', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      promptType: 'bash',
      toolName: 'Bash',
      command: 'npm run build',
      baseCommand: 'npm',
      grant: { session: true, project: true, projectTarget: { kind: 'command_prefix', command: 'npm run' } },
      rememberKey: { kind: 'command_prefix', pattern: 'npm run', label: 'npm run' },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(result.level).toBe('session');
    expect(store.commands).toEqual(['npm']);
    expect(store.folders).toEqual([]);
  });

  it('session on a curl card whitelists the DOMAIN', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      promptType: 'bash',
      toolName: 'Bash',
      command: 'curl https://example.com/x',
      baseCommand: 'curl',
      grant: { session: true, project: true },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(result.level).toBe('session');
    expect(store.domains).toEqual(['example.com']);
    expect(store.commands).toEqual([]);
  });

  it('a session answer on a card that never offered the session level writes nothing', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      promptType: 'bash',
      toolName: 'Bash',
      command: 'python scripts/x.py',
      baseCommand: 'python',
      grant: { session: false, project: false },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(result.level).toBe('session');
    expect(store.commands).toEqual([]);
    expect(store.folders).toEqual([]);
  });

  it('project writes the rememberKey into the bound scope — and NOT the session memory', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'local_folder_access',
      toolName: 'Read',
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      folderKeys: [APP_FOLDER_ROOT],
      grant: { session: true, project: true },
      rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(result).toEqual({ level: 'project', projectWritten: true });
    const group = rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(WORKSPACE_SCOPE));
    expect(group).toBeDefined();
    expect(group!.label).toBe('Decision WS');
    expect(group!.grants).toEqual([expect.objectContaining({ kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' })]);
    expect(store.folders).toEqual([]);
    expect(store.commands).toEqual([]);

    // Upsert: the same key re-granted only refreshes createdAt.
    applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'local_folder_access',
      toolName: 'Read',
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      folderKeys: [APP_FOLDER_ROOT],
      grant: { session: true, project: true },
      rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(WORKSPACE_SCOPE))!.grants).toHaveLength(1);
  });

  it('project with NO bound scope falls back to the session-level write', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'local_folder_access',
      toolName: 'Read',
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      folderKeys: [APP_FOLDER_ROOT],
      grant: { session: true, project: true },
      rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
      permissionManager: store,
      scope: null,
    });
    expect(result).toEqual({ level: 'project', projectWritten: false });
    // The fallback IS the session write.
    expect(store.folders).toEqual([APP_FOLDER_ROOT]);
    expect(store.commands).toEqual([]);
  });

  it('a FAILED project write falls back to the session-level write', () => {
    const store = makeRecordingStore();
    const failingStore = {
      add: () => {
        throw new Error('disk on fire');
      },
    };
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'cargo build',
      baseCommand: 'cargo',
      grant: { session: true, project: true },
      rememberKey: { kind: 'command_prefix', pattern: 'cargo build', label: 'cargo build' },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
      projectStore: failingStore as unknown as Parameters<typeof applyPermissionDecision>[0]['projectStore'],
    });
    expect(result).toEqual({ level: 'project', projectWritten: false });
    expect(store.commands).toEqual(['cargo']);
  });

  it('a project answer on a card that never offered the project level degrades to the session write', () => {
    const store = makeRecordingStore();
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'python scripts/x.py',
      baseCommand: 'python',
      grant: { session: false, project: false },
      permissionManager: store,
      scope: WORKSPACE_SCOPE,
    });
    expect(result.projectWritten).toBe(false);
    // Not even the session write: the card offered NO level.
    expect(store.commands).toEqual([]);
  });

  it('a project answer without a rememberKey writes nothing persistent', () => {
    const store = makeRecordingStore();
    const scope = { kind: 'workspace' as const, workspaceId: 'ws-no-key', label: 'No Key WS' };
    const result = applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: 'bash',
      toolName: 'Bash',
      command: 'npm run build',
      baseCommand: 'npm',
      grant: { session: true, project: true },
      permissionManager: store,
      scope,
    });
    expect(result.projectWritten).toBe(false);
    // The persistent part is dropped; the session part (grant.session true)
    // still lands — same as an old server silently degrading the answer.
    expect(store.commands).toEqual(['npm']);
    expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope))).toBeUndefined();
  });

  it('rememberedGrantScopeOf reads the BaseAgent field structurally (null-safe)', () => {
    expect(rememberedGrantScopeOf(null)).toBeNull();
    expect(rememberedGrantScopeOf(undefined)).toBeNull();
    expect(rememberedGrantScopeOf({})).toBeNull();
    expect(rememberedGrantScopeOf({ rememberedGrantScope: WORKSPACE_SCOPE })).toEqual(WORKSPACE_SCOPE);
  });
});

// ============================================================
// Rule-14 parity: both backends land the same answer into the same memory
// ============================================================

describe('POO-425 rule 14: Pi and Claude write the SAME memory for the SAME answer', () => {
  function seedPending(agent: unknown, requestId: string, pending: Record<string, unknown>): void {
    (agent as { pendingPermissions: Map<string, Record<string, unknown>> }).pendingPermissions.set(requestId, pending);
  }

  function makeAgents(idSuffix: string) {
    const claude = new ClaudeAgent({
      ...createMockBackendConfig({
        workspace: createMockWorkspace({ rootPath: `/tmp/poo425-decision-claude-${idSuffix}` }),
        session: createMockSession({ id: `poo425-decision-claude-${idSuffix}`, workspaceRootPath: `/tmp/poo425-decision-claude-${idSuffix}`, workingDirectory: `/tmp/poo425-decision-claude-${idSuffix}` }),
        canonicalSkills: { load: async () => [], authorize: async () => {}, finish: async () => {} },
      }),
      sessionCallbackOwnerToken: `poo425-decision-claude-owner-${idSuffix}`,
    });
    const pi = new PiAgent({
      provider: 'pi',
      workspace: { id: `ws-poo425-decision-${idSuffix}`, name: 'Decision', rootPath: `/tmp/poo425-decision-pi-${idSuffix}` } as never,
      session: {
        id: `poo425-decision-pi-${idSuffix}`,
        workspaceRootPath: `/tmp/poo425-decision-pi-${idSuffix}`,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      } as never,
      isHeadless: true,
    });
    return { claude, pi };
  }

  function pmOf(agent: unknown): PMInstance {
    return (agent as { permissionManager: PMInstance }).permissionManager;
  }

  it('session answers: same folder-key write, same command whitelist, no project entry', () => {
    const scope = { kind: 'workspace' as const, workspaceId: 'ws-parity-session', label: 'Parity Session WS' };
    const { claude, pi } = makeAgents('session');
    claude.setRememberedGrantScope(scope);
    pi.setRememberedGrantScope(scope);

    const grant = { session: true, project: true };
    // Location card
    seedPending(pi, 'pi-folder', {
      resolve: () => {},
      toolName: 'Read',
      promptType: 'local_folder_access',
      folderKeys: [APP_FOLDER_ROOT],
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      grant,
      rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
    });
    seedPending(claude, 'perm-folder', {
      resolve: () => {},
      toolName: 'Read',
      type: 'local_folder_access',
      folderKeys: [APP_FOLDER_ROOT],
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      grant,
      rememberKey: { kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' },
    });
    // Ordinary bash card
    seedPending(pi, 'pi-bash', {
      resolve: () => {},
      toolName: 'Bash',
      promptType: 'bash',
      command: 'npm run build',
      baseCommand: 'npm',
      grant,
      rememberKey: { kind: 'command_prefix', pattern: 'npm run', label: 'npm run' },
    });
    seedPending(claude, 'perm-bash', {
      resolve: () => {},
      toolName: 'Bash',
      type: 'bash',
      command: 'npm run build',
      baseCommand: 'npm',
      grant,
      rememberKey: { kind: 'command_prefix', pattern: 'npm run', label: 'npm run' },
    });

    pi.respondToPermission('pi-folder', true, true);
    claude.respondToPermission('perm-folder', true, true);
    pi.respondToPermission('pi-bash', true, true);
    claude.respondToPermission('perm-bash', true, true);

    for (const agent of [pi, claude]) {
      const pm = pmOf(agent);
      expect(pm.isFolderRemembered(APP_FOLDER_ROOT)).toBe(true);
      expect(pm.isCommandWhitelisted('npm')).toBe(true);
      expect(pm.getWhitelistedDomains().size).toBe(0);
    }
    // Session answers never touch the persistent store.
    expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope))).toBeUndefined();

    claude.destroy();
    pi.destroy();
  });

  it('project answers: both backends write an identical app_folder entry into the store', () => {
    const scopePi = { kind: 'workspace' as const, workspaceId: 'ws-parity-pi', label: 'Parity Pi WS' };
    const scopeClaude = { kind: 'workspace' as const, workspaceId: 'ws-parity-claude', label: 'Parity Claude WS' };
    const { claude, pi } = makeAgents('project');
    claude.setRememberedGrantScope(scopeClaude);
    pi.setRememberedGrantScope(scopePi);

    const grant = { session: true, project: true };
    const rememberKey = { kind: 'app_folder' as const, pattern: APP_FOLDER_ROOT, label: '微信' };
    seedPending(pi, 'pi-persist', {
      resolve: () => {},
      toolName: 'Read',
      promptType: 'local_folder_access',
      folderKeys: [APP_FOLDER_ROOT],
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      grant,
      rememberKey,
    });
    seedPending(claude, 'perm-persist', {
      resolve: () => {},
      toolName: 'Read',
      type: 'local_folder_access',
      folderKeys: [APP_FOLDER_ROOT],
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      grant,
      rememberKey,
    });

    pi.respondToPermission('pi-persist', true, true, { persistent: true });
    claude.respondToPermission('perm-persist', true, true, { persistent: true });

    const piGroup = rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scopePi));
    const claudeGroup = rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scopeClaude));
    expect(piGroup?.label).toBe('Parity Pi WS');
    expect(claudeGroup?.label).toBe('Parity Claude WS');
    // Identical grant entries (createdAt may differ by clock skew — compare
    // the identity fields).
    const grantOf = (g: typeof piGroup) => g?.grants.map(({ kind, pattern, label, match }) => ({ kind, pattern, label, match }));
    expect(grantOf(piGroup)).toEqual([{ kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信', match: undefined }]);
    expect(grantOf(claudeGroup)).toEqual(grantOf(piGroup));

    // The project level does NOT double-write the session memory on either backend.
    for (const agent of [pi, claude]) {
      expect(pmOf(agent).isFolderRemembered(APP_FOLDER_ROOT)).toBe(false);
    }

    claude.destroy();
    pi.destroy();
  });

  it('scope-less project answers fall back to the SESSION write on BOTH backends (no store entry)', () => {
    const scope = { kind: 'workspace' as const, workspaceId: 'ws-parity-null', label: 'Parity Null WS' };
    const { claude, pi } = makeAgents('nullscope');
    // NO scope bound on either agent (rememberedGrantScopeOf → null).

    const grant = { session: true, project: true };
    const rememberKey = { kind: 'app_folder' as const, pattern: APP_FOLDER_ROOT, label: '微信' };
    seedPending(pi, 'pi-null', {
      resolve: () => {},
      toolName: 'Read',
      promptType: 'local_folder_access',
      folderKeys: [APP_FOLDER_ROOT],
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      grant,
      rememberKey,
    });
    seedPending(claude, 'perm-null', {
      resolve: () => {},
      toolName: 'Read',
      type: 'local_folder_access',
      folderKeys: [APP_FOLDER_ROOT],
      command: APP_FOLDER_ROOT,
      baseCommand: 'Read',
      grant,
      rememberKey,
    });

    pi.respondToPermission('pi-null', true, true, { persistent: true });
    claude.respondToPermission('perm-null', true, true, { persistent: true });

    // Both degraded to the session folder memory.
    for (const agent of [pi, claude]) {
      expect(pmOf(agent).isFolderRemembered(APP_FOLDER_ROOT)).toBe(true);
    }
    // …and nothing landed in the persistent store for that scope.
    expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope))).toBeUndefined();

    claude.destroy();
    pi.destroy();
  });
});
