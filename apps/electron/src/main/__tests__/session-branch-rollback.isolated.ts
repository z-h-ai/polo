import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

// v0.57.0 的模块图开始有模块经 config barrel 取 CONFIG_DIR——mock 命名空间必须带上它，
// 否则整链命名空间塌陷（bun 报 Export not found）。用私有临时目录，遵循审查 P3 的封闭性惯例。
const mockConfigDir = mkdtempSync(join(tmpdir(), 'poo333-session-branch-config-'))

const workspaceRootPath = '/tmp/ws-rollback'
const workspace = {
  id: 'ws-1',
  name: 'Workspace',
  rootPath: workspaceRootPath,
}

let idCounter = 0
const storedById = new Map<string, any>()
const deletedIds: string[] = []
let mockedProvider: 'anthropic' | 'pi' = 'anthropic'

function createTestSessionStorage() {
  return {
    owner: 'electron' as const,
    persistenceQueue: {
      flush: async () => {},
      flushAll: async () => {},
      getLastWrittenSignature: () => undefined,
    },
    getSessionsRoot: (root: string) => `${root}/sessions`,
    getSessionPath: (root: string, id: string) => `${root}/sessions/${id}`,
    getSessionFilePath: (root: string, id: string) => `${root}/sessions/${id}/session.jsonl`,
    getAttachmentsPath: (root: string, id: string) => `${root}/sessions/${id}/attachments`,
    getPlansPath: (root: string, id: string) => `${root}/sessions/${id}/plans`,
    getDataPath: (root: string, id: string) => `${root}/sessions/${id}/data`,
    getDownloadsPath: (root: string, id: string) => `${root}/sessions/${id}/downloads`,
    getLongResponsesPath: (root: string, id: string) => `${root}/sessions/${id}/long_responses`,
    getMetaPath: (root: string, id: string) => `${root}/sessions/${id}/meta`,
    ensureSessionsRoot: (root: string) => `${root}/sessions`,
    ensureSession: (root: string, id: string) => `${root}/sessions/${id}`,
    create: async (_root: string, opts: any) => {
      const id = `child-${++idCounter}`
      const now = Date.now()
      const session = {
        id,
        name: opts?.name ?? null,
        messages: [],
        permissionMode: opts?.permissionMode ?? 'ask',
        workingDirectory: opts?.workingDirectory,
        hidden: !!opts?.hidden,
        labels: [],
        isFlagged: false,
        sessionStatus: opts?.sessionStatus,
        createdAt: now,
        lastUsedAt: now,
        workspaceRootPath,
      }
      storedById.set(id, session)
      return session
    },
    load: (_root: string, id: string) => storedById.get(id) ?? null,
    list: () => [],
    save: async (session: any) => {
      storedById.set(session.id, session)
    },
    flush: async () => {},
    flushAll: async () => {},
    delete: (_root: string, id: string) => {
      deletedIds.push(id)
      return storedById.delete(id)
    },
  }
}

// Partial-mock baseline: import real modules via file paths (avoids recursive mock imports)
const actualSharedConfigModule = await import('../../../../../packages/shared/src/config/index.ts')
const actualSharedAgentModule = await import('../../../../../packages/shared/src/agent/index.ts')
const actualSharedAgentBackendModule = await import('../../../../../packages/shared/src/agent/backend/index.ts')

mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    dock: { setIcon: () => {}, setBadge: () => {} },
    setBadgeCount: () => {},
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromDataURL: () => ({}),
  },
  Notification: class {
    static isSupported() { return false }
    on() {}
    show() {}
  },
  BrowserWindow: {
    getAllWindows: () => [],
    getFocusedWindow: () => null,
  },
}))

mock.module('@sentry/electron/main', () => ({
  captureException: () => {},
}))

mock.module('../logger', () => {
  const stubLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  return {
    mainLog: stubLog,
    sessionLog: stubLog,
    handlerLog: stubLog,
    windowLog: stubLog,
    agentLog: stubLog,
    searchLog: stubLog,
    isDebugMode: false,
    getLogFilePath: () => '/tmp/main.log',
  }
})

