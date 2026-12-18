/**
 * POO-179 permission presentation metadata (`canRememberForSession`) and
 * POO-425 four-level grants (U6).
 *
 * POO-179 contract (unchanged for the pure PM matrix): the field is READ-ONLY
 * presentation metadata — it only decides whether the renderer may show a
 * remember action, is not an authorization credential, and never enters
 * `PermissionResponseOptions` on its own.
 *
 * POO-425 contract (rule 14): BOTH backends derive `canRememberForSession`
 * from the pipeline's `grant.session` (one source — no more per-backend
 * computation) and land every answer through the shared
 * `applyPermissionDecision`:
 * - location cards carry `subject` + `grant`; Pi and Claude publish IDENTICAL
 *   request fields for the same input;
 * - 「这次对话都允许」 writes the session memory (folder keys for location
 *   cards, command/domain whitelists for ordinary cards) on both backends;
 * - 「以后都不再问」 (`options.persistent`) writes the project-level
 *   remembered-grants store when the scope is bound; a scope-less answer
 *   falls back to the session level; a card that never offered the level
 *   writes NOTHING;
 * - personal folders no longer produce cards (decision 1); the three asking
 *   card types convert to rule-12 refusals in unattended sessions.
 *
 * Runs against the REAL PermissionManager, the REAL canonical
 * `shouldPromptInAskMode`, and the REAL Claude/Pi prompt emitters. External
 * SDK/IPC boundaries are mocked; `canRememberForSession` itself never is.
 */
import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, PermissionGrantOptions } from '@polo-ai/core/types';

// POO-425 U6: bind the persistent remembered-grants store to a TEMP config
// dir BEFORE any module under test loads — the store singleton captures
// CONFIG_DIR at import time.
const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo425-u6-config-'));
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR;

const { PermissionManager } = await import('../core/permission-manager.ts');
const { shouldPromptInAskMode } = await import('../core/pre-tool-use.ts');
const { rememberedGrantsStore } = await import('../core/remembered-grants-store.ts');
const { scopeKeyOf } = await import('../core/remembered-grants.ts');
const { initializeModeState, cleanupModeState } = await import('../mode-manager.ts');
const { createMockBackendConfig, createMockWorkspace, createMockSession } = await import('./test-utils.ts');
// The redirected CONFIG_DIR needs the config-defaults file ClaudeAgent reads
// at construction (ensureConfigDir normally seeds it at app startup).
const { ensureConfigDir } = await import('../../config/storage.ts');
ensureConfigDir();

afterAll(() => {
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true });
});

const TEST_SESSION_ID = 'poo179-presentation-metadata';
const HOME = homedir();

/** The WeChat container — the app-folder fixture (a per-child catalog entry). */
const APP_FOLDER_ROOT = `${HOME}/Library/Containers/com.tencent.xinWeChat`;
const APP_FOLDER_INPUT = { file_path: `${APP_FOLDER_ROOT}/Documents/x.txt` };

/**
 * Rule 14: what BOTH backends must publish for APP_FOLDER_INPUT with no
 * remembered-grant scope bound. `grant.project` is `scope != null` in the
 * pipeline — the project-offering variants assert it separately. A file-tool
 * card carries no shell command — `command` is asserted beside each match as
 * "empty" (Claude publishes '', Pi leaves it undefined; both backends keep
 * their long-standing convention for tools without a command) — and the
 * subject names the app by id for the renderer's locale lookup.
 */
const EXPECTED_APP_FOLDER_REQUEST = {
  toolName: 'Read',
  description: 'Access folder: 微信',
  type: 'local_folder_access',
  subject: { kind: 'app_folder', app: '微信', appId: 'wechat' },
  grant: { session: true, project: false },
  canRememberForSession: true,
  folderKeys: [APP_FOLDER_ROOT],
  folderPaths: [APP_FOLDER_ROOT],
};

// ============================================================
// Real Claude SDK mock (hook capture only — no network, no subprocess)
// ============================================================

const sdk = await import('@anthropic-ai/claude-agent-sdk');
type CapturedOptions = {
  hooks?: Record<string, Array<{ hooks: Array<(input: unknown, id: string, ctx: unknown) => Promise<unknown>> }>>;
};
let duringQuery: ((options: CapturedOptions) => Promise<void>) | undefined;
let captured: { options?: CapturedOptions } | undefined;
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ options }: { options?: CapturedOptions }) => {
    captured = { options };
    return {
      async *[Symbol.asyncIterator]() {
        if (duringQuery && options) await duringQuery(options);
        yield {
          type: 'result',
          subtype: 'success',
          result: 'unit',
          usage: { input_tokens: 0, output_tokens: 0 },
          total_cost_usd: 0,
          duration_ms: 0,
          duration_api_ms: 0,
          num_turns: 1,
          session_id: 'poo179-sdk-unit',
        };
      },
      close() {},
    };
  },
}));

const { ClaudeAgent } = await import('../claude-agent.ts');
const { PiAgent } = await import('../pi-agent.ts');

/** The dynamically-imported PermissionManager class as a type. */
type PMInstance = InstanceType<typeof PermissionManager>;

type PermissionRequestPayload = {
  requestId: string;
  toolName: string;
  command?: string;
  description: string;
  type?: string;
  canRememberForSession?: boolean;
  subject?: unknown;
  grant?: PermissionGrantOptions;
  folderKeys?: string[];
  folderPaths?: string[];
};

function makePermissionManager(sessionId = TEST_SESSION_ID): PMInstance {
  return new PermissionManager({
    workspaceId: 'test-workspace',
    sessionId,
    workingDirectory: '/test/workspace',
    plansFolderPath: '/test/workspace/plans',
  });
}

