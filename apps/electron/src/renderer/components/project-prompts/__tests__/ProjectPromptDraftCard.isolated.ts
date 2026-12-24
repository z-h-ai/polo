// POO-305 D6 — the prompt draft card isolated suite: the pprompt:draftProposed
// event renders the card; a NEWER event for the same session REPLACES the held
// draft; 保存到项目 rides ppromptCreate; a FAILED save keeps the card with the
// localized reason; 放弃 dismisses. The subscription lives in
// useProjectPromptDrafts; the card surface is ProjectPromptDraftCardItem —
// the same composition the chat stream (ChatDisplay) mounts.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ProjectPrompt, ProjectPromptDraftProposedEvent } from '@polo-ai/shared/protocol'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

const toastSuccessCalls: Array<unknown[]> = []
mock.module('sonner', () => ({
  toast: {
    error: () => {},
    success: (...args: unknown[]) => { toastSuccessCalls.push(args) },
  },
}))

const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')

const SCOPE = {
  workspaceId: 'ws-1',
  productSpaceId: 'space-org',
  projectId: 'prj_11111111-1111-4111-8111-111111111111',
}
const SESSION_ID = 'sess-draft-card-1'

function makeDraftEvent(overrides: Partial<ProjectPromptDraftProposedEvent> = {}): ProjectPromptDraftProposedEvent {
  return {
    draftId: 'draft-1',
    sessionId: SESSION_ID,
    workspaceId: SCOPE.workspaceId,
    productSpaceId: SCOPE.productSpaceId,
    projectId: SCOPE.projectId,
    name: '整理本周周报',
    description: '把本周会话与文件整理成周报',
    body: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  }
}

function makePrompt(overrides: Partial<ProjectPrompt> = {}): ProjectPrompt {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    projectId: SCOPE.projectId,
    name: '整理本周周报',
    description: '把本周会话与文件整理成周报',
    body: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
    checksum: 'a'.repeat(64),
    version: 1,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    canDirectEdit: true,
    canDelete: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

let draftListener: ((draft: ProjectPromptDraftProposedEvent) => void) | null = null
let createCalls: Array<Record<string, unknown>> = []

function setupElectronApi() {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onProjectPromptDraftProposed: (callback: (draft: ProjectPromptDraftProposedEvent) => void) => {
        draftListener = callback
        return () => { draftListener = null }
      },
      ppromptCreate: async (input: Record<string, unknown>) => {
        createCalls.push(input)
        return { contractVersion: 1 as const, prompt: makePrompt({ name: (input as { input: { name: string } }).input.name }) }
      },
    },
  })
}

function removeElectronApi() {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  draftListener = null
}

/** Renders the card item directly — the surface ChatPage/ChatDisplay mount. */
async function renderCard(draft: ProjectPromptDraftProposedEvent, props: Record<string, unknown> = {}) {
  const { ProjectPromptDraftCardItem } = await import('../ProjectPromptDraftCard')
  return render(
    createElement(I18nextProvider, { i18n },
      createElement(ProjectPromptDraftCardItem, {
        draft,
        scope: SCOPE,
        onDismiss: () => {},
        ...props,
      } as never),
    ),
  )
}

/** The hook composition the chat uses: hook → item. */
async function renderHookProbe(scope: typeof SCOPE | null, sessionId = SESSION_ID) {
  const { useProjectPromptDrafts, ProjectPromptDraftCardItem } = await import('../ProjectPromptDraftCard')
  function Probe() {
    const { draft, dismissDraft } = useProjectPromptDrafts(sessionId, scope)
    return createElement('div', { 'data-testid': 'probe-root' },
      createElement('span', { 'data-testid': 'probe-has-draft' }, draft ? '1' : '0'),
      createElement('button', {
        'data-testid': 'probe-dismiss',
        onClick: () => { if (draft) dismissDraft(draft.draftId) },
      }),
      draft ? createElement(ProjectPromptDraftCardItem, { key: draft.draftId, draft, scope: SCOPE, onDismiss: dismissDraft }) : null,
    )
  }
  return render(createElement(I18nextProvider, { i18n }, createElement(Probe)))
}

function receiveDraft(event: ProjectPromptDraftProposedEvent) {
  act(() => { draftListener?.(event) })
}

beforeEach(() => {
  document.body.innerHTML = ''
  draftListener = null
  createCalls = []
  setupElectronApi()
})

afterEach(() => {
  cleanup()
  removeElectronApi()
})

