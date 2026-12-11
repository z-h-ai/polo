import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'

/**
 * POO-269 U6 / PSP-09 — the project settings view over EITHER committed space
 * (isolated happy-dom render): in a committed PERSONAL space the owner edits
 * 名称 / 介绍 / 指令 at any time and the save travels as the STRICT r2 scope
 * (no `organizationEnterpriseId` own property — the wire schema is strict);
 * PATCH semantics keep unchanged fields off the wire; an ENTERPRISE space
 * keeps the r1 organization envelope verbatim. The wire code itself is
 * pinned in projects-api-normalization.test.ts; this file pins the VIEW's
 * input contract.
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

const ACCOUNT_ID = 'account-settings'
const PERSONAL_ID = 'space-personal'
const ORG_ID = 'space-org'
const ORG_ENTERPRISE_ID = 'ent-org'

const personalSpace = {
  id: PERSONAL_ID,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as ProductSpaceSummary

const orgSpace = {
  id: ORG_ID,
  kind: 'enterprise',
  enterpriseId: ORG_ENTERPRISE_ID,
  name: '华东区销售组织',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: ORG_ENTERPRISE_ID },
} as unknown as ProductSpaceSummary

/** The personal summary shape (r2): no organizationEnterpriseId key. */
function personalProject(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pj-personal',
    organizationProductSpaceId: PERSONAL_ID,
    name: '默认项目',
    myRole: 'owner' as const,
    memberCount: 1,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

/** The enterprise summary shape (r1). */
function enterpriseProject(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pj-org',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: ORG_ID,
    name: '区域销售资料库',
    myRole: 'owner' as const,
    memberCount: 3,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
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
        const command = input.command as Record<string, unknown>
        return {
          contractVersion: 'poo205-contract-r1',
          project: {
            id: input.projectId,
            name: typeof command.name === 'string' ? command.name : '默认项目',
            myRole: 'owner',
            memberCount: 1,
          },
        }
      },
    },
  })
}

function renderSettings(options: {
  project: Record<string, unknown>
  activeSpace: Record<string, unknown>
  canManage?: boolean
  productSpaces?: Array<Record<string, unknown>>
}) {
  const onSaved = mock(() => {})
  const Provider = ProductSpaceProvider as unknown as (props: Record<string, unknown>) => ReactElement
  const View = ProjectSettingsView as unknown as (props: Record<string, unknown>) => ReactElement
  const activeSpace = options.activeSpace
  const productSpaces = options.productSpaces ?? [activeSpace]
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
          productSpaces,
          allProductSpaces: productSpaces,
          personalProductSpaceId: PERSONAL_ID,
          productSpaceContextKey: JSON.stringify(['product-space', 1, ACCOUNT_ID, activeSpace.id as string]),
          contextVersion: 1,
          pendingSwitch: null,
          onSelectProductSpace: mock(() => {}),
          onRequestSwitch: mock(() => Promise.resolve()),
          onRefreshProductSpaces: async () => productSpaces as unknown as ProductSpaceSummary[],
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

function fill(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } })
}

beforeEach(async () => {
  toastSuccessCalls.length = 0
  makeHarness()
  await i18n.changeLanguage('zh-Hans')
})

afterEach(cleanup)

