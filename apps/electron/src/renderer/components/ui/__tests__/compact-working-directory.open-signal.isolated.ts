import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-618 P1-4 — the compact working-directory drawer opens through the SAME
 * controlled open signal as the desktop badge (an increment that differs from
 * the last seen value opens ONCE). This is the compact twin of the generic
 * `@` menu's 「设置工作目录后可搜文件」 row: without the signal the row was a
 * dead click in compact mode — the drawer only answered the badge tap.
 *
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/components/ui/__tests__/compact-working-directory.open-signal.isolated.ts`
 */

GlobalRegistrator.register()
setupI18n()

// The drawer's directory browser pulls Electron dialogs — out of scope here.
mock.module('@/components/ServerDirectoryBrowser', () => ({
  ServerDirectoryBrowser: () => null,
}))

const { cleanup, fireEvent, render, screen, act } = await import('@testing-library/react')
const { TooltipProvider } = await import('@polo-ai/ui')
const { createElement } = React
const { CompactWorkingDirectorySelector } = await import('../CompactWorkingDirectorySelector')

function Harness({ openSignal }: { openSignal: number }) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(TooltipProvider, null,
      createElement(CompactWorkingDirectorySelector, {
        workingDirectory: undefined,
        onWorkingDirectoryChange: () => {},
        isEmptySession: false,
        openSignal,
      }),
    ),
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  // The working-directory state hook chain reads transport/home-dir state
  // through electronAPI — no-op stand-ins, out of scope for this suite.
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getHomeDir: async () => '/home/tester',
      getGitBranch: async () => null,
      getTransportConnectionState: async () => 'connected',
      onTransportConnectionStateChanged: () => () => {},
      isChannelAvailable: () => false,
      openFolderDialog: async () => null,
    },
  })
})

afterEach(cleanup)

/** Drawer open ⇔ the drawer-only 「Choose a folder」 action row is in the DOM
 * (the badge/tooltip never renders it). */
function drawerOpen(): boolean {
  const chooseLabel = i18n.t('chat.chooseFolder') as string
  return Array.from(document.querySelectorAll('button'))
    .some((button) => button.textContent?.includes(chooseLabel))
}

describe('CompactWorkingDirectorySelector openSignal (POO-618 P1-4)', () => {
  it('an increment of openSignal opens the drawer exactly once', async () => {
    const view = render(createElement(Harness, { openSignal: 0 }))
    expect(drawerOpen()).toBe(false)

    // The `@` start face raises the signal (composer host) → the drawer opens.
    await act(async () => { view.rerender(createElement(Harness, { openSignal: 1 })) })
    expect(drawerOpen()).toBe(true)

    // Re-render with the SAME value: no flip, no re-open churn.
    await act(async () => { view.rerender(createElement(Harness, { openSignal: 1 })) })
    expect(drawerOpen()).toBe(true)
  })

  it('the badge tap still toggles the drawer on top of the signal path', async () => {
    const view = render(createElement(Harness, { openSignal: 0 }))
    // The collapsed badge carries its label as aria-label only.
    const badgeLabel = i18n.t('chat.chooseWorkingDirectory') as string
    const badge = document.querySelector(`button[aria-label="${badgeLabel}"]`) as HTMLElement | null
    expect(badge).not.toBeNull()
    fireEvent.click(badge!)
    expect(drawerOpen()).toBe(true)
    // Same signal value again → the manual open is untouched (no forced
    // re-open/flip from a stale signal).
    await act(async () => { view.rerender(createElement(Harness, { openSignal: 0 })) })
    expect(drawerOpen()).toBe(true)
  })

  // NOTE: the「手动关闭后再增量重开」leg is NOT asserted here — happy-dom has
  // no CSS animation engine, Radix Presence never completes the drawer's
  // close, and the content stays mounted (the same probed limitation recorded
  // in FreeFormInput.composer-plus.isolated.ts's N2 note). The last-seen-ref
  // semantics are covered by the same-value no-op above; the re-open leg is a
  // device-side check.
})
