import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS } from '../../shared/types'
import * as actualConfigStorage from '@polo-ai/shared/config/storage'

let clickHandler: (() => void) | null = null
// POO-468: the focused-window answer drives the reminder decision (focused →
// nudge push; none → system notification). Tests point it at a mock window.
let focusedWindow: { webContents: { id: number; isDestroyed(): boolean }; isDestroyed(): boolean } | null = null

// POO-391 U2: notifications created by showNotification, with their options —
// the sound switch manifests as `silent`.
interface CreatedNotification {
  title: string
  body: string
  silent: boolean | undefined
}
const createdNotifications: CreatedNotification[] = []

// POO-391 U2: showNotification reads both switches at send time. The storage
// module is mocked so the switches are deterministic here (a real run would
// read this machine's config.json).
const notificationConfig = { enabled: true, soundEnabled: true }

mock.module('@polo-ai/shared/config/storage', () => ({
  // Spread the real module: other modules in this import graph import its
  // many other exports by name; only the two notification switches are faked.
  ...actualConfigStorage,
  getNotificationsEnabled: () => notificationConfig.enabled,
  setNotificationsEnabled: (enabled: boolean) => { notificationConfig.enabled = enabled },
  getNotificationSoundEnabled: () => notificationConfig.soundEnabled,
  setNotificationSoundEnabled: (enabled: boolean) => { notificationConfig.soundEnabled = enabled },
}))

// POO-468: the decider composes its copy through the shared i18n singleton,
// which no main-process unit test initializes. Deterministic stub: keys pass
// through (with the interpolated summary), so assertions pin WHICH copy was
// chosen rather than the translation text.
mock.module('@polo-ai/shared/i18n', () => ({
  i18n: {
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts || typeof opts !== 'object') return key
      if ('summary' in opts) return `${key}:${String(opts.summary)}`
      // POO-499: the automation copy keys interpolate the task name (title)
      // and the makeup wall times (body) — pin WHICH copy got chosen.
      if ('name' in opts) return `${key}:${String(opts.name)}`
      if ('missedTime' in opts) return `${key}:${String(opts.missedTime)}->${String(opts.makeupTime)}`
      return key
    },
    changeLanguage: () => {},
  },
}))

mock.module('electron', () => {
  class MockNotification {
    constructor(opts: { title: string; body: string; silent?: boolean }) {
      createdNotifications.push({ title: opts.title, body: opts.body, silent: opts.silent })
    }

    static isSupported(): boolean {
      return true
    }

    on(event: string, cb: () => void): void {
      if (event === 'click') {
        clickHandler = cb
      }
    }

    show(): void {}
  }

  return {
    Notification: MockNotification,
    app: {
      dock: { setIcon: () => {} },
      setBadgeCount: () => {},
    },
    BrowserWindow: {
      getAllWindows: () => [],
      // POO-468: the reminder decider reads the focused window (nudge target).
      getFocusedWindow: () => focusedWindow,
    },
    nativeImage: {
      createFromPath: () => ({}),
      createFromDataURL: () => ({}),
    },
  }
})

// Applies to every describe in this file.
beforeEach(() => {
  createdNotifications.length = 0
  notificationConfig.enabled = true
  notificationConfig.soundEnabled = true
})

