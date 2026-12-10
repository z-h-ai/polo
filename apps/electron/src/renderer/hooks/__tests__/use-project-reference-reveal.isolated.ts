/**
 * POO-304 U2 (review P1-2 + 测试缺口) — the reveal hook's consumption guard:
 *
 * - a broadcast carrying `revealRequest` fires the callback exactly ONCE per
 *   nonce (the in-session nonce dedup backstop);
 * - the REMOUNT path (ChatPage unmount → remount — MainContentPanel's
 *   mutually-exclusive branches): Main strips the request from the area after
 *   its broadcast (review P1-2) — the primary guard; a stale request still
 *   riding the broadcasts (a lingering pre-fix Main) re-fires at most ONCE
 *   into the fresh hook instance, the nonce backstop bounding it;
 * - only the current session AND this window's workspace pair consume — a
 *   same-session area from ANOTHER workspace stays silent (review P3).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-project-reference-reveal.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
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

type AreaListener = (area: unknown) => void
const listeners: AreaListener[] = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserArea: {
      onStateChanged: (cb: AreaListener) => {
        listeners.push(cb)
        return () => {
          const index = listeners.indexOf(cb)
          if (index !== -1) listeners.splice(index, 1)
        }
      },
    },
  },
})

const { cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectReferenceReveal } = await import('../use-project-reference-reveal')

function mountHook(props: {
  sessionId: string | null
  workspaceId?: string | null
  remoteWorkspaceId?: string | null
}, onReveal: (request: unknown) => void) {
  render(createElement(useProjectReferenceReveal as unknown as (props: Record<string, unknown>) => null, {
    ...props,
    onReveal,
  }))
}

function broadcast(area: Record<string, unknown>): void {
  for (const listener of [...listeners]) listener(area)
}

function areaFixture(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId: 'sess-1',
    tabs: [],
    activeTabId: null,
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...partial,
  }
}

afterEach(() => {
  cleanup()
  listeners.length = 0
})

describe('POO-304 U2 useProjectReferenceReveal — one-shot consumption and remount', () => {
  it('a reveal broadcast fires ONCE per nonce (the nonce dedup backstop)', () => {
    const revealed: unknown[] = []
    mountHook({ sessionId: 'sess-1', workspaceId: 'ws-a' }, (request) => revealed.push(request))
    const request = { kind: 'asset', id: 'as-1', nonce: 7 }
    broadcast(areaFixture({ revealRequest: request }))
    // The SAME request riding a second broadcast (a lingering pre-fix Main)
    // does not re-fire.
    broadcast(areaFixture({ revealRequest: request }))
    expect(revealed).toEqual([request])
  })

  it('a stale request still riding the broadcasts re-fires at most ONCE into a remounted hook — the nonce backstop bounds it (review P1-2, U2 复查批二)', () => {
    const firstRevealed: unknown[] = []
    mountHook({ sessionId: 'sess-1', workspaceId: 'ws-a' }, (request) => firstRevealed.push(request))
    const request = { kind: 'asset', id: 'as-1', nonce: 7 }
    broadcast(areaFixture({ revealRequest: request }))
    expect(firstRevealed).toHaveLength(1)
    // ChatPage unmounts (MainContentPanel's mutually-exclusive branches) —
    // the nonce memory dies with it.
    cleanup()
    listeners.length = 0

    // Remount against a LINGERING PRE-FIX Main: the payloads still carry the
    // OLD nonce (Main now strips the field after its broadcast — the primary
    // guard — so this is the hook-side backstop that bounds a stale request
    // to a single re-fire instead of a replay on every broadcast; the fresh
    // instance's empty nonce memory cannot skip the first one).
    const secondRevealed: unknown[] = []
    mountHook({ sessionId: 'sess-1', workspaceId: 'ws-a' }, (request) => secondRevealed.push(request))
    broadcast(areaFixture({ collapsed: true, revealRequest: request }))
    broadcast(areaFixture({ collapsed: false, activeTabId: 'tab-9', revealRequest: request }))
    expect(secondRevealed).toEqual([request])

    // A genuinely NEW nonce still fires into the fresh instance.
    const newRequest = { kind: 'entry', id: 'en-2', nonce: 8 }
    broadcast(areaFixture({ revealRequest: newRequest }))
    expect(secondRevealed).toEqual([request, newRequest])
  })

  it('a same-session area from ANOTHER workspace does not jump this window (review P3)', () => {
    const revealed: unknown[] = []
    mountHook({ sessionId: 'sess-1', workspaceId: 'ws-a', remoteWorkspaceId: 'ws-a-remote' }, (request) => revealed.push(request))
    // Same session id, foreign workspace pair.
    broadcast(areaFixture({ workspaceId: 'ws-b', remoteWorkspaceId: null, revealRequest: { kind: 'asset', id: 'as-x', nonce: 1 } }))
    expect(revealed).toEqual([])
    // The matching pair (either side) fires.
    broadcast(areaFixture({ workspaceId: 'ws-a-remote', remoteWorkspaceId: null, revealRequest: { kind: 'asset', id: 'as-y', nonce: 2 } }))
    expect(revealed).toEqual([{ kind: 'asset', id: 'as-y', nonce: 2 }])
  })

  it('a foreign SESSION never fires (unchanged rule)', () => {
    const revealed: unknown[] = []
    mountHook({ sessionId: 'sess-1', workspaceId: 'ws-a' }, (request) => revealed.push(request))
    broadcast(areaFixture({ sessionId: 'sess-2', revealRequest: { kind: 'asset', id: 'as-z', nonce: 3 } }))
    expect(revealed).toEqual([])
  })
})
