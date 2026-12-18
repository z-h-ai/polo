/**
 * POO-425 review r2 低-6: the catastrophic check (step 1.5a) is fail-open.
 *
 * After L3 hoisted the check out of the local-access wrapper it lost its
 * try/catch: a throw inside the detector would leave `pre_tool_use_request`
 * unanswered. Spec rule 15 says internal errors must let the call through —
 * the check returns null (no hit) plus a debug line, and the pipeline keeps
 * answering.
 */
import { describe, it, expect, mock } from 'bun:test';
import { homedir } from 'node:os';

// ============================================================
// Module mocks (must be before imports of the module under test)
// — same seams as pre-tool-use-location-card.isolated.ts
// ============================================================

mock.module('../../mode-manager.ts', () => ({
  shouldAllowToolInMode: () => ({ allowed: true, reason: '' }),
  isApiEndpointAllowed: () => false,
  isReadOnlyBashCommandWithConfig: () => false,
  getPermissionModeDiagnostics: () => ({
    permissionMode: 'allow-all' as const,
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

// The fault injector: the detector itself blows up.
mock.module('../catastrophic-command.ts', () => ({
  detectCatastrophicCommand: () => {
    throw new Error('boom: detector exploded');
  },
}));

// ============================================================
// Import module under test (after mocks)
// ============================================================

import {
  runPreToolUseChecks,
  type PreToolUseInput,
  type PermissionManagerLike,
} from '../pre-tool-use.ts';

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
    toolName: 'Bash',
    input: { command: 'rm -rf ~' },
    sessionId: 'cat-failopen-session',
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

describe('POO-425 review r2 低-6: catastrophic check fails open', () => {
  it('a throwing detector does not wedge the pipeline — the call still gets an answer', () => {
    const debugLines: string[] = [];
    let result: ReturnType<typeof runPreToolUseChecks>;
    expect(() => {
      result = runPreToolUseChecks(createInput({ onDebug: (m: string) => debugLines.push(m) }));
    }).not.toThrow();
    // No card came out of the broken check (fail-open), and the failure is logged.
    expect(result!.type).toBe('allow');
    expect(debugLines.some((line) => line.toLowerCase().includes('fail-open'))).toBe(true);
  });

  it('a throwing detector with a localAccess scope still answers instead of throwing', () => {
    expect(() =>
      runPreToolUseChecks(
        createInput({ localAccess: { allowAskingUser: true, sessionDir: `${homedir()}/.polo-ai/sessions/x` } }),
      )
    ).not.toThrow();
  });
});
