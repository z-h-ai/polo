/**
 * PromptBuilder - System Prompt and Context Building
 *
 * Provides utilities for building system prompts and context blocks that both
 * ClaudeAgent and PiAgent can use. Handles workspace capabilities, recovery
 * context, and user preferences formatting.
 *
 * Key responsibilities:
 * - Build workspace capabilities context
 * - Format recovery context for session resume failures
 * - Build session state context blocks
 * - Format user preferences for prompt injection
 */

import { isLocalMcpEnabled } from '../../workspaces/storage.ts';
import { formatPreferencesForPrompt, resolveLegacyNotesFrozen, resolveNotesScopeKey, resolvePromptIdentityName } from '../../config/preferences.ts';
import { formatSessionState } from '../mode-manager.ts';
import { getDateTimeContext, getWorkingDirectoryContext } from '../../prompts/system.ts';
import {
  defaultWorkspaceSessionStorage,
  type SessionStorage,
} from '../../sessions/session-storage.ts';
import type {
  PromptBuilderConfig,
  ContextBlockOptions,
  RecoveryMessage,
} from './types.ts';

/**
 * PromptBuilder provides utilities for building prompts and context blocks.
 *
 * Usage:
 * ```typescript
 * const promptBuilder = new PromptBuilder({
 *   workspace,
 *   session,
 *   debugMode: { enabled: true },
 * });
 *
 * // Build context blocks for a user message
 * const contextParts = promptBuilder.buildContextParts({
 *   permissionMode: 'explore',
 *   plansFolderPath: '/path/to/plans',
 * });
 * ```
 */
export class PromptBuilder {
  private config: PromptBuilderConfig;
  private workspaceRootPath: string;
  private sessionStorage: SessionStorage;
  private pinnedPreferencesPrompt: string | null = null;

  constructor(config: PromptBuilderConfig) {
    this.config = config;
    this.workspaceRootPath = config.workspace?.rootPath ?? '';
    this.sessionStorage = config.sessionStorage ?? defaultWorkspaceSessionStorage;
  }

  // ============================================================
  // Context Building
  // ============================================================

  /**
   * Build all context parts for a user message.
   * Returns an array of strings that should be prepended to the user message.
   *
   * @param options - Context building options
   * @param sourceStateBlock - Pre-formatted source state (from SourceManager)
   * @param contextOptions - POO-351: knobs that control byte-stability of the
   *   prompt prefix. `datePrecision: 'day'` keeps the date line byte-stable
   *   within a calendar day (stable-prefix mode). Omitted → default behavior,
   *   byte-identical to the pre-POO-351 output.
   * @returns Array of context strings
   */
  buildContextParts(
    options: ContextBlockOptions,
    sourceStateBlock?: string,
    contextOptions?: { datePrecision?: 'minute' | 'day' }
  ): string[] {
    const parts: string[] = [];

    // Add date/time context first (enables prompt caching)
    parts.push(getDateTimeContext(contextOptions?.datePrecision ?? 'minute'));

    // Add session state (permission mode, plans folder path, data folder path)
    const sessionId = this.config.session?.id ?? `temp-${Date.now()}`;
    const plansFolderPath = options.plansFolderPath ??
      this.sessionStorage.getPlansPath(this.workspaceRootPath, sessionId);
    const dataFolderPath = options.dataFolderPath ??
      this.sessionStorage.getDataPath(this.workspaceRootPath, sessionId);
    parts.push(formatSessionState(sessionId, {
      plansFolderPath,
      dataFolderPath,
      consumeModeChangeUserSignal: true,
    }));

    // Add source state if provided
    if (sourceStateBlock) {
      parts.push(sourceStateBlock);
    }

    // Add workspace capabilities
    parts.push(this.formatWorkspaceCapabilities());

    // Add working directory context
    const workingDirContext = this.getWorkingDirectoryContext();
    if (workingDirContext) {
      parts.push(workingDirContext);
    }

    return parts;
  }

  /**
   * Format workspace capabilities for prompt injection.
   * Informs the agent about what features are available in this workspace.
   */
  formatWorkspaceCapabilities(): string {
    const capabilities: string[] = [];

    // Check local MCP server capability
    const localMcpEnabled = isLocalMcpEnabled(this.workspaceRootPath);
    if (localMcpEnabled) {
      capabilities.push('local-mcp: enabled (stdio subprocess servers supported)');
    } else {
      capabilities.push('local-mcp: disabled (only HTTP/SSE servers)');
    }

    return `<workspace_capabilities>\n${capabilities.join('\n')}\n</workspace_capabilities>`;
  }