// 真实命名空间展开（v0.57.0 后链上新增导出会逐个冒 SyntaxError，展开一次根治），
// 再叠测试语义覆盖；CONFIG_DIR 指向私有临时目录，避免触碰真实 ~/.polo-ai。
mock.module('@polo-ai/shared/config', () => ({
  ...actualSharedConfigModule,
  CONFIG_DIR: mockConfigDir,
  getWorkspaceByNameOrId: (id: string) => (id === workspace.id ? workspace : null),
  getWorkspaces: () => [workspace],
  takeWorkspacesRecoveryNotice: async () => null,

  loadConfigDefaults: () => ({
    workspaceDefaults: {
      permissionMode: 'ask',
      thinkingLevel: 'medium',
    },
  }),
  loadPreferences: () => ({}),
  getLlmConnection: () => null,
  getDefaultLlmConnection: () => null,
  resolveAuthEnvVars: () => ({}),
  getToolIconsDir: () => '/tmp/tool-icons',
  getMiniModel: () => 'claude-haiku-4-5-20251001',
  getDefaultThinkingLevel: () => 'medium',
  ConfigWatcher: class ConfigWatcher {
    constructor(..._args: unknown[]) {}
    start() {}
    stop() {}
  },
  migrateLegacyCredentials: async () => {},
  migrateLegacyLlmConnectionsConfig: async () => {},
  migrateOrphanedDefaultConnections: async () => {},
  MODEL_REGISTRY: [],
  // Targeted stubs: prevent SyntaxError in tests that import these from the barrel
  DEFAULT_MODEL: 'claude-sonnet-4-20250514',
  DEFAULT_THEME: { mode: 'system' },
  getDefaultModelsForConnection: () => ({ default: 'claude-sonnet-4-20250514', mini: 'claude-haiku-4-5-20251001' }),
  getDefaultModelForConnection: () => 'claude-sonnet-4-20250514',
  defaultMidStreamBehavior: (providerType: string) => providerType === 'anthropic' ? 'queue' : 'steer',
  resolveMidStreamBehavior: (connection: { midStreamBehavior?: string; providerType: string }) =>
    connection.midStreamBehavior === 'queue' || connection.midStreamBehavior === 'steer'
      ? connection.midStreamBehavior
      : (connection.providerType === 'anthropic' ? 'queue' : 'steer'),
  modelSupportsImages: () => true,
  resetManagedAnthropicAuthEnvVars: () => {},
  setGitBashPath: () => {},
  clearGitBashPath: () => {},
  setActiveWorkspace: () => {},
  getSummarizationModel: () => 'claude-haiku-4-5-20251001',
  ensureConfigDir: () => {},
  ensureConfigDefaults: () => {},
  addWorkspace: async () => null,
  getAllSessionDrafts: () => [],
  getGitBashPath: () => null,
  // Handler-required stubs: prevent SyntaxError in handler modules loaded by registration test
  getPreferencesPath: () => '/tmp/preferences.json',
  getSessionDraft: () => null,
  setSessionDraft: async () => {},
  deleteSessionDraft: async () => {},
  getLlmConnections: () => [],
  addLlmConnection: async () => null,
  updateLlmConnection: async () => null,
  deleteLlmConnection: async () => {},
  setDefaultLlmConnection: async () => {},
  touchLlmConnection: async () => {},
  isCompatProvider: () => false,
  isAnthropicProvider: () => true,
}))

mock.module('@polo-ai/shared/workspaces', () => ({
  loadWorkspaceConfig: () => ({
    defaults: {
      permissionMode: 'ask',
      thinkingLevel: 'medium',
      defaultLlmConnection: undefined,
    },
  }),
  // SessionManager also imports this (POO-363 permission-mode defaults
  // migration at restore) — a missing binding breaks the module link for the
  // WHOLE mock (same class as the POO-389 SessionManager stub debts).
  migrateWorkspacePermissionModeDefaults: () => ({ migrated: [], skipped: [], failed: [] }),
}))

mock.module('@polo-ai/shared/agent', () => ({
  ...actualSharedAgentModule,
  setPermissionMode: () => {},
  getPermissionModeDiagnostics: () => ({ mode: 'ask', source: 'test' }),
  unregisterSessionScopedToolCallbacks: () => {},
  mergeSessionScopedToolCallbacks: () => {},
  hydratePreviousPermissionMode: () => {},
  initializeModeState: () => {},
  cleanupModeState: () => {},
  getPermissionMode: () => 'ask',
  registerSessionScopedToolCallbacks: () => {},
  cleanupSessionScopedTools: () => {},
  getSessionScopedTools: () => [],
  normalizeCanonicalBrowserToolName: (name: string) => name,
}))

