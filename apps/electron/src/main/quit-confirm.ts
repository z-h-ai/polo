import { BrowserWindow, dialog, type MessageBoxOptions } from 'electron'
import { i18n } from '@polo-ai/shared/i18n'

/**
 * POO-469 — quit confirmation while sessions are still running.
 *
 * Product rule (Q4A): quitting the app with tasks still running must first
 * show a localized confirmation listing the running count (cross-project —
 * `getActiveSessionsInfo()` is workspace-wide) plus a peek at the first few
 * 「项目 · 标题」 rows (m4); only a confirmed quit stops the tasks. With
 * nothing running the quit proceeds untouched. Every quit path (⌘Q, menu
 * quit, Windows/Linux last-window close, update install aside) funnels
 * through before-quit, so one gate covers them all.
 *
 * Cancelling a quit that was triggered by closing the LAST window (B1) would
 * otherwise leave Windows/Linux with a windowless zombie: the cancel branch
 * rebuilds the main window via shouldRecreateWindowAfterQuitCancel + the
 * caller's 'activate'-style recovery, and the second-instance handler is the
 * manual backstop for anything still left windowless.
 *
 * The presentation mirrors quit-cancel-dialog.ts: a single-flight coordinator
 * (repeated before-quit events while the dialog is open never stack another
 * one), owner-window fallback for the system message box, and Escape/close
 * resolving to the cancel button.
 */

export type QuitConfirmAction = 'quit-and-stop' | 'cancel'

/** One running session for the dialog detail (m4): 「项目 · 标题」 rows. */
export interface QuitConfirmSessionEntry {
  workspaceName?: string
  title?: string
}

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

/** Detail rows are capped — the message already carries the total count; the
 * detail is a peek at what is running (m4). */
const QUIT_CONFIRM_DETAIL_MAX = 5

/**
 * 「项目 · 标题」 detail rows for the confirmation dialog (m4): the first N
 * NON-empty rows only (empty rows are dropped before the cap). A row falls
 * back to whichever name exists; entries with neither are dropped.
 */
export function buildQuitConfirmDetail(sessions: readonly QuitConfirmSessionEntry[]): string {
  return sessions
    .map(({ workspaceName, title }) => {
      if (workspaceName && title) return `${workspaceName} · ${title}`
      return workspaceName || title || ''
    })
    .filter(line => line.length > 0)
    .slice(0, QUIT_CONFIRM_DETAIL_MAX)
    .join('\n')
}

/**
 * Decision (B1): after the user cancels the running-tasks quit confirmation,
 * does the app need its main window rebuilt?
 *
 * Windows/Linux treat closing the LAST window AS a quit request
 * (window-all-closed → app.quit()); a cancelled quit there leaves ZERO
 * windows, so without a rebuild the app lingers as a headless zombie.
 * macOS keeps running windowless by design — dock click / 'activate' reopens
 * a window — so it never rebuilds here. Pure function so the branch is
 * unit-testable; the real Win/Linux close-last-window flow is E2E.
 */
export function shouldRecreateWindowAfterQuitCancel(platform: NodeJS.Platform, windowCount: number): boolean {
  return platform !== 'darwin' && windowCount === 0
}

/**
 * Localized system dialog explaining that tasks are still running, offering
 * "quit and stop tasks" vs "cancel". i18n is resolved inside the function
 * per the main-process convention. Escape/close land on cancelId → 'cancel':
 * the app must always stay fully interactive, never stuck half-quitting.
 * Enter lands on cancel too (m5: the destructive side is never the default).
 */
