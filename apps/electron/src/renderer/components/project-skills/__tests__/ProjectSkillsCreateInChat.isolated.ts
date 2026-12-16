import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { createElement, useState } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))

// POO-249 M3-A pulled ThemeContext (import.meta.glob of theme JSON) into this
// import graph; bun test has no Vite transform, so stub it like the
// ProjectConversationEmptyState test does.
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light' }),
}))

mock.module('@/components/app-shell/input/FreeFormInput', () => ({
  FreeFormInput: (props: { inputValue?: string; onInputChange?: (value: string) => void }) =>
    createElement('textarea', {
      'data-testid': 'project-empty-composer-input',
      value: props.inputValue ?? '',
      readOnly: true,
    }),
}))

mock.module('@/components/project-context/ProjectFileLibrary', () => ({
  ProjectFileLibrary: () => null,
}))
// POO-261: ProjectPinPane is deleted; the facts placeholder is lightweight
// and renders as the real component.
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

GlobalRegistrator.register()
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { getRuntimeEnvironment: () => 'electron' },
})
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ActionRegistryProvider } = await import('@/actions')
const { TooltipProvider } = await import('@polo-ai/ui')
const { ProjectSkillsListPanel } = await import('../ProjectSkillsListPanel')
const { ProjectSkillsEmptyState } = await import('../ProjectSkillsEmptyState')
const { STOPLIGHT_LEFT_INSET, StoplightProvider } = await import('@/context/StoplightContext')
const { ProjectConversationEmptyState } = await import('@/components/project-context/ProjectConversationEmptyState')
const { routeEnterpriseNewSessionToTarget } = await import('@/components/projects/enter-project')
const { setActiveProject, getActiveProjectRaw } = await import('@/components/projects/projects-bus')
const { emptyDraftKey, projectEmptyPrefillAtom, projectEntryAtom, projectEntrySendNoticesAtom, projectOnboardingIntentAtom, PROJECT_ENTRY_IDLE } = await import('@/atoms/project-entry')
const { routes } = await import('../../../../shared/routes')
const { parseRoute } = await import('../../../../shared/route-parser')

const SCOPE = {
  accountId: 'acc-1',
  workspaceId: 'ws-1',
  productSpaceId: 'space-1',
  organizationEnterpriseId: 'ent-1',
  projectId: 'proj-1',
}

const jotaiStore = getDefaultStore()
const Provider = AppShellProvider as unknown as React.ComponentType<{ value: Record<string, unknown>; children?: ReactElement }>

function setupElectronApi() {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getRuntimeEnvironment: () => 'electron',
      pskillList: async () => ({ skills: [], enablements: [] }),
      pmListMembers: async () => ({ members: [], viewerRole: 'owner', viewerAccountId: SCOPE.accountId }),
      pmListInvitations: async () => ({ invitations: [] }),
      pcSearchAssets: async () => ({ degraded: false, hits: [] }),
    },
  })
}

function withProviders(child: ReactElement): ReactElement {
  return createElement(ActionRegistryProvider, null, createElement(
    TooltipProvider,
    null,
    createElement(I18nextProvider, { i18n }, createElement(
      Provider,
      {
        value: {
          onCreateSession: async () => ({ id: 's-1' }),
          onSendMessage: () => {},
          filePreview: null,
          filePreviewVisible: false,
        },
      },
      child,
    )),
  ))
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-Hans')
  setupElectronApi()
  setActiveProject({
    accountId: SCOPE.accountId,
    organizationProductSpaceId: SCOPE.productSpaceId,
    organizationEnterpriseId: SCOPE.organizationEnterpriseId,
    projectId: SCOPE.projectId,
    name: '测试企业项目',
    myRole: 'owner',
  })
  jotaiStore.set(projectEntryAtom, PROJECT_ENTRY_IDLE)
  jotaiStore.set(projectEntrySendNoticesAtom, [])
  jotaiStore.set(projectOnboardingIntentAtom, null)
  jotaiStore.set(projectEmptyPrefillAtom, null)
})

afterEach(() => {
  setActiveProject(null)
  jotaiStore.set(projectEmptyPrefillAtom, null)
  cleanup()
})

