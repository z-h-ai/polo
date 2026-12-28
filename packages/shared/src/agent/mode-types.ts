/**
 * Mode Types and Constants
 *
 * Pure types and UI configuration for permission modes.
 * This file has NO runtime dependencies - safe for browser bundling.
 *
 * For runtime mode management functions, use './mode-manager.ts'
 */

import { z } from 'zod';

// ============================================================
// Permission Mode Types
// ============================================================

/**
 * Available permission modes (internal storage keys).
 *
 * POO-565: the plan-mode read-only gate is no longer a permission mode — it is
 * a session-level toggle (`planMode`) layered ON TOP of a base mode. The
 * runtime `PermissionMode` is therefore narrowed to the two base modes; the
 * legacy `'safe'` spelling only exists at the storage boundary, encoded and
 * decoded exclusively by `sessions/permission-state-codec.ts`. Any remaining
 * `=== 'safe'` comparison against this type is a compile error by design.
 *
 * UI-facing canonical names are:
 * - ask      -> ask
 * - execute  -> allow-all
 */
export type PermissionMode = 'ask' | 'allow-all';

/**
 * Canonical mode names used in user-facing/session-state surfaces.
 */
export type PermissionModeCanonical = 'ask' | 'execute';

// ============================================================
// POO-363: default permission-mode constants (single fallback source)
// ============================================================
// Spec 规则 01: with no settings at all, the default permission mode is
// 'allow-all' (完全访问) and the default SHIFT+TAB cycle is exactly these two
// modes, in this order. The bundled apps/electron/resources/config-defaults.json
// mirrors these values; all code and UI fallbacks must reference THESE
// constants instead of hardcoding literals. Enforced by
// packages/shared/src/config/__tests__/permission-mode-default.test.ts.

/**
 * Default permission mode when nothing else is configured
 * (workspace default → global default chain ends here).
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'allow-all';

/**
 * @deprecated POO-565: SHIFT+TAB no longer cycles permission modes — it
 * toggles the session plan-mode overlay (see `togglePlanMode`). The "cyclable
 * modes" concept survives only for the legacy settings-page selector until
 * the UI card replaces it (Plan §2 裁决 B) and for config validation, which
 * must keep accepting stored lists. Do not build new rotation logic on it.
 */
export const DEFAULT_CYCLABLE_PERMISSION_MODES: PermissionMode[] = ['ask', 'allow-all'];

/**
 * Internal -> canonical mapping.
 */
export const PERMISSION_MODE_TO_CANONICAL: Record<PermissionMode, PermissionModeCanonical> = {
  ask: 'ask',
  'allow-all': 'execute',
};

/**
 * Canonical -> internal mapping.
 */
export const CANONICAL_TO_PERMISSION_MODE: Record<PermissionModeCanonical, PermissionMode> = {
  ask: 'ask',
  execute: 'allow-all',
};

/**
 * Convert internal mode key to canonical user-facing mode name.
 */
export function toCanonicalPermissionMode(mode: PermissionMode): PermissionModeCanonical {
  return PERMISSION_MODE_TO_CANONICAL[mode];
}

/**
 * Parse user-facing mode names into internal mode keys.
 *
 * Accepts canonical values (ask/execute) and legacy aliases (safe/explore/
 * allow-all, ask-to-edit) for backward compatibility. POO-565: the legacy
 * read-only spellings (`safe` / `explore`) map to the `ask` base mode — the
 * plan-mode half of that legacy state is recovered ONLY by
 * `sessions/permission-state-codec.ts` at the storage boundary, never here.
 */
export function parsePermissionMode(mode: string): PermissionMode | null {
  const normalized = mode.trim().toLowerCase();

  if (normalized === 'ask') return 'ask';
  if (normalized === 'allow-all') return 'allow-all';

  if (normalized === 'safe' || normalized === 'explore') return 'ask';
  if (normalized === 'execute') return 'allow-all';
  if (normalized === 'ask-to-edit' || normalized === 'ask_to_edit' || normalized === 'ask to edit') return 'ask';

  return null;
}

// ============================================================
// POO-565: Plan-mode overlay gate (single read-only predicate)
// ============================================================

/**
 * The full permission state a tool-gate decision consults: the base mode
 * plus the session-level plan-mode overlay.
 */
export interface PermissionGate {
  permissionMode: PermissionMode;
  planMode: boolean;
}

/**
 * The ONLY read-only predicate (D1). Plan mode enforced => every write tool,
 * write Bash command and MCP write is rejected outright, regardless of the
 * base mode. All "is the session currently read-only?" decisions must go
 * through this function.
 */
