import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectSkill, ProjectSkillEnablement } from '@polo-ai/shared/protocol'
import { createElement } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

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
        contractVersion: 1,
        projectId: SCOPE.projectId,
        revision: 'b'.repeat(64),
        skills: [],
        enablements: [],
      }),
      pskillSetEnablement: async (input: { input: { skillRefKind: 'project' | 'space'; skillRefId: string; enabled: boolean } }) => {
        harness.setEnablementCalls.push(input as unknown as Record<string, unknown>)
        return {
          contractVersion: 1,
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
          contractVersion: 1,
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
          contractVersion: 1,
          revision: 'e'.repeat(64),
          skill: makeSkill({ id: '44444444-4444-4444-8444-444444444444', slug: 'my-personal-skill', name: '我的个人技能', source: 'import' }),
        }
      },
      pskillDelete: async (input: Record<string, unknown>) => {
        harness.deleteCalls.push(input)
        return { contractVersion: 1, projectId: SCOPE.projectId, skillId: input.skillId, deleted: true, revision: 'f'.repeat(64) }
      },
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
  it('renders project group expanded and space group collapsed by default, and writes personal enablements for both', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')

    const skill1 = makeSkill({ slug: 'sales-playbook', name: '销售话术助手', source: 'chat' })
    const skill2 = makeSkill({
      id: '55555555-5555-4555-8555-555555555555',
      slug: 'contract-review',
      name: '合同审查',
      description: '检查条款风险',
      source: 'import',
    })

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill1, skill2],
      initialEnablements: [makeEnablement({ skillRefId: skill1.id, enabled: true })],
      spaceSkills: [{ slug: 'space-writer', name: '空间写作助手', description: '通用写作规范' }],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    // Project group is expanded by default; both rows and source badges are visible
    expect(screen.getByTestId('project-skill-row-sales-playbook')).toBeTruthy()
    expect(screen.getByTestId('project-skill-source-sales-playbook').textContent).toBe('对话创建')
    expect(screen.getByTestId('project-skill-source-contract-review').textContent).toBe('导入')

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

    // Expand space group -> shows override hint and space row
    fireEvent.click(screen.getByTestId('project-skills-group-space-toggle'))
    expect(screen.getByTestId('project-skills-space-override-hint').textContent).toContain('仅对我的本项目会话生效')
    expect(screen.getByTestId('space-skill-row-space-writer')).toBeTruthy()

    // Toggle space skill switch -> calls pskillSetEnablement with skillRefKind='space'
    fireEvent.click(screen.getByTestId('space-skill-switch-space-writer'))
    await waitFor(() => expect(harness.setEnablementCalls).toHaveLength(2))
    expect(harness.setEnablementCalls[1]).toMatchObject({
      ...SCOPE,
      input: { skillRefKind: 'space', skillRefId: 'space-writer', enabled: false },
    })
  })

  it('renders empty state with dual entry buttons (create in chat + import file)', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const onCreateInChat = mock(() => {})

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat,
    })))

    const createBtn = screen.getByTestId('project-skills-empty-create-chat')
    const importBtn = screen.getByTestId('project-skills-empty-import')
    expect(createBtn.textContent).toContain('在对话中创建')
    expect(importBtn.textContent).toContain('导入技能')

    fireEvent.click(createBtn)
    expect(onCreateInChat).toHaveBeenCalledWith('帮我创建一个技能：')

    fireEvent.click(importBtn)
    await waitFor(() => expect(harness.importLocalCalls).toHaveLength(1))
    expect(harness.importLocalCalls[0]).toMatchObject({ ...SCOPE, sourcePath: '/tmp/skill.zip' })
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

    const filtered = selectEnterpriseSpaceSkills([
      {
        slug: 'bundled-helper',
        metadata: { name: 'Bundled', description: 'Built-in' },
      },
      {
        slug: 'space-helper',
        metadata: { name: 'Space Helper', description: 'Org skill', icon: '✨' },
        canonicalInstallation: { slug: 'space-helper', artifactId: 'art-1' },
      },
    ])
    expect(filtered).toEqual([
      { slug: 'space-helper', name: 'Space Helper', description: 'Org skill', icon: '✨' },
    ])

    // When projectSkillsViewOpen is true in enterprise project tab:
    // PanelHeader title switches to "技能" and session ListFilter is hidden.
    const openState = resolveProjectSkillsNavigatorState({
      isEnterpriseProjectTab: true,
      projectSkillsViewOpen: true,
      isSessionsNav: true,
      defaultTitle: '所有会话',
      projectSkillsTitle: '技能',
    })
    expect(openState).toEqual({ title: '技能', showSessionListFilter: false })

    // When closed, restores default title and shows session ListFilter
    const closedState = resolveProjectSkillsNavigatorState({
      isEnterpriseProjectTab: true,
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

  it('[P1-4] syncs enablement changes upward and gates delete menu item by canDeleteProjectSkill', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    const onEnablementsChange = mock((_next: ProjectSkillEnablement[]) => {})

    const skill = makeSkill({ createdByAccountId: 'creator-acc' })

    // Member who is NOT creator: delete item is NOT rendered in menu, toggle syncs enablements
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill],
      initialEnablements: [],
      viewerAccountId: 'other-member-acc',
      viewerRole: 'member',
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

    // Open row menu as non-creator member -> delete option hidden
    const menuTrigger = screen.getByTestId('project-skill-menu-sales-playbook')
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false })
    fireEvent.click(menuTrigger)
    expect(screen.queryByTestId('project-skill-delete-sales-playbook')).toBeNull()

    cleanup()

    // Manager who is NOT creator -> delete option IS available
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [skill],
      initialEnablements: [],
      viewerAccountId: 'other-member-acc',
      viewerRole: 'manager',
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))
    const mgrTrigger = screen.getByTestId('project-skill-menu-sales-playbook')
    fireEvent.pointerDown(mgrTrigger, { button: 0, ctrlKey: false })
    fireEvent.click(mgrTrigger)
    await waitFor(() => expect(screen.getByTestId('project-skill-delete-sales-playbook')).toBeTruthy())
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
        contractVersion: 1 as const,
        revision: 'd'.repeat(64),
        skill: makeSkill({
          id: '66666666-6666-4666-8666-666666666666',
          slug: String(input.slug),
          name: String(input.name),
          source: 'import',
        }),
      }
    }) as typeof window.electronAPI.pskillImportFromLocal

    const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillsListPanel, {
      scope: SCOPE,
      initialSkills: [],
      initialEnablements: [],
      onSelectSkill: mock(() => {}),
      onCreateInChat: mock(() => {}),
    })))

    fireEvent.click(screen.getByTestId('project-skills-empty-import'))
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
})
