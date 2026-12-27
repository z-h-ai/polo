import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { BrainLibraryListResult } from '../../../../shared/brain-library-types'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-562 (脑库卡 G) — the brain library management view, isolated (mount
 * recipe mirrors ConnectCard.states.interaction.isolated.tsx):
 *
 * - Two card groups: 内置 (the two built-ins, i18n labelKeys — never the raw
 *   identifier names — and NO delete buttons) and 沉淀 (personal / current-
 *   project subgroups, service order preserved — the view never re-sorts).
 * - Capability badges resolve through the i18n keys (只读/可写/可执行
 *   semantics), never the catalog English; no tier/model/cost copy anywhere.
 * - Evidence lines: batch vs repeat templates + ≤3 sample titles.
 * - Delete: hover-reveal button asks the destructive confirm; a failed
 *   delete KEEPS the dialog open with the per-code honest copy; a confirmed
 *   delete issues ONE delete RPC and refetches the list.
 * - Request shape: no project context → the `projectId` key is OMITTED
 *   (never null); with one → `{ projectId }`.
 * - Faces: empty state / the merged neutral 未配置 face (M2: deposit-off
 *   banner and the face are either/or — the banner shows only over a list
 *   WITH deposits) / SCOPE_REQUIRED placeholder (with a remembered projectId
 *   the view first auto-falls back to the personal layer — M5) / generic
 *   error + retry.
 * - Re-lists (S2): a same-context reload keeps the previous ready result
 *   mounted (no spinner swap, no scroll reset); the tab-activation signal
 *   (`active` prop) and a NOT_FOUND delete trigger re-lists too (S3). The
 *   keep-previous dimming is GATED on a completed load (复查): a FIRST load
 *   never dims / aria-busy.
 * - The last-active project memory rides the directory facts (S1): renamed
 *   (the production-wired updated event) → group title follows; the directory
 *   reconciliation — the REAL entry (reconcileOpenProjectTabs) — clears a
 *   remembered project the directory no longer lists → the 当前项目 group
 *   disappears.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// Register only when no window exists yet (shared bun test process).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const ACCOUNT_ID = 'account-brain'
const SPACE_ID = 'space-brain'
const PROJECT_ID = 'prj_11111111-2222-3333-4444-555555555555'

const brainLibraryList = jest.fn(async (_request?: unknown): Promise<BrainLibraryListResult> => {
  throw new Error('brainLibraryList not stubbed')
})
const brainLibraryDelete = jest.fn(async (_request?: unknown): Promise<void> => {})

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { BrainLibraryView, deleteFailureText } = await import('../BrainLibraryView')
const {
  publishProjectRemoved,
  publishProjectUpdated,
  setActiveProject,
  __resetLastActiveProjectForTests,
} = await import('@/components/projects/projects-bus')
// S1（复查）真实入口：目录对账（生产路径 reconcileOpenProjectTabs）驱动
// 记忆清理——removed 侧的行为不再靠直接调 bus 函数背书。
const { createStore } = await import('jotai/vanilla')
const { reconcileOpenProjectTabs } = await import('@/components/projects/reconcile')

function builtin(): BrainLibraryListResult['builtin'] {
  return [
    { id: 'builtin:scout', name: '探查', layer: 'builtin', capability: 'read', createdAt: 0, labelKey: 'brainLibrary.builtin.scout' },
    { id: 'builtin:general', name: '通用', layer: 'builtin', capability: 'bash', createdAt: 0, labelKey: 'brainLibrary.builtin.general' },
  ]
}

function personalEntry(overrides: Partial<BrainLibraryListResult['personal'][number]> = {}): BrainLibraryListResult['personal'][number] {
  return {
    id: 'dep_personal1',
    name: '跑回归脚本',
    layer: 'personal',
    capability: 'bash',
    createdAt: 1_700_000_000_000,
    evidence: { trigger: 'batch', at: 1_700_000_000_000, completedCount: 5, windowDays: 0, batchTotal: 5, sampleTitles: ['修一下构建', '跑回归脚本', '更新快照'] },
    ...overrides,
  }
}

