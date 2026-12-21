import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createContext, createElement, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  recordProjectVisit,
} from '@/lib/project-directory'
import { projectPanelIntentAtom } from '@/atoms/project-panel-intents'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { setActiveProject } from '@/components/projects/projects-bus'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'
const { AppShellProvider: ShellProvider } = await import('@/context/AppShellContext')

/**
 * POO-430 U3 — the home card hover layer, in isolation:
 *
 * - the ⋯ trigger and the 继续/开始 text button are hover/keyboard-revealed
 *   (group-hover / group-focus-within) — the card's own hover chrome is kept;
 * - the ⋯ menu content: both space kinds carry 置顶/重命名/项目设置; the
 *   former roleMine header line (「我在这个项目是{{role}}」) is GONE —
 *   POO-430 Fix-B adjudication: role display defers to the upcoming
 *   background member avatar card and the composed sentence does not survive
 *   every locale's grammar; an enterprise row additionally carries 成员,
 *   a personal row does not;
 * - 置顶 writes the U1 pin record and the directory re-sorts (pins first);
 *   the label flips to 取消置顶 (and back);
 * - POO-430 Fix-A (review): 重命名 and 项目设置 enter the project PLAINLY (no
 *   targetSessionId) carrying the settings intent — enqueued INSIDE the enter
 *   handler on the success path (an aborted entry clears it, an entry whose
 *   lightweight guard refuses leaves NO residue);
 * - 成员 carries the members intent (STRICTLY enterprise — a kindless space
 *   hides the item, mirroring the ChatPage consumer gate);
 * - a menu activation NEVER also fires the whole-card entry: no propagation
 *   fence anymore — the cards' own onClick/onKeyDown DISCRIMINATE the target
 *   (any nested button/menu control keeps its event), which also restores
 *   window-level shortcuts while the menu holds focus.
 *
 * The Radix dropdown primitives are inert stand-ins (the established
 * interaction-harness trick) so menu items render in the DOM without portals;
 * the item mock wires onSelect→onClick so clicks exercise the REAL handlers.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// Plain-DOM menu stand-ins (same pattern as WorkbenchAccountMenu.structure /
// AssetRow.interaction): the content is always "open", items are buttons.
// Every named binding of the two modules is provided statically — consumers
// in this module graph import them eagerly (workbench-controls pulls the two
// Content primitives).
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: (props: { children?: ReactNode }) => props.children,
  DropdownMenuPortal: (props: { children?: ReactNode }) => props.children,
  DropdownMenuTrigger: (props: { children?: ReactNode }) => props.children,
  DropdownMenuContent: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuGroup: (props: { children?: ReactNode }) => props.children,
  DropdownMenuLabel: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuItem: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuCheckboxItem: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuRadioGroup: (props: { children?: ReactNode }) => props.children,
  DropdownMenuRadioItem: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuSeparator: () => createElement('hr'),
  DropdownMenuShortcut: (props: { children?: ReactNode }) => createElement('span', null, props.children),
  DropdownMenuSub: (props: { children?: ReactNode }) => props.children,
  DropdownMenuSubTrigger: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuSubContent: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  DropdownMenu: (props: { children?: ReactNode }) => props.children,
  DropdownMenuTrigger: (props: { children?: ReactNode }) => props.children,
  DropdownMenuSub: (props: { children?: ReactNode }) => props.children,
  DropdownMenuShortcut: (props: { children?: ReactNode }) => createElement('span', null, props.children),
  StyledDropdownMenuContent: (props: { children?: ReactNode; sideOffset?: number } & Record<string, unknown>) => {
    const { sideOffset: _sideOffset, ...rest } = props
    return createElement('div', rest, props.children)
  },
  StyledDropdownMenuItem: (props: { children?: ReactNode; onSelect?: () => void } & Record<string, unknown>) => {
    const { onSelect, ...rest } = props
    return createElement('button', { type: 'button', ...rest, onClick: onSelect }, props.children)
  },
  StyledDropdownMenuSeparator: () => createElement('hr'),
  StyledDropdownMenuSubTrigger: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  StyledDropdownMenuSubContent: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
}))

GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastErrorSpy = jest.fn()
const openApp = jest.fn()
// The production entry path must be observable — override ONLY
// enterProjectLightweight, keeping every other export of the real module.
// The return is a widened `unknown`: the Fix-A intent tests resolve a LIVE
// tab ref (the success path keeps the intent pending), the default stays
// null (the abort path clears it).
const enterProjectLightweightSpy = jest.fn(
  async (..._args: unknown[]): Promise<unknown> => null,
)

let appCatalogHook: any
let pmListProjects: jest.Mock

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps: [],
    openApp,
    removeApp: async () => {},
    isReady: true,
  }),
  useOptionalTabShell: () => ({
    installedApps: [],
    openApp,
    removeApp: async () => {},
    isReady: true,
  }),
}))

mock.module('@/contexts/NavigationContext', () => ({
  NavigationContext: createContext<unknown>(null),
  useNavigation: () => {
    throw new Error('not used here')
  },
}))

mock.module('@/hooks/useAppCatalog', () => ({
  useAppCatalog: () => appCatalogHook,
}))

mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
    success: jest.fn(),
  },
}))

const realEnterProject = await import('@/components/projects/enter-project')
mock.module('@/components/projects/enter-project', () => ({
  ...realEnterProject,
  enterProjectLightweight: (...args: unknown[]) => enterProjectLightweightSpy(...(args as [])),
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { HomePage } = await import('../HomePage')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')
const jotaiStore = getDefaultStore()

const R3_VERSION = 'poo196-client-enterprise-r3'
const ACCOUNT_ID = 'account-card-menu'
const PERSONAL_ID = 'space-personal-menu'
const CURRENT_ORG_ID = 'space-org-menu'
const ORG_ENTERPRISE_ID = 'ent-org-menu'
const PIN_STORAGE_KEY = `poo196.projects:pin-order:${ACCOUNT_ID}`
const DAY_MS = 86_400_000

/** Installs the pm:listProjects fixture. */
function installProjectDirectory(projects: Array<Record<string, unknown>>) {
  pmListProjects.mockImplementation(async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects,
  }))
}

