import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  ProjectSkill,
  ProjectSkillCreateIpcInputUnion,
  ProjectSkillDraftProposedEvent,
} from '@polo-ai/shared/protocol'
import { createElement } from 'react'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

GlobalRegistrator.register()
setupI18n()

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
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

const SESSION_ID = 'sess-project-1'

function makeDraft(overrides: Partial<ProjectSkillDraftProposedEvent> = {}): ProjectSkillDraftProposedEvent {
  const skillMd = '---\nname: "Release Notes"\ndescription: "Generates weekly release notes"\n---\n\n# Steps\nSummarize PRs.'
  // POO-331 S6: the event carries paths + sizes and a bounded SKILL.md
  // preview — the package bytes never reach the renderer.
  return {
    draftId: 'draft-1',
    sessionId: SESSION_ID,
    workspaceId: SCOPE.workspaceId,
    productSpaceId: SCOPE.productSpaceId,
    projectId: SCOPE.projectId,
    name: 'Release Notes',
    description: 'Generates weekly release notes for the team',
    icon: '🚀',
    skillMdPreview: skillMd,
    files: [
      {
        path: 'SKILL.md',
        sizeBytes: Buffer.byteLength(skillMd, 'utf-8'),
      },
      {
        path: 'templates/weekly.md',
        sizeBytes: 28,
      },
    ],
    createdAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  }
}

