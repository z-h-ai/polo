import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, committedSpaceKindAtom, openTabsAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB, projectTabId, type TabInstance } from '../../../../shared/tab-browser-types'

/**
 * POO-358 review fix (B1 + m2 + 测试 1/6) — the file-edit-policy key rides
 * the REAL entry pipeline end to end (isolated happy-dom, real components):
 *
 * - the directory ROW's `fileEditPolicy` (an r3 answer; an r1 row has no
 *   key at all) reaches the project TAB SNAPSHOT through
 *   `enterProjectLightweight` → `openProjectTabAtom` (B1 透传 ②, m2 比对);
 * - the ACTIVE-PROJECT ref keeps the key across the tab-driven
 *   republication (`ProjectTabActiveProjectBridge`, B1 透传 ③) — the tab
 *   activation round trip used to erase it;
 * - the r3 row opened in the admin's `ProjectSettingsView` renders the
 *   「文件权限」 single-choice field (the settings-side reason B1 exists).
 *
 * Real TabShellProvider/ProductSpaceProvider + real jotai default store; no
 * mock.module on the modules under test.
 */

GlobalRegistrator.register()
setupI18n()
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
mock.module('@/pages/settings/settings-pages', () => ({
  getSettingsPageComponent: () => {
    const Stub = () => createElement('div', { 'data-testid': 'settings-page-stub' })
    return Stub
  },
}))
// Resolved from THIS file's location to the same module TabShell imports
// ('./TabContent') — the home branch pulls MemberCatalog + the whole home
// tree, which is not under test here.
mock.module('../../tab-browser/TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const { TabShell } = await import('../../tab-browser/TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { enterProjectLightweight } = await import('../enter-project')
const { getActiveProjectFor, getActiveProjectRaw } = await import('../projects-bus')
const { render, screen, cleanup, waitFor, act } = await import('@testing-library/react')

const ACCOUNT_ID = 'account-policy-pipeline'
const SPACE_ID = 'space-policy-pipeline'
const ENTERPRISE_ID = 'ent-policy-pipeline'
const PROJECT_ID = 'pj-policy-pipeline'

/** The committed enterprise space context (the TabShellProvider bridges only
 * mount when a LIVE committed space exists). */
const ENTERPRISE_VALUE = {
  accountId: ACCOUNT_ID,
  activeProductSpaceId: SPACE_ID,
  activeProductSpace: { id: SPACE_ID, kind: 'enterprise', enterpriseId: ENTERPRISE_ID, name: 'Policy space' },
  productSpaces: [],
  allProductSpaces: [],
  personalProductSpaceId: 'space-personal-pipeline',
  productSpaceContextKey: `${ACCOUNT_ID}|${SPACE_ID}`,
  contextVersion: 0,
  pendingSwitch: null,
  onSelectProductSpace: () => {},
  onConfirmStopAndSwitch: () => {},
  onRetryFailedStops: () => {},
  onRetryTargetLoad: () => {},
  onCancelSwitch: () => {},
  onDismissTargetAccessLost: () => {},
  onStopSwitchExecution: () => {},
} as unknown as Parameters<typeof ProductSpaceProvider>[0]['value']

function Host() {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(AppShellProvider, {
      value: { currentAdminUser: { username: 'member' } } as never,
      children: createElement(ProductSpaceProvider, {
        value: ENTERPRISE_VALUE,
        children: createElement(TabShellProvider, {
          workspaceId: 'policy-pipeline-shell',
          children: createElement(TabShell, {
            renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
          }),
        }),
      }),
    }),
  })
}

/** The r3 directory row under test: the policy rides the row (an r1 row has
 * NO key — see the r1 unit case below). */
const R3_ROW = {
  id: PROJECT_ID,
  organizationEnterpriseId: ENTERPRISE_ID,
  organizationProductSpaceId: SPACE_ID,
  name: 'Policy project',
  fileEditPolicy: 'managers' as const,
  myRole: 'manager' as const,
}

beforeEach(async () => {
  localStorage.clear()
  const store = getDefaultStore()
  store.set(committedSpaceKindAtom, null)
  store.set(openTabsAtom, [POLO_TAB])
  store.set(activeTabIdAtom, HOME_TAB_ID)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      onDeepLinkNavigate: () => () => {},
      onMenuCloseTab: () => () => {},
      isDebugMode: async () => false,
    },
  })
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

