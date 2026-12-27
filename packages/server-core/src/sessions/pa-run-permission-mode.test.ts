import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// POO-504 C1 — the PROJECT automation run session's permission mode rides the
// SAME default chain as a session the creator would open themselves:
// workspace default → global default → the shared DEFAULT_PERMISSION_MODE.
// The hardcoded 'safe' (plan mode, writes blocked) made the flagship run
// 「读资料 → 写周报 → 存进项目」 impossible. The LEGACY workspace automation
// path (executePromptAutomation without a permissionMode) keeps its
// `permissionMode || 'safe'` fallback — unchanged behavior for old callers.

const configRoot = mkdtempSync(join(tmpdir(), 'poo504-run-mode-config-'))
copyFileSync(
  join(import.meta.dir, '..', '..', '..', '..', 'apps', 'electron', 'resources', 'config-defaults.json'),
  join(configRoot, 'config-defaults.json'),
)
// POO-565 U7: the plan-overlay-on default needs a Pi connection — with no
// configured connection the backend gate resolves Claude and (correctly)
// downgrades the plan overlay, so this fixture must pin one.
writeFileSync(
  join(configRoot, 'config.json'),
  JSON.stringify({
    workspaces: [],
    llmConnections: [{
      slug: 'pi-fixture',
      name: 'Pi fixture',
      providerType: 'pi',
      authType: 'api_key',
      defaultModel: 'claude-sonnet-4-5',
    }],
    defaultLlmConnection: 'pi-fixture',
  }),
)
process.env.POLO_AI_CONFIG_DIR = configRoot

const { SessionManager } = await import('./SessionManager.ts')
const { DEFAULT_PERMISSION_MODE } = await import('@polo-ai/shared/agent/mode-types.ts')
const { loadWorkspaceConfig } = await import('@polo-ai/shared/workspaces/storage')
const {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} = await import('../project-members/project-context-resolver')
const {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('../runtime/product-space-executions')
const {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} = await import('../handlers/rpc/trusted-product-space-account')

const ACCOUNT_ID = 'account-poo504'
const SPACE_ID = 'space-poo504'
const PROJECT_ID = 'prj-poo504'
const WORKSPACE_ID = 'ws_poo504'

/** The bundled global default (the shipped config-defaults.json), so the
 * tests can restore it after rewriting the throwaway copy. */
const BUNDLED_DEFAULTS = (JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', '..', '..', 'apps', 'electron', 'resources', 'config-defaults.json'), 'utf-8'),
) as { workspaceDefaults: { permissionMode: string } }).workspaceDefaults.permissionMode

interface Harness {
  sm: InstanceType<typeof SessionManager>
  workspaceRoot: string
  workspaceId: string
  /** The executeRun dep the SessionManager handed the REAL scheduler. */
  executeRun: (input: { automation: { name: string; instruction: string; projectId: string }; runId: string }) => Promise<{ sessionId: string }>
  scheduler: { stop(): void }
  lastSessionId: () => string | undefined
  managedOf: (sessionId: string | undefined) => Record<string, unknown> | undefined
}

function makeHarness(): Harness {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'poo504-run-mode-ws-'))
  const workspace = { id: WORKSPACE_ID, name: 'Run Mode', rootPath: workspaceRoot, createdAt: Date.now() }
  const sm = new SessionManager({ workspace: workspace as never })
  ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
  // The run's send is fire-and-forget for this contract — stub it out so the
  // turn machinery never starts (this file judges the SESSION's mode only).
  let lastSessionId: string | undefined
  ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
    async (...args: unknown[]) => { lastSessionId = args[0] as string }
  ;(sm as unknown as { setupProjectAutomationScheduler(): void }).setupProjectAutomationScheduler()
  const scheduler = (sm as unknown as { projectAutomationScheduler: { deps: { executeRun: Harness['executeRun'] }; stop(): void } }).projectAutomationScheduler
  if (!scheduler) throw new Error('the scheduler was not built')
  const sessions = () => (sm as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions
  return {
    sm,
    workspaceRoot,
    workspaceId: workspace.id,
    executeRun: scheduler.deps.executeRun,
    scheduler,
    lastSessionId: () => lastSessionId,
    managedOf: (sessionId) => sessions().get(sessionId ?? ''),
  }
}

function setWorkspaceDefault(rootPath: string, mode: string | undefined): void {
  writeFileSync(join(rootPath, 'config.json'), JSON.stringify(
    mode ? { defaults: { permissionMode: mode } } : {},
  ))
}

function setGlobalDefault(mode: string | undefined): void {
  // The global default file is the bundled config-defaults.json in the
  // throwaway config dir; rewriting it mirrors a user's settings change.
  const current = JSON.parse(readFileSync(join(configRoot, 'config-defaults.json'), 'utf-8')) as {
    workspaceDefaults: Record<string, unknown>
  }
  if (mode) current.workspaceDefaults.permissionMode = mode
  else delete current.workspaceDefaults.permissionMode
  writeFileSync(join(configRoot, 'config-defaults.json'), JSON.stringify(current))
}

