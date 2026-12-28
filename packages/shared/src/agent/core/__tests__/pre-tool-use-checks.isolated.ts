/**
 * Tests for the centralized PreToolUse pipeline.
 *
 * Tests `runPreToolUseChecks()` (6-step pipeline) and `shouldPromptInAskMode()`
 * which are shared by both agent backends (ClaudeAgent, PiAgent).
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import { homedir } from 'node:os';

// ============================================================
// Module mocks (must be before imports of the module under test)
// ============================================================

let mockShouldAllowToolInMode = mock(
  (_toolName: string, _input: Record<string, unknown>, _mode: unknown, _opts?: any) =>
    ({ allowed: true, reason: '' })
);

let mockIsApiEndpointAllowed = mock(
  (_method: string, _path: string | undefined, _ctx: any) => false
);

let mockIsReadOnlyBashCommandWithConfig = mock(
  (_command: string, _config: any) => false
);

let mockEffectivePermissionMode: 'ask' | 'allow-all' = 'ask';
let mockPlanMode = false;

// Paths resolve from THIS file's location (core/__tests__/)
mock.module('../../mode-manager.ts', () => ({
  shouldAllowToolInMode: (a: any, b: any, c: any, d?: any) => mockShouldAllowToolInMode(a, b, c, d),
  isApiEndpointAllowed: (a: any, b: any, c?: any) => mockIsApiEndpointAllowed(a, b, c),
  isReadOnlyBashCommandWithConfig: (a: any, b: any) => mockIsReadOnlyBashCommandWithConfig(a, b),
  getPermissionModeDiagnostics: () => ({
    permissionMode: mockEffectivePermissionMode,
    planMode: mockPlanMode,
    modeVersion: 7,
    lastChangedAt: '2026-02-28T18:00:00.000Z',
    lastChangedBy: 'user',
  }),
  // POO-565: the pure classification probe the MCP mutation classifier uses.
  READ_ONLY_PROBE: { permissionMode: 'ask', planMode: true },
}));

// Mock permissionsConfigCache for read-only bash pattern checks
let mockReadOnlyBashPatterns: Array<{ regex: RegExp }> = [];

mock.module('../../permissions-config.ts', () => ({
  permissionsConfigCache: {
    getMergedConfig: () => ({
      readOnlyBashPatterns: mockReadOnlyBashPatterns,
    }),
  },
}));

// Mock expandPath to avoid real home directory resolution
mock.module('../../../utils/paths.ts', () => ({
  expandPath: (p: string) => p.replace(/^~/, '/Users/test'),
}));

// Mock filesystem for config validation and skill qualification.
// POO-365: the local-access classifier also reads this module — it probes
// volume mount points (metadata only), so the mock keeps those probes inert
// (no /Volumes entries, realpath = identity). POO-425: the catastrophic
// detector's lstat probe reports every home-level entry as a directory.
mock.module('node:fs', () => ({
  existsSync: (_path: string) => false,
  readFileSync: (_path: string) => '',
  realpathSync: (path: string) => path,
  readdirSync: (_path: string) => [] as string[],
  statSync: (_path: string) => ({ dev: 1, isFile: () => false, isDirectory: () => true }),
  lstatSync: (_path: string) => ({ isFile: () => false, isDirectory: () => true }),
}));

// POO-425: the pipeline consults the project-level remembered-grants store
// (location roots for step 1.5, file/command/tool hits for the ask-mode
// ordinary card). Replace the file-backed singleton with an in-memory seam.
let mockRememberedGrants: Array<{
  scopeKey: string;
  kind: string;
  pattern: string;
  label: string;
  match?: 'prefix' | 'exact';
}> = [];

mock.module('../remembered-grants-store.ts', () => ({
  rememberedGrantsStore: {
    list: () => {
      const byScope = new Map<string, { scopeKey: string; scopeKind: 'project' | 'workspace'; label: string; grants: typeof mockRememberedGrants }>();
      for (const grant of mockRememberedGrants) {
        let entry = byScope.get(grant.scopeKey);
        if (!entry) {
          entry = { scopeKey: grant.scopeKey, scopeKind: 'project', label: '测试项目', grants: [] };
          byScope.set(grant.scopeKey, entry);
        }
        entry.grants.push(grant);
      }
      return [...byScope.values()];
    },
    hasFile: (scope: RememberedGrantScope, absPath: string) => {
      const key = scopeKeyOf(scope);
      const want = absPath.replace(/\/+$/, '').toLowerCase();
      return mockRememberedGrants.some(
        (grant) => grant.scopeKey === key && grant.kind === 'file'
          && grant.pattern.replace(/\/+$/, '').toLowerCase() === want
      );
    },
    hasCommand: (scope: RememberedGrantScope, command: string) => {
      const key = scopeKeyOf(scope);
      const grantKey = commandGrantKey(command);
      if (!grantKey.pattern) return false;
      return mockRememberedGrants.some((grant) => {
        if (grant.scopeKey !== key || grant.kind !== 'command_prefix') return false;
        if (grantKey.match === 'exact') return grant.match === 'exact' && grant.pattern === grantKey.pattern;
        return (grant.match ?? 'prefix') === 'prefix' && grant.pattern === grantKey.pattern;
      });
    },
    hasTool: (scope: RememberedGrantScope, toolName: string) =>
      mockRememberedGrants.some(
        (grant) => grant.scopeKey === scopeKeyOf(scope) && grant.kind === 'mcp_tool' && grant.pattern === toolName
      ),
    hasLocation: () => false,
    add: () => {
      throw new Error('rememberedGrantsStore.add is not supported by the pipeline-test mock');
    },
    remove: () => ({ removed: false }),
  },
}));

// Mock config validators (used by validateConfigWrite + CLI redirect)
let mockDetectConfigFileType = mock((_path: string, _workspaceRootPath?: string) => null as any);
let mockDetectAppConfigFileType = mock((_path: string) => null as any);
let mockValidateConfigFileContent = mock((_type: any, _content: string) => null as any);

mock.module('../../../config/validators.ts', () => ({
  detectConfigFileType: (a: any, b: any) => mockDetectConfigFileType(a, b),
  detectAppConfigFileType: (a: any) => mockDetectAppConfigFileType(a),
  validateConfigFileContent: (a: any, b: any) => mockValidateConfigFileContent(a, b),
  formatValidationResult: () => '',
}));

// Mock skill constants
mock.module('../../../skills/types.ts', () => ({
  AGENTS_PLUGIN_NAME: '.agents',
}));

mock.module('../../../skills/storage.ts', () => ({
  GLOBAL_AGENT_SKILLS_DIR: '/Users/test/.agents/skills',
  PROJECT_AGENT_SKILLS_DIR: '.agents/skills',
}));

let mockPoloAiCliFlag = false;
mock.module('../../../feature-flags.ts', () => ({
  FEATURE_FLAGS: {
    get poloAiCli() {
      return mockPoloAiCliFlag;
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
  shouldPromptInAskMode,
  type PreToolUseInput,
  type PermissionManagerLike,
  type PrerequisiteManagerLike,
  type LocalAccessGuardInput,
  type AskPromptMemory,
} from '../pre-tool-use.ts';
import { normalizeAccessPath } from '../local-access-scope.ts';
import { commandGrantKey, scopeKeyOf, type RememberedGrantScope } from '../remembered-grants.ts';

// ============================================================
// Test helpers
// ============================================================

function createMockPermissionManager(overrides?: Partial<PermissionManagerLike>): PermissionManagerLike {
  return {
    isCommandWhitelisted: () => false,
    isDangerousCommand: () => false,
    getBaseCommand: (cmd: string) => cmd.split(/\s+/)[0] || cmd,
    extractDomainFromNetworkCommand: () => null,
    isDomainWhitelisted: () => false,
    ...overrides,
  };
}

function createMockPrerequisiteManager(overrides?: Partial<PrerequisiteManagerLike>): PrerequisiteManagerLike {
  return {
    checkPrerequisites: () => ({ allowed: true }),
    trackBashSkillRead: () => false,
    ...overrides,
  };
}

function createInput(overrides?: Partial<PreToolUseInput>): PreToolUseInput {
  return {
    toolName: 'Read',
    input: { file_path: '/test/file.ts' },
    sessionId: 'test-session',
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

// ============================================================
// Tests
// ============================================================

describe('runPreToolUseChecks', () => {
  beforeEach(() => {
    mockEffectivePermissionMode = 'allow-all';
    mockPlanMode = false;
    mockShouldAllowToolInMode.mockReset();
    mockShouldAllowToolInMode.mockImplementation(() => ({ allowed: true, reason: '' }));
    mockIsApiEndpointAllowed.mockReset();
    mockIsApiEndpointAllowed.mockImplementation(() => false);
    mockIsReadOnlyBashCommandWithConfig.mockReset();
    mockIsReadOnlyBashCommandWithConfig.mockImplementation(() => false);
    mockDetectConfigFileType.mockReset();
    mockDetectConfigFileType.mockImplementation(() => null);
    mockDetectAppConfigFileType.mockReset();
    mockDetectAppConfigFileType.mockImplementation(() => null);
    mockValidateConfigFileContent.mockReset();
    mockValidateConfigFileContent.mockImplementation(() => null);
    mockReadOnlyBashPatterns = [];
    mockPoloAiCliFlag = false;
  });

  // ============================================================
  // Step 1: Permission mode check
  // ============================================================

  describe('step 1: permission mode check', () => {
    it('blocks when shouldAllowToolInMode returns not allowed', () => {
      mockEffectivePermissionMode = 'ask';
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Bash is not allowed in Explore mode',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('Bash is not allowed in Explore mode');
        expect(result.reason).toContain('Effective mode: Ask to Edit');
        expect(result.reason).toContain('Last mode change: user at 2026-02-28T18:00:00.000Z (modeVersion=7)');
      }
    });

    it('passes through when shouldAllowToolInMode allows', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '/test/file.ts' },
      }));

      expect(result.type).toBe('allow');
    });

    it('passes correct args to shouldAllowToolInMode', () => {
      runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'ls' },
        permissionMode: 'ask',
        plansFolderPath: '/test/plans',
        dataFolderPath: '/test/data',
        workspaceRootPath: '/test/workspace',
        activeSourceSlugs: ['linear'],
      }));

      expect(mockShouldAllowToolInMode).toHaveBeenCalledWith(
        'Bash',
        { command: 'ls' },
        { permissionMode: 'allow-all', planMode: false },
        {
          plansFolderPath: '/test/plans',
          dataFolderPath: '/test/data',
          permissionsContext: {
            workspaceRootPath: '/test/workspace',
            activeSourceSlugs: ['linear'],
          },
        }
      );
    });

    it('uses effective mode from mode-manager diagnostics when incoming mode is stale', () => {
      mockEffectivePermissionMode = 'ask';
      runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'ls' },
        permissionMode: 'allow-all', // stale incoming value
      }));

      // Mocked diagnostics returns permissionMode='ask', which must be authoritative.
      expect(mockShouldAllowToolInMode).toHaveBeenCalledWith(
        'Bash',
        { command: 'ls' },
        { permissionMode: 'ask', planMode: false },
        expect.any(Object)
      );
    });
  });

  // ============================================================
  // Step 2: Source blocking
  // ============================================================

  describe('step 2: source blocking', () => {
    it('returns source_activation_needed for inactive MCP source (exists)', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: [],
        allSourceSlugs: ['linear'],
      }));

      expect(result.type).toBe('source_activation_needed');
      if (result.type === 'source_activation_needed') {
        expect(result.sourceSlug).toBe('linear');
        expect(result.sourceExists).toBe(true);
      }
    });

    it('returns source_activation_needed for inactive MCP source (not exists)', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__notion__search',
        input: {},
        activeSourceSlugs: [],
        allSourceSlugs: [],
      }));

      expect(result.type).toBe('source_activation_needed');
      if (result.type === 'source_activation_needed') {
        expect(result.sourceSlug).toBe('notion');
        expect(result.sourceExists).toBe(false);
      }
    });

    it('allows active MCP source tools', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: ['linear'],
        allSourceSlugs: ['linear'],
      }));

      expect(result.type).toBe('allow');
    });

    it('skips source check for built-in MCP servers (session)', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__session__call_llm',
        input: {},
        activeSourceSlugs: [],
      }));

      // Should reach step 4 (call_llm intercept), not blocked at step 2
      expect(result.type).toBe('call_llm_intercept');
    });

    it('skips source check for built-in MCP servers (polo-ai-docs)', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__polo-ai-docs__search',
        input: {},
        activeSourceSlugs: [],
      }));

      // Should pass through (not source_activation_needed)
      expect(result.type).toBe('allow');
    });

    it('skips source check for non-MCP tools', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'ls' },
      }));

      expect(result.type).toBe('allow');
    });
  });

  // ============================================================
  // Step 3: Prerequisite check
  // ============================================================

  describe('step 3: prerequisite check', () => {
    it('blocks when prerequisites are not met', () => {
      const prereqManager = createMockPrerequisiteManager({
        checkPrerequisites: () => ({
          allowed: false,
          blockReason: 'Please read the guide.md for linear before using its tools.',
        }),
      });

      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: ['linear'],
        allSourceSlugs: ['linear'],
        prerequisiteManager: prereqManager,
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('guide.md');
      }
    });

    it('passes when prerequisites are met', () => {
      const prereqManager = createMockPrerequisiteManager({
        checkPrerequisites: () => ({ allowed: true }),
      });

      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: ['linear'],
        allSourceSlugs: ['linear'],
        prerequisiteManager: prereqManager,
      }));

      expect(result.type).toBe('allow');
    });

    it('skips when no prerequisiteManager provided', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: ['linear'],
        allSourceSlugs: ['linear'],
        // No prerequisiteManager
      }));

      expect(result.type).toBe('allow');
    });
  });

  // ============================================================
  // Step 4: call_llm interception
  // ============================================================

  describe('step 4: call_llm interception', () => {
    it('intercepts mcp__session__call_llm', () => {
      const input = { model: 'haiku', prompt: 'summarize' };
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__session__call_llm',
        input,
      }));

      expect(result.type).toBe('call_llm_intercept');
      if (result.type === 'call_llm_intercept') {
        expect(result.input).toEqual(input);
      }
    });

    it('does not intercept other session tools', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__session__SubmitPlan',
        input: {},
      }));

      expect(result.type).toBe('allow');
    });
  });

  // ============================================================
  // Step 5: Input transforms
  // ============================================================

  describe('step 5: input transforms', () => {
    beforeEach(() => {
      mockPoloAiCliFlag = true;
    });

    it('expands tilde paths and returns modify', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '~/Documents/file.ts' },
      }));

      expect(result.type).toBe('modify');
      if (result.type === 'modify') {
        expect(result.input.file_path).toBe('/Users/test/Documents/file.ts');
      }
    });

    it('does not modify non-tilde paths', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '/absolute/path/file.ts' },
      }));

      expect(result.type).toBe('allow');
    });

    it('strips _intent and _displayName metadata', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: { title: 'Bug fix', _intent: 'create issue', _displayName: 'Create Issue' },
        activeSourceSlugs: ['linear'],
        allSourceSlugs: ['linear'],
      }));

      expect(result.type).toBe('modify');
      if (result.type === 'modify') {
        expect(result.input.title).toBe('Bug fix');
        expect(result.input._intent).toBeUndefined();
        expect(result.input._displayName).toBeUndefined();
      }
    });

    it('combines path expansion and metadata stripping', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '~/test.ts', _intent: 'reading a file' },
      }));

      expect(result.type).toBe('modify');
      if (result.type === 'modify') {
        expect(result.input.file_path).toBe('/Users/test/test.ts');
        expect(result.input._intent).toBeUndefined();
      }
    });

    it('blocks direct label folder reads and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;

      const result = runPreToolUseChecks(createInput({
        toolName: 'Read',
        input: { file_path: '/test/workspace/labels/config.json' },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('no CLI subcommand');
        expect(result.reason).toContain('docs/labels.md');
        expect(result.reason).toContain('labels/');
      }
    });

    it('blocks direct label config writes and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;
      mockDetectConfigFileType.mockImplementation(() => ({ type: 'labels', displayFile: 'labels/config.json' }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Write',
        input: { file_path: '/test/workspace/labels/config.json', content: '{}' },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('no CLI subcommand');
        expect(result.reason).toContain('docs/labels.md');
      }
    });

    it('does not apply config-file CLI redirect when feature is disabled', () => {
      mockPoloAiCliFlag = false;
      mockDetectConfigFileType.mockImplementation(() => ({ type: 'labels', displayFile: 'labels/config.json' }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Write',
        input: { file_path: '/test/workspace/labels/config.json', content: '{}' },
      }));

      expect(result.type).toBe('allow');
    });

    it('does not block label config writes when feature is disabled', () => {
      mockPoloAiCliFlag = false;
      mockDetectConfigFileType.mockImplementation(() => ({ type: 'labels', displayFile: 'labels/config.json' }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Write',
        input: { file_path: '/test/workspace/labels/config.json', content: '{}' },
      }));

      expect(result.type).toBe('allow');
    });

    it('does not block bash commands touching automations files when feature is disabled', () => {
      mockPoloAiCliFlag = false;

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'python3 scripts/update.py automations.json' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('allow');
    });

    it('blocks direct automations config edits and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;
      mockDetectConfigFileType.mockImplementation(() => ({ type: 'automations', displayFile: 'automations.json' }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Edit',
        input: {
          file_path: '/test/workspace/automations.json',
          old_string: 'A',
          new_string: 'B',
        },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('no CLI subcommand');
        expect(result.reason).toContain('docs/automations.md');
        expect(result.reason).toContain('automations.json');
      }
    });

    it('blocks direct source config edits and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;
      mockDetectConfigFileType.mockImplementation(() => ({
        type: 'source',
        slug: 'linear',
        displayFile: 'sources/linear/config.json',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Edit',
        input: {
          file_path: '/test/workspace/sources/linear/config.json',
          old_string: 'A',
          new_string: 'B',
        },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('no CLI subcommand');
        expect(result.reason).toContain('docs/sources.md');
        expect(result.reason).toContain('sources/linear/config.json');
      }
    });

    it('blocks direct skill file edits and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;
      mockDetectConfigFileType.mockImplementation(() => ({
        type: 'skill',
        slug: 'commit-helper',
        displayFile: 'skills/commit-helper/SKILL.md',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Edit',
        input: {
          file_path: '/test/workspace/skills/commit-helper/SKILL.md',
          old_string: 'A',
          new_string: 'B',
        },
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('no CLI subcommand');
        expect(result.reason).toContain('docs/skills.md');
        expect(result.reason).toContain('skills/commit-helper/SKILL.md');
      }
    });

    it('blocks bash commands touching labels paths and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'python3 scripts/update.py labels/config.json' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('docs/labels.md');
        expect(result.reason).toContain('no CLI subcommand');
      }
    });

    it('allows bash polo-ai label commands through labels guard', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'polo-ai label list' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('allow');
    });

    it('blocks bash commands touching automations files and points to app-managed config guidance when feature is enabled', () => {
      mockPoloAiCliFlag = true;

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'python3 scripts/update.py automations.json' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('docs/automations.md');
        expect(result.reason).toContain('no CLI subcommand');
      }
    });

    it('allows bash polo-ai automation commands through config-domain bash guard', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'polo-ai automation list' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('allow');
    });

    it('does not apply config-domain bash guard when feature is disabled', () => {
      mockPoloAiCliFlag = false;

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'python3 scripts/update.py automations.json' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('allow');
    });

    it('does not block unrelated non-workspace labels paths in bash commands', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'python3 script.py /tmp/labels/config.json' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('allow');
    });
  });

  // ============================================================
  // Step 6: Ask-mode prompt decision
  // ============================================================

  describe('step 6: ask-mode prompt decision', () => {
    beforeEach(() => {
      mockEffectivePermissionMode = 'ask';
    });

    it('prompts for bash commands in ask mode', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'npm install express' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') {
        expect(result.promptType).toBe('bash');
        expect(result.command).toBe('npm install express');
      }
    });

    it('prompts for file write tools in ask mode', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Write',
        input: { file_path: '/test/file.ts', content: 'hello' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') {
        expect(result.promptType).toBe('file_write');
        expect(result.description).toContain('/test/file.ts');
      }
    });

    it('prompts for Edit in ask mode', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Edit',
        input: { file_path: '/test/file.ts', old_string: 'a', new_string: 'b' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') {
        expect(result.promptType).toBe('file_write');
      }
    });

    it('does not prompt in allow-all mode', () => {
      mockEffectivePermissionMode = 'allow-all';

      // POO-425 (L3): the catastrophic check moved ahead of the localAccess
      // guard, so `rm -rf /` would now card here — this step-6 case uses a
      // non-catastrophic command to pin "no ask card in allow-all".
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'npm run build' },
        permissionMode: 'allow-all',
      }));

      expect(result.type).toBe('allow');
    });

    it('does not prompt in safe mode (blocked at step 1 instead)', () => {
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Blocked in safe mode',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('block');
    });

    it('includes modifiedInput in prompt when transforms changed the input', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Write',
        input: { file_path: '~/test.ts', content: 'hello', _intent: 'write file' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') {
        expect(result.modifiedInput).toBeDefined();
        expect(result.modifiedInput!.file_path).toBe('/Users/test/test.ts');
        expect(result.modifiedInput!._intent).toBeUndefined();
      }
    });

    it('omits modifiedInput in prompt when no transforms applied', () => {
      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'npm test' },
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('prompt');
      if (result.type === 'prompt') {
        expect(result.modifiedInput).toBeUndefined();
      }
    });
  });

  // ============================================================
  // Pipeline ordering
  // ============================================================

  describe('pipeline ordering', () => {
    it('permission check runs before source blocking', () => {
      // If tool is blocked by mode, source blocking should not run
      mockEffectivePermissionMode = 'ask';
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Not allowed',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: [],
        allSourceSlugs: ['linear'],
        permissionMode: 'ask',
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('Not allowed');
        expect(result.reason).toContain('Effective mode: Ask to Edit');
      }
    });

    it('source blocking runs before prerequisite check', () => {
      // Inactive source → source_activation_needed (not prerequisite block)
      const prereqManager = createMockPrerequisiteManager({
        checkPrerequisites: () => ({
          allowed: false,
          blockReason: 'Read guide.md first',
        }),
      });

      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: [],
        allSourceSlugs: ['linear'],
        prerequisiteManager: prereqManager,
      }));

      expect(result.type).toBe('source_activation_needed');
    });

    it('prerequisite check runs before call_llm interception', () => {
      // This scenario is contrived (call_llm is from session server which is exempt
      // from prerequisites), but validates pipeline order for other session tools
      const prereqManager = createMockPrerequisiteManager({
        checkPrerequisites: (toolName: string) => {
          if (toolName === 'mcp__custom__some_tool') {
            return { allowed: false, blockReason: 'blocked' };
          }
          return { allowed: true };
        },
      });

      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__custom__some_tool',
        input: {},
        activeSourceSlugs: ['custom'],
        allSourceSlugs: ['custom'],
        prerequisiteManager: prereqManager,
      }));

      expect(result.type).toBe('block');
    });

    it('call_llm interception runs before transforms', () => {
      // call_llm should be intercepted even if input has metadata
      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__session__call_llm',
        input: { model: 'haiku', _intent: 'summarize' },
      }));

      expect(result.type).toBe('call_llm_intercept');
      if (result.type === 'call_llm_intercept') {
        // Input should be passed through unmodified (no stripping)
        expect(result.input._intent).toBe('summarize');
      }
    });
  });

  // ============================================================
  // Debug callback
  // ============================================================

  describe('debug callback', () => {
    it('calls onDebug when tool is blocked by mode', () => {
      mockEffectivePermissionMode = 'ask';
      const debugMessages: string[] = [];
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Not allowed in safe mode',
      }));

      runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        permissionMode: 'ask',
        onDebug: (msg) => debugMessages.push(msg),
      }));

      expect(debugMessages.length).toBeGreaterThan(0);
      expect(debugMessages[0]).toContain('ask');
      expect(debugMessages[0]).toContain('Bash');
    });

    it('calls onDebug for source activation', () => {
      const debugMessages: string[] = [];

      runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: [],
        allSourceSlugs: ['linear'],
        onDebug: (msg) => debugMessages.push(msg),
      }));

      expect(debugMessages.some(m => m.includes('linear'))).toBe(true);
    });
  });
});

// ============================================================
// POO-425: local access guard (pipeline step 1.5) — decision order:
// (a) catastrophic command → (b) location classification
// (personal_folder / computer_search / app_folder / other_project).
// Attended = `allowAskingUser === true`; ONLY attended sessions consult
// memory (session FolderMemory + project remembered grants).
// ============================================================

describe('POO-425 local access guard (step 1.5)', () => {
  beforeEach(() => {
    mockEffectivePermissionMode = 'allow-all';
    mockPlanMode = false;
    mockShouldAllowToolInMode.mockReset();
    mockShouldAllowToolInMode.mockImplementation(() => ({ allowed: true, reason: '' }));
    mockIsReadOnlyBashCommandWithConfig.mockReset();
    mockIsReadOnlyBashCommandWithConfig.mockImplementation(() => false);
    mockRememberedGrants = [];
  });

  /**
   * Minimal scope context — no designations, no memory; defaults to an
   * ATTENDED session (`allowAskingUser: true`; pass `false` or drop the bit
   * via `localAccess: {}` for the unattended rule-12 cases).
   */
  function scopeContext(overrides?: Partial<LocalAccessGuardInput>): LocalAccessGuardInput {
    return { allowAskingUser: true, ...overrides };
  }

  /** Persistent-grant scope used by the project-memory tests. */
  const REMEMBER_SCOPE: RememberedGrantScope = {
    kind: 'project', productSpaceId: 'space-1', projectId: 'proj-1', label: '预算项目',
  };
  const CONTAINER_ROOT = '~/Library/Containers/com.example.app';

  function rememberGrant(kind: string, pattern: string, match?: 'prefix' | 'exact'): void {
    mockRememberedGrants.push({
      scopeKey: scopeKeyOf(REMEMBER_SCOPE), kind, pattern, label: pattern, ...(match ? { match } : {}),
    });
  }

  // ----------------------------------------------------------
  // (b) personal folders: no card in ANY mode while attended
  // (decision 1 — the folder cards are gone; rule 02).
  // ----------------------------------------------------------

  it('allow-all + attended: Read of a personal folder is allowed without a card', () => {
    const debugMessages: string[] = [];
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Downloads/report.pdf' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
      onDebug: (msg) => debugMessages.push(msg),
    }));

    // The guard let the call through, so the pipeline continues into step 5a
    // and returns the ~-expanded input as a modify — never a folder prompt.
    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Downloads/report.pdf');
    }
    expect(debugMessages.some(m => m.includes('allowed without card'))).toBe(true);
    // Lazy expansion: the ~ path is expanded exactly once (pipeline step 5a)
    // and the "confirming" log never fires on the allowed path.
    expect(debugMessages.filter(m => m.includes('Expanding path')).length).toBe(1);
    expect(debugMessages.some(m => m.includes('Local access guard: confirming'))).toBe(false);
  });

  it('plan overlay + attended: Bash ls of a personal folder is allowed without a card', () => {
    // POO-565: the old 'safe' read-only flow is the plan overlay — read-only
    // commands pass silently, no ask-mode change card.
    mockEffectivePermissionMode = 'ask';
    mockPlanMode = true;
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'ls ~/Downloads' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('allow');
  });

  it('ask + attended: Read of a personal folder is allowed without a card', () => {
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Documents/a.md');
    }
  });

  it('external volume + attended: Read on /Volumes/Backup is allowed without a card in every mode', () => {
    const allowAll = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '/Volumes/Backup/x.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));
    expect(allowAll.type).toBe('allow');

    // POO-565 review P2-7: the original 'safe'-mode half of this case — the
    // plan overlay (ask + plan ON) restores that read-only coverage: read-only
    // Glob still flows through without a card.
    mockEffectivePermissionMode = 'ask';
    mockPlanMode = true;
    const planOn = runPreToolUseChecks(createInput({
      toolName: 'Glob',
      input: { pattern: '*', path: '/Volumes/Backup' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));
    // Deterministic: the absolute volume path needs no ~ expansion, so the
    // call falls through to the plain allow result.
    expect(planOn.type).toBe('allow');
  });

  it('no localAccess input: the catastrophic check still runs (L3), the scope guard does not', () => {
    // POO-425 (L3): the catastrophic check needs no scope context — legacy
    // callers without `localAccess` still get the rule-09 card.
    const catastrophic = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~/Documents' },
      permissionMode: 'allow-all',
    }));
    expect(catastrophic.type).toBe('prompt');
    if (catastrophic.type === 'prompt') {
      expect(catastrophic.promptType).toBe('catastrophic_command');
      expect(catastrophic.grant).toEqual({ session: false, project: false });
    }

    // Non-catastrophic commands flow through exactly as before (no scope
    // guard → no location classification, no location card).
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~ -iname "*x*"' },
      permissionMode: 'allow-all',
    }));

    expect(result.type).toBe('allow');
  });

  it('everyday paths stay untouched: workspace files and non-protected home dirs allow', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'ls ~/Library/Developer && cat ~/project/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('allow');
  });

  // ----------------------------------------------------------
  // (b) literal designation (rule 10): the classifier consults
  // `recentUserMessages` — the pipeline passes them through verbatim.
  // ----------------------------------------------------------

  it('a path spelled in a recent user message designates for ATTENDED sessions only (Q2)', () => {
    // POO-425 (Q2 ruling): unattended sessions never get the literal
    // designation — rule 12 refuses ask-tier positions even when the user
    // spelled the path earlier. The pipeline hands the classifier an empty
    // recentUserMessages buffer while the structured sources keep applying.
    const unattended = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({
        allowAskingUser: false,
        recentUserMessages: ['请看这个文件 ~/Library/Containers/com.example.app/Data/file.txt'],
      }),
    }));

    expect(unattended.type).toBe('prompt');
    if (unattended.type === 'prompt') {
      expect(unattended.promptType).toBe('local_folder_access');
    }

    // The same literal path in an attended session is 「用户亲手给的」 — no card.
    const attended = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({
        allowAskingUser: true,
        recentUserMessages: ['请看这个文件 ~/Library/Containers/com.example.app/Data/file.txt'],
      }),
    }));

    expect(attended.type).toBe('modify');
    if (attended.type === 'modify') {
      expect(attended.input.file_path).toBe('/Users/test/Library/Containers/com.example.app/Data/file.txt');
    }
  });

  it('a bare ~ in the message designates nothing — app data still asks when unattended', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ allowAskingUser: false, recentUserMessages: ['shell 里 cd ~ 是什么意思？'] }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject).toEqual({ kind: 'app_folder', app: 'com.example.app' });
    }
  });

  it('prose glued after the file name keeps the whole spelling designated — attended (Q2 excludes unattended)', () => {
    // Attended: the glued-prose spelling is still a literal appearance → no card.
    const attended = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/报告.pdf' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({
        allowAskingUser: true,
        recentUserMessages: ['读一下~/Library/Containers/com.example.app/Data/报告.pdf的内容，重点看第1章'],
      }),
    }));

    expect(attended.type).toBe('modify');
    if (attended.type === 'modify') {
      expect(attended.input.file_path).toBe('/Users/test/Library/Containers/com.example.app/Data/报告.pdf');
    }

    // POO-425 (Q2): unattended sessions keep asking even for the exact path.
    const unattended = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/报告.pdf' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({
        allowAskingUser: false,
        recentUserMessages: ['读一下~/Library/Containers/com.example.app/Data/报告.pdf的内容，重点看第1章'],
      }),
    }));

    expect(unattended.type).toBe('prompt');
    if (unattended.type === 'prompt') {
      expect(unattended.promptType).toBe('local_folder_access');
    }
  });

  it('a CJK-glued Library spelling does not designate ~/Library — app data still asks when unattended', () => {
    const mailContainer = `${homedir()}/Library/Containers/com.apple.mail/Data/y`;
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `cat ${mailContainer}` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ allowAskingUser: false, recentUserMessages: ['帮我看一下 ~/Library缓存/x 的内容'] }),
    }));

    // `~/Library缓存` must not release `~/Library`: the Mail container read
    // still gets the app-data card. POO-425 (M5): the known container rides
    // its stable display-name ID.
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject).toEqual({ kind: 'app_folder', app: '邮件', appId: 'mail' });
    }
  });

  it('a volume-prefixed home twin in the message does not designate the real Desktop', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${homedir()}/Desktop/其他.pdf` },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ allowAskingUser: false, recentUserMessages: [`帮我看/Volumes/备份盘${homedir()}/Desktop/x.pdf`] }),
    }));

    // `/Users/<home>/Desktop` is the tail of a longer path in the same
    // whitespace segment — it never releases the real Desktop.
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Desktop']);
    }
  });

  // ----------------------------------------------------------
  // (b) app folders and other projects: the four-button card with
  // `subject` / `grant` / `rememberKey`; memory hits pass silently.
  // ----------------------------------------------------------

  it('attended first touch of app data returns a local_folder_access card with subject and grant', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject).toEqual({ kind: 'app_folder', app: 'com.example.app' });
      // No scope → the project level is not offered; the session level is.
      expect(result.grant).toEqual({ session: true, project: false });
      expect(result.rememberKey).toEqual({
        kind: 'app_folder',
        pattern: normalizeAccessPath(CONTAINER_ROOT),
        label: 'com.example.app',
      });
      expect(result.folderKeys).toEqual([normalizeAccessPath(CONTAINER_ROOT)]);
      expect(result.folderPaths).toEqual([normalizeAccessPath(CONTAINER_ROOT)]);
      // Design point 6: the prompt carries the ~-expanded input.
      expect(result.modifiedInput).toBeDefined();
      expect(result.modifiedInput!.file_path).toBe('/Users/test/Library/Containers/com.example.app/Data/file.txt');
    }
  });

  it('a session-scope grant offers the project level on the card (grant.project true)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      // POO-425 (M4): the card states what 「始终允许」 would remember.
      expect(result.grant).toEqual({
        session: true,
        project: true,
        projectTarget: { kind: 'app_folder', app: 'com.example.app' },
      });
      expect(result.rememberKey).toBeDefined();
    }
  });

  it('an other-project read returns a card with the other_project subject', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `cat ${homedir()}/Polo/项目文件/其他空间/预算项目/notes.md` },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject?.kind).toBe('other_project');
      if (result.subject?.kind === 'other_project') {
        expect(result.subject.project).toBe('预算项目');
      }
      expect(result.grant).toEqual({ session: true, project: false });
      expect(result.rememberKey?.kind).toBe('project_files');
    }
  });

  it('a folder remembered for the SESSION passes without a card', () => {
    const base: Partial<PreToolUseInput> = {
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
    };
    // Without memory: the card fires.
    const without = runPreToolUseChecks(createInput({ ...base, localAccess: scopeContext() }));
    expect(without.type).toBe('prompt');

    // With the session folder memory holding the app folder root: no card.
    const withMemory = runPreToolUseChecks(createInput({
      ...base,
      localAccess: scopeContext({ rememberedFolders: [CONTAINER_ROOT] }),
    }));
    expect(withMemory.type).toBe('modify');
  });

  it('a LOCATION grant remembered for the PROJECT passes without a card', () => {
    rememberGrant('app_folder', CONTAINER_ROOT, undefined);
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    // The classifier consults the project-level location roots and allows.
    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Library/Containers/com.example.app/Data/file.txt');
    }
  });

  it('call_llm attachments under an app container are prompted before the step-4 early return', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'mcp__session__call_llm',
      input: { model: 'haiku', prompt: 'summarize', attachments: [{ path: '~/Library/Containers/com.example.app/Data/x.pdf' }] },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    // NOT call_llm_intercept — the folder card is the call's one card (rule 09).
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject?.kind).toBe('app_folder');
    }
  });

  // ----------------------------------------------------------
  // (b) computer search: two-button card in every case; NO memory
  // (session or project) ever covers it.
  // ----------------------------------------------------------

  it('a home sweep returns the computer_search card with grant {false,false}', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~ -iname "*host*"' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('computer_search');
      expect(result.description).toBe('整台电脑');
      expect(result.command).toBe('find ~ -iname "*host*"');
      expect(result.grant).toEqual({ session: false, project: false });
      expect(result.subject).toBeUndefined();
    }
  });

  it('a catalog-parent sweep is a computer search too', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~/Library/CloudStorage -name x' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('computer_search');
    }
  });

  it('project memory never covers a computer search', () => {
    rememberGrant('app_folder', '~', undefined);
    rememberGrant('project_files', '/', undefined);
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~ -name x' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('computer_search');
    }
  });

  it('rule 09: in ask mode the guard prompt wins — no second bash card for a home sweep', () => {
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~ -name x' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('computer_search');
    }
  });

  // ----------------------------------------------------------
  // (a) catastrophic commands: before every designation pass and
  // every memory; two-button card; memory never applies.
  // ----------------------------------------------------------

  it('allow-all + attended: rm -rf of a home-level folder returns the catastrophic card', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~/Downloads' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('catastrophic_command');
      expect(result.command).toBe('rm -rf ~/Downloads');
      expect(result.description.length).toBeGreaterThan(0);
      expect(result.grant).toEqual({ session: false, project: false });
    }
  });

  it('catastrophic commands fire before any memory', () => {
    rememberGrant('command_prefix', 'rm', undefined);
    rememberGrant('app_folder', '~', undefined);
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('catastrophic_command');
    }
  });

  it('a literal designation does not excuse a catastrophic command', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~/Documents' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ recentUserMessages: ['把 ~/Documents 清一下吧'] }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('catastrophic_command');
    }
  });

  it('rm -rf ./build and rm file.txt are not catastrophic — they flow to the ask card', () => {
    mockEffectivePermissionMode = 'ask';
    const build = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ./build' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));
    expect(build.type).toBe('prompt');
    if (build.type === 'prompt') {
      expect(build.promptType).toBe('bash');
      // `rm` is a no-persist first word: allow-once / deny only.
      expect(build.grant).toEqual({ session: false, project: false });
      expect(build.rememberKey).toBeUndefined();
    }

    const plainFile = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm file.txt' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));
    expect(plainFile.type).toBe('prompt');
    if (plainFile.type === 'prompt') {
      expect(plainFile.promptType).toBe('bash');
      expect(plainFile.grant).toEqual({ session: false, project: false });
    }

    // In a non-ask mode both commands pass without any card.
    mockEffectivePermissionMode = 'allow-all';
    expect(runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ./build' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    })).type).toBe('allow');
  });

  it('plan mode: rm -rf ~/Downloads is intercepted by the MODE check before the catastrophic card', () => {
    mockEffectivePermissionMode = 'ask';
    mockShouldAllowToolInMode.mockImplementation((toolName, input, mode) => ({
      allowed: false,
      reason: `${String(toolName)} is not in the read-only allowlist (${String(mode)})`,
    }));

    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~/Downloads' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('block');
  });

  // ----------------------------------------------------------
  // Rule 12: unattended sessions (capability bit false or missing)
  // get the prompt for every restricted tier — and consult NO memory.
  // ----------------------------------------------------------

  it('unattended: a personal folder read still returns the legacy folder prompt', () => {
    const missingBit = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'allow-all',
      localAccess: {},
    }));
    expect(missingBit.type).toBe('prompt');
    if (missingBit.type === 'prompt') {
      expect(missingBit.promptType).toBe('local_folder_access');
      expect(missingBit.folderKeys).toEqual(['~/Documents']);
      expect(missingBit.subject).toBeUndefined();
    }

    const bitFalse = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'ask',
      localAccess: scopeContext({ allowAskingUser: false }),
    }));
    expect(bitFalse.type).toBe('prompt');
    if (bitFalse.type === 'prompt') {
      expect(bitFalse.promptType).toBe('local_folder_access');
    }
  });

  it('unattended: an app-folder read returns the prompt even with project grants present', () => {
    rememberGrant('app_folder', CONTAINER_ROOT, undefined);
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ allowAskingUser: false, rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.subject).toEqual({ kind: 'app_folder', app: 'com.example.app' });
    }
  });

  it('unattended: computer search and catastrophic commands still return prompts', () => {
    const search = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'mdfind 主持稿' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ allowAskingUser: false }),
    }));
    expect(search.type).toBe('prompt');
    if (search.type === 'prompt') {
      expect(search.promptType).toBe('computer_search');
    }

    const catastrophic = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~' },
      permissionMode: 'ask',
      localAccess: scopeContext({ allowAskingUser: false }),
    }));
    expect(catastrophic.type).toBe('prompt');
    if (catastrophic.type === 'prompt') {
      expect(catastrophic.promptType).toBe('catastrophic_command');
    }
  });

  it('unattended: the ask-mode ordinary card ignores project memory too (rule 06)', () => {
    rememberGrant('file', '/Users/test/report.md', undefined);
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Write',
      input: { file_path: '/Users/test/report.md', content: 'x' },
      permissionMode: 'ask',
      localAccess: scopeContext({ allowAskingUser: false, rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    // The memory would cover this file for an ATTENDED session; the bit is
    // false, so no memory is consulted and the ordinary card still fires.
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('file_write');
    }
  });

  // ----------------------------------------------------------
  // Fail-open (design point 5): a broken guard never breaks the pipeline.
  // ----------------------------------------------------------

  it('internal error in the memory lookup fails open — the call proceeds', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.example.app/Data/file.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({
        rememberedFolders: {
          has: () => { throw new Error('memory exploded'); },
        },
      }),
    }));

    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Library/Containers/com.example.app/Data/file.txt');
    }
  });

  // ----------------------------------------------------------
  // Step 6 wiring through the full pipeline: the ask-mode ordinary
  // card carries `grant` + `rememberKey` and honors project memory.
  // ----------------------------------------------------------

  it('ask + attended + scope: a remembered file grant suppresses the Write card', () => {
    rememberGrant('file', '/Users/test/report.md', undefined);
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Write',
      input: { file_path: '/Users/test/report.md', content: 'x' },
      permissionMode: 'ask',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('allow');
  });

  it('ask + attended + scope: a remembered command grant suppresses the Bash card', () => {
    rememberGrant('command_prefix', 'npm install', undefined);
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'npm install left-pad' },
      permissionMode: 'ask',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
    }));

    expect(result.type).toBe('allow');
  });

  it('ask + attended + scope: a remembered tool grant suppresses the MCP card', () => {
    rememberGrant('mcp_tool', 'mcp__linear__createIssue', undefined);
    mockEffectivePermissionMode = 'ask';
    // The MCP mutation probe must classify the tool as a mutation (blocked in
    // safe mode) or the pipeline never reaches the prompt at all.
    mockShouldAllowToolInMode.mockImplementation(
      (_tool: string, _input: Record<string, unknown>, gate: unknown) =>
        (gate as { planMode?: boolean } | undefined)?.planMode === true
          ? { allowed: false, reason: 'mutation' }
          : { allowed: true, reason: '' }
    );
    const result = runPreToolUseChecks(createInput({
      toolName: 'mcp__linear__createIssue',
      input: { title: 'Bug' },
      permissionMode: 'ask',
      localAccess: scopeContext({ rememberedGrantScope: REMEMBER_SCOPE }),
      activeSourceSlugs: ['linear'],
      allSourceSlugs: ['linear'],
    }));

    expect(result.type).toBe('allow');
  });
});

// ============================================================
// shouldPromptInAskMode
// ============================================================

describe('shouldPromptInAskMode', () => {
  let pm: PermissionManagerLike;

  beforeEach(() => {
    pm = createMockPermissionManager();
    mockShouldAllowToolInMode.mockReset();
    mockIsApiEndpointAllowed.mockReset();
    mockIsApiEndpointAllowed.mockImplementation(() => false);
    mockIsReadOnlyBashCommandWithConfig.mockReset();
    mockIsReadOnlyBashCommandWithConfig.mockImplementation(() => false);
    mockDetectConfigFileType.mockReset();
    mockDetectConfigFileType.mockImplementation(() => null);
    mockDetectAppConfigFileType.mockReset();
    mockDetectAppConfigFileType.mockImplementation(() => null);
    mockValidateConfigFileContent.mockReset();
    mockValidateConfigFileContent.mockImplementation(() => null);
    mockReadOnlyBashPatterns = [];
    mockPoloAiCliFlag = false;
    // The step-1.5 describe's wiring tests push grants here; leaking them
    // into THIS describe's memory-backed assertions suppresses cards.
    mockRememberedGrants = [];
  });

  // --- File writes ---

  describe('file write tools', () => {
    it('prompts for Write tool', () => {
      const result = shouldPromptInAskMode('Write', { file_path: '/test/file.ts', content: 'x' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('file_write');
      expect(result!.description).toContain('/test/file.ts');
    });

    it('prompts for Edit tool', () => {
      const result = shouldPromptInAskMode('Edit', { file_path: '/test/a.ts' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('file_write');
    });

    it('prompts for MultiEdit tool', () => {
      const result = shouldPromptInAskMode('MultiEdit', { file_path: '/test/a.ts' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('file_write');
    });

    it('prompts for NotebookEdit with notebook_path', () => {
      const result = shouldPromptInAskMode('NotebookEdit', { notebook_path: '/test/nb.ipynb' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('file_write');
      expect(result!.description).toContain('/test/nb.ipynb');
    });

    it('auto-allows whitelisted file write tools', () => {
      pm = createMockPermissionManager({
        isCommandWhitelisted: (cmd) => cmd === 'Write',
      });

      const result = shouldPromptInAskMode('Write', { file_path: '/test/a.ts' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });
  });

  // --- Bash ---

  describe('bash commands', () => {
    it('prompts for bash commands', () => {
      const result = shouldPromptInAskMode('Bash', { command: 'npm install express' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('bash');
      expect(result!.command).toBe('npm install express');
    });

    it('auto-allows read-only bash commands (AST-validated)', () => {
      mockIsReadOnlyBashCommandWithConfig.mockImplementation(() => true);

      const result = shouldPromptInAskMode('Bash', { command: 'ls -la' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });

    it('does NOT auto-allow bash commands with redirects (e.g. cat > file)', () => {
      // isReadOnlyBashCommandWithConfig uses AST validation which catches redirects
      mockIsReadOnlyBashCommandWithConfig.mockImplementation(() => false);

      const result = shouldPromptInAskMode('Bash', { command: 'cat /etc/hosts > /tmp/test' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('bash');
      expect(result!.command).toBe('cat /etc/hosts > /tmp/test');
    });

    it('auto-allows whitelisted non-dangerous commands', () => {
      pm = createMockPermissionManager({
        isCommandWhitelisted: (cmd) => cmd === 'npm',
        isDangerousCommand: () => false,
        getBaseCommand: (cmd) => cmd.split(/\s+/)[0] || cmd,
      });

      const result = shouldPromptInAskMode('Bash', { command: 'npm test' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });

    it('still prompts for whitelisted dangerous commands', () => {
      pm = createMockPermissionManager({
        isCommandWhitelisted: (cmd) => cmd === 'rm',
        isDangerousCommand: (cmd) => cmd === 'rm',
        getBaseCommand: (cmd) => cmd.split(/\s+/)[0] || cmd,
      });

      const result = shouldPromptInAskMode('Bash', { command: 'rm -rf /important' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('bash');
    });

    it('auto-allows curl to whitelisted domain', () => {
      pm = createMockPermissionManager({
        getBaseCommand: (cmd) => cmd.split(/\s+/)[0] || cmd,
        extractDomainFromNetworkCommand: () => 'api.example.com',
        isDomainWhitelisted: (domain) => domain === 'api.example.com',
      });

      const result = shouldPromptInAskMode('Bash', { command: 'curl https://api.example.com/data' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });

    it('prompts for curl to non-whitelisted domain', () => {
      pm = createMockPermissionManager({
        getBaseCommand: (cmd) => cmd.split(/\s+/)[0] || cmd,
        extractDomainFromNetworkCommand: () => 'evil.com',
        isDomainWhitelisted: () => false,
      });

      const result = shouldPromptInAskMode('Bash', { command: 'curl https://evil.com/data' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('bash');
    });
  });

  // --- MCP mutations ---

  describe('MCP mutations', () => {
    it('prompts for MCP mutations (blocked in safe mode)', () => {
      mockShouldAllowToolInMode.mockImplementation(
        (_tool: string, _input: Record<string, unknown>, gate: unknown) =>
          (gate as { planMode?: boolean } | undefined)?.planMode === true
            ? { allowed: false, reason: 'mutation' }
            : { allowed: true, reason: '' }
      );

      const result = shouldPromptInAskMode('mcp__linear__createIssue', { title: 'Bug' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['linear'],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('mcp_mutation');
      expect(result!.description).toContain('linear');
    });

    it('auto-allows MCP read-only tools (not blocked in safe mode)', () => {
      mockShouldAllowToolInMode.mockImplementation(() => ({ allowed: true, reason: '' }));

      const result = shouldPromptInAskMode('mcp__linear__listIssues', {}, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['linear'],
      });

      expect(result).toBeNull();
    });

    it('auto-allows whitelisted MCP mutations', () => {
      mockShouldAllowToolInMode.mockImplementation(
        (_tool: string, _input: Record<string, unknown>, gate: unknown) =>
          (gate as { planMode?: boolean } | undefined)?.planMode === true
            ? { allowed: false, reason: 'mutation' }
            : { allowed: true, reason: '' }
      );

      pm = createMockPermissionManager({
        isCommandWhitelisted: (cmd) => cmd === 'mcp__linear__createIssue',
      });

      const result = shouldPromptInAskMode('mcp__linear__createIssue', { title: 'Bug' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['linear'],
      });

      expect(result).toBeNull();
    });
  });

  // --- API mutations ---

  describe('API mutations', () => {
    it('prompts for non-GET API calls', () => {
      const result = shouldPromptInAskMode('api_github', { method: 'POST', path: '/repos' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['github'],
      });

      expect(result).not.toBeNull();
      expect(result!.promptType).toBe('api_mutation');
      expect(result!.description).toContain('POST');
    });

    it('auto-allows GET API calls', () => {
      const result = shouldPromptInAskMode('api_github', { method: 'GET', path: '/repos' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['github'],
      });

      expect(result).toBeNull();
    });

    it('auto-allows API mutations whitelisted in permissions.json', () => {
      mockIsApiEndpointAllowed.mockImplementation(() => true);

      const result = shouldPromptInAskMode('api_github', { method: 'POST', path: '/repos' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['github'],
      });

      expect(result).toBeNull();
    });

    it('auto-allows API mutations whitelisted in session', () => {
      pm = createMockPermissionManager({
        isCommandWhitelisted: (cmd) => cmd === 'POST /repos',
      });

      const result = shouldPromptInAskMode('api_github', { method: 'POST', path: '/repos' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['github'],
      });

      expect(result).toBeNull();
    });

    it('defaults to GET for missing method', () => {
      const result = shouldPromptInAskMode('api_github', { path: '/repos' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['github'],
      });

      // GET → no prompt
      expect(result).toBeNull();
    });
  });

  // --- Non-prompting tools ---

  describe('non-prompting tools', () => {
    it('returns null for Read tool', () => {
      const result = shouldPromptInAskMode('Read', { file_path: '/test/file.ts' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });

    it('returns null for Glob tool', () => {
      const result = shouldPromptInAskMode('Glob', { pattern: '**/*.ts' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });

    it('returns null for Grep tool', () => {
      const result = shouldPromptInAskMode('Grep', { pattern: 'TODO' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });

    it('returns null for Task tool', () => {
      const result = shouldPromptInAskMode('Task', {}, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });

      expect(result).toBeNull();
    });
  });

  // ----------------------------------------------------------
  // POO-425 (design point i): the ordinary card's grant buttons and
  // remember key, plus the project-memory suppression (rule 06).
  // ----------------------------------------------------------

  describe('POO-425 grant + rememberKey + project memory', () => {
    /** Minimal in-memory AskPromptMemory wired to the mock grant list. */
    function askMemory(): AskPromptMemory {
      const scope: RememberedGrantScope = {
        kind: 'project', productSpaceId: 'space-1', projectId: 'proj-1', label: '预算项目',
      };
      return {
        scope,
        hasFile: (absPath) => mockRememberedGrants.some(
          (grant) => grant.scopeKey === scopeKeyOf(scope) && grant.kind === 'file'
            && grant.pattern.replace(/\/+$/, '').toLowerCase() === absPath.replace(/\/+$/, '').toLowerCase()
        ),
        hasCommand: (command) => {
          const grantKey = commandGrantKey(command);
          return mockRememberedGrants.some(
            (grant) => grant.scopeKey === scopeKeyOf(scope) && grant.kind === 'command_prefix'
              && grant.pattern === grantKey.pattern && (grantKey.match === 'exact') === (grant.match === 'exact')
          );
        },
        hasTool: (toolName) => mockRememberedGrants.some(
          (grant) => grant.scopeKey === scopeKeyOf(scope) && grant.kind === 'mcp_tool' && grant.pattern === toolName
        ),
      };
    }

    it('file_write card offers the file-level project grant and remember key', () => {
      // POO-425 review L10: the project level needs a bound grant scope —
      // these tests pass the in-memory scope via askMemory().
      const result = shouldPromptInAskMode('Write', { file_path: '/Users/test/report.md', content: 'x' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      }, undefined, undefined, askMemory());

      expect(result).not.toBeNull();
      if (!result) return;
      expect(result.grant).toEqual({
        session: false, // stub has no canRememberForSession → false
        project: true,
        projectTarget: { kind: 'file', path: '/Users/test/report.md' },
      });
      expect(result.rememberKey).toEqual({ kind: 'file', pattern: '/Users/test/report.md', label: '/Users/test/report.md' });
    });

    it('file_write remembers the session level only when the PermissionManager says so', () => {
      pm = createMockPermissionManager({ canRememberForSession: () => true });
      const result = shouldPromptInAskMode('Write', { file_path: '/Users/test/a.md' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      }, undefined, undefined, askMemory());

      expect(result?.grant?.session).toBe(true);
      expect(result?.grant?.project).toBe(true);
    });

    it('bash card remembers the command class (multi-subcommand tools take two words)', () => {
      const result = shouldPromptInAskMode('Bash', { command: 'npm install left-pad' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      }, undefined, undefined, askMemory());

      expect(result?.promptType).toBe('bash');
      expect(result?.grant?.project).toBe(true);
      expect(result?.grant?.projectTarget).toEqual({ kind: 'command_prefix', command: 'npm install' });
      expect(result?.rememberKey).toEqual({ kind: 'command_prefix', pattern: 'npm install', label: 'npm install' });
    });

    it('a multi-segment command is remembered only as an exact grant', () => {
      const command = 'cat a.md > /tmp/out.md && echo done';
      const result = shouldPromptInAskMode('Bash', { command }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      }, undefined, undefined, askMemory());

      expect(result?.grant?.project).toBe(true);
      expect(result?.grant?.projectTarget).toEqual({ kind: 'command_exact', command });
      expect(result?.rememberKey).toEqual({ kind: 'command_prefix', pattern: command, label: command, match: 'exact' });
    });

    it('dangerous first words and shell wrappers get no project button', () => {
      const rm = shouldPromptInAskMode('Bash', { command: 'rm -rf /tmp/build' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });
      expect(rm?.grant).toEqual({ session: false, project: false });
      expect(rm?.rememberKey).toBeUndefined();

      const bashC = shouldPromptInAskMode('Bash', { command: 'bash -c "echo hi > /tmp/x"' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });
      expect(bashC?.promptType).toBe('bash');
      expect(bashC?.grant?.project).toBe(false);
    });

    it('mcp_mutation card offers the tool-level grant', () => {
      mockShouldAllowToolInMode.mockImplementation(
        (_tool: string, _input: Record<string, unknown>, gate: unknown) =>
          (gate as { planMode?: boolean } | undefined)?.planMode === true
            ? { allowed: false, reason: 'mutation' }
            : { allowed: true, reason: '' }
      );
      const result = shouldPromptInAskMode('mcp__linear__createIssue', { title: 'Bug' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['linear'],
      }, undefined, undefined, askMemory());

      expect(result?.promptType).toBe('mcp_mutation');
      expect(result?.grant).toEqual({
        session: false,
        project: true,
        projectTarget: { kind: 'mcp_tool', tool: 'mcp__linear__createIssue' },
      });
      expect(result?.rememberKey).toEqual({
        kind: 'mcp_tool', pattern: 'mcp__linear__createIssue', label: 'linear/createIssue',
      });
    });

    it('api_mutation and admin_approval cards carry no grant', () => {
      const api = shouldPromptInAskMode('api_github', { method: 'POST', path: '/repos' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: ['github'],
      });
      expect(api?.promptType).toBe('api_mutation');
      expect(api?.grant).toBeUndefined();
      expect(api?.rememberKey).toBeUndefined();

      const admin = shouldPromptInAskMode('Bash', { command: 'brew install --cask firefox' }, pm, {
        workspaceRootPath: '/test',
        activeSourceSlugs: [],
      });
      expect(admin?.promptType).toBe('admin_approval');
      expect(admin?.grant).toBeUndefined();
      expect(admin?.rememberKey).toBeUndefined();
    });

    it('a remembered file grant auto-allows the Write card', () => {
      const scope: RememberedGrantScope = {
        kind: 'project', productSpaceId: 'space-1', projectId: 'proj-1', label: '预算项目',
      };
      mockRememberedGrants.push({
        scopeKey: scopeKeyOf(scope), kind: 'file', pattern: '/Users/test/report.md', label: '/Users/test/report.md',
      });
      const result = shouldPromptInAskMode(
        'Write', { file_path: '/Users/test/report.md', content: 'x' }, pm,
        { workspaceRootPath: '/test', activeSourceSlugs: [] },
        undefined, undefined, askMemory(),
      );

      expect(result).toBeNull();
    });

    it('a remembered command grant auto-allows the Bash card', () => {
      const scope: RememberedGrantScope = {
        kind: 'project', productSpaceId: 'space-1', projectId: 'proj-1', label: '预算项目',
      };
      mockRememberedGrants.push({
        scopeKey: scopeKeyOf(scope), kind: 'command_prefix', pattern: 'npm install', label: 'npm install',
      });
      const result = shouldPromptInAskMode(
        'Bash', { command: 'npm install left-pad' }, pm,
        { workspaceRootPath: '/test', activeSourceSlugs: [] },
        undefined, undefined, askMemory(),
      );

      expect(result).toBeNull();
    });

    it('a remembered tool grant auto-allows the MCP card', () => {
      const scope: RememberedGrantScope = {
        kind: 'project', productSpaceId: 'space-1', projectId: 'proj-1', label: '预算项目',
      };
      mockRememberedGrants.push({
        scopeKey: scopeKeyOf(scope), kind: 'mcp_tool', pattern: 'mcp__linear__createIssue', label: 'linear/createIssue',
      });
      mockShouldAllowToolInMode.mockImplementation(
        (_tool: string, _input: Record<string, unknown>, gate: unknown) =>
          (gate as { planMode?: boolean } | undefined)?.planMode === true
            ? { allowed: false, reason: 'mutation' }
            : { allowed: true, reason: '' }
      );
      const result = shouldPromptInAskMode(
        'mcp__linear__createIssue', { title: 'Bug' }, pm,
        { workspaceRootPath: '/test', activeSourceSlugs: ['linear'] },
        undefined, undefined, askMemory(),
      );

      expect(result).toBeNull();
    });

    it('session whitelist still wins before project memory (existing behavior)', () => {
      pm = createMockPermissionManager({ isCommandWhitelisted: (cmd) => cmd === 'deploy' });
      const result = shouldPromptInAskMode(
        'Bash', { command: 'deploy prod' }, pm,
        { workspaceRootPath: '/test', activeSourceSlugs: [] },
        undefined, undefined, askMemory(),
      );

      expect(result).toBeNull();
    });
  });
});
