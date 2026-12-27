/**
 * Shared PreToolUse utilities and centralized PreToolUse pipeline.
 *
 * Individual utility functions (path expansion, skill qualification, etc.)
 * are used by the centralized `runPreToolUseChecks()` pipeline, which both
 * agent backends (Claude and Pi) call with normalized input and then translate
 * the result to their SDK-specific format. Pi hosts non-Anthropic model
 * providers (OpenAI, GitHub Copilot, Bedrock, etc.) under a single backend,
 * so they inherit this pipeline transparently.
 *
 * Pipeline steps:
 * 1. Permission mode check: Block tools disallowed by current mode
 * 2. Source blocking: Block tools from inactive MCP sources
 * 3. Prerequisite check: Block source tools until guide.md is read
 * 4. call_llm detection: Intercept mcp__session__call_llm
 * 5. Input transforms: Path expansion, config validation, skill qualification, metadata stripping
 * 6. Ask-mode prompt decision: Determine if user approval is needed
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { expandPath } from '../../utils/paths.ts';
import type { PermissionSubject, PermissionGrantOptions, PermissionGrantTarget } from '@polo-ai/core/types';
import {
  detectConfigFileType,
  detectAppConfigFileType,
  validateConfigFileContent,
  formatValidationResult,
  type ConfigFileDetection,
} from '../../config/validators.ts';
import {
  CLI_DOMAIN_POLICIES,
  POLO_AI_AGENTS_CLI_BASH_GUARD_SCOPE_ENTRIES,
  POLO_AI_AGENTS_CLI_WORKSPACE_SCOPE_ENTRIES,
  type CliDomainNamespace,
} from '../../config/cli-domains.ts';
import { FEATURE_FLAGS } from '../../feature-flags.ts';
import { DOC_REFS } from '../../docs/index.ts';
import { AGENTS_PLUGIN_NAME } from '../../skills/types.ts';
import { GLOBAL_AGENT_SKILLS_DIR, PROJECT_AGENT_SKILLS_DIR } from '../../skills/storage.ts';
import {
  shouldAllowToolInMode,
  isApiEndpointAllowed,
  isReadOnlyBashCommandWithConfig,
  getPermissionModeDiagnostics,
  PERMISSION_MODE_CONFIG,
  READ_ONLY_PROBE,
  type PermissionGate,
  type PermissionMode,
} from '../mode-manager.ts';
import { isReadOnlyEnforced } from '../mode-types.ts';
import { permissionsConfigCache, type PermissionsContext } from '../permissions-config.ts';
import type { PrerequisiteCheckResult } from './prerequisite-manager.ts';
import { rewriteBashWithRtk } from './rtk-rewrite.ts';
import {
  classifyLocalToolCall,
  commandLeavesForLocationMemory,
  normalizeAccessPath,
  type DesignatedPathStore,
  type LocalAccessTarget,
  type RememberedFolderStore,
  type SimpleCommand,
} from './local-access-scope.ts';
import { detectCatastrophicCommand, type StatFn } from './catastrophic-command.ts';
import { commandHead } from './command-head.ts';
import {
  commandGrantKey,
  commandRememberability,
  scopeKeyOf,
  type RememberedGrant,
  type RememberedGrantScope,
} from './remembered-grants.ts';
import { rememberedGrantsStore, PATTERN_MAX_LENGTH } from './remembered-grants-store.ts';
import type { PreparedDesignationContext } from './literal-designation.ts';

// ============================================================
// TYPES
// ============================================================

export interface PreToolUseContext {
  /** Current working directory or workspace root */
  workspaceRootPath: string;
  /** Workspace ID for skill qualification */
  workspaceId: string;
  /** Debug callback */
  onDebug?: (message: string) => void;
}

export interface PathExpansionResult {
  /** Whether any paths were modified */
  modified: boolean;
  /** The updated input (or original if not modified) */
  input: Record<string, unknown>;
}

export interface SkillQualificationResult {
  /** Whether the skill name was qualified */
  modified: boolean;
  /** The updated input */
  input: Record<string, unknown>;
}

export interface MetadataStrippingResult {
  /** Whether metadata was stripped */
  modified: boolean;
  /** The cleaned input */
  input: Record<string, unknown>;
}

export interface ConfigValidationResult {
  /** Whether validation passed */
  valid: boolean;
  /** Error message if validation failed */
  error?: string;
}

// ============================================================
// BUILT-IN TOOLS
// ============================================================

/** SDK built-in tools that should NOT have metadata stripped */
export const BUILT_IN_TOOLS = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'TaskOutput',
  'TodoWrite',
  'MultiEdit',
  'NotebookEdit',
  'KillShell',
  'SubmitPlan',
  'Skill',
  'SlashCommand',
  'TaskStop',
]);

/** Tools that operate on file paths */
export const FILE_PATH_TOOLS = new Set([
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Glob',
  'Grep',
  'NotebookEdit',
]);

/** Tools that can write config files */
export const CONFIG_WRITE_TOOLS = new Set(['Write', 'Edit']);

/** File tools blocked for labels domain. */
export const LABELS_BLOCKED_FILE_TOOLS = new Set(['Read', 'Write', 'Edit']);


// ============================================================
// PATH EXPANSION
// ============================================================

/**
 * Expand ~ paths in file tool inputs.
 *
 * Handles multiple path parameters:
 * - file_path: Used by Read, Write, Edit, MultiEdit
 * - notebook_path: Used by NotebookEdit
 * - path: Used by Glob, Grep
 *
 * @param toolName - The SDK tool name
 * @param input - The tool input object
 * @param onDebug - Optional debug callback
 * @returns PathExpansionResult with modified flag and updated input
 */
export function expandToolPaths(
  toolName: string,
  input: Record<string, unknown>,
  onDebug?: (message: string) => void
): PathExpansionResult {
  if (!FILE_PATH_TOOLS.has(toolName)) {
    return { modified: false, input };
  }

  let updatedInput: Record<string, unknown> | null = null;

  // Expand file_path if present and starts with ~
  if (typeof input.file_path === 'string' && input.file_path.startsWith('~')) {
    const expandedPath = expandPath(input.file_path);
    onDebug?.(`Expanding path: ${input.file_path} → ${expandedPath}`);
    updatedInput = { ...input, file_path: expandedPath };
  }

  // Expand notebook_path if present and starts with ~
  if (typeof input.notebook_path === 'string' && input.notebook_path.startsWith('~')) {
    const expandedPath = expandPath(input.notebook_path);
    onDebug?.(`Expanding notebook path: ${input.notebook_path} → ${expandedPath}`);
    updatedInput = { ...(updatedInput || input), notebook_path: expandedPath };
  }

  // Expand path if present and starts with ~ (for Glob, Grep)
  if (typeof input.path === 'string' && input.path.startsWith('~')) {
    const expandedPath = expandPath(input.path);
    onDebug?.(`Expanding search path: ${input.path} → ${expandedPath}`);
    updatedInput = { ...(updatedInput || input), path: expandedPath };
  }

  return {
    modified: updatedInput !== null,
    input: updatedInput || input,
  };
}

// ============================================================
// SKILL QUALIFICATION
// ============================================================

/**
 * Ensure skill names are fully-qualified with the correct plugin prefix.
 *
 * The SDK resolves skills as `pluginName:skillSlug` where the plugin name is
 * read from `.claude-plugin/plugin.json` `name` field. Skills can live in 3 tiers:
 *   1. Workspace: {workspaceRoot}/skills/{slug}/ → plugin name from plugin.json
 *   2. Project:   {workingDir}/.agents/skills/{slug}/ → plugin name = ".agents"
 *   3. Global:    ~/.agents/skills/{slug}/ → plugin name = ".agents"
 *
 * This function resolves the bare slug to the correct plugin prefix by checking
 * which directory actually contains the skill. It also handles re-qualifying
 * skills that were incorrectly qualified by the UI (which always uses the
 * workspace slug, even for global/project skills).
 *
 * @param input - The Skill tool input ({ skill: string, args?: string })
 * @param workspaceSlug - The workspace slug (from .claude-plugin/plugin.json name)
 * @param workspaceRootPath - Absolute path to the workspace root
 * @param workingDirectory - Absolute path to the current working directory (optional)
 * @param onDebug - Optional debug callback
 * @returns SkillQualificationResult with modified flag and updated input
 */
export function qualifySkillName(
  input: Record<string, unknown>,
  workspaceSlug: string,
  workspaceRootPath?: string,
  workingDirectory?: string,
  onDebug?: (message: string) => void
): SkillQualificationResult {
  const skill = input.skill as string | undefined;
  if (!skill) return { modified: false, input };

  // Extract the bare slug — strip any existing qualifier (e.g. "PoloAiWS:commit" → "commit")
  const bareSlug = skill.includes(':') ? skill.split(':').pop()! : skill;
  if (!bareSlug) return { modified: false, input };

  // If we don't have the workspace root path, fall back to simple workspace-only qualification
  if (!workspaceRootPath) {
    if (skill.includes(':')) return { modified: false, input };
    const qualifiedSkill = `${workspaceSlug}:${skill}`;
    onDebug?.(`Skill tool: qualified "${skill}" → "${qualifiedSkill}" (legacy fallback)`);
    return { modified: true, input: { ...input, skill: qualifiedSkill } };
  }

  // Resolve which plugin tier contains this skill by checking SKILL.md existence
  const resolvedSkill = resolveSkillPlugin(bareSlug, workspaceSlug, workspaceRootPath, workingDirectory);

  if (resolvedSkill === skill) {
    // Already correctly qualified
    return { modified: false, input };
  }

  onDebug?.(`Skill tool: qualified "${skill}" → "${resolvedSkill}"`);
  return {
    modified: true,
    input: { ...input, skill: resolvedSkill },
  };
}

/**
 * Resolve a skill slug to its fully-qualified plugin:slug name by checking
 * which plugin directory actually contains the skill.
 */