export function isReadOnlyEnforced(gate: Pick<PermissionGate, 'planMode'>): boolean {
  return gate.planMode === true;
}

/**
 * Constant probe for pure classification predicates that must behave as if
 * the session were read-only WITHOUT reading live session state (e.g. the
 * ask-mode MCP mutation classifier in pre-tool-use). Never use it to gate a
 * real tool call — those consult the session's actual gate.
 */
export const READ_ONLY_PROBE: PermissionGate = { permissionMode: 'ask', planMode: true };

/**
 * User-visible English label for the plan overlay (D8: internal storage keys
 * are not migrated; prompts/rejection copy refer to the overlay as "Plan").
 */
export const READ_ONLY_MODE_LABEL = 'Plan';

// ============================================================
// Permissions Config Types (Browser-safe Zod schemas)
// ============================================================

/**
 * API endpoint rule - method + path pattern
 */
const ApiEndpointRuleSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
  path: z.string().describe('Regex pattern for API path'),
  comment: z.string().optional(),
});

export type ApiEndpointRule = z.infer<typeof ApiEndpointRuleSchema>;

/**
 * Pattern with optional comment
 */
const PatternSchema = z.union([
  z.string(),
  z.object({
    pattern: z.string(),
    comment: z.string().optional(),
  }),
]);

/**
 * Command-specific block hint for clearer Explore-mode rejection messages.
 */
const BlockedCommandHintSchema = z.object({
  /** Command name (normalized lowercase base command, e.g. "printf") */
  command: z.string(),
  /** Primary reason shown when command is blocked */
  reason: z.string(),
  /** Additional policy/risk context */
  context: z.string().optional(),
  /** Suggested alternatives or next actions */
  tryInstead: z.array(z.string()).optional(),
  /** Concrete example command */
  example: z.string().optional(),
  /** Apply this hint only when the command does NOT match this regex */
  whenNotMatching: z.string().optional(),
});

export type BlockedCommandHintRule = z.infer<typeof BlockedCommandHintSchema>;

/**
 * Permissions JSON configuration schema
 *
 * Note: Core write tools (Write, Edit, MultiEdit, NotebookEdit) are hardcoded in
 * SAFE_MODE_CONFIG and always blocked in Explore mode. The blockedTools field
 * allows users to block additional tools beyond these defaults.
 */
export const PermissionsConfigSchema = z.object({
  /** Version date for migration (ISO format: "2026-02-07") */
  version: z.string().optional(),
  /** Bash command patterns to allow (regex strings) */
  allowedBashPatterns: z.array(PatternSchema).optional(),
  /** MCP tool patterns to allow (regex strings) */
  allowedMcpPatterns: z.array(PatternSchema).optional(),
  /** API endpoint rules - method + path pattern */
  allowedApiEndpoints: z.array(ApiEndpointRuleSchema).optional(),
  /** File paths to allow writes in Explore mode (glob patterns) */
  allowedWritePaths: z.array(PatternSchema).optional(),
  /** Additional tools to block (extends the hardcoded defaults) */
  blockedTools: z.array(PatternSchema).optional(),
  /** Command-specific hint messages for blocked Bash commands */
  blockedCommandHints: z.array(BlockedCommandHintSchema).optional(),
});

export type PermissionsConfigFile = z.infer<typeof PermissionsConfigSchema>;

// ============================================================
// Mode Config Types
// ============================================================

/**
 * Compiled API endpoint rule for runtime checking
 */
export interface CompiledApiEndpointRule {
  method: string;
  pathPattern: RegExp;
}

/**
 * Compiled bash pattern with metadata for error messages.
 * Stores the original pattern string and comment alongside the compiled RegExp
 * so we can provide helpful error messages when commands don't match.
 */
export interface CompiledBashPattern {
  /** Compiled regex for matching */
  regex: RegExp;
  /** Original pattern string (for error messages) */
  source: string;
  /** Human-readable comment explaining what this pattern allows */
  comment?: string;
}

/**
 * Runtime command-specific hint for blocked Bash commands.
 */
export interface CompiledBlockedCommandHint {
  /** Base command token (lowercase), e.g. "printf" */
  command: string;
  reason: string;
  context?: string;
  tryInstead?: string[];
  example?: string;
  /** Optional condition: hint applies only when command does NOT match this regex */
  whenNotMatching?: string;
  whenNotMatchingRegex?: RegExp;
}