// POO-468: the reminder decision table (notification-decider.ts). The i18n
// copy is the REAL module — assertions match on the composed body prefixes.
describe('reminder decision table (POO-468)', () => {
  const makeWindow = (webContentsId: number) => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: () => {},
    focus: () => {},
    webContents: { id: webContentsId, isDestroyed: () => false },
  })

  const baseEvent = (overrides: Partial<Record<string, unknown>> = {}) => ({
    sessionId: 'rem-sess',
    workspaceId: 'rem-ws',
    kind: 'permission',
    summary: '运行 bash?',
    messageId: 'rem-msg',
    sessionName: '权限会话',
    isViewing: false,
    ...overrides,
  }) as never

  beforeEach(async () => {
    focusedWindow = null
    // The registry is module state — never leak it between decision cases.
    const decider = await import('../notification-decider')
    decider.resetSessionDisplayNamesForTest()
  })

  it('a watched conversation sends NOTHING — no notification, no nudge', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)
    focusedWindow = makeWindow(11) as never

    decider.decideReminder(baseEvent({ isViewing: true }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(0)
  })

  it('not watching + Polo focused → the in-app nudge ONLY (no system notification)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    notifications.initNotificationService({
      getWindowByWorkspace: () => makeWindow(11),
      createWindow: () => makeWindow(11),
    } as any)
    focusedWindow = makeWindow(11) as never

    decider.decideReminder(baseEvent())

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(1)
    expect(pushed[0]!.channel).toBe(RPC_CHANNELS.notification.NUDGE)
    // The nudge targets the FOCUSED window's client (preferSingleClient).
    expect(pushed[0]!.target).toEqual({ to: 'client', clientId: 'client-11' })
    const payload = pushed[0]!.args[0] as { kind: string; title: string; body: string; messageId?: string }
    expect(payload.kind).toBe('needs')
    expect(payload.title).toBe('权限会话') // registry miss → session name
    expect(payload.body).toBe('notifications.reminder.permission:运行 bash?')
    expect(payload.messageId).toBe('rem-msg')
  })

  it('the nudge copies the registry project name as the title (Q9B) — review t3', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any)
    focusedWindow = makeWindow(11) as never
    decider.setSessionDisplayNames({ 'rem-sess': { projectName: '数据整理', sessionName: '权限会话' } })

    decider.decideReminder(baseEvent({ kind: 'question', summary: '用 A 还是 B？' }))

    expect(createdNotifications.length).toBe(0)
    // Review t3: this test used to assert only "no system notification" —
    // pin the actual nudge payload: the title comes from the REGISTRY's
    // project name (not the session name).
    expect(pushed.length).toBe(1)
    const payload = pushed[0]!.args[0] as { kind: string; title: string; body: string }
    expect(payload.kind).toBe('needs')
    expect(payload.title).toBe('数据整理')
    expect(payload.body).toBe('notifications.reminder.question:用 A 还是 B？')
  })

  // Review t1: a focused Polo nudges 没跑成 too (kind='failed') — N5-B only
  // exempts 做完了.
  it('not watching + Polo focused + failed turn → nudge with kind=failed (review t1)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    focusedWindow = makeWindow(11) as never

    decider.decideReminder(baseEvent({ kind: 'failed', summary: 'API 超时' }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(1)
    expect(pushed[0]!.channel).toBe(RPC_CHANNELS.notification.NUDGE)
    expect(pushed[0]!.target).toEqual({ to: 'client', clientId: 'client-11' })
    const payload = pushed[0]!.args[0] as { kind: string; body: string }
    expect(payload.kind).toBe('failed')
    expect(payload.body).toBe('notifications.reminder.failed:API 超时')
  })

  // Review t2: without a resolvable client (multi-window setups, headless
  // clients) the nudge falls back to an all-clients broadcast — a duplicated
  // nudge is noise, a MISSING nudge is a lost reminder.
  it('nudge with no resolvable focused client falls back to a {to:"all"} broadcast (review t2)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any) // NO client resolver → clientId resolves to undefined
    focusedWindow = makeWindow(11) as never

    decider.decideReminder(baseEvent())

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(1)
    expect(pushed[0]!.channel).toBe(RPC_CHANNELS.notification.NUDGE)
    expect(pushed[0]!.target).toEqual({ to: 'all' })
  })

  // Review m1: a headless runtime (POO_AI_HEADLESS) must never notify —
  // no system notification, no nudge push, same guard as
  // recreateMainWindowFromSavedState (index.ts).
  it('POO_AI_HEADLESS short-circuits the decider entirely (review m1)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    focusedWindow = makeWindow(11) as never
    const previousHeadless = process.env.POLO_AI_HEADLESS
    process.env.POLO_AI_HEADLESS = '1'
    try {
      decider.decideReminder(baseEvent())           // focused → would nudge
      focusedWindow = null
      decider.decideReminder(baseEvent())           // no focus → would notify
    } finally {
      if (previousHeadless === undefined) delete process.env.POLO_AI_HEADLESS
      else process.env.POLO_AI_HEADLESS = previousHeadless
    }

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(0)
  })

  // Review m2: the registry MERGES — a push that cannot resolve the project
  // name (the project tab just closed) retains the last-known one instead of
  // degrading the title to the conversation name.
  it('registry merge: a later push without projectName retains the last-known one (review m2)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    focusedWindow = makeWindow(11) as never

    decider.setSessionDisplayNames({ 'rem-sess': { projectName: '数据整理', sessionName: '权限会话' } })
    // The project tab closed: the renderer's next push carries NO projectName.
    decider.setSessionDisplayNames({ 'rem-sess': { projectName: undefined, sessionName: '权限会话' } })

    decider.decideReminder(baseEvent({ kind: 'question', summary: '还开着吗？' }))

    const payload = pushed[0]!.args[0] as { title: string }
    expect(payload.title).toBe('数据整理')
    expect(createdNotifications.length).toBe(0)
  })

  it('registry merge: rows absent from a push survive; only a tombstone clears (review m2)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    focusedWindow = makeWindow(11) as never

    decider.setSessionDisplayNames({ 'rem-sess': { projectName: '数据整理', sessionName: '权限会话' } })
    // Another window's push — carries a DIFFERENT session only. 'rem-sess'
    // must survive (pre-m2 a full-snapshot replace wiped it).
    decider.setSessionDisplayNames({ 'other-sess': { projectName: '别的', sessionName: '别的会话' } })

    decider.decideReminder(baseEvent({ kind: 'question', summary: '还在吗？' }))
    const titleBefore = (pushed[0]!.args[0] as { title: string }).title
    expect(titleBefore).toBe('数据整理')

    // The session is deleted → its tombstone row is the ONLY removal path.
    pushed.length = 0
    decider.setSessionDisplayNames({ 'rem-sess': { deleted: true } })
    decider.decideReminder(baseEvent({ kind: 'question', summary: '删了吗？' }))
    const titleAfter = (pushed[0]!.args[0] as { title: string }).title
    expect(titleAfter).toBe('权限会话') // registry miss → session name
  })

  it('not watching + no focused window → the system notification ONLY (no nudge)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)
    notifications.initNotificationService({
      getWindowByWorkspace: () => makeWindow(12),
      createWindow: () => makeWindow(12),
    } as any)
    focusedWindow = null

    decider.decideReminder(baseEvent({ kind: 'failed', summary: 'API 超时' }))

    expect(createdNotifications.length).toBe(1)
    expect(createdNotifications[0]!.body).toBe('notifications.reminder.failed:API 超时')
    expect(pushed.length).toBe(0)
  })

  it('做完了 never nudges a focused Polo — the badge is the whole reminder (N5-B)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)
    focusedWindow = makeWindow(11) as never

    decider.decideReminder(baseEvent({ kind: 'done', summary: '周报写好了' }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(0)
  })

  it('做完了 with no focused window still gets the system notification (关窗照常提醒)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    notifications.setNotificationEventSink((() => {}) as any)
    focusedWindow = null

    decider.decideReminder(baseEvent({ kind: 'done', summary: '周报写好了' }))

    expect(createdNotifications.length).toBe(1)
    expect(createdNotifications[0]!.body).toBe('notifications.reminder.done:周报写好了')
  })

  it('the master switch gates BOTH channels', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)
    notificationConfig.enabled = false
    focusedWindow = makeWindow(11) as never
    decider.decideReminder(baseEvent())
    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(0)

    focusedWindow = null
    decider.decideReminder(baseEvent())
    expect(createdNotifications.length).toBe(0)
  })

  it('the system notification click carries the messageId to NAVIGATE', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 12 ? 'client-12' : undefined)
    notifications.initNotificationService({
      getWindowByWorkspace: () => makeWindow(12),
      createWindow: () => makeWindow(12),
    } as any)
    focusedWindow = null

    decider.decideReminder(baseEvent({ kind: 'done', summary: '好了' }))
    expect(createdNotifications.length).toBe(1)
    clickHandler?.()

    expect(pushed.length).toBe(1)
    expect(pushed[0]!.channel).toBe(RPC_CHANNELS.notification.NAVIGATE)
    expect(pushed[0]!.args[0]).toMatchObject({ workspaceId: 'rem-ws', sessionId: 'rem-sess', messageId: 'rem-msg' })
  })

  it('the display-name registry: project name wins, junk entries are dropped', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    notifications.initNotificationService({
      getWindowByWorkspace: () => makeWindow(11),
      createWindow: () => makeWindow(11),
    } as any)
    focusedWindow = makeWindow(11) as never
    decider.setSessionDisplayNames({
      'rem-sess': { projectName: '数据整理', sessionName: '权限会话' },
      'bad-entry': 'not-an-object' as never,
    })

    decider.decideReminder(baseEvent())

    const payload = pushed[0]!.args[0] as { title: string }
    expect(payload.title).toBe('数据整理')
    expect(createdNotifications.length).toBe(0)
  })

  it('a needs reminder without any name falls back to the generic new-conversation title', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    notifications.initNotificationService({
      getWindowByWorkspace: () => makeWindow(11),
      createWindow: () => makeWindow(11),
    } as any)
    focusedWindow = makeWindow(11) as never

    decider.decideReminder(baseEvent({ sessionName: undefined, summary: '' }))

    const payload = pushed[0]!.args[0] as { title: string; body: string }
    expect(payload.title).toBe('chat.newConversationTitle')
    expect(payload.body).toBe('notifications.reminder.permissionPlain') // plain fallback copy
    expect(createdNotifications.length).toBe(0)
  })
})