describe('ProjectSettingsView (POO-269 U6 / PSP-09 — R2 union inputs)', () => {
  it('a PERSONAL project edits 名称/介绍/指令 at any time and sends the strict personal scope — no organizationEnterpriseId own property, PATCH carries changed fields only', async () => {
    const { onSaved } = renderSettings({
      project: personalProject({ purpose: '放常用资料', instructions: '回答保持简洁' }),
      activeSpace: personalSpace,
    })
    await screen.findByTestId('project-settings-view')

    // The owner can edit all three fields (the personal project has no
    // member roster to consult — myRole owner manages by contract).
    fill('project-settings-name', '默认项目（改名）')
    fill('project-settings-purpose', '放常用资料与新想法')
    fill('project-settings-instructions', '回答保持简洁，引用文件注明来源')
    fireEvent.click(screen.getByTestId('project-settings-save'))

    await waitFor(() => expect(updateCalls).toHaveLength(1))
    const sent = updateCalls[0]!
    // The r2 personal scope is exactly {accountId, productSpaceId, projectId} —
    // the strict wire must not even see an explicit-undefined enterprise id.
    expect(sent).toEqual({
      accountId: ACCOUNT_ID,
      productSpaceId: PERSONAL_ID,
      projectId: 'pj-personal',
      command: {
        name: '默认项目（改名）',
        purpose: '放常用资料与新想法',
        instructions: '回答保持简洁，引用文件注明来源',
      },
    })
    expect(Object.hasOwn(sent, 'organizationEnterpriseId')).toBe(false)
    // Success lands the fresh summary and the toast.
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(toastSuccessCalls.length).toBe(1)
  })

  it('PATCH semantics hold in the personal space: untouched fields stay off the wire; an empty instruction CLEARS (empty string travels)', async () => {
    const { onSaved } = renderSettings({
      project: personalProject({ purpose: '放常用资料', instructions: '回答保持简洁' }),
      activeSpace: personalSpace,
    })
    await screen.findByTestId('project-settings-view')

    // Only the instructions change: name/purpose stay absent from the command.
    fill('project-settings-instructions', '')
    fireEvent.click(screen.getByTestId('project-settings-save'))

    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]!.command).toEqual({ instructions: '' })
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
  })

  it('the ENTERPRISE input is unchanged: the r1 envelope keeps organizationEnterpriseId and only changed fields travel', async () => {
    renderSettings({
      project: enterpriseProject({ purpose: '团队资料' }),
      activeSpace: orgSpace,
    })
    await screen.findByTestId('project-settings-view')

    fill('project-settings-name', '区域销售资料库 v2')
    fireEvent.click(screen.getByTestId('project-settings-save'))

    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]).toEqual({
      accountId: ACCOUNT_ID,
      productSpaceId: ORG_ID,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      projectId: 'pj-org',
      command: { name: '区域销售资料库 v2' },
    })
  })

  it('a failed save surfaces the mapped pm copy inline and keeps the draft (definite failure, explicit retry)', async () => {
    renderSettings({
      project: personalProject(),
      activeSpace: personalSpace,
    })
    await screen.findByTestId('project-settings-view')

    const original = window.electronAPI.pmUpdateProject
    window.electronAPI.pmUpdateProject = async () => {
      throw Object.assign(new Error('forbidden'), { code: 'prj_forbidden' })
    }
    fill('project-settings-name', '改名尝试')
    fireEvent.click(screen.getByTestId('project-settings-save'))

    const error = await screen.findByTestId('project-settings-error')
    expect(error.textContent).toContain(i18n.t('poo205.projects.error.forbidden'))
    // The form stays editable with the draft intact (PATCH retry semantics).
    expect((screen.getByTestId('project-settings-name') as HTMLInputElement).value).toBe('改名尝试')
    expect(screen.getByTestId('project-settings-save')).toBeTruthy()
    window.electronAPI.pmUpdateProject = original
  })
})

// =============================================================================
// POO-322 — the workbench dialog composition: the body lines up with the
// title (px-[20px]) and scrolls itself; the actions live in a DialogFooter
// SIBLING (the caller renders both as direct DialogContent children, which
// is what turns on the footer's border-t / px-[20px] / py-[13px] rhythm).
// =============================================================================