mock.module('@polo-ai/shared/agent/backend', () => ({
  ...actualSharedAgentBackendModule,
  resolveSessionConnection: () => null,
  createBackendFromConnection: () => {
    throw new Error('not used in this test')
  },
  resolveBackendContext: () => ({
    provider: mockedProvider,
    resolvedModel: mockedProvider === 'anthropic' ? 'claude-sonnet-4-20250514' : 'pi/gpt-5',
    connection: { providerType: mockedProvider === 'anthropic' ? 'anthropic' : 'pi' },
  }),
  createBackendFromResolvedContext: () => {
    throw new Error('not used in this test')
  },
  cleanupSourceRuntimeArtifacts: async () => {},
  providerTypeToAgentProvider: () => 'anthropic',
  fetchBackendModels: async () => ({ models: [] }),
  initializeBackendHostRuntime: () => {},
  resolveBackendHostTooling: () => ({
    sourceCredentialManager: null,
    sourceServerBuilder: null,
    sourcePoolFactory: null,
    sourcePoolServerFactory: null,
  }),
  testBackendConnection: async () => ({ success: false, error: 'stub' }),
  validateStoredBackendConnection: async () => ({ success: false, error: 'stub' }),
}))

mock.module('@polo-ai/shared/sources', () => ({
  loadWorkspaceSources: () => [],
  loadAllSources: () => [],
  getSourcesBySlugs: () => [],
  isSourceUsable: () => true,
  getSourcesNeedingAuth: () => [],
  getSourceCredentialManager: () => ({
    getCredentialStatus: async () => ({ status: 'ready' }),
  }),
  getSourceServerBuilder: () => ({ buildServers: async () => ({ mcpServers: {}, apiServers: {} }) }),
  isApiOAuthProvider: () => false,
  SERVER_BUILD_ERRORS: {},
  TokenRefreshManager: class TokenRefreshManager {
    constructor(_mgr: unknown, _opts: unknown) {}
  },
  createTokenGetter: () => async () => null,
  // Targeted stubs: prevent SyntaxError in tests that import these from the barrel
  loadSource: () => null,
  API_OAUTH_PROVIDERS: [],
}))

mock.module('@polo-ai/shared/automations', () => ({
  AutomationSystem: class AutomationSystem {
    constructor(..._args: unknown[]) {}
    setInitialSessionMetadata() {}
    reloadConfig() { return { errors: [], automationCount: 0 } }
    emitLabelConfigChange = async () => {}
  },
  validateAutomationsConfig: () => ({ valid: true, errors: [], config: { automations: {} } }),
  validateAutomationsContent: () => ({ valid: true, errors: [], warnings: [] }),
  validateAutomations: () => ({ valid: true, errors: [], warnings: [] }),
  AUTOMATIONS_CONFIG_FILE: 'automations.json',
  AUTOMATIONS_HISTORY_FILE: 'automations.history.jsonl',
}))

mock.module('@polo-ai/shared/sessions', () => ({
  listSessions: () => [],
  loadSession: (_root: string, id: string) => storedById.get(id) ?? null,
  saveSession: async (session: any) => {
    storedById.set(session.id, session)
  },
  createSession: async (_root: string, opts: any) => {
    const id = `child-${++idCounter}`
    const now = Date.now()
    const session = {
      id,
      name: opts?.name ?? null,
      messages: [],
      permissionMode: opts?.permissionMode ?? 'ask',
      workingDirectory: opts?.workingDirectory,
      hidden: !!opts?.hidden,
      labels: [],
      isFlagged: false,
      sessionStatus: opts?.sessionStatus,
      createdAt: now,
      lastUsedAt: now,
      workspaceRootPath: workspaceRootPath,
    }
    storedById.set(id, session)
    return session
  },
  deleteSession: async (_root: string, id: string) => {
    deletedIds.push(id)
    storedById.delete(id)
  },
  updateSessionMetadata: async () => {},
  canUpdateSdkCwd: () => false,
  setPendingPlanExecution: async () => {},
  markCompactionComplete: async () => {},
  clearPendingPlanExecution: async () => {},
  getPendingPlanExecution: async () => null,
  getSessionAttachmentsPath: () => '/tmp/attachments',
  getSessionPath: (_root: string, id: string) => `${workspaceRootPath}/sessions/${id}`,
  getOrCreateLatestSession: async () => null,
  sessionPersistenceQueue: { flush: async () => {} },
  pickSessionFields: (s: any) => {
    // Must match SESSION_PERSISTENT_FIELDS to prevent contamination of persistence tests
    const fields = [
      'id','workspaceRootPath','sdkSessionId','sdkCwd',
      'createdAt','lastUsedAt','lastMessageAt',
      'name','isFlagged','sessionStatus','labels','hidden',
      'lastReadMessageId','hasUnread',
      'enabledSourceSlugs','permissionMode','previousPermissionMode','workingDirectory',
      'model','llmConnection','connectionLocked','thinkingLevel',
      'sharedUrl','sharedId','pendingPlanExecution',
      'isArchived','archivedAt',
      'branchFromMessageId','branchFromSdkSessionId','branchFromSessionPath',
    ]
    const result: Record<string, unknown> = {}
    for (const f of fields) if (f in s) result[f] = (s as Record<string, unknown>)[f]
    return result
  },
  validateSessionId: () => true,
}))

