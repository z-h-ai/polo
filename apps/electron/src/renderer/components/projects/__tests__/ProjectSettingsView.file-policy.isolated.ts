import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'

/**
 * POO-358 (POL-379 rule 13/20) — the project settings 「文件权限」 field
 * (isolated happy-dom render). Four faces:
 *
 * - a project MANAGER sees the two radio options (全员可编辑 / 仅管理员可
 *   编辑), the change rides the SAME 保存 (PATCH), and only a CHANGED value
 *   travels;
 * - a project MEMBER reads the current mode in the read-only face and can
 *   change nothing;
 * - a PERSONAL project shows the field nowhere (rule 05);
 * - an old backend (an r1 summary without the policy key) shows nothing and
 *   the save never carries the key (rule 20, PFC-11).
 */

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

const toastSuccessCalls: Array<unknown[]> = []
mock.module('sonner', () => ({
  toast: {
    error: () => {},
    success: (...args: unknown[]) => { toastSuccessCalls.push(args) },
  },
}))

mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '__client_workbench_dialog__',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { ProjectSettingsView } = await import('../ProjectSettingsView')

const ACCOUNT_ID = 'account-file-policy'
const ORG_ID = 'space-org-policy'
const ORG_ENTERPRISE_ID = 'ent-org-policy'
const PERSONAL_ID = 'space-personal-policy'

const orgSpace = {
  id: ORG_ID,
  kind: 'enterprise',
  enterpriseId: ORG_ENTERPRISE_ID,
  name: '华东区销售组织',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: ORG_ENTERPRISE_ID },
} as unknown as ProductSpaceSummary

const personalSpace = {
  id: PERSONAL_ID,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as ProductSpaceSummary

/** The r3 enterprise summary: carries the file edit policy. */
function r3Project(fileEditPolicy: 'everyone' | 'managers', overrides: Record<string, unknown> = {}) {
  return {
    id: 'pj-policy',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: ORG_ID,
    name: '区域销售资料库',
    myRole: 'manager' as const,
    memberCount: 3,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    fileEditPolicy,
    ...overrides,
  }
}

/** The r1 enterprise summary (old backend): NO policy key. */
function r1Project(overrides: Record<string, unknown> = {}) {
  const full = r3Project('everyone', overrides)
  const { fileEditPolicy: _dropped, ...rest } = full
  return rest
}

function personalProject() {
  return {
    id: 'pj-personal-policy',
    organizationProductSpaceId: PERSONAL_ID,
    name: '默认项目',
    myRole: 'owner' as const,
    memberCount: 1,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

let updateCalls: Array<Record<string, unknown>>

function makeHarness() {
  updateCalls = []
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pmUpdateProject: async (input: Record<string, unknown>) => {
        updateCalls.push(input)
        const command = { ...(input.command as Record<string, unknown>) }
        return {
          contractVersion: 'poo205-contract-r3',
          project: {
            id: input.projectId,
            organizationEnterpriseId: ORG_ENTERPRISE_ID,
            organizationProductSpaceId: ORG_ID,
            name: typeof command.name === 'string' ? command.name : '区域销售资料库',
            myRole: 'manager',
            memberCount: 3,
            createdByAccountId: ACCOUNT_ID,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            fileEditPolicy: typeof command.fileEditPolicy === 'string' ? command.fileEditPolicy : 'everyone',
          },
        }
      },
    },
  })
}

function renderSettings(options: {
  project: Record<string, unknown>
  activeSpace?: Record<string, unknown>
  canManage?: boolean
}) {
  const onSaved = mock(() => {})
  const Provider = ProductSpaceProvider as unknown as (props: Record<string, unknown>) => ReactElement
  const View = ProjectSettingsView as unknown as (props: Record<string, unknown>) => ReactElement
  const activeSpace = options.activeSpace ?? orgSpace
  const view = render(createElement(
    I18nextProvider,
    { i18n },
    createElement(
      Provider,
      {
        value: {
          accountId: ACCOUNT_ID,
          activeProductSpaceId: activeSpace.id as string,
          activeProductSpace: activeSpace,
          productSpaces: [activeSpace],
          allProductSpaces: [activeSpace],
          personalProductSpaceId: PERSONAL_ID,
          productSpaceContextKey: JSON.stringify(['product-space', 1, ACCOUNT_ID, activeSpace.id as string]),
          contextVersion: 1,
          pendingSwitch: null,
          onSelectProductSpace: mock(() => {}),
          onRequestSwitch: mock(() => Promise.resolve()),
          onOpenCreateProject: mock(() => {}),
          onConfirmStopAndSwitch: mock(() => {}),
          onRetryFailedStops: mock(() => {}),
          onRetryTargetLoad: mock(() => {}),
          onCancelSwitch: mock(() => {}),
          onDismissTargetAccessLost: mock(() => {}),
          onStopSwitchExecution: mock(() => {}),
        },
      },
      createElement(View, {
        project: options.project,
        ...(options.canManage !== undefined ? { canManage: options.canManage } : {}),
        onSaved,
      }),
    ),
  ))
  return { onSaved }
}

beforeEach(async () => {
  toastSuccessCalls.length = 0
  makeHarness()
  await i18n.changeLanguage('zh-Hans')
})

