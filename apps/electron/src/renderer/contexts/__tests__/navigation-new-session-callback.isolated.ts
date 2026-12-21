/**
 * POO-433 (BUG-002) — the `callbackId` receipt for `action/new-session` in a
 * COMMITTED space. Before this card the committed branch never reported: a
 * webpage caller waited out the full 30-minute bridge TTL with no answer.
 *
 * Proven contracts (against the REAL NavigationProvider):
 * - committed space + a visible project: the routing lands a project empty
 *   state and reports EXACTLY ONE `{ callbackId, status: 'awaiting_user' }`
 *   (no sessionId — none will ever exist), no session is created, the input
 *   reached the project's composer prefill;
 * - committed space + NO accessible project: `poloai:error` with the NEW
 *   `action_unavailable` code and its fixed wire copy;
 * - the same for the D18 not-serving-personal verdict (the action IS accepted,
 *   the space just cannot serve it — never `internal_error`);
 * - a NON-D18 directory read failure surfaces as `internal_error` (with the
 *   real error message) — it is not "no projects";
 * - NO callbackId: behavior is exactly as before this card (routing runs, no
 *   receipt is ever sent);
 * - UN-committed space + `mode=allow-all` + callbackId: the legacy direct
 *   creation still runs and the renderer's own clamp downgrades the session
 *   to `permissionMode: 'ask'`, with a session-carrying ack (belt-and-braces
 *   behind the main-process clamp).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'

setupI18n()
await i18n.changeLanguage('zh-Hans')

const ACCOUNT_ID = 'account-callback-nav'
const PERSONAL_SPACE_ID = 'space-personal-callback'
const CALLBACK_ID = 'cb-12345678'
const PROJECT_ID = 'pj-callback-1'
/** Pins the fixed wire copy of the new `action_unavailable` code. */
const ACTION_UNAVAILABLE_MESSAGE = 'No accessible project in this space to open a new session'
/** POO-433 (review L5): internal_error carries this fixed wire copy; the raw
 * error text only goes to the (console) log. */
const INTERNAL_ERROR_MESSAGE = 'The desktop client could not complete this action'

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

// The context value is mutable so a test can swap the committed space before
// mounting (the mock reads it at call time).
let activeContextValue = personalSpaceContextValue()

