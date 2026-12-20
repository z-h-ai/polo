import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS } from '../../shared/types'
import * as actualConfigStorage from '@polo-ai/shared/config/storage'

let clickHandler: (() => void) | null = null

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
