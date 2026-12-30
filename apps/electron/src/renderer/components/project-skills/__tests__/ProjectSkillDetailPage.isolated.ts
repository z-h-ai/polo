import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectSkill, ProjectSkillLocalState } from '@polo-ai/shared/protocol'
import { createElement, type ReactNode } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// The native mini-editor is stubbed: the popover itself has its own
// enterprise test; here we pin the WIRING (config spread + close-refresh).
const editPopoverMounts: Array<{ context: Record<string, unknown>; onOpenChange?: (open: boolean) => void }> = []
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: (props: {
    trigger: ReactNode
    context: Record<string, unknown>
    onOpenChange?: (open: boolean) => void
  }) => {
    editPopoverMounts.push({ context: props.context, onOpenChange: props.onOpenChange })
    return createElement(
      'div',
      { 'data-testid': 'edit-popover-stub' },
      props.trigger,
    )
  },
  getEditConfig: (key: string, location: string) => ({
    context: { label: key, filePath: `${location}/SKILL.md` },
  }),
  getProjectSkillEditConfig: (kind: 'metadata' | 'instructions', skillDir: string, projectId: string) => ({
    context: {
      label: kind === 'metadata' ? 'Project Skill Metadata' : 'Project Skill Instructions',
      filePath: `${skillDir}/SKILL.md`,
      enterpriseProjectId: projectId,
    },
  }),
}))

mock.module('@/components/info', () => ({
  Info_Page: Object.assign(
    ({ children, className }: { children?: ReactNode; className?: string }) => createElement('div', { className }, children),
    {
      Content: ({ children, className }: { children?: ReactNode; className?: string }) => createElement('div', { className }, children),
    },
  ),
  Info_Section: ({ title, actions, children }: { title?: string; actions?: ReactNode; children?: ReactNode }) =>
    createElement('section', null, createElement('div', null, title, actions), children),
  Info_Table: Object.assign(
    ({ children }: { children?: ReactNode }) => createElement('table', null, createElement('tbody', null, children)),
    {
      Row: ({ label, value }: { label: string; value: React.ReactNode }) =>
        createElement('tr', null, createElement('th', null, label), createElement('td', null, value)),
    },
  ),
  Info_Markdown: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-testid': 'info-markdown-stub' }, children),
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { getDefaultStore } = await import('jotai')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')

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

const CREATOR_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_MEMBER_ID = '99999999-9999-4999-8999-999999999999'

function makeSkill(overrides: Partial<ProjectSkill> = {}): ProjectSkill {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: SCOPE.projectId,
    slug: 'sales-playbook',
    name: '销售话术助手',
    description: '用于整理区域客户沟通口径',
    icon: '⚡',
    source: 'chat',
    files: [
      { path: 'SKILL.md', sizeBytes: 512, sha256: 'a'.repeat(64) },
      { path: 'templates/intro.md', sizeBytes: 128, sha256: 'b'.repeat(64) },
    ],
    checksum: `sha256:${'a'.repeat(64)}`,
    createdByAccountId: CREATOR_ID,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 4,
    versionCount: 4,
    canDirectEdit: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

function makeLocalState(overrides: Partial<ProjectSkillLocalState> = {}): ProjectSkillLocalState {
  return {
    slug: 'sales-playbook',
    skillId: '11111111-1111-4111-8111-111111111111',
    path: '/Users/dev/Projects/p1/skills/sales-playbook',
    baseVersion: 4,
    dirty: false,
    pending: null,
    serverHasNewerVersion: false,
    localError: null,
    ...overrides,
  }
}

const DEFAULT_SKILL_MD = '---\nname: "销售话术助手"\ndescription: "用于整理区域客户沟通口径"\n---\n\n# 实战步骤\n先确认客户痛点。'

interface Harness {
  getSourceCalls: Array<Record<string, unknown>>
  getFilesCalls: Array<Record<string, unknown>>
  deleteCalls: Array<Record<string, unknown>>
  exportCalls: Array<Record<string, unknown>>
  discardCalls: Array<Record<string, unknown>>
  submitLocalCalls: Array<Record<string, unknown>>
  copySpaceCalls: Array<Record<string, unknown>>
  enablementCalls: Array<Record<string, unknown>>
}

function setupElectronApi(options?: {
  getSourceImpl?: (input: Record<string, unknown>) => Promise<{ content: string }>
}): Harness {
  const harness: Harness = {
    getSourceCalls: [],
    getFilesCalls: [],
    deleteCalls: [],
    exportCalls: [],
    discardCalls: [],
    submitLocalCalls: [],
    copySpaceCalls: [],
    enablementCalls: [],
  }

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pskillGetSource: async (input: Record<string, unknown>) => {
        harness.getSourceCalls.push(input)
        if (options?.getSourceImpl) return options.getSourceImpl(input)
        return { content: DEFAULT_SKILL_MD }
      },
      pskillGetFiles: async (input: Record<string, unknown>) => {
        harness.getFilesCalls.push(input)
        return { files: [] }
      },
      pskillDelete: async (input: Record<string, unknown>) => {
        harness.deleteCalls.push(input)
        return { contractVersion: 2 as const, projectId: SCOPE.projectId, skillId: input.skillId, deleted: true, revision: 'd'.repeat(64) }
      },
      pskillExport: async (input: Record<string, unknown>) => {
        harness.exportCalls.push(input)
        return { canceled: false, savedPath: '/tmp/sales-playbook.zip', sizeBytes: 512 }
      },
      pskillSetEnablement: async (input: Record<string, unknown>) => {
        harness.enablementCalls.push(input)
        return {
          contractVersion: 2 as const,
          revision: 'e'.repeat(64),
          enablement: {
            accountId: CREATOR_ID,
            projectId: SCOPE.projectId,
            skillRefKind: 'project',
            skillRefId: '11111111-1111-4111-8111-111111111111',
            enabled: false,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        }
      },
      pskillDiscardLocalChanges: async (input: Record<string, unknown>) => {
        harness.discardCalls.push(input)
        return makeLocalState({ dirty: false })
      },
      pskillSubmitLocalCopy: async (input: Record<string, unknown>) => {
        harness.submitLocalCalls.push(input)
        return { mode: 'published', response: { contractVersion: 2 as const, revision: 'f'.repeat(64), skill: makeSkill() } }
      },
      pskillCopySpaceSkillToProject: async (input: Record<string, unknown>) => {
        harness.copySpaceCalls.push(input)
        return { contractVersion: 2 as const, revision: 'g'.repeat(64), skill: makeSkill({ slug: 'ppt-outline', name: 'PPT 大纲生成（项目版）' }) }
      },
    },
  })

  return harness
}

beforeEach(async () => {
  toastErrorCalls.length = 0
  toastSuccessCalls.length = 0
  editPopoverMounts.length = 0
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

async function renderDetail(props: Record<string, unknown> = {}) {
  const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')
  return render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
    scope: SCOPE,
    skill: makeSkill(),
    localState: makeLocalState(),
    enabled: true,
    onBack: mock(() => {}),
    ...props,
  })))
}