function projectEntry(overrides: Partial<NonNullable<BrainLibraryListResult['project']>[number]> = {}): NonNullable<BrainLibraryListResult['project']>[number] {
  return {
    id: 'dep_project1',
    name: '整理周报',
    layer: 'project',
    capability: 'write',
    createdAt: 1_700_000_100_000,
    evidence: { trigger: 'repeat', at: 1_700_000_100_000, completedCount: 6, sessionCount: 3, windowDays: 30, sampleTitles: ['整理周报'] },
    ...overrides,
  }
}

function readyResult(overrides: Partial<BrainLibraryListResult> = {}): BrainLibraryListResult {
  return { depositEnabled: true, builtin: builtin(), personal: [], project: null, ...overrides }
}

/** 卡 F wire 的 SCOPE_REQUIRED（栅未提交/窗口无工作区族）——错误桥的码面。 */
function scopeRequiredError(): Error {
  const failure = new Error('polo-rpc-code:BRAIN_LIBRARY_SCOPE_REQUIRED:fence')
  ;(failure as { code?: string }).code = 'BRAIN_LIBRARY_SCOPE_REQUIRED'
  return failure
}

function notFoundError(): Error {
  const failure = new Error('polo-rpc-code:BRAIN_LIBRARY_NOT_FOUND:missing')
  ;(failure as { code?: string }).code = 'BRAIN_LIBRARY_NOT_FOUND'
  return failure
}

function viewTree(active = true): ReactElement {
  return createElement(ProductSpaceProvider, {
    value: spaceValue() as never,
    children: createElement(I18nextProvider, { i18n }, createElement(BrainLibraryView, { active })),
  }) as ReactElement
}

function spaceValue() {
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: SPACE_ID,
    activeProductSpace: {
      id: SPACE_ID,
      kind: 'personal',
      name: 'Brain 空间',
      accessMode: 'active',
      payer: { kind: 'account' },
    },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: SPACE_ID,
    productSpaceContextKey: createProductSpaceContextKey(ACCOUNT_ID, SPACE_ID),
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
}

async function renderView(): Promise<void> {
  render(viewTree())
  await waitFor(() => expect(screen.getByTestId('brain-library-view')).toBeTruthy())
}

beforeEach(async () => {
  brainLibraryList.mockClear()
  brainLibraryDelete.mockClear()
  brainLibraryDelete.mockImplementation(async () => {})
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      brainLibraryList: (...args: unknown[]) => brainLibraryList(...(args as [])),
      brainLibraryDelete: (...args: unknown[]) => brainLibraryDelete(...(args as [])),
    },
  })
  // The last-active project memory is module-level and NEVER auto-resets in
  // production (it survives tab switches by design) — isolated tests reset
  // it so each test's request shape reflects its own setup only.
  __resetLastActiveProjectForTests()
  setActiveProject(null)
  await i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
  __resetLastActiveProjectForTests()
  setActiveProject(null)
})