function resolveSkillPlugin(
  bareSlug: string,
  workspaceSlug: string,
  workspaceRootPath: string,
  workingDirectory?: string,
): string {
  // Priority order matches loadAllSkills: project (highest) > workspace > global (lowest)

  // 1. Project: {workingDir}/.agents/skills/{slug}/SKILL.md
  if (workingDirectory && existsSync(join(workingDirectory, PROJECT_AGENT_SKILLS_DIR, bareSlug, 'SKILL.md'))) {
    return `${AGENTS_PLUGIN_NAME}:${bareSlug}`;
  }

  // 2. Workspace: {workspaceRoot}/skills/{slug}/SKILL.md
  if (existsSync(join(workspaceRootPath, 'skills', bareSlug, 'SKILL.md'))) {
    return `${workspaceSlug}:${bareSlug}`;
  }

  // 3. Global: ~/.agents/skills/{slug}/SKILL.md
  if (existsSync(join(GLOBAL_AGENT_SKILLS_DIR, bareSlug, 'SKILL.md'))) {
    return `${AGENTS_PLUGIN_NAME}:${bareSlug}`;
  }

  // Fallback: assume workspace plugin (original behavior)
  return `${workspaceSlug}:${bareSlug}`;
}

// ============================================================
// MCP METADATA STRIPPING
// ============================================================

/**
 * Strip _intent and _displayName metadata from tool inputs.
 *
 * These fields are injected into all tool schemas by the network interceptor
 * so Claude provides semantic intent for UI display. They must be stripped
 * before execution to avoid SDK validation errors and MCP server rejections.
 *
 * The extraction for UI happens in tool-matching.ts BEFORE this stripping.
 *
 * @param toolName - The tool name
 * @param input - The tool input object
 * @param onDebug - Optional debug callback
 * @returns MetadataStrippingResult with modified flag and cleaned input
 */
export function stripToolMetadata(
  toolName: string,
  input: Record<string, unknown>,
  onDebug?: (message: string) => void
): MetadataStrippingResult {
  const hasMetadata = '_intent' in input || '_displayName' in input;

  if (!hasMetadata) {
    return { modified: false, input };
  }

  // Strip the metadata fields
  const { _intent, _displayName, ...cleanInput } = input;
  onDebug?.(`Stripped tool metadata from ${toolName}: _intent=${!!_intent}, _displayName=${!!_displayName}`);

  return {
    modified: true,
    input: cleanInput,
  };
}

/**
 * @deprecated Use stripToolMetadata instead. This alias is kept for backwards compatibility.
 */
export const stripMcpMetadata = stripToolMetadata;

// ============================================================
// CONFIG FILE VALIDATION
// ============================================================

/**
 * Validate config file writes before they happen.
 *
 * For Write/Edit operations on workspace config files, validates the
 * resulting content before allowing the write to proceed. This prevents
 * invalid configs from ever reaching disk.
 *
 * Validates:
 * - sources/{slug}/config.json
 * - skills/{slug}/SKILL.md
 * - statuses/config.json
 * - permissions.json
 * - theme.json
 * - tool-icons/tool-icons.json
 *
 * @param toolName - 'Write' or 'Edit'
 * @param input - The tool input (with expanded paths)
 * @param workspaceRootPath - The workspace root path for detection
 * @param onDebug - Optional debug callback
 * @returns ConfigValidationResult with valid flag and optional error
 */
export function validateConfigWrite(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRootPath: string,
  onDebug?: (message: string) => void
): ConfigValidationResult {
  if (!CONFIG_WRITE_TOOLS.has(toolName)) {
    return { valid: true };
  }

  const filePath = input.file_path as string | undefined;
  if (!filePath) {
    return { valid: true };
  }

  // Check workspace-scoped configs first, then app-level configs
  const detection: ConfigFileDetection | null =
    detectConfigFileType(filePath, workspaceRootPath) ?? detectAppConfigFileType(filePath);

  if (!detection) {
    // Not a config file - allow
    return { valid: true };
  }

  let contentToValidate: string | null = null;

  if (toolName === 'Write') {
    // For Write, the full file content is in input.content
    contentToValidate = input.content as string;
  } else if (toolName === 'Edit') {
    // For Edit, simulate the replacement on the current file content
    try {
      const currentContent = readFileSync(filePath, 'utf-8');
      const oldString = input.old_string as string;
      const newString = input.new_string as string;
      const replaceAll = input.replace_all as boolean | undefined;
      contentToValidate = replaceAll
        ? currentContent.replaceAll(oldString, newString)
        : currentContent.replace(oldString, newString);
    } catch {
      // File doesn't exist yet or can't be read — skip validation
      // (Write tool will create it; Edit will fail on its own)
      return { valid: true };
    }
  }

  if (!contentToValidate) {
    return { valid: true };
  }

  const validationResult = validateConfigFileContent(detection, contentToValidate);

  if (validationResult && !validationResult.valid) {
    onDebug?.(
      `Config validation blocked ${toolName} to ${detection.displayFile}: ${validationResult.errors.length} errors`
    );
    return {
      valid: false,
      error: `Cannot write invalid config to ${detection.displayFile}.\n\n${formatValidationResult(validationResult)}\n\nFix the errors above and try again.`,
    };
  }

  return { valid: true };
}

function buildCliDomainBlockMessage(namespace: CliDomainNamespace, context: string): string {
  const policy = CLI_DOMAIN_POLICIES[namespace]
  const docPath = `${DOC_REFS.docsDir}${policy.docFile}`

  return [
    `${context}`,
    `This file is app-managed configuration. It has no CLI subcommand — do not invent one.`,
    `Ask the user to make the change in the app UI instead, or propose the exact JSON edit for them to apply.`,
    `Schema reference: \`${docPath}\`. After any accepted change, validate it with the \`config_validate\` tool.`,
  ].join('\n')
}

function getWorkspaceRelativePath(
  filePath: string,
  workspaceRootPath: string,
  workingDirectory?: string,
): string | null {
  const normalizedWorkspaceRoot = resolve(workspaceRootPath).replace(/\\/g, '/').replace(/\/?$/, '/');
  const resolvedPath = filePath.startsWith('/')
    ? resolve(filePath)
    : resolve(workingDirectory ?? workspaceRootPath, filePath);
  const normalizedPath = resolvedPath.replace(/\\/g, '/');
  if (!normalizedPath.startsWith(normalizedWorkspaceRoot)) return null;

  return normalizedPath.slice(normalizedWorkspaceRoot.length);
}

function matchesPathScope(relativePath: string, scope: string): boolean {
  if (scope.endsWith('/**')) {
    const prefix = scope.slice(0, -3)
    return relativePath === prefix || relativePath.startsWith(`${prefix}/`)
  }

  if (scope.includes('*')) {
    const escaped = scope
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[^/]+')
    return new RegExp(`^${escaped}$`).test(relativePath)
  }

  return relativePath === scope
}

function detectCliNamespaceFromConfigDetection(detection: ConfigFileDetection): CliDomainNamespace | null {
  if (detection.type === 'labels') return 'label'
  if (detection.type === 'automations') return 'automation'
  if (detection.type === 'source') return 'source'
  if (detection.type === 'skill') return 'skill'
  return null
}

/**
 * For selected config domains, enforce CLI usage instead of direct file operations.
 * - labels/**: strict block on Read/Write/Edit
 * - sources/{slug}/config.json: redirect on Write/Edit
 * - skills/{slug}/SKILL.md: redirect on Write/Edit
 * - automations.json: redirect on Write/Edit
 */
export function getConfigCliRedirect(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRootPath: string,
  workingDirectory?: string,
): { message: string } | null {
  const filePath = input.file_path as string | undefined;

  if (filePath && LABELS_BLOCKED_FILE_TOOLS.has(toolName)) {
    const relativePath = getWorkspaceRelativePath(filePath, workspaceRootPath, workingDirectory)
    if (relativePath) {
      const labelsScopeMatch = POLO_AI_AGENTS_CLI_WORKSPACE_SCOPE_ENTRIES.find(
        entry => entry.namespace === 'label' && matchesPathScope(relativePath, entry.scope)
      )
      if (labelsScopeMatch) {
        return {
          message: buildCliDomainBlockMessage(
            'label',
            `Direct ${toolName} operations in labels/ are blocked.`
          ),
        }
      }
    }
  }

  if (!CONFIG_WRITE_TOOLS.has(toolName)) return null;
  if (!filePath) return null;

  const detection =
    detectConfigFileType(filePath, workspaceRootPath) ?? detectAppConfigFileType(filePath);
  if (!detection) return null;

  const namespace = detectCliNamespaceFromConfigDetection(detection)
  if (!namespace) return null

  return {
    message: buildCliDomainBlockMessage(
      namespace,
      `Direct ${toolName} operations in ${detection.displayFile} are blocked.`
    ),
  }
}

/**
 * Block bash commands that operate on guarded config paths unless they use polo-ai commands.
 * Current guarded domains in Bash are declared in shared CLI domain policy.
 */
export function getConfigDomainBashRedirect(
  input: Record<string, unknown>,
  workspaceRootPath: string,
  workingDirectory?: string,
): { message: string } | null {
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (!command) return null;

  if (/^polo-ai\s+(label|automation|source|skill)\b/.test(command)) {
    return null;
  }

  const baseDir = resolve(workingDirectory ?? workspaceRootPath);
  const tokenRegex = /'([^']+)'|"([^"]+)"|([^\s'";|&()<>]+)/g;
  const candidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(command)) !== null) {
    const candidate = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!candidate) continue;
    if (!candidate.includes('/') && !candidate.includes('\\') && !candidate.endsWith('.json') && !candidate.endsWith('.jsonl')) {
      continue;
    }
    candidates.push(candidate);
  }

  const bashGuardEntries: Array<{ namespace: CliDomainNamespace; scope: string }> = POLO_AI_AGENTS_CLI_BASH_GUARD_SCOPE_ENTRIES

  for (const candidate of candidates) {
    const relativePath = getWorkspaceRelativePath(candidate, workspaceRootPath, baseDir);
    if (!relativePath) continue;

    for (const entry of bashGuardEntries) {
      if (!matchesPathScope(relativePath, entry.scope)) continue

      const context = entry.namespace === 'label'
        ? 'Direct Bash operations targeting the workspace labels/ folder are blocked.'
        : `Direct Bash operations targeting \`${relativePath}\` are blocked.`

      return {
        message: buildCliDomainBlockMessage(entry.namespace, context),
      }
    }
  }

  return null;
}

