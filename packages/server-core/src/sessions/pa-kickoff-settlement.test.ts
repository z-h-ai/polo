import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import type { ProjectAutomationRunOutcome } from '../project-automations/scheduler'
import {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
} from '../project-members/project-context-resolver'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'

/**
 * POO-503 (审查 M5): the kickoff branch's settlement contract.
 * - executePromptAutomation returns once the run session EXISTS — the send
 *   keeps going on its own;
 * - a rejected send settles the run failed (pre-existing behavior, kept);
 * - a turn that ends WITHOUT reaching the settlement hook (user stop,
 *   complete-with-no-new-final-message, session deleted before the send) is
 *   caught by the kickoff fallback: pending → skipped (user stop) / failed
 *   (everything else), idempotent against the normal settlement.
 */

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_kickoff'

type ManagedRecord = ReturnType<typeof createManagedSession>

interface SettlementCall {
  runId: string
  outcome: ProjectAutomationRunOutcome
}

/** The stubbed scheduler the SessionManager reports into. `pending` mirrors
 * the real scheduler's idempotency (a settlement deletes its runId first). */
function makeStubScheduler(initialPending: string[]): {
  scheduler: Record<string, unknown>
  settlements: SettlementCall[]
  pending: Set<string>
} {
  const settlements: SettlementCall[] = []
  const pending = new Set<string>(initialPending)
  const scheduler: Record<string, unknown> = {
    isRunPending: (runId: string) => pending.has(runId),
    onRunSettled: async (runId: string, outcome: ProjectAutomationRunOutcome) => {
      // Idempotency FIRST (the real hook deletes the pending entry
      // synchronously before any await).
      pending.delete(runId)
      settlements.push({ runId, outcome })
    },
    refreshDefinitions: async () => {},
  }
  return { scheduler, settlements, pending }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('POO-503 kickoff settlement contract', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let stub: ReturnType<typeof makeStubScheduler>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-kickoff-'))
    resetProductSpaceExecutionRegistryForTests()
    resetProjectContextResolverForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpaceAccount(accountA)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setProjectContextResolverSpaceReaderForTests(
      (id, spaceId) => id === accountA && spaceId === enterpriseSpaceId
        ? { kind: 'enterprise', enterpriseId: 'ent-c6' }
        : null,
    )
    setProjectContextResolverAdminForTests({
      listProjects: async (organizationEnterpriseId: string) => ({
        contractVersion: 'poo205-contract-r1' as never,
        organizationEnterpriseId,
        projects: [
          {
            id: 'proj-a',
            organizationEnterpriseId: 'ent-c6',
            organizationProductSpaceId: enterpriseSpaceId,
            name: 'Project A',
            createdByAccountId: 'owner-1',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            myRole: 'member',
            memberCount: 2,
          },
        ],
      }),
    } as never)
    workspace = { id: workspaceId, name: 'Kickoff Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    stub = makeStubScheduler([])
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = stub.scheduler
  })

  afterEach(() => {
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProjectContextResolverForTests()
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function createdManaged(id: string): ManagedRecord {
    return (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(id)!
  }

  const kickoff = (automationRunId: string) => sm.executePromptAutomation({
    workspaceId,
    workspaceRootPath: tmpRoot,
    prompt: 'make the weekly report',
    automationName: 'weekly report',
    projectId: 'proj-a',
    automationRunId,
    permissionMode: 'safe',
    kickoff: true,
  } as never)

  it('kickoff returns once the run session EXISTS — the send still running does not block it', async () => {
    let releaseSend!: () => void
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve })
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async () => { await sendGate }

    stub.pending.add('pa-run-gate')
    const started = kickoff('pa-run-gate')
    const sessionId = (await Promise.race([
      started.then((r) => r.sessionId),
      wait(500).then(() => { throw new Error('kickoff waited for the whole turn') }),
    ]))
    expect(sessionId).toBeTruthy()
    expect(createdManaged(sessionId).hidden).toBe(true)
    // Nothing settled while the send is in flight.
    expect(stub.settlements).toHaveLength(0)
    releaseSend()
    await wait(10)
    // The fallback DID fire once the send resolved with the run still pending:
    // not a user stop (no processing ever started) → failed.
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-gate',
      outcome: { status: 'failed', reason: '这次运行没有跑完（没有留下结果）' },
    })
  })

  it('a rejected send settles the run failed (pre-existing behavior kept)', async () => {
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async () => { throw new Error('THINKING_LEVEL_NOT_ALLOWED: rejected by policy') }

    stub.pending.add('pa-run-rej')
    const { sessionId } = await kickoff('pa-run-rej')
    expect(sessionId).toBeTruthy()
    await wait(10)
    // The rejection path settles; the fallback (running after it) is a no-op.
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-rej',
      outcome: { status: 'failed', reason: 'THINKING_LEVEL_NOT_ALLOWED: rejected by policy' },
    })
    expect(stub.pending.has('pa-run-rej')).toBe(false)
  })

  it('a turn that ended without settlement + user stop → skipped (no failure)', async () => {
    let releaseSend!: () => void
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve })
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async (sessionId: unknown) => {
        // The user stopped: the settlement captured stopRequested=true into
        // lastTurnUserStopped (the send's own settlement hook is stubbed out
        // here, so the field is set the way onProcessingStopped leaves it).
        const managed = (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(sessionId as string)
        if (managed) managed.lastTurnUserStopped = true
        await sendGate
      }

    stub.pending.add('pa-run-stop')
    const { sessionId } = await kickoff('pa-run-stop')
    expect(createdManaged(sessionId).lastTurnUserStopped).toBe(true)
    releaseSend()
    await wait(10)
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-stop',
      outcome: { status: 'skipped', reason: '这次运行被手动停止' },
    })
    expect(stub.pending.has('pa-run-stop')).toBe(false)
  })

  it('a turn that ended without settlement (no user stop) → failed with the honest reason', async () => {
    // sendMessage resolves WITHOUT settling the run (e.g. the session was
    // deleted before the send began) — exactly the leak the review flagged.
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async () => {}

    stub.pending.add('pa-run-silent')
    await kickoff('pa-run-silent')
    await wait(10)
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-silent',
      outcome: { status: 'failed', reason: '这次运行没有跑完（没有留下结果）' },
    })
  })

  it('no double settlement: a run the normal hook already settled is left alone by the fallback', async () => {
    // The send resolves and the NORMAL settlement hook has already removed
    // the pending entry (settled done) — the fallback must not write again.
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async (sessionId: unknown) => {
        stub.pending.delete('pa-run-done')
        void sessionId
      }

    stub.pending.add('pa-run-done')
    await kickoff('pa-run-done')
    await wait(10)
    expect(stub.settlements).toHaveLength(0)
  })
})
