/**
 * POO-469 — quit confirmation while sessions are still running.
 *
 * Mocks the electron boundary and covers: no tasks → quit passes through
 * untouched; tasks running → the quit event is prevented and the localized
 * dialog presents the running count; cancel keeps the app alive without
 * quitting; confirm sets the one-shot flag and re-enters quit (the re-entered
 * before-quit is NOT gated again); update installs are never gated; repeated
 * quit requests while the dialog is open never stack a second dialog; the
 * one-shot flag resets when the guarded cleanup chain keeps the app alive.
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
  showQuitConfirmDialog,
  QuitConfirmPromptCoordinator,
} = await import('../quit-confirm')

function makeDeps(overrides: Partial<{
  runningCount: number
  updating: boolean
}> = {}) {
  const calls = {
    preventQuit: 0,
    quitNow: 0,
  }
  const deps = {
    getRunningSessionCount: () => overrides.runningCount ?? 0,
    isUpdateInProgress: () => overrides.updating ?? false,
    preventQuit: () => { calls.preventQuit += 1 },
    quitNow: () => { calls.quitNow += 1 },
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
    expect(calls.quitNow).toBe(0)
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

  it('resetQuitConfirmation re-arms the gate after a cancelled cleanup chain', async () => {
    const { deps } = makeDeps({ runningCount: 1 })
    nextDialogResponse = 0
    expect(interceptQuitForRunningSessions(deps)).toBe(true)
    await Bun.sleep(0)
    expect(isQuitConfirmed()).toBe(true)

    // Simulates the quit-cancel 'continue' path: cleanup failed, app stays alive.
    resetQuitConfirmation()

    const next = makeDeps({ runningCount: 1 })
    expect(interceptQuitForRunningSessions(next.deps)).toBe(true)
    expect(dialogCalls).toHaveLength(2)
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

  it('resolves response 1 (Escape/close) to cancel', async () => {
    nextDialogResponse = 1
    expect(await showQuitConfirmDialog(4)).toBe('cancel')
  })
})