describe('POO-562 内置组：labelKey 与能力徽标，无删除', () => {
  it('两卡恒在，标题来自 i18n labelKey（非内置名），徽标走 i18n 键', async () => {
    brainLibraryList.mockImplementation(async () => readyResult())
    await renderView()

    const scout = screen.getByTestId('brain-library-card-builtin:scout')
    const general = screen.getByTestId('brain-library-card-builtin:general')
    expect(scout.textContent).toContain(i18n.t('brainLibrary.builtin.scout'))
    expect(general.textContent).toContain(i18n.t('brainLibrary.builtin.general'))
    // 内置名（「探查」「通用」引用标识符）绝不直接渲染。
    expect(scout.textContent).not.toContain('探查')
    expect(general.textContent).not.toContain('通用')
    expect(screen.getByTestId('brain-library-capability-builtin:scout').textContent)
      .toBe(i18n.t('brainLibrary.capability.read'))
    expect(screen.getByTestId('brain-library-capability-builtin:general').textContent)
      .toBe(i18n.t('brainLibrary.capability.bash'))
    // 内置无删除入口。
    expect(screen.queryByTestId('brain-library-delete-builtin:scout')).toBeNull()
    expect(screen.queryByTestId('brain-library-delete-builtin:general')).toBeNull()
  })

  it('界面任何位置不出现 tier / 档位 / 费用 / 目录英文徽标', async () => {
    brainLibraryList.mockImplementation(async () => readyResult({
      personal: [personalEntry()],
    }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy())
    const text = document.body.textContent ?? ''
    expect(text).not.toContain('tier')
    expect(text).not.toContain('档位')
    expect(text).not.toContain('费用')
    // catalog 英文（subAgentCapabilityLabel 的模型侧文案）不得直接渲染。
    expect(text).not.toContain('file-write plus shell')
    expect(text).not.toContain('read-only.')
  })
})

describe('POO-562 沉淀组：分组、证据文案、层内顺序', () => {
  it('个人/当前项目两组各归其位，service 层序保持（视图不重排）', async () => {
    brainLibraryList.mockImplementation(async () => readyResult({
      personal: [
        personalEntry({ id: 'dep_p_new', createdAt: 2, name: '较新条目' }),
        personalEntry({ id: 'dep_p_old', createdAt: 1, name: '较旧条目' }),
      ],
      project: [projectEntry()],
    }))
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    await renderView()

    await waitFor(() => expect(screen.getByTestId('brain-library-subgroup-project')).toBeTruthy())
    const subgroup = screen.getByTestId('brain-library-subgroup-personal')
    expect(subgroup.textContent).toContain(i18n.t('brainLibrary.group.personal'))
    expect(document.body.textContent).toContain(i18n.t('brainLibrary.group.project', { name: 'Alpha 项目' }))
    // 输入顺序即 DOM 顺序（service 层已降序——渲染端不自行排序）。
    const ids = Array.from(subgroup.querySelectorAll('[data-brain-layer="personal"]'))
      .map(card => card.getAttribute('data-testid'))
    expect(ids).toEqual(['brain-library-card-dep_p_new', 'brain-library-card-dep_p_old'])
    expect(screen.getByTestId('brain-library-card-dep_project1').getAttribute('data-brain-layer')).toBe('project')
  })

  it('batch 证据文案 + ≤3 样例标题；repeat 证据文案走天数/会话模板', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult({
      personal: [personalEntry({
        evidence: { trigger: 'batch', at: 1, completedCount: 5, windowDays: 0, batchTotal: 5, sampleTitles: ['甲', '乙', '丙', '丁'] },
      })],
      project: [projectEntry()],
    }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-samples-dep_personal1')).toBeTruthy())

    expect(document.body.textContent).toContain(
      i18n.t('brainLibrary.evidence.batch', { count: 5 }),
    )
    const samples = screen.getByTestId('brain-library-samples-dep_personal1')
    expect(samples.children.length).toBe(3)
    expect(samples.textContent).toContain('甲')

    const projectSamples = screen.getByTestId('brain-library-samples-dep_project1')
    expect(document.body.textContent).toContain(
      i18n.t('brainLibrary.evidence.repeat', { days: 30, sessions: 3, count: 6 }),
    )
    expect(projectSamples.textContent).toContain('整理周报')
  })
})

describe('POO-562 请求形状与当前项目上下文', () => {
  it('无项目上下文：projectId 键整体省略（不是 null）', async () => {
    brainLibraryList.mockImplementation(async () => readyResult())
    await renderView()
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(1))
    const request = brainLibraryList.mock.calls[0]?.[0]
    expect(request).toEqual({})
    expect(Object.keys(request as object)).not.toContain('projectId')
  })

  it('有项目上下文（lastActiveProject + 当前空间围栏）：请求携带 { projectId }', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult({ project: [] }))
    await renderView()
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(1))
    expect(brainLibraryList.mock.calls[0]?.[0]).toEqual({ projectId: PROJECT_ID })
  })

  it('跨空间的记忆被围栏挡住：退回个人层形态（projectId 键省略）', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: 'space-elsewhere',
      projectId: PROJECT_ID,
      name: '别的空间的项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult())
    await renderView()
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(1))
    expect(Object.keys(brainLibraryList.mock.calls[0]?.[0] as object)).not.toContain('projectId')
  })

  it('跨账号的记忆被围栏挡住：同样退回个人层形态（projectId 键省略）', async () => {
    setActiveProject({
      accountId: 'account-someone-else',
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: '别人账号的项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult())
    await renderView()
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(1))
    expect(brainLibraryList.mock.calls[0]?.[0]).toEqual({})
  })
})