describe('POO-253 F1: enterprise project skills empty state 「在对话中创建」 prefills new-session composer', () => {
  it('routes action/new-session?input=... through enterprise new-session landing into ProjectConversationEmptyState composer', async () => {
    function EnterpriseProjectHarness() {
      const [showEmptyComposer, setShowEmptyComposer] = useState(false)

      const handleCreateInChat = (prefillPrompt: string) => {
        const route = routes.action.newSession({ input: prefillPrompt })
        const parsed = parseRoute(route)
        expect(parsed?.type).toBe('action')
        expect(parsed?.name).toBe('new-session')
        expect(parsed?.params.input).toBe(prefillPrompt)

        void routeEnterpriseNewSessionToTarget({
          getActiveProjectId: () => getActiveProjectRaw()?.projectId ?? null,
          getActiveTab: () => ({ type: 'project', project: { projectId: SCOPE.projectId } }),
          getRecentProjectIds: () => [SCOPE.projectId],
          listVisibleProjects: async () => [],
          abortToHome: () => {},
          recordEmptyStateIntent: () => {},
          discardEmptyStateIntent: () => {},
          enterProject: async () => ({ projectId: SCOPE.projectId }),
          prefillInput: parsed?.params.input,
          recordEmptyStatePrefill: (projectId, input) => {
            jotaiStore.set(projectEmptyPrefillAtom, prev => ({
              draftKey: emptyDraftKey(SCOPE.accountId, SCOPE.productSpaceId, projectId),
              input,
              nonce: (prev?.nonce ?? 0) + 1,
            }))
          },
          landEmptyState: () => {
            setShowEmptyComposer(true)
          },
        })
      }

      return createElement('div', null,
        createElement(ProjectSkillsListPanel, {
          scope: SCOPE,
          initialSkills: [],
          initialEnablements: [],
          onSelectSkill: mock(() => {}),
          onCreateInChat: handleCreateInChat,
        }),
        // R2-16: the zero-skills face (and its 「在对话中创建」 button) lives in
        // the MAIN-AREA empty state, not in the list panel — AppShell wires
        // onCreateInChat with the prefill prompt.
        createElement(ProjectSkillsEmptyState, {
          onCreateInChat: () => handleCreateInChat('帮我创建一个技能（也可以直接拖入 Skill 压缩包 / 文件夹安装）：'),
          onImport: () => {},
        }),
        showEmptyComposer
          ? createElement(ProjectConversationEmptyState, {
            accountId: SCOPE.accountId,
            workspaceId: SCOPE.workspaceId,
            productSpaceId: SCOPE.productSpaceId,
            projectName: '测试企业项目',
            viewerRole: 'owner',
            enterpriseId: SCOPE.organizationEnterpriseId,
          })
          : null,
      )
    }

    render(withProviders(createElement(EnterpriseProjectHarness)))

    fireEvent.click(screen.getByTestId('project-skills-empty-create-chat'))

    await waitFor(() => {
      const input = screen.getByTestId('project-empty-composer-input') as HTMLTextAreaElement
      expect(input.value).toBe('帮我创建一个技能（也可以直接拖入 Skill 压缩包 / 文件夹安装）：')
    })
    await waitFor(() => {
      expect(jotaiStore.get(projectEmptyPrefillAtom)).toBeNull()
    })
  })

  it('prefills an already-mounted ProjectConversationEmptyState composer when clicking 「在对话中创建」', async () => {
    const scope2 = { ...SCOPE, projectId: 'proj-2' }
    setActiveProject({
      accountId: scope2.accountId,
      organizationProductSpaceId: scope2.productSpaceId,
      organizationEnterpriseId: scope2.organizationEnterpriseId,
      projectId: scope2.projectId,
      name: '测试企业项目2',
      myRole: 'owner',
    })
    const handleCreateInChat = (prefillPrompt: string) => {
      const parsed = parseRoute(routes.action.newSession({ input: prefillPrompt }))
      void routeEnterpriseNewSessionToTarget({
        getActiveProjectId: () => getActiveProjectRaw()?.projectId ?? null,
        getActiveTab: () => ({ type: 'project', project: { projectId: scope2.projectId } }),
        getRecentProjectIds: () => [scope2.projectId],
        listVisibleProjects: async () => [],
        abortToHome: () => {},
        recordEmptyStateIntent: () => {},
        discardEmptyStateIntent: () => {},
        enterProject: async () => ({ projectId: scope2.projectId }),
        prefillInput: parsed?.params.input,
        recordEmptyStatePrefill: (projectId, input) => {
          jotaiStore.set(projectEmptyPrefillAtom, prev => ({
            draftKey: emptyDraftKey(scope2.accountId, scope2.productSpaceId, projectId),
            input,
            nonce: (prev?.nonce ?? 0) + 1,
          }))
        },
        landEmptyState: () => {},
      })
    }

    render(withProviders(createElement('div', null,
      createElement(ProjectSkillsListPanel, {
        scope: scope2,
        initialSkills: [],
        initialEnablements: [],
        onSelectSkill: mock(() => {}),
        onCreateInChat: handleCreateInChat,
      }),
      // R2-16: the 「在对话中创建」 button lives in the MAIN-AREA empty state.
      createElement(ProjectSkillsEmptyState, {
        onCreateInChat: () => handleCreateInChat('帮我创建一个技能（也可以直接拖入 Skill 压缩包 / 文件夹安装）：'),
        onImport: () => {},
      }),
      createElement(ProjectConversationEmptyState, {
        accountId: scope2.accountId,
        workspaceId: scope2.workspaceId,
        productSpaceId: scope2.productSpaceId,
        projectName: '测试企业项目2',
        viewerRole: 'owner',
        enterpriseId: scope2.organizationEnterpriseId,
      }),
    )))

    expect((screen.getByTestId('project-empty-composer-input') as HTMLTextAreaElement).value).toBe('')
    fireEvent.click(screen.getByTestId('project-skills-empty-create-chat'))

    await waitFor(() => {
      expect((screen.getByTestId('project-empty-composer-input') as HTMLTextAreaElement).value).toBe('帮我创建一个技能（也可以直接拖入 Skill 压缩包 / 文件夹安装）：')
      expect(jotaiStore.get(projectEmptyPrefillAtom)).toBeNull()
    })
  })
})

