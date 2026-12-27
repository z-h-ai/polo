import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { HOME_TAB_ID, POLO_TAB_ID, projectTabId, type TabInstance } from '../../../../shared/tab-browser-types'
import { setupI18n } from '@polo-ai/shared/i18n'

/**
 * POO-205 C9 (R12): project-tab RECONCILIATION.
 *
 * The pure resolver answers WHICH open project tabs a successful directory
 * read closes and how each close is announced. The reactor performs the
 * closes against the real tab atoms (a vanilla jotai store) — an ACTIVE
 * project tab lands Home through closeTabAtom's own rule; the project's
 * stored last-selected session is cleaned up with it. The coded
 * `prj_not_found` entry (C7a's CREATE/SEND refusal) rides the SAME closing
 * move; every other code touches nothing.
 *
 * No mock.module here — bun's module mocks leak across test FILES in one
 * process (a later file importing the shared i18n entry sees the mock and
 * loses `setupI18n`). The real i18n initializes synchronously and sonner's
 * toast object takes an inline capture spy instead.
 */

setupI18n()

// The reactor announces closes through sonner — capture at the toast object
// itself (no module mock).
const toastErrors: string[] = []
function captureToastErrors(): void {
  (toast as unknown as { error: (message: string) => void }).error = (message) => {
    toastErrors.push(message)
  }
}
import { toast } from 'sonner'

// The last-selected cleanup rides localStorage — an in-memory surface. When
// another test file in the same process already registered happy-dom's
// (readonly-slot) localStorage, keep using IT through the same helper — the
// assignment to globalThis would throw. A separate backing map keeps the
// assertions hermetic either way.
const localStorageMap = new Map<string, string>()
const inMemoryStorage = {
  getItem: (key: string) => localStorageMap.get(key) ?? null,
  setItem: (key: string, value: string) => { localStorageMap.set(key, value) },
  removeItem: (key: string) => { localStorageMap.delete(key) },
}
const storageSlot = globalThis as unknown as { localStorage?: typeof inMemoryStorage }
if (!storageSlot.localStorage) storageSlot.localStorage = inMemoryStorage
const ls = (): typeof inMemoryStorage => storageSlot.localStorage ?? inMemoryStorage
const usedKeys = new Set<string>()
const lsSet = (key: string, value: string): void => {
  usedKeys.add(key)
  ls().setItem(key, value)
}
const lsHas = (key: string): boolean => ls().getItem(key) !== null
const lsGetRaw = (key: string): string | null => ls().getItem(key)

const { createStore } = await import('jotai/vanilla')
const { openTabsAtom, activeTabIdAtom } = await import('@/atoms/tab-browser')
const {
  PROJECT_TAB_REMOVAL_TOAST_KEY,
  closeProjectTabForLostProject,
  handleCodedProjectLoss,
  reconcileOpenProjectTabs,
  reconcileProjectTabRemovals,
} = await import('../reconcile')
const {
  getLastActiveProjectFor,
  setActiveProject,
  subscribeProjectDirectory,
  __resetLastActiveProjectForTests,
} = await import('../projects-bus')

function projectTab(projectId: string, name = `项目 ${projectId}`): TabInstance {
  return {
    id: projectTabId(projectId),
    appId: projectTabId(projectId),
    type: 'project',
    title: name,
    project: {
      projectId,
      name,
      organizationEnterpriseId: 'ent-1',
      organizationProductSpaceId: 'space-1',
      myRole: 'member',
    },
  }
}

function webappTab(id: string): TabInstance {
  return { id, appId: `app-${id}`, type: 'webapp', title: id, url: 'https://example.com', isLoading: false }
}

const POLO_TAB_FIXTURE: TabInstance = {
  id: POLO_TAB_ID,
  appId: POLO_TAB_ID,
  type: 'polo',
  title: 'Polo AI',
}

beforeEach(() => {
  toastErrors.length = 0
  for (const key of usedKeys) ls().removeItem(key)
  usedKeys.clear()
  captureToastErrors()
})
afterEach(() => {
  delete (toast as unknown as { error?: unknown }).error
  // POO-562 S1 (复查): the bus memory is module-level and shared by every
  // test file in this process — reset both slots the S1 tests wrote.
  setActiveProject(null)
  __resetLastActiveProjectForTests()
})