describe('ProjectSettingsView (POO-322 — body/footer siblings, px-[20px])', () => {
  it('the editable face: body and footer are SIBLINGS; footer is a dialog-footer slot holding the actions; body carries px-[20px] and scrolls itself', async () => {
    renderSettings({
      project: personalProject({ purpose: '放常用资料' }),
      activeSpace: personalSpace,
    })
    const body = await screen.findByTestId('project-settings-view')
    const footer = screen.getByTestId('project-settings-footer')

    // The footer slot marker — the workbench composition class targets
    // `[data-slot=dialog-footer]`, so the marker must be on the node itself.
    expect(footer.getAttribute('data-slot')).toBe('dialog-footer')
    // Siblings: both fragment children land in the same host container —
    // no wrapper div between them (the caller renders them as direct
    // DialogContent children).
    expect(footer.parentElement).toBeTruthy()
    expect(footer.parentElement).toBe(body.parentElement)

    // Body: aligned with the title (px-[20px]), self-scrolling with a bottom
    // pad above the footer's border-t (the CreateProjectDialog rhythm), and
    // it does NOT hold the actions anymore.
    expect(body.className).toContain('px-[20px]')
    expect(body.className).toContain('pb-[6px]')
    expect(body.className).not.toContain('px-[4px]')
    expect(body.className).toContain('max-h-[60vh]')
    expect(body.className).toContain('overflow-y-auto')
    expect(body.contains(screen.getByTestId('project-settings-reset'))).toBe(false)
    expect(body.contains(screen.getByTestId('project-settings-save'))).toBe(false)
    // The footer holds BOTH actions (and the saving hint rides it when saving).
    expect(footer.contains(screen.getByTestId('project-settings-reset'))).toBe(true)
    expect(footer.contains(screen.getByTestId('project-settings-save'))).toBe(true)
    expect(screen.queryByTestId('project-settings-saving')).toBeNull()
  })

  it('while the update is in flight: the footer shows the「保存中」hint, every control is disabled, and onSaved waits for the wire answer', async () => {
    // A HAND-PENDING promise typed as the REAL wire answer — the save stays
    // in flight until this test resolves it, so the intermediate UI state is
    // observable.
    type UpdateResponse = Awaited<ReturnType<typeof window.electronAPI.pmUpdateProject>>
    type UpdateInput = Parameters<typeof window.electronAPI.pmUpdateProject>[0]
    let resolveUpdate: (value: UpdateResponse) => void = () => {}
    const { onSaved } = renderSettings({
      project: personalProject({ purpose: '放常用资料' }),
      activeSpace: personalSpace,
    })
    await screen.findByTestId('project-settings-view')
    window.electronAPI.pmUpdateProject = async (input: UpdateInput) => {
      updateCalls.push(input)
      return new Promise<UpdateResponse>(resolve => { resolveUpdate = resolve })
    }

    fill('project-settings-name', '保存中的项目')
    fireEvent.click(screen.getByTestId('project-settings-save'))
    expect(updateCalls).toHaveLength(1)

    // The saving hint rides the FOOTER (the sibling bar), not the body.
    const saving = screen.getByTestId('project-settings-saving')
    expect(screen.getByTestId('project-settings-footer').contains(saving)).toBe(true)
    expect(saving.textContent).toContain(i18n.t('projectSettings.saving'))
    // Every control is disabled while the save is in flight.
    expect((screen.getByTestId('project-settings-name') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByTestId('project-settings-purpose') as HTMLTextAreaElement).disabled).toBe(true)
    expect((screen.getByTestId('project-settings-instructions') as HTMLTextAreaElement).disabled).toBe(true)
    expect((screen.getByTestId('project-settings-reset') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('project-settings-save') as HTMLButtonElement).disabled).toBe(true)
    // The promise has NOT resolved yet — the success continuation must not run.
    expect(onSaved).not.toHaveBeenCalled()

    resolveUpdate({
      contractVersion: 'poo205-contract-r2',
      project: {
        id: 'pj-personal',
        name: '保存中的项目',
        createdByAccountId: ACCOUNT_ID,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        myRole: 'owner',
        memberCount: 1,
      },
    })
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    // Landed: the hint disappears.
    expect(screen.queryByTestId('project-settings-saving')).toBeNull()
  })

  it('the read-only face: root carries px-[20px] + pb-[20px], self-scrolls, and offers no footer', async () => {
    renderSettings({
      project: personalProject({ instructions: '全文可见' }),
      activeSpace: personalSpace,
      canManage: false,
    })
    const root = await screen.findByTestId('project-settings-readonly')
    expect(root.className).toContain('px-[20px]')
    expect(root.className).toContain('pb-[20px]')
    expect(root.className).not.toContain('px-[4px]')
    expect(root.className).toContain('max-h-[60vh]')
    expect(root.className).toContain('overflow-y-auto')
    // Members get no action bar at all.
    expect(screen.queryByTestId('project-settings-footer')).toBeNull()
    expect(screen.queryByTestId('project-settings-save')).toBeNull()
  })

  it('还原/保存 start disabled, a change enables them, reset restores the draft and re-disables, and a post-reset save still lands', async () => {
    const { onSaved } = renderSettings({
      project: personalProject({ purpose: '放常用资料' }),
      activeSpace: personalSpace,
    })
    await screen.findByTestId('project-settings-view')

    // Not dirty yet: both actions disabled.
    const save = () => screen.getByTestId('project-settings-save') as HTMLButtonElement
    const reset = () => screen.getByTestId('project-settings-reset') as HTMLButtonElement
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)

    fill('project-settings-name', '改过的名字')
    expect(save().disabled).toBe(false)
    expect(reset().disabled).toBe(false)

    fireEvent.click(reset())
    expect((screen.getByTestId('project-settings-name') as HTMLInputElement).value).toBe('默认项目')
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)

    // Behavior not regressed: a fresh change still saves through the footer.
    fill('project-settings-name', '再改一次')
    fireEvent.click(save())
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]!.command).toEqual({ name: '再改一次' })
  })
})
