// POO-305 D5 — the prompts page isolated suite (same harness pattern as
// ProjectSkillsListPanel.isolated.ts): the navigator list (rows, CMD-11
// pinyin screening, empty/unavailable faces), the detail page (read-only
// body, permission-gated 编辑/删除), and the create/edit dialog (CMD-08
// pre-checks + a failed save that keeps the dialog and shows the wire error).
//
// 修正单 additions: the review panel's decided-entry removal (P1-2), the
// editor dialog surviving a background list refresh mid-edit (P1-3), and the
// skills/prompts view mutual-exclusion guard (P1-4, real atom hook).
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectPrompt, ProjectPromptProposal } from '@polo-ai/shared/protocol'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

const toastErrorCalls: Array<unknown[]> = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { toastErrorCalls.push(args) },
    success: (...args: unknown[]) => {},
  },
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')

const SCOPE = {
  workspaceId: 'ws-1',
  productSpaceId: 'space-org',
  projectId: 'prj_11111111-1111-4111-8111-111111111111',
}

function makePrompt(overrides: Partial<ProjectPrompt> = {}): ProjectPrompt {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: SCOPE.projectId,
    name: '整理本周周报',
    description: '把本周会话与文件整理成周报',
    body: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
    checksum: 'a'.repeat(64),
    version: 3,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    canDirectEdit: true,
    canDelete: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

const PROMPTS = [
  makePrompt(),
  makePrompt({
    id: '22222222-2222-4222-8222-222222222222',
    name: '发布检查清单',
    description: '上线前的检查项核对',
    body: '逐项核对发布检查清单。',
    canDirectEdit: false,
    canDelete: false,
  }),
]

function setupElectronApi() {
  const calls: { update: unknown[]; delete: unknown[] } = { update: [], delete: [] }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      ppromptUpdate: async (input: Record<string, unknown>) => {
        calls.update.push(input)
        return { contractVersion: 1, prompt: makePrompt({ version: 4 }) }
      },
      ppromptDelete: async (input: Record<string, unknown>) => {
        calls.delete.push(input)
        return { contractVersion: 1, deleted: true }
      },
    },
  })
  return calls
}

function removeElectronApi() {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
}

async function renderPage(props: Record<string, unknown> = {}) {
  const { ProjectPromptsPage } = await import('../ProjectPromptsPage')
  const onSelect = (props.onSelectPrompt as ((p: ProjectPrompt) => void) | undefined)
    ?? ((p: ProjectPrompt) => { selected.push(p.name) })
  const selected: string[] = props.__selected as string[] ?? []
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(ProjectPromptsPage, {
        scope: SCOPE,
        prompts: PROMPTS,
        loadFailed: false,
        onRetry: () => {},
        selectedPromptId: null,
        onSelectPrompt: onSelect,
        onCreate: () => {},
        ...props,
      } as never),
    ),
  )
  return { view, selected }
}

async function renderDetail(props: Record<string, unknown> = {}) {
  const { ProjectPromptDetailPage } = await import('../ProjectPromptsPage')
  const view = render(
    createElement(I18nextProvider, { i18n },
      createElement(ProjectPromptDetailPage, {
        scope: SCOPE,
        prompt: PROMPTS[0],
        onDeleted: () => {},
        onBack: () => {},
        onBackToList: () => {},
        ...props,
      } as never),
    ),
  )
  return { view }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
  removeElectronApi()
})