describe('reconcileProjectTabRemovals (pure)', () => {
  it('closes every open project tab the visible list no longer carries, with the tab-title toast', () => {
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [{ id: 'kept' }],
      openTabs: [POLO_TAB_FIXTURE, projectTab('kept'), projectTab('lost-1', '被移除的项目'), webappTab('w1')],
    })
    expect(removals).toEqual([
      {
        projectId: 'lost-1',
        tabTitle: '被移除的项目',
        toast: { key: PROJECT_TAB_REMOVAL_TOAST_KEY, values: { name: '被移除的项目' } },
      },
    ])
    expect(PROJECT_TAB_REMOVAL_TOAST_KEY).toBe('home.projects.noLongerMember')
  })

  it('closes SEVERAL lost project tabs, one removal each', () => {
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [],
      openTabs: [projectTab('a', 'A'), projectTab('b', 'B'), projectTab('c', 'C')],
    })
    expect(removals.map(removal => removal.projectId).sort()).toEqual(['a', 'b', 'c'])
    expect(removals.every(removal => removal.toast.key === PROJECT_TAB_REMOVAL_TOAST_KEY)).toBe(true)
    expect(removals.map(removal => removal.toast.values.name)).toEqual(['A', 'B', 'C'])
  })

  it('leaves the Polo tab, webapp tabs and still-listed project tabs untouched', () => {
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [{ id: 'listed' }],
      openTabs: [POLO_TAB_FIXTURE, webappTab('w1'), webappTab('w2'), projectTab('listed')],
    })
    expect(removals).toEqual([])
  })

  it('dedupes a project id (projectTabId is deterministic, the invariant stays local)', () => {
    const duplicate = { ...projectTab('dup'), id: 'weird-but-different' }
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [],
      openTabs: [projectTab('dup'), duplicate],
    })
    expect(removals).toHaveLength(1)
  })
})

describe('reconcileOpenProjectTabs (reactor)', () => {
  it('closes the lost tabs for real; the ACTIVE project tab lands Home', () => {
    const store = createStore()
    const lostActive = projectTab('lost-active', '已激活却失去的项目')
    const lostBackground = projectTab('lost-bg', '后台失去的项目')
    store.set(openTabsAtom, [POLO_TAB_FIXTURE, lostActive, lostBackground, webappTab('w1')])
    store.set(activeTabIdAtom, lostActive.id)

    const removals = reconcileOpenProjectTabs(store, {
      visibleProjects: [],
      workspaceId: 'ws-1',
    })

    expect(removals).toHaveLength(2)
    const tabs = store.get(openTabsAtom)
    expect(tabs.some(tab => tab.id === projectTabId('lost-active'))).toBe(false)
    expect(tabs.some(tab => tab.id === projectTabId('lost-bg'))).toBe(false)
    expect(tabs.some(tab => tab.id === 'w1')).toBe(true)
    expect(tabs.some(tab => tab.id === POLO_TAB_ID)).toBe(true)
    // The ACTIVE project tab's close returns Home (closeTabAtom's rule).
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
  })

  it('cleans up the project-scoped last-selected key and toasts ONCE per project', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('gone', '离开的项目')])
    lsSet('craft-last-selected-session-id:ws-9:project:gone', JSON.stringify('sess-1'))
    lsSet('craft-last-selected-session-id:ws-9', JSON.stringify('personal-sess'))

    reconcileOpenProjectTabs(store, { visibleProjects: [], workspaceId: 'ws-9' })

    expect(lsHas('craft-last-selected-session-id:ws-9:project:gone')).toBe(false)
    // The workspace-level key is NOT the project's — untouched.
    expect(lsGetRaw('craft-last-selected-session-id:ws-9')).toBe(JSON.stringify('personal-sess'))
    // The REAL copy (en fallback) announces the loss with the tab title.
    expect(toastErrors).toHaveLength(1)
    expect(toastErrors[0]).toContain('离开的项目')
    expect(toastErrors[0]).toContain('no longer a member')
  })

  it('is idempotent — a second run over the same state finds nothing and stays silent', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('p1')])
    reconcileOpenProjectTabs(store, { visibleProjects: [], workspaceId: 'ws-1' })
    toastErrors.length = 0

    const second = reconcileOpenProjectTabs(store, { visibleProjects: [], workspaceId: 'ws-1' })
    expect(second).toEqual([])
    expect(toastErrors).toEqual([])
  })
})