describe('POO-504 C1: the project automation run session rides the default permission chain', () => {
  let harness: Harness

  beforeEach(() => {
    resetProductSpaceExecutionRegistryForTests()
    resetProjectContextResolverForTests()
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setProjectContextResolverSpaceReaderForTests(
      (id, spaceId) => id === ACCOUNT_ID && spaceId === SPACE_ID
        ? { kind: 'enterprise', enterpriseId: 'ent-poo504' }
        : null,
    )
    setProjectContextResolverAdminForTests({
      listProjects: async () => ({
        contractVersion: 'poo205-contract-r1' as never,
        organizationEnterpriseId: 'ent-poo504',
        projects: [
          {
            id: PROJECT_ID,
            organizationEnterpriseId: 'ent-poo504',
            organizationProductSpaceId: SPACE_ID,
            name: 'Project POO504',
            createdByAccountId: ACCOUNT_ID,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            myRole: 'member',
            memberCount: 1,
          },
        ],
      }),
    } as never)
    harness = makeHarness()
    setWorkspaceDefault(harness.workspaceRoot, undefined)
    setGlobalDefault(BUNDLED_DEFAULTS)
  })

  afterEach(() => {
    harness.scheduler.stop()
    ;(harness.sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    rmSync(harness.workspaceRoot, { recursive: true, force: true })
    setGlobalDefault(BUNDLED_DEFAULTS)
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    resetProjectContextResolverForTests()
    resetProductSpaceExecutionRegistryForTests()
  })

  const runOnce = (runId: string) => harness.executeRun({
    automation: { name: '经营周报', instruction: '读资料写周报存进项目', projectId: PROJECT_ID },
    runId,
  })

  it('the workspace default wins when one is set (ask → ask, not safe)', async () => {
    setWorkspaceDefault(harness.workspaceRoot, 'ask')
    await runOnce('pa-run-mode-1')
    expect(harness.managedOf(harness.lastSessionId())?.permissionMode).toBe('ask')
  })

  it('with no workspace default, the GLOBAL default applies (allow-all)', async () => {
    setWorkspaceDefault(harness.workspaceRoot, undefined)
    setGlobalDefault('allow-all')
    await runOnce('pa-run-mode-2')
    expect(harness.managedOf(harness.lastSessionId())?.permissionMode).toBe('allow-all')
  })

  it('with no defaults anywhere, the shared DEFAULT_PERMISSION_MODE applies', async () => {
    setWorkspaceDefault(harness.workspaceRoot, undefined)
    setGlobalDefault(undefined)
    await runOnce('pa-run-mode-3')
    expect(harness.managedOf(harness.lastSessionId())?.permissionMode).toBe(DEFAULT_PERMISSION_MODE)
    expect(DEFAULT_PERMISSION_MODE).not.toBe('safe')
  })

  it('the run session is still a hidden project run session bound to the project', async () => {
    setWorkspaceDefault(harness.workspaceRoot, 'ask')
    await runOnce('pa-run-mode-4')
    const managed = harness.managedOf(harness.lastSessionId())
    expect(managed?.hidden).toBe(true)
    expect((managed?.triggeredBy as { automationRunId?: string } | undefined)?.automationRunId).toBe('pa-run-mode-4')
    expect(managed?.projectId).toBe(PROJECT_ID)
    expect(managed?.productSpaceId).toBe(SPACE_ID)
  })

  it('the LEGACY workspace automation path keeps its safe fallback (no permissionMode → safe)', async () => {
    // The legacy path is the NO-committed-space shape (plain workspace
    // automations on a personal install) — in a committed space every
    // createSession requires a project, which legacy automations never had.
    setRuntimeActiveProductSpace(null)
    setWorkspaceDefault(harness.workspaceRoot, 'ask')
    const { sessionId } = await (harness.sm as unknown as {
      executePromptAutomation: (input: Record<string, unknown>) => Promise<{ sessionId: string }>
    }).executePromptAutomation({
      workspaceId: harness.workspaceId,
      workspaceRootPath: harness.workspaceRoot,
      prompt: 'legacy workspace automation',
      automationName: '旧版任务',
    })
    // POO-565: the legacy 'safe' fallback decodes to the ask base mode with
    // the plan overlay ON (D16).
    expect(harness.managedOf(sessionId)?.permissionMode).toBe('ask')
    expect(harness.managedOf(sessionId)?.planMode).toBe(true)
  })

  it('the workspace config round-trips through loadWorkspaceConfig (sanity of the fixture)', () => {
    setWorkspaceDefault(harness.workspaceRoot, 'ask')
    expect(loadWorkspaceConfig(harness.workspaceRoot)?.defaults?.permissionMode).toBe('ask')
  })
})
