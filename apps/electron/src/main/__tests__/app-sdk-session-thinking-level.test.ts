import { afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LlmConnection } from '@polo-ai/shared/config'
import type { PiSandboxBackendFactoryOptions, SessionBackendCreateArgs, SessionOwnerContext, SessionRuntimeBackend } from '../app-sdk-session'

// POO-435: the thinking policy getter must be controllable from the test, so
// the shared config module is replaced BEFORE app-sdk-session is imported.
const configState: { adminThinkingPolicy?: unknown } = {}
mock.module('@polo-ai/shared/config', () => ({
  getLlmConnection: () => null,
  getAdminThinkingPolicy: () => configState.adminThinkingPolicy,
}))
const tempDirs: string[] = []
afterEach(() => {
  configState.adminThinkingPolicy = undefined
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeOwner(): SessionOwnerContext {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-thinking-'))
  tempDirs.push(dir)
  return {
    docKey: 'doc-think:0',
    runtime: {
      identityKey: 'k1',
      identity: {
        accountId: crypto.randomUUID(),
        productSpaceId: crypto.randomUUID(),
        artifactInstanceId: crypto.randomUUID(),
        versionId: crypto.randomUUID(),
        version: '1.0.0',
      },
      executionId: 'exec-think',
      runtimeGeneration: 1,
      scopeGeneration: 1,
      workspaceId: 'ws-think',
      runtimeKind: 'static',
      controller: new AbortController(),
    },
    storage: {
      read: async () => ({ text: '', bytes: 0, modifiedAt: 1 }),
      list: async () => ({ entries: [] }),
      info: async () => ({ usedBytes: 0, fileCount: 0, limits: { maxWriteBytes: 1, maxTotalBytes: 1 } }),
      write: async () => { throw new Error('not used') },
      mkdir: async () => { throw new Error('not used') },
      delete: async () => { throw new Error('not used') },
    } as unknown as SessionOwnerContext['storage'],
    storageRootDir: dir,
    current: async () => true,
    emitEvent: () => {},
    emitToolCall: () => {},
  }
}

function fakeBackend(): SessionRuntimeBackend {
  return {
    async runTurn() { return { text: 'ok', settlement: 'confirmed' as const } },
    async abort() {},
    async dispose() {},
  }
}

describe('POO-435: AppSdkSessionManager thinking level input', () => {
  test('a valid explicit thinking level reaches the backend factory untouched', async () => {
    const { AppSdkSessionManager } = await import('../app-sdk-session')
    const createdArgs: SessionBackendCreateArgs[] = []
    const manager = new AppSdkSessionManager({
      backendFactory: async args => {
        createdArgs.push(args)
        return fakeBackend()
      },
    })
    const owner = makeOwner()
    await manager.create(owner, { thinkingLevel: 'max' })
    expect(createdArgs).toHaveLength(1)
    expect(createdArgs[0]!.thinkingLevel).toBe('max')
    await manager.disposeDocumentSessions(owner.docKey)
  })

  test('an unknown thinking level is rejected before any backend is built', async () => {
    const { AppSdkSessionManager } = await import('../app-sdk-session')
    let factoryCalls = 0
    const manager = new AppSdkSessionManager({
      backendFactory: async () => {
        factoryCalls += 1
        return fakeBackend()
      },
    })
    const owner = makeOwner()
    await expect(manager.create(owner, { thinkingLevel: 'louder' as never })).rejects.toMatchObject({ code: 'invalid_request' })
    expect(factoryCalls).toBe(0)
  })
})

describe('POO-435: pi sandbox backend thinking gate', () => {
  function makeFactoryOptions(overrides: Partial<PiSandboxBackendFactoryOptions> = {}): PiSandboxBackendFactoryOptions {
    const connection = {
      slug: 'polo-space-think',
      name: 'Think Space',
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: 'https://gateway.think.invalid/v1',
      customEndpoint: { api: 'openai-completions' as const },
      models: ['deepseek-flash'],
      defaultModel: 'deepseek-flash',
      managedBy: 'admin' as const,
      createdAt: 1,
    } as LlmConnection
    return {
      coordinator: {
        resolveSessionConnection: async () => ({ connectionSlug: 'polo-space-think', model: 'deepseek-flash' }),
        createSessionBillingBridge: () => ({}) as never,
      } as unknown as PiSandboxBackendFactoryOptions['coordinator'],
      // No serverPath: a request that passes the thinking gate fails fast with
      // session_unavailable BEFORE any worker spawn — proving the gate ran.
      resolveConnectionConfig: () => connection,
      resolveApiKey: async () => 'sk-test',
      ...overrides,
    }
  }

  test('a caller level denied by the policy fails with thinking_level_not_allowed (no spawn)', async () => {
    configState.adminThinkingPolicy = { version: 1, defaultLevel: 'max', callerOverride: 'allowed', callerAllowedLevels: ['low'] }
    const { createPiSandboxBackendFactory } = await import('../app-sdk-session')
    const factory = createPiSandboxBackendFactory(makeFactoryOptions())
    await expect(factory({
      sessionId: 's1',
      runtime: makeOwner().runtime,
      projectRootDir: '/tmp',
      bundledSkillsDir: null,
      model: 'deepseek-flash',
      thinkingLevel: 'high',
      proxyTools: [],
    })).rejects.toMatchObject({ code: 'thinking_level_not_allowed' })
  })

  test('a caller level inside the allowed set passes the gate (fails later on spawn only)', async () => {
    configState.adminThinkingPolicy = { version: 1, defaultLevel: 'max', callerOverride: 'allowed', callerAllowedLevels: ['low'] }
    const { createPiSandboxBackendFactory } = await import('../app-sdk-session')
    const factory = createPiSandboxBackendFactory(makeFactoryOptions())
    await expect(factory({
      sessionId: 's2',
      runtime: makeOwner().runtime,
      projectRootDir: '/tmp',
      bundledSkillsDir: null,
      model: 'deepseek-flash',
      thinkingLevel: 'low',
      proxyTools: [],
    })).rejects.toMatchObject({ code: 'session_unavailable' })
  })

  test('no caller level passes the gate regardless of policy and resolves the default', async () => {
    configState.adminThinkingPolicy = { version: 1, defaultLevel: 'xhigh' }
    const { createPiSandboxBackendFactory } = await import('../app-sdk-session')
    const factory = createPiSandboxBackendFactory(makeFactoryOptions())
    await expect(factory({
      sessionId: 's3',
      runtime: makeOwner().runtime,
      projectRootDir: '/tmp',
      bundledSkillsDir: null,
      model: 'deepseek-flash',
      proxyTools: [],
    })).rejects.toMatchObject({ code: 'session_unavailable' })
  })

  test('an invalid policy counts as no policy — explicit levels pass the gate', async () => {
    configState.adminThinkingPolicy = { version: 2, defaultLevel: 'low' }
    const { createPiSandboxBackendFactory } = await import('../app-sdk-session')
    const factory = createPiSandboxBackendFactory(makeFactoryOptions())
    await expect(factory({
      sessionId: 's4',
      runtime: makeOwner().runtime,
      projectRootDir: '/tmp',
      bundledSkillsDir: null,
      model: 'deepseek-flash',
      thinkingLevel: 'off',
      proxyTools: [],
    })).rejects.toMatchObject({ code: 'session_unavailable' })
  })
})
