/**
 * POO-468 — the reminder decision point (main process).
 *
 * The product rule (spec Q2C / N5-B / Q9B): a reminder's TIMING is 「有没有在
 * 看那个对话」 —
 * - watching THAT conversation  → nothing at all (the event is in front of you);
 * - not watching, Polo focused  → in-app 轻提示 via `notification:nudge`, but
 *   ONLY for 等你处理／没跑成 — 做完了 just updates the badge (which the
 *   SessionManager's own aggregate hook already did);
 * - not watching, no focused
 *   window (incl. all closed — macOS keeps running) → system notification.
 *
 * The session layer reports the FACT (`onReminderEvent` runtime hook: what
 * happened, whether it was being viewed); this module owns the decision and
 * the copy (Q9B: title = project name, body = what happened). The master
 * switch (设置「桌面通知」) gates BOTH channels (Q10A: no new toggles).
 *
 * POO-468 review M1: this decision path covers LOCAL sessions. A remote
 * workspace's (Connect remote) sessions run on the remote server, whose
 * `onReminderEvent` hook is the default no-op — their reminders keep the
 * pre-468 RENDERER path instead (useNotifications' fallback, armed only for
 * remote workspaces). The two paths can never double-fire: a session is
 * either local (this decider, renderer fallback disarmed) or remote (no
 * hook fact at all, renderer fallback armed).
 *
 * Project names do not exist in the main process — the renderer registers a
 * sessionId → {projectName, sessionName} map over
 * `sessions:registerDisplayNames` (in-memory; survives window close). A
 * session the registry never saw falls back to its session name.
 */

import { BrowserWindow } from 'electron'
import { mainLog } from './logger'
import { RPC_CHANNELS } from '../shared/types'
import { getNotificationsEnabled } from '@polo-ai/shared/config/storage'
import { isAnyWindowFocused, showNotification, getNotificationEventSink, getNotificationClientResolver } from './notifications'
import { i18n } from '@polo-ai/shared/i18n'
import type { SessionReminderEvent, ProjectAutomationNotificationEvent } from '@polo-ai/server-core/sessions'
import type { NotificationNudgePayload, SessionDisplayNameRegistry } from '@polo-ai/shared/protocol'

/** Memory only: the renderer's display-name registry (never persisted; the
 *  next metadata push re-populates it). Window close does NOT clear it — the
 *  reminder must still be titled after every window is gone. */
let displayNames: SessionDisplayNameRegistry = {}

/** Upper bound so a runaway renderer push cannot balloon main-process memory
 *  (a registry entry is ~100 bytes; 5000 sessions is already absurd). */
const DISPLAY_NAME_REGISTRY_CAP = 5000

/** POO-468: renderer → main display-name registry. Review m2 — MERGE, not
 *  replace: a push updates the entries it carries (retaining the last-known
 *  projectName when the push cannot resolve one — the project tab just
 *  closed and the title must not degrade to the conversation name), keeps
 *  entries it does NOT carry (another window's sessions, transient states),
 *  and drops a row only on an explicit tombstone (the session was deleted). */
export function setSessionDisplayNames(registry: SessionDisplayNameRegistry): void {
  if (!registry || typeof registry !== 'object') return
  const entries = Object.entries(registry)
    .filter(([sessionId, value]) => typeof sessionId === 'string' && sessionId.length > 0 && !!value && typeof value === 'object')
    .slice(0, DISPLAY_NAME_REGISTRY_CAP)
  const next: SessionDisplayNameRegistry = { ...displayNames }
  for (const [sessionId, value] of entries) {
    if (value.deleted === true) {
      delete next[sessionId]
      continue
    }
    const previous = next[sessionId]
    next[sessionId] = {
      projectName: typeof value.projectName === 'string' && value.projectName.length > 0
        ? value.projectName
        // Retain the last-known project name (review m2).
        : previous?.projectName,
      sessionName: typeof value.sessionName === 'string' && value.sessionName.length > 0 ? value.sessionName : undefined,
    }
  }
  displayNames = next
}