describe('notification click routing', () => {
  beforeEach(() => {
    clickHandler = null
  })

  it('routes notification navigation to resolved client target when resolver is provided', async () => {
    const notifications = await import('../notifications')

    const mockWindow = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      focus: () => {},
      webContents: {
        id: 101,
        isDestroyed: () => false,
      },
    }

    notifications.initNotificationService({
      getWindowByWorkspace: () => mockWindow,
      createWindow: () => mockWindow,
    } as any)

    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId) => wcId === 101 ? 'client-101' : undefined)

    notifications.showNotification('Title', 'Body', 'ws-1', 'sess-1')
    expect(clickHandler).toBeTruthy()
    clickHandler?.()

    expect(pushed.length).toBe(1)
    expect(pushed[0]?.channel).toBe(RPC_CHANNELS.notification.NAVIGATE)
    expect(pushed[0]?.target).toEqual({ to: 'client', clientId: 'client-101' })
    expect(pushed[0]?.args[0]).toEqual({ workspaceId: 'ws-1', sessionId: 'sess-1' })
  })

  it('falls back to workspace-targeted navigation when resolver is not provided', async () => {
    const notifications = await import('../notifications')

    const mockWindow = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      focus: () => {},
      webContents: {
        id: 202,
        isDestroyed: () => false,
      },
    }

    notifications.initNotificationService({
      getWindowByWorkspace: () => mockWindow,
      createWindow: () => mockWindow,
    } as any)

    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any)

    notifications.showNotification('Title', 'Body', 'ws-2', 'sess-2')
    expect(clickHandler).toBeTruthy()
    clickHandler?.()

    expect(pushed.length).toBe(1)
    expect(pushed[0]?.target).toEqual({ to: 'workspace', workspaceId: 'ws-2' })
    expect(pushed[0]?.args[0]).toEqual({ workspaceId: 'ws-2', sessionId: 'sess-2' })
  })

  // Review m4 (POO-468): every window closed → the click creates the window.
  // A fresh renderer has no listeners, so the click hands the route to
  // createWindow as an initialDeepLink instead of the (lost) NAVIGATE push.
  it('creates the window with an initialDeepLink when no window exists (review m4)', async () => {
    const notifications = await import('../notifications')

    const createdOptions: Array<Record<string, unknown>> = []
    notifications.initNotificationService({
      getWindowByWorkspace: () => null,
      createWindow: (options: Record<string, unknown>) => {
        createdOptions.push(options)
        return {
          isDestroyed: () => false,
          isMinimized: () => false,
          restore: () => {},
          focus: () => {},
          webContents: { id: 404, isDestroyed: () => false },
        } as never
      },
    } as any)

    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 404 ? 'client-404' : undefined)

    notifications.showNotification('Title', 'Body', 'ws-3', 'sess-3')
    expect(clickHandler).toBeTruthy()
    clickHandler?.()

    expect(createdOptions.length).toBe(1)
    expect(createdOptions[0]).toMatchObject({
      workspaceId: 'ws-3',
      initialDeepLink: 'poloai://allSessions/session/sess-3',
    })
    // The immediate NAVIGATE push would land before the fresh renderer
    // mounted — it must NOT be sent on this path anymore.
    expect(pushed.length).toBe(0)
  })
})

