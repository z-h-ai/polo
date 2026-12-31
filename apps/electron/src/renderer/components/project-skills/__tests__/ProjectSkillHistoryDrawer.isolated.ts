import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ListProjectSkillVersionsResponse, ProjectSkill } from '@polo-ai/shared/protocol'
import { createElement } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// R1-9: the drawer registers its Esc layer with the shared dismissible-layer
// bridge; the mock records the registration (the bridge dispatch itself is
// covered by the App-level provider).
let lastDismissibleLayer: Record<string, unknown> | null = null
mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: (layer: Record<string, unknown> | null) => {
    lastDismissibleLayer = layer
  },
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')

const toastErrorCalls: Array<unknown[]> = []
const toastSuccessCalls: Array<unknown[]> = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastErrorCalls.push(args) },
    success: (...args: unknown[]) => { toastSuccessCalls.push(args) },
  },
}))

const SCOPE = {
  workspaceId: 'ws-1',
  productSpaceId: 'space-org',
  projectId: 'prj_11111111-1111-4111-8111-111111111111',
}

function makeSkill(overrides: Partial<ProjectSkill> = {}): ProjectSkill {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: SCOPE.projectId,
    slug: 'weekly-report',
    name: '周报总结助手',
    description: '汇总周报',
    icon: '📊',
    source: 'chat',
    files: [],
    checksum: `sha256:${'a'.repeat(64)}`,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    version: 4,
    versionCount: 4,
    canDirectEdit: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

function makeVersionsResponse(): ListProjectSkillVersionsResponse {
  const minute = (n: number) => new Date(Date.now() - n * 60 * 1000).toISOString()
  return {
    contractVersion: 2,
    projectId: SCOPE.projectId,
    skillId: '11111111-1111-4111-8111-111111111111',
    currentVersion: 4,
    versions: [
      {
        version: 4,
        kind: 'publish',
        changeNote: '补充「行动项负责人」要求',
        checksum: `sha256:${'a'.repeat(64)}`,
        createdByAccountId: '22222222-2222-4222-8222-222222222222',
        createdByName: '林奕',
        submittedByAccountId: null,
        submittedByName: null,
        rollbackFromVersion: null,
        createdAt: minute(120),
      },
      {
        version: 3,
        kind: 'proposal_adopted',
        changeNote: '新增风险等级标注',
        checksum: `sha256:${'b'.repeat(64)}`,
        createdByAccountId: '22222222-2222-4222-8222-222222222222',
        createdByName: '林奕',
        submittedByAccountId: '99999999-9999-4999-8999-999999999999',
        submittedByName: 'Zoe',
        rollbackFromVersion: null,
        createdAt: minute(60 * 26),
      },
      {
        version: 2,
        kind: 'rollback',
        changeNote: null,
        checksum: `sha256:${'c'.repeat(64)}`,
        createdByAccountId: '22222222-2222-4222-8222-222222222222',
        createdByName: '林奕',
        submittedByAccountId: null,
        submittedByName: null,
        rollbackFromVersion: 1,
        createdAt: minute(60 * 50),
      },
      {
        version: 1,
        kind: 'create',
        changeNote: null,
        checksum: `sha256:${'d'.repeat(64)}`,
        createdByAccountId: '22222222-2222-4222-8222-222222222222',
        createdByName: '林奕',
        submittedByAccountId: null,
        submittedByName: null,
        rollbackFromVersion: null,
        createdAt: minute(60 * 72),
      },
    ],
  }
}

interface Harness {
  listVersionsCalls: Array<Record<string, unknown>>
  rollbackCalls: Array<Record<string, unknown>>
  rollbackResponse: void | Error
}

function setupElectronApi(): Harness {
  const harness: Harness = {
    listVersionsCalls: [],
    rollbackCalls: [],
    rollbackResponse: undefined,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pskillListVersions: async (input: Record<string, unknown>) => {
        harness.listVersionsCalls.push(input)
        return makeVersionsResponse()
      },
      pskillRollbackVersion: async (input: Record<string, unknown>) => {
        harness.rollbackCalls.push(input)
        if (harness.rollbackResponse instanceof Error) throw harness.rollbackResponse
        return {
          contractVersion: 2 as const,
          revision: 'e'.repeat(64),
          skill: makeSkill({ version: 5, versionCount: 5 }),
        }
      },
    },
  })
  return harness
}