describe('ProjectPromptsPage — 导航列表', () => {
  it('renders one row per prompt, name first with the description', async () => {
    await renderPage()
    const rows = screen.getAllByTestId('project-prompts-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.getAttribute('data-name')).toBe('整理本周周报')
    expect(rows[0]!.textContent).toContain('把本周会话与文件整理成周报')
  })

  // POO-414 lazy-matcher semantics: `zlbz` has no substring hit — the row
  // appears once the lazy pinyin module lands and the page's bump recomputes
  // the filter (waitFor also pins that upgrade path here).
  it('screens through the CMD-11 matcher: zlbz filters to 整理本周周报 only', async () => {
    await renderPage()
    fireEvent.change(screen.getByTestId('project-prompts-search'), { target: { value: 'zlbz' } })
    await waitFor(() => expect(screen.getAllByTestId('project-prompts-row')).toHaveLength(1))
    expect(screen.getAllByTestId('project-prompts-row')[0]!.getAttribute('data-name')).toBe('整理本周周报')
  })

  it('clicking a row reports the selection', async () => {
    const picked: string[] = []
    await renderPage({ onSelectPrompt: (p: ProjectPrompt) => { picked.push(p.name) } })
    fireEvent.click(screen.getAllByTestId('project-prompts-row')[1]!)
    expect(picked).toEqual(['发布检查清单'])
  })

  it('an empty project shows the empty state and the 新建 entry', async () => {
    let created = false
    await renderPage({ prompts: [], onCreate: () => { created = true } })
    expect(screen.getByTestId('project-prompts-empty').textContent).toContain('还没有常用提示词')
    // POO-453 复审：列表空态的「新建」与覆层空态（ProjectPromptsEmptyState）
    // 的「新建」testid 已分开——列表侧是 `-list-empty-create`。
    fireEvent.click(screen.getByTestId('project-prompts-list-empty-create'))
    expect(created).toBe(true)
  })

  it('a failed load with an empty list shows 暂不可用 and retry', async () => {
    let retried = false
    await renderPage({ prompts: [], loadFailed: true, onRetry: () => { retried = true } })
    expect(screen.getByTestId('project-prompts-load-failed').textContent).toContain('暂不可用')
    fireEvent.click(screen.getByTestId('project-prompts-retry'))
    expect(retried).toBe(true)
  })

  // POO-397 规则 08 (PICK-07) — the page row's long-description clamp is a
  // REAL two-line clamp. happy-dom cannot resolve computed
  // `-webkit-line-clamp` (no build-CSS cascade), so the behavioral
  // equivalent is: the clamp utility present + NO display utility riding the
  // same className (the built CSS orders `.block` AFTER `.line-clamp-2`, so
  // `line-clamp-2 block` cancelled its own display and clamped nothing).
  it('long description clamps at two lines: line-clamp-2 with no display-utility conflict', async () => {
    await renderPage()
    const row = screen.getAllByTestId('project-prompts-row')[0]!
    const desc = row.querySelector('.line-clamp-2')
    expect(desc).toBeTruthy()
    expect(desc!.className).toBe('mt-0.5 line-clamp-2 text-[13px] leading-[1.4] text-foreground/50')
    expect(desc!.className).toMatch(/(^|\s)line-clamp-2(\s|$)/)
    expect(desc!.className).not.toMatch(/(^|\s)(block|flex|grid|inline|inline-block|inline-flex|inline-grid)(\s|$)/)
  })
})

describe('ProjectPromptDetailPage — 详情', () => {
  it('renders the read-only body and meta, without a description card (POO-324)', async () => {
    await renderDetail({ prompt: PROMPTS[0] })
    expect(screen.getByTestId('project-prompt-detail-name').textContent).toBe('整理本周周报')
    expect(screen.queryByTestId('project-prompt-detail-description')).toBeNull()
    expect(screen.getByTestId('project-prompt-detail-body').textContent).toContain('$ARGUMENTS')
    expect(screen.getByTestId('project-prompt-detail-meta').textContent).toContain('创建人')
  })

  it('shows 编辑 only for direct editors and 删除 only when canDelete', async () => {
    await renderDetail({ prompt: PROMPTS[0] })
    expect(screen.getByTestId('project-prompt-detail-edit')).toBeTruthy()
    expect(screen.getByTestId('project-prompt-detail-delete')).toBeTruthy()
    cleanup()

    await renderDetail({ prompt: PROMPTS[1] })
    expect(screen.queryByTestId('project-prompt-detail-edit')).toBeNull()
    expect(screen.queryByTestId('project-prompt-detail-delete')).toBeNull()
  })

  it('edit: the dialog opens prefilled (two fields) and save rides ppromptUpdate with the derived description', async () => {
    const calls = setupElectronApi()
    await renderDetail({ prompt: PROMPTS[0] })
    fireEvent.click(screen.getByTestId('project-prompt-detail-edit'))
    expect((screen.getByTestId('project-prompt-name') as HTMLInputElement).value).toBe('整理本周周报')
    expect(screen.queryByTestId('project-prompt-description')).toBeNull()
    // POO-324: the description is derived from the body's first non-blank line.
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: '  把会话整理成周报（改）\n后续行' } })
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    await waitFor(() => expect(calls.update).toHaveLength(1))
    const payload = calls.update[0] as { promptId: string; input: { expectedVersion: number; description: string; body: string } }
    expect(payload.promptId).toBe(PROMPTS[0]!.id)
    expect(payload.input.expectedVersion).toBe(3)
    expect(payload.input.description).toBe('把会话整理成周报（改）')
    expect(payload.input.body).toBe('  把会话整理成周报（改）\n后续行')
    // Success closes the dialog.
    await waitFor(() => expect(screen.queryByTestId('project-prompt-editor-dialog')).toBeNull())
  })

  it('a failed save (pprompt_version_conflict) keeps the dialog and shows the localized error', async () => {
    setupElectronApi()
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ppromptUpdate: async () => {
          throw Object.assign(new Error('conflict'), { errorCode: 'pprompt_version_conflict' })
        },
      },
    })
    await renderDetail({ prompt: PROMPTS[0] })
    fireEvent.click(screen.getByTestId('project-prompt-detail-edit'))
    // The prefilled prompt is valid as-is (name + body) — save goes through
    // and fails on the wire.
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    await waitFor(() => expect(screen.getByTestId('project-prompt-editor-error').textContent).toContain('刷新'))
    // The dialog (and the typed fields) survive the failure.
    expect(screen.getByTestId('project-prompt-editor-dialog')).toBeTruthy()
    expect((screen.getByTestId('project-prompt-name') as HTMLInputElement).value).toBe('整理本周周报')
  })

  // POO-324 (review) — 第3条: a failed save must not RESET the typed fields
  // on a retry. The old reset effect keyed on `errorMessage`, so the second
  // failure showed the ORIGINAL content while the failing request itself
  // carried the user's values. The attempt that succeeds carries the current
  // input.
  it('a retried save keeps the typed fields; the successful attempt carries the current input', async () => {
    const calls: Array<{ promptId: string; input: { name: string; description: string; body: string } }> = []
    let attempts = 0
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ppromptUpdate: async (payload: { promptId: string; input: { name: string; description: string; body: string } }) => {
          calls.push(payload)
          attempts += 1
          if (attempts < 3) throw Object.assign(new Error('conflict'), { errorCode: 'pprompt_version_conflict' })
          return { contractVersion: 1, prompt: makePrompt({ version: 4 }) }
        },
      },
    })
    await renderDetail({ prompt: PROMPTS[0] })
    fireEvent.click(screen.getByTestId('project-prompt-detail-edit'))
    // 1st attempt: the prefilled prompt is valid — save and fail on the wire.
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    await waitFor(() => expect(screen.getByTestId('project-prompt-editor-error')).toBeTruthy())
    expect(calls).toHaveLength(1)
    // The user edits; the 2nd attempt fails again…
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: '第一次改的正文' } })
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    await waitFor(() => expect(calls).toHaveLength(2))
    // …and the typed body SURVIVES the failure (no reset keyed on errorMessage).
    expect(screen.getByTestId('project-prompt-editor-dialog')).toBeTruthy()
    expect((screen.getByTestId('project-prompt-body') as HTMLTextAreaElement).value).toBe('第一次改的正文')
    // 3rd attempt after more edits succeeds and carries the CURRENT input.
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: '第二次改的正文' } })
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    await waitFor(() => expect(calls).toHaveLength(3))
    expect(calls[2]!.input.body).toBe('第二次改的正文')
    await waitFor(() => expect(screen.queryByTestId('project-prompt-editor-dialog')).toBeNull())
  })

  it('delete rides the confirm dialog and then ppromptDelete', async () => {
    const calls = setupElectronApi()
    const deleted: string[] = []
    await renderDetail({ prompt: PROMPTS[0], onDeleted: (id: string) => { deleted.push(id) } })
    fireEvent.click(screen.getByTestId('project-prompt-detail-delete'))
    // The shared confirm dialog appears (its confirm button carries the 删除 label).
    const confirmButton = await waitFor(() => {
      const buttons = Array.from(document.querySelectorAll('button'))
      const button = buttons.find(b => b.textContent === '删除' && b.getAttribute('data-testid') !== 'project-prompt-detail-delete')
      expect(button).toBeTruthy()
      return button as HTMLButtonElement
    })
    fireEvent.click(confirmButton)
    await waitFor(() => expect(calls.delete).toHaveLength(1))
    expect((calls.delete[0] as { promptId: string }).promptId).toBe(PROMPTS[0]!.id)
    await waitFor(() => expect(deleted).toEqual([PROMPTS[0]!.id]))
  })
})