// ── POO-391 U2: switches are enforced at send time ────────────────────────
describe('notification switches apply immediately (POO-391 U2)', () => {
  it('shows no notification at all while desktop notifications are off', async () => {
    const notifications = await import('../notifications')
    notificationConfig.enabled = false

    notifications.showNotification('Confirm', 'Body', '', '')
    notifications.showNotification('Title', 'Body', 'ws-1', 'sess-1')

    expect(createdNotifications.length).toBe(0)
  })

  it('shows notifications again the moment the switch is back on', async () => {
    const notifications = await import('../notifications')
    notificationConfig.enabled = false
    notifications.showNotification('Title', 'Body', 'ws-1', 'sess-1')
    expect(createdNotifications.length).toBe(0)

    notificationConfig.enabled = true
    notifications.showNotification('Title', 'Body', 'ws-1', 'sess-1')
    expect(createdNotifications.length).toBe(1)
  })

  it('marks notifications silent while the sound is off and audible when it is on', async () => {
    const notifications = await import('../notifications')
    notificationConfig.enabled = true

    notificationConfig.soundEnabled = false
    notifications.showNotification('Title', 'Body', 'ws-1', 'sess-1')
    expect(createdNotifications.length).toBe(1)
    expect(createdNotifications[0]?.silent).toBe(true)

    notificationConfig.soundEnabled = true
    notifications.showNotification('Title', 'Body', 'ws-1', 'sess-1')
    expect(createdNotifications.length).toBe(2)
    expect(createdNotifications[1]?.silent).toBe(false)
  })
})

