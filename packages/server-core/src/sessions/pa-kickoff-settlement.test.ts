// Hermetic config root FIRST: CONFIG_DIR is captured at module load, and the
// machine's real ~/.polo-ai (admin-managed default connection) must not leak
// into this fixture — see ./__tests__/hermetic-config-root.ts.
import './__tests__/hermetic-config-root.ts'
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

  /** The real-chain send shape: a live turn the stop can cancel; the send's
   * exit reaches the SAME settlement hook the production chat loop calls
   * (cancelProcessing → generator drain → onProcessingStopped). */
  function installLiveTurnSend(): void {
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async (sessionId: unknown) => {
        const managed = (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(sessionId as string)
        if (!managed) return
        ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
        ;(managed as unknown as { agent: unknown }).agent = { forceAbort: () => {} }
        // The turn drains shortly after the stop request (the real abort
        // pulls the generator to its exit).
        const startedAt = Date.now()
        while (!(managed as unknown as { stopRequested?: boolean }).stopRequested && Date.now() - startedAt < 2_000) {
          await wait(5)
        }
        await (sm as unknown as {
          onProcessingStopped(sessionId: string, reason: 'complete' | 'interrupted' | 'error' | 'timeout'): Promise<void>
        }).onProcessingStopped(sessionId as string, 'interrupted')
      }
  }

  it('A2-a: a USER stop (cancelProcessing silent=false) through the REAL cancel chain settles skipped', async () => {
    installLiveTurnSend()

    stub.pending.add('pa-run-stop')
    const { sessionId } = await kickoff('pa-run-stop')
    expect(createdManaged(sessionId).isProcessing).toBe(true)
    // The RPC STOP shape: NOT silent — only this counts as a manual stop.
    await sm.cancelProcessing(sessionId, false)
    await wait(20)
    expect(createdManaged(sessionId).lastTurnUserStopped).toBe(true)
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-stop',
      outcome: { status: 'skipped', reason: '这次运行被手动停止', sessionId },
    })
    expect(stub.pending.has('pa-run-stop')).toBe(false)
  })

  it('A2-b: the no-motion SILENT cancel + replay is NOT a manual stop — the first stop does not settle and the replay settles ok with the real result', async () => {
    let sendCall = 0
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async (sessionId: unknown) => {
        sendCall += 1
        const managed = (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(sessionId as string)!
        ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
        ;(managed as unknown as { agent: unknown }).agent = { forceAbort: () => {} }
        if (sendCall === 1) {
          // Turn 1 wedges and exits when the (silent) stop request lands.
          const startedAt = Date.now()
          while (!(managed as unknown as { stopRequested?: boolean }).stopRequested && Date.now() - startedAt < 2_000) {
            await wait(5)
          }
          await (sm as unknown as {
            onProcessingStopped(sessionId: string, reason: 'complete' | 'interrupted' | 'error' | 'timeout'): Promise<void>
          }).onProcessingStopped(sessionId as string, 'interrupted')
          return
        }
        // Turn 2 (the replay) runs the SAME work to completion.
        ;(managed.messages as unknown as Array<Record<string, unknown>>).push({
          id: `assistant-final-${sendCall}`,
          role: 'assistant',
          content: '重放跑完的真实终稿',
          timestamp: Date.now(),
        })
        await (sm as unknown as {
          onProcessingStopped(sessionId: string, reason: 'complete' | 'interrupted' | 'error' | 'timeout'): Promise<void>
        }).onProcessingStopped(sessionId as string, 'complete')
      }

    stub.pending.add('pa-run-replay')
    const { sessionId } = await kickoff('pa-run-replay')
    // The no-motion watchdog's exact call: silent, queue-preserving…
    await sm.cancelProcessing(sessionId, true, { preserveQueuedMessages: true, restoreWasInterrupted: true })
    // …then the SAME message is unshifted at the queue FRONT for the replay.
    ;(createdManaged(sessionId) as unknown as { messageQueue: Array<{ message: string; source?: string }> }).messageQueue.unshift({
      message: 'make the weekly report',
      source: 'no-motion-resend',
    })
    // Turn 1 exits → step 5 replays the entry → turn 2 completes and settles.
    await wait(40)
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-replay',
      outcome: { status: 'ok', finalText: '重放跑完的真实终稿', sessionId },
    })
    // NOT a skipped/failure row with a stop reason.
    expect(stub.settlements[0]!.outcome.reason).toBeUndefined()
    expect(stub.pending.has('pa-run-replay')).toBe(false)
  })

  it('A2-c: cancelAllProcessing (silent) is not a manual stop — the run settles failed, not skipped', async () => {
    installLiveTurnSend()

    stub.pending.add('pa-run-all')
    const { sessionId } = await kickoff('pa-run-all')
    await wait(20)
    await sm.cancelAllProcessing()
    await wait(20)
    expect(createdManaged(sessionId).lastTurnUserStopped).toBe(false)
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-all',
      outcome: { status: 'failed', reason: '这次运行没有跑完（没有留下结果）' },
    })
  })

  it('A2-d: a turn that ends without settlement and WITHOUT a user stop settles failed through the turn-end fallback', async () => {
    // complete-with-no-new-final-message: the send "finished" but the
    // settlement hook saw neither turnDone nor turnFailed — the leak the M5
    // review flagged, now owned by the turn-end fallback.
    ;(sm as unknown as { sendMessage: (...args: unknown[]) => Promise<void> }).sendMessage =
      async (sessionId: unknown) => {
        const managed = (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(sessionId as string)
        if (!managed) return
        ;(managed as unknown as { isProcessing: boolean }).isProcessing = true
        ;(managed as unknown as { agent: unknown }).agent = { forceAbort: () => {} }
        await wait(15)
        await (sm as unknown as {
          onProcessingStopped(sessionId: string, reason: 'complete' | 'interrupted' | 'error' | 'timeout'): Promise<void>
        }).onProcessingStopped(sessionId as string, 'complete')
      }

    stub.pending.add('pa-run-nostop')
    const { sessionId } = await kickoff('pa-run-nostop')
    void sessionId
    await wait(30)
    expect(stub.settlements).toHaveLength(1)
    expect(stub.settlements[0]).toMatchObject({
      runId: 'pa-run-nostop',
      outcome: { status: 'failed', reason: '这次运行没有跑完（没有留下结果）' },
    })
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