/**
 * Analysis of why a command didn't match a pattern.
 * Used by incr-regex-package to provide detailed diagnostics showing
 * exactly WHERE matching failed and what was expected.
 */
export interface MismatchAnalysis {
  /** How much of the command matched before failure */
  matchedPrefix: string;
  /** Character position where matching stopped */
  failedAtPosition: number;
  /** The token/word that caused the mismatch */
  failedToken: string;
  /** The pattern that got closest to matching */
  bestMatchPattern?: {
    source: string;
    comment?: string;
  };
  /** Actionable suggestion for the user/agent */
  suggestion?: string;
}

/**
 * Paths to permissions configuration files.
 * Used in error messages to guide the agent on how to customize permissions.
 */
export interface PermissionPaths {
  /** Path to workspace-level permissions.json */
  workspacePath: string;
  /** Path to app-level default.json */
  appDefaultPath: string;
  /** Path to permissions documentation */
  docsPath: string;
}

/**
 * Safe mode configuration - defines behavior for read-only mode
 */
export interface ModeConfig {
  /** Tools that are always blocked in safe mode (Write, Edit, etc.) - hardcoded, not configurable */
  blockedTools: Set<string>;
  /** Read-only Bash command patterns with metadata for helpful error messages */
  readOnlyBashPatterns: CompiledBashPattern[];
  /** Command-specific hints shown when blocked Bash commands are rejected */
  blockedCommandHints?: CompiledBlockedCommandHint[];
  /** Read-only MCP patterns (tools matching these are allowed) */
  readOnlyMcpPatterns: RegExp[];
  /** Fine-grained API endpoint rules (method + path pattern) */
  allowedApiEndpoints: CompiledApiEndpointRule[];
  /** File paths allowed for writes in Explore mode (glob patterns) */
  allowedWritePaths?: string[];
  /** User-friendly name */
  displayName: string;
  /** Keyboard shortcut hint */
  shortcutHint: string;
  /** Paths to permission files for actionable error messages */
  permissionPaths?: PermissionPaths;
}

// ============================================================
// Safe Mode Configuration (Browser-safe - pure data)
// ============================================================

/**
 * Minimal fallback configuration for safe mode.
 *
 * The actual patterns are loaded from ~/.polo-ai/permissions/default.json
 * at runtime by PermissionsConfigCache. This fallback ensures the app works
 * even if the JSON file is missing or invalid.
 *
 * To customize allowed commands, edit ~/.polo-ai/permissions/default.json
 */
export const SAFE_MODE_CONFIG: ModeConfig = {
  // Tools that are always blocked (no read-only variant) - these are hardcoded
  // as they represent fundamental write operations that should never be allowed
  // in Explore mode regardless of user configuration
  blockedTools: new Set([
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
  ]),
  // Empty fallbacks - actual patterns loaded from default.json
  // If default.json is missing, no bash commands will be auto-allowed in Explore mode
  readOnlyBashPatterns: [],
  blockedCommandHints: [],
  readOnlyMcpPatterns: [],
  allowedApiEndpoints: [],
  // POO-565 D8: the internal config key stays SAFE_MODE_CONFIG (storage keys
  // are not migrated) but the read-only overlay is user-facing "Plan".
  displayName: READ_ONLY_MODE_LABEL,
  shortcutHint: 'SHIFT+TAB',
};

/**
 * Display configuration for each mode
 */
export const PERMISSION_MODE_CONFIG: Record<PermissionMode, {
  displayName: string;
  shortName: string;
  description: string;
  /** SVG path data for the icon (viewBox 0 0 24 24, stroke-based) */
  svgPath: string;
  /** Tailwind color classes for consistent theming */
  colorClass: {
    /** Text color class (e.g., 'text-info') */
    text: string;
    /** Background color class (e.g., 'bg-info') */
    bg: string;
    /** Border color class (e.g., 'border-info') */
    border: string;
  };
}> = {
  'ask': {
    displayName: 'Ask to Edit',
    shortName: 'Ask',
    description: 'Prompts before making edits.',
    // Info icon from Lucide
    svgPath: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 8v4m0 4h.01',
    colorClass: {
      text: 'text-info',
      bg: 'bg-info',
      border: 'border-info',
    },
  },
  'allow-all': {
    displayName: 'Execute',
    shortName: 'Execute',
    description: 'Automatic execution, no prompts.',
    // Repeat icon from Lucide (loop)
    svgPath: 'm17 1 4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3',
    colorClass: {
      text: 'text-accent',
      bg: 'bg-accent',
      border: 'border-accent',
    },
  },
};