const { SessionManager } = await import('@polo-ai/server-core/sessions')

describe('session branch rollback on preflight failure', () => {
  beforeEach(() => {
    mockedProvider = 'anthropic'
    idCounter = 0
    storedById.clear()
    deletedIds.length = 0

    storedById.set('source-1', {
      id: 'source-1',
      workspaceRootPath,
      llmConnection: undefined,
      model: 'claude-sonnet-4-20250514',
      sdkSessionId: 'sdk-parent',
      messages: [
        { id: 'm1', type: 'user', content: 'hello', timestamp: Date.now() - 10 },
        { id: 'm2', type: 'assistant', content: 'hi', timestamp: Date.now() - 5 },
      ],
      createdAt: Date.now() - 20,
      lastUsedAt: Date.now() - 5,
    })
  })

  it('deletes newly created child session when ensureBranchReady throws', async () => {
    // SessionManager now binds a runtime workspace at construction time
    // (resolveRuntimeWorkspace prefers options.workspace over the config lookup)
    const manager = new SessionManager({ sessionStorage: createTestSessionStorage() as any, workspace: workspace as any })

    let destroyCalled = false
    let poolStopCalled = false

    ;(manager as any).ensureMessagesLoaded = async (_managed: any) => {}
    ;(manager as any).getOrCreateAgent = async (managed: any) => {
      managed.poolServer = { stop: () => { poolStopCalled = true } }
      managed.agent = {
        supportsBranching: true,
        ensureBranchReady: async () => {
          throw new Error('preflight boom')
        },
        destroy: () => {
          destroyCalled = true
        },
      }
      return managed.agent
    }

    await expect(
      manager.createSession('ws-1', {
        branchFromSessionId: 'source-1',
        branchFromMessageId: 'm1',
      } as any)
    ).rejects.toThrow('Could not create branch: preflight boom')

    expect(deletedIds).toEqual(['child-1'])
    expect(storedById.has('child-1')).toBe(false)
    expect((manager as any).sessions.has('child-1')).toBe(false)
    expect(destroyCalled).toBe(true)
    expect(poolStopCalled).toBe(true)
  })

  it('fails branch creation when parent claude sdk session id is missing', async () => {
    const source = storedById.get('source-1')
    source.sdkSessionId = undefined
    storedById.set('source-1', source)

    const manager = new SessionManager({ sessionStorage: createTestSessionStorage() as any, workspace: workspace as any })

    await expect(
      manager.createSession('ws-1', {
        branchFromSessionId: 'source-1',
        branchFromMessageId: 'm1',
      } as any)
    ).rejects.toThrow('parent session SDK context is not initialized')

    expect(deletedIds).toEqual([])
    expect(storedById.has('child-1')).toBe(false)
  })

  it('runs backend preflight for pi branches and rolls back on failure', async () => {
    mockedProvider = 'pi'

    const manager = new SessionManager({ sessionStorage: createTestSessionStorage() as any, workspace: workspace as any })
    let getOrCreateAgentCalled = false

    ;(manager as any).ensureMessagesLoaded = async (_managed: any) => {}
    ;(manager as any).getOrCreateAgent = async (managed: any) => {
      getOrCreateAgentCalled = true
      managed.poolServer = { stop: () => {} }
      managed.agent = {
        supportsBranching: true,
        ensureBranchReady: async () => {
          throw new Error('pi preflight boom')
        },
        destroy: () => {},
      }
      return managed.agent
    }

    await expect(
      manager.createSession('ws-1', {
        branchFromSessionId: 'source-1',
        branchFromMessageId: 'm1',
      } as any)
    ).rejects.toThrow('Could not create branch: pi preflight boom')

    expect(getOrCreateAgentCalled).toBe(true)
    expect(deletedIds).toEqual(['child-1'])
    expect(storedById.has('child-1')).toBe(false)
  })
})