// ============================================================
// CENTRALIZED PRETOOLUSE PIPELINE
// ============================================================

/**
 * Discriminated union result from `runPreToolUseChecks()`.
 * Each agent translates these into its SDK-specific format via a simple switch.
 */
export type PreToolUseCheckResult =
  | { type: 'allow' }
  | { type: 'modify'; input: Record<string, unknown> }
  | { type: 'block'; reason: string; source?: 'prerequisite' }
  | {
      type: 'prompt';
      promptType: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval' | 'local_folder_access' | 'computer_search' | 'catastrophic_command';
      description: string;
      command?: string;
      modifiedInput?: Record<string, unknown>;
      appName?: string;
      reason?: string;
      impact?: string;
      requiresSystemPrompt?: boolean;
      rememberForMinutes?: number;
      commandHash?: string;
      approvalTtlSeconds?: number;
      /**
       * POO-365, promptType 'local_folder_access' only: the display keys of the
       * personal folders this call touches (`~/Downloads`, `/Volumes/Backup`).
       * These are the keys the per-session folder memory is written with on
       * "Always Allow" — never command whitelists.
       */
      folderKeys?: string[];
      /** POO-365, 'local_folder_access' only: display paths for the card. */
      folderPaths?: string[];
      /**
       * POO-425, location cards only: structured subject for the
       * plain-language main sentence (which app / which other project).
       * Absent = legacy request shape.
       */
      subject?: PermissionSubject;
      /**
       * POO-425: which remember buttons the card offers (「这次对话都允许」 /
       * 「始终允许」). Absent = legacy request. `computer_search` /
       * `catastrophic_command` cards always carry `{ session: false,
       * project: false }` (allow-once / deny only).
       */
      grant?: PermissionGrantOptions;
      /**
       * POO-425: what 「始终允许」 would remember when `grant.project` is
       * true — the key the project-level store gets on that answer (written by
       * the agent unit, U6). No `createdAt` here; the store stamps the time.
       */
      rememberKey?: Omit<RememberedGrant, 'createdAt'>;
    }
  | { type: 'source_activation_needed'; sourceSlug: string; sourceExists: boolean }
  | { type: 'call_llm_intercept'; input: Record<string, unknown> }
  | { type: 'spawn_session_intercept'; input: Record<string, unknown> }
  // POO-533 (H2): the delegate tool is a backend tool executed by the
  // main-process coordinator — like call_llm/spawn_session it must pass the
  // pre-execution pipeline straight to the agent's execution entry, or it is
  // intercepted as an ordinary session tool and never reaches the coordinator.
  | { type: 'delegate_intercept'; input: Record<string, unknown> };

/**
 * Input for `runPreToolUseChecks()`. Each agent builds this from its SDK-specific
 * hook input. All fields needed for the pipeline are normalized here.
 */
export interface PreToolUseInput {
  /** SDK-normalized tool name (PascalCase for built-in, mcp__server__tool for MCP) */
  toolName: string;
  /** Tool input object */
  input: Record<string, unknown>;
  /** Current session ID */
  sessionId: string;
  /** Current permission mode */
  permissionMode: PermissionMode;
  /** Absolute path to workspace root */
  workspaceRootPath: string;
  /** Workspace ID or slug for skill qualification */
  workspaceId: string;
  /** Plans folder path for the session (writes allowed in explore mode) */
  plansFolderPath?: string;
  /** Data folder path (writes allowed in explore mode for transform_data output) */
  dataFolderPath?: string;
  /** Working directory override (for skill resolution) */
  workingDirectory?: string;
  /** Currently active source slugs */
  activeSourceSlugs: string[];
  /** All available sources (for source-exists check) */
  allSourceSlugs: string[];
  /** Whether the agent supports source activation (has onSourceActivationRequest callback) */
  hasSourceActivation: boolean;
  /** PermissionManager for session-scoped whitelists */
  permissionManager: PermissionManagerLike;
  /** PrerequisiteManager for guide.md checking */
  prerequisiteManager?: PrerequisiteManagerLike;
  /** Backend metadata (e.g. Pi forwards intent / displayName via input.metadata) */
  backendMetadata?: { intent?: string; displayName?: string };
  /** RTK Bash-rewrite context (undefined when toggle is off or rtk binary missing) */
  rtkContext?: import('./rtk-rewrite.ts').RtkContext;
  /**
   * POO-365 local file access scope context. Absent (= legacy callers and
   * tests) → the guard does not run and the pipeline behaves exactly as
   * before. Present → the guard runs for EVERY tool call between step 1
   * (mode check) and step 2 (source blocking), so it also covers the
   * `call_llm` / `spawn_session` calls that return early at step 4.
   */
  localAccess?: LocalAccessGuardInput;
  /** Debug callback */
  onDebug?: (message: string) => void;
}

/**
 * POO-365: per-session scope context supplied by the calling agent. Everything
 * optional — classification still works with an empty context.
 */
export interface LocalAccessGuardInput {
  /** Session directory (own territory). */
  sessionDir?: string;
  /** The session's OWN project dir under ~/Polo/项目文件 (own territory). */
  projectLocalDir?: string;
  /** Explicitly user-designated paths — the session's DesignationStore. */
  designatedPaths?: DesignatedPathStore | readonly string[];
  /** Personal folders / locations remembered for this session (rule 08) — store handle. */
  rememberedFolders?: RememberedFolderStore | readonly string[];
  /** Attachment locations of the current HUMAN turn (own territory). */
  attachmentPaths?: readonly string[];
  /** Resolved target of the session's last `cd` (rule 04, LAS-25). */
  lastCdTarget?: string;
  /**
   * POO-425 (rule 10): the last ~20 user-authored messages, verbatim —
   * literal-path designation (「用户亲手给的」) consults these instead of
   * parsing the current message into tokens. The agent owns the buffer.
   */
  recentUserMessages?: string[];
  /**
   * POO-425: the agent-held designation cache (a `prepareContext` result);
   * passed back so message normalization is memoized across turns.
   */
  designationCache?: PreparedDesignationContext;
  /**
   * POO-425 (rule 05/06): which project/workspace the persistent 「以后都不
   * 再问」 grants belong to. Null/absent = no persistent memory is consulted.
   * Only attended sessions (`allowAskingUser === true`) ever read it.
   */
  rememberedGrantScope?: RememberedGrantScope | null;
  /**
   * POO-425 (real-client e2e): location roots the user allowed with
   * 「允许一次」 in the CURRENT human turn. 「允许一次」 covers the rest of
   * the request — one user ask («read the quote in WeChat») must not produce
   * a card for the listing, the search and the read. Cleared when the next
   * human turn starts; never consulted for delete/move commands.
   */
  turnRememberedFolders?: readonly string[];
  /**
   * Capability bit (rules 11/12/13): may this session show the in-app confirm
   * card, i.e. is a user present? POO-412: when strictly true and the
   * effective mode is NOT ask, it also lets a `local_folder_access`
   * classification through the pipeline without a card (rule 13). When false
   * or missing, the PIPELINE still returns the confirm prompt in every mode
   * — classification stays in one place; the AGENT turns a false bit into
   * the unattended deny before any card is created.
   *
   * POO-425: strictly true ALSO gates every memory lookup (session folder
   * memory + project remembered grants) — unattended sessions consult none.
   */
  allowAskingUser?: boolean;
}

/**
 * Minimal interface for PermissionManager that runPreToolUseChecks() depends on.
 * This keeps the pipeline testable without importing the full PermissionManager.
 */
export interface PermissionManagerLike {
  isCommandWhitelisted(command: string): boolean;
  isDangerousCommand(command: string): boolean;
  getBaseCommand(command: string): string;
  extractDomainFromNetworkCommand(command: string): string | null;
  isDomainWhitelisted(domain: string): boolean;
  /**
   * POO-425 (design point i): read-only presentation metadata — whether
   * "Always Allow" on THIS request would remember it for the session.
   * Optional so existing stubs keep compiling; missing = false (the card
   * then offers allow-once / deny only).
   */
  canRememberForSession?(input: {
    promptType: string;
    toolName: string;
    command: string;
    baseCommand: string;
  }): boolean;
}

/**
 * POO-425 (design point i): project-level remembered grants, narrowed to the
 * three lookups the ask-mode ordinary card needs. Built by the pipeline for
 * attended sessions with a grant scope only — never for unattended ones.
 */
export interface AskPromptMemory {
  scope: RememberedGrantScope;
  /** A `file` grant covers this (expanded absolute) path. */
  hasFile(absPath: string): boolean;
  /** A `command_prefix` grant covers this command (`commandGrantKey` semantics). */
  hasCommand(command: string): boolean;
  /** An `mcp_tool` grant covers this tool name. */
  hasTool(toolName: string): boolean;
}

/**
 * Minimal interface for PrerequisiteManager.
 */
export interface PrerequisiteManagerLike {
  checkPrerequisites(toolName: string): PrerequisiteCheckResult;
  trackBashSkillRead(input: Record<string, unknown>): boolean;
}

/** Built-in MCP servers that are always available (not user sources) */
const BUILT_IN_MCP_SERVERS = new Set(['session', 'polo-ai-docs']);

/** File write tools that require permission in ask mode */
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * Centralized PreToolUse pipeline.
 *
 * Synchronous except for the final result — all async work (source activation,
 * user prompting) is handled by the calling agent based on the result type.
 *
 * Pipeline:
 * 1. Permission mode check (shouldAllowToolInMode)
 * 2. Source blocking (inactive MCP sources)
 * 3. Prerequisite check (guide.md before source tools)
 * 4. call_llm interception
 * 5. Input transforms (paths, config validation, skills, metadata)
 * 6. Ask-mode prompt decision
 *
 * @returns A discriminated union that the agent translates to its SDK format
 */
function withPermissionModeContext(reason: string, sessionId: string, effectiveMode: PermissionMode): string {
  if (reason.includes('Effective mode:')) return reason;

  const diagnostics = getPermissionModeDiagnostics(sessionId);
  const modeDisplayName = PERMISSION_MODE_CONFIG[effectiveMode]?.displayName ?? effectiveMode;
  return [
    reason,
    '',
    `Effective mode: ${modeDisplayName}`,
    `Last mode change: ${diagnostics.lastChangedBy} at ${diagnostics.lastChangedAt} (modeVersion=${diagnostics.modeVersion})`,
  ].join('\n');
}