describe('closeProjectTabForLostProject (the prj_not_found closing move)', () => {
  it('closes THAT project tab with the same copy when it is open', () => {
    const store = createStore()
    store.set(openTabsAtom, [POLO_TAB_FIXTURE, projectTab('proj-x', '失效项目')])
    store.set(activeTabIdAtom, HOME_TAB_ID)

    const handled = closeProjectTabForLostProject(store, { projectId: 'proj-x', workspaceId: 'ws-2' })
    expect(handled).toBe(true)
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId('proj-x'))).toBe(false)
    expect(lsHas('craft-last-selected-session-id:ws-2:project:proj-x')).toBe(false)
    expect(toastErrors).toHaveLength(1)
    expect(toastErrors[0]).toContain('失效项目')
  })

  it('answers false and touches NOTHING when the tab is not open', () => {
    const store = createStore()
    store.set(openTabsAtom, [POLO_TAB_FIXTURE])
    const handled = closeProjectTabForLostProject(store, { projectId: 'never-open', workspaceId: 'ws-2' })
    expect(handled).toBe(false)
    expect(toastErrors).toEqual([])
  })

  it('answers false for a null/undefined projectId', () => {
    const store = createStore()
    expect(closeProjectTabForLostProject(store, { projectId: null })).toBe(false)
    expect(closeProjectTabForLostProject(store, { projectId: undefined })).toBe(false)
    expect(toastErrors).toEqual([])
  })
})

describe('handleCodedProjectLoss (the coded refusal gate)', () => {
  function codedError(code: string): { code: string; message: string } {
    return { code, message: `wire:${code}` }
  }

  it('a prj_not_found refusal triggers the closing move exactly once', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('proj-r', '被拒的项目')])
    const handled = handleCodedProjectLoss(store, {
      error: codedError('prj_not_found'),
      projectId: 'proj-r',
      workspaceId: 'ws-3',
    })
    expect(handled).toBe(true)
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId('proj-r'))).toBe(false)
    expect(toastErrors).toHaveLength(1)
  })

  it('any OTHER code (forbidden, transport) touches nothing', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('proj-r')])
    expect(handleCodedProjectLoss(store, { error: codedError('prj_forbidden'), projectId: 'proj-r' })).toBe(false)
    expect(handleCodedProjectLoss(store, { error: codedError('pm_service_unavailable'), projectId: 'proj-r' })).toBe(false)
    expect(handleCodedProjectLoss(store, { error: new Error('plain'), projectId: 'proj-r' })).toBe(false)
    expect(store.get(openTabsAtom)).toHaveLength(1)
    expect(toastErrors).toEqual([])
  })
})

