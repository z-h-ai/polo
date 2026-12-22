/**
 * POO-468 review M1 — the restored pre-468 renderer fallback in
 * `useNotifications`, armed ONLY for a REMOTE workspace (Connect remote).
 *
 * Pinned here (shared-process isolated pattern):
 * - a REMOTE-workspace window with NO focus sends the system notification
 *   (`notification:show`) with the old gate copy (title / preview body);
 * - the OLD focus gate holds: a focused window never notifies;
 * - a LOCAL window never notifies even when unfocused — the double-fire
 *   guard (the main process decider owns local reminders);
 * - the navigate click still routes (sessionId, messageId) to the callback.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-notifications.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

// Window focus is a test dial: the hook's old gate reads it.
let windowFocused = false
let focusListener: ((focused: boolean) => void) | null = null
let navigateListener: ((data: { sessionId: string; messageId?: string }) => void) | null = null
const shownNotifications: Array<{ title: string; body: string; workspaceId: string; sessionId: string }> = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: new Proxy({}, {
    get(_target, prop: string | symbol) {
      switch (prop) {
        case 'isChannelAvailable':
          return () => true
        case 'getWindowFocusState':
          return () => Promise.resolve(windowFocused)
        case 'onWindowFocusChange':
          return (cb: (focused: boolean) => void) => {
            focusListener = cb
            return () => { focusListener = null }
          }
        case 'onNotificationNavigate':
          return (cb: (data: { sessionId: string; messageId?: string }) => void) => {
            navigateListener = cb
            return () => { navigateListener = null }
          }
        case 'onBadgeDraw':
        case 'onBadgeDrawWindows':
          return (_cb: unknown) => () => {}
        case 'refreshBadge':
          return () => {}
        case 'setDockIconWithBadge':
          return () => Promise.resolve()
        case 'showNotification':
          return async (title: string, body: string, workspaceId: string, sessionId: string) => {
            shownNotifications.push({ title, body, workspaceId, sessionId })
          }
        default:
          return undefined
      }
    },
    has() { return true },
  }),
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n()

const { useNotifications } = await import('../useNotifications')

type ShowFn = (session: { id: string; name?: string }, preview?: string) => void

/** Harness: mount the hook with the gates under test, capture the callback. */
let capturedShow: ShowFn | null = null
let navigateCalls: Array<[string, string | undefined]> = []

function Harness(props: { remoteWorkspace: boolean; workspaceId: string | null }) {
  const { showSessionNotification } = useNotifications({
    remoteWorkspace: props.remoteWorkspace,
    workspaceId: props.workspaceId,
    onNavigateToSession: (sessionId, messageId) => { navigateCalls.push([sessionId, messageId]) },
  })
  capturedShow = showSessionNotification as ShowFn
  return createElement('div', { 'data-testid': 'use-notifications-host' })
}

const session = (overrides: Partial<{ id: string; name: string }> = {}) =>
  ({ id: 'remote-sess-1', name: '远程会话', ...overrides }) as never

function renderHarness(remoteWorkspace: boolean, workspaceId: string | null = 'ws-remote') {
  render(createElement(I18nextProvider, { i18n }, createElement(Harness, { remoteWorkspace, workspaceId })))
}

describe('useNotifications remote fallback (POO-468 review M1)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    windowFocused = false
    focusListener = null
    navigateListener = null
    shownNotifications.length = 0
    navigateCalls = []
    capturedShow = null
  })

  afterEach(() => {
    cleanup()
  })

  it('a REMOTE window without focus sends the system notification with the old-gate copy', async () => {
    renderHarness(true)
    // The armed window subscribes to focus and reads the (unfocused) state —
    // asynchronously, like the real preload round-trip. Flush it.
    expect(focusListener).not.toBeNull()
    await act(async () => { await Promise.resolve() })

    capturedShow!(session())

    expect(shownNotifications.length).toBe(1)
    expect(shownNotifications[0]).toEqual({
      title: '远程会话',
      body: 'AI has a new reply', // t('chat.newMessageBody') — no preview given
      workspaceId: 'ws-remote',
      sessionId: 'remote-sess-1',
    })
  })

  it('a preview rides the body copy when one is given', async () => {
    renderHarness(true)
    await act(async () => { await Promise.resolve() })

    capturedShow!(session({ name: '报告会话' }), '需要你的授权：bash')

    expect(shownNotifications.length).toBe(1)
    expect(shownNotifications[0]!.title).toBe('报告会话')
    expect(shownNotifications[0]!.body).toBe('需要你的授权：bash')
  })

  it('the OLD focus gate holds: a focused window never notifies', () => {
    windowFocused = true
    renderHarness(true)

    capturedShow!(session())

    expect(shownNotifications.length).toBe(0)
    // A later blur re-arms the fallback (the old subscribe semantics).
    focusListener?.(false)
    capturedShow!(session())
    expect(shownNotifications.length).toBe(1)
  })

  it('a LOCAL window never notifies even when unfocused — the double-fire guard', () => {
    renderHarness(false)

    capturedShow!(session())

    // The main process decider owns LOCAL reminders; the renderer fallback
    // must stay a no-op or the same completion would notify twice.
    expect(shownNotifications.length).toBe(0)
    // ...and an un-armed window never even subscribes to focus.
    expect(focusListener).toBeNull()
  })

  it('the navigate click routes (sessionId, messageId) to the callback', () => {
    renderHarness(true)
    expect(navigateListener).not.toBeNull()

    navigateListener!({ sessionId: 'remote-sess-1', messageId: 'msg-9' })

    expect(navigateCalls).toEqual([['remote-sess-1', 'msg-9']])
  })
})
