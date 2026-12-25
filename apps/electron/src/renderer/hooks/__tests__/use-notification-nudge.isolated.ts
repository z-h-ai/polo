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
 * 首屏闭包预算修复: the toast module (sonner call + component) is delivered
 * through a dynamic import on the first nudge, so each push below POLLs for
 * the toast call to land (same pattern as the sibling registry test's
 * waitForPushes) — the assertions themselves are unchanged.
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
const { useNotificationNudge } = await import('../useNotificationNudge')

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

/** The push delivers through the lazy toast module's dynamic import — POLL
 *  until the expected toast-call count lands (the import resolves on the
 *  microtask queue at best). */
const waitForCustomCalls = async (count: number) => {
  for (let i = 0; i < 40; i++) {
    if (customCalls.length >= count) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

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

  it('a push renders one custom toast — custom receives a FUNCTION (candidate pitfall)', async () => {
    render(createElement(Harness))
    expect(typeof capturedCb).toBe('function')
    capturedCb!(payload())
    await waitForCustomCalls(1)

    expect(customCalls.length).toBe(1)
    const { arg, options } = customCalls[0]!
    expect(typeof arg).toBe('function')
    expect(options).toMatchObject({ id: 'notification-nudge-nudge-sess-nudge-msg', duration: 5000 })
  })

  it('opening the toast dismisses it and deep links with (sessionId, messageId)', async () => {
    render(createElement(Harness))
    capturedCb!(payload())
    await waitForCustomCalls(1)

    const node = (customCalls[0]!.arg as (t: string) => unknown)('t-42') as { props: { onOpen: () => void } }
    node.props.onOpen()

    expect(dismissedWith).toEqual(['t-42'])
    expect(openCalls).toEqual([['nudge-sess', 'nudge-msg']])
  })

  it('a repeat of the SAME conversation+event reuses the toast id (replace, not stack)', async () => {
    render(createElement(Harness))
    capturedCb!(payload())
    capturedCb!(payload())
    capturedCb!(payload({ messageId: 'nudge-msg-2' }))
    await waitForCustomCalls(3)

    const ids = customCalls.map(c => c.options?.id)
    expect(ids).toHaveLength(3)
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).toBe('notification-nudge-nudge-sess-nudge-msg-2')
  })

  it('a host without the nudge API stays silent (no crash, no toast)', () => {
    electronAPISubscribe = undefined
    render(createElement(Harness))
    expect(customCalls.length).toBe(0)
  })

  // POO-499 (PA-NOTIFY): an automation fact dedupes per TASK (its sessionId
  // is empty) and 去看看 opens the task detail through the
  // `poloai:open-project-automation` pathway instead of a session.
  it('an automation payload dedupes per task id and its 去看看 dispatches the task-open event (no session navigation)', async () => {
    render(createElement(Harness))
    const automationPayload = payload({
      sessionId: '',
      messageId: undefined,
      kind: 'failed',
      title: '自动任务：经营周报',
      body: '没跑成：登录信息过期了，需要你重新登录',
      automationId: '11111111-1111-4111-8111-111111111111',
    })
    capturedCb!(automationPayload)
    capturedCb!(automationPayload)
    await waitForCustomCalls(2)

    const ids = customCalls.map(c => c.options?.id)
    expect(ids[0]).toBe(ids[1])
    expect(ids[0]).toBe('notification-nudge-task-11111111-1111-4111-8111-111111111111-failed')

    const dispatched: Array<CustomEvent> = []
    const listener = (event: Event) => dispatched.push(event as CustomEvent)
    window.addEventListener('poloai:open-project-automation', listener)
    const node = (customCalls[0]!.arg as (t: string) => unknown)('t-7') as { props: { onOpen: () => void } }
    node.props.onOpen()
    window.removeEventListener('poloai:open-project-automation', listener)

    expect(dismissedWith).toEqual(['t-7'])
    expect(dispatched).toHaveLength(1)
    expect((dispatched[0] as CustomEvent<unknown>).detail).toEqual({ automationId: '11111111-1111-4111-8111-111111111111' })
    // No session deep link for a task event.
    expect(openCalls).toEqual([])
  })
})