function sessionMeta(input: {
  id: string
  projectId?: string
  name?: string
  preview?: string
  lastFinalMessageId?: string
  lastMessageAt?: number
  createdAt?: number
  hidden?: boolean
  isArchived?: boolean
}): Record<string, unknown> {
  return { workspaceId: 'ws-card-menu', ...input }
}

function installSessions(metas: Array<Record<string, unknown>>): void {
  jotaiStore.set(sessionMetaMapAtom, new Map(metas.map(meta => [meta.id as string, meta as never])))
}

beforeEach(async () => {
  localStorage.clear()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  enterProjectLightweightSpy.mockReset()
  enterProjectLightweightSpy.mockImplementation(async () => null)
  realEnterProject.__resetProjectLandingTargetsForTests()
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
  jotaiStore.set(projectPanelIntentAtom, null)
  setActiveProject(null)
  installSessions([])
  pmListProjects = jest.fn(async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects: [],
  }))
  ;(window as any).electronAPI = {
    ...((window as any).electronAPI ?? {}),
    pmListProjects: (...args: unknown[]) => pmListProjects(...(args as [])),
    pmListProductSpacesR3: async () => ({
      contractVersion: R3_VERSION,
      spaces: { contractVersion: '1', personalProductSpaceId: PERSONAL_ID, productSpaces: [] },
      enterpriseSummaries: [],
    }),
  }
  appCatalogHook = {
    productSpace: null,
    state: {
      catalog: null,
      loading: false,
      refreshing: false,
      warningCode: null,
      errorCode: null,
      statusErrorCode: null,
      statusErrorScopeKeys: {},
      statusLoadingScopeKeys: {},
      accessMode: null,
      statuses: {},
      creatorCircles: [],
      host: null,
      installStates: {},
    },
    sync: async () => {},
    install: async () => {},
    start: async () => ({ appId: 'unused', version: '1.0.0', url: 'http://127.0.0.1:1', port: 1 }),
    stop: async () => {},
    uninstall: async () => {},
    cancelInstall: async () => {},
    getLogs: async () => '',
    resolveLaunch: async () => { throw new Error('not used here') },
    resolveRemoteUrl: async () => 'https://trusted.example.com',
    getInstallState: () => undefined,
    installProductSpaceBundle: async () => {},
    uninstallProductSpaceBundle: async () => {},
    scopeKeyForApp: () => 'unused',
    refreshRuntimeStatuses: async () => {},
    refreshProductSpaceInstallStates: async () => {},
    creatorCircles: [],
  }
  await i18n.changeLanguage('zh-Hans')
})