// ── POO-391 U2: targetless notification clicks must not create windows ──
describe('targetless notification click routing (POO-391 U2)', () => {
  it('with empty ids, only focuses the first main window — no workspace lookup, no window creation, no navigation', async () => {
    const notifications = await import('../notifications')

    let focusCalls = 0
    const restoreCalls: number[] = []
    const mockWindow = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => { restoreCalls.push(1) },
      focus: () => { focusCalls += 1 },
      webContents: {
        id: 303,
        isDestroyed: () => false,
      },
    }
    const workspaceLookups: string[] = []
    const createWindowCalls: unknown[] = []

    notifications.initNotificationService({
      getWindowByWorkspace: (workspaceId: string) => {
        workspaceLookups.push(workspaceId)
        return null
      },
      createWindow: (options: unknown) => {
        createWindowCalls.push(options)
        return mockWindow
      },
      getMainWindowWebContents: () => [mockWindow],
    } as any)

    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any)

    // The settings confirmation travels with empty ids (nothing to navigate to).
    notifications.showNotification('Notifications on', 'Confirmation body.', '', '')
    expect(clickHandler).toBeTruthy()
    clickHandler?.()

    expect(focusCalls).toBe(1)
    expect(restoreCalls.length).toBe(0) // not minimized — nothing to restore
    expect(workspaceLookups.length).toBe(0) // never looked up by ''
    expect(createWindowCalls.length).toBe(0) // BUG-084 root cause stays closed
    expect(pushed.length).toBe(0) // no navigation event
  })

  it('focuses the first main window and restores it when minimized', async () => {
    const notifications = await import('../notifications')

    let focusCalls = 0
    const restoreCalls: number[] = []
    const mockWindow = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: () => { restoreCalls.push(1) },
      focus: () => { focusCalls += 1 },
      webContents: {
        id: 304,
        isDestroyed: () => false,
      },
    }

    notifications.initNotificationService({
      getWindowByWorkspace: () => null,
      createWindow: () => mockWindow,
      getMainWindowWebContents: () => [mockWindow],
    } as any)

    notifications.setNotificationEventSink((() => {}) as any)

    notifications.showNotification('Notifications on', 'Confirmation body.', '', '')
    clickHandler?.()

    expect(restoreCalls.length).toBe(1)
    expect(focusCalls).toBe(1)
  })
})

