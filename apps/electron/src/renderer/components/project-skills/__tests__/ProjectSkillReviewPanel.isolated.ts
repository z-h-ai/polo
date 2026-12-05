import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ListProjectSkillProposalsResponse } from '@polo-ai/shared/protocol'
import { createElement, type ReactNode } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
mock.module('@/components/info', () => ({
  Info_Page: ({ children, className }: { children?: ReactNode; className?: string }) => createElement('div', { className }, children),
  Info_Page_Content: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Info_Section: ({ title, children }: { title?: string; children?: ReactNode }) => createElement('section', null, title, children),
  Info_Table: ({ children }: { children?: ReactNode }) => createElement('table', null, children),
  Info_Table_Row: ({ label, value }: { label: string; value: ReactNode }) => createElement('tr', null, label, value),
  Info_Markdown: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-testid': 'info-markdown-stub' }, children),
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

const PROPOSAL_ID = '33333333-3333-4333-8333-333333333333'

const SKILL_MD_BASE64 = Buffer.from(
  '---\nname: "周报总结助手"\ndescription: "汇总周报"\n---\n\n# 步骤\n按「完成 / 阻塞 / 下周计划」三段输出。',
  'utf-8',
).toString('base64')

function makeProposalsResponse(): ListProjectSkillProposalsResponse {
  return {
    contractVersion: 2,
    projectId: SCOPE.projectId,
    reviewable: [
      {
        id: PROPOSAL_ID,
        projectId: SCOPE.projectId,
        skillId: '11111111-1111-4111-8111-111111111111',
        slug: 'weekly-report',
        skillName: '周报总结助手',
        skillIcon: '📊',
        submittedByAccountId: '99999999-9999-4999-8999-999999999999',
        submittedByName: 'Zoe',
        baseVersion: 3,
        note: '把输出模板从四段改成「完成 / 阻塞 / 下周计划」三段。',
        fileCount: 2,
        files: [
          { path: 'SKILL.md', sizeBytes: 512, sha256: 'a'.repeat(64) },
          { path: 'templates/weekly.md', sizeBytes: 128, sha256: 'b'.repeat(64) },
        ],
        checksum: `sha256:${'c'.repeat(64)}`,
        status: 'pending',
        submittedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        reviewedAt: null,
        reviewedByName: null,
        resultingVersion: null,
      },
    ],
    mine: [],
  }
}

interface Harness {
  listProposalsCalls: Array<Record<string, unknown>>
  getProposalFilesCalls: Array<Record<string, unknown>>
  decideCalls: Array<Record<string, unknown>>
  decideResponse: void | Error
}

function setupElectronApi(options?: { proposalsImpl?: () => ListProjectSkillProposalsResponse }): Harness {
  const harness: Harness = {
    listProposalsCalls: [],
    getProposalFilesCalls: [],
    decideCalls: [],
    decideResponse: undefined,
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pskillListProposals: async (input: Record<string, unknown>) => {
        harness.listProposalsCalls.push(input)
        if (options?.proposalsImpl) return options.proposalsImpl()
        return makeProposalsResponse()
      },
      pskillGetProposalFiles: async (input: Record<string, unknown>) => {
        harness.getProposalFilesCalls.push(input)
        return {
          contractVersion: 2 as const,
          proposalId: String(input.proposalId),
          files: [
            { path: 'SKILL.md', contentBase64: SKILL_MD_BASE64 },
            { path: 'templates/weekly.md', contentBase64: Buffer.from('## 本周计划', 'utf-8').toString('base64') },
          ],
        }
      },
      pskillDecideProposal: async (input: Record<string, unknown>) => {
        harness.decideCalls.push(input)
        if (harness.decideResponse instanceof Error) throw harness.decideResponse
        return {
          contractVersion: 2 as const,
          revision: 'd'.repeat(64),
          proposal: { ...makeProposalsResponse().reviewable[0]!, status: 'adopted' as const },
          skill: {
            id: '11111111-1111-4111-8111-111111111111',
            projectId: SCOPE.projectId,
            slug: 'weekly-report',
            name: '周报总结助手',
            description: '汇总周报',
            icon: '📊',
            source: 'chat' as const,
            files: [],
            checksum: `sha256:${'c'.repeat(64)}`,
            createdByAccountId: '22222222-2222-4222-8222-222222222222',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-03T00:00:00.000Z',
            version: 4,
            versionCount: 4,
            canDirectEdit: true,
            pendingProposalCount: 0,
          },
        }
      },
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

async function renderPanel(props: Record<string, unknown> = {}) {
  const { ProjectSkillReviewPanel } = await import('../ProjectSkillReviewPanel')
  return render(createElement(I18nextProvider, { i18n }, createElement(ProjectSkillReviewPanel, {
    scope: SCOPE,
    onBack: mock(() => {}),
    ...props,
  })))
}

describe('ProjectSkillReviewPanel (POO-253 v2)', () => {
  it('renders each reviewable proposal: skill hero, who/when, 改了什么 note, full-content preview + companion files', async () => {
    const harness = setupElectronApi()

    await renderPanel()

    // Proposal content fetched through the LOCAL_ONLY channel.
    await waitFor(() => expect(harness.getProposalFilesCalls).toHaveLength(1))
    expect(harness.getProposalFilesCalls[0]).toMatchObject({ ...SCOPE, proposalId: PROPOSAL_ID })

    const card = screen.getByTestId(`project-skill-review-card-${PROPOSAL_ID}`)
    expect(card.textContent).toContain('周报总结助手')
    expect(card.textContent).toContain('weekly-report')
    expect(screen.getByTestId(`project-skill-review-card-submitted-${PROPOSAL_ID}`).textContent).toContain('Zoe 提交了修改')
    expect(screen.getByTestId(`project-skill-review-card-note-${PROPOSAL_ID}`).textContent).toContain('三段')
    // Full content preview: SKILL.md body WITHOUT the frontmatter, plus the
    // companion file chip — no line-by-line diff anywhere.
    const preview = screen.getByTestId(`project-skill-review-card-preview-${PROPOSAL_ID}`)
    expect(preview.textContent).toContain('# 步骤')
    expect(preview.textContent).not.toContain('frontmatter')
    expect(preview.textContent).toContain('templates/weekly.md')
    expect(screen.getByTestId('project-skill-review-title').textContent).toContain('待审核的修改')
    // Actions per card.
    expect(screen.getByTestId(`project-skill-review-reject-${PROPOSAL_ID}`).textContent).toContain('驳回')
    expect(screen.getByTestId(`project-skill-review-adopt-${PROPOSAL_ID}`).textContent).toContain('采纳并更新')
  })

  it('empty state when reviewable is empty; back button hands control to the caller', async () => {
    setupElectronApi({ proposalsImpl: () => ({
      contractVersion: 2,
      projectId: SCOPE.projectId,
      reviewable: [],
      mine: [],
    }) })
    const onBack = mock(() => {})

    await renderPanel({ onBack })

    await waitFor(() => expect(screen.getByTestId('project-skill-review-empty')).toBeTruthy())
    expect(screen.getByTestId('project-skill-review-empty').textContent).toContain('暂无待审核的修改')
    fireEvent.click(screen.getByTestId('project-skill-review-back'))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('adopt calls pskillDecideProposal(decision=adopt), toasts, refreshes the caller and reloads the list', async () => {
    const harness = setupElectronApi()
    const onDecided = mock(() => {})

    await renderPanel({ onDecided })

    await waitFor(() => expect(screen.getByTestId(`project-skill-review-adopt-${PROPOSAL_ID}`)).toBeTruthy())
    fireEvent.click(screen.getByTestId(`project-skill-review-adopt-${PROPOSAL_ID}`))
    await waitFor(() => expect(harness.decideCalls).toHaveLength(1))
    expect(harness.decideCalls[0]).toMatchObject({
      ...SCOPE,
      proposalId: PROPOSAL_ID,
      decision: 'adopt',
    })
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('已采纳'))).toBe(true)
    await waitFor(() => expect(onDecided).toHaveBeenCalledTimes(1))
    // The panel reloads its own list (adopted card leaves the pending set).
    await waitFor(() => expect(harness.listProposalsCalls.length).toBeGreaterThanOrEqual(2))
  })

  it('reject calls pskillDecideProposal(decision=reject) and confirms the team version is untouched', async () => {
    const harness = setupElectronApi()

    await renderPanel()

    await waitFor(() => expect(screen.getByTestId(`project-skill-review-reject-${PROPOSAL_ID}`)).toBeTruthy())
    fireEvent.click(screen.getByTestId(`project-skill-review-reject-${PROPOSAL_ID}`))
    await waitFor(() => expect(harness.decideCalls).toHaveLength(1))
    expect(harness.decideCalls[0]).toMatchObject({ decision: 'reject' })
    expect(toastSuccessCalls.some((args) => String(args[0]).includes('团队版本不变'))).toBe(true)
    expect(toastErrorCalls).toHaveLength(0)
  })

  it('pskill_revision_conflict toasts the REVIEW-context copy (the proposal is stale), never the AdminClient raw text', async () => {
    const harness = setupElectronApi()
    harness.decideResponse = Object.assign(
      new Error('The skill has been updated. Please ask the member to re-submit on the latest version.'),
      { code: 'pskill_revision_conflict' },
    )

    await renderPanel()

    await waitFor(() => expect(screen.getByTestId(`project-skill-review-adopt-${PROPOSAL_ID}`)).toBeTruthy())
    fireEvent.click(screen.getByTestId(`project-skill-review-adopt-${PROPOSAL_ID}`))
    await waitFor(() => expect(harness.decideCalls).toHaveLength(1))
    await waitFor(() => expect(toastErrorCalls).toHaveLength(1))
    const toastText = String(toastErrorCalls[0]![0])
    // R1-5: the review surface uses the dedicated copy — the conflict is the
    // SUBMITTED PROPOSAL's base version, not the viewer's local copy.
    expect(toastText).toContain('成员的提案基于旧版本，请成员基于最新版本重新提交')
    expect(toastText).not.toContain('请先放弃本地改动')
    expect(toastText).not.toContain('re-submit on the latest version')
    // The card stays for a deliberate retry; no success toast fired.
    expect(toastSuccessCalls).toHaveLength(0)
    expect(screen.getByTestId(`project-skill-review-card-${PROPOSAL_ID}`)).toBeTruthy()
  })

  it('pskill_service_unavailable resolves through i18n too', async () => {
    const harness = setupElectronApi()
    harness.decideResponse = Object.assign(new Error('Service unavailable'), { code: 'pskill_service_unavailable' })

    await renderPanel()

    await waitFor(() => expect(screen.getByTestId(`project-skill-review-reject-${PROPOSAL_ID}`)).toBeTruthy())
    fireEvent.click(screen.getByTestId(`project-skill-review-reject-${PROPOSAL_ID}`))
    await waitFor(() => expect(toastErrorCalls).toHaveLength(1))
    expect(String(toastErrorCalls[0]![0])).toContain('技能服务暂时不可用')
  })
})

describe('ProjectSkillReviewPanel top bar vs the macOS traffic lights (POO-268)', () => {
  function topBarOf(): HTMLElement {
    return screen.getByTestId('project-skill-review-back').parentElement!.parentElement!
  }

  it('without a StoplightProvider the top bar has NO left inset (a sidebar / session column is the leftmost surface)', async () => {
    setupElectronApi()

    await renderPanel()

    await waitFor(() => expect(screen.getByTestId('project-skill-review-back')).toBeTruthy())
    expect(topBarOf().style.paddingLeft).toBe('')
  })

  it('under StoplightProvider(true) — frameless project tab, the overlay IS the leftmost surface — the back button clears the traffic lights', async () => {
    setupElectronApi()
    const { ProjectSkillReviewPanel } = await import('../ProjectSkillReviewPanel')
    const { STOPLIGHT_LEFT_INSET, StoplightProvider } = await import('@/context/StoplightContext')

    render(createElement(I18nextProvider, { i18n },
      createElement(StoplightProvider, { value: true },
        createElement(ProjectSkillReviewPanel, { scope: SCOPE, onBack: () => {} }))))

    await waitFor(() => expect(screen.getByTestId('project-skill-review-back')).toBeTruthy())
    expect(topBarOf().style.paddingLeft).toBe(`${STOPLIGHT_LEFT_INSET}px`)
    expect(STOPLIGHT_LEFT_INSET).toBe(84)
    // The native buttons span x 18..78 — the inset starts past their right edge.
    expect(STOPLIGHT_LEFT_INSET).toBeGreaterThan(78)
  })

  it('the top bar is the window drag region and 「返回技能列表」 opts out — a real mouse click reaches the button (POO-268 hand-click regression)', async () => {
    setupElectronApi()

    await renderPanel()

    await waitFor(() => expect(screen.getByTestId('project-skill-review-back')).toBeTruthy())
    // The overlay covers the panel header, so the bar must declare itself the
    // drag region; a control inside it that does not opt out is unreachable by
    // a real mouse click on macOS (keyboard focus + Enter still worked).
    expect(topBarOf().classList.contains('titlebar-drag-region')).toBe(true)
    expect(screen.getByTestId('project-skill-review-back').classList.contains('titlebar-no-drag')).toBe(true)
  })
})
