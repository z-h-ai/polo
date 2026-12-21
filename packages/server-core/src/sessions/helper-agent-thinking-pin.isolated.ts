/**
 * POO-435 (review R5) — the MAIN-process helper agent pins must each be
 * observable at their point of use, so removing the pin turns a test red:
 * - the session title agent (generateTitle's temporary agent,
 *   SessionManager.ts ~:16868 passes `session.thinkingLevel` to
 *   `createBackendFromConnection`),
 * - the remote-transfer migration summary agent
 *   (generateRemoteTransferSummary ~:18120 passes `coreConfig.session
 *   .thinkingLevel` to `createBackendFromResolvedContext`).
 *
 * With the built-in default now 'max', an unpinned helper agent would
 * inherit the session default and silently start THINKING at xhigh — exactly
 * what HELPER_THINKING_LEVEL exists to prevent.
 *
 * Isolated file (separate process): it module-mocks the backend factory, and
 * bun shares one module registry across test files in a run. The factory
 * stubs capture the session config AT THE POINT OF USE — the same config the
 * real backend would turn into the session's thinking level. Collaborating
 * context-resolution methods are stubbed on the prototype; everything else
 * (createManagedSession seeding, generateTitle /
 * generateRemoteTransferSummary logic) runs for real.
 *
 * Mock recipe note: the ACTUAL backend module is imported BEFORE
 * mock.module and spread into the factory (`{ ...actual, ...overrides }`).
 * Calling `require` for the same specifier INSIDE the factory breaks bun's
 * re-export linkage (`export … from './backend/index.ts'` in agent/index.ts
 * fails with "export 'createBackend' not found").
 */
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configRoot = mkdtempSync(join(tmpdir(), 'poo435-helper-pin-config-'))
copyFileSync(join(import.meta.dir, '../../../../apps/electron/resources/config-defaults.json'), join(configRoot, 'config-defaults.json'))
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ workspaces: [] }))
process.env.POLO_AI_CONFIG_DIR = configRoot

interface CapturedHelperCall {
  kind: 'from-connection' | 'from-resolved-context'
  slug?: string
  session: Record<string, unknown>
}

const captured: CapturedHelperCall[] = []

const fakeAgent = () => ({
  postInit: async () => ({}),
  generateTitle: async () => 'AI Generated Title',
  runMiniCompletion: async () => 'mocked summary',
  destroy: () => {},
})

const actualBackend = await import('@polo-ai/shared/agent/backend')
mock.module('@polo-ai/shared/agent/backend', () => ({
  ...actualBackend,
  createBackendFromConnection: (slug: string, config: Record<string, unknown>) => {
    captured.push({
      kind: 'from-connection',
      slug,
      session: (config as { session?: Record<string, unknown> }).session ?? {},
    })
    return fakeAgent()
  },
  createBackendFromResolvedContext: (args: Record<string, unknown>) => {
    captured.push({
      kind: 'from-resolved-context',
      session: ((args as { coreConfig?: { session?: Record<string, unknown> } }).coreConfig?.session) ?? {},
    })
    return fakeAgent()
  },
}))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const { setAdminThinkingPolicy } = await import('@polo-ai/shared/config')

const workspaceRoot = mkdtempSync(join(tmpdir(), 'poo435-helper-pin-ws-'))
const workspace = { id: 'ws_pin', name: 'T', rootPath: workspaceRoot, createdAt: Date.now() } as any

setSessionPlatform({
  appRootPath: workspaceRoot,
  resourcesPath: workspaceRoot,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as any)

let sm: InstanceType<typeof SessionManager>

beforeEach(() => {
  sm = new SessionManager({ workspace } as any)
  // Stub the heavy collaboration boundary (runtime fences / trusted scopes);
  // the pins under test live one call below it.
  ;(SessionManager.prototype as any).resolveManagedAssistantBackendContext = async () => ({
    connection: {
      slug: 'conn-x', name: 'X', providerType: 'openai', authType: 'api_key',
      models: ['deepseek-flash'], defaultModel: 'deepseek-flash', createdAt: 1,
    },
    resolvedModel: 'deepseek-flash',
  })
  jest.spyOn(sm as any, 'assistantBillingFor').mockImplementation(() => undefined)
  jest.spyOn(sm as any, 'persistSession').mockImplementation(() => {})
  jest.spyOn(sm as any, 'flushSession').mockResolvedValue(undefined)
  jest.spyOn(sm as any, 'sendEvent').mockImplementation(() => {})
})

afterEach(async () => {
  setAdminThinkingPolicy(undefined)
  captured.length = 0
  jest.restoreAllMocks()
  await sm.flushAllSessions().catch(() => {})
  rmSync(join(workspaceRoot, 'sessions'), { recursive: true, force: true })
})

function seed(fields: Record<string, unknown>) {
  const managed = createManagedSession({ id: 's-pin', name: 'seeded', ...fields }, workspace)
  // The session-creation config does not carry messages through (see the
  // assistant-missing-managed-connection recipe): assign them explicitly.
  ;(managed as unknown as { messagesLoaded: boolean }).messagesLoaded = true
  ;(managed as unknown as { messages: unknown[] }).messages = [
    { id: 'u1', role: 'user', content: 'hello', timestamp: 1, isIntermediate: false },
  ]
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set('s-pin', managed)
  return managed
}

test('the title agent is created with the helper thinking pin (off)', async () => {
  const managed = seed({ llmConnection: 'conn-x' })
  await (sm as unknown as { generateTitle: (m: unknown, msg: string) => Promise<void> }).generateTitle(managed, 'hello world')
  const hit = captured.find(c => c.kind === 'from-connection' && String(c.session.id).startsWith('title-'))
  expect(hit, 'temporary title agent created').toBeDefined()
  // THE PIN: removing `thinkingLevel: HELPER_THINKING_LEVEL` at the call
  // site makes the agent inherit the 'max' built-in default — this
  // assertion must go red.
  expect(hit!.session.thinkingLevel).toBe('off')
})

test('the migration summary agent is created with the helper thinking pin (off)', async () => {
  const managed = seed({ llmConnection: 'conn-x' })
  const summary = await (sm as unknown as { generateRemoteTransferSummary: (m: unknown) => Promise<string | null> }).generateRemoteTransferSummary(managed)
  expect(summary).toBe('mocked summary')
  const hit = captured.find(c => c.kind === 'from-resolved-context' && String(c.session.id).endsWith('-remote-transfer-summary'))
  expect(hit, 'migration summary agent created').toBeDefined()
  expect(hit!.session.thinkingLevel).toBe('off')
})
