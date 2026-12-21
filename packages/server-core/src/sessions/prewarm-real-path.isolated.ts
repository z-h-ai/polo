/**
 * POO-438 (final re-review R9a-R9c): the REAL session construction paths must
 * keep their warm-adoption authorization shape. Unlike the spec-level pins in
 * prewarm-managed-desktop.isolated.ts, these cases drive
 * SessionManager.getOrCreateAgent → constructAgentUnlocked → the REAL
 * createBackendFromResolvedContext → the REAL PiAgent, and the temporary
 * title agent via createBackendFromConnection — against a child prewarmed
 * through the PUBLIC prewarm API, with the PRODUCTION shape of an
 * admin-managed connection (the Polo Admin wire sample: pi_compat + gateway
 * customEndpoint openai-completions, managedBy 'admin').
 *
 * Pinned:
 *   - R9a: a REAL constructAgentUnlocked session ADOPTS the prewarmed child —
 *     mayAdoptWarmPiSubprocess true + managedBilling present in the produced
 *     agent config, and the session-side fingerprint (the SAME
 *     buildPiSubprocessEnvironment inputs PiAgent.spawnSubprocess uses,
 *     minus POLO_AI_SESSION_DIR) equals the prewarm spec's fingerprint;
 *   - R9b: a USER custom-endpoint session (same wire shape, no managedBy) is
 *     refused with reason custom_endpoint and the managed warm child is
 *     untouched;
 *   - R9c: the TEMPORARY TITLE agent (createBackendFromConnection, no
 *     mayAdoptWarmPiSubprocess in its args) is NEVER authorized to adopt —
 *     refused with reason unauthorized, slot untouched;
 *   - R9e: a CLI one-shot session (profile 'cli-one-shot' + an execution
 *     authority) is NEVER authorized — constructAgentUnlocked computes
 *     mayAdoptWarmPiSubprocess FALSE on that path (the same line that yields
 *     true for the desktop managed construction in R9a) and the spawn is
 *     refused with reason unauthorized.
 *
 * Only the Admin connection transport is mocked (offline rule). No
 * credentials: every created agent's credential lookups are stubbed at the
 * record-only factory wrapper; the stub Pi server only answers init/ready.
 * POLO_AI_CONFIG_DIR points at a temp dir before any storage module import.
 * (The Bedrock-space sibling case lives in prewarm-real-path-bedrock.isolated.ts
 * — the connection shape is process-wide config, so the two shapes cannot
 * share one file.)
 */