describe('ProjectPromptEditorDialog — CMD-08 预检', () => {
  async function renderEditor(props: Record<string, unknown> = {}) {
    const { ProjectPromptEditorDialog } = await import('../ProjectPromptsPage')
    render(
      createElement(I18nextProvider, { i18n },
        createElement(ProjectPromptEditorDialog, {
          open: true,
          editing: null,
          existingNames: ['整理本周周报'],
          saving: false,
          onCancel: () => {},
          onSave: () => {},
          ...props,
        } as never),
      ),
    )
  }

  it('an invalid name (whitespace) keeps save disabled and explains the rule', async () => {
    await renderEditor()
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '含 空格' } })
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('project-prompt-name-invalid').textContent).toContain('-')
  })

  it('the reserved build-in name is flagged inline', async () => {
    await renderEditor()
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: 'compact' } })
    expect(screen.getByTestId('project-prompt-name-reserved').textContent).toContain('保留名')
  })

  it('a case-insensitive conflict with an existing name is flagged and blocks save', async () => {
    await renderEditor()
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '整理本周周报' } })
    expect(screen.getByTestId('project-prompt-name-conflict')).toBeTruthy()
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
  })

  it('a valid create reaches onSave with the trimmed name and the derived description', async () => {
    const saved: Array<Record<string, unknown>> = []
    await renderEditor({ onSave: (input: Record<string, unknown>) => { saved.push(input) } })
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '  发布周报  ' } })
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: '整理并发布 $ARGUMENTS\n\n详细步骤。' } })
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    expect(saved).toHaveLength(1)
    // POO-324: description = the body's first non-blank line; body travels verbatim.
    expect(saved[0]).toEqual({ name: '发布周报', description: '整理并发布 $ARGUMENTS', body: '整理并发布 $ARGUMENTS\n\n详细步骤。' })
  })

  // POO-324 (复核修正) — form-level gating: a fresh dialog is silent; once
  // ANY field changed every current reason shows (a greyed save alone never
  // said WHY — P3-14); an untouched edit-mode form stays silent.
  it('opens without any validation line, reveals the body reason after typing only the name, and keeps an untouched edit form silent', async () => {
    const saved: Array<Record<string, unknown>> = []
    await renderEditor({ onSave: (input: Record<string, unknown>) => { saved.push(input) } })
    // Fresh dialog: blank fields, greyed save, and no red line anywhere.
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId('project-prompt-name-invalid')).toBeNull()
    expect(screen.queryByTestId('project-prompt-name-conflict')).toBeNull()
    expect(screen.queryByTestId('project-prompt-name-reserved')).toBeNull()
    expect(screen.queryByTestId('project-prompt-body-blank')).toBeNull()

    // Only the name is typed: the untouched-but-blank body still explains
    // itself (form-level gate) and save stays greyed — the greyed button
    // itself offers no click to reveal anything.
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '新提示词' } })
    expect(screen.getByTestId('project-prompt-body-blank').textContent).toContain('不能为空')
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
    expect(saved).toHaveLength(0)

    cleanup()

    // Untouched EDIT mode: prefilled valid name/body — no red lines at all.
    await renderEditor({ editing: PROMPTS[0] })
    expect(screen.queryByTestId('project-prompt-body-blank')).toBeNull()
    expect(screen.queryByTestId('project-prompt-name-invalid')).toBeNull()
    expect(screen.queryByTestId('project-prompt-name-conflict')).toBeNull()
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(false)
  })

  it('P3-11: the per-project count ceiling blocks create with its own line', async () => {
    await renderEditor({ countLimitReached: true })
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '新提示词' } })
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: 'b' } })
    expect(screen.getByTestId('project-prompt-editor-count-limit').textContent).toContain('100')
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
  })

  // POO-324 (review P2): the inline reasons track the CURRENT issues — once
  // the body is filled the reason disappears again and save turns usable.
  it('clears the body reason once a valid body is typed and enables save', async () => {
    const saved: Array<Record<string, unknown>> = []
    await renderEditor({ onSave: (input: Record<string, unknown>) => { saved.push(input) } })
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '新提示词' } })
    expect(screen.getByTestId('project-prompt-body-blank')).toBeTruthy()
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: '有效正文' } })
    expect(screen.queryByTestId('project-prompt-body-blank')).toBeNull()
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('project-prompt-editor-save'))
    expect(saved).toHaveLength(1)
  })

  // POO-324 (review P2): edit mode prefills BOTH fields.
  it('edit mode prefills the name and the body inputs', async () => {
    await renderEditor({ editing: PROMPTS[0] })
    expect((screen.getByTestId('project-prompt-name') as HTMLInputElement).value).toBe('整理本周周报')
    expect((screen.getByTestId('project-prompt-body') as HTMLTextAreaElement).value).toBe('请整理本周会话与文件成周报。重点：$ARGUMENTS')
  })

  // POO-324 (review) — 第1条: typing only the body explains the blank NAME
  // (the greyed save alone never said WHY).
  it('typing only the body reveals the name_blank reason and keeps save greyed', async () => {
    await renderEditor()
    expect(screen.queryByTestId('project-prompt-name-blank')).toBeNull()
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: '只写了正文' } })
    expect(screen.getByTestId('project-prompt-name-blank').textContent).toContain('不能为空')
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
  })

  // POO-324 (review) — 第2条: historical data whose INITIAL values are
  // invalid (the old pre-check let a whitespace-only body through) explains
  // itself the moment the edit dialog opens — untouched, save greyed.
  it('an edited prompt whose initial body is blank shows the body reason on open', async () => {
    await renderEditor({ editing: makePrompt({ body: '   ' }) })
    expect(screen.getByTestId('project-prompt-body-blank').textContent).toContain('不能为空')
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
    // The name is valid — no name reason may appear for it.
    expect(screen.queryByTestId('project-prompt-name-blank')).toBeNull()
  })
})

