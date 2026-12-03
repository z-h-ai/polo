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
  projectId: 'pj-1',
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
})