describe('POO-562 删除流：确认、失败不关、成功重列', () => {
  it('先不删：取消后零 RPC；确认：个人层删除不带 projectId 键，随后重列', async () => {
    brainLibraryList.mockImplementation(async () => readyResult({ personal: [personalEntry()] }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-delete-dep_personal1')).toBeTruthy())

    fireEvent.click(screen.getByTestId('brain-library-delete-dep_personal1'))
    const dialog = await screen.findByTestId('brain-library-delete-confirm')
    expect(dialog.textContent).toContain(i18n.t('brainLibrary.deleteConfirmTitle', { name: '跑回归脚本' }))
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('brain-library-delete-confirm')).toBeNull())
    expect(brainLibraryDelete).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('brain-library-delete-dep_personal1'))
    await screen.findByTestId('brain-library-delete-confirm')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(brainLibraryDelete).toHaveBeenCalledTimes(1))
    const request = brainLibraryDelete.mock.calls[0]?.[0]
    expect(request).toEqual({ layer: 'personal', id: 'dep_personal1' })
    expect(Object.keys(request as object)).not.toContain('projectId')
    // 确认框关闭 + 重列（第二次 list 调用）。
    await waitFor(() => expect(screen.queryByTestId('brain-library-delete-confirm')).toBeNull())
    await waitFor(() => expect(brainLibraryList.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it('项目层删除携带 { layer, id, projectId }；失败对话框不关＋按码如实提示', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult({ project: [projectEntry()] }))
    const failure = new Error('polo-rpc-code:BRAIN_LIBRARY_DELETE_FAILED:denied')
    ;(failure as { code?: string }).code = 'BRAIN_LIBRARY_DELETE_FAILED'
    brainLibraryDelete.mockImplementation(async () => { throw failure })
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-delete-dep_project1')).toBeTruthy())

    fireEvent.click(screen.getByTestId('brain-library-delete-dep_project1'))
    await screen.findByTestId('brain-library-delete-confirm')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(brainLibraryDelete).toHaveBeenCalledTimes(1))
    expect(brainLibraryDelete.mock.calls[0]?.[0]).toEqual({
      layer: 'project',
      id: 'dep_project1',
      projectId: PROJECT_ID,
    })
    // 失败：对话框保持打开，错误文案如实（含「属于其他账号」口径）。
    await waitFor(() => {
      const dialog = screen.getByTestId('brain-library-delete-confirm')
      expect(dialog.textContent).toContain(i18n.t('brainLibrary.deleteFailed.deleteFailed'))
      expect(dialog.textContent).toContain('another account')
    })
    expect(brainLibraryList.mock.calls.length).toBe(1)
  })

  it('删除得 NOT_FOUND（档案已不存在/损坏）：对话框照常按码提示不关，且触发自动重列（幽灵条目消失）', async () => {
    brainLibraryList
      .mockImplementationOnce(async () => readyResult({ personal: [personalEntry()] }))
      .mockImplementationOnce(async () => readyResult())
    brainLibraryDelete.mockImplementation(async () => { throw notFoundError() })
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-delete-dep_personal1')).toBeTruthy())

    fireEvent.click(screen.getByTestId('brain-library-delete-dep_personal1'))
    await screen.findByTestId('brain-library-delete-confirm')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(brainLibraryDelete).toHaveBeenCalledTimes(1))

    // S3: NOT_FOUND 自动重列（第二次 list）。
    await waitFor(() => expect(brainLibraryList.mock.calls.length).toBe(2))
    // 对话框契约不变：throw 保留对话框，文案为 notFound 按码口径。
    expect(screen.getByTestId('brain-library-delete-confirm')).toBeTruthy()
    expect(screen.getByTestId('brain-library-delete-confirm').textContent)
      .toContain(i18n.t('brainLibrary.deleteFailed.notFound'))
    // 重列落地：屏幕上不再为幽灵条目背书。
    await waitFor(() => expect(screen.queryByTestId('brain-library-card-dep_personal1')).toBeNull())
  })

  it('遮蔽复现（卡 F 界面须知 5）：删除项目层条目后重列，被遮蔽的个人层同名条目复现', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    // 遮蔽数据：同名条目在两层并存，wire 只给项目层（个人层被遮蔽不可见）。
    brainLibraryList
      .mockImplementationOnce(async () => readyResult({
        project: [projectEntry({ name: '跑回归脚本' })],
      }))
      .mockImplementationOnce(async () => readyResult({
        personal: [personalEntry()],
      }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_project1')).toBeTruthy())
    // 遮蔽期：个人层同名条目不可见（「空」的下层不呈现）。
    expect(screen.queryByTestId('brain-library-card-dep_personal1')).toBeNull()

    fireEvent.click(screen.getByTestId('brain-library-delete-dep_project1'))
    await screen.findByTestId('brain-library-delete-confirm')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(brainLibraryDelete).toHaveBeenCalledTimes(1))

    // 重列数据自己说话：被遮蔽的个人层条目复现。
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy())
    expect(screen.queryByTestId('brain-library-card-dep_project1')).toBeNull()
    expect(screen.getByTestId('brain-library-subgroup-personal')).toBeTruthy()
  })
})

