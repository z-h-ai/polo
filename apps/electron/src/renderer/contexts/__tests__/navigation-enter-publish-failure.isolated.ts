/**
 * POO-433 (BUG-002) review L2 — when `enterProject` (enterProjectLightweight)
 * returns null in a COMMITTED space, the project entry published nothing: the
 * routing reports outcome 'project-empty' but landed no project tab and no
 * composer. The callback branch used to answer `awaiting_user` for that
 * ("input placed, waiting for you") — a lie; it must answer
 * `action_unavailable` ("this action cannot complete here"). A publish that
 * SUCCEEDS still answers `awaiting_user` (control case).
 *
 * The enter-project module is real except `enterProjectLightweight`, which a
 * switchable override forces to null (the real one fails only on an
 * incomplete account/project scope, which this harness cannot produce).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'

setupI18n()
await i18n.changeLanguage('zh-Hans')

const ACCOUNT_ID = 'account-publish-nav'
const PERSONAL_SPACE_ID = 'space-personal-publish'
const CALLBACK_ID = 'cb-87654321'
const PROJECT_ID = 'pj-publish-1'

interface Receipt {
  callbackId: string
  sessionId?: string
  status?: string
  error?: { code: string; message: string }
}

const toastErrorMessages: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastErrorMessages.push(String(args[0])) },
    success: () => {},
  },
}))

let activeContextValue: Record<string, unknown> = {}

mock.module('@/context/ProductSpaceContext', () => ({
  useProductSpaceContext: () => activeContextValue,
  useOptionalProductSpaceContext: () => activeContextValue,
  ProductSpaceProvider: ({ children }: { children: unknown }) => children,
}))

// The REAL enter-project module, with a switchable enterProjectLightweight.
// The original function is captured BEFORE mock.module: ESM namespace
// properties are LIVE bindings, so reading it off the namespace after the
// mock would resolve to the mock itself (infinite recursion).
const actualEnterProject = await import('@/components/projects/enter-project')
const realEnterProjectLightweight = actualEnterProject.enterProjectLightweight
type EnterProjectLightweight = typeof realEnterProjectLightweight
let enterProjectOverride: EnterProjectLightweight | null = null
mock.module('@/components/projects/enter-project', () => ({
  ...actualEnterProject,
  enterProjectLightweight: ((...args: Parameters<EnterProjectLightweight>) =>
    enterProjectOverride
      ? enterProjectOverride(...args)
      : realEnterProjectLightweight(...args)) as EnterProjectLightweight,
}))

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
    productSpaceContextKey: 'personal-publish-key',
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
const { HOME_TAB_ID } = await import('../../../shared/tab-browser-types')
const { recordProjectVisit, __resetProjectVisitsForTests } = await import('@/lib/project-directory')

let receipts: Receipt[] = []
let createSessionCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = []

function visibleProjectRow() {
  return {
    id: PROJECT_ID,
    organizationProductSpaceId: PERSONAL_SPACE_ID,
    name: '发布项目',
    myRole: 'owner',
  }
}

function mountProvider(): ReturnType<typeof getDefaultStore> {
  const store = getDefaultStore()
  receipts = []
  createSessionCalls = []
  window.electronAPI = {
    ...window.electronAPI,
    onDeepLinkNavigate: () => () => {},
    sendDeepLinkActionResult: (result: Receipt) => { receipts.push(result) },
    getSessions: async () => [],
    pmListProjects: async () => ({ projects: [visibleProjectRow()] }),
    sendMessage: mock(async () => {}),
  } as unknown as typeof window.electronAPI
  const onCreateSession = async (workspaceId: string, createOptions?: Record<string, unknown>) => {
    createSessionCalls.push({ workspaceId, options: createOptions ?? {} })
    return { id: 'session-new' } as never
  }
  store.set(committedSpaceKindAtom, 'personal')
  store.set(activeTabIdAtom, 'some-other-tab')
  render(createElement(I18nextProvider, {
    i18n,
    children: createElement(NavigationProvider, {
      workspaceId: 'ws-1',
      workspaceSlug: 'ws',
      onCreateSession: onCreateSession as never,
      children: null,
    }),
  }))
  return store
}

async function dispatchRoute(route: string, waitMs = 60): Promise<void> {
  const { act } = await import('@testing-library/react')
  await act(async () => {
    navigate(route as never)
    await new Promise(resolve => setTimeout(resolve, waitMs))
  })
}

describe('committed new-session with a FAILED project publish (POO-433 review L2)', () => {
  beforeEach(() => {
    const store = getDefaultStore()
    store.set(projectEmptyPrefillAtom, null)
    store.set(openTabsAtom, [])
    activeContextValue = personalSpaceContextValue()
    enterProjectOverride = null
    __resetProjectVisitsForTests()
  })

  afterEach(() => {
    cleanup()
    enterProjectOverride = null
  })

  it('enterProject returns null → action_unavailable, never awaiting_user, no tab opened', async () => {
    const store = mountProvider()
    recordProjectVisit(ACCOUNT_ID, PROJECT_ID)
    enterProjectOverride = mock(async () => null) as unknown as EnterProjectLightweight

    await dispatchRoute(`action/new-session?input=hi&callbackId=${CALLBACK_ID}`)

    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!
    expect(receipt.callbackId).toBe(CALLBACK_ID)
    expect(receipt.error?.code).toBe('action_unavailable')
    expect(Object.hasOwn(receipt, 'status')).toBe(false)
    expect(Object.hasOwn(receipt, 'sessionId')).toBe(false)
    // Nothing landed: no project tab, no prefill, no session.
    expect(store.get(openTabsAtom).some(tab => tab.type === 'project')).toBe(false)
    expect(store.get(projectEmptyPrefillAtom)?.input).toBeUndefined()
    expect(createSessionCalls).toHaveLength(0)
  })

  it('control: a SUCCESSFUL publish still answers awaiting_user with the input prefilled', async () => {
    const store = mountProvider()
    recordProjectVisit(ACCOUNT_ID, PROJECT_ID)

    await dispatchRoute(`action/new-session?input=hi&callbackId=${CALLBACK_ID}`)

    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!
    expect(receipt.callbackId).toBe(CALLBACK_ID)
    expect(receipt.status).toBe('awaiting_user')
    expect(Object.hasOwn(receipt, 'error')).toBe(false)
    expect(store.get(openTabsAtom).some(tab => tab.type === 'project' && tab.project?.projectId === PROJECT_ID)).toBe(true)
    expect(store.get(projectEmptyPrefillAtom)?.input).toBe('hi')
    expect(store.get(activeTabIdAtom)).not.toBe(HOME_TAB_ID)
    expect(createSessionCalls).toHaveLength(0)
  })
})
