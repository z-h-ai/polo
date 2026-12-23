/**
 * POO-469 — quit confirmation while sessions are still running.
 *
 * Mocks the electron boundary and covers: no tasks → quit passes through
 * untouched; tasks running → the quit event is prevented and the localized
 * dialog presents the running count plus the first 「项目 · 标题」 detail rows
 * (m4, capped at 5) with Enter landing on cancel (m5); cancel keeps the app
 * alive without quitting and rebuilds the main window when the cancelled quit
 * came from the last-window close (B1 zero-window zombie); confirm sets the
 * one-shot flag and re-enters quit (the re-entered before-quit is NOT gated
 * again); update installs are never gated; macOS system shutdown bypasses the
 * prompt (m3) with the auto-confirm CONSUMED by that gate read (review
 * minor-4 — no residue: the next quit with tasks confirms again); repeated
 * quit requests while the dialog is open never stack a second dialog; the
 * one-shot flag re-arms only where the app hands control back for good
 * (quit-cancelled 「继续使用」 / cleanup-chain failure catch — m1).
 */

import { describe, it, expect, mock, beforeEach } from 'bun:test'

const dialogCalls: Array<{ options: any; ownerWindow: any }> = []
let nextDialogResponse = 0

mock.module('electron', () => ({
  app: {},
  BrowserWindow: {
    getFocusedWindow: mock(() => null),
    getAllWindows: mock(() => []),
  },
  dialog: {
    showMessageBox: mock(async (ownerOrOptions: any, maybeOptions?: any) => {
      const ownerWindow = maybeOptions ? ownerOrOptions : null
      const options = maybeOptions ?? ownerOrOptions
      dialogCalls.push({ options, ownerWindow })
      return { response: nextDialogResponse }
    }),
  },
}))

const i18nCalls: Array<{ key: string; opts?: unknown }> = []
mock.module('@polo-ai/shared/i18n', () => ({
  i18n: {
    t: (key: string, opts?: unknown) => {
      i18nCalls.push({ key, opts })
      return `localized:${key}`
    },
  },
}))

const {
  interceptQuitForRunningSessions,
  resetQuitConfirmation,
  isQuitConfirmed,
  markQuitAutoConfirmed,
  showQuitConfirmDialog,
  buildQuitConfirmDetail,
  shouldRecreateWindowAfterQuitCancel,
  QuitConfirmPromptCoordinator,
} = await import('../quit-confirm')

function makeDeps(overrides: Partial<{
  runningCount: number
  runningSessions: Array<{ workspaceName?: string; title?: string }>
  updating: boolean
  platform: NodeJS.Platform
  windowCount: number
}> = {}) {
  const calls = {
    preventQuit: 0,
    quitNow: 0,
    recreateMainWindow: 0,
  }
  const deps = {
    getRunningSessions: () => overrides.runningSessions
      ?? Array.from({ length: overrides.runningCount ?? 0 }, (_, i) => ({ workspaceName: `ws-${i}`, title: `task-${i}` })),
    isUpdateInProgress: () => overrides.updating ?? false,
    preventQuit: () => { calls.preventQuit += 1 },
    quitNow: () => { calls.quitNow += 1 },
    platform: overrides.platform ?? 'darwin',
    getWindowCount: () => overrides.windowCount ?? 1,
    recreateMainWindow: () => { calls.recreateMainWindow += 1 },
    logger: { info: () => {}, error: () => {} },
  }
  return { deps, calls }
}

beforeEach(() => {
  dialogCalls.length = 0
  i18nCalls.length = 0
  nextDialogResponse = 0
  resetQuitConfirmation()
})