import { afterAll, beforeEach, expect, it, jest, mock } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'poo438-real-path-'))
process.env.POLO_AI_CONFIG_DIR = root
const workspaceRoot = join(root, 'workspace')
mkdirSync(workspaceRoot)
const workspace = { id: 'ws_owned', slug: 'ws-owned', name: 'Owned', rootPath: workspaceRoot, createdAt: 1 }
const { adminNewApiConnection } = await import('../../../shared/src/config/__fixtures__/admin-newapi')
// The PRODUCTION managed shape: admin-synced gateway customEndpoint, managedBy 'admin'.
const space = { ...adminNewApiConnection('enterprise', 'https://gateway.fixture.invalid/v1', ['unit-main-model']), managedBy: 'admin' as const, createdAt: 1 }
// A USER custom endpoint: the same wire shape, no managedBy, a user-chosen slug.
const userEndpoint = { ...adminNewApiConnection('user', 'https://user.fixture.invalid/v1', ['user-model']), slug: 'user-mine', createdAt: 4 }
// An OWNED CLI connection: the shape a cli-one-shot runtime bootstraps with
// (apps/cli runtime-authority contract) — never admin-managed.
const ownedCli = { slug: 'polo-owned-cli', name: 'Cli Owned', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', baseUrl: 'https://owned.fixture.invalid/v1', customEndpoint: { api: 'openai-completions' }, defaultModel: 'cli-model', models: [{ id: 'cli-model', name: 'cli-model' }], createdAt: 3 }
writeFileSync(join(root, 'config.json'), JSON.stringify({
  workspaces: [workspace], activeWorkspaceId: workspace.id,
  llmConnections: [space, userEndpoint, ownedCli], defaultLlmConnection: space.slug, adminUrl: 'https://admin.owned.invalid',
}))
// loadConfigDefaults reads the REAL production defaults shape.
copyFileSync(join(import.meta.dir, '../../../..', 'apps/electron/resources/config-defaults.json'), join(root, 'config-defaults.json'))

const FAKE_APP_ROOT = join(root, 'approot')
mkdirSync(join(FAKE_APP_ROOT, 'packages', 'pi-agent-server', 'dist'), { recursive: true })
writeFileSync(join(FAKE_APP_ROOT, 'packages', 'pi-agent-server', 'dist', 'index.js'), [
  'const rl = require("node:readline").createInterface({ input: process.stdin });',
  'rl.on("line", (line) => {',
  '  let msg; try { msg = JSON.parse(line); } catch { return; }',
  '  if (msg.type === "init") process.stdout.write(JSON.stringify({ type: "ready", sessionId: "stub" }) + "\\n");',
  '  else if (msg.type === "set_auto_compaction") process.stdout.write(JSON.stringify({ type: "set_auto_compaction_result", id: msg.id, updated: true }) + "\\n");',
  '});',
].join('\n'))

// The ONLY network edge: the Admin connection transport.
let resolveConnection = async (_scope: unknown) => ({ connectionSlug: space.slug, model: space.defaultModel })
const resolverCalls: unknown[] = []
const resolver = async (scope: unknown) => { resolverCalls.push(scope); return resolveConnection(scope) }
mock.module('../handlers/rpc/admin', () => ({ resolveProductSpaceConnection: resolver, resolveProductSpaceAppConnection: resolver }))

function stubCredentials(agent: any): void {
  agent.getPiAuth = async () => null
  agent.getApiKey = async () => null
  agent.configureInvocationCredentialProxy = async () => ({ apiKey: '', piAuth: null })
}
// Record-only wrapper: every factory call is captured (and credential-safe),
// then the REAL factory runs.
const backend = await import('@polo-ai/shared/agent/backend')
const realResolved = backend.createBackendFromResolvedContext
// Rest-parameter view: the wrapper forwards the factory's full call verbatim.
const realFromConnection = backend.createBackendFromConnection as (...args: any[]) => any
const created: Array<{ via: string; mayAdopt: unknown; managedBilling: boolean; agent: any }> = []
mock.module('@polo-ai/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: (args: any) => {
    const agent = realResolved(args)
    created.push({ via: 'resolved', mayAdopt: args.coreConfig.mayAdoptWarmPiSubprocess, managedBilling: !!args.coreConfig.managedBilling, agent })
    stubCredentials(agent)
    return agent
  },
  createBackendFromConnection: (...args: any[]) => {
    const agent = realFromConnection(...args)
    created.push({ via: 'connection', mayAdopt: args[1]?.mayAdoptWarmPiSubprocess, managedBilling: !!args[1]?.managedBilling, agent })
    stubCredentials(agent)
    return agent
  },
}))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const { resetProductSpaceExecutionRegistryForTests, setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')
const { RootedSessionStorage } = await import('@polo-ai/shared/sessions')
const pool = await import('@polo-ai/shared/agent/pi-warm-process')
const { buildPiSubprocessEnvironment } = await import('@polo-ai/shared/agent/pi-agent')
const { resolveBackendRuntimePaths } = await import('@polo-ai/shared/agent/backend')
const { disableDiagLog, enableDiagLog, onDiagEvent } = await import('@polo-ai/shared/diagnostics/diag-log')

setSessionPlatform({
  appRootPath: FAKE_APP_ROOT, resourcesPath: FAKE_APP_ROOT, isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as never)

const diagRecords: any[] = []
enableDiagLog({ filePath: join(root, 'diag.log') })
const offDiag = onDiagEvent(record => { diagRecords.push(record) })

beforeEach(() => {
  resetProductSpaceExecutionRegistryForTests()
  setTrustedProductSpaceAccountProvider(async () => 'account-owned')
  setSyncTrustedProductSpaceAccountId('account-owned')
  setRuntimeActiveProductSpaceAccount('account-owned'); setRuntimeActiveProductSpace('enterprise')
  created.length = 0
  pool.disposeWarmPiSubprocess()
})
afterAll(() => { offDiag(); disableDiagLog(); rmSync(root, { recursive: true, force: true }) })

let managerSeq = 0
function makeManager(): { sm: any; managed: any } {
  const sessionId = `owned-session-${++managerSeq}`
  const sm: any = new SessionManager({ workspace })
  const managed = createManagedSession({ id: sessionId, name: 'Owned', model: space.defaultModel, llmConnection: space.slug, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(managed, { accountId: 'account-owned', productSpaceId: 'enterprise', llmConnection: space.slug, model: space.defaultModel, messagesLoaded: true, messages: [{ id: 'u1', role: 'user', content: 'hello', timestamp: 1 }] })
  sm.sessions.set(managed.id, managed)
  jest.spyOn(sm, 'persistSession').mockImplementation(() => {})
  return { sm, managed }
}
const lastWarm = () => {
  const records = diagRecords.filter(r => r.event === 'agent_warm_adopted')
  const last = records[records.length - 1]
  return last ? { adopted: last.adopted, ...(last.reason ? { reason: last.reason } : {}) } : null
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

it('R9a: a REAL constructAgentUnlocked session ADOPTS the child prewarmed through the PUBLIC API', async () => {
  const { sm, managed } = makeManager()
  sm.prewarmManagedDesktopAssistant(workspace.id)
  const spec = sm.buildManagedDesktopWarmSpawnSpec(workspace.id)
  expect(pool.hasWarmPiSubprocess(spec)).toBe(true)

  const agent: any = await sm.getOrCreateAgent(managed)
  const cfg = agent.config ?? {}
  // The produced agent config IS the authorized managed shape.
  expect(cfg.mayAdoptWarmPiSubprocess).toBe(true)
  expect(cfg.managedBilling).toBeTruthy()

  // The session's own fingerprint (the SAME env constructor PiAgent.spawnSubprocess
  // uses, minus POLO_AI_SESSION_DIR) must equal the prewarm spec's — the session
  // the prewarm was built for is the session that adopts it.
  const paths = resolveBackendRuntimePaths({ appRootPath: FAKE_APP_ROOT, resourcesPath: FAKE_APP_ROOT, isPackaged: false } as never) as any
  const sessionEnv = buildPiSubprocessEnvironment({
    invocationScoped: false, envOverrides: cfg.envOverrides, awsEnv: {}, sessionDir: cfg.sessionDir,
    debug: false, stripCredentialEnv: true,
  })
  const sessionFp = pool.computeWarmPiFingerprint({ nodePath: paths.nodeRuntimePath, args: spec.args, env: sessionEnv, cwd: cfg.workspace.rootPath, profile: spec.profile })
  expect(Object.keys(cfg.envOverrides ?? {}).includes('POLO_AI_SESSION_DIR')).toBe(true)
  expect(sessionFp === pool.computeWarmPiFingerprint(spec)).toBe(true)

  await agent.spawnSubprocess()
  // ADOPTED — a true adoption carries NO reason (the reason enum is refusal-only),
  // and the slot was emptied by the claim.
  expect(lastWarm()).toEqual({ adopted: true })
  expect(pool.hasWarmPiSubprocess(spec)).toBe(false)
  expect(!!agent.subprocess && agent.subprocess.exitCode === null && agent.subprocess.signalCode === null).toBe(true)
  agent.destroy()
}, 20_000)

it('R9b: a REAL USER custom-endpoint session (same wire shape, no managedBy) is refused with the right reason', async () => {
  const { sm, managed } = makeManager()
  Object.assign(managed, { llmConnection: userEndpoint.slug, model: 'user-model', connectionLocked: true })
  const agent: any = await sm.getOrCreateAgent(managed)
  const cfg = agent.config ?? {}
  const spec = sm.buildManagedDesktopWarmSpawnSpec(workspace.id)
  pool.prewarmPiSubprocess(spec)
  // The user endpoint's session config carries no managed billing.
  expect(cfg.managedBilling).toBeFalsy()

  await agent.spawnSubprocess()
  expect(lastWarm()).toEqual({ adopted: false, reason: 'custom_endpoint' })
  // The managed warm child is untouched by the refused spawn.
  expect(pool.hasWarmPiSubprocess(spec)).toBe(true)
  agent.destroy()
}, 20_000)

it('R9c: the TEMPORARY TITLE agent is NEVER authorized to adopt', async () => {
  const { sm, managed } = makeManager()
  const spec = sm.buildManagedDesktopWarmSpawnSpec(workspace.id)
  pool.prewarmPiSubprocess(spec)
  const diagCursor = diagRecords.length
  const titleRun = sm.generateTitle(managed, 'hello').catch(() => {})
  // The title path answers fast (stub server); wait for its spawn's diag.
  const deadline = Date.now() + 4000
  while (diagRecords.length === diagCursor && Date.now() < deadline) await sleep(25)
  const titleEntry = created.find(c => c.via === 'connection')
  // The temporary title agent was really constructed via createBackendFromConnection
  // WITHOUT the adoption flag, and its spawn was refused by name.
  expect(titleEntry).toBeDefined()
  expect(titleEntry?.agent.config?.mayAdoptWarmPiSubprocess).toBeUndefined()
  expect(lastWarm()).toEqual({ adopted: false, reason: 'unauthorized' })
  expect(pool.hasWarmPiSubprocess(spec)).toBe(true)
  titleEntry?.agent.destroy?.()
  managed.agent?.destroy?.()
  await Promise.race([titleRun, sleep(800)])
}, 20_000)

it('R9e: a CLI one-shot session is NEVER authorized — constructAgentUnlocked computes mayAdoptWarmPiSubprocess false', async () => {
  // The REAL CLI runtime storage (owner 'cli') + the CliExecutionBootstrap
  // contract. The production CliExecutionAuthority is only minted from a
  // validated parent pipe, so the authority arrives as the contract surface
  // assertCliSessionOwned / constructAgentUnlocked actually read — the pin
  // targets the `!this.cliAuthority` computation, not the pipe handshake.
  const storage = new RootedSessionStorage(join(root, 'cli-sessions'))
  // `as never`: the real CliExecutionAuthority is only minted from a validated
  // parent pipe — the stub carries exactly the contract surface the paths
  // under test read (bootstrap workspace/sessionsRoot, assertSession/
  // assertConnection/assertCallback no-ops).
  const cliAuthority = {
    bootstrap: {
      threadId: 'unit-thread', threadRoot: root, sessionsRoot: storage.sessionsRoot,
      controlledRoot: storage.controlledRoot, workspace, origin: 'cli-exec' as const,
    },
    assertSession: () => {},
    assertConnection: () => {},
    assertCallback: () => {},
  } as never
  const cliSm: any = new SessionManager({ workspace, profile: 'cli-one-shot', cliAuthority, sessionStorage: storage })
  const cliManaged = createManagedSession({ id: 'cli-session-1', name: 'Cli', model: ownedCli.defaultModel, llmConnection: ownedCli.slug, messages: [] }, workspace, { messagesLoaded: true })
  Object.assign(cliManaged, { llmConnection: ownedCli.slug, model: ownedCli.defaultModel, messagesLoaded: true, messages: [{ id: 'u1', role: 'user', content: 'hello', timestamp: 1 }] })
  cliSm.sessions.set(cliManaged.id, cliManaged)
  jest.spyOn(cliSm, 'persistSession').mockImplementation(() => {})
  const agent: any = await cliSm.getOrCreateAgent(cliManaged)
  const cfg = agent.config ?? {}
  // THE PIN: the CLI one-shot construction site never passes the adoption
  // flag — the SAME line that yields true for the desktop managed session
  // (R9a) yields FALSE here, so a "const true" mutant is dead.
  expect(cfg.mayAdoptWarmPiSubprocess).toBe(false)
  // And the spawn is refused by name: CLI-scoped runtimes never adopt.
  await agent.spawnSubprocess()
  expect(lastWarm()).toEqual({ adopted: false, reason: 'unauthorized' })
  agent.destroy()
}, 20_000)
