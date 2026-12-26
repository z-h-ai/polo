import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The refresh enumeration walks the pm project-members service — pinned to
// ONE project (same seams as scheduler-triggers.test.ts). Declared BEFORE the
// SessionManager import so the mock is registered for every importer.
const PROJECT_ID = 'prj_repair'
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: PROJECT_ID }] }),
  pmListArchivedProjects: async () => ({ projects: [] }),
  pmListProductSpacesR3: async () => ({ enterpriseSummaries: [], spaces: { personalProductSpaceId: 'space-personal' } }),
}))

import { SessionManager } from '../../sessions/SessionManager.ts'
import type { ProjectAutomationScheduler } from '../scheduler'
import {
  resetProjectAutomationsAdminForTests,
  setProjectAutomationsAdminForTests,
  type ProjectAutomationsAdmin,
} from '../admin-client'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import { createLabel } from '@polo-ai/shared/labels/crud'
import { loadLabelConfig } from '@polo-ai/shared/labels/storage'
import type { ProjectAutomationWithRecords } from '@polo-ai/shared/admin/project-automations-contract'

/**
 * POO-527 (LEGACY-01): the scheduler's legacy label-name trigger self-heal.
 * The REAL SessionManager repair dep (wired in setupProjectAutomationScheduler)
 * runs against a temp workspace label config and a stubbed admin — so the
 * four plan scenarios assert the whole loop: the scheduler's refresh-time
 * hook, the per-defId attempt ledger (≤3, unresolvable counts, 'repaired'
 * closes it), the admin update and the cache upsert.
 */

const ACCOUNT = 'account-a'
const OTHER = 'account-b'
const SPACE_ID = 'space-ent'
const WORKSPACE_ID = 'ws_repair'
const DEF_ID = '22222222-2222-4222-8222-222222222222'

let configuredId = ''

function makeAutomation(overrides: Partial<ProjectAutomationWithRecords> = {}): ProjectAutomationWithRecords {
  return {
    id: DEF_ID,
    projectId: PROJECT_ID,
    name: '标了已完成就跑',
    kind: 'triggered',
    schedule: null,
    trigger: { event: 'labelAdd', labelId: '已完成' },
    instruction: '把新标的会话整理成周报',
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    createdByAccountId: ACCOUNT,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    recentRecords: [],
    ...overrides,
  } as ProjectAutomationWithRecords
}

type RepairDeps = { deps: { repairTriggerLabelRef?: (def: ProjectAutomationWithRecords) => Promise<'repaired' | 'unresolvable' | 'skipped'> } }
type DefsDeps = { definitions: Map<string, { automation: ProjectAutomationWithRecords }> }