export async function showQuitConfirmDialog(
  runningCount: number,
  sessions: readonly QuitConfirmSessionEntry[] = [],
): Promise<QuitConfirmAction> {
  const options: MessageBoxOptions = {
    type: 'warning',
    title: i18n.t('appQuit.confirm.title'),
    message: i18n.t('appQuit.confirm.message', { count: runningCount }),
    detail: buildQuitConfirmDetail(sessions),
    buttons: [
      i18n.t('appQuit.confirm.quitAndStop'),
      i18n.t('common.cancel'),
    ],
    defaultId: 1,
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
  /** Cross-workspace running sessions (empty → quit freely). Feeds the
   * dialog count and the 「项目 · 标题」 detail rows (m4). */
  getRunningSessions(): QuitConfirmSessionEntry[]
  /** Update installs own their quit — never gate electron-updater. */
  isUpdateInProgress(): boolean
  /** preventDefault() on the in-flight before-quit event. */
  preventQuit(): void
  /** Re-enter the quit once the user confirmed (typically app.quit()). */
  quitNow(): void
  /** OS platform (B1 zero-window recovery decision). */
  platform: NodeJS.Platform
  /** Live BrowserWindow count — 0 after the last window closed. */
  getWindowCount(): number
  /** Rebuild the main window (same logic as the macOS 'activate' handler). */
  recreateMainWindow(): void
  logger: QuitConfirmLogger
}

/**
 * One-shot confirmation marker. Once the user confirmed a quit with running
 * tasks, the re-entered app.quit() fires before-quit AGAIN while the tasks
 * are still up (the cleanup chain stops them later) — this flag lets that
 * event pass without re-prompting.
 *
 * Reset timing (m1): only when the app hands control back for good — the
 * quit-cancelled dialog's「继续使用」('continue') choice and the cleanup-chain
 * failure catch. The「重试退出」('retry') path KEEPS the marker so the
 * re-entered quit never pops the confirmation a second time.
 */
let quitConfirmed = false

export function isQuitConfirmed(): boolean {
  return quitConfirmed
}

export function resetQuitConfirmation(): void {
  quitConfirmed = false
  quitAutoConfirmed = false
}

/**
 * m3 (review minor-4): macOS system shutdown/reboot fires before-quit with
 * the tasks still up — a confirmation dialog there may be unanswerable (the
 * UI is going down) and would block the OS power off. The 'shutdown' event
 * lands BEFORE that before-quit pass, so this marker lets the gate through
 * without prompting.
 *
 * Deliberately SEPARATE from `quitConfirmed` and consumed when the gate
 * reads it: the auto-confirm covers only the quit it was set for. It never
 * lingers past that read, so a later quit with running tasks (e.g. after the
 * shutdown quit was cancelled) confirms again instead of silently passing —
 * no residue on a rejected quit. The one residue path the consume-on-read
 * cannot cover — the external stop arriving while the confirmation dialog is
 * already up — is closed by the dialog's cancel branch, which wipes the
 * marker too (POO-484): cancel hands control back for good.
 */
let quitAutoConfirmed = false

export function markQuitAutoConfirmed(): void {
  quitAutoConfirmed = true
}

/** Read-and-clear the auto-confirm marker (the gate is its only consumer). */
function consumeQuitAutoConfirmed(): boolean {
  if (!quitAutoConfirmed) return false
  quitAutoConfirmed = false
  return true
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
  // m3 (review minor-4): the shutdown auto-confirm passes the gate ONCE and
  // is consumed by that read — checked before `quitConfirmed` so a stale
  // marker can never linger behind a user-confirmed quit either.
  if (consumeQuitAutoConfirmed()) return false
  if (isQuitConfirmed()) return false
  const sessions = deps.getRunningSessions()
  if (sessions.length <= 0) return false

  deps.preventQuit()
  const action = quitConfirmPrompts.present(sessions.length, { showPrompt: count => showQuitConfirmDialog(count, sessions) })
  if (!action) {
    deps.logger.info('[quit-confirm] dialog already visible; ignoring repeated quit request')
    return true
  }
  void action.then((chosen) => {
    if (chosen === 'quit-and-stop') {
      deps.logger.info(`[quit-confirm] user confirmed quit; ${sessions.length} running session(s) will be stopped`)
      quitConfirmed = true
      deps.quitNow()
    } else {
      deps.logger.info('[quit-confirm] user cancelled quit; sessions keep running')
      // POO-484 x POO-469: a SIGTERM/shutdown that landed while THIS dialog
      // was open may leave the one-shot auto-confirm marker set (the gate's
      // read-and-consume never ran for it). Cancel means "not quitting after
      // all": wipe the residue so the next quit with running tasks confirms
      // again instead of silently passing.
      quitAutoConfirmed = false
      // B1 (Q4A): the quit may have been triggered by closing the LAST window
      // (Windows/Linux window-all-closed → app.quit()) — the cancelled quit
      // then leaves ZERO windows and the app would linger as a zombie.
      // Windows/Linux rebuild ONLY in that zero-window case; macOS NEVER
      // rebuilds here (dock 'activate' reopens a window by design).
      if (shouldRecreateWindowAfterQuitCancel(deps.platform, deps.getWindowCount())) {
        deps.logger.info('[quit-confirm] zero windows after cancelled quit; recreating main window')
        deps.recreateMainWindow()
      }
    }
  }).catch((error) => {
    deps.logger.error('[quit-confirm] confirmation dialog failed:', error)
  })
  return true
}
