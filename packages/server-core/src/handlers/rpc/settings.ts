import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  getAllSessionDrafts,
  getDefaultThinkingLevel,
  getHomeQuickAccess,
  getHomeRecentApps,
  getOrganizationContextStorage,
  getProductSpaceContextStorage,
  getPreferencesPath,
  getSessionDraft,
  loadPreferences,
  setDefaultThinkingLevel,
  setHomeQuickAccess,
  setHomeRecentApps,
  updateOrganizationContextStorage,
  updateProductSpaceContextStorage,
  setSessionDraft,
  deleteSessionDraft,
  getWorkspaceByNameOrId,
} from '@polo-ai/shared/config'
import type {
  HomeRecentAppPreference,
} from '@polo-ai/shared/config/home-recent'
import type {
  HomeQuickAccessApp,
} from '@polo-ai/shared/config/home-quick-access'
import type {
  OrganizationContextStoragePatch,
} from '@polo-ai/shared/config/organization-context'
import type {
  ProductSpaceContextStoragePatch,
} from '@polo-ai/shared/config/product-space-context'
import { isValidThinkingLevel, normalizeThinkingLevel, THINKING_LEVEL_IDS } from '@polo-ai/shared/agent/thinking-levels'
import { rememberedGrantsStore } from '@polo-ai/shared/agent/core/remembered-grants-store'
import {
  asWebsiteGrantCategory,
  parseRememberedGrantScopeKey,
  REMEMBERED_GRANT_KINDS,
  type RememberedGrantKind,
  type RememberedGrantScope,
} from '@polo-ai/shared/agent/core/remembered-grants'
import { getSyncTrustedProductSpaceAccountId } from './trusted-product-space-account'

const VALID_THINKING_LEVELS_LIST = THINKING_LEVEL_IDS.map(id => `'${id}'`).join(', ')
import { getWorkspaceOrThrow } from '@polo-ai/server-core/handlers'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { pushTyped, requestClientOpenFileDialog } from '@polo-ai/server-core/transport'
import { isValidWorkingDirectory } from '../../utils/path-validation'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.workspace.SETTINGS_GET,
  RPC_CHANNELS.workspace.SETTINGS_UPDATE,
  RPC_CHANNELS.preferences.READ,
  RPC_CHANNELS.preferences.WRITE,
  RPC_CHANNELS.preferences.GET_HOME_RECENT_APPS,
  RPC_CHANNELS.preferences.SET_HOME_RECENT_APPS,
  RPC_CHANNELS.preferences.GET_HOME_QUICK_ACCESS,
  RPC_CHANNELS.preferences.SET_HOME_QUICK_ACCESS,
  RPC_CHANNELS.preferences.GET_ORGANIZATION_CONTEXT_STORAGE,
  RPC_CHANNELS.preferences.UPDATE_ORGANIZATION_CONTEXT_STORAGE,
  RPC_CHANNELS.preferences.GET_PRODUCT_SPACE_CONTEXT_STORAGE,
  RPC_CHANNELS.preferences.UPDATE_PRODUCT_SPACE_CONTEXT_STORAGE,
  RPC_CHANNELS.drafts.GET,
  RPC_CHANNELS.drafts.SET,
  RPC_CHANNELS.drafts.DELETE,
  RPC_CHANNELS.drafts.GET_ALL,
  RPC_CHANNELS.input.GET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.SET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.GET_SPELL_CHECK,
  RPC_CHANNELS.input.SET_SPELL_CHECK,
  RPC_CHANNELS.power.GET_KEEP_AWAKE,
  RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.rtk.GET_ENABLED,
  RPC_CHANNELS.rtk.SET_ENABLED,
  RPC_CHANNELS.rtk.GET_STATUS,
  RPC_CHANNELS.rtk.GET_GAIN,
  RPC_CHANNELS.sessions.GET_MODEL,
  RPC_CHANNELS.sessions.SET_MODEL,
  RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.GET_GENERATIVE_UI_INLINE_ENABLED,
  RPC_CHANNELS.tools.SET_GENERATIVE_UI_INLINE_ENABLED,
  RPC_CHANNELS.tools.GET_GENERATIVE_UI_CANVAS_ENABLED,
  RPC_CHANNELS.tools.SET_GENERATIVE_UI_CANVAS_ENABLED,
  // POO-391 U3: remote-disable bits from the cached /api/capabilities state.
  RPC_CHANNELS.tools.GET_CAPABILITY_GATES,
  RPC_CHANNELS.settings.GET_NETWORK_PROXY,
  RPC_CHANNELS.dialog.OPEN_FOLDER,
  RPC_CHANNELS.permissions.LIST_REMEMBERED_GRANTS,
  RPC_CHANNELS.permissions.DELETE_REMEMBERED_GRANT,
  RPC_CHANNELS.permissions.LIST_WEBSITE_GRANTS,
  RPC_CHANNELS.permissions.DELETE_WEBSITE_GRANT,
] as const

