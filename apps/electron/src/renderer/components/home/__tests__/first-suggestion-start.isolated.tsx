import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { FirstRunSuggestion } from '@polo-ai/shared/config/first-run'

/**
 * POO-516 V16 — the suggestion card 「开始」 button: creates a session with
 * projectId + sends the suggestion text as the first message.
 */
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const createSession = jest.fn(async (_ws: string, opts?: { projectId?: string }) => ({
  id: 'sess-from-suggestion',
  projectId: opts?.projectId,
}))
const sendMessage = jest.fn(async (_sid: string, _msg: string) => {})
const dismissFirstRunSuggestion = jest.fn(async (_id: string) => [])
const getFirstRunSuggestions = jest.fn(async () => [
  { id: 'sug-1', text: '帮我看一下部署清单', projectId: 'proj-a' },
  { id: 'sug-2', text: '整理周报要点' },
])
const getUserNoteEntries = jest.fn(async () => [])

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    createSession: (...args: unknown[]) => createSession(...(args as [string])),
    sendMessage: (...args: unknown[]) => sendMessage(...(args as [string, string])),
    dismissFirstRunSuggestion: (...args: unknown[]) => dismissFirstRunSuggestion(...(args as [string])),
    getFirstRunSuggestions: (...args: unknown[]) => getFirstRunSuggestions(...(args as [])),
    getUserNoteEntries: (...args: unknown[]) => getUserNoteEntries(...(args as [])),
    getSetupEntry: async () => ({}),
    shouldShowFirstRunSetup: async () => false,
    dismissFirstRunSetup: async () => {},
  },
})

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const fcModule = (await import('../FirstSuggestionsCard')) as {
  FirstSuggestionsCard: React.FC<{ onDismissed?: () => void; onStart?: (s: FirstRunSuggestion) => Promise<void> }>
}
const FirstSuggestionsCard = fcModule.FirstSuggestionsCard

let startCalls: Array<{ text: string; projectId?: string }> = []

function tree(): ReactElement {
  return createElement(I18nextProvider, { i18n }, createElement(FirstSuggestionsCard as React.FC<{ onDismissed?: () => void; onStart?: (s: FirstRunSuggestion) => Promise<void> }>, {
    onStart: async (s: FirstRunSuggestion) => {
      startCalls.push({ text: s.text, projectId: s.projectId })
      // The real wiring: createSession + sendMessage
      await createSession('ws-1', { ...(s.projectId !== undefined ? { projectId: s.projectId } : {}) })
      await sendMessage('sess-from-suggestion', s.text)
    },
  })) as ReactElement
}

beforeEach(async (): Promise<void> => {
  startCalls = []
  createSession.mockClear()
  sendMessage.mockClear()
  dismissFirstRunSuggestion.mockClear()
  getFirstRunSuggestions.mockClear()
  getFirstRunSuggestions.mockImplementation(async () => [
    { id: 'sug-1', text: '帮我看一下部署清单', projectId: 'proj-a' },
    { id: 'sug-2', text: '整理周报要点' },
  ])
  await i18n.changeLanguage('zh-Hans')
})

afterEach(cleanup)

describe('POO-516 V16 suggestion card 「开始」 wiring', () => {
  it('suggestion with projectId → createSession receives projectId + sendMessage sends text', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-suggestions-card')).toBeTruthy())
    // Click the first suggestion (has projectId: 'proj-a').
    fireEvent.click(screen.getByText('帮我看一下部署清单'))
    await waitFor(() => {
      expect(startCalls).toEqual([{ text: '帮我看一下部署清单', projectId: 'proj-a' }])
      expect(createSession).toHaveBeenCalledWith('ws-1', { projectId: 'proj-a' })
      expect(sendMessage).toHaveBeenCalledWith('sess-from-suggestion', '帮我看一下部署清单')
    })
    // The clicked suggestion is dismissed (SETUP-04: 点过的不再出).
    expect(dismissFirstRunSuggestion).toHaveBeenCalledWith('sug-1')
  })

  it('R2 P2: a FAILED start does NOT dismiss the entry — the card stays actionable', async () => {
    createSession.mockImplementation(async () => { throw new Error('PROJECT_CONTEXT_REQUIRED') })
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-suggestions-card')).toBeTruthy())
    fireEvent.click(screen.getByText('帮我看一下部署清单'))
    await waitFor(() => expect(createSession).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 60))
    // The entry survives (no dismiss call) and the card is visible again.
    expect(dismissFirstRunSuggestion).not.toHaveBeenCalled()
    expect(screen.getByTestId('first-suggestions-card')).toBeTruthy()
    createSession.mockImplementation(async (_ws: string, opts?: { projectId?: string }) => ({
      id: 'sess-from-suggestion',
      projectId: opts?.projectId,
    }))
  })

  it('suggestion WITHOUT projectId → createSession called without projectId', async () => {
    getFirstRunSuggestions.mockImplementation(async () => [
      { id: 'sug-2', text: '整理周报要点' },
    ])
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-suggestions-card')).toBeTruthy())
    fireEvent.click(screen.getByText('整理周报要点'))
    await waitFor(() => {
      expect(startCalls).toEqual([{ text: '整理周报要点' }])
      expect(createSession).toHaveBeenCalledWith('ws-1', {})
    })
  })
})