describe('ProjectSkillDetailPage (POO-253 v2)', () => {
  it('renders the v2 top bar, hero and meta grid (creator name resolved, no source row, no preview/source tabs)', async () => {
    setupElectronApi()

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      resolveMemberName: (accountId: string) => (accountId === CREATOR_ID ? '林奕' : null),
    })

    // Top bar: 返回对话 (back closes the whole skills view) + 历史版本.
    expect(screen.getByTestId('project-skill-detail-back').textContent).toContain('返回对话')
    expect(screen.getByTestId('project-skill-detail-history').textContent).toContain('历史版本')

    // Meta grid: resolved creator, enablement phrasing, version summary.
    expect(screen.getByTestId('project-skill-meta-created-by').textContent).toBe('林奕')
    expect(screen.getByTestId('project-skill-meta-enablement').textContent).toContain('仅影响我')
    expect(screen.getByTestId('project-skill-meta-version').textContent).toContain('v4')
    expect(screen.getByTestId('project-skill-meta-version').textContent).toContain('4')

    // v2 removals: no source row / badge, no preview⇄source tab, no textarea.
    expect(document.body.textContent).not.toContain('对话创建')
    expect(screen.queryByTestId('project-skill-detail-source-badge')).toBeNull()
    expect(screen.queryByTestId('project-skill-tab-source')).toBeNull()
    expect(screen.queryByTestId('project-skill-source-textarea')).toBeNull()

    // Instructions preview loads from the machine-local projection and strips
    // the YAML frontmatter.
    await waitFor(() => expect(screen.getByTestId('project-skill-instructions-preview')).toBeTruthy())
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).toContain('# 实战步骤')
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).not.toContain('---')

    // Package file chips carry the manifest paths.
    expect(screen.getByTestId('project-skill-files-list').textContent).toContain('SKILL.md')
    expect(screen.getByTestId('project-skill-files-list').textContent).toContain('templates/intro.md')
  })

  it('dirty bar: direct editor 提交更新 submits without a note (no dialog); 放弃 asks the caller to discard', async () => {
    setupElectronApi()
    const onDiscardLocal = mock(async () => {})
    const onSubmitLocalCopy = mock(async (_note?: string) => {})

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      localState: makeLocalState({ dirty: true }),
      onDiscardLocal,
      onSubmitLocalCopy,
    })

    // Hero carries the amber dirty tag; the amber bar is up.
    expect(screen.getByTestId('project-skill-local-tag').textContent).toContain('本地有未提交改动')
    expect(screen.getByTestId('project-skill-local-bar').textContent).toContain('只在我本机生效')

    // Direct editor: no「改了什么」dialog — the optional-note submit travels
    // straight to the caller (AppShell owns the pskillSubmitLocalCopy round trip).
    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(onSubmitLocalCopy).toHaveBeenCalledTimes(1))
    expect(onSubmitLocalCopy.mock.calls[0]).toEqual([undefined])
    expect(screen.queryByTestId('project-skill-submit-dialog')).toBeNull()

    // Discard asks the caller (AppShell refresh + pskillDiscardLocalChanges).
    fireEvent.click(screen.getByTestId('project-skill-local-discard'))
    await waitFor(() => expect(onDiscardLocal).toHaveBeenCalledTimes(1))
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已放弃本地改动'))).toBe(true)
  })

  it('serverHasNewerVersion: the bar replaces the dirty CTA (提交更新 gone) and only 放弃 remains', async () => {
    setupElectronApi()

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      localState: makeLocalState({ dirty: true, serverHasNewerVersion: true, baseVersion: 4 }),
    })

    expect(screen.getByTestId('project-skill-server-ahead-bar').textContent).toContain('项目技能已有新版本')
    expect(screen.queryByTestId('project-skill-local-bar')).toBeNull()
    expect(screen.getByTestId('project-skill-server-ahead-discard').textContent).toContain('放弃')
    expect(screen.queryByTestId('project-skill-local-submit')).toBeNull()
  })

  it('localError: the copy is LOCALIZED by code, the raw English never renders (tooltip only), and 放弃 offers the way out', async () => {
    setupElectronApi()
    const onDiscardLocal = mock(async () => {})

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      // Even a dirty=true report is distrusted when the copy cannot be read.
      localState: makeLocalState({
        dirty: true,
        localError: 'Skill exceeds maximum uncompressed size of 10485760 bytes',
        localErrorCode: 'over_limit',
      }),
      onDiscardLocal,
    })

    const bar = screen.getByTestId('project-skill-local-error-bar')
    // Localized via the stable code, not the raw evaluator sentence.
    expect(bar.textContent).toContain('超出文件数或包大小上限')
    expect(bar.textContent).not.toContain('exceeds maximum uncompressed size')
    // The raw text survives ONLY as the tooltip (logs/support).
    const tooltipCarrier = bar.querySelector('[title]')
    expect(tooltipCarrier?.getAttribute('title')).toContain('exceeds maximum uncompressed size')
    // Submit is unavailable; the dirty tag in the hero is withheld.
    expect(screen.queryByTestId('project-skill-local-bar')).toBeNull()
    expect(screen.queryByTestId('project-skill-server-ahead-bar')).toBeNull()
    expect(screen.queryByTestId('project-skill-local-submit')).toBeNull()
    expect(screen.queryByTestId('project-skill-local-tag')).toBeNull()
    // R1-4: the bar carries the 放弃 exit, wired to handleDiscard.
    expect(screen.getByTestId('project-skill-local-error-discard').textContent).toContain('放弃')
    fireEvent.click(screen.getByTestId('project-skill-local-error-discard'))
    await waitFor(() => expect(onDiscardLocal).toHaveBeenCalledTimes(1))
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已放弃本地改动'))).toBe(true)
  })

  it('localError without a machine code (older shell data) falls back to the generic localized line', async () => {
    setupElectronApi()

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      localState: makeLocalState({ dirty: true, localError: 'unclassified problem' }),
    })

    const bar = screen.getByTestId('project-skill-local-error-bar')
    expect(bar.textContent).toContain('本地副本暂时无法读取')
    expect(bar.textContent).not.toContain('unclassified problem')
  })

  it('submit failure toasts the LOCALIZED message for the wire code, never the AdminClient raw text', async () => {
    setupElectronApi()
    const onSubmitLocalCopy = mock(async (_note?: string) => {
      throw Object.assign(
        new Error('The project skill has a new version. Discard your local changes first.'),
        { code: 'pskill_revision_conflict' },
      )
    })

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      localState: makeLocalState({ dirty: true }),
      onSubmitLocalCopy,
    })

    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(toastErrorCalls).toHaveLength(1))
    const toastText = String(toastErrorCalls[0]![0])
    expect(toastText).toContain('项目技能已有新版本，请先放弃本地改动再基于最新版本修改')
    expect(toastText).not.toContain('Discard your local changes first')
  })

  it('unknown submit errors fall back to the generic localized line (inline for the member dialog, R1-7)', async () => {
    setupElectronApi()
    const onSubmitLocalCopy = mock(async (_note?: string) => {
      throw new Error('pskill weird raw english text')
    })

    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
      localState: makeLocalState({ dirty: true }),
      onSubmitLocalCopy,
    })

    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-skill-submit-note'), { target: { value: '改成三段输出' } })
    fireEvent.click(screen.getByTestId('project-skill-submit-confirm'))
    // R1-7: the member path surfaces the failure INLINE in the (still open)
    // dialog — localized, never the raw AdminClient text, no toast.
    await waitFor(() => expect(screen.getByTestId('project-skill-submit-error')).toBeTruthy())
    expect(screen.getByTestId('project-skill-submit-error').textContent).toContain('操作失败')
    expect(screen.getByTestId('project-skill-submit-error').textContent).not.toContain('raw english text')
    expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy()
    expect(toastErrorCalls).toHaveLength(0)
  })

  it('pending proposal bar (my submission awaiting review) renders from localState.pending', async () => {
    setupElectronApi()

    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
      localState: makeLocalState({
        dirty: false,
        pending: { proposalId: 'p-1', note: '改了三段', submittedAt: '2026-12-03T00:00:00.000Z' },
      }),
    })

    expect(screen.getByTestId('project-skill-pending-bar').textContent).toContain('我提交的修改待审核')
  })

  it('R1-8: while MY proposal is pending, a dirty bar keeps 放弃 but withholds 提交更新', async () => {
    setupElectronApi()

    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
      localState: makeLocalState({
        dirty: true,
        pending: { proposalId: 'p-1', note: '改了三段', submittedAt: '2026-12-03T00:00:00.000Z' },
      }),
    })

    // The pending bar takes priority; the dirty bar stays with discard only.
    expect(screen.getByTestId('project-skill-pending-bar')).toBeTruthy()
    expect(screen.getByTestId('project-skill-local-bar')).toBeTruthy()
    expect(screen.getByTestId('project-skill-local-discard')).toBeTruthy()
    expect(screen.queryByTestId('project-skill-local-submit')).toBeNull()
  })

  it('R1-7: a member submit failure keeps the dialog OPEN, preserves the note, and shows the localized error inline', async () => {
    setupElectronApi()
    const onSubmitLocalCopy = mock(async (_note?: string) => {
      throw Object.assign(
        new Error('The project skill has a new version. Discard your local changes first.'),
        { code: 'pskill_revision_conflict' },
      )
    })

    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
      localState: makeLocalState({ dirty: true }),
      onSubmitLocalCopy,
    })

    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-skill-submit-note'), { target: { value: '改成三段输出' } })
    fireEvent.click(screen.getByTestId('project-skill-submit-confirm'))

    await waitFor(() => expect(onSubmitLocalCopy).toHaveBeenCalledTimes(1))
    // The dialog is still open, the note survived, and the failure is INLINE —
    // localized by wire code, never the AdminClient raw text, and no toast.
    expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy()
    expect((screen.getByTestId('project-skill-submit-note') as HTMLTextAreaElement).value).toBe('改成三段输出')
    const inlineError = screen.getByTestId('project-skill-submit-error')
    expect(inlineError.textContent).toContain('项目技能已有新版本，请先放弃本地改动再基于最新版本修改')
    expect(inlineError.textContent).not.toContain('Discard your local changes')
    expect(toastErrorCalls).toHaveLength(0)
  })

  it('member submit flow: 提交更新 opens the dialog, blank note cannot submit, note travels with the call', async () => {
    const harness = setupElectronApi()
    const onSubmitLocalCopy = mock(async (_note?: string) => {})

    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
      localState: makeLocalState({ dirty: true }),
      onSubmitLocalCopy,
    })

    // Member: the click opens the「改了什么」dialog first.
    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    const dialog = await waitFor(() => screen.getByTestId('project-skill-submit-dialog'))
    expect(dialog).toBeTruthy()

    const confirm = screen.getByTestId('project-skill-submit-confirm') as HTMLButtonElement
    // Blank note: required hint + disabled submit.
    expect(confirm.disabled).toBe(true)
    expect(screen.getByTestId('project-skill-submit-note-required').textContent).toContain('描述')
    expect(screen.getByTestId('project-skill-submit-note-counter').textContent).toBe('0/500')

    // Whitespace-only is still blank.
    fireEvent.change(screen.getByTestId('project-skill-submit-note'), { target: { value: '   ' } })
    expect((screen.getByTestId('project-skill-submit-confirm') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByTestId('project-skill-submit-note'), { target: { value: '把输出模板改成三段' } })
    expect(screen.getByTestId('project-skill-submit-note-counter').textContent).toBe('9/500')
    const confirmNow = screen.getByTestId('project-skill-submit-confirm') as HTMLButtonElement
    expect(confirmNow.disabled).toBe(false)
    fireEvent.click(confirmNow)
    await waitFor(() => expect(onSubmitLocalCopy).toHaveBeenCalledTimes(1))
    expect(onSubmitLocalCopy.mock.calls[0]).toEqual(['把输出模板改成三段'])
    // The dialog's own submit never hits IPC — the caller (AppShell) owns it.
    expect(harness.submitLocalCalls).toHaveLength(0)
  })

  it('mini editor wiring: pencils carry enterpriseProjectId (project-skill contexts) and closing refreshes', async () => {
    const setup = setupElectronApi()
    void setup
    const onEditPopoverClosed = mock(() => {})

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      onEditPopoverClosed,
    })

    await waitFor(() => expect(editPopoverMounts.length).toBeGreaterThanOrEqual(2))
    // Both pencils are locatable by E2E and carry the 用 AI 编辑 label.
    expect(screen.getByTestId('project-skill-edit-description-btn').getAttribute('aria-label')).toBe('用 AI 编辑')
    expect(screen.getByTestId('project-skill-edit-instructions-btn').getAttribute('aria-label')).toBe('用 AI 编辑')
    // Both contexts bind the project (C6 narrow exception) and point at the
    // machine-local SKILL.md.
    for (const mount of editPopoverMounts) {
      expect(mount.context.enterpriseProjectId).toBe(SCOPE.projectId)
      expect(String(mount.context.filePath).endsWith('/SKILL.md')).toBe(true)
      expect(String(mount.context.label).startsWith('Project Skill')).toBe(true)
    }
    // Closing the popover triggers the caller refresh.
    editPopoverMounts[0]!.onOpenChange!(false)
    expect(onEditPopoverClosed).toHaveBeenCalledTimes(1)
  })

  it('without localState.path the metadata pencil renders disabled and the instructions pencil is absent', async () => {
    setupElectronApi()

    await renderDetail({ localState: null })

    await waitFor(() => expect(screen.getByTestId('project-skill-instructions-preview')).toBeTruthy())
    expect(editPopoverMounts.length).toBe(0)
    const disabledPencil = screen.getByTestId('project-skill-edit-description-btn') as HTMLButtonElement
    expect(disabledPencil.disabled).toBe(true)
    expect(screen.queryByTestId('project-skill-edit-instructions-btn')).toBeNull()
  })

  it('review shortcut bar: direct editor with pendingProposalCount > 0 gets 待审核 bar + 去审核', async () => {
    setupElectronApi()
    const onOpenReview = mock(() => {})

    await renderDetail({
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      skill: makeSkill({ pendingProposalCount: 1 }),
      onOpenReview,
    })

    expect(screen.getByTestId('project-skill-review-bar').textContent).toContain('待审核')
    fireEvent.click(screen.getByTestId('project-skill-review-bar-goto'))
    expect(onOpenReview).toHaveBeenCalledTimes(1)
  })

  it('space skill variant: read-only badge + grey bar, NO pencils anywhere, copy calls pskillCopySpaceSkillToProject with spaceSkillSlug', async () => {
    const harness = setupElectronApi()
    const onCopySpaceSkill = mock(async () => {})

    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      spaceSkill: { slug: 'ppt-outline', name: 'PPT 大纲生成', description: '生成 PPT 大纲', icon: '🎨', content: '# 步骤\n确认主题' },
      localState: null,
      enabled: true,
      onBack: mock(() => {}),
      onCopySpaceSkill,
    })))

    expect(screen.getByTestId('project-skill-space-badge').textContent).toContain('空间技能')
    expect(screen.getByTestId('project-skill-space-bar').textContent).toContain('不可直接修改')
    // Read-only: no EditPopover trigger mounts at all.
    expect(editPopoverMounts.length).toBe(0)
    expect(screen.queryByTestId('project-skill-detail-history')).toBeNull()
    // Preview uses the carried SKILL.md body.
    await waitFor(() => expect(screen.getByTestId('project-skill-instructions-preview')).toBeTruthy())
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).toContain('# 步骤')

    // Copy to project: LOCAL_ONLY channel with the space skill slug, then the
    // caller refresh hook.
    fireEvent.click(screen.getByTestId('project-skill-copy-to-project'))
    await waitFor(() => expect(harness.copySpaceCalls).toHaveLength(1))
    expect(harness.copySpaceCalls[0]).toMatchObject({ ...SCOPE, spaceSkillSlug: 'ppt-outline' })
    await waitFor(() => expect(onCopySpaceSkill).toHaveBeenCalledTimes(1))
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已复制为项目技能'))).toBe(true)
  })

  it('R3: compact back = 返回技能列表 — clears the selection via onBackToList, NOT onBack', async () => {
    setupElectronApi()
    const onBack = mock(() => {})
    const onBackToList = mock(() => {})

    await renderDetail({ isCompact: true, onBack, onBackToList })

    const backBtn = screen.getByTestId('project-skill-detail-back')
    expect(backBtn.textContent).toContain('返回技能列表')
    fireEvent.click(backBtn)
    expect(onBackToList).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()

    // Desktop keeps the close-the-view semantics.
    cleanup()
    const onBackDesktop = mock(() => {})
    const onBackToListDesktop = mock(() => {})
    await renderDetail({ isCompact: false, onBack: onBackDesktop, onBackToList: onBackToListDesktop })
    expect(screen.getByTestId('project-skill-detail-back').textContent).toContain('返回对话')
    fireEvent.click(screen.getByTestId('project-skill-detail-back'))
    expect(onBackDesktop).toHaveBeenCalledTimes(1)
    expect(onBackToListDesktop).not.toHaveBeenCalled()
  })

  // 门禁负载下串联多个 waitFor 真实定时器会超默认 5s（gate 实测 5810ms 假红；
  // 单文件复跑恒绿）——纯预算放宽到 20s，断言与等待语义不变（1e59f2e7d 同款）。
  it('R3-6/N5: Esc cannot close the submit dialog while the request is in flight; success closes; later Esc still closes', async () => {
    setupElectronApi()
    let resolveSubmit!: () => void
    const onSubmitLocalCopy = mock((_note?: string) => new Promise<void>((resolve) => { resolveSubmit = resolve }))

    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
      localState: makeLocalState({ dirty: true }),
      onSubmitLocalCopy,
    })

    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-skill-submit-note'), { target: { value: '改成三段输出' } })
    fireEvent.click(screen.getByTestId('project-skill-submit-confirm'))

    // In flight: the confirm is disabled and Esc/mask cannot close — closing
    // mid-request would leave neither the inline error nor a toast.
    await waitFor(() => expect((screen.getByTestId('project-skill-submit-confirm') as HTMLButtonElement).disabled).toBe(true))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy()
    expect((screen.getByTestId('project-skill-submit-note') as HTMLTextAreaElement).value).toBe('改成三段输出')

    // Success closes the dialog.
    resolveSubmit()
    await waitFor(() => expect(screen.queryByTestId('project-skill-submit-dialog')).toBeNull())

    // Counter-case: with no request in flight, Esc DOES close the dialog.
    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(screen.getByTestId('project-skill-submit-dialog')).toBeTruthy())
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('project-skill-submit-dialog')).toBeNull())
  }, 20000)

  it('R1-6: space-skill copy slug conflict opens the rename dialog and retries with targetSlug; non-conflict errors stay generic', async () => {
    const harness = setupElectronApi()
    const onCopySpaceSkill = mock(async () => {})
    let attempts = 0
    // Second attempt (renamed) succeeds; first hits the wire slug conflict.
    window.electronAPI.pskillCopySpaceSkillToProject = async (input: Record<string, unknown>) => {
      harness.copySpaceCalls.push(input)
      attempts += 1
      if (attempts === 1) {
        throw Object.assign(new Error('slug already exists'), { code: 'pskill_slug_conflict' })
      }
      return { contractVersion: 2 as const, revision: 'g'.repeat(64), skill: makeSkill({ slug: 'ppt-outline-x1' }) }
    }

    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      spaceSkill: { slug: 'ppt-outline', name: 'PPT 大纲生成', description: '生成 PPT 大纲', icon: '🎨' },
      localState: null,
      enabled: true,
      onBack: mock(() => {}),
      onCopySpaceSkill,
    })))

    fireEvent.click(screen.getByTestId('project-skill-copy-to-project'))
    await waitFor(() => expect(attempts).toBe(1))
    // The conflict is recoverable: the rename dialog appears (import-flow pattern).
    await waitFor(() => expect(screen.getByTestId('project-skill-copy-conflict-dialog')).toBeTruthy())
    // R4-3: the whole dialog speaks in SLUG terms — title, conflict line, and
    // placeholder (the retry picks only the target slug; the skill keeps its
    // own name, the IPC carries no name parameter).
    expect(screen.getByTestId('project-skill-copy-conflict-dialog').textContent).toContain('技能标识（slug）')
    expect(screen.getByTestId('project-skill-copy-conflict-error').textContent).toContain('已存在相同技能标识（slug）')
    expect(toastErrorCalls.some((args) => String(args[0]).includes('已存在相同技能标识'))).toBe(true)
    expect((screen.getByTestId('project-skill-copy-conflict-input') as HTMLInputElement).placeholder)
      .toBe('输入新的技能标识（slug）…')

    // Empty input cannot retry; a typed name derives a valid slug and retries.
    expect((screen.getByTestId('project-skill-copy-conflict-confirm') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('project-skill-copy-conflict-input'), { target: { value: 'PPT 大纲（项目版）' } })
    expect((screen.getByTestId('project-skill-copy-conflict-confirm') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('project-skill-copy-conflict-confirm'))

    await waitFor(() => expect(attempts).toBe(2))
    const retryInput = harness.copySpaceCalls[1]!
    expect(retryInput).toMatchObject({ ...SCOPE, spaceSkillSlug: 'ppt-outline' })
    expect(String(retryInput.targetSlug)).toMatch(/^[a-z0-9][a-z0-9-]+$/)
    // Success closes the dialog, toasts, and hands control to the caller.
    await waitFor(() => expect(screen.queryByTestId('project-skill-copy-conflict-dialog')).toBeNull())
    await waitFor(() => expect(onCopySpaceSkill).toHaveBeenCalledTimes(1))
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已复制为项目技能'))).toBe(true)
  })

  it('enforces delete permission gate: member non-creator is disabled with hint; creator/manager enabled; export works', async () => {
    const harness = setupElectronApi()

    // Case 1: member who is NOT the creator -> delete disabled + hint shown
    await renderDetail({
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      skill: makeSkill({ canDirectEdit: false }),
    })

    const deleteBtnMember = screen.getByTestId('project-skill-detail-delete') as HTMLButtonElement
    expect(deleteBtnMember.disabled).toBe(true)
    expect(deleteBtnMember.title).toContain('仅创建者或管理员可删除')

    cleanup()

    // Case 2: creator -> delete enabled; export goes through IPC
    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'member' })
    expect((screen.getByTestId('project-skill-detail-delete') as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(screen.getByTestId('project-skill-detail-export'))
    await waitFor(() => expect(harness.exportCalls).toHaveLength(1))
    expect(harness.exportCalls[0]).toMatchObject({ ...SCOPE, skillId: '11111111-1111-4111-8111-111111111111', suggestedFileName: 'sales-playbook.zip' })
  })

  it('R1-3: delete success does NOT close the skills view — the caller gets the id, onBack stays untouched', async () => {
    const harness = setupElectronApi()
    const onBack = mock(() => {})
    const onSkillDeleted = mock(() => {})

    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'owner', onBack, onSkillDeleted })

    fireEvent.click(screen.getByTestId('project-skill-detail-delete'))
    // Confirmed through the shared ask.
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(onSkillDeleted).toHaveBeenCalledTimes(1))
    expect(harness.deleteCalls).toHaveLength(1)
    expect(harness.deleteCalls[0]).toMatchObject({ ...SCOPE, skillId: '11111111-1111-4111-8111-111111111111' })
    // R1-3: the AppShell owns what renders next (next skill / empty state) —
    // the detail page must not close the whole view itself.
    expect(onBack).not.toHaveBeenCalled()
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已删除'))).toBe(true)
  })

  it('passes updated enablement to onEnabledChange when toggling the hero switch', async () => {
    setupElectronApi()
    const onEnabledChange = mock((_enabled: boolean, _enablement?: unknown) => {})

    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'owner', onEnabledChange })

    fireEvent.click(screen.getByTestId('project-skill-detail-switch'))
    await waitFor(() => expect(onEnabledChange).toHaveBeenCalledTimes(1))
    expect(onEnabledChange.mock.calls[0]![0]).toBe(false)
    expect(onEnabledChange.mock.calls[0]![1]).toMatchObject({
      skillRefKind: 'project',
      skillRefId: '11111111-1111-4111-8111-111111111111',
      enabled: false,
    })
  })

  it('loads SKILL.md via pskillGetSource and shows the retry face after pskill_not_found', async () => {
    let attempts = 0
    const harness = setupElectronApi({
      getSourceImpl: async () => {
        attempts += 1
        if (attempts === 1) {
          throw Object.assign(new Error('not found'), { code: 'pskill_not_found' })
        }
        return { content: DEFAULT_SKILL_MD }
      },
    })
    void harness

    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'owner' })

    // First attempt misses the projection -> error + retry.
    await waitFor(() => expect(screen.getByTestId('project-skill-source-error')).toBeTruthy())
    expect(attempts).toBe(1)

    fireEvent.click(screen.getByTestId('project-skill-source-retry'))
    await waitFor(() => expect(screen.getByTestId('project-skill-instructions-preview')).toBeTruthy())
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).toContain('# 实战步骤')
  })

  it('POO-403 U3: system variant shows name/icon/body from the bundled row, a readonly bar, and NO switch/copy/export/delete/history', async () => {
    const harness = setupElectronApi()

    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      systemSkill: {
        slug: 'polo-skill-creator',
        name: '技能创建助手',
        description: '引导在项目里创建技能或常用提示词',
        icon: '🛠️',
        content: '# 技能创建助手\n先问清意图。',
      },
      localState: null,
      enabled: true,
      onBack: mock(() => {}),
    })))

    // Hero: bundled name + icon; the slug line shows the bundled slug.
    expect(screen.getByTestId('project-skill-detail-title').textContent).toBe('技能创建助手')
    expect(screen.getByTestId('project-skill-detail-name').textContent).toBe('技能创建助手')
    expect(screen.getByTestId('project-skill-detail-slug').textContent).toBe('polo-skill-creator')
    // Top notice: the system readonly bar (never the space copy).
    expect(screen.getByTestId('project-skill-system-bar').textContent).toContain('随应用内置')
    expect(screen.queryByTestId('project-skill-space-bar')).toBeNull()

    // Body preview comes from the bundled SKILL.md body (no IPC source load).
    await waitFor(() => expect(screen.getByTestId('project-skill-instructions-preview')).toBeTruthy())
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).toContain('先问清意图')
    expect(harness.getSourceCalls).toHaveLength(0)
    expect(harness.copySpaceCalls).toHaveLength(0)

    // Read-only: nothing mutating is reachable.
    expect(screen.queryByTestId('project-skill-detail-switch')).toBeNull()
    expect(screen.queryByTestId('project-skill-copy-to-project')).toBeNull()
    expect(screen.queryByTestId('project-skill-detail-export')).toBeNull()
    expect(screen.queryByTestId('project-skill-detail-delete')).toBeNull()
    expect(screen.queryByTestId('project-skill-detail-history')).toBeNull()
    expect(editPopoverMounts.length).toBe(0)
  })
})

