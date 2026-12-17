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
  (_toolName: string, _input: Record<string, unknown>, _mode: string, _opts?: any) =>
    ({ allowed: true, reason: '' })
);

let mockIsApiEndpointAllowed = mock(
  (_method: string, _path: string | undefined, _ctx: any) => false
);

let mockIsReadOnlyBashCommandWithConfig = mock(
  (_command: string, _config: any) => false
);

let mockEffectivePermissionMode: 'safe' | 'ask' | 'allow-all' = 'safe';

// Paths resolve from THIS file's location (core/__tests__/)
mock.module('../../mode-manager.ts', () => ({
  shouldAllowToolInMode: (a: any, b: any, c: any, d?: any) => mockShouldAllowToolInMode(a, b, c, d),
  isApiEndpointAllowed: (a: any, b: any, c?: any) => mockIsApiEndpointAllowed(a, b, c),
  isReadOnlyBashCommandWithConfig: (a: any, b: any) => mockIsReadOnlyBashCommandWithConfig(a, b),
  getPermissionModeDiagnostics: () => ({
    permissionMode: mockEffectivePermissionMode,
    modeVersion: 7,
    lastChangedAt: '2026-02-28T18:00:00.000Z',
    lastChangedBy: 'user',
  }),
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
// (no /Volumes entries, realpath = identity).
mock.module('node:fs', () => ({
  existsSync: (_path: string) => false,
  readFileSync: (_path: string) => '',
  realpathSync: (path: string) => path,
  readdirSync: (_path: string) => [] as string[],
  statSync: (_path: string) => ({ dev: 1, isFile: () => false, isDirectory: () => true }),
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
} from '../pre-tool-use.ts';
import { DesignationStore, LOCAL_ACCESS_GUIDANCE, normalizeAccessPath } from '../local-access-scope.ts';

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
    mockEffectivePermissionMode = 'safe';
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
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Bash is not allowed in Explore mode',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        permissionMode: 'safe',
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('Bash is not allowed in Explore mode');
        expect(result.reason).toContain('Effective mode: Explore');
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
        permissionMode: 'safe',
        plansFolderPath: '/test/plans',
        dataFolderPath: '/test/data',
        workspaceRootPath: '/test/workspace',
        activeSourceSlugs: ['linear'],
      }));

      expect(mockShouldAllowToolInMode).toHaveBeenCalledWith(
        'Bash',
        { command: 'ls' },
        'safe',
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
      runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'ls' },
        permissionMode: 'allow-all', // stale incoming value
      }));

      // Mocked diagnostics returns permissionMode='safe', which must be authoritative.
      expect(mockShouldAllowToolInMode).toHaveBeenCalledWith(
        'Bash',
        { command: 'ls' },
        'safe',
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

      const result = runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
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
        permissionMode: 'safe',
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
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Not allowed',
      }));

      const result = runPreToolUseChecks(createInput({
        toolName: 'mcp__linear__createIssue',
        input: {},
        activeSourceSlugs: [],
        allSourceSlugs: ['linear'],
        permissionMode: 'safe',
      }));

      expect(result.type).toBe('block');
      if (result.type === 'block') {
        expect(result.reason).toContain('Not allowed');
        expect(result.reason).toContain('Effective mode: Explore');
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
      const debugMessages: string[] = [];
      mockShouldAllowToolInMode.mockImplementation(() => ({
        allowed: false,
        reason: 'Not allowed in safe mode',
      }));

      runPreToolUseChecks(createInput({
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        permissionMode: 'safe',
        onDebug: (msg) => debugMessages.push(msg),
      }));

      expect(debugMessages.length).toBeGreaterThan(0);
      expect(debugMessages[0]).toContain('safe');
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
// POO-365: local file access scope guard (pipeline step 1.5)
// ============================================================

describe('POO-365 local file access scope guard', () => {
  beforeEach(() => {
    mockEffectivePermissionMode = 'allow-all';
    mockShouldAllowToolInMode.mockReset();
    mockShouldAllowToolInMode.mockImplementation(() => ({ allowed: true, reason: '' }));
    mockIsReadOnlyBashCommandWithConfig.mockReset();
    mockIsReadOnlyBashCommandWithConfig.mockImplementation(() => false);
  });

  /**
   * Minimal scope context — no designations, no memory; defaults to an
   * ATTENDED session (POO-412: `allowAskingUser: true`; pass `false` or
   * drop the bit via `localAccess: {}` for the unattended rule-14 cases).
   */
  function scopeContext(overrides?: Partial<LocalAccessGuardInput>): LocalAccessGuardInput {
    return { allowAskingUser: true, ...overrides };
  }

  it('allow-all mode: a blanket home scan is blocked with the guidance reason', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~ -iname "*host*"' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('block');
    if (result.type === 'block') {
      expect(result.reason).toBe(LOCAL_ACCESS_GUIDANCE.blanketScan);
    }
  });

  it('app-data containers are silently blocked (rule 02: recursive = blanket guidance)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~/Library/CloudStorage -name x' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('block');
    if (result.type === 'block') {
      expect(result.reason).toBe(LOCAL_ACCESS_GUIDANCE.blanketScan);
    }
  });

  it('a non-recursive read inside app data is blocked with the app-data guidance', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'cat ~/Library/Containers/com.example.app/Data/file' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('block');
    if (result.type === 'block') {
      expect(result.reason).toContain('another app or a cloud drive container');
    }
  });

  it('first touch of a personal folder returns a local_folder_access prompt with folderKeys', () => {
    // POO-412: the card only fires in ask mode for attended sessions.
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Downloads/report.pdf' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Downloads']);
      expect(result.folderPaths).toEqual(['~/Downloads']);
      // Rule 06/design point 6: the prompt carries the ~-expanded input (the
      // pipeline's own step-5a expansion has not run at the guard's position).
      expect(result.modifiedInput).toBeDefined();
      expect(result.modifiedInput!.file_path).toBe('/Users/test/Downloads/report.pdf');
    }
  });

  it('a folder remembered for the session is allowed without a prompt', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~/Downloads -name x' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ rememberedFolders: ['~/Downloads'] }),
    }));

    expect(result.type).toBe('allow');
  });

  it('an explicitly designated path bypasses the confirm (rule 01)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Downloads/report.pdf' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ designatedPaths: ['~/Downloads'] }),
    }));

    // The guard allowed the call, so the pipeline continues into step 5a and
    // returns the ~-expanded input as a modify — never a folder prompt.
    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Downloads/report.pdf');
    }
  });

  it('path-shaped words of the current human message become designations via the store sink', () => {
    const added: string[][] = [];
    const designated = new Set<string>();
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Downloads/report.pdf' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({
        currentTurnUserMessage: '请看这个文件 ~/Downloads/report.pdf 或者 /Users/someone/Downloads/other.txt',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) designated.add(p);
        },
        designatedPaths: {
          has: (p: string) => designated.has(p),
        },
      }),
    }));

    // Designated → guard allow → pipeline continues with the ~ expansion.
    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Downloads/report.pdf');
    }
    expect(added.length).toBeGreaterThan(0);
    expect(added.flat().some(p => p.toLowerCase().endsWith('/downloads/report.pdf'))).toBe(true);
    expect(added.flat().some(p => p.toLowerCase().endsWith('/downloads/other.txt'))).toBe(true);
  });

  it('POO-412: a bare ~ in the human message designates nothing — reading under home still prompts', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    // A real DesignationStore (not a Set): the classifier consults it with
    // the EXPANDED path (`/Users/<home>/Documents/a.md`), and `has` matches
    // by containment — so a wrongly registered home directory WOULD match
    // and the prompt assertion below actually bites (review R3).
    const store = new DesignationStore();
    const run = () => runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: 'shell 里 cd ~ 是什么意思？',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    const result = run();

    // The bare `~` must not designate the home directory: the store sink
    // receives zero paths and the personal-folder card still fires.
    expect(added.flat().length).toBe(0);
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }

    // Contrast (review R3): adding the home directory to the SAME store
    // flips this exact call to a pass-through (modify) — proof that the
    // prompt assertion above has discriminating power.
    store.add(homedir());
    const contrast = run();
    expect(contrast.type).toBe('modify');
    if (contrast.type === 'modify') {
      expect(contrast.input.file_path).toBe('/Users/test/Documents/a.md');
    }
  });

  it('POO-412: a path glued to a fullwidth colon (no space) becomes a designation — no card', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    const designated = new Set<string>();
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Desktop/NFC-桌面探针.txt' },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '读一下这个文件，原样告诉我内容：~/Desktop/NFC-桌面探针.txt',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) designated.add(p);
        },
        designatedPaths: {
          has: (p: string) => designated.has(p),
        },
      }),
    }));

    // The glued `~/Desktop/…` spelling is extracted and designated, so the
    // read of exactly that path proceeds without the folder card.
    expect(added.flat()).toEqual([normalizeAccessPath('~/Desktop/NFC-桌面探针.txt')]);
    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Desktop/NFC-桌面探针.txt');
    }
  });

  it('POO-412 R3: a bracketed Desktop path designates the FILE — other Desktop files still hit the guard', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    // A real DesignationStore: `has` matches by containment, so a wrongly
    // registered `~/Desktop` FOLDER would allow reads of any Desktop file.
    const store = new DesignationStore();
    const run = (filePath: string) => runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: filePath },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '帮我看一下 ~/Desktop/【紧急】报告.pdf',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // The named file itself is designated: the read goes through, no card.
    const named = run('~/Desktop/【紧急】报告.pdf');
    expect(added.flat()).toEqual([normalizeAccessPath('~/Desktop/【紧急】报告.pdf')]);
    expect(named.type).toBe('modify');
    if (named.type === 'modify') {
      expect(named.input.file_path).toBe('/Users/test/Desktop/【紧急】报告.pdf');
    }

    // ONLY the file was designated — another Desktop file still gets the card.
    const other = run('~/Desktop/其他.pdf');
    expect(other.type).toBe('prompt');
    if (other.type === 'prompt') {
      expect(other.promptType).toBe('local_folder_access');
      expect(other.folderKeys).toEqual(['~/Desktop']);
    }

    // Contrast: registering the folder itself on the SAME store flips the
    // exact same call to a pass-through — proof the assertion above bites.
    store.add(normalizeAccessPath('~/Desktop'));
    expect(run('~/Desktop/其他.pdf').type).toBe('modify');
  });

  it('POO-412 R3: a CJK-glued Library spelling does not designate ~/Library — app data stays blocked', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    const store = new DesignationStore();
    const mailContainer = `${homedir()}/Library/Containers/com.apple.mail/Data/y`;
    const run = () => runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: `cat ${mailContainer}` },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '帮我看一下 ~/Library缓存/x 的内容',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // Only the glued spelling itself is designated — `~/Library` is NOT in
    // the store, so the Mail container read stays blocked (rule 02).
    const result = run();
    expect(added.flat()).toEqual([normalizeAccessPath('~/Library缓存/x')]);
    expect(result.type).toBe('block');
    if (result.type === 'block') {
      expect(result.reason).toContain('another app or a cloud drive container');
    }

    // Contrast: actually registering ~/Library on the SAME store flips the
    // exact same call away from block — proof the block assertion bites.
    store.add(normalizeAccessPath('~/Library'));
    expect(run().type).not.toBe('block');
  });

  it('POO-412 R4: a CJK-prefixed volume spelling designates no Desktop twin — the folder card still fires', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    // A real DesignationStore: `has` matches by containment, so a wrongly
    // registered `${HOME}/Desktop` TWIN (out of the volume-prefixed
    // spelling) would allow reads of any Desktop file.
    const store = new DesignationStore();
    const desktopHome = `${homedir()}/Desktop`;
    const run = () => runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: `${desktopHome}/其他.pdf` },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: `帮我看/Volumes/备份盘${homedir()}/Desktop/x.pdf`,
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // Only the volume spelling itself is designated — no twin candidate for
    // the home Desktop — so the read of another Desktop file still cards.
    const result = run();
    expect(added.flat()).toEqual([normalizeAccessPath(`/Volumes/备份盘${homedir()}/Desktop/x.pdf`)]);
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Desktop']);
    }

    // Contrast: registering the Desktop folder itself on the SAME store
    // flips the exact same call to a pass-through — proof the prompt
    // assertion above bites. (The absolute path needs no ~ expansion, so
    // the allowed call falls through to the plain allow result.)
    store.add(desktopHome);
    expect(run().type).toBe('allow');
  });

  it('POO-412 R4: a CJK-glued bracketed Desktop path designates the FILE — no card, no folder', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    const store = new DesignationStore();
    const run = (filePath: string) => runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: filePath },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '帮我看~/Desktop/【紧急】NFC-报告.txt',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // The glued spelling (no space after 帮我看) designates the named file:
    // the read goes through without the folder card.
    const named = run('~/Desktop/【紧急】NFC-报告.txt');
    expect(added.flat()).toEqual([normalizeAccessPath('~/Desktop/【紧急】NFC-报告.txt')]);
    expect(named.type).toBe('modify');
    if (named.type === 'modify') {
      expect(named.input.file_path).toBe('/Users/test/Desktop/【紧急】NFC-报告.txt');
    }

    // ONLY the file was designated — another Desktop file still gets the card.
    const other = run('~/Desktop/其他.pdf');
    expect(other.type).toBe('prompt');
    if (other.type === 'prompt') {
      expect(other.promptType).toBe('local_folder_access');
      expect(other.folderKeys).toEqual(['~/Desktop']);
    }

    // Contrast (review R5): registering the Desktop folder itself on the
    // SAME store flips the exact same call to a pass-through — proof the
    // prompt assertion above bites.
    store.add(normalizeAccessPath('~/Desktop'));
    expect(run('~/Desktop/其他.pdf').type).toBe('modify');
  });

  it('POO-412 R5: prose glued after the file name designates the FILE — no card', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    // A real DesignationStore: the clean prefix must land in it, and only
    // the exact file may pass.
    const store = new DesignationStore();
    const designated = () => runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Desktop/a.pdf' },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '读一下~/Desktop/a.pdf的内容，重点看第1章',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // The glued prose (`…a.pdf的内容，重点看第1章`) ends the run AT the
    // file: the clean spelling is designated and the read of exactly that
    // path proceeds without the folder card.
    const result = designated();
    expect(added.flat()).toContain(normalizeAccessPath('~/Desktop/a.pdf'));
    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Desktop/a.pdf');
    }

    // Contrast: the same call WITHOUT the message (fresh empty store — the
    // first run's designations must not leak in) gets the confirm card —
    // proof the assertion above bites.
    const contrast = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Desktop/a.pdf' },
      permissionMode: 'ask',
      localAccess: scopeContext({ designatedPaths: new DesignationStore() }),
    }));
    expect(contrast.type).toBe('prompt');
    if (contrast.type === 'prompt') {
      expect(contrast.promptType).toBe('local_folder_access');
      expect(contrast.folderKeys).toEqual(['~/Desktop']);
    }
  });

  it('POO-412 R5: a quoted name segment designates the concrete path — the parent still cards', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    const store = new DesignationStore();
    const run = () => runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Desktop/其他.pdf' },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '~/Desktop/"a"/x.pdf',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // Only the quoted spelling itself (whole + de-quoted clean form) is
    // designated — the fail-open `~/Desktop` parent never lands in the
    // store, so a read of another Desktop file still gets the card.
    const result = run();
    expect(added.flat()).toEqual([
      normalizeAccessPath('~/Desktop/"a"/x.pdf'),
      normalizeAccessPath('~/Desktop/a/x.pdf'),
    ]);
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Desktop']);
    }

    // Contrast: registering the parent folder itself on the SAME store
    // flips the exact same call to a pass-through — proof the prompt
    // assertion above bites.
    store.add(normalizeAccessPath('~/Desktop'));
    expect(run().type).toBe('modify');
  });

  it('POO-412 R5: CJK glue before an ASCII bracket keeps the whole spelling — no ~/Documents prefix', () => {
    mockEffectivePermissionMode = 'ask';
    const added: string[][] = [];
    const store = new DesignationStore();
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/其他.pdf' },
      permissionMode: 'ask',
      localAccess: scopeContext({
        currentTurnUserMessage: '~/Documents备份(旧)/x.pdf',
        addDesignatedPaths: (paths) => {
          added.push(paths);
          for (const p of paths) store.add(p);
        },
        designatedPaths: store,
      }),
    }));

    // The bracket group after the glued CJK stays inside the name: ONLY
    // the whole spelling is designated — the old truncated `~/Documents`
    // prefix (fail-open) never lands in the store, so a read of another
    // Documents file still gets the card.
    expect(added.flat()).toEqual([normalizeAccessPath('~/Documents备份(旧)/x.pdf')]);
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
  });

  it('call_llm attachments under ~/Downloads are prompted — the guard precedes the step-4 early return', () => {
    // POO-412: the card only fires in ask mode for attended sessions.
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'mcp__session__call_llm',
      input: { model: 'haiku', prompt: 'summarize', attachments: [{ path: '~/Downloads/x.pdf' }] },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    // NOT call_llm_intercept — the folder card is the call's one card (rule 09).
    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Downloads']);
    }
  });

  it('capability bit false: the pipeline still returns the prompt — the AGENT owns the unattended deny', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'allow-all',
      localAccess: scopeContext({ allowAskingUser: false }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
  });

  it('rule 09: in ask mode the guard prompt wins — no second bash card for the same call', () => {
    mockEffectivePermissionMode = 'ask';

    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'cat ~/Documents/notes.md > /tmp/out.md' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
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

  it('no localAccess input: legacy behavior — the guard does not run', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'find ~ -iname "*x*"' },
      permissionMode: 'allow-all',
    }));

    expect(result.type).toBe('allow');
  });

  // ----------------------------------------------------------
  // POO-412 (rules 12/13): the confirm card only fires in ask mode for
  // attended sessions; allow-all and safe modes let personal-folder access
  // through without a card while attended (capability bit strictly true).
  // ----------------------------------------------------------

  it('allow-all + attended: Read of a personal folder is allowed without a card (rule 13)', () => {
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
    // Rule 13 + lazy expansion: the guard's discarded expansion is gone — the
    // `~` path is expanded exactly once (pipeline step 5a).
    expect(debugMessages.filter(m => m.includes('Expanding path')).length).toBe(1);
    // Rule 13: the "confirming" log must not fire on the allowed path.
    expect(debugMessages.some(m => m.includes('Local access guard: confirming'))).toBe(false);
  });

  it('allow-all + attended: Bash ls of a personal folder is allowed without a card (rule 13)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'ls ~/Downloads' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('allow');
  });

  it('allow-all + attended: rm -rf of a personal folder is allowed — accepted limitation: the folder card does not distinguish reads from writes', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'rm -rf ~/Downloads' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('allow');
  });

  it('safe mode + attended: Bash read-only command on a personal folder is not prompted (rule 13)', () => {
    mockEffectivePermissionMode = 'safe';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'ls ~/Downloads' },
      permissionMode: 'safe',
      localAccess: scopeContext(),
    }));

    // Deterministic: Bash does no ~ expansion, so the call falls through to
    // the plain allow result.
    expect(result.type).toBe('allow');
  });

  it('safe mode + attended: Read of a personal folder returns the expanded modify — no card (rule 13)', () => {
    mockEffectivePermissionMode = 'safe';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'safe',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('modify');
    if (result.type === 'modify') {
      expect(result.input.file_path).toBe('/Users/test/Documents/a.md');
    }
  });

  it('safe mode + attended: Glob over a personal folder is not prompted (rule 13)', () => {
    mockEffectivePermissionMode = 'safe';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Glob',
      input: { pattern: '~/Documents/*', path: '~/Documents' },
      permissionMode: 'safe',
      localAccess: scopeContext(),
    }));

    // Deterministic: Glob IS a path tool, so step 5a expands `path` and the
    // call comes back as the expanded modify — never a prompt.
    expect(result.type).toBe('modify');
  });

  it('allow-all + capability bit missing: the pipeline still returns the prompt — fail closed on the non-ask modes too', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'allow-all',
      localAccess: {},
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
  });

  it('allow-all + attended: a personal folder next to app data is still blocked — interception wins (rule 15)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'Bash',
      input: { command: 'cat ~/Downloads/a.txt ~/Library/Containers/com.example.app/Data/x' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('block');
    if (result.type === 'block') {
      expect(result.reason).toContain('another app or a cloud drive container');
    }
  });

  it('allow-all + attended: call_llm with a Downloads attachment goes to call_llm_intercept, not a prompt (rule 13)', () => {
    const result = runPreToolUseChecks(createInput({
      toolName: 'mcp__session__call_llm',
      input: { model: 'haiku', prompt: 'summarize', attachments: [{ path: '~/Downloads/x.pdf' }] },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('call_llm_intercept');
  });

  // ----------------------------------------------------------
  // POO-412 (rule 14): the mode × capability-bit matrix is fail-closed —
  // in EVERY mode (allow-all, safe AND ask) an unattended session (bit false
  // or missing) still gets the confirm prompt, which the agent turns into
  // the rule-11 unattended deny.
  // ----------------------------------------------------------

  it('safe + capability bit false: the pipeline still returns the prompt — fail closed (rule 14)', () => {
    mockEffectivePermissionMode = 'safe';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'safe',
      localAccess: scopeContext({ allowAskingUser: false }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
  });

  it('safe + capability bit missing: the pipeline still returns the prompt — fail closed (rule 14)', () => {
    mockEffectivePermissionMode = 'safe';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'safe',
      localAccess: {},
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
  });

  it('ask + capability bit false: the pipeline still returns the prompt — fail closed (rule 14)', () => {
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      permissionMode: 'ask',
      localAccess: scopeContext({ allowAskingUser: false }),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toEqual(['~/Documents']);
    }
  });

  // ----------------------------------------------------------
  // POO-412 + NFC-14: external (non-startup) /Volumes mounts sit in the
  // same personal-folder tier. The pipeline context carries no
  // `startupVolumeName`, so the classifier detects the startup volume via
  // mount metadata; `/Volumes/Backup` is a non-startup volume name.
  // ----------------------------------------------------------

  it('external volume + allow-all + attended: Read on /Volumes/Backup is allowed without a card (rule 13)', () => {
    const debugMessages: string[] = [];
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '/Volumes/Backup/x.txt' },
      permissionMode: 'allow-all',
      localAccess: scopeContext(),
      onDebug: (msg) => debugMessages.push(msg),
    }));

    // Not a prompt: the absolute volume path needs no ~ expansion, so the
    // call falls through to the plain allow result.
    expect(result.type).toBe('allow');
    expect(debugMessages.some(m => m.includes('allowed without card'))).toBe(true);
    expect(debugMessages.some(m => m.includes('/Volumes/Backup'))).toBe(true);
    expect(debugMessages.some(m => m.includes('Local access guard: confirming'))).toBe(false);
  });

  it('external volume + ask + attended: Read on /Volumes/Backup returns the folder prompt (rule 12)', () => {
    mockEffectivePermissionMode = 'ask';
    const result = runPreToolUseChecks(createInput({
      toolName: 'Read',
      input: { file_path: '/Volumes/Backup/x.txt' },
      permissionMode: 'ask',
      localAccess: scopeContext(),
    }));

    expect(result.type).toBe('prompt');
    if (result.type === 'prompt') {
      expect(result.promptType).toBe('local_folder_access');
      expect(result.folderKeys).toContain('/Volumes/Backup');
    }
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
        (_tool: string, _input: Record<string, unknown>, mode: string) =>
          mode === 'safe' ? { allowed: false, reason: 'mutation' } : { allowed: true, reason: '' }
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
        (_tool: string, _input: Record<string, unknown>, mode: string) =>
          mode === 'safe' ? { allowed: false, reason: 'mutation' } : { allowed: true, reason: '' }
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
});
