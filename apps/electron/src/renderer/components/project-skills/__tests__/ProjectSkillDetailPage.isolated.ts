import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectSkill } from '@polo-ai/shared/protocol'
import { createElement } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
mock.module('@/components/info', () => ({
  Info_Page: Object.assign(
    ({ children, className }: { children?: React.ReactNode; className?: string }) => createElement('div', { className }, children),
    {
      Content: ({ children, className }: { children?: React.ReactNode; className?: string }) => createElement('div', { className }, children),
    },
  ),
  Info_Section: ({ title, actions, children }: { title?: string; actions?: React.ReactNode; children?: React.ReactNode }) =>
    createElement('section', null, createElement('div', null, title, actions), children),
  Info_Table: Object.assign(
    ({ children }: { children?: React.ReactNode }) => createElement('table', null, createElement('tbody', null, children)),
    {
      Row: ({ label, value }: { label: string; value: React.ReactNode }) =>
        createElement('tr', null, createElement('th', null, label), createElement('td', null, value)),
    },
  ),
  Info_Markdown: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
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
    ...overrides,
  }
}

interface Harness {
  getSourceCalls: Array<Record<string, unknown>>
  getFilesCalls: Array<Record<string, unknown>>
  updateCalls: Array<Record<string, unknown>>
  deleteCalls: Array<Record<string, unknown>>
  exportCalls: Array<Record<string, unknown>>
}

const DEFAULT_SKILL_MD = '---\nname: "销售话术助手"\ndescription: "用于整理区域客户沟通口径"\n---\n\n# 实战步骤\n先确认客户痛点。'
const DEFAULT_INTRO_BASE64 = Buffer.from('# Intro template\nGreeting text.', 'utf-8').toString('base64')

function setupElectronApi(options?: {
  getSourceImpl?: (input: Record<string, unknown>) => Promise<{ content: string }>
  getFilesImpl?: (input: Record<string, unknown>) => Promise<{ files: Array<{ path: string; contentBase64: string }> }>
}): Harness {
  const harness: Harness = {
    getSourceCalls: [],
    getFilesCalls: [],
    updateCalls: [],
    deleteCalls: [],
    exportCalls: [],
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
        if (options?.getFilesImpl) return options.getFilesImpl(input)
        return {
          files: [
            { path: 'SKILL.md', contentBase64: Buffer.from(DEFAULT_SKILL_MD, 'utf-8').toString('base64') },
            { path: 'templates/intro.md', contentBase64: DEFAULT_INTRO_BASE64 },
          ],
        }
      },
      pskillUpdate: async (input: { skillId: string; input: { description?: string } }) => {
        harness.updateCalls.push(input as unknown as Record<string, unknown>)
        return {
          contractVersion: 1,
          revision: 'c'.repeat(64),
          skill: makeSkill({
            description: input.input.description ?? '用于整理区域客户沟通口径',
          }),
        }
      },
      pskillDelete: async (input: Record<string, unknown>) => {
        harness.deleteCalls.push(input)
        return { contractVersion: 1, projectId: SCOPE.projectId, skillId: input.skillId, deleted: true, revision: 'd'.repeat(64) }
      },
      pskillExport: async (input: Record<string, unknown>) => {
        harness.exportCalls.push(input)
        return { canceled: false, savedPath: '/tmp/sales-playbook.zip', sizeBytes: 512 }
      },
      pskillSetEnablement: async () => ({
        contractVersion: 1,
        revision: 'e'.repeat(64),
        enablement: {
          accountId: CREATOR_ID,
          projectId: SCOPE.projectId,
          skillRefKind: 'project',
          skillRefId: '11111111-1111-4111-8111-111111111111',
          enabled: false,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      }),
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

describe('ProjectSkillDetailPage (POO-253)', () => {
  it('saves inline description edit via pskillUpdate (allowed for all members)', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      onBack: mock(() => {}),
    })))

    fireEvent.click(screen.getByTestId('project-skill-edit-description-btn'))
    const input = screen.getByTestId('project-skill-description-input')
    fireEvent.change(input, { target: { value: '更新后的销售话术说明' } })
    fireEvent.click(screen.getByTestId('project-skill-description-save'))

    await waitFor(() => expect(harness.updateCalls).toHaveLength(1))
    expect(harness.updateCalls[0]).toMatchObject({
      ...SCOPE,
      skillId: '11111111-1111-4111-8111-111111111111',
      input: { description: '更新后的销售话术说明' },
    })
  })

  it('[P0-5] saves SKILL.md source edits via pskillUpdate while preserving companion files', async () => {
    const harness = setupElectronApi()
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      initialSource: '# Old',
      onBack: mock(() => {}),
    })))

    await waitFor(() => expect(harness.getFilesCalls).toHaveLength(1))
    fireEvent.click(screen.getByTestId('project-skill-tab-source'))
    const textarea = screen.getByTestId('project-skill-source-textarea')
    fireEvent.change(textarea, { target: { value: '# Updated SKILL.md\nUse concise answers.' } })
    const saveBtn = screen.getByTestId('project-skill-source-save') as HTMLButtonElement
    await waitFor(() => expect(saveBtn.disabled).toBe(false))
    fireEvent.click(saveBtn)

    await waitFor(() => expect(harness.updateCalls).toHaveLength(1))
    expect(harness.updateCalls[0]).toMatchObject({
      ...SCOPE,
      skillId: '11111111-1111-4111-8111-111111111111',
      input: {
        files: [
          { path: 'SKILL.md', content: '# Updated SKILL.md\nUse concise answers.', encoding: 'utf8' },
          { path: 'templates/intro.md', content: DEFAULT_INTRO_BASE64, encoding: 'base64' },
        ],
      },
    })
  })

  it('[P0-5] disables source save and displays incomplete hint when projected files are empty or missing companion files', async () => {
    const harness = setupElectronApi({
      getFilesImpl: async () => ({ files: [] }),
    })
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      initialSource: '# Old',
      onBack: mock(() => {}),
    })))

    await waitFor(() => expect(harness.getFilesCalls).toHaveLength(1))
    fireEvent.click(screen.getByTestId('project-skill-tab-source'))

    await waitFor(() => {
      const saveBtn = screen.getByTestId('project-skill-source-save') as HTMLButtonElement
      expect(saveBtn.disabled).toBe(true)
    })
    expect(screen.getByTestId('project-skill-files-incomplete-hint').textContent).toContain('文件清单不完整，请重新导入')
    fireEvent.click(screen.getByTestId('project-skill-source-save'))
    expect(harness.updateCalls).toHaveLength(0)
  })

  it('enforces delete permission gate: member non-creator is disabled with hint; creator/owner/manager enabled', async () => {
    setupElectronApi()
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')

    // Case 1: member who is NOT the creator -> delete disabled + hint shown
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'member',
      initialSource: '# Skill body',
      onBack: mock(() => {}),
    })))

    const deleteBtnMember = screen.getByTestId('project-skill-detail-delete') as HTMLButtonElement
    expect(deleteBtnMember.disabled).toBe(true)
    expect(screen.getByTestId('project-skill-delete-disabled-hint').textContent).toContain('仅创建者或管理员可删除')

    cleanup()

    // Case 2: member who IS the creator -> delete enabled
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: CREATOR_ID,
      viewerRole: 'member',
      initialSource: '# Skill body',
      onBack: mock(() => {}),
    })))
    expect((screen.getByTestId('project-skill-detail-delete') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByTestId('project-skill-delete-disabled-hint')).toBeNull()

    cleanup()

    // Case 3: manager who is NOT the creator -> delete enabled
    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: OTHER_MEMBER_ID,
      viewerRole: 'manager',
      initialSource: '# Skill body',
      onBack: mock(() => {}),
    })))
    expect((screen.getByTestId('project-skill-detail-delete') as HTMLButtonElement).disabled).toBe(false)
  })

  it('loads real SKILL.md via pskillGetSource for preview and source tabs, and retries after pskill_not_found', async () => {
    let attempts = 0
    const rawSkillMd = '---\nname: "销售话术助手"\n---\n\n# 真实正文\n按客户行业分组输出话术。'
    const harness = setupElectronApi({
      getSourceImpl: async () => {
        attempts += 1
        if (attempts === 1) {
          throw Object.assign(new Error('not found'), { code: 'pskill_not_found' })
        }
        return { content: rawSkillMd }
      },
    })
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      onBack: mock(() => {}),
    })))

    // First attempt misses projection -> error + retry button shown
    await waitFor(() => expect(screen.getByTestId('project-skill-source-error')).toBeTruthy())
    expect(harness.getSourceCalls).toHaveLength(1)
    expect(harness.getSourceCalls[0]).toEqual({ ...SCOPE, slug: 'sales-playbook' })

    // Clicking retry reloads from pskillGetSource
    fireEvent.click(screen.getByTestId('project-skill-source-retry'))
    await waitFor(() => expect(screen.getByTestId('project-skill-instructions-preview')).toBeTruthy())
    expect(harness.getSourceCalls).toHaveLength(2)
    // Preview renders stripped markdown body from SKILL.md
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).toContain('# 真实正文')
    expect(screen.getByTestId('project-skill-instructions-preview').textContent).not.toContain('---')

    // Source tab edits the exact raw SKILL.md including frontmatter
    fireEvent.click(screen.getByTestId('project-skill-tab-source'))
    const textarea = screen.getByTestId('project-skill-source-textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe(rawSkillMd)
  })

  it('[P1-4] passes updated enablement to onEnabledChange when toggling the detail switch', async () => {
    setupElectronApi()
    const onEnabledChange = mock((_enabled: boolean, _enablement?: unknown) => {})
    const { ProjectSkillDetailPage } = await import('../ProjectSkillDetailPage')

    render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDetailPage, {
      scope: SCOPE,
      skill: makeSkill(),
      enabled: true,
      viewerAccountId: CREATOR_ID,
      viewerRole: 'owner',
      initialSource: '# Body',
      onBack: mock(() => {}),
      onEnabledChange,
    })))

    fireEvent.click(screen.getByTestId('project-skill-detail-switch'))
    await waitFor(() => expect(onEnabledChange).toHaveBeenCalledTimes(1))
    expect(onEnabledChange.mock.calls[0]![0]).toBe(false)
    expect(onEnabledChange.mock.calls[0]![1]).toMatchObject({
      skillRefKind: 'project',
      skillRefId: '11111111-1111-4111-8111-111111111111',
      enabled: false,
    })
  })
})