// ============================================================================
// P3-14 — the detail page's edit dialog sees the WHOLE directory's names, so
// renaming onto ANOTHER existing prompt is flagged before the wire.
// ============================================================================

describe('P3-14 — 编辑模式的重名预检覆盖全部已有提示词', () => {
  it('a rename onto another existing name (not its own) is flagged and blocks save', async () => {
    await renderDetail({
      prompt: PROMPTS[0],
      directoryNames: ['整理本周周报', '发布检查清单'],
    })
    fireEvent.click(screen.getByTestId('project-prompt-detail-edit'))
    fireEvent.change(screen.getByTestId('project-prompt-name'), { target: { value: '发布检查清单' } })
    expect(screen.getByTestId('project-prompt-name-conflict')).toBeTruthy()
    expect((screen.getByTestId('project-prompt-editor-save') as HTMLButtonElement).disabled).toBe(true)
  })
})

// ============================================================================
// POO-324 (review P2) — the submit-proposal dialog: TWO fields only (name +
// body, no description input); the description is derived from the body's
// first non-blank line on submit through buildProjectPromptWriteInput.
// ============================================================================

describe('ProjectPromptSubmitDialog — POO-324 两字段与派生描述', () => {
  async function renderSubmit(props: Record<string, unknown> = {}) {
    const { ProjectPromptSubmitDialog } = await import('../ProjectPromptSubmitDialog')
    return render(
      createElement(I18nextProvider, { i18n },
        createElement(ProjectPromptSubmitDialog, {
          open: true,
          prompt: PROMPTS[0],
          submitting: false,
          onCancel: () => {},
          onSubmit: () => {},
          ...props,
        } as never),
      ),
    )
  }

  it('renders two fields only (name + body, no description input), prefilled from the prompt', async () => {
    await renderSubmit()
    expect(screen.getByTestId('project-prompt-submit-dialog')).toBeTruthy()
    // Two form fields in the whole dialog: the name input and the body
    // textarea — no description field (POO-324).
    const fields = screen.getByTestId('project-prompt-submit-dialog').querySelectorAll('input,textarea')
    expect(fields).toHaveLength(2)
    expect((screen.getByTestId('project-prompt-submit-name') as HTMLInputElement).value).toBe('整理本周周报')
    expect((screen.getByTestId('project-prompt-submit-body') as HTMLTextAreaElement).value).toBe('请整理本周会话与文件成周报。重点：$ARGUMENTS')
  })

  it('an untouched submit rides buildProjectPromptWriteInput: the description is the body-derived one', async () => {
    const submitted: Array<Record<string, unknown>> = []
    await renderSubmit({ onSubmit: (input: Record<string, unknown>) => { submitted.push(input) } })
    fireEvent.click(screen.getByTestId('project-prompt-submit-confirm'))
    expect(submitted).toHaveLength(1)
    // The body is one line, so the derived description is that line verbatim.
    expect(submitted[0]).toEqual({
      name: '整理本周周报',
      description: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
      body: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
    })
  })

  it('a multi-line body derives the description from its first non-blank line, body verbatim', async () => {
    const submitted: Array<Record<string, unknown>> = []
    await renderSubmit({ onSubmit: (input: Record<string, unknown>) => { submitted.push(input) } })
    fireEvent.change(screen.getByTestId('project-prompt-submit-body'), { target: { value: '\n\n  建议的首行  \r\n第二行' } })
    fireEvent.click(screen.getByTestId('project-prompt-submit-confirm'))
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toEqual({
      name: '整理本周周报',
      description: '建议的首行',
      body: '\n\n  建议的首行  \r\n第二行',
    })
  })

  it('a whitespace-only body greys the confirm button and submit never fires', async () => {
    const submitted: Array<Record<string, unknown>> = []
    await renderSubmit({ onSubmit: (input: Record<string, unknown>) => { submitted.push(input) } })
    fireEvent.change(screen.getByTestId('project-prompt-submit-body'), { target: { value: '  \n\t ' } })
    const confirm = screen.getByTestId('project-prompt-submit-confirm') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.click(confirm)
    expect(submitted).toHaveLength(0)
  })
})

