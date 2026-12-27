import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

/**
 * POO-516 R2 P2 — the insight 交底卡's × close is PERSISTENT: close deletes
 * the insight-sourced entries (the store) AND records them in the 删掉不补
 * ledger — a remount shows NOTHING (close used to be cosmetic: the entries
 * stayed in notesByContext, so the card re-appeared on the next mount).
 */
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const deletedIds: string[] = []
const dismissedIds: string[][] = []
let store: Array<{ id: string; text: string; source: 'insight' | 'user'; updatedAt: number }> = [
  { id: 'ins-1', text: '最近在看报价单', source: 'insight', updatedAt: 2 },
  { id: 'usr-1', text: '用户自己的备注', source: 'user', updatedAt: 3 },
]

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getUserNoteEntries: async () => store,
    deleteUserNoteEntry: async (id: string) => {
      deletedIds.push(id)
      store = store.filter(e => e.id !== id)
      return store
    },
    dismissInsight: async (ids: string[]) => {
      dismissedIds.push(ids)
      return { ok: true }
    },
  },
})

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { FirstInsightCard } = await import('../FirstInsightCard')

const tree = (): ReactElement => createElement(I18nextProvider, { i18n }, createElement(FirstInsightCard as React.FC<{ onDismissed?: () => void }>))

beforeEach(async (): Promise<void> => {
  deletedIds.length = 0
  dismissedIds.length = 0
  store = [
    { id: 'ins-1', text: '最近在看报价单', source: 'insight', updatedAt: 2 },
    { id: 'usr-1', text: '用户自己的备注', source: 'user', updatedAt: 3 },
  ]
  await i18n.changeLanguage('zh-Hans')
})

afterEach(cleanup)

describe('R2 P2 交底卡 × 关闭持久', () => {
  it('close deletes the insight entries + ledgers them; a remount shows NOTHING', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-insight-card')).toBeTruthy())
    fireEvent.click(screen.getByTestId('first-insight-card-close'))
    await waitFor(() => expect(dismissedIds).toHaveLength(1))
    expect(deletedIds).toEqual(['ins-1']) // ONLY the insight entry — the user's own note stays
    expect(dismissedIds[0]).toEqual(['ins-1'])

    // Remount: the store no longer carries the insight entry → no card.
    render(tree())
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(screen.queryByTestId('first-insight-card')).toBeNull()
  })

  it('a user-authored note alone never summons the card', async () => {
    store = [{ id: 'usr-1', text: '用户自己的备注', source: 'user', updatedAt: 3 }]
    render(tree())
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(screen.queryByTestId('first-insight-card')).toBeNull()
  })
})