describe('ProjectSkillDetailPage — frameless project tab leftmost surface (POO-268)', () => {
  function topBarOf(): HTMLElement {
    return screen.getByTestId('project-skill-detail-back').parentElement!.parentElement!
  }

  it('without a StoplightProvider the top bar has NO left inset (a sidebar / session column sits further left)', async () => {
    setupElectronApi()

    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'owner' })

    await waitFor(() => expect(screen.getByTestId('project-skill-detail-back')).toBeTruthy())
    expect(topBarOf().style.paddingLeft).toBe('')
  })

  it('under StoplightProvider(true) the top bar clears the macOS traffic lights, so 「返回对话」 is not covered by the native buttons', async () => {
    setupElectronApi()
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')
    const { STOPLIGHT_LEFT_INSET, StoplightProvider } = await import('@/context/StoplightContext')

    render(createElement(I18nextProvider, { i18n },
      createElement(StoplightProvider, { value: true },
        createElement(ProjectSkillDetailPage, {
          scope: SCOPE,
          skill: makeSkill(),
          localState: makeLocalState(),
          enabled: true,
          viewerAccountId: CREATOR_ID,
          viewerRole: 'owner',
          onBack: () => {},
        }))))

    await waitFor(() => expect(screen.getByTestId('project-skill-detail-back')).toBeTruthy())
    expect(topBarOf().style.paddingLeft).toBe(`${STOPLIGHT_LEFT_INSET}px`)
    expect(STOPLIGHT_LEFT_INSET).toBe(84)
  })

  it('the top bar is the window drag region and both of its buttons opt out — real mouse clicks reach 「返回对话」 / 「历史版本」 (POO-268 hand-click regression)', async () => {
    setupElectronApi()

    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'owner' })

    await waitFor(() => expect(screen.getByTestId('project-skill-detail-back')).toBeTruthy())
    // POO-393 U1: the bar sits BELOW the permanent TopBar — ordinary chrome,
    // never a window drag region; the controls keep their no-drag opt-outs.
    expect(topBarOf().classList.contains('titlebar-drag-region')).toBe(false)
    expect(screen.getByTestId('project-skill-detail-back').classList.contains('titlebar-no-drag')).toBe(true)
    expect(screen.getByTestId('project-skill-detail-history').classList.contains('titlebar-no-drag')).toBe(true)
  })

  it('a pskillGetSource payload without `content` degrades to the description fallback instead of crashing the surface', async () => {
    setupElectronApi({
      getSourceImpl: async () => ({}) as unknown as { content: string },
    })

    await renderDetail({ viewerAccountId: CREATOR_ID, viewerRole: 'owner' })

    await waitFor(() => expect(screen.queryByTestId('project-skill-source-error')).toBeNull())
    expect(screen.queryByTestId('project-skill-source-error')).toBeNull()
    const preview = screen.getByTestId('project-skill-instructions-preview')
    expect(preview.textContent).toContain('用于整理区域客户沟通口径')
    expect(preview.textContent).not.toContain('# 实战步骤')
  })
})