// ============================================================================
// P1-2 — the review panel: a DECIDED proposal leaves the list immediately,
// and its buttons cannot fire a second decide call.
// ============================================================================

const PROPOSAL: ProjectPromptProposal = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  projectId: SCOPE.projectId,
  promptId: PROMPTS[0]!.id,
  promptName: '整理本周周报',
  baseVersion: 3,
  name: '整理本周周报（建议版）',
  description: '把建议版描述放进来',
  body: '建议版正文',
  status: 'pending',
  createdByAccountId: '22222222-2222-4222-8222-222222222222',
  createdAt: '2026-12-08T00:00:00.000Z',
  decidedByAccountId: null,
  decidedAt: null,
}

describe('ProjectPromptReviewPanel — P1-2 采纳后条目消失', () => {
  async function renderReview(props: Record<string, unknown> = {}) {
    const { ProjectPromptReviewPanel } = await import('../ProjectPromptReviewPanel')
    return render(
      createElement(I18nextProvider, { i18n },
        createElement(ProjectPromptReviewPanel, {
          scope: SCOPE,
          prompts: PROMPTS,
          onBack: () => {},
          ...props,
        } as never),
      ),
    )
  }

  it('an adopt removes the row at once and a second click cannot fire another decide call', async () => {
    const decideCalls: string[] = []
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ppromptListProposals: async () => ({ contractVersion: 1, projectId: SCOPE.projectId, proposals: [PROPOSAL] }),
        ppromptDecideProposal: async (input: { proposalId: string }) => {
          decideCalls.push(input.proposalId)
          return { contractVersion: 1, proposal: { ...PROPOSAL, status: 'adopted' }, prompt: PROMPTS[0] }
        },
      },
    })
    await renderReview()
    // The proposals load asynchronously — wait for the row before acting.
    await waitFor(() => expect(screen.getByTestId('project-prompt-review-item')).toBeTruthy())

    fireEvent.click(screen.getByTestId('project-prompt-review-adopt'))
    // The decided row leaves the review list immediately…
    await waitFor(() => expect(screen.queryByTestId('project-prompt-review-item')).toBeNull())
    expect(screen.getByTestId('project-prompt-review-empty')).toBeTruthy()
    // …and the decide wire saw EXACTLY one call — the gone row's buttons can
    // no longer fire a second one.
    expect(decideCalls).toEqual([PROPOSAL.id])
  })

  it('a reject removes the row too', async () => {
    const decideCalls: string[] = []
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ppromptListProposals: async () => ({ contractVersion: 1, projectId: SCOPE.projectId, proposals: [PROPOSAL] }),
        ppromptDecideProposal: async (input: { proposalId: string }) => {
          decideCalls.push(input.proposalId)
          return { contractVersion: 1, proposal: { ...PROPOSAL, status: 'rejected' }, prompt: PROMPTS[0] }
        },
      },
    })
    await renderReview()
    await waitFor(() => expect(screen.getByTestId('project-prompt-review-item')).toBeTruthy())
    fireEvent.click(screen.getByTestId('project-prompt-review-reject'))
    await waitFor(() => expect(screen.queryByTestId('project-prompt-review-item')).toBeNull())
    expect(decideCalls).toEqual([PROPOSAL.id])
  })

  // POO-324 (review P2): the panel's description fragment is gone — the
  // proposal's (now write-derived) description field must not leak into the
  // panel text; the suggested name still reads.
  it('renders the suggested name but never the proposal description (POO-324)', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ppromptListProposals: async () => ({ contractVersion: 1, projectId: SCOPE.projectId, proposals: [PROPOSAL] }),
        ppromptDecideProposal: async () => ({ contractVersion: 1 }),
      },
    })
    await renderReview()
    await waitFor(() => expect(screen.getByTestId('project-prompt-review-item')).toBeTruthy())
    const text = screen.getByTestId('project-prompt-review-panel').textContent ?? ''
    // The suggested name is still there…
    expect(text).toContain(PROPOSAL.name)
    // …but the description field is not rendered anywhere.
    expect(text).not.toContain(PROPOSAL.description)
  })

  // P3-11 — the 409 shows the re-base copy (the SUBMIT dialog's existing key)
  // and keeps a visible 重新加载 entry; the entry clears on the next load.
  it('a 409 shows the re-base copy with a reload entry, and reload refetches the list', async () => {
    const decideCalls: string[] = []
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ppromptListProposals: async () => ({ contractVersion: 1, projectId: SCOPE.projectId, proposals: [PROPOSAL] }),
        ppromptDecideProposal: async (input: { proposalId: string }) => {
          decideCalls.push(input.proposalId)
          throw Object.assign(new Error('conflict'), { errorCode: 'pprompt_version_conflict' })
        },
      },
    })
    await renderReview()
    await waitFor(() => expect(screen.getByTestId('project-prompt-review-item')).toBeTruthy())
    fireEvent.click(screen.getByTestId('project-prompt-review-adopt'))
    await waitFor(() => expect(screen.getByTestId('project-prompt-review-conflict-reload')).toBeTruthy())
    // The re-base copy (the existing submit dialog key, one conflict one wording).
    expect(screen.getByTestId('project-prompt-review-conflict-reload').textContent).toContain('改过')
    // The entry itself stays (the base moved under it)…
    expect(screen.getByTestId('project-prompt-review-item')).toBeTruthy()
    // …and 重新加载 refetches, clearing the face.
    fireEvent.click(screen.getByTestId('project-prompt-review-reload'))
    await waitFor(() => expect(screen.queryByTestId('project-prompt-review-conflict-reload')).toBeNull())
    expect(screen.getByTestId('project-prompt-review-item')).toBeTruthy()
  })
})

