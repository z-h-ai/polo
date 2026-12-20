/**
 * Review-B: the「发现新版本」corner notice (spec §3.9, USET-16 —「同一版本
 * 只提醒一次」). The REAL useUpdateChecker hook is mounted on a probe with
 * electronAPI doubles:
 * - the STARTUP auto-check's discovery toasts once, and the noticed version
 *   persists in localStorage (key `craft-polo.updateAvailableNotice.version`,
 *   the centralized-KEYS form of `polo.updateAvailableNotice.version`) so a
 *   remount — a stand-in for the next app start — never re-toasts it;
 * - a NEW version toasts again;
 * - a broadcast arriving while a manual check is in flight (About page /
 *   menu-initiated) never toasts and never marks the version.
 */
import { describe, expect, it, mock, beforeEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

const toastInfo = mock((_message?: unknown, _opts?: unknown) => {})
const toastError = mock((_message?: unknown, _opts?: unknown) => {})
const toastSuccess = mock((_message?: unknown, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: {
    info: toastInfo,
    error: toastError,
    success: toastSuccess,
    dismiss: mock(() => {}),
  },
}))

const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n()

// The noticed-version key as the hook actually stores it (the local-storage
// util prefixes registered KEYS with 'craft-').
const { getKeyString, KEYS } = await import('../../lib/local-storage')
const NOTICE_STORAGE_KEY = getKeyString(KEYS.updateAvailableNoticeVersion)

// ── electronAPI double ───────────────────────────────────────────────────────
type UpdateInfoShape = { available: boolean; downloadState: string; latestVersion: string | null; downloadProgress?: number }

let initialInfo: UpdateInfoShape = { available: false, downloadState: 'idle', latestVersion: null }
let broadcastListeners: Array<(info: UpdateInfoShape) => void> = []
let checkForUpdatesImpl: (() => Promise<UpdateInfoShape>) | null = null

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getUpdateInfo: async () => initialInfo,
    onUpdateAvailable: (cb: (info: UpdateInfoShape) => void) => {
      broadcastListeners.push(cb)
      return () => {}
    },
    onUpdateDownloadProgress: (_cb: (progress: number) => void) => () => {},
    getDismissedUpdateVersion: async () => null,
    dismissUpdate: async () => {},
    installUpdate: async () => {},
    checkForUpdates: async () => {
      if (checkForUpdatesImpl) return checkForUpdatesImpl()
      return initialInfo
    },
  },
})

const { act, cleanup, render, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { useUpdateChecker } = await import('../useUpdateChecker')

type HookResult = ReturnType<typeof useUpdateChecker>
let hookResult: HookResult | null = null

function Probe() {
  hookResult = useUpdateChecker()
  return null
}

function mount(): void {
  render(createElement(I18nextProvider as unknown as (props: { i18n: unknown; children?: unknown }) => React.JSX.Element, { i18n }, createElement(Probe)))
}

function fireBroadcast(info: UpdateInfoShape): Promise<void> {
  return act(async () => {
    for (const listener of broadcastListeners) listener(info)
  })
}

function noticeCalls(): string[] {
  return toastInfo.mock.calls.map((call) => String(call[0]))
}

const AVAILABLE_V9 = { available: true, downloadState: 'available', latestVersion: '9.9.9' }
const AVAILABLE_V10 = { available: true, downloadState: 'available', latestVersion: '10.0.0' }

beforeEach(() => {
  window.localStorage.clear()
  toastInfo.mockClear()
  toastError.mockClear()
  toastSuccess.mockClear()
  broadcastListeners = []
  checkForUpdatesImpl = null
  initialInfo = { available: false, downloadState: 'idle', latestVersion: null }
})

describe('「发现新版本」corner notice (review-B: startup-only, once per version)', () => {
  it('the startup discovery toasts once and persists the noticed version in localStorage', async () => {
    initialInfo = AVAILABLE_V9
    mount()
    await waitFor(() => expect(noticeCalls()).toHaveLength(1))
    expect(noticeCalls()[0]).toBe(i18n.t('settings.about.updateAvailableNotice', { version: '9.9.9' }))
    expect(window.localStorage.getItem(NOTICE_STORAGE_KEY)).toBe('9.9.9')

    // A re-broadcast of the SAME version in this run stays silent too.
    await fireBroadcast(AVAILABLE_V9)
    expect(noticeCalls()).toHaveLength(1)
    cleanup()
  })

  it('a remount (next app start) does not re-toast the noticed version', async () => {
    window.localStorage.setItem(NOTICE_STORAGE_KEY, '9.9.9')
    initialInfo = AVAILABLE_V9
    mount()
    await waitFor(() => expect(hookResult).not.toBeNull())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(noticeCalls()).toHaveLength(0)
    cleanup()
  })

  it('a NEW version toasts again', async () => {
    window.localStorage.setItem(NOTICE_STORAGE_KEY, '9.9.9')
    initialInfo = AVAILABLE_V10
    mount()
    await waitFor(() => expect(noticeCalls()).toHaveLength(1))
    expect(noticeCalls()[0]).toContain('10.0.0')
    expect(window.localStorage.getItem(NOTICE_STORAGE_KEY)).toBe('10.0.0')
    cleanup()
  })

  it('a broadcast while a manual check is in flight never toasts and never marks the version', async () => {
    // Hold the manual check (About page / menu path shape) in flight.
    checkForUpdatesImpl = () => new Promise<UpdateInfoShape>(() => {})
    mount()
    await waitFor(() => expect(broadcastListeners.length).toBeGreaterThan(0))

    await act(async () => { void hookResult!.checkForUpdates() })
    await fireBroadcast(AVAILABLE_V9)

    expect(noticeCalls()).toHaveLength(0)
    // The suppressed version is NOT marked — a later startup check may still
    // tell the user about it.
    expect(window.localStorage.getItem(NOTICE_STORAGE_KEY)).toBeNull()
    cleanup()
  })
})
