import { describe, expect, it, mock } from 'bun:test'

/**
 * POO-537 (HOME5-A-11, A2-b) — the scheduler's project enumeration merges
 * 「默认列表 + 已归档列表」: an archived project's automations keep running
 * after the archive (归档后照常运行), and a project listed by BOTH
 * partitions (a race between an archive write and the sweep) appears ONCE.
 *
 * Same seams as the sibling scheduler tests: pin the pm project service
 * module. The archived read's per-space try/catch is the documented legacy
 * transition — a backend without the slice contributes nothing and must NOT
 * fail the enumeration.
 */

const calls: { defaultLists: number; archivedLists: number } = { defaultLists: 0, archivedLists: 0 }
let archivedIds: string[] = []
let archivedThrows = false

mock.module('../../project-members/service', () => ({
  pmListProjects: async () => {
    calls.defaultLists += 1
    return { projects: [{ id: 'prj_default' }, { id: 'prj_both' }] }
  },
  pmListArchivedProjects: async () => {
    calls.archivedLists += 1
    if (archivedThrows) throw new Error('legacy backend: not_found')
    return { projects: archivedIds.map(id => ({ id })) }
  },
  pmListProductSpacesR3: async () => ({
    enterpriseSummaries: [],
    spaces: { personalProductSpaceId: 'space-personal' },
  }),
}))

import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'
import { ProjectAutomationScheduler, type ProjectAutomationSchedulerDeps } from '../scheduler'

const ACCOUNT = 'acc-archive-merge'

setRuntimeActiveProductSpace('space-personal', 'personal')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

function deps(): ProjectAutomationSchedulerDeps {
  return {
    getAdmin: () => {
      throw new Error('not used in this test')
    },
    getAccountId: () => ACCOUNT,
    getDevice: () => 'test-device',
    executeRun: async () => ({ sessionId: 's' }),
    getSessionContext: () => null,
    notifyAutomationEvent: () => {},
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  }
}

describe('listAccountProjectIds — 默认列表 + 已归档列表 合并（HOME5-A-11 / A2-b）', () => {
  it('merges the archived partition into the enumeration and dedupes the overlap', async () => {
    archivedIds = ['prj_archived_1', 'prj_both']
    archivedThrows = false
    calls.defaultLists = 0
    calls.archivedLists = 0
    const scheduler = new ProjectAutomationScheduler(deps())
    const ids = await scheduler.listAccountProjectIds()
    // 默认列表 2 rows + archived 2 rows, with prj_both appearing ONCE.
    expect(ids).toEqual(['prj_default', 'prj_both', 'prj_archived_1'])
    // Both partitions were read (the personal branch covers this fixture —
    // no enterprise summaries configured).
    expect(calls.archivedLists).toBeGreaterThanOrEqual(1)
  })

  it('a legacy backend whose archived read fails keeps the DEFAULT enumeration (transition behavior)', async () => {
    archivedIds = []
    archivedThrows = true
    const scheduler = new ProjectAutomationScheduler(deps())
    const ids = await scheduler.listAccountProjectIds()
    expect(ids).toEqual(['prj_default', 'prj_both'])
  })

  it('an EMPTY archived partition changes nothing', async () => {
    archivedIds = []
    archivedThrows = false
    const scheduler = new ProjectAutomationScheduler(deps())
    const ids = await scheduler.listAccountProjectIds()
    expect(ids).toEqual(['prj_default', 'prj_both'])
  })
})