// ============================================================
// POO-425 STEP 1.5 HELPERS
// ============================================================

/** Bash-like tool names (mirrors the classifier's bash matching in LAS). */
function isBashLikeTool(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === 'bash' || name.endsWith('__bash') || name.endsWith('_bash');
}

/** `catastrophic-command` stat probe: distinguishes home-level files from folders. */
const statPathKind: StatFn = (absPath: string): 'dir' | 'file' | 'missing' | null => {
  try {
    const stats = lstatSync(absPath);
    if (stats.isDirectory()) return 'dir';
    if (stats.isFile()) return 'file';
    return 'missing';
  } catch {
    return null;
  }
};

let cachedHomePaths: { home: string; homeReal?: string } | null = null;

/** Home directory (plus its realpath when the two spellings differ). */
function homePaths(): { home: string; homeReal?: string } {
  if (cachedHomePaths) return cachedHomePaths;
  let home = '';
  let homeReal: string | undefined;
  try {
    home = homedir();
  } catch {
    home = '';
  }
  if (home) {
    try {
      const real = realpathSync(home);
      if (real && real !== home) homeReal = real;
    } catch {
      homeReal = undefined;
    }
  }
  cachedHomePaths = { home, ...(homeReal ? { homeReal } : {}) };
  return cachedHomePaths;
}

/**
 * POO-425 (a): catastrophic commands — the FIRST check of step 1.5, ahead of
 * every designation pass and every memory. Purely lexical detection, narrow
 * list;认不准按不命中处理. `allowAskingUser` does not matter here: the prompt
 * is returned in every case and the agent turns an unattended prompt into
 * the rule-12 denial (existing contract). POO-425 (L3): this check depends on
 * no scope context — it runs even for legacy callers that pass no
 * `localAccess` input at all.
 */
function evaluateCatastrophicCommand(
  localAccess: LocalAccessGuardInput,
  input: Record<string, unknown>,
  ctx: PreToolUseInput,
  onDebug?: (message: string) => void,
): PreToolUseCheckResult | null {
  try {
    const command = typeof input.command === 'string' ? input.command : '';
    if (!command.trim()) return null;
    const { home, homeReal } = homePaths();
    if (!home) return null;
    const hit = detectCatastrophicCommand(command, {
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
      home,
      ...(homeReal ? { homeReal } : {}),
      // Relative level-1 folder spellings resolve against the session's
      // current base: the last `cd` target, else the working directory.
      cwd: localAccess.lastCdTarget ?? ctx.workingDirectory ?? ctx.workspaceRootPath,
      stat: statPathKind,
    });
    if (!hit) return null;
    onDebug?.(`Local access guard: catastrophic command detected (${hit.ruleId}) — ${hit.targets.join(', ')}`);
    return {
      type: 'prompt',
      promptType: 'catastrophic_command',
      command,
      description: hit.reasonZh,
      grant: { session: false, project: false },
    };
  } catch (error) {
    // POO-425 (review r2 低-6 / spec rule 15): since L3 hoisted this check out
    // of the local-access wrapper it has no outer try/catch — a throw here
    // would leave `pre_tool_use_request` unanswered. Internal errors fail
    // OPEN (no hit) like every other guard stage.
    onDebug?.(`Catastrophic command check fail-open: ${String(error)}`);
    return null;
  }
}

/**
 * POO-425 (review r2 Q-C ruling): a Bash location card whose command deletes,
 * moves or copies must ask EVERY time — 「这次对话都允许」 on such a card would
 * exempt later deletes of the same location for the whole session. Real head
 * words come from the shared resolver (`commandHead`, wrapper words and
 * their options included), so `time rm …`, `sudo mv …` count too.
 *
 * POO-425 (review r3 中): the verdict used to read only the TOP-LEVEL
 * segment heads, so `bash -c "rm -rf …"`, heredoc-fed `rm`, `find …
 * -delete`, `find … | xargs rm`, `busybox rm`, `echo $(rm …)`, write
 * redirects and `sed -i` slipped past it. It now walks the classifier's own
 * deep parse (`commandLeavesForLocationMemory`) and decides per LEAF.
 */
const NO_MEMORY_LOCATION_HEADS = new Set(['rm', 'rmdir', 'mv', 'cp', 'shred', 'truncate', 'unlink', 'rsync', 'ditto']);

/**
 * review r3 中: heads that EVALUATE or SOURCE a script, or multiplex one
 * binary into many tools — their operands/ payload can hide a delete, so no
 * location memory.
 */
const NO_MEMORY_EVAL_HEADS = new Set(['busybox', 'eval', 'source', '.']);

/** Shells a `find -exec` payload (or a surviving leaf) may dispatch through. */
const SHELL_HEADS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);

/** `find` exec-like predicates whose next word is the payload command. */
const FIND_EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function headBasename(word: string): string {
  return word.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? word.toLowerCase();
}

/**
 * A write redirect on a leaf: any `>`-shaped op whose target is NOT a file
 * descriptor number or `/dev/null`. `2>/dev/null`, `2>&1` and input
 * redirects stay read-only (no misfire on `ls x 2>&1 | head`).
 */
function isWriteRedirect(redirect: { op: string; file: string }): boolean {
  if (!redirect.op.includes('>')) return false;
  const file = redirect.file.trim();
  if (!file || /^\d+$/.test(file)) return false; // fd duplication (`2>&1`)
  return file.toLowerCase() !== '/dev/null';
}

/** `sed` with an in-place flag (`-i`, `-i.bak`, `-ni ''` clusters, `--in-place`). */
function sedHasInPlaceFlag(args: readonly string[]): boolean {
  return args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(a));
}

/**
 * One parsed leaf's delete/move-class verdict. The leaf name may already be
 * an unwrapped real head; `commandHead` runs once more over the leaf text so
 * a wrapper `unwrapCommands` missed (`sudo` with an unknown option, a
 * full-path spelling) still resolves — an unresolvable head stays on the
 * safe side (ask again).
 */
function leafForbidsLocationMemory(leaf: SimpleCommand): boolean {
  if (leaf.redirects.some(isWriteRedirect)) return true;
  const text = [leaf.name, ...leaf.args].filter((w) => w.length > 0).join(' ');
  if (!text.trim()) return false; // redirect-only remnant — redirects checked above
  const head = commandHead(text);
  if (head.ambiguous) return true;
  const word = head.word;
  if (word === undefined) return false; // headless (options only) — nothing else to check
  const args = head.words.slice(1);
  const name = headBasename(word);
  if (NO_MEMORY_LOCATION_HEADS.has(name)) return true;
  if (name === 'find') {
    if (args.includes('-delete')) return true;
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if (!FIND_EXEC_FLAGS.has(a)) continue;
      const payload = headBasename(args[i + 1] ?? '');
      if (NO_MEMORY_LOCATION_HEADS.has(payload) || SHELL_HEADS.has(payload)) return true;
    }
    return false;
  }
  if (name === 'tee' || name === 'dd') return true;
  if (name === 'sed' && sedHasInPlaceFlag(args)) return true;
  if (NO_MEMORY_EVAL_HEADS.has(name)) return true;
  if (SHELL_HEADS.has(name)) {
    // A surviving shell leaf: fish/csh/tcsh (outside the classifier's unwrap
    // set) or a wrapper the resolver could not strip. A `-c` script string
    // was either unparseable or was never parsed — either way it can hide a
    // delete; a script FILE operand counts too. A bare stdin shell (heredoc
    // / pipe fed) is fine — its body was parsed separately.
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if (/^-[A-Za-z]*c$/.test(a)) {
        const next = args[i + 1];
        if (typeof next === 'string' && next.length > 0 && !next.startsWith('-')) return true;
        continue;
      }
      if (!a.startsWith('-')) return true; // script file operand
    }
    return false;
  }
  return false;
}

/**
 * True when ANY leaf of the command deletes, moves or writes — or when the
 * command cannot be parsed to leaves at all (conservative: a hidden delete
 * stays possible, so no memory buttons). Interpreters (python3/node/perl …)
 * are deliberately not special-cased — out of scope this round.
 */
function bashCommandForbidsLocationMemory(command: string): boolean {
  if (!command || !command.trim()) return false;
  const { leaves, unparseable } = commandLeavesForLocationMemory(command);
  if (unparseable) return true;
  if (leaves.length === 0) return false;
  return leaves.some(leafForbidsLocationMemory);
}

/**
 * Session-level location memory (rule 08): the FolderMemory handle the agent
 * assembles. Accepts both the `{ has }` store shape and a plain key list.
 */
function sessionFolderMemoryHas(
  store: RememberedFolderStore | readonly string[] | undefined,
  folderKey: string,
): boolean {
  if (!store) return false;
  if (typeof (store as RememberedFolderStore).has === 'function') {
    return (store as RememberedFolderStore).has(folderKey);
  }
  const want = normalizeAccessPath(folderKey) || folderKey;
  return (store as readonly string[]).some((entry) => {
    const norm = normalizeAccessPath(entry) || entry;
    return norm.toLowerCase() === want.toLowerCase();
  });
}

/**
 * POO-425 (real-client e2e): whether `root` is, or lies under, one of the
 * roots allowed with 「允许一次」 earlier in the current turn. Same `/`
 * boundary as the session memory (`com.a` never covers `com.ab`).
 */
function turnFolderCovers(turnFolders: readonly string[] | undefined, root: string): boolean {
  if (!turnFolders || turnFolders.length === 0) return false;
  const want = foldTargetRoot(root);
  return turnFolders.some((entry) => {
    const base = foldTargetRoot(entry);
    return base !== '' && (want === base || want.startsWith(base.endsWith('/') ? base : base + '/'));
  });
}

/** Fold a target root for same-root comparison (POO-425 L8 grouping). */
function foldTargetRoot(root: string): string {
  return (normalizeAccessPath(root) || root).toLowerCase();
}

/** Plain-language name of a location target: the app / project, else the label. */
function displayTargetName(target: { app?: string; project?: string; label: string }): string {
  return target.app ?? target.project ?? target.label;
}

