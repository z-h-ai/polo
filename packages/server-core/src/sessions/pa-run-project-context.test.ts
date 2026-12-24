import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import { getSessionFilePath, writeSessionJsonl } from '@polo-ai/shared/sessions'
import {
  computeProjectContextEligibility,
  createManagedSession,
  SessionManager,
} from './SessionManager.ts'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../runtime/product-space-executions'

/**
 * POO-504 C2 — the PROJECT CONTEXT tools become visible to a project
 * automation RUN session (「读资料 → 写周报 → 存进项目」), while every other
 * unattended shape stays fail-closed:
 *
 * - the per-turn verdict `computeProjectContextEligibility` gains one input
 *   (projectAutomationRun): TRUE skips ONLY the desktop/hidden/mini half —
 *   the space-binding half (session space == the currently COMMITTED space)
 *   must still hold;
 * - a real run turn (invocationSource 'automation', hidden session bound to
 *   the committed space's project) arms allowProjectContext and NOTHING else
 *   interactive: request_user_input / render_ui stay closed, and the 交办
 *   facade (getProjectAutomationsFn) is still absent for a session the
 *   automation initiated;
 * - legacy workspace automation turns, messaging/headless/internal turns and
 *   every unbound/mismatched-space session stay closed.
 */

const ACCOUNT_ID = 'account-pc'
const SPACE_ID = 'space-pc'
const OTHER_SPACE_ID = 'space-pc-other'
const PROJECT_ID = 'prj-pc'
const WORKSPACE_ID = 'ws_pc'

type ManagedRecord = ReturnType<typeof createManagedSession>