describe('ProjectSkillsEmptyState visual hierarchy + traffic-light clearance (POO-268)', () => {
  function renderEmpty(stoplight: boolean | null) {
    const content = createElement(ProjectSkillsEmptyState, {
      onCreateInChat: () => {},
      onImport: () => {},
      onBack: () => {},
    })
    return render(createElement(I18nextProvider, { i18n },
      stoplight === null
        ? content
        : createElement(StoplightProvider, { value: stoplight }, content)))
  }

  it('「在对话中创建」 is the primary action: solid accent fill with a foreground-on-accent label; 「导入技能」 stays secondary', () => {
    renderEmpty(null)

    const create = screen.getByTestId('project-skills-empty-create-chat')
    // Before POO-268 the label resolved to the page text colour on top of the
    // accent fill (dark-on-purple in light mode) — the token below is white in
    // both themes.
    expect(create.classList.contains('bg-accent')).toBe(true)
    expect(create.classList.contains('text-accent-foreground')).toBe(true)
    expect(create.classList.contains('font-semibold')).toBe(true)
    expect(create.classList.contains('shadow-minimal')).toBe(true)

    const importButton = screen.getByTestId('project-skills-empty-import')
    expect(importButton.classList.contains('bg-accent')).toBe(false)
    expect(importButton.classList.contains('bg-background')).toBe(true)
    expect(importButton.classList.contains('text-accent-foreground')).toBe(false)
  })

  it('top bar: no inset by default; StoplightProvider(true) pushes 「返回对话」 past the macOS traffic lights', () => {
    renderEmpty(null)
    expect(screen.getByTestId('project-skills-empty-topbar').style.paddingLeft).toBe('')
    cleanup()

    renderEmpty(false)
    expect(screen.getByTestId('project-skills-empty-topbar').style.paddingLeft).toBe('')
    cleanup()

    renderEmpty(true)
    expect(screen.getByTestId('project-skills-empty-topbar').style.paddingLeft).toBe(`${STOPLIGHT_LEFT_INSET}px`)
    expect(STOPLIGHT_LEFT_INSET).toBe(84)
  })

  it('the top bar is ordinary chrome (POO-393 U1: never a window drag region) and 「返回对话」 keeps its opt-out — a real mouse click reaches the button (POO-268 hand-click regression)', () => {
    renderEmpty(true)

    // POO-393 U1: the bar sits BELOW the permanent TopBar, so the POO-268
    // frameless drag-region declaration is retired — clicks pass natively and
    // the bar no longer drags the window.
    expect(screen.getByTestId('project-skills-empty-topbar').classList.contains('titlebar-drag-region')).toBe(false)
    expect(screen.getByTestId('project-skills-empty-back').classList.contains('titlebar-no-drag')).toBe(true)
  })
})