describe('POO-562 状态面：空态 / 未配置 / 占位 / 失败重试', () => {
  it('开关开、零沉淀 → 诚实空态', async () => {
    brainLibraryList.mockImplementation(async () => readyResult())
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-empty')).toBeTruthy())
    expect(screen.getByTestId('brain-library-empty').textContent)
      .toBe(i18n.t('brainLibrary.emptyState'))
  })

  it('开关关 + 零沉淀 → 只渲染中性未配置面（M2 二选一：横幅让位）；开关关 + 有沉淀 → 横幅 + 分组照常', async () => {
    brainLibraryList.mockImplementation(async () => readyResult({ depositEnabled: false }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-unconfigured')).toBeTruthy())
    expect(screen.getByTestId('brain-library-unconfigured').textContent)
      .toBe(i18n.t('brainLibrary.unconfigured'))
    // M2: 零沉淀时横幅不渲染——双框语义重叠（横幅的「已有条目」半句是空话）。
    expect(screen.queryByTestId('brain-library-deposit-disabled-banner')).toBeNull()
    // 内置不受开关约束：两卡照常。
    expect(screen.getByTestId('brain-library-card-builtin:scout')).toBeTruthy()
    expect(screen.getByTestId('brain-library-card-builtin:general')).toBeTruthy()
    cleanup()

    brainLibraryList.mockClear()
    brainLibraryList.mockImplementation(async () => readyResult({
      depositEnabled: false,
      personal: [personalEntry()],
    }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-deposit-disabled-banner')).toBeTruthy())
    expect(screen.getByTestId('brain-library-deposit-disabled-banner').textContent)
      .toBe(i18n.t('brainLibrary.depositDisabledBanner'))
    expect(screen.queryByTestId('brain-library-unconfigured')).toBeNull()
    expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy()
    expect(screen.getByTestId('brain-library-delete-dep_personal1')).toBeTruthy()
  })

  it('SCOPE_REQUIRED（无记忆上下文）→ 陈述式占位态，不是空态', async () => {
    brainLibraryList.mockImplementation(async () => {
      throw scopeRequiredError()
    })
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-scope-placeholder')).toBeTruthy())
    expect(screen.getByTestId('brain-library-scope-placeholder').textContent)
      .toBe(i18n.t('brainLibrary.scopePlaceholder'))
    // 一次失败即落占位：无记忆时没有可退回的个人层请求（M5 只对带记忆的
    // projectId 生效）。
    expect(brainLibraryList).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('brain-library-empty')).toBeNull()
  })

  it('其他失败 → 通用错误面 + 重试；重试成功后恢复分组', async () => {
    let fail = true
    brainLibraryList.mockImplementation(async () => {
      if (fail) throw new Error('Request timeout: brain-library:list')
      return readyResult({ personal: [personalEntry()] })
    })
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-list-error')).toBeTruthy())

    fail = false
    fireEvent.click(screen.getByTestId('brain-library-retry'))
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy())
    expect(brainLibraryList.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe('POO-562 M5：记忆 projectId 无映射 → 自动退回纯个人层形态', () => {
  it('带记忆 projectId 的 list 得 SCOPE_REQUIRED → 用 {}（无键）自动重试一次，个人层分组照常', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList
      .mockImplementationOnce(async () => { throw scopeRequiredError() })
      .mockImplementationOnce(async () => readyResult({ personal: [personalEntry()] }))
    await renderView()

    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(2))
    // 第一次带记忆的 projectId，第二次不带键。
    expect(brainLibraryList.mock.calls[0]?.[0]).toEqual({ projectId: PROJECT_ID })
    expect(brainLibraryList.mock.calls[1]?.[0]).toEqual({})
    // 退回纯个人层形态：占位面不出现、「当前项目」组不出现、个人卡在。
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy())
    expect(screen.queryByTestId('brain-library-scope-placeholder')).toBeNull()
    expect(screen.queryByTestId('brain-library-subgroup-project')).toBeNull()
    expect(screen.queryByTestId('brain-library-loading')).toBeNull()
  })

  it('退回仍失败（{} 也得 SCOPE_REQUIRED）→ 占位面，且不第三次请求（无环）', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => { throw scopeRequiredError() })
    await renderView()

    await waitFor(() => expect(screen.getByTestId('brain-library-scope-placeholder')).toBeTruthy())
    expect(brainLibraryList).toHaveBeenCalledTimes(2)
    expect(brainLibraryList.mock.calls[1]?.[0]).toEqual({})
    expect(screen.getByTestId('brain-library-scope-placeholder').textContent)
      .toBe(i18n.t('brainLibrary.scopePlaceholder'))
  })

  it('非 SCOPE 失败不触发退回：带记忆 projectId 的普通失败直接落错误面', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => { throw new Error('Request timeout: brain-library:list') })
    await renderView()

    await waitFor(() => expect(screen.getByTestId('brain-library-list-error')).toBeTruthy())
    expect(brainLibraryList).toHaveBeenCalledTimes(1)
    expect(brainLibraryList.mock.calls[0]?.[0]).toEqual({ projectId: PROJECT_ID })
  })
})

