/**
 * POO-435 (review R8) — the App session's worker init carries the RESOLVED
 * effective thinking level (caller → policy → built-in default 'max'), not a
 * hard-coded 'off'. Mutating the `thinkingLevel:` field of the init payload
 * in app-sdk-session.ts back to a hard-coded 'off' must turn this red.
 *
 * Isolated file: it module-mocks `node:child_process`, and bun shares one
 * module registry across test files in a run. The spawn stub captures the
 * init JSONL the factory writes to the worker's stdin and settles the ready
 * handshake — no real worker process is started.
 */
import { expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LlmConnection } from '@polo-ai/shared/config'
import type { PiSandboxBackendFactoryOptions, SessionRuntimeBackend } from '../app-sdk-session'

const configState: { adminThinkingPolicy?: unknown } = {}
mock.module('@polo-ai/shared/config', () => ({
  getLlmConnection: () => null,
  getAdminThinkingPolicy: () => configState.adminThinkingPolicy,
}))

const captured: { raw: string[]; init?: Record<string, unknown> } = { raw: [] }
mock.module('node:child_process', () => {
  const actual = require('node:child_process')
  return {
    ...actual,
    spawn: () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter; stderr: EventEmitter; stdin: { write: (s: string) => boolean; end: () => void }; pid: number; kill: () => boolean
      }
      child.stdout = Object.assign(new EventEmitter(), { resume: () => {}, pause: () => {}, destroy: () => {} }) as EventEmitter
      child.stderr = Object.assign(new EventEmitter(), { resume: () => {}, pause: () => {}, destroy: () => {} }) as EventEmitter
      child.stdin = {
        write: (s: string) => {
          captured.raw.push(s)
          try {
            const parsed = JSON.parse(s) as Record<string, unknown>
            if (parsed?.type === 'init') captured.init = parsed
          } catch { /* partial write */ }
          return true
        },
        end: () => {},
      }
      child.pid = 424242
      child.kill = () => true
      // Settle the app-side ready handshake once the readline is attached
      // (the factory continues synchronously after spawn, then awaits ready).
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'ready' }) + '\n'))
      })
      return child
    },
  }
})

const tempDirs: string[] = []
function makeFactoryOptions(overrides: Partial<PiSandboxBackendFactoryOptions> = {}): PiSandboxBackendFactoryOptions {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-init-level-'))
  tempDirs.push(dir)
  const connection = {
    slug: 'polo-space-init-level',
    name: 'Init Level Space',
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    baseUrl: 'https://gateway.init-level.invalid/v1',
    customEndpoint: { api: 'openai-completions' as const },
    models: ['deepseek-flash'],
    defaultModel: 'deepseek-flash',
    managedBy: 'admin' as const,
    createdAt: 1,
  } as LlmConnection
  return {
    coordinator: {
      resolveSessionConnection: async () => ({ connectionSlug: 'polo-space-init-level', model: 'deepseek-flash' }),
      createSessionBillingBridge: () => ({}) as never,
    } as unknown as PiSandboxBackendFactoryOptions['coordinator'],
    resolveConnectionConfig: () => connection,
    resolveApiKey: async () => 'sk-test',
    serverPath: '/fake/pi-server.mjs',
    nodeRuntimePath: '/fake/node',
    ...overrides,
  }
}

test('the worker init payload carries the resolved effective level, not a hard-coded off', async () => {
  configState.adminThinkingPolicy = { version: 1, defaultLevel: 'high', callerOverride: 'allowed', callerAllowedLevels: ['high', 'xhigh'] }
  const { createPiSandboxBackendFactory } = await import('../app-sdk-session')
  const factory = createPiSandboxBackendFactory(makeFactoryOptions())
  const ownerRuntime = {
    identityKey: 'k-init',
    identity: {
      accountId: crypto.randomUUID(), productSpaceId: crypto.randomUUID(),
      artifactInstanceId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: '1.0.0',
    },
    executionId: 'exec-init-level',
    runtimeGeneration: 1,
    scopeGeneration: 1,
    workspaceId: 'ws-init-level',
    runtimeKind: 'static',
    controller: new AbortController(),
  }
  const backend = (await factory({
    sessionId: 's-init-level',
    runtime: ownerRuntime as never,
    projectRootDir: '/tmp',
    bundledSkillsDir: null,
    model: 'deepseek-flash',
    // No caller level: the effective level must come from the policy default.
    proxyTools: [],
  } as never)) as SessionRuntimeBackend

  expect(captured.init, 'init payload captured from the worker stdin').toBeDefined()
  // THE PIN: policy default is 'high' — a mutant hard-coding 'off' fails here.
  expect(captured.init!.thinkingLevel).toBe('high')

  await backend.dispose?.()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}, 30_000)