function makeSavedSkill(overrides: Partial<ProjectSkill> = {}): ProjectSkill {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: SCOPE.projectId,
    slug: 'release-notes',
    name: 'Release Notes',
    description: 'Generates weekly release notes for the team',
    icon: '🚀',
    source: 'chat',
    files: [
      { path: 'SKILL.md', sizeBytes: 100, sha256: 'a'.repeat(64) },
    ],
    checksum: `sha256:${'a'.repeat(64)}`,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    version: 1,
    versionCount: 1,
    canDirectEdit: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

interface Harness {
  subscribeCount: number
  emitDraft: (draft: ProjectSkillDraftProposedEvent) => void
  createCalls: ProjectSkillCreateIpcInputUnion[]
}

function setupElectronApi(options?: {
  createImpl?: (input: ProjectSkillCreateIpcInputUnion) => Promise<{
    contractVersion: 2
    revision: string
    skill: ProjectSkill
  }>
}): Harness {
  const listeners = new Set<(draft: ProjectSkillDraftProposedEvent) => void>()
  const harness: Harness = {
    subscribeCount: 0,
    emitDraft: (draft) => {
      for (const cb of listeners) cb(draft)
    },
    createCalls: [],
  }

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onProjectSkillDraftProposed: (cb: (draft: ProjectSkillDraftProposedEvent) => void) => {
        harness.subscribeCount += 1
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
      pskillCreate: async (input: ProjectSkillCreateIpcInputUnion) => {
        harness.createCalls.push(input)
        if (options?.createImpl) return options.createImpl(input)
        return {
          contractVersion: 2 as const,
          revision: 'b'.repeat(64),
          skill: makeSavedSkill({
            slug: input.input.slug,
            name: input.input.name ?? input.input.slug,
          }),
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

/** Renders the card item directly — the surface ChatPage/ChatDisplay mount. */
async function renderCardItem(draft: ProjectSkillDraftProposedEvent, props: Record<string, unknown> = {}) {
  const { ProjectSkillDraftCardItem } = await import('../ProjectSkillDraftCard')
  return render(
    createElement(I18nextProvider, { i18n }, createElement(ProjectSkillDraftCardItem, {
      draft,
      scope: SCOPE,
      onDismiss: () => {},
      ...props,
    })),
  )
}

/**
 * Renders the subscription hook through the same composition the chat uses
 * (hook → item), so dedupe / session-filter / reset / dismiss semantics are
 * exercised end to end.
 */
async function renderHookProbe(scope: typeof SCOPE | null, sessionId = SESSION_ID) {
  const { useProjectSkillDrafts, ProjectSkillDraftCardItem } = await import('../ProjectSkillDraftCard')
  function Probe() {
    const { drafts, dismissDraft } = useProjectSkillDrafts(sessionId, scope)
    return createElement('div', { 'data-testid': 'probe-root' },
      createElement('span', { 'data-testid': 'probe-draft-count' }, String(drafts.length)),
      createElement('button', {
        'data-testid': 'probe-dismiss',
        onClick: () => { if (drafts[0]) dismissDraft(drafts[0].draftId) },
      }),
      ...drafts.map((draft) => createElement(ProjectSkillDraftCardItem, {
        key: draft.draftId,
        draft,
        scope: SCOPE,
        onDismiss: dismissDraft,
      })),
    )
  }
  return render(createElement(I18nextProvider, { i18n }, createElement(Probe)))
}

describe('ProjectSkillDraftCard (POO-253)', () => {
  it('renders the draft card with collapsible SKILL.md preview and the file list COLLAPSED by default', async () => {
    await renderCardItem(makeDraft())

    expect(screen.getByTestId('project-skill-draft-name').textContent).toBe('Release Notes')
    expect(screen.getByTestId('project-skill-draft-description').textContent).toContain('Generates weekly release notes')

    // Files inventory: collapsed by default — only the toggle row shows.
    const filesToggle = screen.getByTestId('project-skill-draft-files-toggle')
    expect(filesToggle.textContent).toContain('包含文件')
    expect(filesToggle.textContent).toContain('2')
    expect(screen.queryByTestId('project-skill-draft-files')).toBeNull()
    fireEvent.click(filesToggle)
    expect(screen.getByTestId('project-skill-draft-files').textContent).toContain('SKILL.md')
    expect(screen.getByTestId('project-skill-draft-files').textContent).toContain('templates/weekly.md')

    // Preview starts collapsed and expands on click
    expect(screen.queryByTestId('project-skill-draft-preview-content')).toBeNull()
    fireEvent.click(screen.getByTestId('project-skill-draft-preview-toggle'))
    expect(screen.getByTestId('project-skill-draft-preview-content').textContent).toContain('# Steps')
  })

  it('subscribes once, ignores other sessions, and deduplicates draftId', async () => {
    const harness = setupElectronApi()
    const view = await renderHookProbe(SCOPE)

    expect(harness.subscribeCount).toBe(1)
    expect(screen.queryByTestId('project-skill-draft-card-draft-1')).toBeNull()

    act(() => {
      // Event for another session must be ignored
      harness.emitDraft(makeDraft({ draftId: 'draft-other', sessionId: 'sess-other' }))
      // Matching event emitted twice must deduplicate to a single card
      harness.emitDraft(makeDraft())
      harness.emitDraft(makeDraft())
    })

    expect(screen.getByTestId('probe-draft-count').textContent).toBe('1')
    const cards = document.querySelectorAll('[data-draft-card="true"]')
    expect(cards.length).toBe(1)
    view.unmount()
  })

  it('saves via pskillCreate draft branch (draftId + display fields only, no bytes), disables while saving, then transitions to saved state with View skill action', async () => {
    let resolveCreate!: (value: { contractVersion: 2; revision: string; skill: ProjectSkill }) => void
    const createPromise = new Promise<{ contractVersion: 2; revision: string; skill: ProjectSkill }>((resolve) => {
      resolveCreate = resolve
    })
    const harness = setupElectronApi({ createImpl: () => createPromise })
    const onSkillSaved = mock(() => {})
    const onViewSkill = mock(() => {})

    await renderCardItem(makeDraft(), { onSkillSaved, onViewSkill })

    const saveBtn = screen.getByTestId('project-skill-draft-save') as HTMLButtonElement
    const dismissBtn = screen.getByTestId('project-skill-draft-dismiss') as HTMLButtonElement
    fireEvent.click(saveBtn)

    // Buttons disabled while save is in flight
    await waitFor(() => expect(saveBtn.disabled).toBe(true))
    expect(dismissBtn.disabled).toBe(true)
    expect(harness.createCalls).toHaveLength(1)
    // The draft branch carries ONLY the draft id and the display fields — no
    // files, no content, no source (the service owns all of it).
    expect(harness.createCalls[0]).toEqual({
      ...SCOPE,
      draftId: 'draft-1',
      input: {
        slug: 'release-notes',
        name: 'Release Notes',
      },
    })

    const saved = makeSavedSkill()
    await act(async () => {
      resolveCreate({ contractVersion: 2, revision: 'b'.repeat(64), skill: saved })
      await createPromise
    })

    await waitFor(() => expect(screen.getByTestId('project-skill-draft-saved-status')).toBeTruthy())
    expect(toastSuccessCalls.length).toBe(1)
    expect(onSkillSaved).toHaveBeenCalledWith(saved)

    fireEvent.click(screen.getByTestId('project-skill-draft-view-skill'))
    expect(onViewSkill).toHaveBeenCalledWith(saved)
  })

  it('handles pskill_slug_conflict by prompting inline rename and retrying pskillCreate with new slug', async () => {
    let attempts = 0
    const harness = setupElectronApi({
      createImpl: async (input) => {
        attempts += 1
        if (attempts === 1) {
          throw Object.assign(new Error('conflict'), { code: 'pskill_slug_conflict' })
        }
        return {
          contractVersion: 2 as const,
          revision: 'c'.repeat(64),
          skill: makeSavedSkill({
            slug: input.input.slug,
            name: input.input.name ?? input.input.slug,
          }),
        }
      },
    })

    await renderCardItem(makeDraft())

    fireEvent.click(screen.getByTestId('project-skill-draft-save'))

    await waitFor(() => expect(screen.getByTestId('project-skill-draft-conflict-error')).toBeTruthy())
    expect(toastErrorCalls.length).toBe(1)

    // Rename and retry save
    const nameInput = screen.getByTestId('project-skill-draft-name-input')
    fireEvent.change(nameInput, { target: { value: 'Release Notes v2' } })
    fireEvent.click(screen.getByTestId('project-skill-draft-save'))

    await waitFor(() => expect(screen.getByTestId('project-skill-draft-saved-status')).toBeTruthy())
    expect(harness.createCalls).toHaveLength(2)
    expect(harness.createCalls[1]!.input.slug).toBe('release-notes-v2')
    expect(harness.createCalls[1]!.input.name).toBe('Release Notes v2')
  })

  it('[POO-331 S6] surfaces pskill_draft_changed with its own message instead of the generic save failure', async () => {
    setupElectronApi({
      createImpl: async () => {
        throw Object.assign(new Error('changed'), { code: 'pskill_draft_changed' })
      },
    })

    await renderCardItem(makeDraft())
    fireEvent.click(screen.getByTestId('project-skill-draft-save'))

    await waitFor(() => expect(toastErrorCalls.length).toBe(1))
    expect(toastErrorCalls[0]![0]).toBe(i18n.t('projectSkills.draft.draftChanged'))
    // Not the slug-conflict rename panel — a changed draft is not recoverable
    // by renaming in place.
    expect(screen.queryByTestId('project-skill-draft-conflict-panel')).toBeNull()
  })

  it('dismisses via the hook and does not subscribe or render in non-project sessions', async () => {
    const harness = setupElectronApi()
    const onContinueEditing = mock(() => {})
    const { useProjectSkillDrafts, ProjectSkillDraftCardItem } = await import('../ProjectSkillDraftCard')

    // Non-project session (scope = null): no subscription, nothing rendered
    function NullScopeProbe() {
      const { drafts } = useProjectSkillDrafts(SESSION_ID, null)
      return createElement('div', { 'data-testid': 'null-scope-probe' }, String(drafts.length))
    }
    const { unmount } = render(createElement(I18nextProvider, { i18n }, createElement(NullScopeProbe)))
    expect(harness.subscribeCount).toBe(0)
    act(() => {
      harness.emitDraft(makeDraft())
    })
    expect(screen.getByTestId('null-scope-probe').textContent).toBe('0')
    unmount()

    // Enterprise project session: Continue editing dismisses the card — the
    // item routes the dismissal through the hook and calls onContinueEditing.
    function Probe() {
      const { drafts, dismissDraft } = useProjectSkillDrafts(SESSION_ID, SCOPE)
      return createElement('div', {},
        createElement('span', { 'data-testid': 'probe-draft-count' }, String(drafts.length)),
        ...drafts.map((draft) => createElement(ProjectSkillDraftCardItem, {
          key: draft.draftId,
          draft,
          scope: SCOPE,
          onDismiss: dismissDraft,
          onContinueEditing,
        })),
      )
    }
    render(createElement(I18nextProvider, { i18n }, createElement(Probe)))
    act(() => {
      harness.emitDraft(makeDraft())
    })
    expect(screen.getByTestId('probe-draft-count').textContent).toBe('1')
    expect(screen.getByTestId('project-skill-draft-card-draft-1')).toBeTruthy()
    fireEvent.click(screen.getByTestId('project-skill-draft-dismiss'))
    expect(screen.getByTestId('probe-draft-count').textContent).toBe('0')
    expect(screen.queryByTestId('project-skill-draft-card-draft-1')).toBeNull()
    expect(onContinueEditing).toHaveBeenCalledTimes(1)
  })

  it('[F4] draft save publishes project-skill-saved event that updates derived sidebar badge count without the list panel mounted', async () => {
    setupElectronApi()
    const {
      countEnabledProjectSkills,
      publishProjectSkillSaved,
      subscribeProjectSkillSaved,
      upsertProjectSkill,
    } = await import('../project-skills-utils')

    let skills: ReturnType<typeof makeSavedSkill>[] = []
    let refreshCount = 0
    const unsub = subscribeProjectSkillSaved((event) => {
      if (event.projectId !== SCOPE.projectId) return
      skills = upsertProjectSkill(skills, event.skill)
      refreshCount += 1
    })

    try {
      await renderCardItem(makeDraft(), {
        onSkillSaved: (skill: ProjectSkill) => publishProjectSkillSaved(SCOPE.projectId, skill),
      })

      expect(countEnabledProjectSkills(skills, [])).toBe(0)
      fireEvent.click(screen.getByTestId('project-skill-draft-save'))

      await waitFor(() => expect(screen.getByTestId('project-skill-draft-saved-status')).toBeTruthy())
      expect(refreshCount).toBe(1)
      expect(skills).toHaveLength(1)
      expect(countEnabledProjectSkills(skills, [])).toBe(1)
    } finally {
      unsub()
    }
  })
})
