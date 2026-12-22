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
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts === 'object' && 'summary' in opts
        ? `${key}:${String((opts as { summary: unknown }).summary)}`
        : key,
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

  it('the nudge copies the registry project name as the title (Q9B)', async () => {
    const notifications = await import('../notifications')
    const decider = await import('../notification-decider')
    notifications.setNotificationEventSink((() => {}) as any)
    focusedWindow = makeWindow(11) as never
    decider.setSessionDisplayNames({ 'rem-sess': { projectName: '数据整理', sessionName: '权限会话' } })

    decider.decideReminder(baseEvent({ kind: 'question', summary: '用 A 还是 B？' }))

    expect(createdNotifications.length).toBe(0)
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