  /**
   * Get working directory context for prompt injection.
   *
   * POO-380 (rule 04): without a user-chosen working directory the fallback
   * is the session's ACTUAL store directory (config.sessionDir — the host
   * sends it for project sessions) BEFORE the legacy
   * `{workspaceRoot}/sessions/{id}` composition, which does not exist for
   * project sessions and used to send the model into a phantom folder.
   * Non-project sessions carry sessionDir equal to that legacy composition,
   * so their output is byte-for-byte unchanged; hosts that never send
   * sessionDir fall through to the legacy composition as before. The
   * session-root wording below is likewise unchanged. Backend note: this
   * only helps backends whose constructor forwards sessionDir — Pi does;
   * Claude's constructor drops it today (POO-205 C5 gap), so Claude project
   * sessions keep the legacy fallback until the follow-up card wires it.
   */
  getWorkingDirectoryContext(): string | null {
    const sessionId = this.config.session?.id;
    // POO-380 review P3: `||` (not `??`) for sessionDir — an empty string
    // counts as absent, matching resolveSessionDir()'s truthiness check in
    // base-agent.ts. With `??` an empty-string sessionDir survived and
    // getWorkingDirectoryContext() dropped the whole <working_directory>
    // block instead of falling back to the legacy composition.
    const effectiveWorkingDir = this.config.session?.workingDirectory ??
      (this.config.sessionDir ||
        (sessionId ? this.sessionStorage.getSessionPath(this.workspaceRootPath, sessionId) : undefined));
    const isSessionRoot = !this.config.session?.workingDirectory && !!sessionId;

    return getWorkingDirectoryContext(
      effectiveWorkingDir,
      isSessionRoot,
      this.config.session?.sdkCwd
    );
  }

  // ============================================================
  // Recovery Context
  // ============================================================

  /**
   * Build recovery context from previous messages when SDK resume fails.
   * Called when we detect an empty response during resume.
   *
   * @param messages - Previous messages to include in recovery context
   * @returns Formatted recovery context string, or null if no messages
   */
  buildRecoveryContext(messages?: RecoveryMessage[]): string | null {
    if (!messages || messages.length === 0) {
      return null;
    }

    // Format messages as a conversation block
    const formattedMessages = messages.map((m) => {
      const role = m.type === 'user' ? 'User' : 'Assistant';
      // Truncate very long messages to avoid bloating context
      const content = m.content.length > 1000
        ? m.content.slice(0, 1000) + '...[truncated]'
        : m.content;
      return `[${role}]: ${content}`;
    }).join('\n\n');

    return `<conversation_recovery>
This session was interrupted and is being restored. Here is the recent conversation context:

${formattedMessages}

Please continue the conversation naturally from where we left off.
</conversation_recovery>

`;
  }

  // ============================================================
  // User Preferences
  // ============================================================

  /**
   * Format user preferences for prompt injection.
   * Preferences are pinned on first call to ensure consistency within a session.
   *
   * @param forceRefresh - Force refresh of cached preferences
   * @returns Formatted preferences string
   */
  formatPreferences(forceRefresh = false): string {
    // Return pinned preferences if available (ensures session consistency)
    if (this.pinnedPreferencesPrompt && !forceRefresh) {
      return this.pinnedPreferencesPrompt;
    }

    // Load and format preferences (function loads internally).
    // POO-487: the Name line comes from the CURRENT conversation space's
    // identity (server-core's reader) — never from prefs.name (retired).
    this.pinnedPreferencesPrompt = formatPreferencesForPrompt({
      identityName: resolvePromptIdentityName(this.config.session),
      // POO-516 V15: the CURRENT space's 了解 entries ride the pinned prompt
      // (拿不到 space → undefined → byte-identical output).
      notesScopeKey: resolveNotesScopeKey(this.config.session),
      // POO-260 U-C10：已登录且运营开 → 旧 Notes 常驻段冻结（与迁移完成度、
      // 每空间开关无关；未登录窗口 false → 旧段保留，MEM-41）。
      legacyNotesFrozen: resolveLegacyNotesFrozen(this.config.session),
    });
    return this.pinnedPreferencesPrompt;
  }

  /**
   * Clear pinned preferences (called on session clear).
   */
  clearPinnedPreferences(): void {
    this.pinnedPreferencesPrompt = null;
  }

  // ============================================================
  // Configuration Accessors
  // ============================================================

  /**
   * Update the workspace configuration.
   */
  setWorkspace(workspace: PromptBuilderConfig['workspace']): void {
    this.config.workspace = workspace;
    this.workspaceRootPath = workspace?.rootPath ?? '';
  }

  /**
   * Update the session configuration.
   */
  setSession(session: PromptBuilderConfig['session']): void {
    this.config.session = session;
  }

  /**
   * Get the workspace root path.
   */
  getWorkspaceRootPath(): string {
    return this.workspaceRootPath;
  }

  /**
   * Check if debug mode is enabled.
   */
  isDebugMode(): boolean {
    return this.config.debugMode?.enabled ?? false;
  }

  /**
   * Get the system prompt preset.
   */
  getSystemPromptPreset(): string {
    return this.config.systemPromptPreset ?? 'default';
  }
}