function projectTabOf(store: ReturnType<typeof getDefaultStore>): TabInstance | undefined {
  return store.get(openTabsAtom).find((tab) => tab.id === projectTabId(PROJECT_ID))
}

describe('the policy key rides the REAL entry pipeline (POO-358 review fix B1)', () => {
  it('a managers row entered through enterProjectLightweight carries the key on the tab snapshot AND the active ref (through the tab-driven republication)', async () => {
    const store = getDefaultStore()
    render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
    // The provider hydration RESETS the tab atoms from storage — enter only
    // after it settled (the enterprise-scope harness discipline).
    await screen.findByTestId('app-topbar')

    await act(async () => {
      const ref = await enterProjectLightweight(ACCOUNT_ID, R3_ROW, store)
      expect(ref?.fileEditPolicy).toBe('managers')
    })

    // 透传 ② (enter-project → openProjectTabAtom): the TAB SNAPSHOT speaks r3.
    const tab = projectTabOf(store)
    expect(tab?.type).toBe('project')
    expect(tab?.project?.fileEditPolicy).toBe('managers')
    // The tab entry activated the project tab, so the REAL
    // ProjectTabActiveProjectBridge (mounted by TabShellProvider) has
    // republished the ref FROM THE TAB PAYLOAD.
    await waitFor(() => {
      const ref = getActiveProjectFor(ACCOUNT_ID, SPACE_ID)
      expect(ref?.projectId).toBe(PROJECT_ID)
      // 透传 ③: the republication keeps the policy (it used to be erased).
      expect(ref?.fileEditPolicy).toBe('managers')
    })

    // The m2 half: re-entering with a POLICY-ONLY change must still refresh
    // the carried snapshot (the openProjectTabAtom comparison includes the
    // key). Deactivate, then re-enter with `everyone`.
    await act(async () => {
      store.set(activeTabIdAtom, HOME_TAB_ID)
    })
    await act(async () => {
      await enterProjectLightweight(ACCOUNT_ID, { ...R3_ROW, fileEditPolicy: 'everyone' }, store)
    })
    await waitFor(() => {
      expect(projectTabOf(store)?.project?.fileEditPolicy).toBe('everyone')
      expect(getActiveProjectRaw()?.fileEditPolicy).toBe('everyone')
    })
  })

  it('an r1 row (NO policy key) enters without writing a fake value — the snapshot reads back undefined, never null', async () => {
    const store = getDefaultStore()
    render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
    await screen.findByTestId('app-topbar')

    const { fileEditPolicy: _dropped, ...r1Row } = R3_ROW
    await act(async () => {
      await enterProjectLightweight(ACCOUNT_ID, r1Row, store)
    })

    expect(projectTabOf(store)?.project?.fileEditPolicy).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(projectTabOf(store)?.project ?? {}, 'fileEditPolicy')).toBe(false)
    await waitFor(() => {
      const ref = getActiveProjectFor(ACCOUNT_ID, SPACE_ID)
      expect(ref?.projectId).toBe(PROJECT_ID)
      expect(Object.prototype.hasOwnProperty.call(ref ?? {}, 'fileEditPolicy')).toBe(false)
    })
  })
})

describe('ProjectSettingsView renders the 文件权限 single choice for the pipeline row (POO-358, B1 ①)', () => {
  it('the r3 row (managers) shows both radio options with 仅管理员可编辑 checked', async () => {
    const { ProductSpaceProvider: Provider } = await import('@/context/ProductSpaceContext')
    const { ProjectSettingsView } = await import('../ProjectSettingsView')
    const onSaved = mock(() => {})
    render(createElement(
      I18nextProvider,
      { i18n },
      createElement(Provider as unknown as (props: Record<string, unknown>) => React.ReactElement, {
        value: ENTERPRISE_VALUE,
      }, createElement(ProjectSettingsView as unknown as (props: Record<string, unknown>) => React.ReactElement, {
        project: { ...R3_ROW, memberCount: 2, createdByAccountId: ACCOUNT_ID, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
        canManage: true,
        onSaved,
      })),
    ))

    // The field renders with BOTH options; the row's r3 answer (managers)
    // is the checked one — this is the settings-side consumer B1 protects.
    expect(screen.getByTestId('project-settings-file-edit-policy')).toBeTruthy()
    expect(screen.getByTestId('project-settings-file-edit-policy-everyone').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('project-settings-file-edit-policy-managers').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('project-settings-file-edit-policy-managers').textContent).toContain(i18n.t('projectSettings.fileEditPolicy.option.managers'))
  })
})