beforeEach(async () => {
  toastErrorCalls.length = 0
  toastSuccessCalls.length = 0
  lastDismissibleLayer = null
  await i18n.changeLanguage('zh-Hans')
})
afterEach(() => {
  lastDismissibleLayer = null
  cleanup()
})

async function renderDrawer(props: Record<string, unknown> = {}) {
  const { ProjectSkillHistoryDrawer } = await import('../ProjectSkillHistoryDrawer')
  return render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillHistoryDrawer, {
    scope: SCOPE,
    skill: makeSkill(),
    open: true,
    onClose: mock(() => {}),
    canDirectEdit: true,
    ...props,
  })))
}

describe('ProjectSkillHistoryDrawer (POO-253 v2)', () => {
  it('renders the hint, per-version rows with the current tag, change notes and author lines (adopted shows 提交人（经审核人审核）)', async () => {
    const harness = setupElectronApi()

    await renderDrawer()

    await waitFor(() => expect(screen.getByTestId('project-skill-history-versions')).toBeTruthy())
    expect(harness.listVersionsCalls[0]).toMatchObject({ ...SCOPE, skillId: '11111111-1111-4111-8111-111111111111' })

    // Retention hint under the header.
    expect(screen.getByTestId('project-skill-history-hint').textContent).toContain('保留最近 10 个版本')

    // Current version: tag + note; NO rollback button on the current row.
    expect(screen.getByTestId('project-skill-history-row-v4').textContent).toContain('v4')
    expect(screen.getByTestId('project-skill-history-current-tag').textContent).toBe('当前')
    expect(screen.getByTestId('project-skill-history-note-v4').textContent).toContain('行动项负责人')
    expect(screen.queryByTestId('project-skill-history-rollback-v4')).toBeNull()

    // Adopted version: author reads 「Zoe（经林奕审核）」.
    expect(screen.getByTestId('project-skill-history-row-v3').textContent).toContain('Zoe（经林奕审核）')
    expect(screen.getByTestId('project-skill-history-note-v3').textContent).toContain('风险等级')

    // Rollback version: note renders as 「回滚到 v1」 even though changeNote is null.
    expect(screen.getByTestId('project-skill-history-note-v2').textContent).toContain('回滚到 v1')

    // Old versions expose the rollback action.
    expect(screen.getByTestId('project-skill-history-rollback-v1').textContent).toContain('回滚到此版本')
    expect(screen.getByTestId('project-skill-history-rollback-v2').textContent).toContain('回滚到此版本')
  })

  it('rollback asks for confirmation first, then calls pskillRollbackVersion and toasts; cancel never calls IPC', async () => {
    const harness = setupElectronApi()
    const onRolledBack = mock(() => {})

    await renderDrawer({ onRolledBack })

    await waitFor(() => expect(screen.getByTestId('project-skill-history-rollback-v1')).toBeTruthy())
    fireEvent.click(screen.getByTestId('project-skill-history-rollback-v1'))

    // Confirm dialog appears; cancel keeps history untouched.
    expect(screen.getByTestId('confirm-dialog')).toBeTruthy()
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).toBeNull())
    expect(harness.rollbackCalls).toHaveLength(0)

    // Reopen the ask and confirm this time.
    fireEvent.click(screen.getByTestId('project-skill-history-rollback-v1'))
    expect(screen.getByTestId('confirm-dialog').textContent).toContain('回滚到 v1')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(harness.rollbackCalls).toHaveLength(1))
    expect(harness.rollbackCalls[0]).toMatchObject({
      ...SCOPE,
      skillId: '11111111-1111-4111-8111-111111111111',
      version: 1,
    })
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已回滚'))).toBe(true)
    await waitFor(() => expect(onRolledBack).toHaveBeenCalledTimes(1))
  })

  it('rollback failure surfaces the error toast and keeps the drawer usable', async () => {
    const harness = setupElectronApi()
    harness.rollbackResponse = Object.assign(new Error('boom'), { code: 'pskill_not_direct_editor' })
    const onRolledBack = mock(() => {})

    await renderDrawer({ onRolledBack })

    await waitFor(() => expect(screen.getByTestId('project-skill-history-rollback-v3')).toBeTruthy())
    fireEvent.click(screen.getByTestId('project-skill-history-rollback-v3'))
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(harness.rollbackCalls).toHaveLength(1))
    await waitFor(() => expect(toastErrorCalls).toHaveLength(1))
    expect(toastSuccessCalls).toHaveLength(0)
    expect(onRolledBack).not.toHaveBeenCalled()
    // The drawer still offers the other rows for a deliberate retry.
    expect(screen.getByTestId('project-skill-history-rollback-v1')).toBeTruthy()
  })

  it('closed drawer renders nothing; non-direct-editors see no rollback buttons', async () => {
    const { ProjectSkillHistoryDrawer } = await import('../ProjectSkillHistoryDrawer')
    const onClose = mock(() => {})
    const closed = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillHistoryDrawer, {
      scope: SCOPE,
      skill: makeSkill(),
      open: false,
      onClose,
    })))
    expect(closed.container.querySelector('[data-testid="project-skill-history-drawer"]')).toBeNull()
    closed.unmount()

    setupElectronApi()
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillHistoryDrawer, {
      scope: SCOPE,
      skill: makeSkill({ canDirectEdit: false }),
      open: true,
      onClose,
      canDirectEdit: false,
    })))
    await waitFor(() => expect(screen.getByTestId('project-skill-history-versions')).toBeTruthy())
    expect(screen.queryByTestId('project-skill-history-rollback-v1')).toBeNull()
    expect(screen.getByTestId('project-skill-history-current-tag')).toBeTruthy()

    // Mask + close button hand control back to the caller.
    fireEvent.click(screen.getByTestId('project-skill-history-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('R1-9: the open drawer registers its Esc layer with the dismissible bridge; closed registers nothing', async () => {
    setupElectronApi()
    const onClose = mock(() => {})

    // Closed drawer (renders null) registers no layer.
    const { ProjectSkillHistoryDrawer } = await import('../ProjectSkillHistoryDrawer')
    const closed = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillHistoryDrawer, {
      scope: SCOPE,
      skill: makeSkill(),
      open: false,
      onClose,
    })))
    expect(lastDismissibleLayer).toBeNull()
    closed.unmount()

    await renderDrawer({ onClose })
    await waitFor(() => expect(screen.getByTestId('project-skill-history-drawer')).toBeTruthy())
    expect(lastDismissibleLayer).toBeTruthy()
    expect(lastDismissibleLayer!['id']).toBe('project-skill-history-drawer')
    expect(lastDismissibleLayer!['type']).toBe('modal')
    expect(lastDismissibleLayer!['isOpen']).toBe(true)
    // The layer's close IS the drawer's close (Esc → onClose via the bridge).
    ;(lastDismissibleLayer!['close'] as () => void)()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  // 门禁负载下焦点管理串联 waitFor 真实定时器会超默认 5s（gate 实测 6649ms 假红；
  // 单文件复跑恒绿）——纯预算放宽到 20s，断言与等待语义不变（1e59f2e7d 同款）。
  it('R1-9: opening focuses the close button; closing hands focus back to the prior holder', async () => {
    setupElectronApi()
    const outside = document.createElement('button')
    outside.setAttribute('data-testid', 'outside-focus-probe')
    document.body.appendChild(outside)
    outside.focus()
    expect(document.activeElement).toBe(outside)

    const { ProjectSkillHistoryDrawer } = await import('../ProjectSkillHistoryDrawer')
    const view = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillHistoryDrawer, {
      scope: SCOPE,
      skill: makeSkill(),
      open: true,
      onClose: mock(() => {}),
    })))

    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('project-skill-history-close'))
    })

    view.unmount()
    await waitFor(() => expect(document.activeElement).toBe(outside))
    outside.remove()
  }, 20000)
})