describe('POO-527 scheduler repair: legacy label-name triggers self-heal on refresh', () => {
  let tmpRoot: string
  let sm: SessionManager
  let scheduler: ProjectAutomationScheduler
  let listed: ProjectAutomationWithRecords[]
  let updateCalls: Array<{ projectId: string; automationId: string; input: unknown }>
  let repairCalls: number

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-trigger-repair-'))
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT)
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT)
    // One real Chinese-named label (as the RPC path would have created it).
    createLabel(tmpRoot, { name: '已完成', color: 'foreground/50' })
    configuredId = loadLabelConfig(tmpRoot).labels.find((l) => l.name === '已完成')!.id

    listed = []
    updateCalls = []
    repairCalls = 0
    setProjectAutomationsAdminForTests({
      listProjectAutomations: async () => ({
        contractVersion: 1,
        projectId: PROJECT_ID,
        revision: 'rev',
        automations: listed,
      }),
      updateProjectAutomation: async (projectId: string, automationId: string, input: unknown) => {
        updateCalls.push({ projectId, automationId, input })
        // Server-merge posture: the stored trigger becomes the id-form and
        // the response carries the healed definition back.
        const trigger = (input as { trigger: ProjectAutomationWithRecords['trigger'] }).trigger
        listed = listed.map((a) => (a.id === automationId ? { ...a, trigger } : a))
        return { contractVersion: 1, automation: listed.find((a) => a.id === automationId)! }
      },
    } as unknown as ProjectAutomationsAdmin)

    const workspace = { id: WORKSPACE_ID, name: 'Repair Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    // Production starts the scheduler in initialize(); the harness starts it
    // directly and stops the timers — the fire-and-forget startup refresh
    // runs against the (still empty) listing below, then every refresh the
    // test drives is deterministic.
    ;(sm as unknown as { setupProjectAutomationScheduler(): void }).setupProjectAutomationScheduler()
    scheduler = (sm as unknown as { projectAutomationScheduler: ProjectAutomationScheduler }).projectAutomationScheduler
    scheduler.stop()
    // Observability around the REAL wired dep — the wrapper counts, the
    // implementation underneath stays the production one.
    const deps = (scheduler as unknown as RepairDeps).deps
    const original = deps.repairTriggerLabelRef!
    deps.repairTriggerLabelRef = async (def) => {
      repairCalls++
      return original(def)
    }
  })

  afterEach(() => {
    scheduler?.stop()
    resetProjectAutomationsAdminForTests()
    resetProductSpaceExecutionRegistryForTests()
    setSyncTrustedProductSpaceAccountId(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  const refresh = () => scheduler.refreshDefinitions()
  const cachedTriggerLabelId = () =>
    (scheduler as unknown as DefsDeps).definitions.get(DEF_ID)?.automation.trigger?.labelId

  it('a NAME-stored trigger is rewritten to the label id: admin update called, cache healed, and NOT hit again on later refreshes', async () => {
    listed = [makeAutomation()] // trigger.labelId = '已完成' (the NAME)
    await new Promise((resolve) => setTimeout(resolve, 20)) // startup refresh sees the empty listing
    await refresh()

    // The admin update ran with the RESOLVED id and nothing else.
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]!.projectId).toBe(PROJECT_ID)
    expect(updateCalls[0]!.automationId).toBe(DEF_ID)
    expect(updateCalls[0]!.input).toEqual({ trigger: { event: 'labelAdd', labelId: configuredId } })

    // The healed definition joined the scheduler cache from the response.
    expect(cachedTriggerLabelId()).toBe(configuredId)

    // A repaired def is closed in the ledger: repeated 60 s refreshes do NOT
    // re-hit the repair (and therefore never re-write the admin).
    await refresh()
    await refresh()
    expect(repairCalls).toBe(1)
    expect(updateCalls).toHaveLength(1)
  })

  it('a def whose trigger already stores the configured label id is left alone (zero admin writes)', async () => {
    listed = [makeAutomation({ trigger: { event: 'labelAdd', labelId: configuredId } })]
    await new Promise((resolve) => setTimeout(resolve, 20))
    await refresh()
    await refresh()

    expect(updateCalls).toHaveLength(0)
    // The cache keeps the untouched definition.
    expect(cachedTriggerLabelId()).toBe(configuredId)
    // POO-527 (审查封账): the already-an-id 'skipped' settles the ledger —
    // the FIRST refresh probed once, and from the second refresh on the
    // repair dep is never called again (each probe costs the host a
    // synchronous label-config read).
    expect(repairCalls).toBe(1)
    await refresh()
    expect(repairCalls).toBe(1)
    expect(updateCalls).toHaveLength(0)
  })

  // POO-527 (审查越权写): the self-heal rewrites a trigger through the admin
  // API — creator-scoped exactly like the tick/catchUp paths. A definition
  // another member created is NEVER repaired by this process, not even
  // probed.
  it('another member\'s labelAdd task gets zero repair calls and zero admin writes', async () => {
    listed = [makeAutomation({ createdByAccountId: OTHER })] // trigger.labelId = '已完成' (the NAME)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await refresh()
    await refresh()
    await refresh()

    expect(repairCalls).toBe(0)
    expect(updateCalls).toHaveLength(0)
    // The other member's stored ref stays untouched (no silent rewrite).
    expect(cachedTriggerLabelId()).toBe('已完成')
  })

  it('an unresolvable name (label gone) writes NOTHING and the attempts cap at 3 per process', async () => {
    listed = [makeAutomation({ trigger: { event: 'labelAdd', labelId: '消失的标签' } })]
    await new Promise((resolve) => setTimeout(resolve, 20))

    await refresh() // attempt 1
    await refresh() // attempt 2
    await refresh() // attempt 3
    expect(updateCalls).toHaveLength(0)
    expect(repairCalls).toBe(3)

    await refresh() // attempt 4 — past the cap, never probed again
    expect(repairCalls).toBe(3)
    expect(updateCalls).toHaveLength(0)
    // The dead definition stays as stored (no silent rewrite).
    expect(cachedTriggerLabelId()).toBe('消失的标签')
  })
})
