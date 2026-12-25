import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// POO-530 — a TRIGGERED project-automation run carries its trigger source all
// the way to the run session's FIRST MESSAGE: the block of facts (which
// session, what happened, where its record lives) leads, the instruction
// rides verbatim after it. Same harness shape as pa-run-permission-mode.test.ts:
// a REAL SessionManager + REAL scheduler, executeRun invoked directly, the
// send stubbed out so no real turn ever starts — this file judges the message
// the run session receives, nothing downstream.

const configRoot = mkdtempSync(join(tmpdir(), 'poo530-run-ctx-config-'))
copyFileSync(
  join(import.meta.dir, '..', '..', '..', '..', 'apps', 'electron', 'resources', 'config-defaults.json'),
  join(configRoot, 'config-defaults.json'),
)
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ workspaces: [] }))
process.env.POLO_AI_CONFIG_DIR = configRoot

const { SessionManager } = await import('./SessionManager.ts')
const {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('../runtime/product-space-executions')
const {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} = await import('../project-members/project-context-resolver')
const {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} = await import('../handlers/rpc/trusted-product-space-account')

const ACCOUNT_ID = 'account-poo530'
const SPACE_ID = 'space-poo530'
const PROJECT_ID = 'prj-poo530'
const WORKSPACE_ID = 'ws_poo530'

const INSTRUCTION = '把这次评审的结论整理成三句话摘要'

/** What the SessionManager would assemble at the transition point (plain
 * data — the exact shape noteSessionMetadataTransition hands the scheduler). */
function makeTriggerSource() {
  return {
    sessionId: 'sess-triggered',
    sessionName: '外部评审纪要',
    triggeredAt: '2026-12-25 18:01',
    sessionFilePath: '/tmp/ws/project-sessions/prj-poo530/sessions/sess-triggered/session.jsonl',
    projectId: PROJECT_ID,
    addedLabels: [{ id: 'priority', name: '优先级', value: '3' }],
    statusChange: { from: 'todo', fromName: '待办', to: 'done', toName: '已完成' },
  }
}

interface Harness {
  sm: InstanceType<typeof SessionManager>
  workspaceRoot: string
  /** The executeRun dep the SessionManager handed the REAL scheduler. */
  executeRun: (input: {
    automation: { name: string; instruction: string; projectId: string }
    runId: string
    triggerSource?: unknown
  }) => Promise<{ sessionId: string }>
  scheduler: { stop(): void }
  /** Every sendMessage argument tuple, in order. */
  sendArgs: unknown[][]
  lastSessionId: () => string | undefined
}

function makeHarness(): Harness {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'poo530-run-ctx-ws-'))
  const workspace = { id: WORKSPACE_ID, name: 'Run Ctx', rootPath: workspaceRoot, createdAt: Date.now() }
  const sm = new SessionManager({ workspace: workspace as never })
  ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
  // The run's send is fire-and-forget for this contract — stub it out so the
  // turn machinery never starts (this file judges the FIRST MESSAGE only).
  const sendArgs: unknown[][] = []
  let lastSessionId: string | undefined
  ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
    async (...args: unknown[]) => {
      sendArgs.push(args)
      lastSessionId = args[0] as string
    }
  ;(sm as unknown as { setupProjectAutomationScheduler(): void }).setupProjectAutomationScheduler()
  const scheduler = (sm as unknown as { projectAutomationScheduler: { deps: { executeRun: Harness['executeRun'] }; stop(): void } }).projectAutomationScheduler
  if (!scheduler) throw new Error('the scheduler was not built')
  return {
    sm,
    workspaceRoot,
    executeRun: scheduler.deps.executeRun,
    scheduler,
    sendArgs,
    lastSessionId: () => lastSessionId,
  }
}

describe('POO-530: a triggered run session receives the trigger source as its first message', () => {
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
        ? { kind: 'enterprise', enterpriseId: 'ent-poo530' }
        : null,
    )
    setProjectContextResolverAdminForTests({
      listProjects: async () => ({
        contractVersion: 'poo205-contract-r1' as never,
        organizationEnterpriseId: 'ent-poo530',
        projects: [
          {
            id: PROJECT_ID,
            organizationEnterpriseId: 'ent-poo530',
            organizationProductSpaceId: SPACE_ID,
            name: 'Project POO530',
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
  })

  afterEach(() => {
    harness.scheduler.stop()
    ;(harness.sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    rmSync(harness.workspaceRoot, { recursive: true, force: true })
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    resetProjectContextResolverForTests()
    resetProductSpaceExecutionRegistryForTests()
  })

  it('with a source, the first message leads with the facts block and ends with the verbatim instruction', async () => {
    const source = makeTriggerSource()
    const { sessionId } = await harness.executeRun({
      automation: { name: '评审摘要', instruction: INSTRUCTION, projectId: PROJECT_ID },
      runId: 'pa-run-ctx-1',
      triggerSource: source,
    })
    expect(harness.lastSessionId()).toBe(sessionId)
    expect(harness.sendArgs).toHaveLength(1)

    // The 2nd sendMessage argument is the run's first message.
    const prompt = harness.sendArgs[0]![1] as string
    expect(typeof prompt).toBe('string')
    // …it OPENS with the trigger-source block…
    expect(prompt.startsWith('[automation-trigger-context]\n')).toBe(true)
    // …names the triggered session and the label that fired…
    expect(prompt).toContain(`编号 ${source.sessionId}`)
    expect(prompt).toContain(`名称「${source.sessionName}」`)
    expect(prompt).toContain('「优先级」取值 3')
    expect(prompt).toContain(`- 这个会话的对话记录文件：${source.sessionFilePath}`)
    // …and closes with the instruction, byte-for-byte.
    expect(prompt.endsWith(INSTRUCTION)).toBe(true)

    // The 5th sendMessage argument keeps the automation invocation source
    // (automation turns never ask structured questions).
    const options = harness.sendArgs[0]![4] as { invocationSource?: string }
    expect(options).toMatchObject({ invocationSource: 'automation' })
  })

  it('without a source, the first message stays the bare instruction', async () => {
    await harness.executeRun({
      automation: { name: '每日整理', instruction: INSTRUCTION, projectId: PROJECT_ID },
      runId: 'pa-run-ctx-2',
    })
    expect(harness.sendArgs).toHaveLength(1)
    expect(harness.sendArgs[0]![1]).toBe(INSTRUCTION)
    const options = harness.sendArgs[0]![4] as { invocationSource?: string }
    expect(options).toMatchObject({ invocationSource: 'automation' })
  })
})
