// POO-253 v2 — the NARROW POO-205 C6 / POO-269 D9 exception for project
// skills.
//
// In a committed space (personal and enterprise alike) the EditPopover stays
// hard-disabled for every pre-existing context (the trigger is an inert
// dimmed affordance and createPopoverSession refuses before touching the
// trusted creation entry). A PROJECT-SKILL context carries
// `context.enterpriseProjectId` (set ONLY by getProjectSkillEditConfig) and
// is exempt in every space: session creation is allowed AND the created
// session binds that project (members-scoped send path). Only an uncommitted
// space (null) keeps the original shape for the pre-existing contexts.
//
// Mocking recipe mirrors ../edit-popover-space-gate.isolated.ts: the popover
// and @polo-ai/ui barrels are replaced (the real barrel evaluates a Vite-only
// pdfjs `?url` import bun cannot execute), the restore hook hands the test
// the popover's own createPopoverSession callback, and a REAL jotai atom
// stands in for committedSpaceKindAtom.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { atom, getDefaultStore } from 'jotai'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

// A real atom stands in for the app atom — same type, controlled per test.
const committedSpaceKindAtomMock = atom<'personal' | 'enterprise' | null>(null)
mock.module('@/atoms/tab-browser', () => ({ committedSpaceKindAtom: committedSpaceKindAtomMock }))

// Popover shims: the gate lives in WHICH wrapper wraps the trigger.
mock.module('@/components/ui/popover', () => {
  const { createElement } = require('react')
  return {
    Popover: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'popover-root' }, children),
    PopoverTrigger: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'popover-trigger' }, children),
    PopoverContent: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'popover-content' }, children),
  }
})

mock.module('@polo-ai/ui', () => {
  const { createElement } = require('react')
  const passthrough = (testId: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': testId }, children)
  return {
    Markdown: () => createElement('div', { 'data-testid': 'markdown-stub' }),
    Tooltip: passthrough('tooltip-root'),
    TooltipTrigger: passthrough('tooltip-trigger'),
    TooltipContent: passthrough('tooltip-content'),
    usePlatform: () => ({ onOpenFile: null, onOpenUrl: null }),
  }
})

mock.module('motion/react', () => {
  const { createElement } = require('react')
  return {
    motion: { div: (props: Record<string, unknown>) => createElement('div', props) },
    AnimatePresence: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  }
})

mock.module('sonner', () => ({
  toast: { error: () => {}, success: () => {}, loading: () => {} },
}))

const { createElement: reactCreateElement } = require('react')
mock.module('@/components/ui/viewport-portal', () => ({
  ViewportPortal: ({ children }: { children?: ReactNode }) =>
    reactCreateElement('div', { 'data-testid': 'viewport-portal' }, children),
}))

mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ handleEscapePress: () => false }),
}))

mock.module('@/components/app-shell/ChatDisplay', () => ({
  ChatDisplay: () => reactCreateElement('div', { 'data-testid': 'chat-display-stub' }),
}))

// Capture harness: the restore hook hands the test the popover's own
// createPopoverSession callback; the trusted creation entry records the
// exact options it received.
let capturedCreatePopoverSession: (() => Promise<string>) | null = null
let createPopoverSessionError: Error | null = null
const createdEditPopoverSessions: Array<{ workspaceId: string; options: Record<string, unknown> }> = []

mock.module('@/components/ui/useEditPopoverSessionRestore', () => ({
  EditPopoverRestoreUnavailableError: class extends Error {},
  useEditPopoverSessionRestore: (options: { createPopoverSession: () => Promise<string> }) => {
    capturedCreatePopoverSession = options.createPopoverSession
    return { inlineSessionId: null, restoring: false, ensureSessionForSend: options.createPopoverSession }
  },
}))