/**
 * POO-425 (rule 05/06): roots of the LOCATION-kind grants (`app_folder` /
 * `project_files`) remembered for this project/workspace. Fed into the
 * classifier as `rememberedLocations` so a target at or under a remembered
 * root is allowed without a card. Only attended sessions with a scope ever
 * reach here — unattended sessions read no persistent memory.
 */
function projectRememberedLocationRoots(scope: RememberedGrantScope): string[] {
  const scopeKey = scopeKeyOf(scope);
  const group = rememberedGrantsStore.list().find((candidate) => candidate.scopeKey === scopeKey);
  if (!group) return [];
  return group.grants
    .filter((grant) => grant.kind === 'app_folder' || grant.kind === 'project_files')
    .map((grant) => grant.pattern);
}

/**
 * POO-365/POO-425: run the local-access classifier for one tool call.
 *
 * Step 1.5 decision order (POO-425):
 *   (a) catastrophic commands — before every designation pass and every
 *       memory; the two-button card (or the unattended denial) always fires.
 *       POO-425 (L3): the check runs in `runPreToolUseChecks` BEFORE this
 *       wrapper so it applies even when `localAccess` is absent;
 *   (b) location classification — `confirm` targets decide by kind:
 *       `personal_folder` → attended sessions pass without a card in EVERY
 *       mode (the folder cards are gone), unattended sessions get the prompt
 *       the agent denies; `computer_search` → always the two-button card,
 *       no memory is consulted; `app_folder` / `other_project` → session
 *       FolderMemory, then project remembered grants (already consulted
 *       inside the classifier via `rememberedLocations`), else the four-
 *       button card with `subject` / `grant` / `rememberKey`.
 *
 * Returns `null` when the call may proceed (allow, or guard failure — the
 * guard fails open by contract). The pipeline still returns the confirm
 * prompt in every mode: an attended non-ask session proceeds past the caller
 * (no card), an unattended session keeps getting the prompt, which the agent
 * turns into the rule-12 denial.
 *
 * Design point 6: this runs BEFORE the pipeline's own step-5a `~` expansion,
 * so a confirm result must carry the expansion itself — `modifiedInput` on
 * the prompt is the expanded input and is applied by the agent on approval.
 */
function evaluateLocalAccessScope(
  localAccess: LocalAccessGuardInput,
  toolName: string,
  input: Record<string, unknown>,
  ctx: PreToolUseInput,
  onDebug?: (message: string) => void,
): PreToolUseCheckResult | null {
  try {
    // Attended = the capability bit is strictly true. ONLY attended sessions
    // consult any memory (rule 06): the session folder memory and the
    // project-level remembered grants alike. POO-425 (Q2 ruling): literal
    // designation from recent user messages is likewise an ATTENDED privilege
    // — an unattended session never gets the 「用户亲手给的」 exemption from
    // recentUserMessages (rule 12: ask-tier positions are always refused),
    // while the structured sources keep applying.
    const attended = localAccess.allowAskingUser === true;
    // POO-425 (review r2 Q-C, follow-up): a command that deletes / moves /
    // copies inside an ask-first location consults NO location memory — not
    // the session memory, not the project grants, not this turn's
    // 「允许一次」 — it asks every time. Literal designation (rule 10) still
    // applies: a path the user typed is the user's own instruction.
    const command = typeof input.command === 'string' ? input.command : undefined;
    const forbidsLocationMemory =
      isBashLikeTool(toolName) && typeof command === 'string' && bashCommandForbidsLocationMemory(command);
    const rememberedLocations =
      attended && !forbidsLocationMemory && localAccess.rememberedGrantScope
        ? projectRememberedLocationRoots(localAccess.rememberedGrantScope)
        : [];

    const scopeContext = {
      sessionDir: localAccess.sessionDir,
      workspaceDir: ctx.workspaceRootPath,
      projectLocalDir: localAccess.projectLocalDir ?? undefined,
      workingDirectory: ctx.workingDirectory,
      attachmentPaths: localAccess.attachmentPaths,
      designatedPaths: localAccess.designatedPaths,
      rememberedFolders: attended && !forbidsLocationMemory ? localAccess.rememberedFolders : undefined,
      lastCdTarget: localAccess.lastCdTarget,
      recentUserMessages: attended ? localAccess.recentUserMessages : [],
      designationCache: localAccess.designationCache,
      rememberedLocations: rememberedLocations.length > 0 ? rememberedLocations : undefined,
      onDebug: onDebug ? (message: string) => onDebug(`[LocalAccessScope] ${message}`) : undefined,
    };

    const result = classifyLocalToolCall(toolName, input, scopeContext);
    if (result.action === 'allow') return null;

    if (result.action === 'block') {
      // Legacy shape — the classifier no longer produces blocks; kept
      // fail-closed in case a future tier reintroduces them.
      const reason = result.reason ?? 'Blocked by Polo: this location is outside this session\'s allowed scope.';
      onDebug?.(`Local access guard: blocking ${toolName} — ${result.targets?.join(', ') ?? ''}`);
      return { type: 'block', reason };
    }

    const target = result.target;
    if (!target) return null;

    // (b) personal folders: the folder cards are gone (decision 1). An
    // attended session passes in every mode; an unattended session gets the
    // legacy prompt, which the agent denies with the rule-12 guidance.
    if (target.kind === 'personal_folder') {
      if (attended) {
        onDebug?.(`Local access guard: personal folder access allowed without card — ${target.label}`);
        return null;
      }
      const folders = result.folders ?? [];
      if (folders.length === 0) return null;
      const folderKeys = [...folders];
      // The pipeline's own `~` expansion (step 5a) has not run yet — expand
      // for the prompt path here so an approved call executes expanded.
      const pathExpansion = expandToolPaths(toolName, input, onDebug);
      const modifiedInput = pathExpansion.modified ? pathExpansion.input : undefined;
      onDebug?.(`Local access guard: confirming ${toolName} — folders: ${folderKeys.join(', ')}`);
      return {
        type: 'prompt',
        promptType: 'local_folder_access',
        description: `Access folder: ${folderKeys.join(', ')}`,
        command,
        modifiedInput,
        folderKeys,
        folderPaths: folderKeys,
      };
    }

    // (b) whole-computer search: two-button card in every case; neither the
    // session memory nor the project grants ever covers it (the classifier
    // skips them for this tier as well).
    if (target.kind === 'computer_search') {
      onDebug?.(`Local access guard: confirming ${toolName} — computer search`);
      return {
        type: 'prompt',
        promptType: 'computer_search',
        command,
        description: target.label,
        grant: { session: false, project: false },
      };
    }

    // (b) app folders and other projects: attended sessions consult the
    // session FolderMemory first (the project grants were already consulted
    // inside the classifier via `rememberedLocations`); a hit proceeds
    // without a card. Everything else — attended first touch, or unattended
    // — returns the four-button prompt; the agent denies it unattended.
    // POO-425 (L8): one card can involve SEVERAL same-kind targets
    // (`cp -r ~/Library/Mail ~/Library/Messages`) — the main sentence names
    // them all and the session memory keys stay per root.
    //
    // POO-425 (review r3 高): memory now decides PER TARGET over EVERY
    // restricted location of the call (`locationTargets`), not just the
    // strictest kind's group — a mixed-kind command
    // (`diff -rq <已允许的应用资料> <从未批准的别的项目>`) used to pass
    // WHOLE on the covered kind's memory. The card names ONLY the uncovered
    // roots.
    const sameKindGroup = result.sameKindTargets && result.sameKindTargets.length > 0 ? result.sameKindTargets : [target];
    const allTargets = result.locationTargets && result.locationTargets.length > 0 ? result.locationTargets : sameKindGroup;
    // POO-425 (review r3 中): the read card's 「允许一次」 covers READS only —
    // a Write/Edit/MultiEdit/NotebookEdit into a turn-allowed location asks
    // again. Session memory and the project grants keep covering writes
    // (既有设计: 位置记忆按位置记，读写都算).
    const isFileWriteTool = FILE_WRITE_TOOLS.has(toolName);
    const turnMemoryAllowed = attended && !forbidsLocationMemory && !isFileWriteTool;
    const sessionMemoryAllowed = attended && !forbidsLocationMemory;
    const uncovered: LocalAccessTarget[] = [];
    const coveredBy = new Set<'turn' | 'session'>();
    for (const t of allTargets) {
      if (turnMemoryAllowed && turnFolderCovers(localAccess.turnRememberedFolders, t.root)) {
        coveredBy.add('turn');
        continue;
      }
      if (sessionMemoryAllowed && sessionFolderMemoryHas(localAccess.rememberedFolders, t.root)) {
        coveredBy.add('session');
        continue;
      }
      uncovered.push(t);
    }
    if (uncovered.length === 0) {
      const how = coveredBy.has('turn') && coveredBy.has('session')
        ? 'allowed once this turn / remembered'
        : coveredBy.has('turn')
          ? 'allowed once this turn'
          : 'remembered';
      onDebug?.(`Local access guard: ${target.kind} allowed without card (${how}) — ${allTargets.map((t) => t.root).join(', ')}`);
      return null;
    }
    if (uncovered.length < allTargets.length) {
      onDebug?.(`Local access guard: partial memory cover — the card narrows to the uncovered roots: ${uncovered.map((t) => t.root).join(', ')}`);
    }
    const group = uncovered;
    // Distinct roots, ORIGINAL spelling preserved — these are the session
    // memory keys and the rememberKey pattern; only the grouping folds case.
    const roots: string[] = [];
    const seenRoots = new Set<string>();
    for (const t of group) {
      const key = foldTargetRoot(t.root);
      if (seenRoots.has(key)) continue;
      seenRoots.add(key);
      roots.push(t.root);
    }

    const names = [...new Set(group.map((t) => displayTargetName(t)))];
    const label = names.join('、');
    // The pipeline's own `~` expansion (step 5a) has not run yet — expand
    // for the prompt path here so an approved call executes expanded.
    const pathExpansion = expandToolPaths(toolName, input, onDebug);
    const modifiedInput = pathExpansion.modified ? pathExpansion.input : undefined;
    // POO-425 (M5): the stable display-name ID rides along only when every
    // target in the group shares one — unknown containers carry none.
    const appIds = new Set(group.map((t) => t.appId).filter((id): id is string => Boolean(id)));
    const appId = group.every((t) => t.appId) && appIds.size === 1 ? [...appIds][0] : undefined;
    // POO-425 (real-client copy pass): a card about a shared PARENT directory
    // (catalog parent / project-files root / space directory) reads
    // differently — it is not "another app" / "another project".
    // POO-425 (review r3 中): a write/delete/move card carries `access: true`
    // (the renderer's neutral 「访问」 sentence) and NO parent-dir variant —
    // the neutral sentence has no 「查看目录」 form.
    const primaryKind = group[0]!.kind;
    const hasAppTargets = group.some((t) => t.kind === 'app_folder');
    const hasProjectTargets = group.some((t) => t.kind === 'other_project');
    const writeLikeCard = isFileWriteTool || forbidsLocationMemory;
    const parentDir = !writeLikeCard && group.some((t) => t.parentDir === true);
    const accessMark = writeLikeCard ? { access: true as const } : {};
    const parentDirMark = parentDir ? { parentDir: true as const } : {};
    let subject: PermissionSubject;
    if (hasAppTargets && hasProjectTargets) {
      // 跨类别卡：一张卡同时点名应用与别的项目 — 固定形状（无 appId、无
      // parentDir），渲染层用合并句式。
      const appNames = [...new Set(group.filter((t) => t.kind === 'app_folder').map((t) => displayTargetName(t)))].join('、');
      const projectNames = [...new Set(group.filter((t) => t.kind === 'other_project').map((t) => t.project ?? displayTargetName(t)))].join('、');
      subject = { kind: 'app_folder', app: appNames, withProject: projectNames, ...accessMark };
    } else if (primaryKind === 'app_folder') {
      subject = { kind: 'app_folder', app: names.join('、'), ...(appId ? { appId } : {}), ...parentDirMark, ...accessMark };
    } else {
      subject = { kind: 'other_project', project: names.join('、'), ...parentDirMark, ...accessMark };
    }
    // POO-425 (H1): a shared parent directory (catalog parent / project-files
    // root / space directory) never offers the persistent level — one click
    // would exempt every app or every project at once — and carries no
    // `rememberKey`. Session memory is exact-path keyed, so 「这次对话都允许」
    // stays available. (L8): several distinct roots on one card keep the same
    // conservatism — a cross-category card (app + other project) is at least
    // two roots, so it lands here automatically. Ordinary single-root cards
    // keep the legacy rememberKey (the project button only appears when a
    // scope is bound).
    // POO-425 (review r2 Q-C): a Bash command that deletes / moves / copies
    // never offers ANY memory level — every click of such a card asks again.
    const noMemory = forbidsLocationMemory;
    const persistable = !noMemory && roots.length === 1 && !group.some((t) => t.parentDir === true);
    const projectGrant = persistable && localAccess.rememberedGrantScope != null;
    const projectTarget: PermissionGrantTarget | undefined = !projectGrant
      ? undefined
      : primaryKind === 'app_folder'
        ? { kind: 'app_folder', app: names.join('、') }
        : { kind: 'project', name: names.join('、') };
    onDebug?.(`Local access guard: confirming ${toolName} — ${primaryKind}: ${label}`);
    return {
      type: 'prompt',
      promptType: 'local_folder_access',
      subject,
      description: `Access folder: ${label}`,
      command,
      modifiedInput,
      folderKeys: roots,
      folderPaths: roots,
      grant: noMemory
        ? { session: false, project: false }
        : { session: true, project: projectGrant, ...(projectTarget ? { projectTarget } : {}) },
      ...(persistable
        ? {
            rememberKey: {
              kind: primaryKind === 'app_folder' ? 'app_folder' : 'project_files',
              pattern: roots[0] ?? group[0]!.root,
              label: group[0]!.label,
            },
          }
        : {}),
    };
  } catch (error) {
    // Design point 5: a broken guard must never break the pipeline — fail open.
    onDebug?.(`Local access guard fail-open: ${String(error)}`);
    return null;
  }
}

