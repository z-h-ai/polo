/**
 * POO-468 — the `useNotificationNudge` subscription (the hook half of the
 * in-app 轻提示).
 *
 * Pinned here (shared-process isolated pattern):
 * - each `notification:nudge` push surfaces as ONE sonner custom toast whose
 *   FIRST argument is a FUNCTION `(t) => ReactNode` — the candidate pitfall
 *   (sonner 2.x throws `e is not a function` on JSX) frozen by assertion;
 * - the toast id dedupes per conversation+event (a repeat replaces, not
 *   stacks) and the duration follows the repo's 5000 ms toast convention;
 * - opening the toast dismisses THAT toast and deep links with the payload's
 *   (sessionId, messageId);
 * - a host without the nudge API (older preload/webui) stays silent.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-notification-nudge.isolated.ts`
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

const customCalls: Array<{ arg: unknown; options: Record<string, unknown> | undefined }> = []
const dismissedWith: Array<unknown> = []
mock.module('sonner', () => ({
  toast: {
    custom: (arg: unknown, options?: Record<string, unknown>) => {
      customCalls.push({ arg, options })
      return 'toast-1'
    },
    dismiss: (id?: unknown) => { dismissedWith.push(id) },
    error: () => 'err',
    warning: () => 'warn',
  },
}))

let electronAPISubscribe: ((cb: (payload: never) => void) => () => void) | undefined
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: new Proxy({}, {
    get(_target, prop: string | symbol) {
      if (prop === 'onNotificationNudge') return electronAPISubscribe
      return undefined
    },
    has() { return true },
  }),
})

const { render, cleanup } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useNotificationNudge } = await import('../../components/app-shell/NotificationNudgeToast')

/** Harness: mount the hook with the callback under test. */
let capturedCb: ((payload: never) => void) | null = null
let openCalls: Array<[string, string | undefined]> = []

function Harness() {
  useNotificationNudge((sessionId, messageId) => { openCalls.push([sessionId, messageId]) })
  return createElement('div', { 'data-testid': 'nudge-hook-host' })
}

const payload = (overrides: Record<string, unknown> = {}) =>
  ({
    sessionId: 'nudge-sess',
    kind: 'needs',
    title: '数据整理',
    body: '等你授权：运行 bash?',
    messageId: 'nudge-msg',
    sessionName: '权限会话',
    ...overrides,
  }) as never

describe('useNotificationNudge (POO-468)', () => {
  beforeEach(() => {
    customCalls.length = 0
    dismissedWith.length = 0
    openCalls = []
    capturedCb = null
    electronAPISubscribe = (cb) => {
      capturedCb = cb as never
      return () => {}
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('a push renders one custom toast — custom receives a FUNCTION (candidate pitfall)', () => {
    render(createElement(Harness))
    expect(typeof capturedCb).toBe('function')
    capturedCb!(payload())

    expect(customCalls.length).toBe(1)
    const { arg, options } = customCalls[0]!
    expect(typeof arg).toBe('function')
    expect(options).toMatchObject({ id: 'notification-nudge-nudge-sess-nudge-msg', duration: 5000 })
  })

  it('opening the toast dismisses it and deep links with (sessionId, messageId)', () => {
    render(createElement(Harness))
    capturedCb!(payload())

    const node = (customCalls[0]!.arg as (t: string) => unknown)('t-42') as { props: { onOpen: () => void } }
    node.props.onOpen()

    expect(dismissedWith).toEqual(['t-42'])
    expect(openCalls).toEqual([['nudge-sess', 'nudge-msg']])
  })

  it('a repeat of the SAME conversation+event reuses the toast id (replace, not stack)', () => {
    render(createElement(Harness))
    capturedCb!(payload())
    capturedCb!(payload())
    capturedCb!(payload({ messageId: 'nudge-msg-2' }))

    const ids = customCalls.map(c => c.options?.id)
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).toBe('notification-nudge-nudge-sess-nudge-msg-2')
  })

  it('a host without the nudge API stays silent (no crash, no toast)', () => {
    electronAPISubscribe = undefined
    render(createElement(Harness))
    expect(customCalls.length).toBe(0)
  })
})