mock.module('@/context/AppShellContext', () => ({
  useActiveWorkspace: () => ({ id: 'ws-1', name: 'Workspace One', rootPath: '/tmp/ws-1' }),
  useSession: () => null,
  usePendingPermission: () => null,
  usePendingCredential: () => null,
  usePendingQuestion: () => null,
  useAppShellContext: () => ({
    onCreateSession: async () => { throw new Error('not used by EditPopover') },
    onCreateEditPopoverSession: async (workspaceId: string, options: Record<string, unknown>) => {
      createdEditPopoverSessions.push({ workspaceId, options })
      return { id: 'popover-session-1', workspaceId, messages: [], isProcessing: false, lastMessageAt: Date.now() }
    },
    onSendMessage: () => {},
    onRespondToPermission: async () => {},
    onRespondToCredential: async () => {},
    onRespondToQuestion: async () => {},
    onGetEditPopoverPendingQuestion: async () => null,
  }),
}))

const { cleanup, render, screen } = await import('@testing-library/react')
const { EditPopover, getEditConfig, getProjectSkillEditConfig, EDIT_CONTEXT_KEYS } = await import('@/components/ui/EditPopover')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')

beforeEach(() => {
  cleanup()
  capturedCreatePopoverSession = null
  createPopoverSessionError = null
  createdEditPopoverSessions.length = 0
  getDefaultStore().set(committedSpaceKindAtom, null)
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(committedSpaceKindAtom, null)
})

function withI18n(node: ReactNode) {
  return createElement(I18nextProvider, { i18n }, node)
}

function renderPopover(props: { context: unknown } & Record<string, unknown>) {
  render(withI18n(createElement(EditPopover, {
    trigger: createElement('button', { type: 'button' }, 'Edit'),
    inlineExecution: true,
    ...props,
  } as never)))
}

const PLAIN_CONTEXT: { label: string; filePath: string; enterpriseProjectId?: string } = { label: 'Permission Settings', filePath: '/tmp/ws-1/permissions.json' }
const PROJECT_SKILL_CONFIG = () =>
  getProjectSkillEditConfig('instructions', '/Users/dev/Projects/p1/skills/sales-playbook', 'prj_11111111-1111-4111-8111-111111111111')