/** Test seam: reset the in-memory registry. */
export function resetSessionDisplayNamesForTest(): void {
  displayNames = {}
}

/** Q9B title: project name (registry) → session name → generic fallback. */
function resolveTitle(event: SessionReminderEvent): string {
  const registered = displayNames[event.sessionId]
  return registered?.projectName
    ?? event.sessionName
    ?? registered?.sessionName
    ?? i18n.t('chat.newConversationTitle')
}

/** Q9B body: 「做完了：…」/「没跑成：…」/「等你授权：…」/「有个问题：…」/
 *  「等你登录：…」 — what happened, in the UI language. An empty summary
 *  (e.g. a failed turn with no error row) degrades to the plain verb. */
function resolveBody(event: SessionReminderEvent): string {
  const summary = event.summary || event.sessionName || ''
  switch (event.kind) {
    case 'done':
      return summary
        ? i18n.t('notifications.reminder.done', { summary })
        : i18n.t('notifications.reminder.donePlain')
    case 'failed':
      return summary
        ? i18n.t('notifications.reminder.failed', { summary })
        : i18n.t('notifications.reminder.failedPlain')
    case 'permission':
      return summary
        ? i18n.t('notifications.reminder.permission', { summary })
        : i18n.t('notifications.reminder.permissionPlain')
    case 'question':
      return summary
        ? i18n.t('notifications.reminder.question', { summary })
        : i18n.t('notifications.reminder.questionPlain')
    case 'credential':
      return summary
        ? i18n.t('notifications.reminder.credential', { summary })
        : i18n.t('notifications.reminder.credentialPlain')
  }
}

/**
 * The decision (see the header comment). Review n3 — accuracy: this function
 * itself runs synchronously, but the host reaches it through a dynamic
 * import (index.ts), whose rejection is caught there; the session layer
 * wraps the hook call in its own try/catch. So no path here can break turn
 * settlement or card delivery — but the FIRST reminder after startup is
 * dispatched asynchronously, and a throw inside this function surfaces as a
 * rejected import promise, not a synchronous error.
 */
export function decideReminder(event: SessionReminderEvent): void {
  // Review m1: a headless runtime (POO_AI_HEADLESS) has no GUI — no system
  // notifications and no nudge targets (same guard as
  // recreateMainWindowFromSavedState in index.ts).
  if (process.env.POLO_AI_HEADLESS) return
  // The master switch gates BOTH channels (questions.md assumption 5).
  if (!getNotificationsEnabled()) return
  // Q2C: watching that conversation → nothing at all. (补充二: once the user
  // looks away, the needs row stays and the bell turns red — 467's aggregate.)
  if (event.isViewing) return

  const title = resolveTitle(event)
  const body = resolveBody(event)

  // No Polo window focused (or every window closed — macOS keeps running):
  // the system notification is the only channel left. Q8A: no buttons, no
  // inline reply; the click routes to session + message (NAVIGATE).
  if (!isAnyWindowFocused()) {
    showNotification(title, body, event.workspaceId, event.sessionId, event.messageId)
    return
  }

  // N5-B: a focused Polo only nudges for 等你处理／没跑成 — 做完了 just
  // updates the badge (already done by the session layer's aggregate hook).
  if (event.kind === 'done') return

  const payload: NotificationNudgePayload = {
    sessionId: event.sessionId,
    messageId: event.messageId,
    kind: event.kind === 'failed' ? 'failed' : 'needs',
    title,
    body,
    // Context for the toast's second line (「项目 · 对话」): the renderer's
    // session metadata may not hold this session yet.
    sessionName: event.sessionName,
  }

  const sink = getNotificationEventSink()
  if (!sink) return

  // Target the FOCUSED window's client (the user is in Polo — that is the
  // window the nudge is for), same single-client preference as the
  // notification click route. Without a resolvable client (multi-window
  // setups, headless clients) fall back to an all-clients broadcast: a
  // duplicated nudge on a non-focused window is noise, a MISSING nudge is a
  // lost reminder.
  const focused = BrowserWindow.getFocusedWindow()
  const clientId = focused && !focused.isDestroyed() && !focused.webContents.isDestroyed()
    ? getNotificationClientResolver()?.(focused.webContents.id)
    : undefined
  if (clientId) {
    sink(RPC_CHANNELS.notification.NUDGE, { to: 'client', clientId }, payload)
  } else {
    sink(RPC_CHANNELS.notification.NUDGE, { to: 'all' }, payload)
  }
  mainLog.info('Reminder nudge pushed:', { sessionId: event.sessionId, kind: payload.kind })
}

