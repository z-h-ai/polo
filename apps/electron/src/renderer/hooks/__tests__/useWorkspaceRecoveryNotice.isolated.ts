/**
 * POO-579 U2 (WSID-05) — the pull-based workspace-reset notice hook.
 *
 * POO-579 review round 2: the pull is exactly-once Main-side, so the hook
 * must not drop its own result. These tests pin the two delivery hazards:
 * - React 18 StrictMode (dev) runs the effect mount→cleanup→mount; the
 *   FIRST invoke drains the parked notice, and its `.then` must still fire
 *   the toast (the old `canceled` flag discarded it — the toast was lost);
 * - an unmount/remount must not double-toast (the second pull gets null).
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode, StrictMode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { WorkspacesRecoveryNotice } from '@polo-ai/shared/protocol'

// Runs in its OWN bun process (isolated suite).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

// ── Seams ────────────────────────────────────────────────────────────────────
/** The parked notice served by the mock main process; null once drained. */
let parkedNotice: WorkspacesRecoveryNotice | null = null
let takeCallCount = 0

function takeWorkspacesRecoveryNotice(): Promise<WorkspacesRecoveryNotice | null> {
  takeCallCount++
  const notice = parkedNotice
  parkedNotice = null
  return Promise.resolve(notice)
}

;(window as unknown as { electronAPI: unknown }).electronAPI = {
  takeWorkspacesRecoveryNotice,
}

interface ToastCall {
  message: string
  duration?: number
}
const toastCalls: ToastCall[] = []
mock.module('sonner', () => ({
  toast: {
    info: (message: string, options?: ToastCall) => { toastCalls.push({ message, ...options }) },
    success: () => {},
    error: () => {},
    dismiss: () => {},
  },
}))

// ── Harness ──────────────────────────────────────────────────────────────────
const { render, cleanup } = await import('@testing-library/react')
const { useWorkspaceRecoveryNotice } =
  await import('../useWorkspaceRecoveryNotice') as typeof import('../useWorkspaceRecoveryNotice')

function Harness(): ReactNode {
  useWorkspaceRecoveryNotice()
  return createElement('div', { 'data-testid': 'probe' })
}

function renderHarness(strictMode: boolean) {
  const tree = createElement(I18nextProvider, { i18n }, createElement(Harness))
  return render(strictMode ? createElement(StrictMode, null, tree) : tree)
}

const RESET_TOAST_ZH = '工作区配置读不出来，Polo 新建了一个工作区。原来的会话数据还在原来的位置，没有被删除。'

beforeEach(() => {
  toastCalls.length = 0
  parkedNotice = null
  takeCallCount = 0
})

afterEach(cleanup)

describe('useWorkspaceRecoveryNotice (POO-579 review 2 + review round 2)', () => {
  it('pulls once on mount and toasts the「工作区已重置」notice for source=created', async () => {
    parkedNotice = { source: 'created' }
    renderHarness(false)
    // Flush the pull promise.
    await Promise.resolve()
    await Promise.resolve()
    expect(takeCallCount).toBe(1)
    expect(toastCalls).toHaveLength(1)
    expect(toastCalls[0]!.message).toBe(RESET_TOAST_ZH)
    expect(toastCalls[0]!.duration).toBe(10_000)
  })

  it('review round 2: StrictMode double-invocation does NOT drop the toast', async () => {
    parkedNotice = { source: 'created' }
    // React 18 StrictMode: effect runs mount→cleanup→mount. The first pull
    // drains the notice; the discarded-then regression swallowed its result
    // and the toast never appeared.
    renderHarness(true)
    await Promise.resolve()
    await Promise.resolve()
    // The ref guard keeps it to exactly one pull.
    expect(takeCallCount).toBe(1)
    expect(toastCalls).toHaveLength(1)
    expect(toastCalls[0]!.message).toBe(RESET_TOAST_ZH)
  })

  it('stays silent when nothing is parked (null pull)', async () => {
    parkedNotice = null
    renderHarness(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(takeCallCount).toBe(1)
    expect(toastCalls).toHaveLength(0)
  })

  it('stays silent for silent recoveries (backup / anchors / unique)', async () => {
    for (const source of ['recovered_backup', 'claimed_anchors', 'claimed_unique'] as const) {
      parkedNotice = { source }
      renderHarness(false)
      await Promise.resolve()
      await Promise.resolve()
      expect(toastCalls).toHaveLength(0)
      cleanup()
    }
  })

  it('an unmount/remount does not double-toast (the second pull gets null)', async () => {
    parkedNotice = { source: 'created' }
    const first = renderHarness(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(toastCalls).toHaveLength(1)
    first.unmount()

    // Remount AFTER the notice was drained — nothing new to tell.
    parkedNotice = null
    renderHarness(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(takeCallCount).toBe(2)
    expect(toastCalls).toHaveLength(1)
  })
})
