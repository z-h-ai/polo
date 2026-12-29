/**
 * POO-543 HOME5F-01 — the enterprise ⌘N/new-session entry reconciles against
 * the ARCHIVED partition, not just the visible directory.
 *
 * Proven contracts (against the REAL NavigationProvider, pm bridges mocked):
 * - ok read (r4 served): an open tab of a project ANOTHER member archived
 *   survives the entry reconcile and carries the「已归档」stamp, while the
 *   directory still lists a live project that enters normally; the archived
 *   read rides the FULL enterprise scope (accountId + productSpaceId +
 *   organizationEnterpriseId — a missing organization id would ride the pm R2
 *   union as PERSONAL and the fence refuses it);
 * - not-served (frozen r1/r2 body): the partition is provably EMPTY — exactly
 *   the pre-POO-543 reconcile, so the unlisted tab still CLOSES;
 * - failed (transport error over a serving backend): the partition is UNKNOWN
 *   — the unlisted LIVE tab must NOT close (keep-first) and must NOT grow a
 *   badge stamp it cannot prove;
 * - a PERSONAL space keeps the plain reconcile: no archived read is attempted
 *   at all, and an unlisted personal tab still closes (zero behavior change).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import type { TabInstance } from '../../../shared/tab-browser-types'

/** The project payload a `type: 'project'` tab carries (TabInstance is one
 * interface with an optional payload — not a discriminated union). */
type ProjectTabPayload = NonNullable<TabInstance['project']>

setupI18n()
await i18n.changeLanguage('zh-Hans')

const ACCOUNT_ID = 'account-archived-gate'
const PERSONAL_SPACE_ID = 'space-personal-gate'
const ORG_SPACE_ID = 'space-org-gate'
const ORG_ENTERPRISE_ID = 'ent-archived-gate'
const ARCHIVED_PROJECT_ID = 'pj-archived-by-other'
const LIVE_PROJECT_ID = 'pj-live-listed'
/** The stamp the mocked r4 archived slice carries for ARCHIVED_PROJECT_ID. */
const ARCHIVED_AT = '2026-12-20T08:00:00.000Z'

const toastErrorMessages: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastErrorMessages.push(String(args[0])) },
    success: () => {},
  },
}))

// The context value is mutable so a test can swap the committed space before
// mounting (the mock reads it at call time).
type SpaceContextValue = ReturnType<typeof enterpriseSpaceContextValue> | ReturnType<typeof personalSpaceContextValue>
let activeContextValue: SpaceContextValue = enterpriseSpaceContextValue()

mock.module('@/context/ProductSpaceContext', () => ({
  useProductSpaceContext: () => activeContextValue,
  useOptionalProductSpaceContext: () => activeContextValue,
  ProductSpaceProvider: ({ children }: { children: unknown }) => children,
}))

function enterpriseSpaceContextValue() {
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: ORG_SPACE_ID,
    activeProductSpace: {
      id: ORG_SPACE_ID,
      kind: 'enterprise',
      enterpriseId: ORG_ENTERPRISE_ID,
      name: '交付协作空间',
      role: 'member',
      accessMode: 'active',
      payer: { kind: 'enterprise', enterpriseId: ORG_ENTERPRISE_ID },
    },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: PERSONAL_SPACE_ID,
    productSpaceContextKey: 'enterprise-archived-gate-key',
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: async () => {},
    onRetryFailedStops: async () => {},
    onRetryTargetLoad: async () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: async () => {},
  }
}

function personalSpaceContextValue() {
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: PERSONAL_SPACE_ID,
    activeProductSpace: {
      id: PERSONAL_SPACE_ID,
      kind: 'personal',
      name: '我的空间',
      role: 'owner',
      accessMode: 'active',
      payer: { kind: 'account' },
    },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: PERSONAL_SPACE_ID,
    productSpaceContextKey: 'personal-archived-gate-key',
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: async () => {},
    onRetryFailedStops: async () => {},
    onRetryTargetLoad: async () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: async () => {},
  }
}

const { cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { NavigationProvider } = await import('../NavigationContext')
const { navigate } = await import('@/lib/navigate')
const { committedSpaceKindAtom, activeTabIdAtom, openTabsAtom } = await import('@/atoms/tab-browser')
const { projectEmptyPrefillAtom } = await import('@/atoms/project-entry')
const { projectTabId } = await import('../../../shared/tab-browser-types')
const { setActiveProject } = await import('@/components/projects/projects-bus')
const { recordProjectVisit, __resetProjectVisitsForTests } = await import('@/lib/project-directory')
const { __resetProjectArchiveCapabilityForTests } = await import('@/lib/project-archive')

interface ArchivedCall {
  input: Record<string, unknown>
}

/** One open project tab for a project the CURRENT visible list does not carry
 * (the fixture behind every case: 别人归档了我正开着的项目). NOT active — the
 * entry runs the directory read instead of the zero-read in-project branch. */
function openTabFor(projectId: string, name: string, organizationEnterpriseId?: string): TabInstance {
  return {
    id: projectTabId(projectId),
    appId: projectTabId(projectId),
    type: 'project',
    title: name,
    project: {
      projectId,
      name,
      ...(organizationEnterpriseId !== undefined ? { organizationEnterpriseId } : {}),
      organizationProductSpaceId: ORG_SPACE_ID,
      myRole: 'member',
    },
  }
}

function mountProvider(options: {
  committedSpaceKind: 'personal' | 'enterprise'
  spaceId: string
  visibleProjects: Array<Record<string, unknown>>
  pmListArchivedProjects?: (input: Record<string, unknown>) => Promise<unknown>
}): { store: ReturnType<typeof getDefaultStore>; archivedCalls: ArchivedCall[] } {
  const store = getDefaultStore()
  const archivedCalls: ArchivedCall[] = []
  window.electronAPI = {
    ...window.electronAPI,
    onDeepLinkNavigate: () => () => {},
    sendDeepLinkActionResult: () => {},
    getSessions: async () => [],
    pmListProjects: async () => ({
      contractVersion: 'poo205-contract-r4',
      productSpaceId: options.spaceId,
      projects: options.visibleProjects,
    }),
    // The archive slice seam: every call is recorded so the SCOPE assertion
    // (the organization id must ride along) can run against the real wire.
    pmListArchivedProjects: options.pmListArchivedProjects
      ?? (async (input: Record<string, unknown>) => {
        archivedCalls.push({ input })
        return { contractVersion: 'poo205-contract-r4', projects: [] }
      }),
    sendMessage: mock(async () => {}),
  } as unknown as typeof window.electronAPI
  store.set(committedSpaceKindAtom, options.committedSpaceKind)
  store.set(activeTabIdAtom, 'some-other-tab')
  render(createElement(I18nextProvider, {
    i18n,
    children: createElement(NavigationProvider, {
      workspaceId: 'ws-1',
      workspaceSlug: 'ws',
      onCreateSession: async () => ({ id: 'session-new' }) as never,
      children: null,
    }),
  }))
  return { store, archivedCalls }
}

async function dispatchRoute(route: string): Promise<void> {
  const { act } = await import('@testing-library/react')
  await act(async () => {
    navigate(route as never)
    await new Promise(resolve => setTimeout(resolve, 60))
  })
}

function projectTabs(store: ReturnType<typeof getDefaultStore>): ProjectTabPayload[] {
  return store.get(openTabsAtom)
    .filter(tab => tab.type === 'project' && tab.project != null)
    .map(tab => tab.project!)
}

describe('navigation enter archived gate (POO-543 HOME5F-01)', () => {
  beforeEach(() => {
    const store = getDefaultStore()
    store.set(projectEmptyPrefillAtom, null)
    store.set(openTabsAtom, [])
    setActiveProject(null)
    __resetProjectVisitsForTests()
    // The C-02 capability verdict is cached per scope for the session — every
    // case must probe ITS OWN mocked backend, never a previous case's verdict.
    __resetProjectArchiveCapabilityForTests()
    activeContextValue = enterpriseSpaceContextValue()
    toastErrorMessages.length = 0
  })

  afterEach(() => {
    cleanup()
    setActiveProject(null)
  })

  it('ok archived read: the archived project\'s open tab survives WITH the stamp; the read rides the full enterprise scope', async () => {
    const { store, archivedCalls } = mountProvider({
      committedSpaceKind: 'enterprise',
      spaceId: ORG_SPACE_ID,
      visibleProjects: [
        { id: LIVE_PROJECT_ID, organizationProductSpaceId: ORG_SPACE_ID, organizationEnterpriseId: ORG_ENTERPRISE_ID, name: '在列项目', myRole: 'owner' },
      ],
      pmListArchivedProjects: async (input) => {
        archivedCalls.push({ input })
        return {
          contractVersion: 'poo205-contract-r4',
          projects: [
            {
              id: ARCHIVED_PROJECT_ID,
              name: '被归档的项目',
              myRole: 'member',
              organizationEnterpriseId: ORG_ENTERPRISE_ID,
              organizationProductSpaceId: ORG_SPACE_ID,
              archivedAt: ARCHIVED_AT,
            },
          ],
        }
      },
    })
    // B 端持着被归档项目的页签，最近访问的是仍在列的项目 — ⌘N enters THAT one.
    store.set(openTabsAtom, [openTabFor(ARCHIVED_PROJECT_ID, '被归档的项目', ORG_ENTERPRISE_ID)])
    recordProjectVisit(ACCOUNT_ID, LIVE_PROJECT_ID)

    await dispatchRoute('action/new-session?input=hi')

    // The archived read rode the enterprise envelope — the organization id is
    // present (the pm R2 union parses its absence as the PERSONAL branch).
    expect(archivedCalls.length).toBeGreaterThan(0)
    for (const call of archivedCalls) {
      expect(call.input).toEqual({
        accountId: ACCOUNT_ID,
        productSpaceId: ORG_SPACE_ID,
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
      })
    }

    // The archived project's tab is STILL OPEN — and now stamped 「已归档」.
    const projects = projectTabs(store)
    const archivedTab = projects.find(project => project.projectId === ARCHIVED_PROJECT_ID)
    expect(archivedTab).toBeDefined()
    expect(archivedTab!.archivedAt).toBe(ARCHIVED_AT)
    // The listed project entered normally (its tab opened for the empty state).
    expect(projects.some(project => project.projectId === LIVE_PROJECT_ID)).toBe(true)
    // No close was announced.
    expect(toastErrorMessages).toHaveLength(0)
  })

  it('not-served archived partition: the pre-POO-543 reconcile — the unlisted tab still closes', async () => {
    const { store, archivedCalls } = mountProvider({
      committedSpaceKind: 'enterprise',
      spaceId: ORG_SPACE_ID,
      visibleProjects: [
        { id: LIVE_PROJECT_ID, organizationProductSpaceId: ORG_SPACE_ID, organizationEnterpriseId: ORG_ENTERPRISE_ID, name: '在列项目', myRole: 'owner' },
      ],
      // A frozen r1/r2 body = the definitive 「backend serves no slice」 verdict.
      pmListArchivedProjects: async (input) => {
        archivedCalls.push({ input })
        return { contractVersion: 'poo205-contract-r2', productSpaceId: ORG_SPACE_ID, projects: [] }
      },
    })
    store.set(openTabsAtom, [openTabFor(ARCHIVED_PROJECT_ID, '被归档的项目', ORG_ENTERPRISE_ID)])
    recordProjectVisit(ACCOUNT_ID, LIVE_PROJECT_ID)

    await dispatchRoute('action/new-session?input=hi')

    expect(archivedCalls.length).toBeGreaterThan(0)
    // The partition is provably empty → an unlisted tab is truly gone.
    expect(projectTabs(store).some(project => project.projectId === ARCHIVED_PROJECT_ID)).toBe(false)
    expect(projectTabs(store).some(project => project.projectId === LIVE_PROJECT_ID)).toBe(true)
    expect(toastErrorMessages).toContain(i18n.t('home.projects.noLongerMember', { name: '被归档的项目' }))
  })

  it('failed archived read: the unlisted LIVE tab survives WITHOUT a stamp (keep-first), no badge invented', async () => {
    const { store, archivedCalls } = mountProvider({
      committedSpaceKind: 'enterprise',
      spaceId: ORG_SPACE_ID,
      visibleProjects: [
        { id: LIVE_PROJECT_ID, organizationProductSpaceId: ORG_SPACE_ID, organizationEnterpriseId: ORG_ENTERPRISE_ID, name: '在列项目', myRole: 'owner' },
      ],
      pmListArchivedProjects: async (input) => {
        archivedCalls.push({ input })
        throw new Error('archived transport dropped')
      },
    })
    store.set(openTabsAtom, [openTabFor(ARCHIVED_PROJECT_ID, '被归档的项目', ORG_ENTERPRISE_ID)])
    recordProjectVisit(ACCOUNT_ID, LIVE_PROJECT_ID)

    await dispatchRoute('action/new-session?input=hi')

    // The probe really DID go out (the keep is the FAILED-read verdict, not a
    // skipped read) and rode the same full enterprise scope as the ok case.
    expect(archivedCalls.length).toBeGreaterThan(0)
    for (const call of archivedCalls) {
      expect(call.input).toMatchObject({ organizationEnterpriseId: ORG_ENTERPRISE_ID })
    }

    // The probe transported-failed: the partition is UNKNOWN, so the entry
    // keeps the tab (A-08 不关活页签)…
    const projects = projectTabs(store)
    const archivedTab = projects.find(project => project.projectId === ARCHIVED_PROJECT_ID)
    expect(archivedTab).toBeDefined()
    // …and stamps NO badge it cannot prove.
    expect(archivedTab!.archivedAt).toBeUndefined()
    // The entry itself was untouched by the archive failure.
    expect(projects.some(project => project.projectId === LIVE_PROJECT_ID)).toBe(true)
    expect(toastErrorMessages).toHaveLength(0)
  })

  it('a PERSONAL space never reads the archive slice — the plain reconcile closes the unlisted tab', async () => {
    activeContextValue = personalSpaceContextValue()
    const archivedCalls: ArchivedCall[] = []
    const { store } = mountProvider({
      committedSpaceKind: 'personal',
      spaceId: PERSONAL_SPACE_ID,
      visibleProjects: [],
      pmListArchivedProjects: async (input) => {
        archivedCalls.push({ input })
        return { contractVersion: 'poo205-contract-r4', projects: [] }
      },
    })
    store.set(openTabsAtom, [openTabFor('pj-personal-gone', '消失的个人项目')])
    recordProjectVisit(ACCOUNT_ID, 'pj-personal-gone')

    await dispatchRoute('action/new-session?input=hi')

    // Zero change: the personal branch never asks for an archived partition.
    expect(archivedCalls).toHaveLength(0)
    expect(projectTabs(store).some(project => project.projectId === 'pj-personal-gone')).toBe(false)
    expect(toastErrorMessages).toContain(i18n.t('home.projects.noLongerMember', { name: '消失的个人项目' }))
  })
})