// ============================================================================
// P1-3 — a background directory refresh re-creates the prompt OBJECT while
// the editor is open; the typed fields must survive it.
// ============================================================================

describe('P1-3 — 编辑中途列表刷新，输入保留', () => {
  it('a re-created editing object (same id/version) does not wipe the typed fields', async () => {
    setupElectronApi()
    const { view } = await renderDetail({ prompt: PROMPTS[0] })
    fireEvent.click(screen.getByTestId('project-prompt-detail-edit'))
    const typed = '改到一半的正文'
    fireEvent.change(screen.getByTestId('project-prompt-body'), { target: { value: typed } })
    expect((screen.getByTestId('project-prompt-body') as HTMLTextAreaElement).value).toBe(typed)

    // The refreshed directory hands the page a NEW object with the SAME
    // identity (id + version) — exactly what a background refresh produces.
    const { ProjectPromptDetailPage: DetailPage } = await import('../ProjectPromptsPage')
    view.rerender(
      createElement(I18nextProvider, { i18n },
        createElement(DetailPage, {
          scope: SCOPE,
          prompt: { ...PROMPTS[0] },
          onDeleted: () => {},
          onBack: () => {},
          onBackToList: () => {},
        } as never),
      ),
    )
    expect((screen.getByTestId('project-prompt-body') as HTMLTextAreaElement).value).toBe(typed)
    expect((screen.getByTestId('project-prompt-name') as HTMLInputElement).value).toBe('整理本周周报')
  })
})