// ── POO-499 (PA-NOTIFY): the automation branch of the reminder decision ──
describe('automation event decision table (POO-499)', () => {
  const makeWindow = (webContentsId: number) => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: () => {},
    focus: () => {},
    webContents: { id: webContentsId, isDestroyed: () => false },
  })

  const baseEvent = (overrides: Partial<Record<string, unknown>> = {}) => ({
    kind: 'runFailed',
    automationId: '11111111-1111-4111-8111-111111111111',
    automationName: '经营周报',
    projectId: 'prj_notify',
    reason: '登录信息过期了，需要你重新登录',
    ...overrides,
  }) as never

  beforeEach(async () => {
    focusedWindow = null
    const decider = await import('../notification-decider')
    decider.resetSessionDisplayNamesForTest()
  })

  it('no focused window → the system notification, titled with the task name', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)

    decider.decideAutomationEvent(baseEvent())

    expect(createdNotifications.length).toBe(1)
    expect(createdNotifications[0]!.title).toBe('notifications.automation.title:经营周报')
    expect(createdNotifications[0]!.body).toBe('notifications.automation.failed:登录信息过期了，需要你重新登录')
    expect(pushed.length).toBe(0)
  })

  it('Polo focused + final failure → the in-app nudge ONLY, carrying the automationId', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    focusedWindow = makeWindow(11) as never

    decider.decideAutomationEvent(baseEvent({ sessionId: 'sess-9', workspaceId: 'ws-9' }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(1)
    expect(pushed[0]!.channel).toBe(RPC_CHANNELS.notification.NUDGE)
    expect(pushed[0]!.target).toEqual({ to: 'client', clientId: 'client-11' })
    const payload = pushed[0]!.args[0] as { kind: string; title: string; body: string; automationId?: string; sessionId: string }
    expect(payload.kind).toBe('failed')
    expect(payload.title).toBe('notifications.automation.title:经营周报')
    expect(payload.body).toBe('notifications.automation.failed:登录信息过期了，需要你重新登录')
    expect(payload.automationId).toBe('11111111-1111-4111-8111-111111111111')
    expect(payload.sessionId).toBe('sess-9')
  })

  it('Polo focused + consecutive-failures pause → the nudge speaks the pause sentence', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any)
    focusedWindow = makeWindow(11) as never

    decider.decideAutomationEvent(baseEvent({ kind: 'paused', reason: undefined }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(1)
    const payload = pushed[0]!.args[0] as { kind: string; body: string; automationId?: string }
    expect(payload.kind).toBe('failed')
    expect(payload.body).toBe('notifications.automation.paused')
    expect(payload.automationId).toBe('11111111-1111-4111-8111-111111111111')
  })

  // ── POO-504 C3: the run is holding on an unanswered authorization ──
  it('waiting + no focused window → the system notification, task-titled, with the run session as the click target', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)

    decider.decideAutomationEvent(baseEvent({ kind: 'waiting', reason: undefined, sessionId: 'sess-run-wait' }))

    expect(createdNotifications.length).toBe(1)
    expect(createdNotifications[0]!.title).toBe('notifications.automation.title:经营周报')
    expect(createdNotifications[0]!.body).toBe('notifications.automation.waiting')
    expect(pushed.length).toBe(0)
  })

  it('waiting + Polo focused → the in-app 等你处理 nudge (needs accent, carries the run session)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    notifications.setNotificationEventSink(((channel: string, target: unknown, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    }) as any, (wcId: number) => wcId === 11 ? 'client-11' : undefined)
    focusedWindow = makeWindow(11) as never

    decider.decideAutomationEvent(baseEvent({ kind: 'waiting', reason: undefined, sessionId: 'sess-run-wait' }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(1)
    const payload = pushed[0]!.args[0] as { kind: string; body: string; automationId?: string; sessionId: string }
    expect(payload.kind).toBe('needs')
    expect(payload.body).toBe('notifications.automation.waiting')
    expect(payload.automationId).toBe('11111111-1111-4111-8111-111111111111')
    expect(payload.sessionId).toBe('sess-run-wait')
  })

  it('a makeup START never nudges a focused Polo (informational — N5-B posture)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)
    focusedWindow = makeWindow(11) as never

    decider.decideAutomationEvent(baseEvent({ kind: 'makeup', reason: undefined, missedTime: '9:00', makeupTime: '13:05' }))

    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(0)
  })

  it('a makeup with no focused window still gets the system notification', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    notifications.setNotificationEventSink((() => {}) as any)

    decider.decideAutomationEvent(baseEvent({ kind: 'makeup', reason: undefined, missedTime: '9:00', makeupTime: '13:05' }))

    expect(createdNotifications.length).toBe(1)
    expect(createdNotifications[0]!.body).toBe('notifications.automation.makeup:9:00->13:05')
  })

  it('the master switch gates BOTH automation channels', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    const pushed: unknown[] = []
    notifications.setNotificationEventSink(((channel: string) => { pushed.push(channel) }) as any)
    notificationConfig.enabled = false
    focusedWindow = makeWindow(11) as never
    decider.decideAutomationEvent(baseEvent())
    expect(createdNotifications.length).toBe(0)
    expect(pushed.length).toBe(0)

    focusedWindow = null
    decider.decideAutomationEvent(baseEvent())
    expect(createdNotifications.length).toBe(0)
  })

  it('POO_AI_HEADLESS short-circuits the automation decider entirely', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    notifications.setNotificationEventSink((() => {}) as any)
    focusedWindow = makeWindow(11) as never
    const previousHeadless = process.env.POLO_AI_HEADLESS
    process.env.POLO_AI_HEADLESS = '1'
    try {
      decider.decideAutomationEvent(baseEvent())
      focusedWindow = null
      decider.decideAutomationEvent(baseEvent())
    } finally {
      if (previousHeadless === undefined) delete process.env.POLO_AI_HEADLESS
      else process.env.POLO_AI_HEADLESS = previousHeadless
    }
    expect(createdNotifications.length).toBe(0)
  })
})