describe('interceptQuitForRunningSessions', () => {
  it('lets the quit pass through untouched when nothing is running', () => {
    const { deps, calls } = makeDeps({ runningCount: 0 })

    const consumed = interceptQuitForRunningSessions(deps)

    expect(consumed).toBe(false)
    expect(calls.preventQuit).toBe(0)
    expect(dialogCalls).toHaveLength(0)
    expect(calls.quitNow).toBe(0)
  })

  it('gates the quit when sessions are running: prevented + localized dialog with the count', () => {
    const { deps, calls } = makeDeps({ runningCount: 3 })

    const consumed = interceptQuitForRunningSessions(deps)

    expect(consumed).toBe(true)
    expect(calls.preventQuit).toBe(1)
    expect(dialogCalls).toHaveLength(1)
    expect(i18nCalls.some(c => c.key === 'appQuit.confirm.title')).toBe(true)
    const message = i18nCalls.find(c => c.key === 'appQuit.confirm.message')
    expect(message?.opts).toEqual({ count: 3 })
    expect(dialogCalls[0]!.options.buttons).toEqual([
      'localized:appQuit.confirm.quitAndStop',
      'localized:common.cancel',
    ])
    // Escape/close lands on cancel — never stuck half-quitting.
    expect(dialogCalls[0]!.options.cancelId).toBe(1)
    // m5②: Enter lands on cancel too — the destructive side is never the default.
    expect(dialogCalls[0]!.options.defaultId).toBe(1)
    expect(calls.quitNow).toBe(0)
  })

  it('m4: the dialog detail lists the running sessions as 「项目 · 标题」 rows', () => {
    interceptQuitForRunningSessions(makeDeps({
      runningSessions: [
        { workspaceName: 'My Workspace', title: 'Refactor auth' },
        { workspaceName: 'Second Space', title: 'Fix the bug' },
      ],
    }).deps)

    expect(dialogCalls).toHaveLength(1)
    expect(dialogCalls[0]!.options.detail).toBe('My Workspace · Refactor auth\nSecond Space · Fix the bug')
  })

  it('m4: the detail falls back to whichever name exists and drops empty entries', () => {
    interceptQuitForRunningSessions(makeDeps({
      runningSessions: [
        { workspaceName: 'Only Workspace' },
        { title: 'Only Title' },
        {},
        { workspaceName: 'WS', title: 'T' },
      ],
    }).deps)

    expect(dialogCalls).toHaveLength(1)
    expect(dialogCalls[0]!.options.detail).toBe('Only Workspace\nOnly Title\nWS · T')
  })

  it('m4: the detail caps at the first 5 rows', () => {
    interceptQuitForRunningSessions(makeDeps({ runningCount: 9 }).deps)

    expect(dialogCalls).toHaveLength(1)
    const rows = (dialogCalls[0]!.options.detail as string).split('\n')
    expect(rows).toHaveLength(5)
    expect(rows[0]).toBe('ws-0 · task-0')
    expect(rows[4]).toBe('ws-4 · task-4')
  })

  it('cancel keeps the app alive and the next quit prompts again', async () => {
    const { deps, calls } = makeDeps({ runningCount: 2 })
    nextDialogResponse = 1

    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    await Bun.sleep(0)
    expect(calls.quitNow).toBe(0)
    expect(isQuitConfirmed()).toBe(false)

    // A fresh quit attempt presents the dialog again.
    const second = makeDeps({ runningCount: 2 })
    expect(interceptQuitForRunningSessions(second.deps)).toBe(true)
    expect(dialogCalls).toHaveLength(2)
  })

  it('B1: cancelling a last-window quit (zero windows, Win/Linux) rebuilds the main window', async () => {
    const { deps, calls } = makeDeps({ runningCount: 2, platform: 'win32', windowCount: 0 })
    nextDialogResponse = 1

    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    await Bun.sleep(0)

    expect(calls.quitNow).toBe(0)
    expect(isQuitConfirmed()).toBe(false)
    expect(calls.recreateMainWindow).toBe(1)
  })

  it('B1: cancelling with windows still open never rebuilds, whatever the platform', async () => {
    for (const platform of ['win32', 'linux', 'darwin'] as NodeJS.Platform[]) {
      const { deps, calls } = makeDeps({ runningCount: 1, platform, windowCount: 2 })
      nextDialogResponse = 1

      expect(interceptQuitForRunningSessions(deps)).toBe(true)
      await Bun.sleep(0)
      expect(calls.recreateMainWindow).toBe(0)
    }
  })

  it('B1: macOS never rebuilds on cancel — dock activate reopens the window', async () => {
    const { deps, calls } = makeDeps({ runningCount: 1, platform: 'darwin', windowCount: 0 })
    nextDialogResponse = 1

    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    await Bun.sleep(0)
    expect(calls.recreateMainWindow).toBe(0)
  })

  it('confirm re-enters quit and the re-entered before-quit is not gated again', async () => {
    const { deps, calls } = makeDeps({ runningCount: 1 })
    nextDialogResponse = 0

    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    await Bun.sleep(0)
    expect(calls.quitNow).toBe(1)
    expect(isQuitConfirmed()).toBe(true)

    // The user's app.quit() re-fires before-quit while the tasks are still up
    // (the cleanup chain stops them later) — it must pass without re-prompting.
    const reenter = makeDeps({ runningCount: 1 })
    expect(interceptQuitForRunningSessions(reenter.deps)).toBe(false)
    expect(dialogCalls).toHaveLength(1)
    expect(reenter.calls.preventQuit).toBe(0)
  })

  it('never gates an update install, even with tasks running', () => {
    const { deps, calls } = makeDeps({ runningCount: 5, updating: true })

    expect(interceptQuitForRunningSessions(deps)).toBe(false)
    expect(calls.preventQuit).toBe(0)
    expect(dialogCalls).toHaveLength(0)
  })

  it('m3: an OS-commanded shutdown bypasses the prompt entirely', () => {
    const { deps, calls } = makeDeps({ runningCount: 3 })

    // powerMonitor 'shutdown' fired before this before-quit pass.
    markQuitAutoConfirmed()

    expect(interceptQuitForRunningSessions(deps)).toBe(false)
    expect(calls.preventQuit).toBe(0)
    expect(dialogCalls).toHaveLength(0)
  })

  it('m3 review minor-4: the auto-confirm is consumed by the gate — the next quit with tasks confirms again', () => {
    // powerMonitor 'shutdown' fired, and the gate reads the marker exactly once.
    markQuitAutoConfirmed()
    const first = makeDeps({ runningCount: 3 })
    expect(interceptQuitForRunningSessions(first.deps)).toBe(false)
    expect(first.calls.preventQuit).toBe(0)
    expect(dialogCalls).toHaveLength(0)

    // The marker is gone after that read: a fresh quit with tasks still
    // running (the shutdown quit was rejected somewhere below the gate)
    // must confirm again — no residue on a rejected quit.
    const second = makeDeps({ runningCount: 3 })
    expect(interceptQuitForRunningSessions(second.deps)).toBe(true)
    expect(second.calls.preventQuit).toBe(1)
    expect(dialogCalls).toHaveLength(1)
  })

  it('POO-484: SIGTERM while the dialog is open, then the user cancels — the next quit with tasks confirms again', async () => {
    const { deps, calls } = makeDeps({ runningCount: 2 })
    nextDialogResponse = 1

    // Dialog is up. SIGTERM arrives while the user is still deciding (the
    // index.ts handler flips the external-stop auto-confirm marker). No await
    // in between: the marker is set BEFORE the cancel branch below runs.
    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    markQuitAutoConfirmed()
    await Bun.sleep(0)

    // The user answers 「取消」 — this quit is off.
    expect(calls.quitNow).toBe(0)
    expect(isQuitConfirmed()).toBe(false)

    // Cancel must wipe the auto-confirm residue too: a later quit with tasks
    // still running must present the dialog again, never silently pass.
    const next = makeDeps({ runningCount: 2 })
    expect(interceptQuitForRunningSessions(next.deps)).toBe(true)
    expect(next.calls.preventQuit).toBe(1)
    expect(dialogCalls).toHaveLength(2)
  })

  it('is single-flight: a repeated quit while the dialog is open never stacks a second dialog', async () => {
    const { deps, calls } = makeDeps({ runningCount: 2 })

    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    // ⌘Q again while the first dialog is still up.
    const repeat = makeDeps({ runningCount: 2 })
    expect(interceptQuitForRunningSessions(repeat.deps)).toBe(true)
    expect(repeat.calls.preventQuit).toBe(1)
    expect(dialogCalls).toHaveLength(1)

    nextDialogResponse = 0
    await Bun.sleep(0)
    // One user decision → one re-entered quit.
    expect(calls.quitNow).toBe(1)
    expect(repeat.calls.quitNow).toBe(0)
  })

  it('resetQuitConfirmation re-arms the gate after the app hands control back', async () => {
    const { deps } = makeDeps({ runningCount: 1 })
    nextDialogResponse = 0
    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    await Bun.sleep(0)
    expect(isQuitConfirmed()).toBe(true)

    // Simulates the m1 reset sites: the quit-cancelled dialog's「继续使用」
    // choice (wired via handleQuitCancellation's onContinue) and the
    // cleanup-chain failure catch — both mean no quit/retry is in flight.
    resetQuitConfirmation()

    const next = makeDeps({ runningCount: 1 })
    expect(interceptQuitForRunningSessions(next.deps)).toBe(true)
    expect(dialogCalls).toHaveLength(2)
  })
})