// ============================================================================
// P1-4 — the skills/prompts view mutual exclusion, through the REAL guard
// hook the shell mounts (atoms/projectPrompts).
// ============================================================================

describe('P1-4 — 开提示词视图 → 进技能视图 → 提示词视图关闭', () => {
  it('the guard hook closes the prompts view whenever the skills view is open', async () => {
    const { useCallback, useState } = await import('react')
    const { usePromptsViewClosedWhileSkillsViewOpen } = await import('@/atoms/projectPrompts')

    let closedCount = 0
    function TwoViewsHarness() {
      const [skillsOpen, setSkillsOpen] = useState(false)
      const [promptsOpen, setPromptsOpen] = useState(true)
      // The shell passes a stable callback (useCallback) — mirror that here
      // so the effect does not re-run on every render.
      const closePromptsView = useCallback(() => {
        closedCount += 1
        setPromptsOpen(false)
      }, [])
      usePromptsViewClosedWhileSkillsViewOpen(skillsOpen, closePromptsView)
      return createElement('div', null,
        createElement('span', { 'data-testid': 'harness-skills' }, String(skillsOpen)),
        createElement('span', { 'data-testid': 'harness-prompts' }, String(promptsOpen)),
        createElement('button', { 'data-testid': 'harness-open-skills', onClick: () => setSkillsOpen(true) }),
      )
    }

    render(createElement(TwoViewsHarness))
    expect(screen.getByTestId('harness-prompts').textContent).toBe('true')

    // The skills view opens (any entry — the shell mounts ONE guard for all).
    fireEvent.click(screen.getByTestId('harness-open-skills'))
    await waitFor(() => expect(screen.getByTestId('harness-prompts').textContent).toBe('false'))
    expect(closedCount).toBe(1)
  })
})