async function drain(turn: AsyncGenerator<AgentEvent>): Promise<void> {
  const errors: unknown[] = [];
  for await (const event of turn) if (event.type === 'error') errors.push(event);
  expect(errors).toEqual([]);
}

/** Canonical lookup result: null means the request would be auto-allowed. */
function canonicalPrompt(pm: PMInstance, toolName: string, input: Record<string, unknown>) {
  return shouldPromptInAskMode(toolName, input, pm, pm.getPermissionsContext(), '/test/workspace/plans');
}

describe('POO-179 permission presentation metadata (shared/agent side)', () => {
  let permissionManager: PMInstance;

  beforeEach(() => {
    cleanupModeState(TEST_SESSION_ID);
    initializeModeState(TEST_SESSION_ID, 'ask');
    permissionManager = makePermissionManager();
  });

  // ----------------------------------------------------------
  // Pure eligible matrix (PermissionManager, no agents involved)
  // ----------------------------------------------------------
  describe('resolveLegacyAlwaysAllowTarget (single legacy write source)', () => {
    it('returns the command target for a non-dangerous base command', () => {
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('npm', 'npm run build')).toEqual({
        kind: 'command',
        key: 'npm',
      });
    });

    it('returns the domain target for curl/wget with an extractable domain', () => {
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('curl', 'curl https://Example.com/x')).toEqual({
        kind: 'domain',
        key: 'Example.com',
      });
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('wget', 'wget http://example.org/f')).toEqual({
        kind: 'domain',
        key: 'example.org',
      });
    });

    it('returns null for curl/wget without a domain, dangerous bases, matching the legacy no-write branches', () => {
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('curl', 'curl')).toBeNull();
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('wget', 'wget --help')).toBeNull();
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('rm', 'rm -rf build')).toBeNull();
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('sudo', 'sudo apt-get update')).toBeNull();
    });
  });

  describe('canRememberForSession (pure presentation eligible matrix)', () => {
    it('bash non-dangerous non-empty base command is eligible', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command: 'npm run build',
          baseCommand: 'npm',
        }),
      ).toBe(true);
    });

    it('curl/wget with a domain is eligible; without a domain is false', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command: 'curl https://example.com/x',
          baseCommand: 'curl',
        }),
      ).toBe(true);
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command: 'curl',
          baseCommand: 'curl',
        }),
      ).toBe(false);
    });

    it('dangerous base command and empty command are false', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command: 'rm -rf build',
          baseCommand: 'rm',
        }),
      ).toBe(false);
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command: '',
          baseCommand: '',
        }),
      ).toBe(false);
    });

    it('mcp mutation with the exact full tool key is eligible', () => {
      const toolName = 'mcp__mysrv__createThing';
      expect(
        permissionManager.canRememberForSession({
          promptType: 'mcp_mutation',
          toolName,
          command: toolName,
          baseCommand: permissionManager.getBaseCommand(toolName),
        }),
      ).toBe(true);
    });

    it('file_write filepath base target does NOT match the toolName lookup: false', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'file_write',
          toolName: 'Write',
          command: '/test/workspace/notes/file.txt',
          baseCommand: permissionManager.getBaseCommand('/test/workspace/notes/file.txt'),
        }),
      ).toBe(false);
    });

    it('api mutation base method does NOT match the full method+path lookup: false', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'api_mutation',
          toolName: 'api_createRecord',
          command: 'POST /v1/records',
          baseCommand: permissionManager.getBaseCommand('POST /v1/records'),
        }),
      ).toBe(false);
    });

    it('admin approval is never session-remember eligible in the normal card', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'admin_approval',
          toolName: 'Bash',
          command: 'deploy --prod',
          baseCommand: 'deploy',
        }),
      ).toBe(false);
    });
  });

  // ----------------------------------------------------------
  // Real two-request lookups (real PermissionManager + canonical shouldPrompt)
  // ----------------------------------------------------------
  describe('real two-request lookup proof', () => {
    it('bash same base: first prompt → legacy respond writes base → second identical request auto-allows', () => {
      const first = canonicalPrompt(permissionManager, 'Bash', { command: 'npm run build' });
      expect(first?.promptType).toBe('bash');
      expect(
        permissionManager.canRememberForSession({
          promptType: first!.promptType,
          toolName: 'Bash',
          command: first!.command!,
          baseCommand: permissionManager.getBaseCommand(first!.command!),
        }),
      ).toBe(true);

      // Legacy respond side effect (exactly what ClaudeAgent.respondToPermission does)
      const target = permissionManager.resolveLegacyAlwaysAllowTarget(
        permissionManager.getBaseCommand(first!.command!),
        first!.command!,
      );
      expect(target).toEqual({ kind: 'command', key: 'npm' });
      permissionManager.whitelistCommand(target!.key);

      expect(canonicalPrompt(permissionManager, 'Bash', { command: 'npm run build' })).toBeNull();
      // A different base command in the same session still prompts
      expect(canonicalPrompt(permissionManager, 'Bash', { command: 'cargo build' })?.promptType).toBe('bash');
    });

    it('bash eligibility does not cross sessions', () => {
      const other = makePermissionManager(`${TEST_SESSION_ID}-other`);
      other.whitelistCommand('npm');
      // The other session's whitelist is not consulted here
      expect(canonicalPrompt(permissionManager, 'Bash', { command: 'npm run build' })?.promptType).toBe('bash');
      expect(canonicalPrompt(other, 'Bash', { command: 'npm run build' })).toBeNull();
    });

    it('curl same domain: legacy domain write makes only the SAME domain auto-allow', () => {
      const command = 'curl https://example.com/x';
      const first = canonicalPrompt(permissionManager, 'Bash', { command });
      expect(first?.promptType).toBe('bash');
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command,
          baseCommand: 'curl',
        }),
      ).toBe(true);

      permissionManager.whitelistDomain('example.com');
      expect(canonicalPrompt(permissionManager, 'Bash', { command })).toBeNull();
      // A different domain still prompts
      expect(
        canonicalPrompt(permissionManager, 'Bash', { command: 'curl https://other.example.net/x' })?.promptType,
      ).toBe('bash');
    });

    it('curl without a domain is not eligible and the legacy respond writes no domain', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command: 'curl --help',
          baseCommand: 'curl',
        }),
      ).toBe(false);
      // Legacy respond: no domain extracted → no write
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('curl', 'curl --help')).toBeNull();
      expect(permissionManager.getWhitelistedDomains().size).toBe(0);
    });

    it('dangerous base command: no eligibility, no legacy write, second request still prompts', () => {
      const command = 'rm -rf build';
      const first = canonicalPrompt(permissionManager, 'Bash', { command });
      expect(first?.promptType).toBe('bash');
      expect(
        permissionManager.canRememberForSession({
          promptType: 'bash',
          toolName: 'Bash',
          command,
          baseCommand: 'rm',
        }),
      ).toBe(false);
      expect(permissionManager.resolveLegacyAlwaysAllowTarget('rm', command)).toBeNull();
      expect(permissionManager.getWhitelistedCommands().size).toBe(0);
      expect(canonicalPrompt(permissionManager, 'Bash', { command })?.promptType).toBe('bash');
    });

    it('mcp exact tool key: eligible, only the SAME tool inherits', () => {
      const toolName = 'mcp__mysrv__createThing';
      const first = canonicalPrompt(permissionManager, toolName, { thing: 'a' });
      expect(first?.promptType).toBe('mcp_mutation');
      expect(first?.command).toBe(toolName);
      expect(
        permissionManager.canRememberForSession({
          promptType: 'mcp_mutation',
          toolName,
          command: first!.command!,
          baseCommand: permissionManager.getBaseCommand(first!.command!),
        }),
      ).toBe(true);

      // Legacy respond writes the resolved base command (= full tool key here)
      const target = permissionManager.resolveLegacyAlwaysAllowTarget(
        permissionManager.getBaseCommand(first!.command!),
        first!.command!,
      );
      expect(target).toEqual({ kind: 'command', key: toolName });
      permissionManager.whitelistCommand(target!.key);

      expect(canonicalPrompt(permissionManager, toolName, { thing: 'b' })).toBeNull();
      const otherTool = 'mcp__mysrv__deleteThing';
      expect(canonicalPrompt(permissionManager, otherTool, { thing: 'c' })?.promptType).toBe('mcp_mutation');
      expect(
        permissionManager.canRememberForSession({
          promptType: 'mcp_mutation',
          toolName: otherTool,
          command: otherTool,
          baseCommand: permissionManager.getBaseCommand(otherTool),
        }),
      ).toBe(true);
    });

    it('file_write: ineligible, yet the legacy respond still writes the filepath base target (old mismatch NOT repaired)', () => {
      const filePath = '/test/workspace/notes/file.txt';
      const first = canonicalPrompt(permissionManager, 'Write', { file_path: filePath });
      expect(first?.promptType).toBe('file_write');
      expect(first?.command).toBe(filePath);
      const baseCommand = permissionManager.getBaseCommand(first!.command!);
      expect(
        permissionManager.canRememberForSession({ promptType: 'file_write', toolName: 'Write', command: first!.command!, baseCommand }),
      ).toBe(false);

      // Legacy respond branch (unchanged): writes a COMMAND target keyed from
      // the file path treated as a command. POO-425 review r2 高-1: the key is
      // the head word's BASENAME now (`file.txt`) — still a mismatch with the
      // canonical toolName lookup, which is the point pinned here.
      const target = permissionManager.resolveLegacyAlwaysAllowTarget(baseCommand, first!.command!);
      expect(target).toEqual({ kind: 'command', key: 'file.txt' });
      permissionManager.whitelistCommand(target!.key);
      expect(permissionManager.isCommandWhitelisted('file.txt')).toBe(true);

      // The canonical lookup still keys by toolName → still prompts
      expect(canonicalPrompt(permissionManager, 'Write', { file_path: filePath })?.promptType).toBe('file_write');
    });

    it('api mutation: ineligible, yet the legacy respond still writes the bare method target', () => {
      const first = canonicalPrompt(permissionManager, 'api_createRecord', { method: 'POST', path: '/v1/records' });
      expect(first?.promptType).toBe('api_mutation');
      expect(first?.command).toBe('POST /v1/records');
      const baseCommand = permissionManager.getBaseCommand(first!.command!);
      expect(baseCommand).toBe('POST');
      expect(
        permissionManager.canRememberForSession({ promptType: 'api_mutation', toolName: 'api_createRecord', command: first!.command!, baseCommand }),
      ).toBe(false);

      const target = permissionManager.resolveLegacyAlwaysAllowTarget(baseCommand, first!.command!);
      expect(target).toEqual({ kind: 'command', key: 'POST' });
      permissionManager.whitelistCommand(target!.key);
      expect(permissionManager.isCommandWhitelisted('POST')).toBe(true);

      // Canonical lookup uses the full method+path key → still prompts
      expect(
        canonicalPrompt(permissionManager, 'api_createRecord', { method: 'POST', path: '/v1/records' })?.promptType,
      ).toBe('api_mutation');
    });

    it('unknown prompt type is never eligible', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'unknown' as never,
          toolName: 'SomeTool',
          command: 'some command',
          baseCommand: 'some',
        }),
      ).toBe(false);
    });

    // ----------------------------------------------------------
    // POO-365: the folder card is always session-remember eligible — its
    // "Always Allow" writes the FOLDER KEYS into the per-session folder
    // memory, which the guard consults on the next call. Folder memory never
    // touches the legacy command/domain whitelists.
    // ----------------------------------------------------------
    it('POO-365: local_folder_access is always session-remember eligible', () => {
      expect(
        permissionManager.canRememberForSession({
          promptType: 'local_folder_access',
          toolName: 'Read',
          command: '~/Downloads/x.md',
          baseCommand: permissionManager.getBaseCommand('~/Downloads/x.md'),
        }),
      ).toBe(true);
      // Eligibility holds even with degenerate command metadata — the branch
      // answers before the legacy target resolution is ever consulted.
      expect(
        permissionManager.canRememberForSession({
          promptType: 'local_folder_access',
          toolName: 'Bash',
          command: '',
          baseCommand: '',
        }),
      ).toBe(true);
    });

    it('POO-365: rememberFolder/isFolderRemembered round-trip and clear with the whitelists', () => {
      expect(permissionManager.isFolderRemembered('~/Downloads')).toBe(false);
      permissionManager.rememberFolder('~/Downloads');
      expect(permissionManager.isFolderRemembered('~/Downloads')).toBe(true);
      // Case-folded, normalized comparison (rule 05) — same folder, other spelling.
      expect(permissionManager.isFolderRemembered('~/downloads')).toBe(true);

      // Rule 05/LAS-05: another personal folder stays unconfirmed.
      expect(permissionManager.isFolderRemembered('~/Documents')).toBe(false);

      permissionManager.clearWhitelists();
      expect(permissionManager.isFolderRemembered('~/Downloads')).toBe(false);
      // …and the legacy whitelists behave as before.
      expect(permissionManager.getWhitelistedCommands().size).toBe(0);
      expect(permissionManager.getWhitelistedDomains().size).toBe(0);
    });
  });

  // ----------------------------------------------------------
  // Real Claude prompt origin (PreToolUse hook) + real respond
  // ----------------------------------------------------------
  describe('real Claude PreToolUse prompt origin', () => {
    it('publishes eligible=true for a rememberable bash command and the shared respond writes the whitelist + second-request auto-allow', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo179-claude-perm-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: TEST_SESSION_ID, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo179-claude-owner',
      });
      try {
        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // Real respond path with the 「这次对话都允许」 action.
          agent.respondToPermission(request.requestId, true, true);
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          expect(hook).toBeDefined();

          // First request: prompt + eligible metadata
          const first = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'poo179-t1', tool_input: { command: 'npm run build' } }, 'poo179-t1', {})) as { continue: boolean };
          expect(first.continue).toBe(true);

          // Second identical request: auto-allowed by the whitelist write (no prompt)
          const before = requests.length;
          const second = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'poo179-t2', tool_input: { command: 'npm run build' } }, 'poo179-t2', {})) as { continue: boolean };
          expect(second.continue).toBe(true);
          expect(requests.length).toBe(before);

          // A different (rememberable) base command still prompts, still eligible
          const third = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'poo179-t3', tool_input: { command: 'cargo build' } }, 'poo179-t3', {})) as { continue: boolean };
          expect(third.continue).toBe(true);
        };

        await drain(agent.chat('permission metadata probe'));
        expect(requests).toHaveLength(2);
        expect(requests[0]!.canRememberForSession).toBe(true);
        expect(requests[0]!.requestId).toMatch(/^perm-/);
        expect(requests[0]!.command).toBe('npm run build');
        // npm is a multi-subcommand tool: the project button would remember
        // the two-word class `npm run` — but ONLY when a remembered-grant
        // scope is bound (POO-425 review L10). This agent binds none, so the
        // card offers the session level only.
        expect(requests[0]!.grant).toEqual({ session: true, project: false });
        expect(requests[1]!.command).toBe('cargo build');
        expect(requests[1]!.canRememberForSession).toBe(true);

        // The shared respond reached the real PermissionManager
        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        expect(pm.isCommandWhitelisted('npm')).toBe(true);
        expect(pm.isCommandWhitelisted('cargo')).toBe(true);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('publishes eligible=false for dangerous commands and never whitelists them', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo179-claude-perm-neg-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-neg`, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo179-claude-owner-neg',
      });
      try {
        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          agent.respondToPermission(request.requestId, true, true);
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          for (const [id, command] of [['poo179-n1', 'rm -rf build'], ['poo179-n2', 'curl -s --max-time 2']] as const) {
            const result = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command } }, id, {})) as { continue: boolean };
            expect(result.continue).toBe(true);
          }
        };

        await drain(agent.chat('permission negative probe'));
        expect(requests).toHaveLength(2);
        expect(requests[0]!.canRememberForSession).toBe(false);
        expect(requests[0]!.grant).toEqual({ session: false, project: false });
        expect(requests[1]!.canRememberForSession).toBe(false);

        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        expect(pm.getWhitelistedCommands().size).toBe(0);
        expect(pm.getWhitelistedDomains().size).toBe(0);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('POO-425: a persistent answer on a card that never offered the project level writes nothing', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo179-claude-nopersist-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-nopersist`, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo179-claude-owner-nopersist',
      });
      try {
        const scope = { kind: 'workspace' as const, workspaceId: 'ws-claude-nopersist', label: 'Claude NoPersist WS' };
        agent.setRememberedGrantScope(scope);

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // The renderer clicked 「以后都不再问」 on a two-button card.
          agent.respondToPermission(request.requestId, true, true, { persistent: true });
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          // `python` is a NO_PERSIST first word: two-button card, no grant.
          const result = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'poo425-np1', tool_input: { command: 'python scripts/x.py' } }, 'poo425-np1', {})) as { continue: boolean };
          expect(result.continue).toBe(true);
        };

        await drain(agent.chat('no-persistent probe'));
        expect(requests).toHaveLength(1);
        expect(requests[0]!.grant).toEqual({ session: false, project: false });

        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        expect(pm.getWhitelistedCommands().size).toBe(0);
        expect(pm.getWhitelistedDomains().size).toBe(0);
        expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope))).toBeUndefined();
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // ----------------------------------------------------------
  // POO-425: attended app-folder card — the card carries subject/grant,
  // 「这次对话都允许」 writes the FOLDER key, 「以后都不再问」 writes the
  // project store. Personal folders no longer produce cards at all.
  // ----------------------------------------------------------
  describe('POO-425 attended app-folder card (Claude)', () => {
    it('publishes subject + grant + folderKeys, remembers the folder on session-always, and whitelists nothing', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo425-claude-appfolder-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-appfolder`, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo425-claude-appfolder-owner',
      });
      try {
        // SessionManager sets this for desktop / non-hidden / non-mini sessions.
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // The card's 「这次对话都允许」 path.
          agent.respondToPermission(request.requestId, true, true);
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          expect(hook).toBeDefined();

          // First touch of the WeChat container → app-folder card.
          const first = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'poo425-t1', tool_input: APP_FOLDER_INPUT }, 'poo425-t1', {})) as { continue: boolean };
          expect(first.continue).toBe(true);

          // Second identical call → auto-allowed by the folder memory, no card.
          const before = requests.length;
          const second = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'poo425-t2', tool_input: APP_FOLDER_INPUT }, 'poo425-t2', {})) as { continue: boolean };
          expect(second.continue).toBe(true);
          expect(requests.length).toBe(before);
        };

        await drain(agent.chat('app folder card probe'));
        expect(requests).toHaveLength(1);
        expect(requests[0]!.requestId).toMatch(/^perm-/);
        expect(requests[0]).toMatchObject(EXPECTED_APP_FOLDER_REQUEST);
        // No raw path is published as the "command" of a file-tool card.
        expect(requests[0]!.command ?? '').toBe('');

        // The legacy whitelists were never touched by the folder approval…
        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        expect(pm.getWhitelistedCommands().size).toBe(0);
        expect(pm.getWhitelistedDomains().size).toBe(0);
        // …the FOLDER memory was.
        expect(pm.isFolderRemembered(APP_FOLDER_ROOT)).toBe(true);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('「以后都不再问」 writes the project-level store and the next identical call auto-allows from it', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo425-claude-persist-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-persist`, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo425-claude-persist-owner',
      });
      try {
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;
        const scope = { kind: 'workspace' as const, workspaceId: 'ws-claude-persist', label: 'Claude U6 WS' };
        agent.setRememberedGrantScope(scope);

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          agent.respondToPermission(request.requestId, true, true, { persistent: true });
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          const first = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'poo425-p1', tool_input: APP_FOLDER_INPUT }, 'poo425-p1', {})) as { continue: boolean };
          expect(first.continue).toBe(true);

          // The persistent grant now covers the location — no second card.
          const before = requests.length;
          const second = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'poo425-p2', tool_input: APP_FOLDER_INPUT }, 'poo425-p2', {})) as { continue: boolean };
          expect(second.continue).toBe(true);
          expect(requests.length).toBe(before);
        };

        await drain(agent.chat('persistent grant probe'));
        expect(requests).toHaveLength(1);
        // The card OFFERED the project level (scope bound) and says what it
        // would remember (spec rule 04).
        expect(requests[0]!.grant).toEqual({
          session: true,
          project: true,
          projectTarget: { kind: 'app_folder', app: '微信' },
        });

        const group = rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope));
        expect(group).toBeDefined();
        expect(group!.label).toBe('Claude U6 WS');
        expect(group!.grants).toHaveLength(1);
        expect(group!.grants[0]).toMatchObject({ kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' });

        // The project level writes ONLY the project store — the session
        // folder memory stays untouched.
        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        expect(pm.isFolderRemembered(APP_FOLDER_ROOT)).toBe(false);
        expect(pm.getWhitelistedCommands().size).toBe(0);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('denies an app-folder prompt without firing the callback when the capability bit is false (rule 12)', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo425-claude-unattended-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-unattended`, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo425-claude-unattended-owner',
      });
      try {
        // Default: allowLocalFolderAsking = false (automation / headless / mini …)
        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          agent.respondToPermission(request.requestId, true, true);
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          const result = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'poo425-u1', tool_input: APP_FOLDER_INPUT }, 'poo425-u1', {})) as { continue: boolean; decision?: string; reason?: string };
          expect(result.continue).toBe(false);
          expect(result.decision).toBe('block');
          expect(result.reason).toContain('Unattended session');
          expect(result.reason).toContain('微信');
          expect(result.reason).toContain('say what was skipped');
        };

        await drain(agent.chat('unattended folder probe'));
        expect(requests).toHaveLength(0);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('converts an unattended catastrophic command into the rule-12 refusal with the full command card semantics', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo425-claude-catastrophic-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-catastrophic`, workspaceRootPath: root, workingDirectory: root }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo425-claude-catastrophic-owner',
      });
      try {
        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          agent.respondToPermission(request.requestId, true, true);
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          const result = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'poo425-c1', tool_input: { command: 'rm -rf ~/Downloads' } }, 'poo425-c1', {})) as { continue: boolean; decision?: string; reason?: string };
          expect(result.continue).toBe(false);
          expect(result.decision).toBe('block');
          expect(result.reason).toContain('Unattended session');
          expect(result.reason).toContain('this command');
          expect(requests).toHaveLength(0);
        };

        await drain(agent.chat('unattended catastrophic probe'));
        expect(requests).toHaveLength(0);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  // ----------------------------------------------------------
  // Real Pi prompt origin: grant-derived metadata + rule-14 parity
  // ----------------------------------------------------------
  describe('real Pi prompt origin', () => {
    it('rule 14: Pi publishes grant-derived metadata for a rememberable bash command and its respond writes the same whitelist as Claude', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo179', name: 'Poo179', rootPath: '/tmp/poo179-pi' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi`,
          workspaceRootPath: '/tmp/poo179-pi',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        initializeModeState(`${TEST_SESSION_ID}-pi`, 'ask');

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // 「这次对话都允许」 — now honored by Pi too (rule 14).
          agent.respondToPermission(request.requestId, true, true);
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        await (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        }).handlePreToolUseRequest({
          requestId: 'pi-perm-poo179-1',
          toolName: 'Bash',
          input: { command: 'npm run build' },
        });

        expect(requests).toHaveLength(1);
        expect(requests[0]!.canRememberForSession).toBe(true);
        expect(requests[0]!.type).toBe('bash');
        // POO-425 review L10: no remembered-grant scope is bound on this
        // agent, so the card offers the session level only.
        expect(requests[0]!.grant).toEqual({ session: true, project: false });
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-poo179-1', action: 'allow' });

        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        // The whitelist write lands exactly like on Claude.
        expect(pm.isCommandWhitelisted('npm')).toBe(true);
        expect(pm.getWhitelistedDomains().size).toBe(0);
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi`);
      }
    });

    it('rule 14: Pi and Claude publish IDENTICAL request fields for the same app-folder input; 这次对话都允许 remembers the folder for the session', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo365', name: 'Poo365', rootPath: '/tmp/poo365-pi' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi-folder`,
          workspaceRootPath: '/tmp/poo365-pi',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        initializeModeState(`${TEST_SESSION_ID}-pi-folder`, 'ask');
        // SessionManager sets this for desktop / non-hidden / non-mini sessions.
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // The card's 「这次对话都允许」 path.
          agent.respondToPermission(request.requestId, true, true);
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        const handler = (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        });

        await handler.handlePreToolUseRequest({
          requestId: 'pi-perm-poo365-1',
          toolName: 'Read',
          input: APP_FOLDER_INPUT,
        });

        expect(requests).toHaveLength(1);
        // Rule 14: the SAME fields Claude publishes for the same input.
        expect(requests[0]).toMatchObject(EXPECTED_APP_FOLDER_REQUEST);
        // No raw path is published as the "command" of a file-tool card.
        expect(requests[0]!.command ?? '').toBe('');
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-poo365-1', action: 'allow' });

        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        // FOLDER memory written, legacy whitelists untouched.
        expect(pm.isFolderRemembered(APP_FOLDER_ROOT)).toBe(true);
        expect(pm.getWhitelistedCommands().size).toBe(0);
        expect(pm.getWhitelistedDomains().size).toBe(0);

        // Second identical call → auto-allowed by the folder memory (no card).
        const before = requests.length;
        await handler.handlePreToolUseRequest({
          requestId: 'pi-perm-poo365-2',
          toolName: 'Read',
          input: APP_FOLDER_INPUT,
        });
        expect(requests.length).toBe(before);
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-poo365-2', action: 'allow' });

        // Deny → the model gets the target-aware guidance (rule 07).
        const deniedSent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => deniedSent.push(msg);
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          agent.respondToPermission(request.requestId, false);
        };
        await handler.handlePreToolUseRequest({
          requestId: 'pi-perm-poo365-3',
          toolName: 'Read',
          input: { file_path: `${HOME}/Library/Containers/com.apple.mail/Data/x.txt` },
        });
        expect(deniedSent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-poo365-3', action: 'block' });
        const denyReason = String((deniedSent.at(-1) as { reason?: string }).reason);
        expect(denyReason).toContain('User did not allow this');
        expect(denyReason).toContain('邮件');
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi-folder`);
      }
    });

    it('rule 14: 以后都不再问 writes the project store on Pi too; the next identical call auto-allows from the persistent grant', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo365-persist', name: 'Poo365', rootPath: '/tmp/poo365-pi-persist' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi-persist`,
          workspaceRootPath: '/tmp/poo365-pi-persist',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        initializeModeState(`${TEST_SESSION_ID}-pi-persist`, 'ask');
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;
        const scope = { kind: 'workspace' as const, workspaceId: 'ws-pi-persist', label: 'Pi U6 WS' };
        agent.setRememberedGrantScope(scope);

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // The card's 「以后都不再问」 path.
          agent.respondToPermission(request.requestId, true, true, { persistent: true });
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        const handler = (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        });

        await handler.handlePreToolUseRequest({
          requestId: 'pi-perm-pi-persist-1',
          toolName: 'Read',
          input: APP_FOLDER_INPUT,
        });

        expect(requests).toHaveLength(1);
        // The scope is bound → the card OFFERS the project level and names
        // what it would remember (same shape as the Claude card).
        expect(requests[0]!.grant).toEqual({
          session: true,
          project: true,
          projectTarget: { kind: 'app_folder', app: '微信' },
        });

        // The persistent grant covers the location — no second card.
        const before = requests.length;
        await handler.handlePreToolUseRequest({
          requestId: 'pi-perm-pi-persist-2',
          toolName: 'Read',
          input: APP_FOLDER_INPUT,
        });
        expect(requests.length).toBe(before);
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-pi-persist-2', action: 'allow' });

        const group = rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope));
        expect(group).toBeDefined();
        expect(group!.label).toBe('Pi U6 WS');
        expect(group!.grants).toHaveLength(1);
        expect(group!.grants[0]).toMatchObject({ kind: 'app_folder', pattern: APP_FOLDER_ROOT, label: '微信' });
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi-persist`);
      }
    });

    it('rule 14: a persistent answer on a card without the project level is dropped on Pi (nothing remembered)', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo365-nopersist', name: 'Poo365', rootPath: '/tmp/poo365-pi-nopersist' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi-nopersist`,
          workspaceRootPath: '/tmp/poo365-pi-nopersist',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        initializeModeState(`${TEST_SESSION_ID}-pi-nopersist`, 'ask');
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;
        const scope = { kind: 'workspace' as const, workspaceId: 'ws-pi-nopersist', label: 'Pi NoPersist WS' };
        agent.setRememberedGrantScope(scope);

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
          // 「以后都不再问」 clicked on a card that never offered it.
          agent.respondToPermission(request.requestId, true, true, { persistent: true });
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        await (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        }).handlePreToolUseRequest({
          requestId: 'pi-perm-pi-nopersist-1',
          toolName: 'Bash',
          input: { command: 'python scripts/x.py' },
        });

        expect(requests).toHaveLength(1);
        expect(requests[0]!.grant).toEqual({ session: false, project: false });
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-pi-nopersist-1', action: 'allow' });

        const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
        expect(pm.getWhitelistedCommands().size).toBe(0);
        expect(pm.getWhitelistedDomains().size).toBe(0);
        expect(rememberedGrantsStore.list().find((g) => g.scopeKey === scopeKeyOf(scope))).toBeUndefined();
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi-nopersist`);
      }
    });

    it('rule 12: an unattended computer-search prompt is refused without a card', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo412-search', name: 'Poo412', rootPath: '/tmp/poo412-pi-search' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi-search`,
          workspaceRootPath: '/tmp/poo412-pi-search',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        initializeModeState(`${TEST_SESSION_ID}-pi-search`, 'allow-all');
        // Capability bit false (automation / headless / mini …).

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        await (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        }).handlePreToolUseRequest({
          requestId: 'pi-perm-pi-search-1',
          toolName: 'Bash',
          input: { command: 'mdfind -name report.pdf' },
        });

        expect(requests).toHaveLength(0);
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-pi-search-1', action: 'block' });
        const reason = String((sent.at(-1) as { reason?: string }).reason);
        expect(reason).toContain('Unattended session');
        expect(reason).toContain('whole computer');
        expect(reason).toContain('say what was skipped');
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi-search`);
      }
    });

    it('POO-412: Pi in allow-all mode with the capability bit lets a personal-folder read through with zero cards (rule 13)', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo412', name: 'Poo412', rootPath: '/tmp/poo412-pi' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi-allowall`,
          workspaceRootPath: '/tmp/poo412-pi',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        initializeModeState(`${TEST_SESSION_ID}-pi-allowall`, 'allow-all');
        // SessionManager sets this for desktop / non-hidden / non-mini sessions.
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        await (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        }).handlePreToolUseRequest({
          requestId: 'pi-perm-poo412-1',
          toolName: 'Read',
          input: { file_path: '~/Downloads/report.pdf' },
        });

        expect(requests).toHaveLength(0);
        // The pipeline continued past the guard and returned the ~-expanded input.
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-poo412-1', action: 'modify' });
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi-allowall`);
      }
    });

    it('POO-412 rule 14: Pi in allow-all mode with the capability bit false denies a personal-folder read without any card (unattended)', async () => {
      const agent = new PiAgent({
        provider: 'pi',
        workspace: { id: 'ws-poo412-unattended', name: 'Poo412', rootPath: '/tmp/poo412-pi-unattended' } as never,
        session: {
          id: `${TEST_SESSION_ID}-pi-unattended`,
          workspaceRootPath: '/tmp/poo412-pi-unattended',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        } as never,
        isHeadless: true,
      });
      try {
        // Rule 14: unattended in EVERY mode — the pipeline still returns the
        // prompt and the agent denies it directly, even in allow-all.
        initializeModeState(`${TEST_SESSION_ID}-pi-unattended`, 'allow-all');
        // Default: allowLocalFolderAsking = false (automation / headless /
        // mini …) — deliberately NOT set to true here.

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
        };
        const sent: Array<Record<string, unknown>> = [];
        (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);

        await (agent as unknown as {
          handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        }).handlePreToolUseRequest({
          requestId: 'pi-perm-poo412-2',
          toolName: 'Read',
          input: { file_path: '~/Documents/a.md' },
        });

        // No card; the model gets the rule-12 unattended guidance instead.
        expect(requests).toHaveLength(0);
        expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-perm-poo412-2', action: 'block' });
        const reason = String((sent.at(-1) as { reason?: string }).reason);
        expect(reason).toContain('Unattended session');
        expect(reason).toContain('Documents');
      } finally {
        agent.destroy();
        cleanupModeState(`${TEST_SESSION_ID}-pi-unattended`);
      }
    });

    it('POO-412: Claude in allow-all mode with the capability bit lets a personal-folder read through with zero cards (rule 13)', async () => {
      const root = await mkdtemp(join(tmpdir(), 'poo412-claude-allowall-'));
      const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
      const agent = new ClaudeAgent({
        ...createMockBackendConfig({
          workspace: createMockWorkspace({ rootPath: root }),
          session: createMockSession({ id: `${TEST_SESSION_ID}-allowall`, workspaceRootPath: root, workingDirectory: root, permissionMode: 'allow-all' }),
          canonicalSkills: authority,
        }),
        sessionCallbackOwnerToken: 'poo412-claude-allowall-owner',
      });
      try {
        // SessionManager sets this for desktop / non-hidden / non-mini sessions.
        (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;

        const requests: PermissionRequestPayload[] = [];
        agent.onPermissionRequest = (request: PermissionRequestPayload) => {
          requests.push(request);
        };

        duringQuery = async (options) => {
          const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
          expect(hook).toBeDefined();

          const result = (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'poo412-a1', tool_input: { file_path: '~/Downloads/report.pdf' } }, 'poo412-a1', {})) as { continue: boolean };
          expect(result.continue).toBe(true);
        };

        await drain(agent.chat('allow-all folder probe'));
        expect(requests).toHaveLength(0);
      } finally {
        duringQuery = undefined;
        agent.destroy();
        // ClaudeAgent self-initializes its mode state — clean it up like the
        // Pi cases above do.
        cleanupModeState(`${TEST_SESSION_ID}-allowall`);
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

// ============================================================
// POO-425 real-client follow-up: 「允许一次」 covers the rest of the
// current turn (one user ask must not raise a card per tool call).
// ============================================================
describe('POO-425 real-client follow-up: 「允许一次」 covers the rest of the turn', () => {
  it('Claude: once → the same-turn call is auto-allowed, the next human turn asks again, nothing is remembered', async () => {
    const root = await mkdtemp(join(tmpdir(), 'poo425-claude-once-'));
    const authority = { load: async () => [], authorize: async () => {}, finish: async () => {} };
    const agent = new ClaudeAgent({
      ...createMockBackendConfig({
        workspace: createMockWorkspace({ rootPath: root }),
        session: createMockSession({ id: `${TEST_SESSION_ID}-once`, workspaceRootPath: root, workingDirectory: root }),
        canonicalSkills: authority,
      }),
      sessionCallbackOwnerToken: 'poo425-claude-once-owner',
    });
    try {
      (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;
      // POO-425 (review r3 裁决): the harness simulates a HUMAN desktop turn —
      // SessionManager always binds the invocation source before a turn, and
      // 「允许一次」 turn memory is human-turn-scoped now. Without the binding
      // this bare construction is an internal turn and would re-ask.
      agent.setCurrentTurnInvocationSource('desktop');
      const requests: PermissionRequestPayload[] = [];
      agent.onPermissionRequest = (request: PermissionRequestPayload) => {
        requests.push(request);
        // The card's 「允许一次」 path.
        agent.respondToPermission(request.requestId, true, false);
      };

      duringQuery = async (options) => {
        const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
        const call = (id: string) => hook!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: id, tool_input: APP_FOLDER_INPUT }, id, {}) as Promise<{ continue: boolean }>;

        // First touch → one card, answered 允许一次.
        expect((await call('poo425-o1')).continue).toBe(true);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.grant).toEqual({ session: true, project: false });

        // Same human turn → no second card.
        const before = requests.length;
        expect((await call('poo425-o2')).continue).toBe(true);
        expect(requests.length).toBe(before);

        // Next human turn → the allowance is gone.
        (agent as unknown as { collectTurnDesignations: (message: string) => void }).collectTurnDesignations('下一轮的请求');
        expect((await call('poo425-o3')).continue).toBe(true);
        expect(requests.length).toBe(before + 1);
      };

      await drain(agent.chat('allow once probe'));
      expect(requests).toHaveLength(2);
      const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
      // Nothing persisted: not the session folder memory, not the whitelists.
      expect(pm.isFolderRemembered(APP_FOLDER_ROOT)).toBe(false);
      expect(pm.getWhitelistedCommands().size).toBe(0);
    } finally {
      duringQuery = undefined;
      agent.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('Pi: once → the same-turn call is auto-allowed, the next human turn asks again', async () => {
    const agent = new PiAgent({
      provider: 'pi',
      workspace: { id: 'ws-poo365', name: 'Poo365', rootPath: '/tmp/poo365-pi' } as never,
      session: {
        id: `${TEST_SESSION_ID}-pi-once`,
        workspaceRootPath: '/tmp/poo365-pi',
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      } as never,
      isHeadless: true,
    });
    try {
      initializeModeState(`${TEST_SESSION_ID}-pi-once`, 'ask');
      (agent as unknown as { allowLocalFolderAsking: boolean }).allowLocalFolderAsking = true;
      // POO-425 (review r3 裁决): the harness simulates a HUMAN desktop turn —
      // SessionManager always binds the invocation source before a turn, and
      // 「允许一次」 turn memory is human-turn-scoped now. Without the binding
      // this bare construction is an internal turn and would re-ask.
      agent.setCurrentTurnInvocationSource('desktop');
      const requests: PermissionRequestPayload[] = [];
      agent.onPermissionRequest = (request: PermissionRequestPayload) => {
        requests.push(request);
        agent.respondToPermission(request.requestId, true, false);
      };
      const sent: Array<Record<string, unknown>> = [];
      (agent as unknown as { send: (msg: Record<string, unknown>) => void }).send = (msg) => sent.push(msg);
      const handler = (agent as unknown as {
        handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
        collectTurnDesignations: (message: string) => void;
      });

      await handler.handlePreToolUseRequest({ requestId: 'pi-once-1', toolName: 'Read', input: APP_FOLDER_INPUT });
      expect(requests).toHaveLength(1);
      expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-once-1', action: 'allow' });

      const before = requests.length;
      await handler.handlePreToolUseRequest({ requestId: 'pi-once-2', toolName: 'Read', input: APP_FOLDER_INPUT });
      expect(requests.length).toBe(before);
      expect(sent.at(-1)).toMatchObject({ type: 'pre_tool_use_response', requestId: 'pi-once-2', action: 'allow' });

      handler.collectTurnDesignations('下一轮的请求');
      await handler.handlePreToolUseRequest({ requestId: 'pi-once-3', toolName: 'Read', input: APP_FOLDER_INPUT });
      expect(requests.length).toBe(before + 1);
      const pm = (agent as unknown as { permissionManager: PMInstance }).permissionManager;
      expect(pm.isFolderRemembered(APP_FOLDER_ROOT)).toBe(false);
    } finally {
      agent.destroy();
      cleanupModeState(`${TEST_SESSION_ID}-pi-once`);
    }
  });
});