describe('POO-504 C2: computeProjectContextEligibility — the run-session bypass (pure matrix)', () => {
  const compute = (
    invocationSource: 'desktop' | 'messaging' | 'automation' | 'headless' | 'internal' | undefined,
    hidden: boolean | undefined,
    isMini: boolean | undefined,
    origin: undefined,
    sessionSpace: string | null | undefined,
    activeSpace: string | null | undefined,
    projectAutomationRun: boolean | undefined,
  ) => computeProjectContextEligibility(invocationSource, hidden, isMini, origin, sessionSpace, activeSpace, projectAutomationRun)

  it('a RUN session in the committed space is visible even though the turn is automation + hidden', () => {
    expect(compute('automation', true, false, undefined, SPACE_ID, SPACE_ID, true)).toBe(true)
  })

  it('the space-binding half still fails closed: unbound, mismatched, and no committed space', () => {
    expect(compute('automation', true, false, undefined, null, SPACE_ID, true)).toBe(false)
    expect(compute('automation', true, false, undefined, OTHER_SPACE_ID, SPACE_ID, true)).toBe(false)
    expect(compute('automation', true, false, undefined, SPACE_ID, null, true)).toBe(false)
  })

  it('every non-run shape stays closed (legacy automation, messaging, headless, hidden internal, mini)', () => {
    // Legacy workspace automation / spawned turns: not a run session.
    expect(compute('automation', false, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    expect(compute('automation', true, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    // Messaging / headless / internal turns.
    expect(compute('messaging', false, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    expect(compute('headless', true, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    expect(compute('internal', true, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    // A hidden non-mini desktop turn (no run flag) stays closed.
    expect(compute('desktop', true, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    expect(compute('desktop', false, true, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
    expect(compute(undefined, true, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(false)
  })

  it('the ordinary desktop turn in the committed space is unchanged (visible)', () => {
    expect(compute('desktop', false, false, undefined, SPACE_ID, SPACE_ID, false)).toBe(true)
    expect(compute('desktop', false, false, undefined, SPACE_ID, SPACE_ID, undefined)).toBe(true)
  })
})

describe('POO-504 C2: a real run turn sees the project tools (closest-to-real-turn)', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  const seededSessionIds = new Set<string>()

  interface CapturedFlags {
    allowProjectContext?: boolean
    allowRequestUserInput?: boolean
    allowRenderUi?: boolean
    allowFileEditAt?: boolean
  }
  const captured: CapturedFlags = {}

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-run-pc-'))
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    workspace = { id: WORKSPACE_ID, name: 'PC Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    sm.setEventSink((() => {}) as never)
    for (const key of Object.keys(captured) as Array<keyof CapturedFlags>) delete captured[key]
    // A Proxy agent: every method call is a no-op (the turn ends when its
    // empty chat iterator drains), and the capability-flag WRITES the
    // per-turn eligibility block performs are captured for the assertions.
    ;(sm as unknown as { getOrCreateAgent: (m: unknown) => Promise<unknown> }).getOrCreateAgent =
      async () => new Proxy({}, {
        get: (_target, prop) => {
          if (prop === 'chat') return async function* () {}
          if (prop === 'supportsBranching') return false
          if (prop === 'then') return undefined
          return (..._args: unknown[]) => undefined
        },
        set: (_target, prop, value) => {
          if (prop === 'allowProjectContext' || prop === 'allowRequestUserInput'
            || prop === 'allowRenderUi' || prop === 'allowFileEditAt') {
            captured[prop] = value as boolean
          }
          return true
        },
      })
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    for (const id of seededSessionIds) {
      const path = getSessionFilePath(tmpRoot, id)
      if (existsSync(path)) rmSync(dirname(path), { recursive: true, force: true })
    }
    seededSessionIds.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function seedSession(
    id: string,
    shape: 'run' | 'legacy-automation' | 'ordinary',
    spaceId: string = SPACE_ID,
  ): ManagedRecord {
    const filePath = getSessionFilePath(tmpRoot, id)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id,
      workspaceRootPath: tmpRoot,
      name: id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id, createdAt: stored.createdAt } as never,
      workspace as never,
      {
        productSpaceId: spaceId,
        accountId: ACCOUNT_ID,
        projectId: PROJECT_ID,
        messagesLoaded: true,
        messages: [] as never,
      },
    )
    // The run-session shape: hidden + the automation-run origin (same fields
    // executePromptAutomation stamps for a scheduler run).
    if (shape === 'run') {
      ;(managed as unknown as { hidden: boolean }).hidden = true
      ;(managed as unknown as { triggeredBy: Record<string, unknown> }).triggeredBy = {
        automationName: '经营周报',
        timestamp: Date.now(),
        automationRunId: `pa-run-${id}`,
      }
    } else if (shape === 'legacy-automation') {
      ;(managed as unknown as { triggeredBy: Record<string, unknown> }).triggeredBy = {
        automationName: '旧版任务',
        timestamp: Date.now(),
      }
    }
    ;(managed as unknown as { messageQueue: unknown[] }).messageQueue = []
    ;(managed as unknown as { processingGeneration: number }).processingGeneration = 1
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set(id, managed)
    seededSessionIds.add(id)
    return managed
  }

  const send = (id: string) => sm
    .sendMessage(id, '把项目资料里的上周数据整理成周报存回项目', undefined, undefined, { invocationSource: 'automation' })
    .catch(() => { /* the Proxy agent's empty turn ends the send normally */ })

  it('a RUN session turn arms allowProjectContext — and NOTHING interactive with it', async () => {
    seedSession('pc-run-1', 'run')
    await send('pc-run-1')
    expect(captured.allowProjectContext).toBe(true)
    // The unattended surfaces stay closed on the SAME turn.
    expect(captured.allowRequestUserInput).toBe(false)
    expect(captured.allowRenderUi).toBe(false)
    expect(captured.allowFileEditAt).toBe(false)
  })

  it('a legacy workspace automation turn (no run id) stays closed', async () => {
    seedSession('pc-legacy-2', 'legacy-automation')
    await send('pc-legacy-2')
    expect(captured.allowProjectContext).toBe(false)
    expect(captured.allowRequestUserInput).toBe(false)
  })

  it('a run session bound to a DIFFERENT space than the committed one never arms anything', async () => {
    // The send-path scope fence refuses the turn before the eligibility block
    // runs (a foreign-space session cannot even start a turn here), so the
    // pin is: NO capability flag was armed at all (fail closed, both halves).
    seedSession('pc-mismatch-3', 'run', OTHER_SPACE_ID)
    await send('pc-mismatch-3')
    expect(captured.allowProjectContext).toBeUndefined()
    expect(captured.allowRequestUserInput).toBeUndefined()
  })

  it('the 交办 facade is still absent for the run session (automations_* stay invisible)', () => {
    const managed = seedSession('pc-run-4', 'run')
    const callbacks = (sm as unknown as {
      buildManagedSessionToolCallbacks(m: ManagedRecord): Record<string, unknown>
    }).buildManagedSessionToolCallbacks(managed)
    expect(callbacks.getProjectAutomationsFn).toBeUndefined()
  })

  it('the 交办 facade exists for an ordinary project conversation (unchanged)', () => {
    const managed = seedSession('pc-ordinary-5', 'ordinary')
    const callbacks = (sm as unknown as {
      buildManagedSessionToolCallbacks(m: ManagedRecord): Record<string, unknown>
    }).buildManagedSessionToolCallbacks(managed)
    expect(typeof callbacks.getProjectAutomationsFn).toBe('function')
  })
})
