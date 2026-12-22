import { BrowserWindow, dialog, type MessageBoxOptions } from 'electron'
import { i18n } from '@polo-ai/shared/i18n'

/**
 * POO-469 — quit confirmation while sessions are still running.
 *
 * Product rule (Q4A): quitting the app with tasks still running must first
 * show a localized confirmation listing the running count (cross-project —
 * `getActiveSessionsInfo()` is workspace-wide); only a confirmed quit stops
 * the tasks. With nothing running the quit proceeds untouched. Every quit
 * path (⌘Q, menu quit, Windows/Linux last-window close, update install aside)
 * funnels through before-quit, so one gate covers them all.
 *
 * The presentation mirrors quit-cancel-dialog.ts: a single-flight coordinator
 * (repeated before-quit events while the dialog is open never stack another
 * one), owner-window fallback for the system message box, and Escape/close
 * resolving to the cancel button.
 */

export type QuitConfirmAction = 'quit-and-stop' | 'cancel'

export interface QuitConfirmPromptHost {
  showPrompt(runningCount: number): Promise<QuitConfirmAction>
}

/**
 * Single-flight presentation for the quit-confirmation dialog. While a
 * dialog is open, repeated quit requests must NOT stack another one: the
 * open dialog stays the single decision surface. The active slot clears
 * once the user answers, so the next real quit can present again.
 */
export class QuitConfirmPromptCoordinator {
  private activePrompt?: Promise<QuitConfirmAction>

  present(
    runningCount: number,
    host: QuitConfirmPromptHost,
  ): Promise<QuitConfirmAction> | undefined {
    if (this.activePrompt) return undefined
    const promise = host.showPrompt(runningCount).finally(() => {
      if (this.activePrompt === promise) this.activePrompt = undefined
    })
    this.activePrompt = promise
    return promise
  }

  isPresenting(): boolean {
    return this.activePrompt !== undefined
  }
}

export const quitConfirmPrompts = new QuitConfirmPromptCoordinator()

/**
 * Localized system dialog explaining that tasks are still running, offering
 * "quit and stop tasks" vs "cancel". i18n is resolved inside the function
 * per the main-process convention. Escape/close land on cancelId → 'cancel':
 * the app must always stay fully interactive, never stuck half-quitting.
 */
export async function showQuitConfirmDialog(
  runningCount: number,
): Promise<QuitConfirmAction> {
  const options: MessageBoxOptions = {
    type: 'warning',
    title: i18n.t('appQuit.confirm.title'),
    message: i18n.t('appQuit.confirm.message', { count: runningCount }),
    buttons: [
      i18n.t('appQuit.confirm.quitAndStop'),
      i18n.t('common.cancel'),
    ],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  }
  const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const { response } = owner
    ? await dialog.showMessageBox(owner, options)
    : await dialog.showMessageBox(options)
  return response === 0 ? 'quit-and-stop' : 'cancel'
}

export interface QuitConfirmLogger {
  info(message: string): void
  error(message: string, error: unknown): void
}

export interface QuitConfirmRequestDeps {
  /** Cross-workspace count of sessions still processing (0 → quit freely). */
  getRunningSessionCount(): number
  /** Update installs own their quit — never gate electron-updater. */
  isUpdateInProgress(): boolean
  /** preventDefault() on the in-flight before-quit event. */
  preventQuit(): void
  /** Re-enter the quit once the user confirmed (typically app.quit()). */
  quitNow(): void
  logger: QuitConfirmLogger
}

/**
 * One-shot confirmation marker. Once the user confirmed a quit with running
 * tasks, the re-entered app.quit() fires before-quit AGAIN while the tasks
 * are still up (the cleanup chain stops them later) — this flag lets that
 * event pass without re-prompting. Reset when the guarded cleanup chain
 * decides to keep the app alive (quit-cancel 'continue'), so later quits
 * confirm again.
 */
let quitConfirmed = false

export function isQuitConfirmed(): boolean {
  return quitConfirmed
}

export function resetQuitConfirmation(): void {
  quitConfirmed = false
}

/**
 * Gate a before-quit event behind the running-tasks confirmation.
 * Returns true when the event was consumed (caller must return — the quit
 * is now owned by this flow: prevented, prompting, or already confirmed),
 * false when the quit may proceed unchanged (no tasks, update quit, or a
 * previously confirmed quit in progress).
 */
export function interceptQuitForRunningSessions(deps: QuitConfirmRequestDeps): boolean {
  if (deps.isUpdateInProgress()) return false
  if (isQuitConfirmed()) return false
  const runningCount = deps.getRunningSessionCount()
  if (runningCount <= 0) return false

  deps.preventQuit()
  const action = quitConfirmPrompts.present(runningCount, { showPrompt: showQuitConfirmDialog })
  if (!action) {
    deps.logger.info('[quit-confirm] dialog already visible; ignoring repeated quit request')
    return true
  }
  void action.then((chosen) => {
    if (chosen === 'quit-and-stop') {
      deps.logger.info(`[quit-confirm] user confirmed quit; ${runningCount} running session(s) will be stopped`)
      quitConfirmed = true
      deps.quitNow()
    } else {
      deps.logger.info('[quit-confirm] user cancelled quit; sessions keep running')
    }
  }).catch((error) => {
    deps.logger.error('[quit-confirm] confirmation dialog failed:', error)
  })
  return true
}
