/**
 * POO-269 D10/D18 — the personal-space new-session entry against a background
 * that does not serve personal projects (U3's live adapter answers
 * `pm_personal_projects_unsupported` until U7b wires the background).
 *
 * Proven contracts (against the REAL NavigationProvider):
 * - ⌘N (`action/new-session`) in a committed PERSONAL space routes projects —
 *   and when the directory read fails with the not-serving-personal verdict,
 *   the request lands Home with the「个人项目暂时不可用」copy and NEVER the
 *   「请先创建或进入一个项目」 one (D18's abortToHome split);
 * - the same ⌘N with a verified-EMPTY personal directory keeps the accepted
 *   exception copy 「请先创建或进入一个项目」;
 * - a deep link focusing a personal session that carries no `projectId`
 *   (un-migrated / corrupted-skipped) lands Home with the NEUTRAL
 *   「这条对话还没有归入项目」 copy — and never opens a project tab;
 * - `enterProjectLightweight` accepts a PERSONAL project (no
 *   organizationEnterpriseId): the published ref and the tab payload carry no
 *   such own property, with the committed personal space as the scope stamp.
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'

setupI18n()
await i18n.changeLanguage('zh-Hans')

const ACCOUNT_ID = 'account-personal-nav'
const PERSONAL_SPACE_ID = 'space-personal-nav'

const toastErrorMessages: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastErrorMessages.push(String(args[0])) },
    success: () => {},
  },
}))

// The context value is mutable so the ENTERPRISE regression test can swap
// the committed space before mounting (the mock reads it at call time).
let activeContextValue = personalSpaceContextValue()

mock.module('@/context/ProductSpaceContext', () => ({
  useProductSpaceContext: () => activeContextValue,
  useOptionalProductSpaceContext: () => activeContextValue,
  ProductSpaceProvider: ({ children }: { children: unknown }) => children,
}))

const ORG_SPACE_ID = 'space-org-nav'
const ORG_ENTERPRISE_ID = 'ent-org-nav'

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
    productSpaceContextKey: 'enterprise-nav-key',
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onRefreshProductSpaces: async () => [],
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: async () => {},
    onRetryFailedStops: async () => {},
    onRetryTargetLoad: async () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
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
    productSpaceContextKey: 'personal-nav-key',
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onRefreshProductSpaces: async () => [],
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: async () => {},
    onRetryFailedStops: async () => {},
    onRetryTargetLoad: async () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
}

const { cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { NavigationProvider } = await import('../NavigationContext')
const { navigate } = await import('@/lib/navigate')
const { committedSpaceKindAtom, activeTabIdAtom, openTabsAtom } = await import('@/atoms/tab-browser')
const { sessionMetaMapAtom } = await import('@/atoms/sessions')
const { HOME_TAB_ID } = await import('../../../shared/tab-browser-types')
const { enterProjectLightweight } = await import('@/components/projects/enter-project')
const { openProjectTabAtom } = await import('@/atoms/tab-browser')

function defaultStore(): ReturnType<typeof getDefaultStore> {
  return getDefaultStore()
}

function mountProvider() {
  const store = defaultStore()
  store.set(committedSpaceKindAtom, 'personal')
  render(createElement(I18nextProvider, {
    i18n,
    children: createElement(NavigationProvider, {
      workspaceId: 'ws-1',
      workspaceSlug: 'ws',
      onCreateSession: async () => ({ id: 'session-new' }) as never,
      children: null,
    }),
  }))
  return store
}

async function dispatchRoute(route: string) {
  const { act } = await import('@testing-library/react')
  await act(async () => {
    navigate(route as never)
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

const flush = async () => {
  const { act } = await import('@testing-library/react')
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function lastToast(): string {
  return toastErrorMessages[toastErrorMessages.length - 1] ?? ''
}

describe('navigation-personal-unsupported (POO-269 D10/D18)', () => {
  afterEach(() => { activeContextValue = personalSpaceContextValue() })

  it('⌘N with the not-serving-personal verdict lands Home with「个人项目暂时不可用」— never「请先创建或进入一个项目」', async () => {
    const pmListProjectsCalls: Array<Record<string, unknown>> = []
    window.electronAPI = {
      ...window.electronAPI,
      onDeepLinkNavigate: () => () => {},
      sendDeepLinkActionResult: () => {},
      getSessions: async () => [],
      pmListProjects: mock(async (input: Record<string, unknown>) => {
        pmListProjectsCalls.push(input)
        throw { code: 'pm_personal_projects_unsupported' }
      }),
    } as unknown as typeof window.electronAPI
    const store = mountProvider()
    store.set(activeTabIdAtom, 'some-other-tab')

    await dispatchRoute('action/new-session')

    // The personal read carries the strict r2 scope — no
    // organizationEnterpriseId own property (not even an explicit undefined).
    expect(pmListProjectsCalls).toHaveLength(1)
    const sent = pmListProjectsCalls[0]!
    expect(sent).toEqual({ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID })
    expect(Object.hasOwn(sent, 'organizationEnterpriseId')).toBe(false)

    // Home is activated and the copy is the unavailable verdict — the
    // create/enter hint would mislead (nothing the user can do fixes it
    // inside this space).
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.personalProjectsUnavailable'))
    expect(lastToast()).not.toBe(i18n.t('topbar.chatEntry.projectRequired'))
    cleanup()
  })

  it('⌘N with a verified-EMPTY personal directory keeps the accepted「请先创建或进入一个项目」exception', async () => {
    const pmListProjectsCalls: Array<Record<string, unknown>> = []
    window.electronAPI = {
      ...window.electronAPI,
      onDeepLinkNavigate: () => () => {},
      sendDeepLinkActionResult: () => {},
      getSessions: async () => [],
      pmListProjects: mock(async (input: Record<string, unknown>) => {
        pmListProjectsCalls.push(input)
        return {
          contractVersion: 'poo205-contract-r2',
          productSpaceId: PERSONAL_SPACE_ID,
          projects: [],
        }
      }),
    } as unknown as typeof window.electronAPI
    const store = mountProvider()
    store.set(activeTabIdAtom, 'some-other-tab')

    await dispatchRoute('action/new-session')

    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.projectRequired'))
    // Same strict personal scope on this branch too.
    expect(pmListProjectsCalls).toHaveLength(1)
    const sent = pmListProjectsCalls[0]!
    expect(sent).toEqual({ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID })
    expect(Object.hasOwn(sent, 'organizationEnterpriseId')).toBe(false)
    cleanup()
  })

  it('⌘N in an ENTERPRISE space whose directory read fails with contract_version_unsupported keeps the create/enter hint — never the personal-unavailable copy (review regression)', async () => {
    const pmListProjectsCalls: Array<Record<string, unknown>> = []
    window.electronAPI = {
      ...window.electronAPI,
      onDeepLinkNavigate: () => () => {},
      sendDeepLinkActionResult: () => {},
      getSessions: async () => [],
      pmListProjects: mock(async (input: Record<string, unknown>) => {
        pmListProjectsCalls.push(input)
        throw { code: 'contract_version_unsupported' }
      }),
    } as unknown as typeof window.electronAPI
    activeContextValue = enterpriseSpaceContextValue()
    const store = defaultStore()
    // Same journey, an ENTERPRISE committed space.
    store.set(committedSpaceKindAtom, 'enterprise')
    store.set(activeTabIdAtom, 'some-other-tab')
    const { act } = await import('@testing-library/react')
    render(createElement(I18nextProvider, {
      i18n,
      children: createElement(NavigationProvider, {
        workspaceId: 'ws-1',
        workspaceSlug: 'ws',
        onCreateSession: async () => ({ id: 'session-new' }) as never,
        children: null,
      }),
    }))
    await act(async () => {
      navigate('action/new-session' as never)
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    // The enterprise read rode the r1 organization envelope…
    expect(pmListProjectsCalls).toHaveLength(1)
    expect(pmListProjectsCalls[0]).toEqual({
      accountId: ACCOUNT_ID,
      productSpaceId: ORG_SPACE_ID,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
    })
    // …and its failure stays the version-class hint: the abort copy is
    // 「请先创建或进入一个项目」, NOT the personal-unavailable one.
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.projectRequired'))
    expect(lastToast()).not.toBe(i18n.t('topbar.chatEntry.personalProjectsUnavailable'))
    cleanup()
  })

  it('a deep link to a personal session WITHOUT projectId lands Home with the neutral not-ready copy and opens no project tab', async () => {
    window.electronAPI = {
      ...window.electronAPI,
      onDeepLinkNavigate: () => () => {},
      sendDeepLinkActionResult: () => {},
      getSessions: async () => [{ id: 'session-unmigrated' }],
      pmListProjects: mock(async () => {
        throw new Error('must not be reached: no projectId to look up')
      }),
    } as unknown as typeof window.electronAPI
    const store = mountProvider()
    // The meta map has no entry for the session — the fallback list read
    // answers it with no projectId.
    store.set(sessionMetaMapAtom, new Map())
    store.set(activeTabIdAtom, 'some-other-tab')

    await dispatchRoute('allSessions/session/session-unmigrated')
    await flush()

    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.sessionProjectNotReady'))
    expect(lastToast()).not.toBe(i18n.t('topbar.chatEntry.projectRequired'))
    // No project tab was opened for a session that has no project.
    expect(store.get(openTabsAtom).some(tab => tab.type === 'project')).toBe(false)
    cleanup()
  })

  it('enterProjectLightweight accepts a PERSONAL project — ref and tab payload carry NO organizationEnterpriseId own property', async () => {
    const store = defaultStore()
    const ref = await enterProjectLightweight(ACCOUNT_ID, {
      id: 'pj-personal-nav',
      organizationProductSpaceId: PERSONAL_SPACE_ID,
      name: '默认项目',
      myRole: 'owner',
    }, store)
    expect(ref).not.toBeNull()
    expect(ref!.accountId).toBe(ACCOUNT_ID)
    expect(ref!.organizationProductSpaceId).toBe(PERSONAL_SPACE_ID)
    expect(ref!.myRole).toBe('owner')
    expect(Object.hasOwn(ref!, 'organizationEnterpriseId')).toBe(false)

    const tab = store.get(openTabsAtom).find(candidate => candidate.type === 'project')
    expect(tab?.title).toBe('默认项目')
    expect(tab?.project?.projectId).toBe('pj-personal-nav')
    expect(Object.hasOwn(tab?.project ?? {}, 'organizationEnterpriseId')).toBe(false)
  })
})
