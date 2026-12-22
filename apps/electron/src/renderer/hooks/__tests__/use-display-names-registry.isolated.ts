/**
 * POO-468 review m2 — the display-name registry push (renderer side).
 *
 * Pinned here (shared-process isolated pattern):
 * - the debounced push carries `sessionId → {projectName, sessionName}` rows
 *   resolved from the open project tabs;
 * - a session REMOVED from the metadata map since the last push travels as a
 *   `{ deleted: true }` tombstone (the main side clears its row — the only
 *   removal path), and the acked tombstone is NOT re-sent on later pushes;
 * - a closed project tab degrades only the projectName field (the main side
 *   retains the last-known one, review m2).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-display-names-registry.isolated.ts`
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

const pushes: Array<Record<string, { projectName?: string; sessionName?: string; deleted?: boolean }>> = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    registerDisplayNames: async (registry: Record<string, { projectName?: string; sessionName?: string; deleted?: boolean }>) => {
      pushes.push(JSON.parse(JSON.stringify(registry)))
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { sessionMetaMapAtom } = await import('@/atoms/sessions')
const { openTabsAtom } = await import('@/atoms/tab-browser')
const { useDisplayNamesRegistry } = await import('../useDisplayNamesRegistry')

// The push is debounced on the production timer; POLL until the expected
// push count lands (a fixed sleep races the act-effect flush timing).
const waitForPushes = async (count: number) => {
  for (let i = 0; i < 40; i++) {
    if (pushes.length >= count) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

const meta = (id: string, name: string, projectId?: string) => ({
  id,
  name,
  workspaceId: 'ws-reg',
  projectId,
})

const projectTab = {
  id: 'project:p-1',
  appId: 'project:p-1',
  type: 'project',
  title: '数据整理',
  project: { projectId: 'p-1', name: '数据整理' },
} as never

function Harness() {
  useDisplayNamesRegistry()
  return createElement('div', { 'data-testid': 'registry-host' })
}

const store = createStore()

function renderHarness() {
  render(createElement(Provider, { store }, createElement(Harness)))
}

describe('useDisplayNamesRegistry tombstones (POO-468 review m2)', () => {
  beforeEach(() => {
    pushes.length = 0
    store.set(sessionMetaMapAtom, new Map())
    store.set(openTabsAtom, [])
  })

  afterEach(() => {
    cleanup()
  })

  it('pushes resolved rows, sends a tombstone for a removed session, and does not re-send it', async () => {
    store.set(sessionMetaMapAtom, new Map([
      ['s1', meta('s1', '会话一', 'p-1')],
      ['s2', meta('s2', '会话二')],
    ]))
    store.set(openTabsAtom, [projectTab])
    renderHarness()

    await act(async () => { await waitForPushes(1) })
    expect(pushes.length).toBe(1)
    expect(pushes[0]).toEqual({
      s1: { projectName: '数据整理', sessionName: '会话一' },
      s2: { projectName: undefined, sessionName: '会话二' },
    })

    // s2 is DELETED and the project tab closed: the next push carries s2's
    // tombstone and s1 with only the projectName gone (retained on main).
    await act(async () => {
      store.set(sessionMetaMapAtom, new Map([['s1', meta('s1', '会话一', 'p-1')]]))
      store.set(openTabsAtom, [])
    })
    await waitForPushes(2)

    expect(pushes.length).toBe(2)
    expect(pushes[1]).toEqual({
      s1: { projectName: undefined, sessionName: '会话一' },
      s2: { deleted: true },
    })

    // An unrelated later change pushes NO s2 tombstone again (acked).
    await act(async () => {
      store.set(sessionMetaMapAtom, new Map([
        ['s1', meta('s1', '会话一改', 'p-1')],
      ]))
    })
    await waitForPushes(3)
    expect(pushes.length).toBe(3)
    expect(pushes[2]).toEqual({ s1: { projectName: undefined, sessionName: '会话一改' } })
  })

  it('an unchanged registry does not push again', async () => {
    await act(async () => {
      store.set(sessionMetaMapAtom, new Map([['s1', meta('s1', '会话一', 'p-1')]]))
      store.set(openTabsAtom, [projectTab])
    })
    renderHarness()
    await act(async () => { await waitForPushes(1) })
    expect(pushes.length).toBe(1)

    // Same values → identical JSON → the dedupe short-circuits (wait past
    // the debounce window to prove no SECOND push lands).
    await act(async () => {
      store.set(sessionMetaMapAtom, new Map([['s1', meta('s1', '会话一', 'p-1')]]))
    })
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(pushes.length).toBe(1)
  })
})