describe('POO-537 — archived tabs survive reconciliation and wear the badge (A-08)', () => {
  /** An open project tab; archivedAt absent = unarchived payload. */
  const projectTab = (projectId: string, archivedAt?: string): TabInstance => ({
    id: projectTabId(projectId),
    appId: projectTabId(projectId),
    type: 'project',
    title: `项目 ${projectId}`,
    project: {
      projectId,
      name: `项目 ${projectId}`,
      organizationProductSpaceId: 'org-1',
      myRole: 'member',
      ...(archivedAt !== undefined ? { archivedAt } : {}),
    },
  })

  it('an ARCHIVED project\'s open tab is NOT closed by the r4 default list\'s exclusion (A-08)', () => {
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [{ id: 'pj-live' }],
      archivedProjects: [{ id: 'pj-archived', archivedAt: '2026-12-24T00:00:00Z' }],
      openTabs: [projectTab('pj-live'), projectTab('pj-archived')],
    })
    // Only a project absent from BOTH partitions closes.
    expect(removals.map(r => r.projectId)).toEqual([])
  })

  it('a project absent from BOTH partitions still closes (deleted / no longer a member)', () => {
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [{ id: 'pj-live' }],
      archivedProjects: [{ id: 'pj-archived', archivedAt: '2026-12-24T00:00:00Z' }],
      openTabs: [projectTab('pj-gone')],
    })
    expect(removals.map(r => r.projectId)).toEqual(['pj-gone'])
  })

  it('the badge flips live: an archived row stamps the open tab (A-08)', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('proj-a')])
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [{ id: 'proj-a', archivedAt: '2026-12-24T00:00:00Z' }],
      workspaceId: 'ws-x',
    })
    const tab = store.get(openTabsAtom).find(t => t.id === projectTabId('proj-a'))
    expect(tab?.project?.archivedAt).toBe('2026-12-24T00:00:00Z')
    expect(toastErrors).toEqual([])
  })

  it('the badge clears when the project returns to the default list (restore)', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('proj-a', '2026-12-24T00:00:00Z')])
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'proj-a', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [],
      workspaceId: 'ws-x',
    })
    const tab = store.get(openTabsAtom).find(t => t.id === projectTabId('proj-a'))
    expect(tab?.project?.archivedAt ?? null).toBeNull()
  })

  it('an already-agreed badge writes nothing (idempotent second run)', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('proj-a', '2026-12-24T00:00:00Z')])
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [{ id: 'proj-a', archivedAt: '2026-12-24T00:00:00Z' }],
    })
    const before = JSON.stringify(store.get(openTabsAtom))
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [{ id: 'proj-a', archivedAt: '2026-12-24T00:00:00Z' }],
    })
    expect(JSON.stringify(store.get(openTabsAtom))).toBe(before)
  })

  // ── POO-537 追修 (E2E Bug3, A-08 硬要求「不关活页签」): the archive-write
  // re-read race, both branches. The archive action bumps BOTH surfaces; the
  // default list lands first and pairs with the partition read that is still
  // in flight (branch「后到」) — the just-archived project sits in NEITHER
  // list and the pre-fix reconcile closed its live tab (j1-16). The fix:
  // keep-first while the partition is unproven; the partition's settle runs
  // the follow-up reconcile over the fresh pair (branch「先到」的配对结果). ──

  it('race branch「后到」: an unproven partition keeps the just-archived live tab (no toast), and the fresh partition settle badges it', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('pj-just-archived')])
    // The directory read landed while the archived re-read was still in
    // flight: the stale partition holds nothing, the caller passes the
    // keep-first flag (pending ∨ unproven).
    const removals = reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [],
      workspaceId: 'ws-x',
      keepUnlistedProjectTabs: true,
    })
    expect(removals).toEqual([])
    expect(toastErrors).toEqual([])
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId('pj-just-archived'))).toBe(true)
    // The partition's settle landed (fresh ok rows): the follow-up reconcile
    // over the fresh pair flips the badge — the tab never closed.
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [{ id: 'pj-just-archived', archivedAt: '2026-12-24T00:00:00Z' }],
      workspaceId: 'ws-x',
    })
    const tab = store.get(openTabsAtom).find(t => t.id === projectTabId('pj-just-archived'))
    expect(tab?.project?.archivedAt).toBe('2026-12-24T00:00:00Z')
    expect(toastErrors).toEqual([])
  })

  it('race branch「先到」: a fresh partition lets the directory reconcile keep-and-badge in ONE pass', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('pj-just-archived')])
    // The partition settled BEFORE the directory read: its settle-time rows
    // ride the reconcile directly, no keep-first needed.
    const removals = reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [{ id: 'pj-just-archived', archivedAt: '2026-12-24T00:00:00Z' }],
      workspaceId: 'ws-x',
    })
    expect(removals).toEqual([])
    const tab = store.get(openTabsAtom).find(t => t.id === projectTabId('pj-just-archived'))
    expect(tab?.project?.archivedAt).toBe('2026-12-24T00:00:00Z')
    expect(toastErrors).toEqual([])
  })

  it('keep-first is scoped to the UNPROVEN pass only: a genuinely deleted project closes on the fresh pair', () => {
    const store = createStore()
    store.set(openTabsAtom, [projectTab('pj-deleted')])
    // The unproven pass keeps it (indistinguishable from just-archived).
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [],
      workspaceId: 'ws-x',
      keepUnlistedProjectTabs: true,
    })
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId('pj-deleted'))).toBe(true)
    expect(toastErrors).toEqual([])
    // The fresh partition (the project is in NEITHER list) proves the loss —
    // the follow-up reconcile closes it with the same copy as before the fix.
    const removals = reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }] as ReadonlyArray<{ id: string; archivedAt?: string | null }>,
      archivedProjects: [],
      workspaceId: 'ws-x',
    })
    expect(removals.map(r => r.projectId)).toEqual(['pj-deleted'])
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId('pj-deleted'))).toBe(false)
    expect(toastErrors).toHaveLength(1)
    expect(toastErrors[0]).toContain('项目 pj-deleted')
  })

  it('the pure resolver honors keepUnlistedProjectTabs: nothing unlisted closes while the flag is on', () => {
    const removals = reconcileProjectTabRemovals({
      visibleProjects: [{ id: 'pj-live' }],
      archivedProjects: [],
      openTabs: [projectTab('pj-just-archived'), projectTab('pj-deleted')],
      keepUnlistedProjectTabs: true,
    })
    expect(removals).toEqual([])
  })
})