describe('ProjectSkillDetailPage personal project (POO-269 U6 / D16 — B1 second proof)', () => {
  beforeEach(() => {
    getDefaultStore().set(committedSpaceKindAtom, 'personal')
  })
  afterEach(() => {
    getDefaultStore().set(committedSpaceKindAtom, null)
  })

  it('a personal project detail page publishes IN place: the local-changes submit calls onSubmitLocalCopy and no review surface exists (no onOpenReview)', async () => {
    setupElectronApi()
    const onSubmitLocalCopy = mock(async () => {})

    // The AppShell passes NO onOpenReview for a personal project (the review
    // flow is enterprise-only); pendingProposalCount>0 must not resurrect the
    //「去审核」bar without its destination.
    await renderDetail({
      skill: makeSkill({ pendingProposalCount: 2 }),
      localState: makeLocalState({ dirty: true }),
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      onSubmitLocalCopy,
    })

    await waitFor(() => expect(screen.getByTestId('project-skill-local-bar')).toBeTruthy())
    // The personal suffix (「发布后在本项目生效」), not the team one.
    expect(screen.getByTestId('project-skill-local-bar').textContent).toContain(i18n.t('projectSkills.localChangesBarPersonal'))
    expect(screen.getByTestId('project-skill-local-bar').textContent).not.toContain(i18n.t('projectSkills.localChangesBar'))
    // No review shortcut without onOpenReview — even with pending proposals.
    expect(screen.queryByTestId('project-skill-review-bar')).toBeNull()
    expect(screen.queryByTestId('project-skill-review-bar-goto')).toBeNull()

    // The direct editor's publish action travels through onSubmitLocalCopy.
    fireEvent.click(screen.getByTestId('project-skill-local-submit'))
    await waitFor(() => expect(onSubmitLocalCopy).toHaveBeenCalledTimes(1))
  })

  it('an unreadable personal copy reads the personal base-version error (no「恢复团队版本」clause)', async () => {
    setupElectronApi()
    await renderDetail({
      localState: makeLocalState({ dirty: true, localError: 'unreadable', localErrorCode: 'base_version_unknown' }),
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
    })

    const bar = await screen.findByTestId('project-skill-local-error-bar')
    expect(bar.textContent).toContain(i18n.t('projectSkills.localErrorBaseVersionUnknownPersonal'))
    expect(bar.textContent).not.toContain(i18n.t('projectSkills.localErrorBaseVersionUnknown'))
  })
})