describe('EditPopover project-skill C6 exception (POO-253 v2)', () => {
  it('getProjectSkillEditConfig is the ONLY enterpriseProjectId carrier and pins fast+mini+inline', () => {
    const config = PROJECT_SKILL_CONFIG()
    expect(config.context.enterpriseProjectId).toBe('prj_11111111-1111-4111-8111-111111111111')
    expect(config.context.filePath).toBe('/Users/dev/Projects/p1/skills/sales-playbook/SKILL.md')
    expect(config.model).toBe('fast')
    expect(config.systemPromptPreset).toBe('mini')
    expect(config.inlineExecution).toBe(true)
    // The agent context forbids skill_validate (project skills are outside the
    // personal skills root) and asks for a frontmatter re-read instead.
    expect(config.context.context).toContain('machine-local working copy')
    expect(config.context.context).not.toContain('call skill_validate')
    expect(config.context.context).toContain('frontmatter is intact')
  })

  it('ONLY carrier, proven: EVERY other getEditConfig key leaves enterpriseProjectId unset (R2-18)', () => {
    // Iterate the real registry instead of asserting a test-local constant —
    // a new context added to EDIT_CONFIGS tomorrow fails here if it ever sets
    // the exemption field (the C6 exception stays narrow by construction).
    expect(EDIT_CONTEXT_KEYS.length).toBeGreaterThan(10)
    for (const key of EDIT_CONTEXT_KEYS) {
      const config = getEditConfig(key, '/tmp/ws-1')
      expect(config.context.enterpriseProjectId).toBeUndefined()
    }
  })

  it('enterprise + NORMAL context: hard-disabled as before (inert trigger) and creation refuses before the context entry', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'enterprise')
    renderPopover({ context: PLAIN_CONTEXT })

    expect(document.querySelector('[data-edit-popover-blocked="enterprise"]')).not.toBeNull()
    expect(screen.getByTestId('tooltip-content').textContent).toBe(i18n.t('editPopover.enterpriseUnsupported'))
    expect(document.querySelector('[data-testid="popover-trigger"]')).toBeNull()

    expect(capturedCreatePopoverSession).not.toBeNull()
    await capturedCreatePopoverSession!().catch((error: Error) => { createPopoverSessionError = error })
    expect(createPopoverSessionError!.message).toContain('enterprise')
    expect(createdEditPopoverSessions).toHaveLength(0)
  })

  it('enterprise + PROJECT-SKILL context: NOT blocked, and the created session binds projectId', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'enterprise')
    renderPopover({ ...PROJECT_SKILL_CONFIG() })

    // The blocked affordance is absent — the trigger rides the real PopoverTrigger.
    expect(document.querySelector('[data-edit-popover-blocked="enterprise"]')).toBeNull()
    expect(document.querySelector('[data-testid="popover-trigger"]')).not.toBeNull()

    // Session creation succeeds and binds the project (C6 narrow exception).
    expect(capturedCreatePopoverSession).not.toBeNull()
    const sessionId = await capturedCreatePopoverSession!()
    expect(sessionId).toBe('popover-session-1')
    expect(createdEditPopoverSessions).toHaveLength(1)
    expect(createdEditPopoverSessions[0]!.workspaceId).toBe('ws-1')
    expect(createdEditPopoverSessions[0]!.options).toMatchObject({
      projectId: 'prj_11111111-1111-4111-8111-111111111111',
      model: 'fast',
      systemPromptPreset: 'mini',
      hidden: true,
    })
    expect(typeof createdEditPopoverSessions[0]!.options.popoverOwner).toBe('string')
  })

  it('enterprise + PROJECT-SKILL metadata context: same exemption for the frontmatter pencil', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'enterprise')
    const config = getProjectSkillEditConfig('metadata', '/Users/dev/Projects/p1/skills/sales-playbook', 'prj_11111111-1111-4111-8111-111111111111')
    renderPopover({ ...config })

    expect(document.querySelector('[data-edit-popover-blocked="enterprise"]')).toBeNull()
    const sessionId = await capturedCreatePopoverSession!()
    expect(sessionId).toBe('popover-session-1')
    expect(createdEditPopoverSessions[0]!.options.projectId).toBe('prj_11111111-1111-4111-8111-111111111111')
  })

  it('personal committed space (POO-269 D9) + NORMAL context: hard-disabled with the project-session reason', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'personal')
    renderPopover({ context: PLAIN_CONTEXT })

    expect(document.querySelector('[data-edit-popover-blocked="personal"]')).not.toBeNull()
    expect(screen.getByTestId('tooltip-content').textContent).toBe(i18n.t('editPopover.projectSessionUnsupported'))
    expect(document.querySelector('[data-testid="popover-trigger"]')).toBeNull()

    await capturedCreatePopoverSession!().catch((error: Error) => { createPopoverSessionError = error })
    expect(createPopoverSessionError!.message).toContain('personal')
    expect(createdEditPopoverSessions).toHaveLength(0)
  })

  it('personal committed space + PROJECT-SKILL context: the narrow exception still applies (binds projectId)', async () => {
    getDefaultStore().set(committedSpaceKindAtom, 'personal')
    renderPopover({ ...PROJECT_SKILL_CONFIG() })

    expect(document.querySelector('[data-edit-popover-blocked="personal"]')).toBeNull()
    expect(document.querySelector('[data-testid="popover-trigger"]')).not.toBeNull()

    const sessionId = await capturedCreatePopoverSession!()
    expect(sessionId).toBe('popover-session-1')
    expect(createdEditPopoverSessions).toHaveLength(1)
    expect(createdEditPopoverSessions[0]!.options.projectId).toBe('prj_11111111-1111-4111-8111-111111111111')
  })
})