describe('POO-562 S1：记忆随目录事件同步', () => {
  it('目录 updated 事件（同名 id）→「当前项目」组标题改用新名（无需重列）', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult({ project: [projectEntry()] }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-subgroup-project')).toBeTruthy())
    expect(document.body.textContent).toContain(i18n.t('brainLibrary.group.project', { name: 'Alpha 项目' }))

    // 同步状态更新（订阅回调里的 setProject）必须包在 act 内，否则 React
    // 报 act 警告（复查项）。
    act(() => {
      publishProjectUpdated({
        id: PROJECT_ID,
        organizationProductSpaceId: SPACE_ID,
        name: 'Beta 项目',
        myRole: 'owner',
      })
    })
    await waitFor(() => {
      expect(document.body.textContent).toContain(i18n.t('brainLibrary.group.project', { name: 'Beta 项目' }))
    })
    expect(document.body.textContent).not.toContain(i18n.t('brainLibrary.group.project', { name: 'Alpha 项目' }))
    // 同 context（projectId 未变）不触发重列。
    expect(brainLibraryList).toHaveBeenCalledTimes(1)
  })

  it('目录对账真实入口（记忆项目不在「可见 ∪ 已归档」）→ 记忆清空、「当前项目」组消失（请求退回个人层）', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult({ project: [projectEntry()], personal: [personalEntry()] }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-subgroup-project')).toBeTruthy())

    // 真实入口（生产同路径）：权威目录读回——记忆项目不在「可见 ∪ 已归档」
    // 目录。bus 内清记忆（clearLastActiveProjectIfLost，不发 removed 事件，
    // 关页签逻辑保持 reconcile 自己的那份），订阅方（本视图）立即重读。
    // 不再直接调 publishProjectRemoved 背书——生产没有那个调用方。
    act(() => {
      reconcileOpenProjectTabs(createStore(), {
        visibleProjects: [],
        archivedProjects: [],
        accountId: ACCOUNT_ID,
        organizationProductSpaceId: SPACE_ID,
      })
    })
    // projectId 变化触发按新形状重列（无键）。
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(2))
    expect(brainLibraryList.mock.calls[1]?.[0]).toEqual({})
    await waitFor(() => expect(screen.queryByTestId('brain-library-subgroup-project')).toBeNull())
    // 个人层分组与卡片照常。
    expect(screen.getByTestId('brain-library-subgroup-personal')).toBeTruthy()
    expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy()
  })

  it('目录事件对无关项目不触碰记忆', async () => {
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      name: 'Alpha 项目',
      myRole: 'owner',
    })
    brainLibraryList.mockImplementation(async () => readyResult({ project: [projectEntry()] }))
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-subgroup-project')).toBeTruthy())

    publishProjectUpdated({
      id: 'prj_99999999-9999-9999-9999-999999999999',
      organizationProductSpaceId: SPACE_ID,
      name: '无关项目改名',
      myRole: 'owner',
    })
    publishProjectRemoved('prj_99999999-9999-9999-9999-999999999999')
    expect(document.body.textContent).toContain(i18n.t('brainLibrary.group.project', { name: 'Alpha 项目' }))
    expect(screen.getByTestId('brain-library-subgroup-project')).toBeTruthy()
    expect(brainLibraryList).toHaveBeenCalledTimes(1)
  })
})

