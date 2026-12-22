/**
 * POO-438 (final re-review R9d): a Bedrock space must NEVER feed the warm
 * assistant — the server refuses the prewarm outright (the named gate:
 * "Prewarm skipped: Bedrock provider — AWS env never matches a warm child"),
 * and a REAL managed session on that space is still refused at the PiAgent
 * adoption gate with reason `bedrock`. The production Bedrock space shape is
 * providerType 'pi' + iam_credentials + piAuthProvider 'amazon-bedrock' (no
 * gateway endpoint).
 *
 * Drives the REAL paths — SessionManager.getOrCreateAgent →
 * constructAgentUnlocked → the REAL createBackendFromResolvedContext → the
 * REAL PiAgent. Only the Admin connection transport is mocked (offline rule);
 * credential lookups are stubbed per agent; the stub Pi server only answers
 * init/ready. POLO_AI_CONFIG_DIR points at a temp dir before any storage
 * module import. (The connection shape is process-wide config, so the
 * gateway-shaped sibling cases live in prewarm-real-path.isolated.ts.)
 */
import { afterAll, beforeEach, expect, it, jest, mock } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'poo438-real-path-bedrock-'))
process.env.POLO_AI_CONFIG_DIR = root
const workspaceRoot = join(root, 'workspace')
mkdirSync(workspaceRoot)
const workspace = { id: 'ws_owned', slug: 'ws-owned', name: 'Owned', rootPath: workspaceRoot, createdAt: 1 }
// The PRODUCTION Bedrock space shape: iam credentials, no gateway endpoint.
const space = { slug: 'polo-space-enterprise', name: 'Polo 算力', providerType: 'pi', authType: 'iam_credentials', piAuthProvider: 'amazon-bedrock', defaultModel: 'unit-bedrock-model', models: [{ id: 'unit-bedrock-model', name: 'unit-bedrock-model' }], managedBy: 'admin' as const, createdAt: 1 }
writeFileSync(join(root, 'config.json'), JSON.stringify({
  workspaces: [workspace], activeWorkspaceId: workspace.id,
  llmConnections: [space], defaultLlmConnection: space.slug, adminUrl: 'https://admin.owned.invalid',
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
const resolverCalls: unknown[] = []
const resolver = async (scope: unknown) => { resolverCalls.push(scope); return { connectionSlug: space.slug, model: space.defaultModel } }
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
const created: Array<{ via: string; mayAdopt: unknown; managedBilling: boolean; agent: any }> = []
mock.module('@polo-ai/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: (args: any) => {
    const agent = realResolved(args)
    created.push({ via: 'resolved', mayAdopt: args.coreConfig.mayAdoptWarmPiSubprocess, managedBilling: !!args.coreConfig.managedBilling, agent })
    stubCredentials(agent)
    return agent
  },
}))

const { SessionManager, createManagedSession, setSessionPlatform } = await import('./SessionManager')
const { resetProductSpaceExecutionRegistryForTests, setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } = await import('../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('../handlers/rpc/trusted-product-space-account')
const pool = await import('@polo-ai/shared/agent/pi-warm-process')
const { disableDiagLog, enableDiagLog, onDiagEvent } = await import('@polo-ai/shared/diagnostics/diag-log')

// Capture the server-side session log: the prewarm gate must NAME the Bedrock
// refusal, not stay silent.
const logLines: string[] = []
setSessionPlatform({
  appRootPath: FAKE_APP_ROOT, resourcesPath: FAKE_APP_ROOT, isPackaged: false,
  logger: { info: (...a: unknown[]) => { logLines.push(a.map(String).join(' ')) }, warn: (...a: unknown[]) => { logLines.push(a.map(String).join(' ')) }, error: (...a: unknown[]) => { logLines.push(a.map(String).join(' ')) }, debug() {} },
} as never)

const diagRecords: any[] = []
enableDiagLog({ filePath: join(root, 'diag.log') })
const offDiag = onDiagEvent(record => { diagRecords.push(record) })

beforeEach(() => {
  resetProductSpaceExecutionRegistryForTests()
  setTrustedProductSpaceAccountProvider(async () => 'account-owned')
  setSyncTrustedProductSpaceAccountId('account-owned')
  setRuntimeActiveProductSpaceAccount('account-owned'); setRuntimeActiveProductSpace('enterprise')
  created.length = 0; logLines.length = 0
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

it('R9d: a Bedrock space refuses the prewarm (named gate) and the session spawn reports reason bedrock', async () => {
  const { sm, managed } = makeManager()
  const cursor = logLines.length
  sm.prewarmManagedDesktopAssistant(workspace.id)
  const gateLog = logLines.slice(cursor)
  // The prewarm was refused outright: no spawn spec exists for the workspace…
  expect(sm.buildManagedDesktopWarmSpawnSpec(workspace.id)).toBeNull()
  // …and the refusal NAMES the Bedrock gate.
  expect(gateLog.some(l => l.includes('Prewarm skipped: Bedrock provider'))).toBe(true)

  // A REAL session on the Bedrock space still goes through the REAL factory —
  // authorized like any managed session, but refused at the PiAgent gate.
  const agent: any = await sm.getOrCreateAgent(managed)
  const cfg = agent.config ?? {}
  expect(created.map(c => c.via)).toEqual(['resolved'])
  expect(cfg.mayAdoptWarmPiSubprocess).toBe(true)
  expect(cfg.runtime?.piAuthProvider ?? cfg.providerOptions?.piAuthProvider).toBe('amazon-bedrock')
  await agent.spawnSubprocess()
  expect(lastWarm()).toEqual({ adopted: false, reason: 'bedrock' })
  agent.destroy()
}, 20_000)
