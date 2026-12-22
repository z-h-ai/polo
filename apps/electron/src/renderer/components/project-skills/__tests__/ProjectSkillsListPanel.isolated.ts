import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectSkill, ProjectSkillEnablement } from '@polo-ai/shared/protocol'
import { createElement } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor, within } = await import('@testing-library/react')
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
    slug: 'sales-playbook',
    name: '销售话术助手',
    description: '用于整理区域客户沟通口径',
    icon: '⚡',
    source: 'chat',
    files: [
      { path: 'SKILL.md', sizeBytes: 512, sha256: 'a'.repeat(64) },
    ],
    checksum: `sha256:${'a'.repeat(64)}`,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 4,
    versionCount: 4,
    canDirectEdit: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

function makeEnablement(overrides: Partial<ProjectSkillEnablement> = {}): ProjectSkillEnablement {
  return {
    accountId: '22222222-2222-4222-8222-222222222222',
    projectId: SCOPE.projectId,
    skillRefKind: 'project',
    skillRefId: '11111111-1111-4111-8111-111111111111',
    enabled: true,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

interface Harness {
  setEnablementCalls: Array<Record<string, unknown>>
  exportAllCalls: Array<Record<string, unknown>>
  importLocalCalls: Array<Record<string, unknown>>
  listPersonalCalls: Array<Record<string, unknown>>
  importPersonalCalls: Array<Record<string, unknown>>
  deleteCalls: Array<Record<string, unknown>>
}

function setupElectronApi(): Harness {
  const harness: Harness = {
    setEnablementCalls: [],
    exportAllCalls: [],
    importLocalCalls: [],
    listPersonalCalls: [],
    importPersonalCalls: [],
    deleteCalls: [],
  }

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pskillList: async () => ({
        contractVersion: 2,
        projectId: SCOPE.projectId,
        revision: 'b'.repeat(64),
        skills: [],
        enablements: [],
        pendingReviewCount: 0,
      }),
      pskillSetEnablement: async (input: { input: { skillRefKind: 'project' | 'space'; skillRefId: string; enabled: boolean } }) => {
        harness.setEnablementCalls.push(input as unknown as Record<string, unknown>)
        return {
          contractVersion: 2,
          revision: 'c'.repeat(64),
          enablement: makeEnablement({
            skillRefKind: input.input.skillRefKind,
            skillRefId: input.input.skillRefId,
            enabled: input.input.enabled,
          }),
        }
      },
      pskillExportAll: async (input: Record<string, unknown>) => {
        harness.exportAllCalls.push(input)
        return { canceled: false, savedPath: '/tmp/all.zip', sizeBytes: 1024 }
      },
      pskillImportFromLocal: async (input: Record<string, unknown>) => {
        harness.importLocalCalls.push(input)
        return {
          contractVersion: 2 as const,
          revision: 'd'.repeat(64),
          skill: makeSkill({ id: '33333333-3333-4333-8333-333333333333', slug: 'imported-skill', name: '导入技能', source: 'import' }),
        }
      },
      pskillListPersonalSkills: async (input: Record<string, unknown>) => {
        harness.listPersonalCalls.push(input)
        return {
          skills: [
            { slug: 'my-personal-skill', name: '我的个人技能', description: '个人常用模板', fileCount: 1, totalBytes: 200 },
          ],
        }
      },
      pskillImportFromPersonalSkills: async (input: Record<string, unknown>) => {
        harness.importPersonalCalls.push(input)
        return {
          contractVersion: 2 as const,
          revision: 'e'.repeat(64),
          skill: makeSkill({ id: '44444444-4444-4444-8444-444444444444', slug: 'my-personal-skill', name: '我的个人技能', source: 'import' }),
        }
      },
      pskillDelete: async (input: Record<string, unknown>) => {
        harness.deleteCalls.push(input)
        return { contractVersion: 2 as const, projectId: SCOPE.projectId, skillId: input.skillId, deleted: true, revision: 'f'.repeat(64) }
      },
      pskillGetLocalState: async () => ({ skills: [] }),
      openFileDialog: async () => ['/tmp/skill.zip'],
    },
  })

  return harness
}