describe('shouldRecreateWindowAfterQuitCancel (B1 decision)', () => {
  it('rebuilds only on non-darwin with zero windows', () => {
    expect(shouldRecreateWindowAfterQuitCancel('win32', 0)).toBe(true)
    expect(shouldRecreateWindowAfterQuitCancel('linux', 0)).toBe(true)
    expect(shouldRecreateWindowAfterQuitCancel('darwin', 0)).toBe(false)
    expect(shouldRecreateWindowAfterQuitCancel('win32', 2)).toBe(false)
    expect(shouldRecreateWindowAfterQuitCancel('darwin', 2)).toBe(false)
  })
})

describe('buildQuitConfirmDetail (m4)', () => {
  it('joins 「项目 · 标题」 rows with newlines and caps at 5', () => {
    const sessions = Array.from({ length: 7 }, (_, i) => ({ workspaceName: `ws-${i}`, title: `t-${i}` }))
    expect(buildQuitConfirmDetail(sessions)).toBe(
      'ws-0 · t-0\nws-1 · t-1\nws-2 · t-2\nws-3 · t-3\nws-4 · t-4',
    )
  })

  it('is empty for no sessions', () => {
    expect(buildQuitConfirmDetail([])).toBe('')
  })
})

describe('QuitConfirmPromptCoordinator', () => {
  it('presents once and clears the slot after the answer', async () => {
    const coordinator = new QuitConfirmPromptCoordinator()
    let resolveFirst!: (action: 'quit-and-stop' | 'cancel') => void
    const host = mock((_count: number) =>
      new Promise<'quit-and-stop' | 'cancel'>(resolve => { resolveFirst = resolve }))

    const first = coordinator.present(2, { showPrompt: host })
    expect(coordinator.isPresenting()).toBe(true)
    expect(coordinator.present(2, { showPrompt: host })).toBeUndefined()

    resolveFirst('cancel')
    await first!
    expect(coordinator.isPresenting()).toBe(false)
    expect(host).toHaveBeenCalledTimes(1)
  })
})

describe('showQuitConfirmDialog', () => {
  it('resolves response 0 to quit-and-stop', async () => {
    nextDialogResponse = 0
    expect(await showQuitConfirmDialog(4)).toBe('quit-and-stop')
  })

  it('resolves response 1 (Escape/close/Enter) to cancel', async () => {
    nextDialogResponse = 1
    expect(await showQuitConfirmDialog(4)).toBe('cancel')
  })

  it('m5②: Enter lands on cancel (defaultId === cancelId === 1)', async () => {
    nextDialogResponse = 0
    await showQuitConfirmDialog(2, [{ workspaceName: 'ws', title: 't' }])
    expect(dialogCalls[0]!.options.defaultId).toBe(1)
    expect(dialogCalls[0]!.options.cancelId).toBe(1)
  })

  it('m4: carries the 「项目 · 标题」 detail rows', async () => {
    nextDialogResponse = 0
    await showQuitConfirmDialog(1, [{ workspaceName: 'My Workspace', title: 'Refactor auth' }])
    expect(dialogCalls[0]!.options.detail).toBe('My Workspace · Refactor auth')
  })
})
