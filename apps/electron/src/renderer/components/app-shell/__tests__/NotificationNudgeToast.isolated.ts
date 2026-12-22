/**
 * POO-468 — the in-app 轻提示 toast (N6-A) component.
 *
 * Pinned here (shared-process isolated pattern, see
 * TopBar.notifications-view-all.isolated.ts):
 * - line 1 = what happened (the main-process body), line 2 = 「项目 · 对话」
 *   (payload title + the renderer's own session metadata, deduped when
 *   identical — a registry-less session never shows its name twice);
 * - the needs icon vs the failed icon (destructive tone) and the testids the
 *   E2E drives (`notification-nudge`, `notification-nudge-open`);
 * - 「去看看」 fires onOpen (the hook dismisses the toast and deep links with
 *   the payload's messageId); the close affordance fires onClose.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/NotificationNudgeToast.isolated.ts`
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

// The toast copy comes from the payload (composed in the main process); the
// renderer strings assert as keys (identity t) — the i18n parity tests own
// the translations.
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

// The session metadata mirror feeds the second line's conversation name.
let metas: Array<{ id: string; name?: string; preview?: string; workspaceId: string }> = []
mock.module('@/atoms/sessions', () => ({ sessionMetaMapAtom: {} }))
mock.module('jotai', () => ({ useAtomValue: () => new Map(metas.map(m => [m.id, m])) }))

const { render, screen, cleanup, fireEvent } = await import('@testing-library/react')
const { createElement } = await import('react')
const { NotificationNudgeToast } = await import('../NotificationNudgeToast')
import type { NotificationNudgePayload } from '../../../../shared/types'

const payload = (overrides: Partial<NotificationNudgePayload>): NotificationNudgePayload => ({
  sessionId: 'nudge-sess',
  kind: 'needs',
  title: '数据整理',
  body: '等你授权：运行 bash?',
  messageId: 'nudge-msg',
  sessionName: '权限会话',
  ...overrides,
})

describe('NotificationNudgeToast (POO-468)', () => {
  let onOpen: () => void
  let onClose: () => void
  let openCalls = 0
  let closeCalls = 0

  beforeEach(() => {
    metas = []
    openCalls = 0
    closeCalls = 0
    onOpen = () => { openCalls += 1 }
    onClose = () => { closeCalls += 1 }
  })

  afterEach(() => {
    cleanup()
  })

  it('renders the two lines — body on top, 「项目 · 对话」 below — and the go action', () => {
    render(createElement(NotificationNudgeToast, { payload: payload({}), onOpen, onClose }))

    const toast = screen.getByTestId('notification-nudge')
    expect(toast.getAttribute('data-session-id')).toBe('nudge-sess')
    expect(toast.getAttribute('data-kind')).toBe('needs')
    expect(toast.textContent).toContain('等你授权：运行 bash?')
    expect(toast.textContent).toContain('数据整理 · 权限会话')
    expect(screen.getByTestId('notification-nudge-open').textContent).toBe('notifications.nudge.go')
  })

  it('falls back to the payload session name when the mirror misses, and dedupes a single label', () => {
    // Mirror has nothing for this session → payload.sessionName feeds line 2.
    render(createElement(NotificationNudgeToast, { payload: payload({}), onOpen, onClose }))
    expect(screen.getByTestId('notification-nudge').textContent).toContain('数据整理 · 权限会话')
    cleanup()

    // Title already IS the session name (registry fell back) → one label only.
    metas = []
    render(createElement(NotificationNudgeToast, {
      payload: payload({ title: '权限会话' }),
      onOpen,
      onClose,
    }))
    const text = screen.getByTestId('notification-nudge').textContent ?? ''
    expect(text).toContain('权限会话')
    expect(text).not.toContain('权限会话 · 权限会话')
  })

  it('the mirror name wins over the payload fallback (renderer is live)', () => {
    metas = [{ id: 'nudge-sess', name: '镜像会话名', workspaceId: 'ws' }]
    render(createElement(NotificationNudgeToast, { payload: payload({}), onOpen, onClose }))
    expect(screen.getByTestId('notification-nudge').textContent).toContain('数据整理 · 镜像会话名')
  })

  it('marks the failed kind and fires open/close from the two affordances', () => {
    render(createElement(NotificationNudgeToast, {
      payload: payload({ kind: 'failed', body: '没跑成：API 超时', messageId: undefined }),
      onOpen,
      onClose,
    }))

    expect(screen.getByTestId('notification-nudge').getAttribute('data-kind')).toBe('failed')

    fireEvent.click(screen.getByTestId('notification-nudge-open'))
    expect(openCalls).toBe(1)
    expect(closeCalls).toBe(0)

    fireEvent.click(screen.getByLabelText('notifications.nudge.dismiss'))
    expect(closeCalls).toBe(1)
    expect(openCalls).toBe(1)
  })
})