afterEach(cleanup)

describe('ProjectSettingsView file edit policy (POO-358 / PFC-03)', () => {
  it('a manager sees the two options, switching + 保存 carries fileEditPolicy, and the saved value shows on reopen', async () => {
    const first = renderSettings({ project: r3Project('everyone') })
    await screen.findByTestId('project-settings-view')

    const group = screen.getByTestId('project-settings-file-edit-policy')
    expect(group.textContent).toContain(i18n.t('projectSettings.fileEditPolicy.option.everyone'))
    expect(group.textContent).toContain(i18n.t('projectSettings.fileEditPolicy.option.managers'))

    // Not dirty yet: the save refuses to carry an unchanged policy.
    const everyone = screen.getByTestId('project-settings-file-edit-policy-everyone') as HTMLButtonElement
    const managers = screen.getByTestId('project-settings-file-edit-policy-managers') as HTMLButtonElement
    expect(everyone.getAttribute('aria-checked')).toBe('true')
    expect((screen.getByTestId('project-settings-save') as HTMLButtonElement).disabled).toBe(true)

    // Switch to 仅管理员可编辑 — alone that makes the form dirty.
    fireEvent.click(managers)
    expect(managers.getAttribute('aria-checked')).toBe('true')
    expect(everyone.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(screen.getByTestId('project-settings-save'))

    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]).toEqual({
      accountId: ACCOUNT_ID,
      productSpaceId: ORG_ID,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      projectId: 'pj-policy',
      command: { fileEditPolicy: 'managers' },
    })
    await waitFor(() => expect(first.onSaved).toHaveBeenCalledTimes(1))
    expect(toastSuccessCalls.length).toBe(1)
    cleanup()

    // Reopen on the SAVED summary: the new value is the checked one.
    renderSettings({ project: r3Project('managers') })
    await screen.findByTestId('project-settings-view')
    expect((screen.getByTestId('project-settings-file-edit-policy-managers') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
  })

  it('a member reads the current mode in the read-only face and gets no editable options', async () => {
    renderSettings({ project: r3Project('managers', { myRole: 'member' }), canManage: false })
    await screen.findByTestId('project-settings-readonly')

    const field = screen.getByTestId('project-settings-readonly-file-edit-policy')
    expect(field.textContent).toContain(i18n.t('projectSettings.fileEditPolicy.label'))
    expect(field.textContent).toContain(i18n.t('projectSettings.fileEditPolicy.option.managers'))
    // No edit face at all — the radios never render for a member.
    expect(screen.queryByTestId('project-settings-file-edit-policy')).toBeNull()
    expect(screen.queryByTestId('project-settings-file-edit-policy-managers')).toBeNull()
    expect(screen.queryByTestId('project-settings-save')).toBeNull()
  })

  it('a PERSONAL project shows the field nowhere (manager face and read-only face alike)', async () => {
    const { onSaved } = renderSettings({
      project: personalProject(),
      activeSpace: personalSpace,
    })
    await screen.findByTestId('project-settings-view')
    expect(screen.queryByTestId('project-settings-file-edit-policy')).toBeNull()
    expect(screen.queryByTestId('project-settings-file-edit-policy-everyone')).toBeNull()

    // The save of an unrelated field NEVER carries the policy key.
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '个人改名' } })
    fireEvent.click(screen.getByTestId('project-settings-save'))
    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]!.command).toEqual({ name: '个人改名' })
    expect(Object.hasOwn(updateCalls[0]!.command as Record<string, unknown>, 'fileEditPolicy')).toBe(false)
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    cleanup()

    // The member face of a personal project has no field either.
    renderSettings({ project: personalProject(), activeSpace: personalSpace, canManage: false })
    await screen.findByTestId('project-settings-readonly')
    expect(screen.queryByTestId('project-settings-readonly-file-edit-policy')).toBeNull()
  })

  it('an old backend (r1 summary without the key): no field, and a save never sends fileEditPolicy (PFC-11)', async () => {
    const { onSaved } = renderSettings({ project: r1Project() })
    await screen.findByTestId('project-settings-view')
    expect(screen.queryByTestId('project-settings-file-edit-policy')).toBeNull()
    expect(screen.queryByTestId('project-settings-readonly-file-edit-policy')).toBeNull()

    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '旧后台改名' } })
    fireEvent.click(screen.getByTestId('project-settings-save'))
    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]!.command).toEqual({ name: '旧后台改名' })
    expect(Object.hasOwn(updateCalls[0]!.command as Record<string, unknown>, 'fileEditPolicy')).toBe(false)
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
  })

  it('reset restores the wire policy and the dirty flag follows the radio alone', async () => {
    renderSettings({ project: r3Project('everyone') })
    await screen.findByTestId('project-settings-view')

    const save = () => screen.getByTestId('project-settings-save') as HTMLButtonElement
    const reset = () => screen.getByTestId('project-settings-reset') as HTMLButtonElement
    expect(save().disabled).toBe(true)

    fireEvent.click(screen.getByTestId('project-settings-file-edit-policy-managers'))
    expect(save().disabled).toBe(false)
    fireEvent.click(reset())
    expect((screen.getByTestId('project-settings-file-edit-policy-everyone') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
    expect(save().disabled).toBe(true)
  })
})