export function runPreToolUseChecks(ctx: PreToolUseInput): PreToolUseCheckResult {
  const {
    toolName,
    input,
    sessionId,
    permissionMode,
    workspaceRootPath,
    workspaceId,
    plansFolderPath,
    dataFolderPath,
    workingDirectory,
    activeSourceSlugs,
    allSourceSlugs,
    hasSourceActivation,
    permissionManager,
    prerequisiteManager,
    backendMetadata,
    onDebug,
  } = ctx;

  // Build permissions context for custom permissions.json rules
  const permissionsContext: PermissionsContext = {
    workspaceRootPath,
    activeSourceSlugs,
  };

  // Canonical mode source of truth for this session.
  // Keep incoming permissionMode only for mismatch diagnostics.
  const diagnostics = getPermissionModeDiagnostics(sessionId);
  const effectivePermissionMode = diagnostics.permissionMode;

  if (permissionMode !== effectivePermissionMode) {
    onDebug?.(
      `[ModeSync] sessionId=${sessionId} incomingMode=${permissionMode} effectiveMode=${effectivePermissionMode} ` +
      `modeVersion=${diagnostics.modeVersion} changedBy=${diagnostics.lastChangedBy} changedAt=${diagnostics.lastChangedAt}`
    );
  }

  // ============================================================
  // 1. PERMISSION MODE CHECK
  // ============================================================
  // POO-565: the gate is the full runtime state — base mode + plan overlay —
  // read from the modeManager session state (diagnostics), never from the
  // stale incoming `permissionMode` argument.
  const effectiveGate: PermissionGate = {
    permissionMode: effectivePermissionMode,
    planMode: diagnostics.planMode,
  };
  const modeResult = shouldAllowToolInMode(
    toolName,
    input,
    effectiveGate,
    { plansFolderPath, dataFolderPath, permissionsContext }
  );

  if (!modeResult.allowed) {
    const reasonWithContext = withPermissionModeContext(modeResult.reason, sessionId, effectivePermissionMode);
    onDebug?.(`Permission mode ${effectivePermissionMode}: blocking ${toolName} — ${reasonWithContext}`);
    return { type: 'block', reason: reasonWithContext };
  }

  // ============================================================
  // 1.5 LOCAL FILE ACCESS SCOPE GUARD (POO-365)
  //
  // Fixed position (design point 6): AFTER the mode check — all three modes
  // pass through here; plan mode writes were already intercepted by step 1 —
  // and BEFORE source blocking, so the guard also covers the path-carrying
  // session tools (`call_llm`, `spawn_session`) whose early returns at step 4
  // would otherwise bypass classification entirely.
  //
  // POO-412/POO-425 (rules 02/06/12): every mode reaches the guard. Attended
  // sessions pass personal-folder access without a card in EVERY mode (the
  // folder cards are gone); computer searches, catastrophic commands and
  // first touches of app folders / other projects always return the confirm
  // prompt. Unattended sessions (capability bit false or missing) also get
  // the prompt for every restricted tier — and consult NO memory — and the
  // agent turns those prompts into the rule-12 denial.
  //
  // Rule 09 (one card per call): when this step returns the guard's prompt,
  // the ask-mode "confirm before change" card at step 6 is never reached for
  // the same call — the guard prompt IS the call's card.
  //
  // POO-425 (L3): the catastrophic check needs no scope context, so it runs
  // for EVERY Bash-like call — legacy callers that pass no `localAccess`
  // input get it too, instead of the whole step being skipped.
  // ============================================================
  if (isBashLikeTool(toolName)) {
    const catastrophic = evaluateCatastrophicCommand(ctx.localAccess ?? {}, input, ctx, onDebug);
    if (catastrophic) return catastrophic;
  }
  if (ctx.localAccess) {
    const accessResult = evaluateLocalAccessScope(ctx.localAccess, toolName, input, ctx, onDebug);
    // Block results already logged "blocking" inside the classifier wrapper;
    // a returned prompt logs "confirming" right before evaluateLocalAccessScope
    // hands it back, so every surfaced card is logged exactly once.
    if (accessResult) return accessResult;
  }

  // ============================================================
  // 2. SOURCE BLOCKING (inactive MCP sources)
  // ============================================================
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    const serverName = parts[1];
    if (parts.length >= 3 && serverName && !BUILT_IN_MCP_SERVERS.has(serverName)) {
      const isActive = activeSourceSlugs.includes(serverName);
      if (!isActive) {
        const sourceExists = allSourceSlugs.includes(serverName);
        onDebug?.(`Source "${serverName}" not active (exists=${sourceExists}, hasActivation=${hasSourceActivation})`);
        return {
          type: 'source_activation_needed',
          sourceSlug: serverName,
          sourceExists,
        };
      }
    }
  }

  // ============================================================
  // 3. PREREQUISITE CHECK (guide.md before source tools)
  // ============================================================
  if (prerequisiteManager) {
    // Allow Bash through if it's reading a pending skill file (clears the prerequisite)
    if (toolName === 'Bash' && prerequisiteManager.trackBashSkillRead(input)) {
      // Prerequisite cleared — fall through to remaining pipeline steps
    } else {
      const prereqResult = prerequisiteManager.checkPrerequisites(toolName);
      if (!prereqResult.allowed) {
        return { type: 'block', reason: prereqResult.blockReason!, source: 'prerequisite' };
      }
    }
  }

  // ============================================================
  // 4. CALL_LLM / SPAWN_SESSION / DELEGATE INTERCEPTION
  // ============================================================
  if (toolName === 'mcp__session__call_llm') {
    return { type: 'call_llm_intercept', input };
  }
  if (toolName === 'mcp__session__spawn_session') {
    return { type: 'spawn_session_intercept', input };
  }
  // POO-533 (H2): delegate goes straight to the main-process coordinator.
  if (toolName === 'mcp__session__delegate') {
    return { type: 'delegate_intercept', input };
  }

  // ============================================================
  // 5. INPUT TRANSFORMS
  // ============================================================
  let currentInput = input;
  let wasModified = false;

  // 5a. Path expansion
  const pathResult = expandToolPaths(toolName, currentInput, onDebug);
  if (pathResult.modified) {
    currentInput = pathResult.input;
    wasModified = true;
  }

  // 5b. Config-domain Bash guard (block direct labels/automations path operations unless using polo-ai)
  if (FEATURE_FLAGS.poloAiCli && toolName === 'Bash') {
    const configDomainBashRedirect = getConfigDomainBashRedirect(currentInput, workspaceRootPath, workingDirectory);
    if (configDomainBashRedirect) {
      return { type: 'block', reason: configDomainBashRedirect.message };
    }
  }

  // 5c. Config file validation
  const configResult = validateConfigWrite(toolName, currentInput, workspaceRootPath, onDebug);
  if (!configResult.valid) {
    return { type: 'block', reason: configResult.error! };
  }

  // 5d. Config file CLI redirect (labels + automations)
  if (FEATURE_FLAGS.poloAiCli) {
    const cliRedirect = getConfigCliRedirect(toolName, currentInput, workspaceRootPath, workingDirectory);
    if (cliRedirect) {
      return { type: 'block', reason: cliRedirect.message };
    }
  }

  // 5e. Skill qualification
  if (toolName === 'Skill') {
    const skillResult = qualifySkillName(
      currentInput,
      workspaceId,
      workspaceRootPath,
      workingDirectory,
      onDebug
    );
    if (skillResult.modified) {
      currentInput = skillResult.input;
      wasModified = true;
    }
  }

  // 5f. Metadata stripping
  const metadataResult = stripToolMetadata(toolName, currentInput, onDebug);
  if (metadataResult.modified) {
    currentInput = metadataResult.input;
    wasModified = true;
  }

  // 5g. RTK Bash rewrite (last input transform — flows into both 'modify' and 'prompt' results).
  // Permission decisions above and the ask-mode prompt below operate on the
  // ORIGINAL `input` parameter, so the LLM still believes it ran the original
  // command and our permission system gates the original command — only the
  // SDK's actual execution sees the rewritten form.
  if (ctx.rtkContext?.enabled && ctx.rtkContext.path) {
    const rtkResult = rewriteBashWithRtk(
      toolName,
      currentInput,
      ctx.rtkContext.path,
      ctx.rtkContext.exclude,
      onDebug,
    );
    if (rtkResult.modified) {
      currentInput = rtkResult.input;
      wasModified = true;
    }
  }

  // ============================================================
  // 6. ASK MODE PROMPT DECISION
  // ============================================================
  // POO-565: the ask-mode confirm card applies to the 'ask' BASE mode only.
  // While the plan overlay is on, step 1 already rejected every write and the
  // read-only allowlist passed everything else silently — plan mode never
  // pops a change card.
  if (effectivePermissionMode === 'ask' && !isReadOnlyEnforced(effectiveGate)) {
    // POO-425 (rules 05/06): attended sessions with a grant scope consult the
    // project-level remembered grants before the ordinary card fires; an
    // unattended session or a scope-less workspace reads none.
    const askMemory = buildAskPromptMemory(ctx.localAccess);
    const promptInfo = shouldPromptInAskMode(
      toolName,
      input, // Use original input for permission decisions (before stripping)
      permissionManager,
      permissionsContext,
      plansFolderPath,
      onDebug,
      askMemory,
    );
    if (promptInfo) {
      const adminWrappedInput =
        promptInfo.promptType === 'admin_approval' &&
        promptInfo.command &&
        typeof currentInput.command === 'string' &&
        process.platform === 'darwin'
          ? { ...currentInput, command: wrapCommandForMacAdminPrompt(promptInfo.command) }
          : undefined;

      return {
        type: 'prompt',
        promptType: promptInfo.promptType,
        description: promptInfo.description,
        command: promptInfo.command,
        modifiedInput: adminWrappedInput ?? (wasModified ? currentInput : undefined),
        appName: promptInfo.appName,
        reason: promptInfo.reason,
        impact: promptInfo.impact,
        requiresSystemPrompt: promptInfo.requiresSystemPrompt,
        rememberForMinutes: promptInfo.rememberForMinutes,
        commandHash: promptInfo.commandHash,
        approvalTtlSeconds: promptInfo.approvalTtlSeconds,
        grant: promptInfo.grant,
        rememberKey: promptInfo.rememberKey,
      };
    }
  }

  // ============================================================
  // RESULT
  // ============================================================
  if (wasModified) {
    return { type: 'modify', input: currentInput };
  }
  return { type: 'allow' };
}

