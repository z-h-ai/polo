/**
 * POO-437 re-review — `assistantBillingFor` must stay FAIL-CLOSED at agent
 * construction: for an admin-managed connection, an unavailable trusted
 * scope, a missing admin URL or offline read-only mode must THROW (the
 * agent must never be built without billing hooks, or the local proxy would
 * skip admission entirely). The never-throwing `assistantBillingScopeFor`
 * variant is reserved for the timing tracker and must keep returning
 * `undefined` instead of throwing.
 *
 * Isolated file: throwaway config dir, no module mocks, real SessionManager.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const originalConfig = process.env.POLO_AI_CONFIG_DIR
const root = mkdtempSync(join(tmpdir(), 'poo437-billing-failclosed-'))
process.env.POLO_AI_CONFIG_DIR = root
const workspace = { id: 'owned', slug: 'owned', name: 'Owned', rootPath: root, createdAt: 1 }
const custom = { slug: 'custom', name: 'Custom', providerType: 'pi_compat', authType: 'api_key_with_endpoint', createdAt: 1, defaultModel: 'custom-model', models: ['custom-model'], baseUrl: 'https://owned.invalid/v1' }
const canonical = { ...custom, slug: 'polo-space-personal', managedBy: 'admin', defaultModel: 'enterprise-model', models: ['enterprise-model'] }
const writeConfig = (includeCanonical = false) => writeFileSync(
  join(root, 'config.json'),
  JSON.stringify({ workspaces: [], llmConnections: includeCanonical ? [custom, canonical] : [custom], defaultLlmConnection: 'custom', adminUrl: 'https://admin.owned.invalid' }),
)
writeConfig(true)

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const runtime = await import('../runtime/product-space-executions')
const account = await import('../handlers/rpc/trusted-product-space-account')
const sharedConfig = await import('@polo-ai/shared/config')

setSessionPlatform({
  appRootPath: root,
  resourcesPath: root,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as any)

let sm: InstanceType<typeof SessionManager>
let managed: ReturnType<typeof createManagedSession>

beforeEach(() => {
  runtime.resetProductSpaceExecutionRegistryForTests()
  account.setSyncTrustedProductSpaceAccountId('account-owned')
  runtime.setRuntimeActiveProductSpaceAccount('account-owned')
  runtime.setRuntimeActiveProductSpace('enterprise')
  runtime.setRuntimeOfflineReadOnly(false)
  sm = new SessionManager({ workspace } as any)
  managed = createManagedSession({ id: 'owned', name: 'Owned' }, workspace, { messagesLoaded: true })
  Object.assign(managed, { accountId: 'account-owned', productSpaceId: 'enterprise', llmConnection: 'polo-space-personal' })
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(managed.id, managed)
})

afterAll(() => {
  runtime.resetProductSpaceExecutionRegistryForTests()
  account.setSyncTrustedProductSpaceAccountId(null)
  if (originalConfig === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = originalConfig
  rmSync(root, { recursive: true, force: true })
})

const managedConnection = () => sharedConfig.getLlmConnection('polo-space-personal')

// The methods under test are class-private; reach them through a record view
// (the repo's established pattern for harnesses like this one).
const privateSm = () => sm as unknown as {
  assistantBillingFor: (m: unknown, connection: { slug: string; managedBy?: 'admin' } | null | undefined) => unknown
  assistantBillingScopeFor: (m: unknown, connection: { slug: string; managedBy?: 'admin' } | null | undefined) => unknown
}

test('online with a trusted scope: billing hooks are constructed', () => {
  const hooks = privateSm().assistantBillingFor(managed, managedConnection())
  expect(hooks).toBeDefined()
})

test('offline read-only: construction-time billing fails closed (throws), the tracker scope stays silent', () => {
  runtime.setRuntimeOfflineReadOnly(true)
  expect(() => privateSm().assistantBillingFor(managed, managedConnection()))
    .toThrow('Trusted assistant billing scope is unavailable')
  // The never-throwing variant (timing tracker only) stays silent.
  expect(privateSm().assistantBillingScopeFor(managed, managedConnection())).toBeUndefined()
  runtime.setRuntimeOfflineReadOnly(false)
})

test('no trusted scope: construction-time billing fails closed (throws)', () => {
  account.setSyncTrustedProductSpaceAccountId(null)
  runtime.setRuntimeActiveProductSpaceAccount(null)
  runtime.setRuntimeActiveProductSpace(null)
  expect(() => privateSm().assistantBillingFor(managed, managedConnection()))
    .toThrow('Trusted assistant billing scope is unavailable')
  expect(privateSm().assistantBillingScopeFor(managed, managedConnection())).toBeUndefined()
})

test('a user-managed connection needs no scope and returns undefined either way', () => {
  expect(privateSm().assistantBillingFor(managed, sharedConfig.getLlmConnection('custom'))).toBeUndefined()
})
