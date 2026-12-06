/**
 * POO-265 U4a — useBrowserAreaSync: broadcast → atom wiring, the action
 * surface over `window.electronAPI.browserArea` / `browserControl`, the
 * webui no-op path and unmount unsubscription.
 *
 * Real jotai atoms run on a REAL provider store (the atoms are plain, no
 * atomFamily); only the electron boundary is stubbed. Isolated happy-dom
 * render (shared-process pattern). Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-browser-area-sync.interaction.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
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

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

import type { AgentBrowserControlMode } from '@polo-ai/shared/agent/browser-tools'
import type { BrowserAreaInfo } from '../../../shared/types'

function makeTab(id: string, overrides?: Partial<BrowserAreaInfo['tabs'][number]>): BrowserAreaInfo['tabs'][number] {
  return { id, kind: 'web', role: 'user', title: `Tab ${id}`, url: `https://example.com/${id}`, ...overrides }
}

function makeArea(sessionId: string, overrides?: Partial<BrowserAreaInfo>): BrowserAreaInfo {
  return {
    workspaceId: 'ws-a',
    remoteWorkspaceId: null,
    sessionId,
    tabs: [makeTab('t1')],
    activeTabId: 't1',
    collapsed: false,
    recentlyClosed: [],
    popout: null,
    ...overrides,
  }
}

// --- electronAPI stub ---------------------------------------------------------

type AreaHandlerName = 'state' | 'removed' | 'flash' | 'control'

function installElectronApi(options?: { withBrowserArea?: boolean; withBrowserControl?: boolean }) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const unsubscribeCounts = { state: 0, removed: 0, flash: 0, control: 0, pane: 0 }
  const handlers: Record<AreaHandlerName, ((payload: any) => void) | undefined> = {
    state: undefined,
    removed: undefined,
    flash: undefined,
    control: undefined,
  }
  let paneHandler: ((info: any) => void) | undefined
  const withArea = options?.withBrowserArea !== false
  const withControl = options?.withBrowserControl !== false
  const listResult: BrowserAreaInfo[] = [
    makeArea('sess-a'),
    makeArea('sess-b', { workspaceId: 'ws-other' }),
  ]

  const browserArea = withArea
    ? {
        list: async () => listResult,
        openUrl: async (input: Record<string, unknown>) => {
          calls.push({ name: 'openUrl', args: input })
          return makeArea(String(input.sessionId))
        },
        openNewTab: async (input: Record<string, unknown>) => {
          calls.push({ name: 'openNewTab', args: input })
          return makeArea(String(input.sessionId))
        },
        activateTab: async (input: Record<string, unknown>) => {
          calls.push({ name: 'activateTab', args: input })
          return makeArea(String(input.sessionId))
        },
        closeTab: async (input: Record<string, unknown>) => {
          calls.push({ name: 'closeTab', args: input })
          return makeArea(String(input.sessionId))
        },
        restoreClosedTab: async (input: Record<string, unknown>) => {
          calls.push({ name: 'restoreClosedTab', args: input })
          return makeArea(String(input.sessionId))
        },
        moveTab: async (input: Record<string, unknown>) => {
          calls.push({ name: 'moveTab', args: input })
          return makeArea(String(input.sessionId))
        },
        setCollapsed: async (input: Record<string, unknown>) => {
          calls.push({ name: 'setCollapsed', args: input })
          return makeArea(String(input.sessionId))
        },
        setActiveSession: async (input: Record<string, unknown>) => {
          calls.push({ name: 'setActiveSession', args: input })
        },
        setAreaFocus: async (input: Record<string, unknown>) => {
          calls.push({ name: 'setAreaFocus', args: input })
        },
        setControlSupported: async (input: Record<string, unknown>) => {
          calls.push({ name: 'setControlSupported', args: input })
        },
        onStateChanged: (cb: (payload: any) => void) => {
          handlers.state = cb
          return () => {
            unsubscribeCounts.state += 1
          }
        },
        onRemoved: (cb: (payload: any) => void) => {
          handlers.removed = cb
          return () => {
            unsubscribeCounts.removed += 1
          }
        },
        onFlashTab: (cb: (payload: any) => void) => {
          handlers.flash = cb
          return () => {
            unsubscribeCounts.flash += 1
          }
        },
        onControlChanged: (cb: (payload: any) => void) => {
          handlers.control = cb
          return () => {
            unsubscribeCounts.control += 1
          }
        },
      }
    : undefined

  const browserControl = withControl
    ? async (sessionId: string, mode: AgentBrowserControlMode) => {
        calls.push({ name: 'setBrowserControl', args: { sessionId, mode } })
        return { mode }
      }
    : undefined

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      isChannelAvailable: () => withControl,
      browserArea,
      // U3a review: the entry lands as `setBrowserControl` on the ElectronAPI
      // surface; until then it is simply ABSENT (withBrowserControl: false)
      // and every control action must be a no-op.
      setBrowserControl: browserControl,
      browserPane: {
        onStateChanged: (cb: (info: any) => void) => {
          paneHandler = cb
          return () => {
            unsubscribeCounts.pane += 1
          }
        },
      },
    },
  })

  return { calls, unsubscribeCounts, handlers, emitPaneState: (info: any) => paneHandler?.(info) }
}

// --- harness -------------------------------------------------------------------

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { useBrowserAreaSync, BROWSER_AREA_FLASH_MS } = await import('../use-browser-area-sync')
const { browserAreaMirrorsAtom, areaKey, upsertAreaInfo } = await import('@/atoms/browser-area')

type Controls = ReturnType<typeof useBrowserAreaSync>
const controlsRef: { current: Controls | null } = { current: null }

function mountHost(options?: { currentSessionId?: string | null; activeWorkspaceId?: string | null; remoteWorkspaceId?: string | null }) {
  const store = createStore()
  function Host() {
    controlsRef.current = useBrowserAreaSync({
      currentSessionId: options?.currentSessionId !== undefined ? options.currentSessionId : 'sess-a',
      activeWorkspaceId: options?.activeWorkspaceId !== undefined ? options.activeWorkspaceId : 'ws-a',
      remoteWorkspaceId: options?.remoteWorkspaceId !== undefined ? options.remoteWorkspaceId : null,
    })
    return null
  }
  render(createElement(Provider, { store }, createElement(Host)))
  return store
}

function mirrorOf(store: ReturnType<typeof createStore>, sessionId: string) {
  return store.get(browserAreaMirrorsAtom).get(areaKey('ws-a', sessionId)) ?? null
}

beforeEach(() => {
  controlsRef.current = null
})

afterEach(() => {
  cleanup()
})

describe('useBrowserAreaSync (POO-265 U4a)', () => {
  it('seeds mirrors from list() filtered by the double workspace id, and reports control support', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()
    await Promise.resolve()

    const mirrorIds = Array.from(store.get(browserAreaMirrorsAtom).keys())
    expect(mirrorIds).toEqual([areaKey('ws-a', 'sess-a')])
    // decision L: the renderer reports take-over UI support for the current conversation
    const supported = electron.calls.find((c) => c.name === 'setControlSupported')
    expect(supported?.args).toEqual({ sessionId: 'sess-a', supported: true })
    expect(mirrorOf(store, 'sess-a')?.agentControl.supported).toBe(true)
  })

  it('STATE_CHANGED lands in the mirror for the matching workspace and skips other workspaces', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    act(() => electron.handlers.state?.(makeArea('sess-a', { collapsed: true })))
    act(() => electron.handlers.state?.(makeArea('sess-x', { workspaceId: 'ws-other' })))

    expect(mirrorOf(store, 'sess-a')?.info.collapsed).toBe(true)
    expect(store.get(browserAreaMirrorsAtom).has(areaKey('ws-other', 'sess-x'))).toBe(false)
  })

  it('REMOVED drops exactly the matching area', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    act(() => electron.handlers.removed?.({ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-a' }))
    expect(store.get(browserAreaMirrorsAtom).size).toBe(0)
  })

  it('FLASH_TAB sets a mark and the timer expires it', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    act(() => electron.handlers.flash?.({ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-a', tabId: 't1' }))
    expect(mirrorOf(store, 'sess-a')?.flashingTabIds).toEqual(['t1'])

    await new Promise((resolve) => setTimeout(resolve, BROWSER_AREA_FLASH_MS + 150))
    expect(mirrorOf(store, 'sess-a')?.flashingTabIds).toEqual([])
  })

  it('CONTROL_CHANGED sets the mode (workspaceId is the hosting-server id)', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    act(() => electron.handlers.control?.({ workspaceId: 'ws-a', sessionId: 'sess-a', mode: 'taken_over' }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('taken_over')

    act(() => electron.handlers.control?.({ workspaceId: 'ws-a', sessionId: 'sess-a', mode: 'none' }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('none')
  })

  it('browserPane agent tab agentControlActive sets and clears active (mode untouched)', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    act(() => electron.emitPaneState({
      id: 't1', role: 'agent', kind: 'web', boundSessionId: 'sess-a', ownerSessionId: 'sess-a',
      workspaceId: 'ws-a', agentControlActive: true,
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(true)
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('none')

    act(() => electron.emitPaneState({
      id: 't1', role: 'agent', kind: 'web', boundSessionId: 'sess-a', ownerSessionId: 'sess-a',
      workspaceId: 'ws-a', agentControlActive: false,
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(false)

    // non-agent tabs never touch the control state
    act(() => electron.emitPaneState({
      id: 't9', role: 'user', boundSessionId: 'sess-a', workspaceId: 'ws-a', agentControlActive: true,
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(false)
  })

  it('a pane snapshot carrying agentControlMode is the HOLDING truth: active=true and the mode follows the field (r1 M4 / U3b)', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    // holding + taken over
    act(() => electron.emitPaneState({
      id: 't1', role: 'agent', kind: 'web', boundSessionId: 'sess-a', ownerSessionId: 'sess-a',
      workspaceId: 'ws-a', agentControlActive: false, agentControlMode: 'taken_over',
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(true)
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('taken_over')

    // holding + stopped
    act(() => electron.emitPaneState({
      id: 't1', role: 'agent', kind: 'web', boundSessionId: 'sess-a', ownerSessionId: 'sess-a',
      workspaceId: 'ws-a', agentControlMode: 'stopped',
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(true)
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('stopped')

    // released: the field disappears (old snapshot shape) → the desktop flag rules again
    act(() => electron.emitPaneState({
      id: 't1', role: 'agent', kind: 'web', boundSessionId: 'sess-a', ownerSessionId: 'sess-a',
      workspaceId: 'ws-a', agentControlActive: false,
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(false)
    // the last mode stays until the next CONTROL_CHANGED
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('stopped')
  })

  it('the holding derivation also resolves through the REMOTE workspace id (r1 m4)', async () => {
    const electron = installElectronApi()
    const store = mountHost({ activeWorkspaceId: 'ws-a', remoteWorkspaceId: 'ws-r' })
    await Promise.resolve()
    // seed the mirror with a remote-hosted area entry
    act(() => {
      store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), makeArea('sess-a', { remoteWorkspaceId: 'ws-r' })))
    })

    act(() => electron.emitPaneState({
      id: 't1', role: 'agent', kind: 'web', boundSessionId: 'sess-a', ownerSessionId: 'sess-a',
      workspaceId: 'ws-r', agentControlMode: 'taken_over',
    }))
    expect(mirrorOf(store, 'sess-a')?.agentControl.active).toBe(true)
    expect(mirrorOf(store, 'sess-a')?.agentControl.mode).toBe('taken_over')
  })

  it('each action reaches electronAPI.browserArea with the exact request payload and returns the mirror', async () => {
    const electron = installElectronApi()
    mountHost()
    const controls = controlsRef.current!
    await Promise.resolve()

    const returned = await controls.openUrl('sess-a', 'https://example.com', 'background')
    expect(returned?.sessionId).toBe('sess-a')
    await controls.openNewTab('sess-a')
    await controls.activateTab('sess-a', 't2')
    await controls.closeTab('sess-a', 't1')
    await controls.restoreClosedTab('sess-a')
    await controls.moveTab('sess-a', 't1', 2)
    await controls.setCollapsed('sess-a', true)
    await controls.setActiveSession('sess-a')
    await controls.setAreaFocus('sess-a', true)
    await controls.setControlSupported('sess-a', false)

    const argOf = (name: string, index = 0) => {
      const hits = electron.calls.filter((c) => c.name === name)
      return hits[index]?.args
    }
    expect(argOf('openUrl')).toEqual({ sessionId: 'sess-a', url: 'https://example.com', activation: 'background' })
    expect(argOf('openNewTab')).toEqual({ sessionId: 'sess-a' })
    expect(argOf('activateTab')).toEqual({ sessionId: 'sess-a', tabId: 't2' })
    expect(argOf('closeTab')).toEqual({ sessionId: 'sess-a', tabId: 't1' })
    expect(argOf('restoreClosedTab')).toEqual({ sessionId: 'sess-a' })
    expect(argOf('moveTab')).toEqual({ sessionId: 'sess-a', tabId: 't1', toIndex: 2 })
    expect(argOf('setCollapsed')).toEqual({ sessionId: 'sess-a', collapsed: true })
    expect(argOf('setActiveSession')).toEqual({ sessionId: 'sess-a' })
    expect(argOf('setAreaFocus')).toEqual({ sessionId: 'sess-a', focused: true })
    expect(argOf('setControlSupported', 1)).toEqual({ sessionId: 'sess-a', supported: false })
  })

  it('takeOver / handBack / stop go through the browserControl RPC with the right mode', async () => {
    const electron = installElectronApi()
    mountHost()
    const controls = controlsRef.current!
    await Promise.resolve()

    await expect(controls.takeOver('sess-a')).resolves.toBe('taken_over')
    await expect(controls.stop('sess-a')).resolves.toBe('stopped')
    await expect(controls.handBack('sess-a')).resolves.toBe('none')

    const controlCalls = electron.calls.filter((c) => c.name === 'setBrowserControl')
    expect(controlCalls.map((c) => c.args)).toEqual([
      { sessionId: 'sess-a', mode: 'taken_over' },
      { sessionId: 'sess-a', mode: 'stopped' },
      { sessionId: 'sess-a', mode: 'none' },
    ])
  })

  it('a rejecting setBrowserControl resolves null without throwing', async () => {
    installElectronApi()
    mountHost()
    const controls = controlsRef.current!
    await Promise.resolve()
    const api = (window.electronAPI as any).setBrowserControl
    ;(window.electronAPI as any).setBrowserControl = async () => {
      throw new Error('PRODUCT_SPACE_CONTEXT_REQUIRED')
    }
    await expect(controls.takeOver('sess-a')).resolves.toBeNull()
    ;(window.electronAPI as any).setBrowserControl = api
  })

  it('a missing setBrowserControl entry (surface not landed yet) no-ops every control action', async () => {
    installElectronApi({ withBrowserArea: true, withBrowserControl: false })
    const store = mountHost()
    await Promise.resolve()
    const controls = controlsRef.current!
    await expect(controls.takeOver('sess-a')).resolves.toBeNull()
    await expect(controls.stop('sess-a')).resolves.toBeNull()
    await expect(controls.handBack('sess-a')).resolves.toBeNull()
    // area requests still work; the reported support reflects the missing RPC
    await expect(controls.openNewTab('sess-a')).resolves.toBeTruthy()
    expect(mirrorOf(store, 'sess-a')?.agentControl.supported).toBe(false)
  })

  it('without browserArea (webui) everything is a no-op and nothing throws', async () => {
    installElectronApi({ withBrowserArea: false, withBrowserControl: false })
    const store = mountHost()
    await Promise.resolve()
    await Promise.resolve()

    expect(store.get(browserAreaMirrorsAtom).size).toBe(0)
    const controls = controlsRef.current!
    await expect(controls.openUrl('s', 'https://x')).resolves.toBeNull()
    await expect(controls.openNewTab('s')).resolves.toBeNull()
    await expect(controls.activateTab('s', 't')).resolves.toBeNull()
    await expect(controls.closeTab('s', 't')).resolves.toBeNull()
    await expect(controls.restoreClosedTab('s')).resolves.toBeNull()
    await expect(controls.moveTab('s', 't', 0)).resolves.toBeNull()
    await expect(controls.setCollapsed('s', true)).resolves.toBeNull()
    await expect(controls.setActiveSession('s')).resolves.toBeUndefined()
    await expect(controls.setAreaFocus('s', true)).resolves.toBeUndefined()
    await expect(controls.setControlSupported('s', true)).resolves.toBeUndefined()
    await expect(controls.takeOver('s')).resolves.toBeNull()
    await expect(controls.handBack('s')).resolves.toBeNull()
    await expect(controls.stop('s')).resolves.toBeNull()
    expect(store.get(browserAreaMirrorsAtom).size).toBe(0)
  })

  it('unmount unsubscribes every broadcast listener', async () => {
    const electron = installElectronApi()
    mountHost()
    await Promise.resolve()
    await Promise.resolve()

    cleanup()
    // flash timers from this mount are cleared on unmount too
    expect(electron.unsubscribeCounts).toEqual({ state: 1, removed: 1, flash: 1, control: 1, pane: 1 })
  })

  it('unmount drops pending FLASH_TAB marks from the mirror (r1 m6)', async () => {
    const electron = installElectronApi()
    const store = mountHost()
    await Promise.resolve()

    act(() => electron.handlers.flash?.({ workspaceId: 'ws-a', remoteWorkspaceId: null, sessionId: 'sess-a', tabId: 't1' }))
    expect(mirrorOf(store, 'sess-a')?.flashingTabIds).toEqual(['t1'])

    cleanup()
    // the marks lived in the module-level mirror — unmount must not leave them lit
    expect(mirrorOf(store, 'sess-a')?.flashingTabIds).toEqual([])
  })
})