// ============================================================
// ASK-MODE PROMPT DECISION (centralized across backends)
// ============================================================

interface PromptInfo {
  promptType: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval' | 'local_folder_access' | 'computer_search' | 'catastrophic_command';
  description: string;
  command?: string;
  appName?: string;
  reason?: string;
  impact?: string;
  requiresSystemPrompt?: boolean;
  rememberForMinutes?: number;
  commandHash?: string;
  approvalTtlSeconds?: number;
  /** POO-365: 'local_folder_access' only — see PreToolUseCheckResult. */
  folderKeys?: string[];
  folderPaths?: string[];
  /** POO-425 (design point i): attached by resolveAskPromptGrant. */
  grant?: PermissionGrantOptions;
  rememberKey?: Omit<RememberedGrant, 'createdAt'>;
}

function hashCommand(command: string): string {
  return createHash('sha256').update(command, 'utf8').digest('hex');
}

function toDisplayName(token: string): string {
  return token.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function classifyAdminApproval(command: string): PromptInfo | null {
  const trimmed = command.trim();
  const normalized = trimmed.toLowerCase();

  const brewInstallCask = normalized.match(/^brew\s+install\s+--cask\s+([^\s]+).*$/);
  if (brewInstallCask) {
    const appToken = brewInstallCask[1] ?? 'application';
    return {
      promptType: 'admin_approval',
      description: `Admin approval required for cask install: ${appToken}`,
      command: trimmed,
      appName: toDisplayName(appToken),
      reason: 'Homebrew needs admin access to complete post-install steps.',
      impact: 'May install files in /Applications and system-managed directories.',
      requiresSystemPrompt: process.platform === 'darwin',
      rememberForMinutes: 10,
      commandHash: hashCommand(trimmed),
      approvalTtlSeconds: 120,
    };
  }

  const brewUpgradeCask = normalized.match(/^brew\s+upgrade\s+--cask\s+([^\s]+).*$/);
  if (brewUpgradeCask) {
    const appToken = brewUpgradeCask[1] ?? 'application';
    return {
      promptType: 'admin_approval',
      description: `Admin approval required for cask upgrade: ${appToken}`,
      command: trimmed,
      appName: toDisplayName(appToken),
      reason: 'Homebrew needs admin access to replace app files in protected locations.',
      impact: 'May replace app binaries in /Applications and system-managed directories.',
      requiresSystemPrompt: process.platform === 'darwin',
      rememberForMinutes: 10,
      commandHash: hashCommand(trimmed),
      approvalTtlSeconds: 120,
    };
  }

  if (/^installer\s+-pkg\s+.+\s+-target\s+\//.test(normalized)) {
    return {
      promptType: 'admin_approval',
      description: 'Admin approval required for macOS installer package',
      command: trimmed,
      appName: 'Installer Package',
      reason: 'The installer writes files to protected system locations.',
      impact: 'May install system services, app files, or startup items.',
      requiresSystemPrompt: process.platform === 'darwin',
      rememberForMinutes: 5,
      commandHash: hashCommand(trimmed),
      approvalTtlSeconds: 120,
    };
  }

  return null;
}

function wrapCommandForMacAdminPrompt(command: string): string {
  // Escape for AppleScript shell string: \ -> \\, " -> \", $ -> \$
  const escaped = command
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$');

  return `osascript -e 'do shell script "${escaped}" with administrator privileges'`;
}

/**
 * POO-425 (design point i, review B1/M2/L10): the grant buttons + project
 * remember key of an ask-mode ordinary card.
 *
 * - `file_write` → 「始终允许」 remembers THE FILE (`file` grant);
 *   「这次对话都允许」 stays per-tool via the existing session whitelist
 *   (`canRemember` from the PermissionManager).
 * - `bash` → the REAL head word decides (shared `commandHead` parser): a
 *   command that is not rememberable per `commandRememberability` — a
 *   `NO_PERSIST_COMMAND_WORDS` head in ANY segment (danger list +
 *   shells/interpreters, review ruling 1 + M2), a destructive two-word
 *   command (force push / hard reset, review L6), or an unresolvable head
 *   (review B1: bare wrappers, unknown wrapper options, expansions) — gets
 *   NO remember button at all (allow-once / deny only). Everything else
 *   remembers the command class derived from the SAME real head — first
 *   word (or first two for multi-subcommand tools), or the exact whole
 *   command for multi-segment commands.
 * - The project level is offered ONLY when the session has a remembered-
 *   grant scope bound (review L10 — mirrors the location cards), and the
 *   remember key is sent only with it.
 * - `mcp_mutation` → remembers the tool.
 * - `api_mutation` / `admin_approval` (and the out-of-pipeline
 *   `browser_action` / `publish_confirm` cards) carry no grant.
 */
function resolveAskPromptGrant(
  toolName: string,
  input: Record<string, unknown>,
  promptInfo: PromptInfo,
  permissionManager: PermissionManagerLike,
  hasGrantScope: boolean,
): { grant?: PermissionGrantOptions; rememberKey?: Omit<RememberedGrant, 'createdAt'> } {
  const command = typeof input.command === 'string' ? input.command : '';
  const baseCommand = promptInfo.promptType === 'bash' ? permissionManager.getBaseCommand(command) : toolName;
  // Existing PM presentation metadata decides 「这次对话都允许」 — dangerous
  // words and domain-less curl/wget behave exactly as today.
  const canRemember = permissionManager.canRememberForSession?.({
    promptType: promptInfo.promptType,
    toolName,
    command: promptInfo.promptType === 'bash' ? command : promptInfo.command ?? '',
    baseCommand,
  }) ?? false;

  if (promptInfo.promptType === 'file_write') {
    const filePath = (input.file_path as string) || (input.path as string) || (input.notebook_path as string) || '';
    if (!filePath) return {};
    const grant: PermissionGrantOptions = { session: canRemember, project: hasGrantScope };
    if (hasGrantScope) grant.projectTarget = { kind: 'file', path: filePath };
    return {
      grant,
      // The remember key rides ONLY with the project level it feeds (L10).
      ...(grant.project ? { rememberKey: { kind: 'file' as const, pattern: expandPath(filePath), label: filePath } } : {}),
    };
  }

  if (promptInfo.promptType === 'bash') {
    // One lexical gate for BOTH buttons, on the real head word of every
    // segment (review B1/M2/L6): `time rm -rf ./build`, `ls && rm …`,
    // `git push --force` remember nothing.
    const r = commandRememberability(command);
    if (!r.session && !r.project) {
      return { grant: { session: false, project: false } };
    }
    const key = commandGrantKey(command);
    if (!key.pattern) return {};
    // 低-5: a key the store would silently refuse (PATTERN_MAX_LENGTH) must
    // not be offered — the click would degrade to the session level without
    // any feedback. The project button never appears in the first place.
    if (key.pattern.length > PATTERN_MAX_LENGTH) {
      return { grant: { session: canRemember && r.session, project: false } };
    }
    const grant: PermissionGrantOptions = {
      session: canRemember && r.session,
      project: r.project && hasGrantScope,
    };
    if (grant.project) {
      grant.projectTarget = key.match === 'exact'
        ? { kind: 'command_exact', command: key.pattern }
        : { kind: 'command_prefix', command: key.pattern };
    }
    return {
      grant,
      ...(grant.project
        ? {
            rememberKey: {
              kind: 'command_prefix' as const,
              pattern: key.pattern,
              label: key.pattern,
              ...(key.match === 'exact' ? { match: 'exact' as const } : {}),
            },
          }
        : {}),
    };
  }

  if (promptInfo.promptType === 'mcp_mutation') {
    const serverAndTool = toolName.replace('mcp__', '').replace(/__/g, '/');
    const grant: PermissionGrantOptions = { session: canRemember, project: hasGrantScope };
    if (hasGrantScope) grant.projectTarget = { kind: 'mcp_tool', tool: toolName };
    return {
      grant,
      ...(grant.project ? { rememberKey: { kind: 'mcp_tool' as const, pattern: toolName, label: serverAndTool } } : {}),
    };
  }

  // api_mutation / admin_approval: no remember grant.
  return {};
}

/**
 * POO-425 (rule 06): the project-level memory lookups for the ask-mode
 * ordinary card. Built only for an ATTENDED session with a grant scope —
 * unattended sessions and scope-less workspaces read no persistent memory.
 */
function buildAskPromptMemory(localAccess: LocalAccessGuardInput | undefined): AskPromptMemory | undefined {
  if (!localAccess || localAccess.allowAskingUser !== true || !localAccess.rememberedGrantScope) {
    return undefined;
  }
  const scope = localAccess.rememberedGrantScope;
  return {
    scope,
    hasFile: (absPath: string) => rememberedGrantsStore.hasFile(scope, absPath),
    hasCommand: (command: string) => rememberedGrantsStore.hasCommand(scope, command),
    hasTool: (toolName: string) => rememberedGrantsStore.hasTool(scope, toolName),
  };
}

/**
 * Determine if user approval is needed in 'ask' mode.
 *
 * Returns prompt info if user should be asked, null if auto-allowed.
 * This is the single source of truth for ask-mode decisions across all agents.
 * `shouldAllowToolInMode()` always returns `{allowed: true}` in ask mode, so
 * the prompt decision lives here rather than being inferred from a permission
 * check.
 *
 * POO-425: `memory` (project-level remembered grants, attended sessions
 * only) is consulted after the existing session whitelists — a hit auto-
 * allows (rule 06: remembered grants count in all three modes). The returned
 * prompt carries the card's `grant` buttons and `rememberKey` (design point
 * i); `api_mutation` / `admin_approval` carry neither.
 */
export function shouldPromptInAskMode(
  toolName: string,
  input: Record<string, unknown>,
  permissionManager: PermissionManagerLike,
  permissionsContext: PermissionsContext,
  plansFolderPath?: string,
  onDebug?: (message: string) => void,
  memory?: AskPromptMemory,
): PromptInfo | null {
  const promptInfo = shouldPromptBaseInAskMode(
    toolName, input, permissionManager, permissionsContext, plansFolderPath, onDebug, memory,
  );
  if (!promptInfo) return null;
  if (promptInfo.grant !== undefined || promptInfo.rememberKey !== undefined) return promptInfo;
  // Review L10: the project level exists only when a remembered-grant scope
  // is bound (the ask-memory is built ONLY for attended sessions with a
  // scope — so `memory != null` is exactly that condition).
  const { grant, rememberKey } = resolveAskPromptGrant(toolName, input, promptInfo, permissionManager, memory?.scope != null);
  return {
    ...promptInfo,
    ...(grant !== undefined ? { grant } : {}),
    ...(rememberKey !== undefined ? { rememberKey } : {}),
  };
}

function shouldPromptBaseInAskMode(
  toolName: string,
  input: Record<string, unknown>,
  permissionManager: PermissionManagerLike,
  permissionsContext: PermissionsContext,
  plansFolderPath?: string,
  onDebug?: (message: string) => void,
  memory?: AskPromptMemory,
): PromptInfo | null {

  // --- File writes ---
  if (FILE_WRITE_TOOLS.has(toolName)) {
    if (permissionManager.isCommandWhitelisted(toolName)) {
      onDebug?.(`Auto-allowing "${toolName}" (previously approved)`);
      return null;
    }
    const filePath = (input.file_path as string) || (input.path as string) || (input.notebook_path as string) || 'unknown';
    // POO-425: a remembered 「始终允许」 for this exact file no longer
    // prompts (rule 06 — remembered grants count in ask mode too).
    if (memory?.hasFile(expandPath(filePath))) {
      onDebug?.(`Auto-allowing "${toolName}" (remembered project grant for ${filePath})`);
      return null;
    }
    return {
      promptType: 'file_write',
      description: `${toolName}: ${filePath}`,
      command: filePath,
    };
  }

  // --- Bash commands ---
  if (toolName === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    const baseCommand = permissionManager.getBaseCommand(command);

    const adminPrompt = classifyAdminApproval(command);
    if (adminPrompt) {
      return adminPrompt;
    }

    // Auto-allow read-only commands using full AST-based validation
    // (same pipeline as Explore mode — catches redirects, substitutions, pipes to write commands)
    const mergedConfig = permissionsConfigCache.getMergedConfig(permissionsContext);
    if (isReadOnlyBashCommandWithConfig(command, mergedConfig)) {
      onDebug?.(`Auto-allowing read-only command: ${baseCommand}`);
      return null;
    }

    // Check session whitelist (not dangerous). POO-425 review r2 高-2: the
    // whitelist keys the FIRST WORD (`git`), so a remembered plain form must
    // not auto-allow a variant the rememberability gate refuses
    // (`git push --force` after plain `git push`, `git reset --hard` after
    // `git checkout`). The curl/wget domain whitelist below is unaffected.
    if (permissionManager.isCommandWhitelisted(baseCommand) &&
        !permissionManager.isDangerousCommand(baseCommand) &&
        commandRememberability(command).session === true) {
      onDebug?.(`Auto-allowing "${baseCommand}" (previously approved)`);
      return null;
    }

    // Check domain whitelist for curl/wget
    if (['curl', 'wget'].includes(baseCommand)) {
      const domain = permissionManager.extractDomainFromNetworkCommand(command);
      if (domain && permissionManager.isDomainWhitelisted(domain)) {
        onDebug?.(`Auto-allowing ${baseCommand} to "${domain}" (domain whitelisted)`);
        return null;
      }
    }

    // POO-425: a remembered command grant (first word / first two words, or
    // the exact whole command) no longer prompts. POO-425 review r2 高-2:
    // the remembered class only auto-allows while the command itself is
    // still rememberable — `git push --force` / `git reset --hard` must ask
    // again even though plain `git push` / `git reset` is remembered.
    if (memory?.hasCommand(command) && commandRememberability(command).project === true) {
      onDebug?.(`Auto-allowing "${baseCommand}" (remembered project command grant)`);
      return null;
    }

    return {
      promptType: 'bash',
      description: `Execute: ${command}`,
      command,
    };
  }

  // --- MCP mutations ---
  if (toolName.startsWith('mcp__')) {
    // Check if it would be blocked under read-only enforcement (= it's a mutation).
    // POO-565: this is a PURE classification probe (constant gate), never live
    // session state — the ask-mode confirm flow must keep popping its card for
    // MCP writes even when the session's base mode is 'ask'.
    const safeModeResult = shouldAllowToolInMode(
      toolName, input, READ_ONLY_PROBE, { plansFolderPath }
    );
    if (!safeModeResult.allowed) {
      // It's a mutation — check whitelist
      if (permissionManager.isCommandWhitelisted(toolName)) {
        onDebug?.(`Auto-allowing "${toolName}" (previously approved)`);
        return null;
      }
      // POO-425: a remembered tool grant no longer prompts.
      if (memory?.hasTool(toolName)) {
        onDebug?.(`Auto-allowing "${toolName}" (remembered project tool grant)`);
        return null;
      }
      const serverAndTool = toolName.replace('mcp__', '').replace(/__/g, '/');
      return {
        promptType: 'mcp_mutation',
        description: `MCP: ${serverAndTool}`,
        command: toolName,
      };
    }
    // Read-only MCP tool — no prompt needed
    return null;
  }

  // --- API mutations ---
  if (toolName.startsWith('api_')) {
    const method = ((input?.method as string) || 'GET').toUpperCase();
    const path = input?.path as string | undefined;

    if (method !== 'GET') {
      const apiDescription = `${method} ${path || ''}`;

      // Check permissions.json whitelist
      if (isApiEndpointAllowed(method, path, permissionsContext)) {
        onDebug?.(`Auto-allowing API "${apiDescription}" (whitelisted in permissions.json)`);
        return null;
      }

      // Check session whitelist
      if (permissionManager.isCommandWhitelisted(apiDescription)) {
        onDebug?.(`Auto-allowing API "${apiDescription}" (previously approved)`);
        return null;
      }

      return {
        promptType: 'api_mutation',
        description: `API: ${apiDescription}`,
        command: apiDescription,
      };
    }
  }

  return null;
}