/** Q9B-for-automations (POO-499): the title names the TASK — 「自动任务：
 *  {{name}}」. Automation events don't ride the sessionId→projectName
 *  registry (their sessions are hidden and pre-run failures have none); the
 *  task name travels on the event itself. */
function resolveAutomationTitle(event: ProjectAutomationNotificationEvent): string {
  return i18n.t('notifications.automation.title', { name: event.automationName })
}

/** Body per kind: 「没跑成：{{人话原因}}」 / the consecutive-failures pause
 *  sentence / C1-A's 「9:00 那次电脑没开机，13:05 补做」 / POO-504 C3's
 *  「等你处理：这次运行停在需要你确认的一步」. An empty reason
 *  degrades to the plain verb (same posture as resolveBody). */
function resolveAutomationBody(event: ProjectAutomationNotificationEvent): string {
  switch (event.kind) {
    case 'runFailed':
      return event.reason
        ? i18n.t('notifications.automation.failed', { summary: event.reason })
        : i18n.t('notifications.automation.failedPlain')
    case 'paused':
      return i18n.t('notifications.automation.paused')
    case 'makeup':
      return i18n.t('notifications.automation.makeup', {
        missedTime: event.missedTime ?? '',
        makeupTime: event.makeupTime ?? '',
      })
    case 'waiting':
      return i18n.t('notifications.automation.waiting')
  }
}

/**
 * POO-499 — the automation branch of the reminder decision. Same posture as
 * `decideReminder`, simplified: the run sessions are hidden (never on
 * screen), so there is no isViewing gate — the focus rule alone picks the
 * channel:
 * - no focused window → system notification (click routes to the run session
 *   when one exists, else just focuses Polo);
 * - focused → the in-app nudge, for the 没跑成 classes (final failure /
 *   auto-pause) AND the POO-504 C3 「等你处理」 waiting class (the run is
 *   holding on the user's confirmation — same 等你处理 posture as a session
 *   permission card, so it nudges). A makeup START is informational (C1-A) —
 *   做完了-adjacent, so a focused Polo stays silent (N5-B rule reused
 *   verbatim).
 * The master switch and the headless guard gate everything, same as above.
 */
export function decideAutomationEvent(event: ProjectAutomationNotificationEvent): void {
  if (process.env.POLO_AI_HEADLESS) return
  if (!getNotificationsEnabled()) return

  const title = resolveAutomationTitle(event)
  const body = resolveAutomationBody(event)

  if (!isAnyWindowFocused()) {
    showNotification(title, body, event.workspaceId ?? '', event.sessionId ?? '')
    return
  }

  if (event.kind === 'makeup') return

  const payload: NotificationNudgePayload = {
    sessionId: event.sessionId ?? '',
    // POO-504 C3: waiting is a 等你处理 fact (the run holds for the user),
    // not a failure — the nudge wears the needs accent like a session
    // permission card would.
    kind: event.kind === 'waiting' ? 'needs' : 'failed',
    title,
    body,
    automationId: event.automationId,
  }

  const sink = getNotificationEventSink()
  if (!sink) return

  const focused = BrowserWindow.getFocusedWindow()
  const clientId = focused && !focused.isDestroyed() && !focused.webContents.isDestroyed()
    ? getNotificationClientResolver()?.(focused.webContents.id)
    : undefined
  if (clientId) {
    sink(RPC_CHANNELS.notification.NUDGE, { to: 'client', clientId }, payload)
  } else {
    sink(RPC_CHANNELS.notification.NUDGE, { to: 'all' }, payload)
  }
  mainLog.info('Automation nudge pushed:', { automationId: event.automationId, kind: event.kind })
}
