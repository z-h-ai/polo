import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import { createManagedSession, SessionManager, setSessionRuntimeHooks, type ProjectAutomationNotificationEvent } from './SessionManager.ts'

/**
 * POO-504 C3 — 卡在授权请求时如实相告:
 *
 * - a PROJECT automation RUN session (hidden; `triggeredBy.automationRunId`)
 *   that hits a tool permission request fires EXACTLY ONE `waiting`
 *   automation event (the task-named bell 「等你处理」) — a second request
 *   inside the SAME run stays silent, and the event only fires while the run
 *   is still in flight (the scheduler owns pending-run truth);
 * - ordinary and legacy-automation sessions never fire it;
 * - the watchdog's timeout reason rides the `describeRunBlock` seam the
 *   SessionManager wires into the scheduler: a run holding an unanswered
 *   permission request settles with 「停在需要你确认的一步…」, anything else
 *   keeps 「运行超时未结束」.
 */

const SPACE = 'space-pa-wait'
const ACCOUNT_A = 'acc-pa-wait'
const WS_ID = 'ws_pa_wait'
const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_ID = 'prj_pa_wait'

type ManagedRecord = ReturnType<typeof createManagedSession>
const sessionsOf = (sm: SessionManager) =>
  (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions

describe('POO-504 C3: a run session stuck on an authorization tells the user once', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let automationEvents: ProjectAutomationNotificationEvent[]
  /** The scheduler stub's in-flight runs (runId → identity). */
  let pendingRuns: Map<string, { automationId: string; projectId: string }>

  const seed = (input: {
    id: string
    shape: 'run' | 'legacy-automation' | 'ordinary'
  }): ManagedRecord => {
    const stored = {
      id: input.id,
      workspaceRootPath: workspace.rootPath,
      name: input.id,
      productSpaceId: SPACE,
      accountId: ACCOUNT_A,
      projectId: PROJECT_ID,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    } as unknown as StoredSession
    const managed = createManagedSession(stored as never, workspace as never, { messagesLoaded: true })
    if (input.shape === 'run') {
      managed.hidden = true
      ;(managed as unknown as { triggeredBy: Record<string, unknown> }).triggeredBy = {
        automationName: '经营周报',
        timestamp: Date.now(),
        automationRunId: `pa-run-${input.id}`,
      }
    } else if (input.shape === 'legacy-automation') {
      ;(managed as unknown as { triggeredBy: Record<string, unknown> }).triggeredBy = {
        automationName: '旧版任务',
        timestamp: Date.now(),
      }
    }
    sessionsOf(sm).set(input.id, managed)
    return managed
  }

  const permissionRequest = (
    managed: ManagedRecord,
    requestId: string,
  ) => (sm as unknown as {
    handleAgentPermissionRequest(m: ManagedRecord, request: Record<string, unknown>): void
  }).handleAgentPermissionRequest(managed, {
    requestId,
    toolName: 'Bash',
    command: 'python report.py',
    description: '跑一次周报脚本',
    type: 'bash',
  })

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-waiting-'))
    workspace = { id: WS_ID, name: 'PA Waiting', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    pendingRuns = new Map()
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = {
      isRunPending: (runId: string) => pendingRuns.has(runId),
      getPendingRun: (runId: string) => pendingRuns.get(runId) ?? null,
      refreshDefinitions: async () => {},
    }
    automationEvents = []
    setSessionRuntimeHooks({
      updateBadgeCount: () => {},
      onAutomationEvent: (event) => automationEvents.push(event),
    })
  })

  afterEach(() => {
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
    setSessionRuntimeHooks({ updateBadgeCount: () => {}, onAutomationEvent: () => {}, onReminderEvent: () => {} })
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('a run session permission request fires exactly ONE waiting event with the run identity', () => {
    const managed = seed({ id: 'wa-run-1', shape: 'run' })
    pendingRuns.set('pa-run-wa-run-1', { automationId: AUTOMATION_ID, projectId: PROJECT_ID })

    permissionRequest(managed, 'req-1')

    expect(automationEvents).toHaveLength(1)
    expect(automationEvents[0]).toMatchObject({
      kind: 'waiting',
      automationId: AUTOMATION_ID,
      automationName: '经营周报',
      projectId: PROJECT_ID,
      sessionId: managed.id,
      workspaceId: WS_ID,
    })

    // A SECOND request inside the same run stays silent (one bell per run).
    permissionRequest(managed, 'req-2')
    expect(automationEvents).toHaveLength(1)
  })

  it('an ordinary (non-automation) session never fires the waiting event', () => {
    const managed = seed({ id: 'wa-plain-2', shape: 'ordinary' })
    permissionRequest(managed, 'req-plain')
    expect(automationEvents).toHaveLength(0)
  })

  it('a LEGACY automation session (triggeredBy without the run id) never fires it', () => {
    const managed = seed({ id: 'wa-legacy-3', shape: 'legacy-automation' })
    permissionRequest(managed, 'req-legacy')
    expect(automationEvents).toHaveLength(0)
  })

  it('a run that already SETTLED (scheduler no longer pending) never fires it', () => {
    const managed = seed({ id: 'wa-settled-4', shape: 'run' })
    // The run id is NOT in the scheduler's pending map — the run is over.
    permissionRequest(managed, 'req-settled')
    expect(automationEvents).toHaveLength(0)
  })
})

describe('POO-504 C3: the describeRunBlock seam is wired by the SessionManager (real scheduler)', () => {
  let tmpRoot: string
  let sm: SessionManager

  const pendingPermissionMap = () => (sm as unknown as {
    pendingPermissionRequests: Map<string, { sessionId: string }>
  }).pendingPermissionRequests

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-waiting-wire-'))
    const workspace = { id: WS_ID, name: 'PA Waiting Wire', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    // The REAL scheduler wiring (setupProjectAutomationScheduler) — this pins
    // the dep hand-off, not a stub.
    ;(sm as unknown as { setupProjectAutomationScheduler(): void }).setupProjectAutomationScheduler()
  })

  afterEach(() => {
    const scheduler = (sm as unknown as { projectAutomationScheduler: { stop(): void } | null }).projectAutomationScheduler
    scheduler?.stop()
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('names the permission block, and only for the blocked session', () => {
    const deps = (sm as unknown as { projectAutomationScheduler: { deps: Record<string, unknown> } }).projectAutomationScheduler.deps
    const describeRunBlock = deps.describeRunBlock as ((sessionId: string) => string | undefined) | undefined
    expect(typeof describeRunBlock).toBe('function')

    // Nothing pending → not blocked.
    expect(describeRunBlock!('sess-x')).toBeUndefined()

    // A pending permission request on THAT session → the honest sentence.
    pendingPermissionMap().set('wd-req-1', { sessionId: 'sess-blocked' })
    expect(describeRunBlock!('sess-blocked')).toBe('这次运行停在需要你确认的一步，一直没人处理')
    // Another session's pending request is not THIS session's block.
    expect(describeRunBlock!('sess-other')).toBeUndefined()
  })
})