beforeEach(async () => {
  toastErrorCalls.length = 0
  toastSuccessCalls.length = 0
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

describe('ProjectSkillsListPanel (POO-253)', () => {
  it('renders rows without source tags: creator · updated subline, personal switch, dirty dot; both group toggles work', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    const skill1 = makeSkill({ slug: 'sales-playbook', name: '销售话术助手' })
    const skill2 = makeSkill({
      id: '55555555-5555-4555-8555-555555555555',
      slug: 'contract-review',
      name: '合同审查',
      description: '检查条款风险',
      source: 'import',
    })

    const onSelectSpaceSkill = mock((_s: unknown) => {})

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill1, skill2],
      initialEnablements: [makeEnablement({ skillRefId: skill1.id, enabled: true })],
      spaceSkills: [{ slug: 'space-writer', name: '空间写作助手', description: '通用写作规范' }],
      localStates: { [skill1.id]: {
        slug: skill1.slug,
        skillId: skill1.id,
        path: '/tmp/proj/sales-playbook',
        baseVersion: 4,
        dirty: true,
        pending: null,
        serverHasNewerVersion: false,
        localError: null,
      } },
      resolveMemberName: (accountId) => (accountId === skill1.createdByAccountId ? '林奕' : null),
      onSelectSkill: mock(() => {}),
      onSelectSpaceSkill,
      onCreateInChat: mock(() => {}),
    })))

    // POO-253 v2: source tags are GONE from rows and from the DOM entirely.
    expect(screen.queryByTestId('project-skill-source-sales-playbook')).toBeNull()
    expect(screen.queryByTestId('project-skill-source-contract-review')).toBeNull()
    expect(document.body.textContent).not.toContain('对话创建')
    expect(document.body.textContent).not.toContain('导入')

    // Row anatomy: dirty dot + creator · relative-updated subline.
    expect(screen.getByTestId('project-skill-dirty-dot-sales-playbook')).toBeTruthy()
    expect(screen.queryByTestId('project-skill-dirty-dot-contract-review')).toBeNull()
    expect(screen.getByTestId('project-skill-row-sales-playbook').textContent).toContain('林奕')

    // Space group is collapsed by default
    expect(screen.queryByTestId('space-skill-row-space-writer')).toBeNull()

    // Toggle project skill switch -> calls pskillSetEnablement with skillRefKind='project'
    fireEvent.click(screen.getByTestId('project-skill-switch-sales-playbook'))
    await waitFor(() => expect(harness.setEnablementCalls).toHaveLength(1))
    expect(harness.setEnablementCalls[0]).toMatchObject({
      ...SCOPE,
      input: { skillRefKind: 'project', skillRefId: skill1.id, enabled: false },
    })
    // Disabled row stays visible so user can re-enable it
    expect(screen.getByTestId('project-skill-row-sales-playbook')).toBeTruthy()

    // Expand space group -> override hint + row; clicking the row opens the
    // read-only detail (v2 Q4).
    fireEvent.click(screen.getByTestId('project-skills-group-space-toggle'))
    expect(screen.getByTestId('project-skills-space-override-hint').textContent).toContain('仅对我的本项目会话生效')
    fireEvent.click(screen.getByTestId('space-skill-row-space-writer'))
    expect(onSelectSpaceSkill).toHaveBeenCalledTimes(1)

    // Toggle space skill switch -> calls pskillSetEnablement with skillRefKind='space'
    fireEvent.click(screen.getByTestId('space-skill-switch-space-writer'))
    await waitFor(() => expect(harness.setEnablementCalls).toHaveLength(2))
    expect(harness.setEnablementCalls[1]).toMatchObject({
      ...SCOPE,
      input: { skillRefKind: 'space', skillRefId: 'space-writer', enabled: false },
    })
  })

  it('POO-253 v2 (core-review fix): a local copy with localError never shows the dirty dot', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    const skill = makeSkill()
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill],
      initialEnablements: [],
      localStates: { [skill.id]: {
        slug: skill.slug,
        skillId: skill.id,
        path: '/tmp/proj/sales-playbook',
        baseVersion: 4,
        dirty: true,
        pending: null,
        serverHasNewerVersion: false,
        localError: 'package exceeds the size limit',
      } },
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    expect(screen.getByTestId('project-skill-row-sales-playbook')).toBeTruthy()
    expect(screen.queryByTestId('project-skill-dirty-dot-sales-playbook')).toBeNull()
  })

  it('R2-14: rows are real buttons — role/tabIndex, Enter & Space activate, aria-current marks the selection; the dirty dot is role=img', async () => {
    const harnessA = setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const onSelectSkill = mock((_s: unknown) => {})

    const skillA = makeSkill({ slug: 'sales-playbook', name: '销售话术助手' })
    const skillB = makeSkill({ id: '55555555-5555-4555-8555-555555555555', slug: 'contract-review', name: '合同审查' })
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skillA, skillB],
      initialEnablements: [],
      localStates: { [skillA.id]: {
        slug: skillA.slug,
        skillId: skillA.id,
        path: '/tmp/proj/sales-playbook',
        baseVersion: 4,
        dirty: true,
        pending: null,
        serverHasNewerVersion: false,
        localError: null,
      } },
      selectedSkillId: skillA.id,
      onSelectSkill,
      onCreateInChat: mock(() => {}),
    })))

    // Every project row is a keyboard-reachable button; the selected one is
    // marked with aria-current.
    const rowA = screen.getByTestId('project-skill-row-sales-playbook')
    const rowB = screen.getByTestId('project-skill-row-contract-review')
    for (const row of [rowA, rowB]) {
      expect(row.getAttribute('role')).toBe('button')
      expect(row.getAttribute('tabindex')).toBe('0')
    }
    expect(rowA.getAttribute('aria-current')).toBe('true')
    expect(rowB.getAttribute('aria-current')).toBeNull()

    // The dirty dot is an image role carrying its label.
    const dot = screen.getByTestId('project-skill-dirty-dot-sales-playbook')
    expect(dot.getAttribute('role')).toBe('img')
    expect(dot.getAttribute('aria-label')).toContain('本地有未提交改动')

    // R3-3: Enter/Space pressed ON the inner Switch stay with the SWITCH —
    // the row's key handler must not hijack them into a row selection.
    const switchB = screen.getByTestId('project-skill-switch-contract-review')
    fireEvent.keyDown(switchB, { key: ' ' })
    expect(onSelectSkill).not.toHaveBeenCalled()
    fireEvent.keyDown(switchB, { key: 'Enter' })
    expect(onSelectSkill).not.toHaveBeenCalled()
    // …and the Switch itself keeps working (activation toggles enablement).
    fireEvent.click(switchB)
    await waitFor(() => expect(harnessA.setEnablementCalls).toHaveLength(1))
    expect(harnessA.setEnablementCalls[0]).toMatchObject({
      input: { skillRefKind: 'project', skillRefId: skillB.id, enabled: false },
    })

    // Enter AND Space activate (activating row B proves the target, not just firing).
    fireEvent.keyDown(rowB, { key: 'Enter' })
    expect(onSelectSkill).toHaveBeenCalledTimes(1)
    expect((onSelectSkill.mock.calls[0] as unknown[])[0]).toMatchObject({ id: skillB.id })
    fireEvent.keyDown(rowB, { key: ' ' })
    expect(onSelectSkill).toHaveBeenCalledTimes(2)
    // Other keys never activate.
    fireEvent.keyDown(rowB, { key: 'ArrowDown' })
    expect(onSelectSkill).toHaveBeenCalledTimes(2)
  })

  it('R2-14: a selected SPACE skill highlights like a project row (selectedSpaceSlug) and marks aria-current', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const onSelectSpaceSkill = mock((_s: unknown) => {})

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [],
      initialEnablements: [],
      spaceSkills: [{ slug: 'space-writer', name: '空间写作助手', description: '通用写作规范' }],
      selectedSpaceSlug: 'space-writer',
      onSelectSkill: mock(() => {}),
      onSelectSpaceSkill,
      onCreateInChat: mock(() => {}),
    })))

    fireEvent.click(screen.getByTestId('project-skills-group-space-toggle'))
    const row = screen.getByTestId('space-skill-row-space-writer')
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    expect(row.getAttribute('aria-current')).toBe('true')
    expect(row.className).toContain('accent')
    fireEvent.keyDown(row, { key: ' ' })
    expect(onSelectSpaceSkill).toHaveBeenCalledTimes(1)
  })

  it('highlights the selected skill and shows the amber 待审核 group badge only when pendingReviewCount > 0', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    const skill = makeSkill()

    const first = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill],
      initialEnablements: [],
      pendingReviewCount: 2,
      selectedSkillId: skill.id,
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    // POO-453 B3 U7 (BUG-037 冻结修正): 徽标带数字，不再无数量替代组计数。
    expect(screen.getByTestId('project-skills-group-review-badge').textContent).toBe('待审核 (2)')
    const selectedRow = screen.getByTestId('project-skill-row-sales-playbook')
    expect(selectedRow.className).toContain('accent')
    // Header count stays; the amber badge replaces the GROUP count.
    expect(first.getByTestId('project-skills-count').textContent).toBe('1')

    first.unmount()

    const second = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill],
      initialEnablements: [],
      pendingReviewCount: 0,
      selectedSkillId: null,
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))
    expect(second.queryByTestId('project-skills-group-review-badge')).toBeNull()
  })

  it('R2-16: zero skills — the list keeps ONLY its header (no inline empty screen); the main-area empty state owns the dual entries + 拖入安装 copy', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    // Wired like AppShell: the empty state hands over a ZERO-ARG callback and
    // AppShell owns the prefill prompt (the raw button would otherwise forward
    // the click event as the first argument).
    const onCreateInChat = mock((_prefill?: string) => {})
    const onImport = mock(() => {})

    const { ProjectSkillsEmptyState } = await import('../ProjectSkillsEmptyState')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    // The inline empty screen is GONE — header only (count / export / +), no
    // search bar with nothing to filter.
    expect(screen.queryByTestId('project-skills-empty-create-chat')).toBeNull()
    expect(screen.queryByTestId('project-skills-empty-import')).toBeNull()
    expect(screen.queryByTestId('project-skills-group-project')).toBeNull()
    expect(screen.queryByTestId('project-skills-search')).toBeNull()
    expect(screen.getByTestId('project-skills-count').textContent).toBe('0')
    expect(screen.getByTestId('project-skills-export-all')).toBeTruthy()
    expect(screen.getByTestId('project-skills-add-trigger')).toBeTruthy()

    // The single zero-skills face is the MAIN-AREA empty state, and its copy
    // mentions the drag-in install entry (定案). R3-8/N7: the root carries
    // h-full so justify-center actually centers in the overlay height.
    const main = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsEmptyState, {
      onCreateInChat: () => onCreateInChat('帮我创建一个技能（也可以直接拖入技能压缩包 / 文件夹安装）：'),
      onImport,
    })))
    expect(main.getByTestId('project-skills-empty-state').className).toContain('h-full')
    expect(main.getByTestId('project-skills-empty-title').textContent).toContain('暂无项目技能')
    expect(main.getByTestId('project-skills-empty-body').textContent).toContain('拖入技能压缩包')
    const createBtn = main.getByTestId('project-skills-empty-create-chat')
    const importBtn = main.getByTestId('project-skills-empty-import')
    expect(createBtn.textContent).toContain('在对话中创建')
    expect(importBtn.textContent).toContain('导入技能')
    // Without onBack there is no top bar (the component stays self-contained).
    expect(main.queryByTestId('project-skills-empty-back')).toBeNull()
    fireEvent.click(createBtn)
    expect(onCreateInChat).toHaveBeenCalledTimes(1)
    expect(onCreateInChat.mock.calls[0]![0]).toBe('帮我创建一个技能（也可以直接拖入技能压缩包 / 文件夹安装）：')
    fireEvent.click(importBtn)
    expect(onImport).toHaveBeenCalledTimes(1)

    // R1-1 follow-up: with onBack the empty state carries the SAME 返回对话
    // top-bar exit as detail/review (the sidebar rows navigate AWAY from the
    // project tab — this one just closes the skills view).
    const closeSpy = mock(() => {})
    const main2 = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsEmptyState, {
      onCreateInChat,
      onImport,
      onBack: closeSpy,
    })))
    expect(main2.getByTestId('project-skills-empty-back').textContent).toContain('返回对话')
    fireEvent.click(main2.getByTestId('project-skills-empty-back'))
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('POO-268: the header row is the window drag region; 「导出全部」 and the + trigger opt out so real mouse clicks reach them', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    const view = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    // POO-393 U1: the TopBar is permanent again, so the header row sits BELOW
    // the bar — it is ordinary chrome and never a window drag region; the
    // controls keep their POO-268 no-drag opt-outs (inert, harmless).
    const exportAll = view.getByTestId('project-skills-export-all')
    const header = exportAll.parentElement!.parentElement!
    expect(header.classList.contains('titlebar-drag-region')).toBe(false)
    expect(exportAll.classList.contains('titlebar-no-drag')).toBe(true)
    expect(view.getByTestId('project-skills-add-trigger').classList.contains('titlebar-no-drag')).toBe(true)
  })

  it('filters project and space skills via the search input', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [
        makeSkill({ slug: 'sales-playbook', name: '销售话术助手', description: '区域口径' }),
        makeSkill({ id: '55555555-5555-4555-8555-555555555555', slug: 'contract-review', name: '合同审查', description: '法务条款' }),
      ],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    fireEvent.change(screen.getByTestId('project-skills-search'), { target: { value: '合同' } })
    expect(screen.queryByTestId('project-skill-row-sales-playbook')).toBeNull()
    expect(screen.getByTestId('project-skill-row-contract-review')).toBeTruthy()
  })

  it('POO-305 CMD-11: the name screens by pinyin initials too (fb → 发布检查清单) and still keeps raw-name hits', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [
        makeSkill({ slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对' }),
        makeSkill({ slug: 'sales-playbook', name: '销售话术助手', description: '区域口径' }),
      ],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    // Initials of the name (f-b…), the Proof line.
    fireEvent.change(screen.getByTestId('project-skills-search'), { target: { value: 'fb' } })
    expect(screen.getByTestId('project-skill-row-release-checklist')).toBeTruthy()
    expect(screen.queryByTestId('project-skill-row-sales-playbook')).toBeNull()

    // The verbatim name still hits (tier 1), and an unrelated query kills both.
    fireEvent.change(screen.getByTestId('project-skills-search'), { target: { value: '发布' } })
    expect(screen.getByTestId('project-skill-row-release-checklist')).toBeTruthy()
    fireEvent.change(screen.getByTestId('project-skills-search'), { target: { value: '完全无关' } })
    expect(screen.queryByTestId('project-skill-row-release-checklist')).toBeNull()
    expect(screen.queryByTestId('project-skill-row-sales-playbook')).toBeNull()
  })

  it('[P1-2 & P1-3] filters bundled skills out of spaceSkills and resolves single PanelHeader title without session ListFilter', async () => {
    const {
      activateProjectSkillsNav,
      selectEnterpriseSpaceSkills,
      resolveProjectSkillsNavigatorState,
    } = await import('../project-skills-utils')

    // Clicking nav:projectSkills when navigatorAsOverlay=true restores session list column
    let opened = false
    let cleared = false
    let restored = 0
    activateProjectSkillsNav({
      navigatorAsOverlay: true,
      setProjectSkillsViewOpen: (v) => { opened = v },
      clearSelectedProjectSkill: () => { cleared = true },
      onRestoreSessionList: () => { restored += 1 },
    })
    expect(opened).toBe(true)
    expect(cleared).toBe(true)
    expect(restored).toBe(1)

    // When navigatorAsOverlay=false, does not redundantly call onRestoreSessionList
    activateProjectSkillsNav({
      navigatorAsOverlay: false,
      setProjectSkillsViewOpen: () => {},
      clearSelectedProjectSkill: () => {},
      onRestoreSessionList: () => { restored += 1 },
    })
    expect(restored).toBe(1)

    // Bundled skills (no canonicalInstallation) never surface as space skills;
    // installed space skills carry their SKILL.md body for the read-only preview.
    const filtered = selectEnterpriseSpaceSkills([
      {
        slug: 'bundled-helper',
        metadata: { name: 'Bundled', description: 'Built-in' },
        content: '# built in',
      },
      {
        slug: 'space-helper',
        metadata: { name: 'Space Helper', description: 'Org skill', icon: '✨' },
        content: '# space body',
        canonicalInstallation: { slug: 'space-helper', artifactId: 'art-1' },
      },
    ])
    expect(filtered).toEqual([
      { slug: 'space-helper', name: 'Space Helper', description: 'Org skill', icon: '✨', content: '# space body' },
    ])

    // When projectSkillsViewOpen is true in enterprise project tab:
    // PanelHeader title switches to "技能" and session ListFilter is hidden.
    const openState = resolveProjectSkillsNavigatorState({
      isProjectTab: true,
      projectSkillsViewOpen: true,
      isSessionsNav: true,
      defaultTitle: '所有会话',
      projectSkillsTitle: '技能',
    })
    expect(openState).toEqual({ title: '技能', showSessionListFilter: false })

    // When closed, restores default title and shows session ListFilter
    const closedState = resolveProjectSkillsNavigatorState({
      isProjectTab: true,
      projectSkillsViewOpen: false,
      isSessionsNav: true,
      defaultTitle: '所有会话',
      projectSkillsTitle: '技能',
    })
    expect(closedState).toEqual({ title: '所有会话', showSessionListFilter: true })

    // hideTitle omits the duplicate inner <h3> heading
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const { container } = render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [makeSkill()],
      initialEnablements: [],
      hideTitle: true,
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))
    expect(container.querySelector('h3')).toBeNull()
  })

  it('[P1-4] syncs enablement changes upward through onEnablementsChange', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const onEnablementsChange = mock((_next: ProjectSkillEnablement[]) => {})

    const skill = makeSkill({ createdByAccountId: 'creator-acc' })

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
      onEnablementsChange,
    })))

    fireEvent.click(screen.getByTestId('project-skill-switch-sales-playbook'))
    await waitFor(() => expect(harness.setEnablementCalls).toHaveLength(1))
    expect(onEnablementsChange).toHaveBeenCalledTimes(1)
    expect(onEnablementsChange.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ skillRefKind: 'project', skillRefId: skill.id, enabled: false }),
    ])
  })

  it('[P1-5] derives non-colliding slugs for CJK/short/numeric names and prompts rename on pskill_slug_conflict during import', async () => {
    const { deriveProjectSkillSlug } = await import('../project-skills-utils')
    const s1 = deriveProjectSkillSlug('销售 1')
    const s2 = deriveProjectSkillSlug('法务 1')
    expect(s1).not.toBe(s2)
    expect(s1).toMatch(/^1-[0-9a-f]{6}$/)
    expect(s2).toMatch(/^1-[0-9a-f]{6}$/)
    expect(deriveProjectSkillSlug('周报 2026')).not.toBe(deriveProjectSkillSlug('月报 2026'))
    expect(deriveProjectSkillSlug('Release Notes')).toBe('release-notes')

    const harness = setupElectronApi()
    let importAttempts = 0
    window.electronAPI.pskillImportFromLocal = (async (input: Record<string, unknown>) => {
      harness.importLocalCalls.push(input)
      importAttempts += 1
      if (importAttempts === 1) {
        throw Object.assign(new Error('conflict'), { code: 'pskill_slug_conflict' })
      }
      return {
        contractVersion: 2 as const,
        revision: 'd'.repeat(64),
        skill: makeSkill({
          id: '66666666-6666-4666-8666-666666666666',
          slug: String(input.slug),
          name: String(input.name),
          source: 'import',
        }),
      }
    }) as unknown as typeof window.electronAPI.pskillImportFromLocal

    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    // R2-16: the panel's import entry is the header "+" dropdown — the inline
    // empty screen (and its import button) is gone. Radix opens the menu on a
    // left-button pointerdown (click alone never opens it).
    fireEvent.pointerDown(screen.getByTestId('project-skills-add-trigger'), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByTestId('project-skills-add-local'))
    await waitFor(() => expect(screen.getByTestId('project-skills-import-conflict-dialog')).toBeTruthy())
    expect(screen.getByTestId('project-skills-import-conflict-error').textContent).toContain('同名技能')

    fireEvent.change(screen.getByTestId('project-skills-import-conflict-input'), { target: { value: 'Sales Playbook v2' } })
    fireEvent.click(screen.getByTestId('project-skills-import-conflict-confirm'))

    await waitFor(() => expect(harness.importLocalCalls).toHaveLength(2))
    expect(harness.importLocalCalls[1]).toMatchObject({
      ...SCOPE,
      sourcePath: '/tmp/skill.zip',
      slug: 'sales-playbook-v2',
      name: 'Sales Playbook v2',
    })
  })

  it('POO-403 U3: the system group renders EXPANDED with a「系统」tag and no enablement switch; a tap selects; search reaches it', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const onSelectSystemSkill = mock((_s: unknown) => {})

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [makeSkill()],
      initialEnablements: [],
      systemSkills: [{
        slug: 'polo-skill-creator',
        name: '技能创建助手',
        description: '引导在项目里创建技能或常用提示词',
        icon: '🛠️',
        content: '# 技能创建助手',
      }],
      selectedSystemSlug: 'polo-skill-creator',
      onSelectSkill: mock(() => {}),
      onSelectSystemSkill,
      onCreateInChat: mock(() => {}),
    })))

    // Expanded by DEFAULT (no toggle click needed) — icon + name + tag + description.
    const row = screen.getByTestId('system-skill-row-polo-skill-creator')
    expect(row.textContent).toContain('技能创建助手')
    expect(row.textContent).toContain('引导在项目里创建技能或常用提示词')
    expect(row.textContent).toContain('🛠️')
    expect(screen.getByTestId('system-skill-tag-polo-skill-creator').textContent).toBe('系统')
    // Group title + count.
    expect(screen.getByTestId('project-skills-group-system-toggle').textContent).toContain('系统技能')

    // Read-only row anatomy: a real button, selected highlight, and NO switch
    // (R5: assert on the actual role INSIDE the row — the old testid query
    // targeted a testid that never existed, so it could not fail).
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('aria-current')).toBe('true')
    expect(row.className).toContain('accent')
    expect(within(row).queryByRole('switch')).toBeNull()

    // A tap opens the read-only detail with the full row payload.
    fireEvent.click(row)
    expect(onSelectSystemSkill).toHaveBeenCalledTimes(1)
    expect((onSelectSystemSkill.mock.calls[0] as unknown[])[0]).toMatchObject({
      slug: 'polo-skill-creator',
      name: '技能创建助手',
    })

    // The search box screens the system group through the SAME matcher.
    fireEvent.change(screen.getByTestId('project-skills-search'), { target: { value: '完全无关' } })
    expect(screen.queryByTestId('system-skill-row-polo-skill-creator')).toBeNull()
    fireEvent.change(screen.getByTestId('project-skills-search'), { target: { value: '创建' } })
    expect(screen.getByTestId('system-skill-row-polo-skill-creator')).toBeTruthy()
  })

  it('POO-403 U3: no system props — no system group in the DOM (other bundles stay hidden)', async () => {
    setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [makeSkill()],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    expect(screen.queryByTestId('project-skills-group-system')).toBeNull()
  })
})