describe('POO-562 S2/S3：重列保留 ready 结果、页签激活重列', () => {
  it('无项目上下文首载：不灰显、不带 aria-busy（S2 复查：keepingPrevious 以完成过一次加载为前置）', async () => {
    const gate: { release: (() => void) | null } = { release: null }
    const firstList = new Promise<BrainLibraryListResult>(resolve => {
      gate.release = () => resolve(readyResult({ personal: [personalEntry()] }))
    })
    brainLibraryList.mockImplementation(() => firstList)
    const { rerender } = render(viewTree())
    await waitFor(() => expect(screen.getByTestId('brain-library-loading')).toBeTruthy())
    const container = () => screen.getByTestId('brain-library-view').firstElementChild as HTMLElement
    // 首载在途：没有可保留的 ready 结果——容器不灰显、无 aria-busy。
    expect(container().className).not.toContain('opacity-60')
    expect(container().getAttribute('aria-busy')).toBeNull()

    gate.release?.()
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy())
    expect(container().getAttribute('aria-busy')).toBeNull()

    // 对照：完成过一次加载后的重列（S3 激活边沿）仍走灰显 + aria-busy。
    const secondList = new Promise<BrainLibraryListResult>(resolve => {
      gate.release = () => resolve(readyResult({ personal: [personalEntry({ id: 'dep_p2', name: '重列后的新条目' })] }))
    })
    brainLibraryList.mockImplementation(() => secondList)
    rerender(viewTree(false))
    rerender(viewTree(true))
    await waitFor(() => expect(brainLibraryList.mock.calls.length).toBe(2))
    expect(container().className).toContain('opacity-60')
    expect(container().getAttribute('aria-busy')).toBe('true')

    gate.release?.()
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_p2')).toBeTruthy())
    expect(container().getAttribute('aria-busy')).toBeNull()
  })

  it('删除成功触发的重列：旧列表保持挂载（无 loading 回转圈），新结果落地后原位刷新', async () => {
    // Holder object: a `let` captured by the executor callback would be
    // control-flow-narrowed to `null` at the release call site (TS2349).
    const gate: { release: (() => void) | null } = { release: null }
    const secondList = new Promise<BrainLibraryListResult>(resolve => {
      gate.release = () => resolve(readyResult({ personal: [personalEntry({ id: 'dep_p2', name: '重列后的新条目' })] }))
    })
    brainLibraryList
      .mockImplementationOnce(async () => readyResult({ personal: [personalEntry()] }))
      .mockImplementationOnce(() => secondList)
    await renderView()
    await waitFor(() => expect(screen.getByTestId('brain-library-delete-dep_personal1')).toBeTruthy())

    fireEvent.click(screen.getByTestId('brain-library-delete-dep_personal1'))
    await screen.findByTestId('brain-library-delete-confirm')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(brainLibraryList.mock.calls.length).toBe(2))

    // 重列在途：旧卡仍在 DOM（无 spinner 交换——滚动位置不被重置），
    // 面体呈刷新中的灰显观感（aria-busy）。
    expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy()
    expect(screen.queryByTestId('brain-library-loading')).toBeNull()
    expect(screen.getByTestId('brain-library-view').querySelector('[aria-busy="true"]')).toBeTruthy()

    gate.release?.()
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_p2')).toBeTruthy())
    expect(screen.queryByTestId('brain-library-card-dep_personal1')).toBeNull()
    expect(screen.getByTestId('brain-library-view').querySelector('[aria-busy="true"]')).toBeNull()
  })

  it('页签激活信号（active false→true）触发重列：旧内容保持、刷新后照常', async () => {
    const gate: { release: (() => void) | null } = { release: null }
    const secondList = new Promise<BrainLibraryListResult>(resolve => {
      gate.release = () => resolve(readyResult({ personal: [personalEntry({ id: 'dep_p2', name: '激活后条目' })] }))
    })
    brainLibraryList
      .mockImplementationOnce(async () => readyResult({ personal: [personalEntry()] }))
      .mockImplementationOnce(() => secondList)
    const { rerender } = render(viewTree(false))
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy())

    rerender(viewTree(true))
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(2))
    // 首次挂载（active=false）不算激活边沿：只有 false→true 才重列。
    expect(screen.getByTestId('brain-library-card-dep_personal1')).toBeTruthy()
    expect(screen.queryByTestId('brain-library-loading')).toBeNull()

    gate.release?.()
    await waitFor(() => expect(screen.getByTestId('brain-library-card-dep_p2')).toBeTruthy())
  })

  it('active 恒真（含首次挂载）不触发额外请求', async () => {
    brainLibraryList.mockImplementation(async () => readyResult())
    const { rerender } = render(viewTree(true))
    await waitFor(() => expect(brainLibraryList).toHaveBeenCalledTimes(1))
    rerender(viewTree(true))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(brainLibraryList).toHaveBeenCalledTimes(1)
  })
})