afterEach(() => {
  setActiveProject(null)
  realEnterProject.__resetProjectLandingTargetsForTests()
  installSessions([])
  jotaiStore.set(projectPanelIntentAtom, null)
  cleanup()
})

function enterpriseSpace(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'enterprise',
    enterpriseId: `ent-${id}`,
    name,
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${id}` },
    ...overrides,
  }
}

function personalSpace() {
  return { id: PERSONAL_ID, kind: 'personal', name: '我的个人空间', accessMode: 'active', payer: { kind: 'account' } }
}

function projectSummary(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: CURRENT_ORG_ID,
    name,
    myRole: 'owner',
    memberCount: 2,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    ...overrides,
  }
}

function homeTree(
  productSpaces: Array<Record<string, unknown>>,
  overrides: { accountId?: string; activeSpace?: Record<string, unknown> } = {},
): ReactElement {
  const accountId = overrides.accountId ?? ACCOUNT_ID
  const activeSpace = overrides.activeSpace ?? enterpriseSpace(CURRENT_ORG_ID, '当前组织')
  const value = {
    accountId,
    activeProductSpaceId: activeSpace.id as string,
    activeProductSpace: activeSpace,
    productSpaces,
    allProductSpaces: productSpaces,
    personalProductSpaceId: PERSONAL_ID,
    productSpaceContextKey: createProductSpaceContextKey(accountId, activeSpace.id as string),
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
  appCatalogHook.productSpace = value
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage, {})),
    ),
  }) as ReactElement
}

function workCard(projectId: string): HTMLElement {
  return screen.getAllByTestId('home-project-card')
    .find(candidate => candidate.getAttribute('data-product-space-id') === projectId)!
}

// =============================================================================
// Hover/keyboard reveal
// =============================================================================

describe('POO-430 U3 — 悬停显隐（⋯ 与 继续/开始 按钮）', () => {
  it('横卡与工作卡都是 group 卡：⋯ 按钮 28px 方、默认透明、group-hover/group-focus-within 浮现，aria-label=更多操作', async () => {
    installProjectDirectory([projectSummary('pj-hover', '悬停项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    const card = workCard('pj-hover')
    expect(card.className).toContain('group')
    // POO-434 U2: the card hover is the border tint only — no lift, no shadow.
    expect(card.className).toContain('hover:border-foreground-20')
    expect(card.className).not.toContain('-translate-y')
    expect(card.className).not.toContain('shadow-middle')
    expect(card.className).not.toContain('shadow-xs')

    const menu = card.querySelector('[data-testid="home-project-menu"]') as HTMLButtonElement
    expect(menu.getAttribute('aria-label')).toBe('更多操作')
    expect(menu.className).toContain('size-[28px]')
    expect(menu.className).toContain('opacity-0')
    expect(menu.className).toContain('group-hover:opacity-100')
    expect(menu.className).toContain('group-focus-within:opacity-100')
    expect(menu.className).toContain('focus-visible:opacity-100')

    const continueMenu = screen.getByTestId('home-continue-card')
      .querySelector('[data-testid="home-project-menu"]') as HTMLButtonElement
    expect(continueMenu.className).toContain('group-hover:opacity-100')
    expect(continueMenu.className).toContain('group-focus-within:opacity-100')
    expect(screen.getByTestId('home-continue-card').className).toContain('group')
  })

  it('工作卡右下角继续/开始文字按钮同款显隐：有真实会话=继续对话，没有=开始对话', async () => {
    installProjectDirectory([
      projectSummary('pj-talked', '聊过项目'),
      projectSummary('pj-fresh', '全新项目'),
    ])
    installSessions([
      sessionMeta({
        id: 's-talked',
        projectId: 'pj-talked',
        name: '聊过的会话',
        preview: '聊过的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: Date.now() - DAY_MS,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    const talked = workCard('pj-talked').querySelector('[data-testid="home-project-resume"]') as HTMLButtonElement
    const fresh = workCard('pj-fresh').querySelector('[data-testid="home-project-resume"]') as HTMLButtonElement
    expect(talked.textContent).toBe('继续对话')
    expect(fresh.textContent).toBe('开始对话')
    for (const button of [talked, fresh]) {
      expect(button.className).toContain('opacity-0')
      expect(button.className).toContain('group-hover:opacity-100')
      expect(button.className).toContain('group-focus-within:opacity-100')
    }
  })
})

// =============================================================================
// Menu contents (enterprise vs personal)
// =============================================================================

describe('POO-430 U3 — ⋯ 菜单内容', () => {
  it('企业空间：无 roleMine 头行（Fix-B 移除），置顶/重命名/项目设置/成员都在且菜单项都有可见文字', async () => {
    installProjectDirectory([projectSummary('pj-owner', '负责项目', { myRole: 'owner' })])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    const card = workCard('pj-owner')
    // The roleMine header line is gone (POO-430 Fix-B): no menu-role label
    // in either space kind — the menu opens straight on the items.
    expect(card.querySelector('[data-testid="home-project-menu-role"]')).toBeNull()
    expect(card.textContent).not.toContain('我在这个项目是')
    expect(card.querySelector('[data-testid="home-project-menu-pin"]')?.textContent).toBe('置顶')
    expect(card.querySelector('[data-testid="home-project-menu-rename"]')?.textContent).toBe('重命名')
    expect(card.querySelector('[data-testid="home-project-menu-settings"]')?.textContent).toBe('项目设置')
    expect(card.querySelector('[data-testid="home-project-menu-members"]')?.textContent).toBe('成员')
  })

  it('个人空间：同样无 roleMine 头行、无成员项，置顶/重命名/项目设置照常', async () => {
    pmListProjects.mockImplementation(async () => ({
      contractVersion: 'poo205-contract-r1',
      projects: [
        projectSummary('pj-p', '个人项目', { organizationEnterpriseId: undefined, organizationProductSpaceId: PERSONAL_ID }),
      ],
    }))
    render(homeTree([], { activeSpace: personalSpace() }))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    const card = workCard('pj-p')
    expect(card.querySelector('[data-testid="home-project-menu-role"]')).toBeNull()
    expect(card.textContent).not.toContain('我在这个项目是')
    expect(card.querySelector('[data-testid="home-project-menu-members"]')).toBeNull()
    expect(card.querySelector('[data-testid="home-project-menu-pin"]')?.textContent).toBe('置顶')
    expect(card.querySelector('[data-testid="home-project-menu-rename"]')?.textContent).toBe('重命名')
    expect(card.querySelector('[data-testid="home-project-menu-settings"]')?.textContent).toBe('项目设置')
  })
})

// =============================================================================
// Pin / unpin
// =============================================================================

describe('POO-430 U3 — 置顶/取消置顶', () => {
  it('置顶：写入 pin-order 存储，目录重排（置顶首位），文案翻转为取消置顶', async () => {
    // B visited (sorts first by recency), A never visited (name fallback).
    recordProjectVisit(ACCOUNT_ID, 'pj-b', Date.now() - DAY_MS)
    installProjectDirectory([
      projectSummary('pj-a', '甲项目'),
      projectSummary('pj-b', '乙项目'),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))
    expect(screen.getAllByTestId('home-project-card')[0]?.getAttribute('data-product-space-id')).toBe('pj-b')

    // Pin A from its card menu.
    fireEvent.click(workCard('pj-a').querySelector('[data-testid="home-project-menu-pin"]')!)

    // The U1 lib wrote the per-account pin record…
    const stored = JSON.parse(localStorage.getItem(PIN_STORAGE_KEY) ?? '{}') as Record<string, number>
    expect(Object.keys(stored)).toContain('pj-a')

    // …and the directory re-sorted WITHOUT a remount: A leads the grid.
    // POO-430 Fix-B: the pin re-orders the GRID only — the continue card
    // stays on the visit-order leader (pj-b), a pin must not monopolize
    // 「继续上次」.
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')[0]?.getAttribute('data-product-space-id')).toBe('pj-a'))
    expect(screen.getByTestId('home-continue-card').getAttribute('data-product-space-id')).toBe('pj-b')

    // The menu label flipped on the pinned card.
    expect(workCard('pj-a').querySelector('[data-testid="home-project-menu-pin"]')?.textContent).toBe('取消置顶')
    expect(workCard('pj-b').querySelector('[data-testid="home-project-menu-pin"]')?.textContent).toBe('置顶')
  })

  it('取消置顶：再点一次删除 pin 记录，顺序回落（按最近访问乙在前）', async () => {
    recordProjectVisit(ACCOUNT_ID, 'pj-b', Date.now() - DAY_MS)
    installProjectDirectory([
      projectSummary('pj-a', '甲项目'),
      projectSummary('pj-b', '乙项目'),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    fireEvent.click(workCard('pj-a').querySelector('[data-testid="home-project-menu-pin"]')!)
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')[0]?.getAttribute('data-product-space-id')).toBe('pj-a'))

    fireEvent.click(workCard('pj-a').querySelector('[data-testid="home-project-menu-pin"]')!)
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')[0]?.getAttribute('data-product-space-id')).toBe('pj-b'))
    expect(workCard('pj-a').querySelector('[data-testid="home-project-menu-pin"]')?.textContent).toBe('置顶')
    const stored = JSON.parse(localStorage.getItem(PIN_STORAGE_KEY) ?? '{}') as Record<string, number>
    expect(Object.keys(stored)).not.toContain('pj-a')
  })
})

// =============================================================================
// Panel intents (settings / members) + enter
// =============================================================================

describe('POO-430 U3 + Fix-A（审查修复）— 重命名/项目设置/成员 的意图链路', () => {
  it('重命名与项目设置都=成功路径入队 settings intent + 普通进入（不带 targetSessionId）', async () => {
    // Fix-A: the enqueue rides the SUCCESS path — the enter call resolves a
    // live tab ref, so the intent stays pending for the consumer.
    enterProjectLightweightSpy.mockImplementation(async () => ({ tabOpened: true }))
    installProjectDirectory([projectSummary('pj-menu', '菜单项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    fireEvent.click(workCard('pj-menu').querySelector('[data-testid="home-project-menu-rename"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    // By the time the entry executed, the intent is already in the atom
    // (enqueued immediately before the call — never before the guards).
    // POO-430 Fix-B: 重命名's intent carries focus: 'name' — the sidebar's
    // settings dialog opens with the name input focused.
    expect(jotaiStore.get(projectPanelIntentAtom)).toMatchObject({ projectId: 'pj-menu', intent: 'settings', focus: 'name' })
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({ id: 'pj-menu' })
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toBeUndefined()

    // 项目设置: same intent, a NEW nonce (close the dialog and click again
    // must re-fire the consumer).
    const firstNonce = jotaiStore.get(projectPanelIntentAtom)?.nonce
    fireEvent.click(workCard('pj-menu').querySelector('[data-testid="home-project-menu-settings"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(2))
    // 项目设置: same intent WITHOUT the focus hint — a plain settings open
    // never steals the focus (Fix-B).
    expect(jotaiStore.get(projectPanelIntentAtom)).toMatchObject({ projectId: 'pj-menu', intent: 'settings' })
    expect(jotaiStore.get(projectPanelIntentAtom)?.focus).toBeUndefined()
    expect(jotaiStore.get(projectPanelIntentAtom)?.nonce).toBe((firstNonce ?? 0) + 1)
  })

  it('POO-430 Fix-A：进入中止（lightweight entry 返回 null）→ 意图被清空，无残留', async () => {
    // The DEFAULT spy returns null — an aborted entry. The review's core
    // scenario: the old order enqueued BEFORE the entry, so an abort left
    // the intent pending and the NEXT visit to that project popped a
    // surprise panel. The success-path enqueue + null-abort clear leaves
    // nothing behind.
    installProjectDirectory([projectSummary('pj-abort', '中止项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    fireEvent.click(workCard('pj-abort').querySelector('[data-testid="home-project-menu-rename"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    // The atom ended null: no consumer ever sees the dead intent.
    expect(jotaiStore.get(projectPanelIntentAtom)).toBeNull()
  })

  it('成员=成功路径入队 members intent（仅企业空间有该项；kindless 空间菜单无成员）', async () => {
    enterProjectLightweightSpy.mockImplementation(async () => ({ tabOpened: true }))
    installProjectDirectory([projectSummary('pj-members', '成员项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    fireEvent.click(workCard('pj-members').querySelector('[data-testid="home-project-menu-members"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(jotaiStore.get(projectPanelIntentAtom)).toMatchObject({ projectId: 'pj-members', intent: 'members' })
  })

  it('POO-430 Fix-A：成员项门收紧为 spaceKind===\'enterprise\'（kindless 空间不再显示成员项）', async () => {
    // A committed space whose kind cannot be verified (the catalog window
    // before productSpace lands): the cards render, but the members item —
    // and the intent behind it — must stay hidden, mirroring the ChatPage
    // consumer's enterprise gate (an unconsumable intent is a residue).
    pmListProjects.mockImplementation(async () => ({
      contractVersion: 'poo205-contract-r1',
      projects: [
        projectSummary('pj-unknown', '未知空间项目', { organizationEnterpriseId: undefined }),
      ],
    }))
    // The ACTIVE space rides the overrides (the first argument is the
    // directory list): a committed space with NO kind — the catalog-window
    // shape before productSpace's kind is verified.
    render(homeTree([], { activeSpace: { id: CURRENT_ORG_ID, name: '未知空间', accessMode: 'active' } }))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    const card = workCard('pj-unknown')
    expect(card.querySelector('[data-testid="home-project-menu-members"]')).toBeNull()
    // The role line's own non-personal gate is untouched; the pin item and
    // settings items stay.
    expect(card.querySelector('[data-testid="home-project-menu-pin"]')).toBeTruthy()
    expect(card.querySelector('[data-testid="home-project-menu-settings"]')).toBeTruthy()
  })

  it('菜单项点击不触发整卡进入：置顶点击零 enter；成员点击恰一次 enter（横卡同款不冒泡）', async () => {
    const twoHoursAgo = Date.now() - 2 * 3_600_000
    installProjectDirectory([
      projectSummary('pj-card', '整卡项目'),
      projectSummary('pj-second', '次位项目'),
    ])
    installSessions([
      sessionMeta({
        id: 's-card',
        projectId: 'pj-card',
        name: '整卡会话',
        preview: '整卡会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: twoHoursAgo,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    // 置顶 is a pure preference — no navigation, not even through the fence.
    fireEvent.click(workCard('pj-second').querySelector('[data-testid="home-project-menu-pin"]')!)
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // A work-card intent item enters EXACTLY once (no second, target-carrying
    // activation from the card's own onClick behind it).
    fireEvent.click(workCard('pj-second').querySelector('[data-testid="home-project-menu-members"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toBeUndefined()

    // The continue card carries a REAL conversation — its whole-card onClick
    // enters WITH the target. A menu item click through the fence would fire a
    // SECOND (plain) enter; the fence keeps it at exactly one.
    fireEvent.click(screen.getByTestId('home-continue-card').querySelector('[data-testid="home-project-menu-pin"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))

    // The work-card 继续 button DOES enter — with the forced target, once.
    fireEvent.click(workCard('pj-card').querySelector('[data-testid="home-project-resume"]')!)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(2))
    expect(enterProjectLightweightSpy.mock.calls[1]?.[1]).toMatchObject({ id: 'pj-card' })
    expect(enterProjectLightweightSpy.mock.calls[1]?.[3]).toEqual({ targetSessionId: 's-card' })
  })
})

// =============================================================================
// POO-430 Fix-A (review) — keyboard target discrimination
// =============================================================================

describe('POO-430 Fix-A — 卡片键盘激活按 target 判别', () => {
  it('键盘聚焦继续按钮按 Enter：整卡处理器不再劫持（无普通进入），按钮原生激活点击携带最近会话 target', async () => {
    // In a real browser Enter on a focused button fires the button's OWN
    // click (the activation default action) and THAT click carries the
    // forced target. The OLD card-level keydown preventDefault-ed the event
    // and ran a PLAIN enter instead — the target was lost. Happy-dom does
    // not synthesize the default action, so the harness asserts both halves:
    // the keydown itself enters nothing (the hijack is gone), and the
    // activation click the browser would fire enters WITH the target.
    installProjectDirectory([projectSummary('pj-keys', '键盘项目')])
    installSessions([
      sessionMeta({
        id: 's-keys',
        projectId: 'pj-keys',
        name: '键盘会话',
        preview: '键盘会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: Date.now() - 3_600_000,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    const resume = workCard('pj-keys').querySelector('[data-testid="home-project-resume"]') as HTMLButtonElement
    fireEvent.keyDown(resume, { key: 'Enter' })
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // The native activation click (Enter/Space default action) — carries the
    // most recent conversation target, NOT a plain entry.
    fireEvent.click(resume)
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toEqual({ targetSessionId: 's-keys' })
  })

  it('菜单项上按 Enter 不触发整卡进入（键盘激活交给菜单自身）', async () => {
    installProjectDirectory([projectSummary('pj-menu-keys', '菜单键盘项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    // The OLD card keydown hijacked Enter/Space from ANY descendant — a
    // keyboard walk into the menu fired a plain whole-card enter. With the
    // target discrimination the keydown on the menu item (a button) belongs
    // to the item.
    fireEvent.keyDown(workCard('pj-menu-keys').querySelector('[data-testid="home-project-menu-pin"]')!, { key: 'Enter' })
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // Space likewise.
    fireEvent.keyDown(workCard('pj-menu-keys').querySelector('[data-testid="home-project-menu-settings"]')!, { key: ' ' })
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
  })

  it('整卡自身仍响应 Enter/Space（target=卡片）', async () => {
    installProjectDirectory([projectSummary('pj-card-keys', '整卡键盘项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    fireEvent.keyDown(workCard('pj-card-keys'), { key: 'Enter' })
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toBeUndefined()

    fireEvent.keyDown(workCard('pj-card-keys'), { key: ' ' })
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(2))
    expect(enterProjectLightweightSpy.mock.calls[1]?.[3]).toBeUndefined()
  })
})

// =============================================================================
// Chats count adjudication (U2 遗留)
// =============================================================================

describe('POO-430 U3 — 对话数口径（hidden/archived 不计）', () => {
  it('工作卡与横卡的对话数过滤 hidden === true / isArchived === true 的会话', async () => {
    installProjectDirectory([projectSummary('pj-count', '计数项目')])
    installSessions([
      sessionMeta({ id: 's-1', projectId: 'pj-count', name: '可见会话', preview: '可见会话', lastFinalMessageId: 'm1', lastMessageAt: Date.now() - DAY_MS }),
      sessionMeta({ id: 's-2', projectId: 'pj-count', name: '隐藏会话', preview: '隐藏会话', lastFinalMessageId: 'm2', lastMessageAt: Date.now() - 2 * DAY_MS, hidden: true }),
      sessionMeta({ id: 's-3', projectId: 'pj-count', name: '归档会话', preview: '归档会话', lastFinalMessageId: 'm3', lastMessageAt: Date.now() - 3 * DAY_MS, isArchived: true }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    expect(workCard('pj-count').querySelector('[data-testid="home-project-chats"]')?.textContent).toBe('1 个对话')
  })

  it('纯函数 countProjectVisibleSessions：非本项目、undefined/null 标记都按可见计', async () => {
    const { countProjectVisibleSessions } = await import('@/lib/project-last-session')
    const metas = [
      { id: 'a', projectId: 'pj', hidden: true },
      { id: 'b', projectId: 'pj', isArchived: true },
      { id: 'c', projectId: 'pj' },
      { id: 'd', projectId: 'pj', hidden: false, isArchived: null },
      { id: 'e', projectId: 'other' },
    ]
    expect(countProjectVisibleSessions(metas, 'pj')).toBe(2)
    expect(countProjectVisibleSessions([], 'pj')).toBe(0)
  })
})