describe('ProjectPromptDraftCard — CMD-06 草稿卡', () => {
  it('renders on a draftProposed event for THIS session and ignores foreign sessions', async () => {
    await renderHookProbe(SCOPE)
    expect(screen.getByTestId('probe-has-draft').textContent).toBe('0')
    receiveDraft(makeDraftEvent({ sessionId: 'other-session' }))
    expect(screen.getByTestId('probe-has-draft').textContent).toBe('0')
    receiveDraft(makeDraftEvent())
    expect(screen.getByTestId('probe-has-draft').textContent).toBe('1')
    // POO-324: the name stays the baseline display-only h4; the description
    // input/glyph is gone.
    expect(screen.getByTestId('project-prompt-draft-name').textContent).toBe('整理本周周报')
    expect(screen.queryByTestId('project-prompt-draft-description')).toBeNull()
    expect(screen.getByTestId('project-prompt-draft-badge').textContent).toBe('草稿')
  })

  it('a newer draft REPLACES the held card (继续对话修改后再保存)', async () => {
    await renderHookProbe(SCOPE)
    receiveDraft(makeDraftEvent({ draftId: 'draft-1' }))
    receiveDraft(makeDraftEvent({ draftId: 'draft-2', name: '整理双周周报' }))
    const rows = screen.getAllByTestId('project-prompt-draft-name')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toBe('整理双周周报')
    expect(screen.queryByTestId('project-prompt-draft-card-draft-1')).toBeNull()
    expect(screen.getByTestId('project-prompt-draft-card-draft-2')).toBeTruthy()
  })

  it('保存到项目 rides ppromptCreate with the scoped input and the DERIVED description; success flips the badge', async () => {
    const saved: string[] = []
    await renderCard(makeDraftEvent(), { onPromptSaved: (prompt: ProjectPrompt) => { saved.push(prompt.name) } })
    fireEvent.click(screen.getByTestId('project-prompt-draft-save'))
    await waitFor(() => expect(createCalls).toHaveLength(1))
    // POO-324: description = the body's first non-blank line (the draft's
    // description field is gone); the name rides the draft verbatim — the
    // card's name is display-only, nothing to edit.
    expect(createCalls[0]).toMatchObject({
      workspaceId: SCOPE.workspaceId,
      productSpaceId: SCOPE.productSpaceId,
      projectId: SCOPE.projectId,
      input: { name: '整理本周周报', description: '请整理本周会话与文件成周报。重点：$ARGUMENTS' },
    })
    await waitFor(() => expect(screen.getByTestId('project-prompt-draft-badge').textContent).toBe('已保存'))
    expect(saved).toEqual(['整理本周周报'])
  })

  it('a FAILED save keeps the card and shows the localized conflict reason', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onProjectPromptDraftProposed: (callback: (draft: ProjectPromptDraftProposedEvent) => void) => {
          draftListener = callback
          return () => { draftListener = null }
        },
        ppromptCreate: async () => {
          throw Object.assign(new Error('conflict'), { errorCode: 'pprompt_name_conflict' })
        },
      },
    })
    await renderCard(makeDraftEvent())
    fireEvent.click(screen.getByTestId('project-prompt-draft-save'))
    await waitFor(() => expect(screen.getByTestId('project-prompt-draft-save-error').textContent).toContain('同名'))
    // The card survives — the draft is not lost (CMD-06).
    expect(screen.getByTestId('project-prompt-draft-card-draft-1')).toBeTruthy()
    expect(screen.getByTestId('project-prompt-draft-save')).toBeTruthy()
  })

  it('放弃 dismisses the card', async () => {
    const onContinueEditing = mock(() => {})
    const { useProjectPromptDrafts, ProjectPromptDraftCardItem } = await import('../ProjectPromptDraftCard')
    function Probe() {
      const { draft, dismissDraft } = useProjectPromptDrafts(SESSION_ID, SCOPE)
      return createElement('div', {},
        createElement('span', { 'data-testid': 'probe-has-draft' }, draft ? '1' : '0'),
        draft ? createElement(ProjectPromptDraftCardItem, {
          draft,
          scope: SCOPE,
          onDismiss: dismissDraft,
          onContinueEditing,
        }) : null,
      )
    }
    render(createElement(I18nextProvider, { i18n }, createElement(Probe)))
    receiveDraft(makeDraftEvent())
    expect(screen.getByTestId('probe-has-draft').textContent).toBe('1')
    fireEvent.click(screen.getByTestId('project-prompt-draft-dismiss'))
    expect(screen.getByTestId('probe-has-draft').textContent).toBe('0')
    expect(screen.queryByTestId('project-prompt-draft-card-draft-1')).toBeNull()
    expect(onContinueEditing).toHaveBeenCalledTimes(1)
  })

  // P3-14 — the name line reflects the ACTUAL validation result: a reserved
  // name says 保留名 (not the old hardcoded invalid-characters copy).
  it('a reserved draft name shows the reserved-name reason, and save stays blocked', async () => {
    await renderCard(makeDraftEvent({ name: 'compact' }))
    expect((screen.getByTestId('project-prompt-draft-save') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('project-prompt-draft-name-issue').textContent).toContain('保留名')
  })

  it('the body preview toggles the prompt text', async () => {
    await renderCard(makeDraftEvent())
    expect(screen.queryByTestId('project-prompt-draft-preview-content')).toBeNull()
    fireEvent.click(screen.getByTestId('project-prompt-draft-preview-toggle'))
    expect(screen.getByTestId('project-prompt-draft-preview-content').textContent).toContain('$ARGUMENTS')
  })
})