describe('POO-562 deleteFailureText 分支（复查测试补齐）', () => {
  const t = (key: string) => i18n.t(key)

  it.each([
    ['BRAIN_LIBRARY_OFFLINE_READ_ONLY', 'brainLibrary.deleteFailed.offlineReadOnly'],
    ['BRAIN_LIBRARY_SPACE_READ_ONLY', 'brainLibrary.deleteFailed.spaceReadOnly'],
    ['BRAIN_LIBRARY_SCOPE_REQUIRED', 'brainLibrary.scopePlaceholder'],
    ['BRAIN_LIBRARY_BUILTIN_UNDELETABLE', 'brainLibrary.deleteFailed.builtinUndeletable'],
    ['BRAIN_LIBRARY_INVALID_REQUEST', 'brainLibrary.deleteFailed.invalidRequest'],
    ['BRAIN_LIBRARY_NOT_FOUND', 'brainLibrary.deleteFailed.notFound'],
    ['BRAIN_LIBRARY_DELETE_FAILED', 'brainLibrary.deleteFailed.deleteFailed'],
    [null, 'brainLibrary.deleteFailed.generic'],
    ['SOMETHING_UNMAPPED', 'brainLibrary.deleteFailed.generic'],
  ] as Array<[string | null, string]>)('%s → 按码文案', (code, key) => {
    expect(deleteFailureText(code, t)).toBe(i18n.t(key))
  })
})