/**
 * POO-391 review-A H2: a user preference field the writer explicitly CLEARED.
 * The settings pages serialize a wiped field as an empty value — omission
 * from the payload no longer means "delete" (it means "keep the stored
 * value"), so empty name/timezone/notes and an empty or all-empty location
 * are the only keys this handler removes.
 */
function isClearedPreferenceValue(key: string, value: unknown): boolean {
  if (key === 'name' || key === 'timezone' || key === 'notes') {
    return value === '' || value === null
  }
  if (key === 'location' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const parts = Object.values(value as Record<string, unknown>)
    return parts.length === 0 || parts.every(part => part === '' || part === null)
  }
  return false
}

export function registerSettingsHandlers(server: RpcServer, deps: HandlerDeps): void {
  // ============================================================
  // Settings - Default Thinking Level (App-Level)
  // ============================================================

  server.handle(RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL, async () => {
    return getDefaultThinkingLevel()
  })

  server.handle(RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL, async (_ctx, level: string) => {
    if (!isValidThinkingLevel(level)) {
      throw new Error(`Invalid thinking level: ${level}. Valid values: ${VALID_THINKING_LEVELS_LIST}`)
    }
    const success = setDefaultThinkingLevel(level)
    if (!success) {
      throw new Error('Failed to persist default thinking level')
    }
    return { success: true }
  })

  // ============================================================
  // Settings - Model (Session-Specific)
  // ============================================================

  // Get session-specific model
  server.handle(RPC_CHANNELS.sessions.GET_MODEL, async (_ctx, sessionId: string, _workspaceId: string): Promise<string | null> => {
    const session = await deps.sessionManager.getSession(sessionId)
    return session?.model ?? null
  })

  // Set session-specific model (and optionally connection)
  server.handle(RPC_CHANNELS.sessions.SET_MODEL, async (_ctx, sessionId: string, workspaceId: string, model: string | null, connection?: string) => {
    await deps.sessionManager.updateSessionModel(sessionId, workspaceId, model, connection)
    deps.platform.logger.info(`Session ${sessionId} model updated to: ${model}${connection ? ` (connection: ${connection})` : ''}`)
  })

  // Open native folder dialog for selecting working directory (routed to client)
  server.handle(RPC_CHANNELS.dialog.OPEN_FOLDER, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Working Directory',
    })
    return result.canceled ? null : result.filePaths[0]
  })

  // ============================================================
  // Workspace Settings (per-workspace configuration)
  // ============================================================

  // Get workspace settings (model, permission mode, working directory, credential strategy)
  server.handle(RPC_CHANNELS.workspace.SETTINGS_GET, async (_ctx, workspaceId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      deps.platform.logger.error(`Workspace not found: ${workspaceId}`)
      return null
    }

    // Load workspace config
    const { loadWorkspaceConfig } = await import('@polo-ai/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)

    return {
      name: config?.name,
      model: config?.defaults?.model,
      permissionMode: config?.defaults?.permissionMode,
      cyclablePermissionModes: config?.defaults?.cyclablePermissionModes,
      // POO-435: the stored workspace default no longer feeds session
      // resolution (sessions follow the backend policy / built-in 'max');
      // the field stays readable for the settings UI until it is retired.
      thinkingLevel: normalizeThinkingLevel(config?.defaults?.thinkingLevel),
      workingDirectory: config?.defaults?.workingDirectory,
      localMcpEnabled: config?.localMcpServers?.enabled ?? true,
      defaultLlmConnection: config?.defaults?.defaultLlmConnection,
      enabledSourceSlugs: config?.defaults?.enabledSourceSlugs ?? [],
    }
  })

  // Update a workspace setting
  server.handle(RPC_CHANNELS.workspace.SETTINGS_UPDATE, async (_ctx, workspaceId: string, key: string, value: unknown) => {
    const workspace = getWorkspaceOrThrow(workspaceId)
    const normalizedValue = key === 'workingDirectory' && typeof value === 'string'
      ? value.trim()
      : value

    // Validate key is a known workspace setting
    // POO-435: `thinkingLevel` stays writable for UI compatibility but the
    // stored workspace default no longer participates in session resolution
    // (sessions follow the backend policy / built-in 'max').
    const validKeys = ['name', 'model', 'enabledSourceSlugs', 'permissionMode', 'cyclablePermissionModes', 'thinkingLevel', 'workingDirectory', 'localMcpEnabled', 'defaultLlmConnection']
    if (!validKeys.includes(key)) {
      throw new Error(`Invalid workspace setting key: ${key}. Valid keys: ${validKeys.join(', ')}`)
    }

    // Validate defaultLlmConnection exists before saving
    if (key === 'defaultLlmConnection' && normalizedValue !== undefined && normalizedValue !== null) {
      const { getLlmConnection } = await import('@polo-ai/shared/config/storage')
      if (!getLlmConnection(normalizedValue as string)) {
        throw new Error(`LLM connection "${normalizedValue}" not found`)
      }
    }

    // POO-565 review P2: only accepted spellings reach the workspace config.
    // The stored value round-trips through decodePermissionState/encode on
    // save, and 'safe'/'explore' are legacy aliases of "plan overlay on" —
    // an unrecognized string would silently normalize to a bare 'ask' and
    // lose the plan-on default, contradicting what a later load decodes.
    if (key === 'permissionMode' && normalizedValue !== undefined && normalizedValue !== null
      && !['ask', 'allow-all', 'safe', 'explore'].includes(String(normalizedValue))) {
      throw new Error(`Invalid permissionMode: ${String(normalizedValue)}. Valid values: ask, allow-all (legacy: safe, explore)`)
    }

    if (key === 'workingDirectory' && normalizedValue !== undefined && normalizedValue !== null) {
      const validation = isValidWorkingDirectory(String(normalizedValue))
      if (!validation.valid) {
        throw new Error(validation.reason!)
      }
    }

    const { loadWorkspaceConfig, saveWorkspaceConfig } = await import('@polo-ai/shared/workspaces')
    const config = loadWorkspaceConfig(workspace.rootPath)
    if (!config) {
      throw new Error(`Failed to load workspace config: ${workspaceId}`)
    }

    // Handle 'name' specially - it's a top-level config property, not in defaults
    if (key === 'name') {
      config.name = String(normalizedValue).trim()
    } else if (key === 'localMcpEnabled') {
      // Store in localMcpServers.enabled (top-level, not in defaults)
      config.localMcpServers = config.localMcpServers || { enabled: true }
      config.localMcpServers.enabled = Boolean(normalizedValue)
    } else {
      // Update the setting in defaults
      config.defaults = config.defaults || {}
      ;(config.defaults as Record<string, unknown>)[key] = normalizedValue
    }

    // Save the config
    saveWorkspaceConfig(workspace.rootPath, config)
    deps.platform.logger.info(`Workspace setting updated: ${key} = ${JSON.stringify(normalizedValue)}`)
  })

  // ============================================================
  // User Preferences
  // ============================================================

  // Read user preferences file
  server.handle(RPC_CHANNELS.preferences.READ, async () => {
    const path = getPreferencesPath()
    if (!existsSync(path)) {
      return { content: '{}', exists: false, path }
    }
    return { content: readFileSync(path, 'utf-8'), exists: true, path }
  })

  // Write user preferences file (validates JSON before saving).
  // POO-391 review-A H2: MERGE semantics — the payload is a partial update,
  // never a whole-file replacement. Every key absent from the payload keeps
  // its stored value, so a narrow writer (diff viewer settings, the profile
  // page's five fields) can no longer erase device-local state such as
  // productSpaceContextStorage, defaultProjectEntry or the organization
  // storage. `updatedAt` simply follows the payload's value.
  server.handle(RPC_CHANNELS.preferences.WRITE, async (_, content: string) => {
    try {
      const next = JSON.parse(content) as Record<string, unknown>
      if (!next || typeof next !== 'object' || Array.isArray(next)) {
        throw new Error('Preferences must be a JSON object')
      }
      // POO-391 review-C: loadPreferences() swallows a read/parse failure and
      // answers {} (its other callers want a best-effort read). HERE that
      // fallback would degrade this merge write into a whole-file replacement
      // of a corrupt stored file — detect the case and refuse the write.
      const path = getPreferencesPath()
      if (existsSync(path)) {
        try {
          JSON.parse(readFileSync(path, 'utf-8'))
        } catch (cause) {
          return {
            success: false,
            error: `Stored preferences file at ${path} is unreadable or corrupt; refusing the merge write: ${cause instanceof Error ? cause.message : String(cause)}`,
          }
        }
      }
      const current = loadPreferences()
      const merged: Record<string, unknown> = { ...current }
      for (const [key, value] of Object.entries(next)) {
        if (isClearedPreferenceValue(key, value)) {
          delete merged[key]
        } else {
          merged[key] = value
        }
      }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(merged, null, 2), 'utf-8')
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  })

  server.handle(
    RPC_CHANNELS.preferences.GET_HOME_RECENT_APPS,
    async (_ctx, contextKey: string) => getHomeRecentApps(contextKey),
  )

  server.handle(
    RPC_CHANNELS.preferences.SET_HOME_RECENT_APPS,
    async (
      _ctx,
      contextKey: string,
      apps: HomeRecentAppPreference[],
    ) => setHomeRecentApps(contextKey, apps),
  )

  server.handle(
    RPC_CHANNELS.preferences.GET_HOME_QUICK_ACCESS,
    async (_ctx, contextKey: string) => getHomeQuickAccess(contextKey),
  )

  server.handle(
    RPC_CHANNELS.preferences.SET_HOME_QUICK_ACCESS,
    async (
      _ctx,
      contextKey: string,
      apps: HomeQuickAccessApp[],
    ) => setHomeQuickAccess(contextKey, apps),
  )

  server.handle(
    RPC_CHANNELS.preferences.GET_ORGANIZATION_CONTEXT_STORAGE,
    async (_ctx, accountId: string) => getOrganizationContextStorage(accountId),
  )

  server.handle(
    RPC_CHANNELS.preferences.UPDATE_ORGANIZATION_CONTEXT_STORAGE,
    async (
      _ctx,
      accountId: string,
      patch: OrganizationContextStoragePatch,
    ) => updateOrganizationContextStorage(accountId, patch),
  )

  server.handle(
    RPC_CHANNELS.preferences.GET_PRODUCT_SPACE_CONTEXT_STORAGE,
    async (_ctx, accountId: string) => getProductSpaceContextStorage(accountId),
  )

  server.handle(
    RPC_CHANNELS.preferences.UPDATE_PRODUCT_SPACE_CONTEXT_STORAGE,
    async (
      _ctx,
      accountId: string,
      patch: ProductSpaceContextStoragePatch,
    ) => updateProductSpaceContextStorage(accountId, patch),
  )

  // ============================================================
  // Session Drafts (persisted input text)
  // ============================================================

  // Get draft for a session (text + attachment refs)
  server.handle(RPC_CHANNELS.drafts.GET, async (_ctx, sessionId: string) => {
    return getSessionDraft(sessionId)
  })

  // Set draft for a session (empty drafts are cleared)
  server.handle(RPC_CHANNELS.drafts.SET, async (_ctx, sessionId: string, draft: import('@polo-ai/shared/config').SessionDraft) => {
    setSessionDraft(sessionId, draft)
  })

  // Delete draft for a session
  server.handle(RPC_CHANNELS.drafts.DELETE, async (_ctx, sessionId: string) => {
    deleteSessionDraft(sessionId)
  })

  // Get all drafts (for loading on app start)
  server.handle(RPC_CHANNELS.drafts.GET_ALL, async () => {
    return getAllSessionDrafts()
  })

  // ============================================================
  // Input Settings
  // ============================================================

  // POO-391 U3: after every input-settings write, broadcast the freshest
  // triple to every window (`input:changed`, target `{ to: 'all' }`, payload
  // shape = the renderer's inputSettingsAtom). Other main-process handlers
  // that change these keys (e.g. settings:resetDefaults) must push the SAME
  // channel with the SAME payload via pushTyped — no other wiring needed.
  const pushInputSettingsChanged = (): void => {
    void import('@polo-ai/shared/config/storage').then(
      ({ getAutoCapitalisation, getSendMessageKey, getSpellCheck }) => {
        pushTyped(server, RPC_CHANNELS.input.CHANGED, { to: 'all' }, {
          autoCapitalisation: getAutoCapitalisation(),
          sendMessageKey: getSendMessageKey(),
          spellCheck: getSpellCheck(),
        })
      },
    )
  }

  // Get auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.GET_AUTO_CAPITALISATION, async () => {
    const { getAutoCapitalisation } = await import('@polo-ai/shared/config/storage')
    return getAutoCapitalisation()
  })

  // Set auto-capitalisation setting
  server.handle(RPC_CHANNELS.input.SET_AUTO_CAPITALISATION, async (_ctx, enabled: boolean) => {
    const { setAutoCapitalisation } = await import('@polo-ai/shared/config/storage')
    setAutoCapitalisation(enabled)
    pushInputSettingsChanged()
  })

  // Get send message key setting
  server.handle(RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY, async () => {
    const { getSendMessageKey } = await import('@polo-ai/shared/config/storage')
    return getSendMessageKey()
  })

  // Set send message key setting
  server.handle(RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY, async (_ctx, key: 'enter' | 'cmd-enter') => {
    const { setSendMessageKey } = await import('@polo-ai/shared/config/storage')
    setSendMessageKey(key)
    pushInputSettingsChanged()
  })

  // Get spell check setting
  server.handle(RPC_CHANNELS.input.GET_SPELL_CHECK, async () => {
    const { getSpellCheck } = await import('@polo-ai/shared/config/storage')
    return getSpellCheck()
  })

  // Set spell check setting
  server.handle(RPC_CHANNELS.input.SET_SPELL_CHECK, async (_ctx, enabled: boolean) => {
    const { setSpellCheck } = await import('@polo-ai/shared/config/storage')
    setSpellCheck(enabled)
    pushInputSettingsChanged()
  })

  // ============================================================
  // Power Settings
  // ============================================================

  // Get keep awake while running setting
  server.handle(RPC_CHANNELS.power.GET_KEEP_AWAKE, async () => {
    const { getKeepAwakeWhileRunning } = await import('@polo-ai/shared/config/storage')
    return getKeepAwakeWhileRunning()
  })

  // ============================================================
  // Appearance Settings
  // ============================================================

  // Get rich tool descriptions setting
  server.handle(RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS, async () => {
    const { getRichToolDescriptions } = await import('@polo-ai/shared/config/storage')
    return getRichToolDescriptions()
  })

  // Set rich tool descriptions setting
  server.handle(RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS, async (_ctx, enabled: boolean) => {
    const { setRichToolDescriptions } = await import('@polo-ai/shared/config/storage')
    setRichToolDescriptions(enabled)
  })

  // ============================================================
  // Prompt Caching Settings
  // ============================================================

  // Get extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE, async () => {
    const { getExtendedPromptCache } = await import('@polo-ai/shared/config/storage')
    return getExtendedPromptCache()
  })

  // Set extended prompt cache (1h TTL) setting
  server.handle(RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE, async (_ctx, enabled: boolean) => {
    const { setExtendedPromptCache } = await import('@polo-ai/shared/config/storage')
    setExtendedPromptCache(enabled)
  })

  // Get 1M context window setting
  server.handle(RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT, async () => {
    const { getEnable1MContext } = await import('@polo-ai/shared/config/storage')
    return getEnable1MContext()
  })

  // Set 1M context window setting
  server.handle(RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT, async (_ctx, enabled: boolean) => {
    const { setEnable1MContext } = await import('@polo-ai/shared/config/storage')
    setEnable1MContext(enabled)
  })

  // ============================================================
  // RTK Token-Optimization Settings
  // ============================================================

  // Get rtk Bash-output compression setting
  server.handle(RPC_CHANNELS.rtk.GET_ENABLED, async () => {
    const { getRtkEnabled } = await import('@polo-ai/shared/config/storage')
    return getRtkEnabled()
  })

  // Set rtk Bash-output compression setting
  server.handle(RPC_CHANNELS.rtk.SET_ENABLED, async (_ctx, enabled: boolean) => {
    const { setRtkEnabled } = await import('@polo-ai/shared/config/storage')
    setRtkEnabled(enabled)
  })

  // Detect rtk installation (used by Settings UI to swap install prompt ↔ toggle)
  server.handle(RPC_CHANNELS.rtk.GET_STATUS, async (_ctx, opts?: { forceRecheck?: boolean }) => {
    const { getRtkStatus } = await import('@polo-ai/shared/agent')
    return getRtkStatus(opts)
  })

  // Token-savings summary from `rtk gain --format json` (efficiency meter)
  server.handle(RPC_CHANNELS.rtk.GET_GAIN, async () => {
    const { getRtkGain } = await import('@polo-ai/shared/agent')
    return getRtkGain()
  })

  // ============================================================
  // Tools Settings
  // ============================================================

  server.handle(RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED, async () => {
    const { getBrowserToolEnabled } = await import('@polo-ai/shared/config/storage')
    return getBrowserToolEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED, async (_ctx, enabled: boolean) => {
    const { setBrowserToolEnabled } = await import('@polo-ai/shared/config/storage')
    setBrowserToolEnabled(enabled)
  })

  server.handle(RPC_CHANNELS.tools.GET_GENERATIVE_UI_INLINE_ENABLED, async () => {
    const { getGenerativeUiInlineEnabled } = await import('@polo-ai/shared/config/storage')
    return getGenerativeUiInlineEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_GENERATIVE_UI_INLINE_ENABLED, async (_ctx, enabled: boolean) => {
    const { setGenerativeUiInlineEnabled } = await import('@polo-ai/shared/config/storage')
    setGenerativeUiInlineEnabled(enabled)
  })

  server.handle(RPC_CHANNELS.tools.GET_GENERATIVE_UI_CANVAS_ENABLED, async () => {
    const { getGenerativeUiCanvasEnabled } = await import('@polo-ai/shared/config/storage')
    return getGenerativeUiCanvasEnabled()
  })

  server.handle(RPC_CHANNELS.tools.SET_GENERATIVE_UI_CANVAS_ENABLED, async (_ctx, enabled: boolean) => {
    const { setGenerativeUiCanvasEnabled } = await import('@polo-ai/shared/config/storage')
    setGenerativeUiCanvasEnabled(enabled)
  })

  // POO-391 U3: expose the cached /api/capabilities remote-disable bits so
  // the settings UI can show admin-disabled capabilities as off + disabled.
  server.handle(RPC_CHANNELS.tools.GET_CAPABILITY_GATES, async () => {
    const { isGenerativeUiRemoteInlineDisabled, isGenerativeUiRemoteCanvasDisabled } = await import('@polo-ai/shared/config/generative-ui')
    return {
      inline: isGenerativeUiRemoteInlineDisabled(),
      canvas: isGenerativeUiRemoteCanvasDisabled(),
    }
  })

  // ============================================================
  // Network Proxy Settings
  // ============================================================

  // Get network proxy settings
  server.handle(RPC_CHANNELS.settings.GET_NETWORK_PROXY, async () => {
    const { getNetworkProxySettings } = await import('@polo-ai/shared/config/storage')
    return getNetworkProxySettings()
  })

  // ============================================================
  // Permissions — Remembered Grants (POO-425 U9, spec rule 08)
  // ============================================================

  // Rebuild the in-process scope the store API needs from the wire scopeKey.
  // The label is not part of the key (scopeKeyOf ignores it), so an empty
  // label reconstructs the exact same key.
  function rememberedScopeFromKey(scopeKey: string): RememberedGrantScope | null {
    let value: unknown
    try {
      value = JSON.parse(scopeKey)
    } catch {
      return null
    }
    if (!Array.isArray(value)) return null
    const kind = parseRememberedGrantScopeKey(scopeKey)
    if (kind === 'project') {
      const productSpaceId = value[3]
      const projectId = value[4]
      if (typeof productSpaceId !== 'string' || typeof projectId !== 'string') return null
      return { kind: 'project', productSpaceId, projectId, label: '' }
    }
    if (kind === 'workspace') {
      const workspaceId = value[3]
      if (typeof workspaceId !== 'string') return null
      return { kind: 'workspace', workspaceId, label: '' }
    }
    return null
  }

  const isRememberedGrantKind = (value: string): value is RememberedGrantKind =>
    (REMEMBERED_GRANT_KINDS as readonly string[]).includes(value)

  // Every group in the file — all projects/workspaces, not just the active one.
  server.handle(RPC_CHANNELS.permissions.LIST_REMEMBERED_GRANTS, async () => {
    return rememberedGrantsStore.list()
  })

  server.handle(RPC_CHANNELS.permissions.DELETE_REMEMBERED_GRANT, async (_ctx, scopeKey: string, kind: string, pattern: string) => {
    const scope = rememberedScopeFromKey(scopeKey)
    if (!scope) {
      throw new Error('Invalid remembered-grant scope key')
    }
    if (!isRememberedGrantKind(kind)) {
      throw new Error(`Invalid remembered-grant kind: ${kind}. Valid kinds: ${REMEMBERED_GRANT_KINDS.join(', ')}`)
    }
    if (typeof pattern !== 'string' || pattern === '') {
      throw new Error('Invalid remembered-grant pattern')
    }
    return rememberedGrantsStore.remove(scope, { kind, pattern })
  })

  // POO-474: the「网站」group's data channel — the current account's
  // website/localSite forever records (list) and their dedicated revoke
  // paths (delete; the store rejects website/localSite kinds on the generic
  // remove, so both rows route here). Same routing class as
  // LIST/DELETE_REMEMBERED_GRANT above: the store lives on the server that
  // owns the sessions. The ACCOUNT is the current synchronous trusted login
  // — the same mirror the browser wiring's browserScope().accountId resolves
  // through — never an RPC argument; switching accounts re-keys every call,
  // so the page only ever sees the logged-in account's records (AUTHZ-SET-03).
  // Guards: no trusted login lists empty (nothing to show) and refuses the
  // delete (nothing may be revoked on behalf of no account).
  server.handle(RPC_CHANNELS.permissions.LIST_WEBSITE_GRANTS, async () => {
    const accountId = getSyncTrustedProductSpaceAccountId()
    return accountId === null ? [] : rememberedGrantsStore.listWebsiteGrants(accountId)
  })

  server.handle(RPC_CHANNELS.permissions.DELETE_WEBSITE_GRANT, async (_ctx, kind: string, origin: string, category?: string) => {
    const accountId = getSyncTrustedProductSpaceAccountId()
    if (accountId === null) {
      throw new Error('Website-grant revocation requires a trusted account')
    }
    // `website` rows revoke through removeWebsiteGrant (origin + category);
    // `localSite` rows through removeLocalSiteGrant (origin only — the grant
    // has no category dimension). A kind/category mismatch is a caller bug
    // and fails loudly instead of silently removing nothing.
    if (kind === 'website') {
      const legalCategory = asWebsiteGrantCategory(category)
      if (legalCategory === null) {
        throw new Error(`Invalid website-grant category: ${String(category)}`)
      }
      return rememberedGrantsStore.removeWebsiteGrant(accountId, origin, legalCategory)
    }
    if (kind === 'localSite') {
      // POO-475 D1: the wire format is JSON — a renderer call that omits the
      // trailing category argument arrives here as null (JSON.stringify
      // renders an undefined array element as null), not undefined. Deletion
      // needs no category, so the empty wire form is accepted (IPC-boundary
      // normalization); a real category on a localSite row is still a caller
      // bug and fails loudly.
      if (category !== undefined && category !== null) {
        throw new Error('A localSite grant carries no category')
      }
      return rememberedGrantsStore.removeLocalSiteGrant(accountId, origin)
    }
    throw new Error(`Invalid website-grant kind: ${String(kind)}. Valid kinds: website, localSite`)
  })
}
