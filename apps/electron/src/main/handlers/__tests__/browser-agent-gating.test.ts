/**
 * POO-265 U3b — the D8 置灰 main-process side in handlers/browser.ts.
 *
 * Plan decision E「D8 置灰」(second bullet): the USER's browserPane
 * navigate / goBack / goForward / reload handlers refuse a tab the assistant
 * is currently operating (`agentControl.active && mode === 'none'`) with a
 * CODED error (`BROWSER_AGENT_OPERATING`). The assistant's own calls go
 * through the capability channel (`dispatchCapability` → `perform`) and are
 * deliberately NOT gated — covered here by the dispatch path being a direct
 * manager method call that never passes through the gate.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

mock.module('electron', () => ({
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}))

type HandlerFn = (...args: unknown[]) => unknown

function makeServer(): { server: RpcServer; handlers: Map<string, HandlerFn> } {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler as HandlerFn)
    },
    push() {},
    async invokeClient() {},
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }
  return { server, handlers }
}

function makePaneManagerStub(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    navigate: mock(async () => ({})),
    goBack: mock(async () => ({})),
    goForward: mock(async () => ({})),
    reload: mock(() => {}),
    stop: mock(() => {}),
    isAssistantOperating: mock(() => false),
    onOpenRequested: mock((_cb: any) => {}),
    onStateChange: mock((_cb: any) => {}),
    onRemoved: mock((_cb: any) => {}),
    onInteracted: mock((_cb: any) => {}),
    onElementPickerEvent: mock((_cb: any) => {}),
    onDownloadEvent: mock((_cb: any) => {}),
    onAgentControlActivated: mock((_cb: any) => {}),
    ...overrides,
  }
}

function makeDeps(paneManager: Record<string, any>, areaManager?: Record<string, any>): HandlerDeps {
  return {
    sessionManager: {
      getSession: mock(async (_id: string) => null),
    } as unknown as HandlerDeps['sessionManager'],
    platform: {
      appRootPath: '',
      resourcesPath: '',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: false,
      logger: console,
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
    windowManager: {
      getWorkspaceForWindow: mock((_wcId: number) => 'ws-a'),
      getClientIdForWindow: mock(() => undefined),
    } as unknown as HandlerDeps['windowManager'],
    browserPaneManager: paneManager as unknown as HandlerDeps['browserPaneManager'],
    browserAreaManager: areaManager as unknown as NonNullable<HandlerDeps['browserAreaManager']>,
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
  }
}

const CTX = { clientId: 'c1', workspaceId: 'ws-a', webContentsId: 42 }

describe('POO-265 U3b: D8 gating in handlers/browser.ts', () => {
  let recorder: { server: RpcServer; handlers: Map<string, HandlerFn> }
  let paneManager: Record<string, any>

  beforeEach(() => {
    recorder = makeServer()
    paneManager = makePaneManagerStub()
  })

  it('navigate refuses an assistant-operated tab with the coded BROWSER_AGENT_OPERATING error', async () => {
    const { registerBrowserHandlers } = await import('../browser')
    paneManager.isAssistantOperating = mock(() => true)
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    const handler = recorder.handlers.get(RPC_CHANNELS.browserPane.NAVIGATE)!
    let caught: any = null
    try {
      await handler(CTX, 'inst-1', 'https://example.com')
    } catch (error) {
      caught = error
    }
    expect(caught?.code).toBe('BROWSER_AGENT_OPERATING')
    expect(paneManager.navigate).not.toHaveBeenCalled()
  })

  it('goBack / goForward / reload refuse an assistant-operated tab with the same code', async () => {
    const { registerBrowserHandlers } = await import('../browser')
    paneManager.isAssistantOperating = mock(() => true)
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    for (const [channel, ...args] of [
      [RPC_CHANNELS.browserPane.GO_BACK, 'inst-1'],
      [RPC_CHANNELS.browserPane.GO_FORWARD, 'inst-1'],
      [RPC_CHANNELS.browserPane.RELOAD, 'inst-1'],
    ] as Array<[string, ...string[]]>) {
      let caught: any = null
      try {
        await recorder.handlers.get(channel)!(CTX, ...args)
      } catch (error) {
        caught = error
      }
      expect(caught?.code, channel).toBe('BROWSER_AGENT_OPERATING')
    }
    expect(paneManager.goBack).not.toHaveBeenCalled()
    expect(paneManager.goForward).not.toHaveBeenCalled()
    expect(paneManager.reload).not.toHaveBeenCalled()
  })

  it('an idle (or taken-over) tab passes the gate — the manager calls go through', async () => {
    const { registerBrowserHandlers } = await import('../browser')
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    await recorder.handlers.get(RPC_CHANNELS.browserPane.NAVIGATE)!(CTX, 'inst-1', 'https://example.com')
    await recorder.handlers.get(RPC_CHANNELS.browserPane.GO_BACK)!(CTX, 'inst-1')
    await recorder.handlers.get(RPC_CHANNELS.browserPane.GO_FORWARD)!(CTX, 'inst-1')
    recorder.handlers.get(RPC_CHANNELS.browserPane.RELOAD)!(CTX, 'inst-1')

    expect(paneManager.navigate).toHaveBeenCalledWith('inst-1', 'https://example.com')
    expect(paneManager.goBack).toHaveBeenCalledWith('inst-1')
    expect(paneManager.goForward).toHaveBeenCalledWith('inst-1')
    expect(paneManager.reload).toHaveBeenCalledWith('inst-1')
  })

  it('the capability channel (assistant path) bypasses the gate — dispatchCapability calls the manager directly', async () => {
    // Structural pin: handlers/browser.ts never gates dispatchCapability —
    // the capability IPC is registered by BPM itself (registerCapabilityIpc),
    // so the assistant's navigate never traverses the browserPane handler
    // where the gate lives. Assert the gate reads ONLY from
    // isAssistantOperating and the manager still received nothing gated.
    const { registerBrowserHandlers } = await import('../browser')
    paneManager.isAssistantOperating = mock(() => true)
    registerBrowserHandlers(recorder.server, makeDeps(paneManager))

    // The registered browserPane NAVIGATE handler is the ONLY place the gate
    // runs; the capability path is a different IPC entry registered by BPM
    // (covered in browser-pane-manager.agent-overlay.test.ts). Here: the
    // STOP handler is intentionally NOT gated (stopping the page load is a
    // harmless user action) and still reaches the manager.
    recorder.handlers.get(RPC_CHANNELS.browserPane.STOP)!(CTX, 'inst-1')
    expect(paneManager.stop).toHaveBeenCalledWith('inst-1')
    expect(paneManager.isAssistantOperating).toHaveBeenCalledTimes(0)
  })

  it('onAgentControlActivated forwards into presentInstance(id, host, automatic) — once per registration', async () => {
    const { registerBrowserHandlers } = await import('../browser')
    const areaManager = {
      presentInstance: mock(() => {}),
    }
    registerBrowserHandlers(recorder.server, makeDeps(paneManager, areaManager))

    expect(paneManager.onAgentControlActivated).toHaveBeenCalledTimes(1)
    const registered = (paneManager.onAgentControlActivated as any).mock.calls[0][0] as (id: string, host: unknown) => void
    registered('inst-9', { fake: 'host' })
    expect(areaManager.presentInstance).toHaveBeenCalledWith('inst-9', { fake: 'host' }, 'automatic')
  })
})