describe('POO-562 S1 (复查) — the directory authority drops the last-active memory', () => {
  const memoryRef = (projectId: string, accountId = 'account-1', spaceId = 'space-1') => ({
    accountId,
    organizationProductSpaceId: spaceId,
    projectId,
    name: `项目 ${projectId}`,
    myRole: 'member' as const,
  })

  it('a remembered project NEITHER list carries leaves the memory — clear-only, no removed event', () => {
    setActiveProject(memoryRef('pj-gone'))
    const events: unknown[] = []
    const unsubscribe = subscribeProjectDirectory(event => { events.push(event) })
    try {
      const store = createStore()
      const removals = reconcileOpenProjectTabs(store, {
        visibleProjects: [{ id: 'pj-live', archivedAt: null }],
        archivedProjects: [],
        accountId: 'account-1',
        organizationProductSpaceId: 'space-1',
      })
      expect(removals).toEqual([])
      expect(getLastActiveProjectFor('account-1', 'space-1')).toBeNull()
      // Clear-only: the TabShell bridge's removed branch must not re-run the
      // closing move behind the reconcile's own.
      expect(events).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it('a remembered project still in the ARCHIVED partition stays remembered (A-08: archived stays usable)', () => {
    setActiveProject(memoryRef('pj-archived'))
    reconcileOpenProjectTabs(createStore(), {
      visibleProjects: [{ id: 'pj-live', archivedAt: null }],
      archivedProjects: [{ id: 'pj-archived', archivedAt: '2026-12-24T00:00:00Z' }],
      accountId: 'account-1',
      organizationProductSpaceId: 'space-1',
    })
    expect(getLastActiveProjectFor('account-1', 'space-1')?.projectId).toBe('pj-archived')
  })

  it('the unproven pass (keepUnlistedProjectTabs) defers the memory drop with the tab close; the fresh pair owns it', () => {
    setActiveProject(memoryRef('pj-just-archived'))
    const store = createStore()
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }],
      archivedProjects: [],
      accountId: 'account-1',
      organizationProductSpaceId: 'space-1',
      keepUnlistedProjectTabs: true,
    })
    // Absence is not proven yet — memory stays with the kept tab.
    expect(getLastActiveProjectFor('account-1', 'space-1')?.projectId).toBe('pj-just-archived')
    // The fresh partition proves the loss — the follow-up reconcile drops it.
    reconcileOpenProjectTabs(store, {
      visibleProjects: [{ id: 'pj-other', archivedAt: null }],
      archivedProjects: [],
      accountId: 'account-1',
      organizationProductSpaceId: 'space-1',
    })
    expect(getLastActiveProjectFor('account-1', 'space-1')).toBeNull()
  })

  it('a foreign-scope memory is untouched (the fenced read answers null before any clear)', () => {
    setActiveProject(memoryRef('pj-elsewhere', 'account-2', 'space-2'))
    reconcileOpenProjectTabs(createStore(), {
      visibleProjects: [],
      archivedProjects: [],
      accountId: 'account-1',
      organizationProductSpaceId: 'space-1',
    })
    expect(getLastActiveProjectFor('account-2', 'space-2')?.projectId).toBe('pj-elsewhere')
  })

  it('no scope on the reconcile input = no memory check (test callers without a memory concern)', () => {
    setActiveProject(memoryRef('pj-gone'))
    reconcileOpenProjectTabs(createStore(), {
      visibleProjects: [],
      archivedProjects: [],
    })
    expect(getLastActiveProjectFor('account-1', 'space-1')?.projectId).toBe('pj-gone')
  })

  it('closeProjectTabForLostProject drops the memory even when no tab is open (the project is lost regardless)', () => {
    setActiveProject(memoryRef('proj-x'))
    const store = createStore()
    const handled = closeProjectTabForLostProject(store, { projectId: 'proj-x', workspaceId: 'ws-2' })
    expect(handled).toBe(false)
    expect(toastErrors).toEqual([])
    expect(getLastActiveProjectFor('account-1', 'space-1')).toBeNull()
  })

  it('handleCodedProjectLoss (prj_not_found) drops the memory through the same closing move', () => {
    setActiveProject(memoryRef('proj-r'))
    const store = createStore()
    store.set(openTabsAtom, [projectTab('proj-r', '被拒的项目')])
    const handled = handleCodedProjectLoss(store, {
      error: { code: 'prj_not_found', message: 'wire:prj_not_found' },
      projectId: 'proj-r',
      workspaceId: 'ws-3',
    })
    expect(handled).toBe(true)
    expect(getLastActiveProjectFor('account-1', 'space-1')).toBeNull()
    // Other codes never touch the memory (nothing else moved either).
    setActiveProject(memoryRef('proj-r'))
    expect(handleCodedProjectLoss(store, {
      error: { code: 'prj_forbidden', message: 'wire:prj_forbidden' },
      projectId: 'proj-r',
    })).toBe(false)
    expect(getLastActiveProjectFor('account-1', 'space-1')?.projectId).toBe('proj-r')
  })
})