mock.module('@/context/ProductSpaceContext', () => ({
  useProductSpaceContext: () => activeContextValue,
  useOptionalProductSpaceContext: () => activeContextValue,
  ProductSpaceProvider: ({ children }: { children: unknown }) => children,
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
    productSpaceContextKey: 'personal-callback-key',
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
const { setActiveProject } = await import('@/components/projects/projects-bus')
const { recordProjectVisit, __resetProjectVisitsForTests } = await import('@/lib/project-directory')

let receipts: Receipt[] = []
let createSessionCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = []

function visibleProjectRow() {
  return {
    id: PROJECT_ID,
    organizationProductSpaceId: PERSONAL_SPACE_ID,
    name: '回调项目',
    myRole: 'owner',
  }
}

function mountProvider(options?: {
  committedSpaceKind?: 'personal' | 'enterprise' | null
  pmListProjects?: (input: Record<string, unknown>) => Promise<unknown>
  sendMessage?: (...args: unknown[]) => Promise<void>
}): ReturnType<typeof getDefaultStore> {
  const store = getDefaultStore()
  receipts = []
  createSessionCalls = []
  window.electronAPI = {
    ...window.electronAPI,
    onDeepLinkNavigate: () => () => {},
    sendDeepLinkActionResult: (result: Receipt) => { receipts.push(result) },
    getSessions: async () => [],
    pmListProjects: options?.pmListProjects ?? (async () => ({ projects: [] })),
    sendMessage: options?.sendMessage ?? mock(async () => {}),
  } as unknown as typeof window.electronAPI
  const onCreateSession = async (workspaceId: string, createOptions?: Record<string, unknown>) => {
    createSessionCalls.push({ workspaceId, options: createOptions ?? {} })
    return { id: 'session-new' } as never
  }
  store.set(committedSpaceKindAtom, options?.committedSpaceKind !== undefined ? options.committedSpaceKind : 'personal')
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

describe('navigation new-session callbackId receipt (POO-433)', () => {
  beforeEach(() => {
    const store = getDefaultStore()
    store.set(projectEmptyPrefillAtom, null)
    store.set(openTabsAtom, [])
    setActiveProject(null)
    __resetProjectVisitsForTests()
    activeContextValue = personalSpaceContextValue()
  })

  afterEach(() => {
    cleanup()
    setActiveProject(null)
  })

  it('committed space + visible project: exactly one awaiting_user receipt, no session, input prefilled', async () => {
    const store = mountProvider({
      pmListProjects: async () => ({ projects: [visibleProjectRow()] }),
    })
    // The routing picks the most recent VISITED project — make ours pickable.
    recordProjectVisit(ACCOUNT_ID, PROJECT_ID)

    await dispatchRoute(`action/new-session?input=hi&send=true&callbackId=${CALLBACK_ID}`)

    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!
    expect(receipt.callbackId).toBe(CALLBACK_ID)
    expect(receipt.status).toBe('awaiting_user')
    // No sessionId — and none will EVER exist for this callback.
    expect(Object.hasOwn(receipt, 'sessionId')).toBe(false)
    expect(Object.hasOwn(receipt, 'error')).toBe(false)

    // The request was accepted, not executed: no session was created…
    expect(createSessionCalls).toHaveLength(0)
    // …the input reached the landed project's composer prefill…
    const prefill = store.get(projectEmptyPrefillAtom)
    expect(prefill?.input).toBe('hi')
    expect(prefill?.draftKey).toContain(PROJECT_ID)
    // …and the project tab is the landing target.
    expect(store.get(openTabsAtom).some(tab => tab.type === 'project' && tab.project?.projectId === PROJECT_ID)).toBe(true)
    // `send=true` is IGNORED in a committed space — nothing auto-sends.
  })

  it('committed space + NO accessible project: action_unavailable with the fixed wire copy', async () => {
    const store = mountProvider({
      pmListProjects: async () => ({ projects: [] }),
    })

    await dispatchRoute(`action/new-session?input=hi&callbackId=${CALLBACK_ID}`)

    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!
    expect(receipt.callbackId).toBe(CALLBACK_ID)
    expect(receipt.error?.code).toBe('action_unavailable')
    expect(receipt.error?.message).toBe(ACTION_UNAVAILABLE_MESSAGE)
    expect(Object.hasOwn(receipt, 'status')).toBe(false)
    expect(Object.hasOwn(receipt, 'sessionId')).toBe(false)
    expect(createSessionCalls).toHaveLength(0)
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.projectRequired'))
  })

  it('committed PERSONAL space + the D18 not-serving-personal verdict: action_unavailable — accepted, not internal_error', async () => {
    const store = mountProvider({
      pmListProjects: mock(async () => {
        throw { code: 'pm_personal_projects_unsupported' }
      }),
    })

    await dispatchRoute(`action/new-session?input=hi&callbackId=${CALLBACK_ID}`)

    expect(receipts).toHaveLength(1)
    expect(receipts[0]!.error?.code).toBe('action_unavailable')
    expect(receipts[0]!.error?.message).toBe(ACTION_UNAVAILABLE_MESSAGE)
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.personalProjectsUnavailable'))
    expect(createSessionCalls).toHaveLength(0)
  })

  it('committed space + NON-D18 directory read failure: internal_error with the FIXED wire copy (review L5)', async () => {
    const store = mountProvider({
      pmListProjects: mock(async () => {
        throw new Error('directory read failed')
      }),
    })
    const consoleErrors: unknown[][] = []
    const originalConsoleError = console.error
    console.error = (...args: unknown[]) => { consoleErrors.push(args) }

    try {
      await dispatchRoute(`action/new-session?input=hi&callbackId=${CALLBACK_ID}`)
    } finally {
      console.error = originalConsoleError
    }

    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!
    expect(receipt.error?.code).toBe('internal_error')
    // Review L5: the raw pmListProjects error text NEVER travels to the page.
    expect(receipt.error?.message).toBe(INTERNAL_ERROR_MESSAGE)
    expect(receipt.error?.message).not.toContain('directory read failed')
    // …it went to the log instead.
    expect(consoleErrors.some(args => String(args.flat().join(' ')).includes('directory read failed'))).toBe(true)
    expect(Object.hasOwn(receipt, 'status')).toBe(false)
    expect(createSessionCalls).toHaveLength(0)
    // The no-callback UI outcome is unchanged: Home + the create/enter hint.
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(lastToast()).toBe(i18n.t('topbar.chatEntry.projectRequired'))
  })

  it('committed space WITHOUT callbackId: routing runs exactly as before and never reports', async () => {
    const store = mountProvider({
      pmListProjects: async () => ({ projects: [visibleProjectRow()] }),
    })
    recordProjectVisit(ACCOUNT_ID, PROJECT_ID)

    await dispatchRoute('action/new-session?input=hi&send=true')

    expect(receipts).toHaveLength(0)
    expect(createSessionCalls).toHaveLength(0)
    expect(store.get(projectEmptyPrefillAtom)?.input).toBe('hi')
  })

  it('UN-committed space + mode=allow-all + callbackId: legacy creation with the renderer clamp to ask, ack carries the sessionId', async () => {
    mountProvider({ committedSpaceKind: null })

    await dispatchRoute(
      `action/new-session?input=hi&send=true&mode=allow-all&callbackId=${CALLBACK_ID}`,
      300,
    )

    expect(createSessionCalls).toHaveLength(1)
    expect(createSessionCalls[0]!.options.permissionMode).toBe('ask')

    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toEqual({ callbackId: CALLBACK_ID, sessionId: 'session-new' })
  })

  it('UN-committed space + callbackId + first auto-send FAILS: internal_error carries the FIXED wire copy (review L-A)', async () => {
    mountProvider({
      committedSpaceKind: null,
      sendMessage: mock(async () => { throw new Error('boom raw transport detail') }),
    })
    const consoleErrors: unknown[][] = []
    const originalConsoleError = console.error
    console.error = (...args: unknown[]) => { consoleErrors.push(args) }

    try {
      await dispatchRoute(
        `action/new-session?input=hi&send=true&mode=allow-all&callbackId=${CALLBACK_ID}`,
        400,
      )
    } finally {
      console.error = originalConsoleError
    }

    // The session was still created (the send is the failing step): receipt #1
    // is the session ack, receipt #2 the send-failure error.
    expect(createSessionCalls).toHaveLength(1)
    expect(receipts).toHaveLength(2)
    expect(receipts[0]).toEqual({ callbackId: CALLBACK_ID, sessionId: 'session-new' })
    const receipt = receipts[1]!
    expect(receipt.callbackId).toBe(CALLBACK_ID)
    expect(receipt.error?.code).toBe('internal_error')
    // Review L-A: the raw send error text NEVER travels to the page…
    expect(receipt.error?.message).toBe(INTERNAL_ERROR_MESSAGE)
    expect(receipt.error?.message).not.toContain('boom raw transport detail')
    // …it went to the log instead.
    expect(consoleErrors.some(args => String(args.flat().join(' ')).includes('boom raw transport detail'))).toBe(true)
  })

  it('committed space INSIDE the project tab: in-project-empty also answers awaiting_user (review regression)', async () => {
    const store = mountProvider({
      pmListProjects: async () => { throw new Error('should not read the directory from an active project') },
    })

    // Activate the project tab AND publish the active project — the routing
    // takes the zero-read `in-project-empty` branch.
    const { openProjectTabAtom } = await import('@/atoms/tab-browser')
    const { activeProjectRefOf, setActiveProject } = await import('@/components/projects/projects-bus')
    store.set(openProjectTabAtom, {
      projectId: PROJECT_ID,
      name: '回调项目',
      organizationProductSpaceId: PERSONAL_SPACE_ID,
      myRole: 'owner',
    } as never)
    setActiveProject(activeProjectRefOf(ACCOUNT_ID, {
      id: PROJECT_ID,
      organizationProductSpaceId: PERSONAL_SPACE_ID,
      name: '回调项目',
      myRole: 'owner',
    }))

    await dispatchRoute(`action/new-session?input=hi&send=true&callbackId=${CALLBACK_ID}`)

    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!
    expect(receipt.callbackId).toBe(CALLBACK_ID)
    expect(receipt.status).toBe('awaiting_user')
    expect(Object.hasOwn(receipt, 'sessionId')).toBe(false)
    expect(createSessionCalls).toHaveLength(0)
    // The input reached the ACTIVE project's composer prefill (no tab open).
    const prefill = store.get(projectEmptyPrefillAtom)
    expect(prefill?.input).toBe('hi')
    expect(prefill?.draftKey).toContain(PROJECT_ID)
  })
})

function lastToast(): string {
  return toastErrorMessages[toastErrorMessages.length - 1] ?? ''
}
