/**
 * RemoteBrowserPaneManager unit tests.
 *
 * Verifies wire packaging, host-client gating, and screenshot byte round-trip.
 * Uses a fake RpcServer instead of a real WS pair — we only care about the
 * BrowserCapabilityRequest shape that the bridge produces.
 */

import { describe, it, expect } from 'bun:test'
import { RemoteBrowserPaneManager } from '../RemoteBrowserPaneManager'
import { CLIENT_BROWSER_INVOKE, type BrowserCapabilityRequest } from '../../transport'
import type { RpcServer } from '../../transport/types'
import { CodedError } from '@polo-ai/shared/protocol'

interface FakeServerCall {
  clientId: string
  channel: string
  args: unknown[]
}

function createFakeServer(opts?: {
  invokeImpl?: (call: FakeServerCall) => unknown
  capabilityClients?: Set<string>
}): { server: RpcServer; calls: FakeServerCall[] } {
  const calls: FakeServerCall[] = []
  const server: RpcServer = {
    handle() {},
    push() {},
    async invokeClient(clientId, channel, ...args) {
      const call = { clientId, channel, args }
      calls.push(call)
      return opts?.invokeImpl?.(call) ?? undefined
    },
    hasClientCapability(clientId) {
      return opts?.capabilityClients?.has(clientId) ?? true
    },
    findClientsWithCapability() {
      return opts?.capabilityClients ? [...opts.capabilityClients] : []
    },
  }
  return { server, calls }
}

describe('RemoteBrowserPaneManager — wire packaging', () => {
  it('packages async methods into a BrowserCapabilityRequest with sessionId + workspaceId', async () => {
    const { server, calls } = createFakeServer({ invokeImpl: () => ({ url: 'https://x', title: 't' }) })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })
    await bridge.navigate('inst-1', 'https://example.com')

    expect(calls).toHaveLength(1)
    const c = calls[0]!
    expect(c.clientId).toBe('client-A')
    expect(c.channel).toBe(CLIENT_BROWSER_INVOKE)
    const req = c.args[0] as BrowserCapabilityRequest
    expect(req.v).toBe(1)
    expect(req.method).toBe('navigate')
    expect(req.sessionId).toBe('sess-1')
    expect(req.workspaceId).toBe('ws-1')
    expect(req.args).toEqual(['inst-1', 'https://example.com'])
  })

  it('createForSessionAsync awaits the WS round-trip and returns the resolved id', async () => {
    const { server } = createFakeServer({ invokeImpl: () => 'browser-7' })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })
    const id = await bridge.createForSessionAsync('sess-1', { show: true })
    expect(id).toBe('browser-7')
  })

  it('throws BROWSER_NO_CAPABLE_CLIENT when no host client is connected', async () => {
    const { server } = createFakeServer()
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => null,
    })

    let caught: unknown
    try {
      await bridge.navigate('inst-1', 'https://example.com')
    } catch (err) {
      caught = err
    }
    expect((caught as { code?: string }).code).toBe('BROWSER_NO_CAPABLE_CLIENT')
  })

  it('treats visual teardown as a no-op without a desktop browser host', async () => {
    const { server, calls } = createFakeServer()
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => null,
    })

    await bridge.clearVisualsForSession('sess-1')
    expect(calls).toHaveLength(0)
  })

  it('throws BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED for uploadFile', async () => {
    const { server, calls } = createFakeServer()
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    let caught: unknown
    try {
      await bridge.uploadFile('inst-1', 'ref', ['/some/file'])
    } catch (err) {
      caught = err
    }
    expect((caught as { code?: string }).code).toBe('BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED')
    expect(calls).toHaveLength(0)  // never hits the wire
  })

  it('throws CAPABILITY_UNAVAILABLE when host client does not advertise the capability', async () => {
    const { server } = createFakeServer({ capabilityClients: new Set([]) })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',  // returns id, but server says they lack the cap
    })

    let caught: unknown
    try {
      await bridge.navigate('inst-1', 'https://example.com')
    } catch (err) {
      caught = err
    }
    expect((caught as { code?: string }).code).toBe('CAPABILITY_UNAVAILABLE')
  })
})

describe('RemoteBrowserPaneManager — screenshot wire conversion', () => {
  it('converts Uint8Array imageBytes → Buffer', async () => {
    const sample = new Uint8Array([1, 2, 3, 4, 5])
    const { server } = createFakeServer({
      invokeImpl: () => ({ imageBytes: sample, imageFormat: 'png', metadata: { ok: true } }),
    })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    const result = await bridge.screenshot('inst-1')
    expect(Buffer.isBuffer(result.imageBuffer)).toBe(true)
    expect(Array.from(result.imageBuffer)).toEqual([1, 2, 3, 4, 5])
    expect(result.imageFormat).toBe('png')
    expect(result.metadata).toEqual({ ok: true })
  })

  it('handles wire arrival as serialized {data} object (structured-clone variant)', async () => {
    const { server } = createFakeServer({
      invokeImpl: () => ({ imageBytes: { data: [9, 8, 7] }, imageFormat: 'jpeg' }),
    })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    const result = await bridge.screenshot('inst-1')
    expect(Array.from(result.imageBuffer)).toEqual([9, 8, 7])
    expect(result.imageFormat).toBe('jpeg')
  })
})

describe('RemoteBrowserPaneManager — sync stubs', () => {
  it('listInstances (sync) returns []; listInstancesAsync hits the wire', async () => {
    const { server, calls } = createFakeServer({ invokeImpl: () => [] })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })
    expect(bridge.listInstances()).toEqual([])
    expect(calls).toHaveLength(0)

    await bridge.listInstancesAsync()
    expect(calls).toHaveLength(1)
    expect((calls[0]!.args[0] as BrowserCapabilityRequest).method).toBe('listInstances')
  })
})

// ---------------------------------------------------------------------------
// POO-265 U3a (decision C/L): the optional setAgentControlState capability.
// Old desktops answer HANDLER_ERROR ("Unknown browser capability method") —
// the bridge degrades to clearAgentControl and never surfaces the failure to
// the RPC caller. r1 m6: the degradation requires the old desktop's exact
// signature (code AND message); any other failure is warn-logged and
// swallowed WITHOUT degradation (degrading a new desktop's own bug would
// unlock the page visually while the server-side gate keeps blocking).
// ---------------------------------------------------------------------------

describe('RemoteBrowserPaneManager — setAgentControlState capability (U3a)', () => {
  async function flushMicrotasks() {
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  it('packages the optional capability method with (sessionId, mode)', async () => {
    const { server, calls } = createFakeServer()
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    bridge.setAgentControlState('sess-1', 'taken_over')
    await flushMicrotasks()

    expect(calls).toHaveLength(1)
    const req = calls[0]!.args[0] as BrowserCapabilityRequest
    expect(req.v).toBe(1)
    expect(req.method).toBe('setAgentControlState')
    expect(req.sessionId).toBe('sess-1')
    expect(req.workspaceId).toBe('ws-1')
    expect(req.args).toEqual(['sess-1', 'taken_over'])
  })

  it('degrades to clearAgentControl when an old desktop answers HANDLER_ERROR — and does not throw', async () => {
    const { server, calls } = createFakeServer({
      invokeImpl: (call) => {
        const req = call.args[0] as BrowserCapabilityRequest
        if (req.method === 'setAgentControlState') {
          throw new CodedError('HANDLER_ERROR', 'Unknown browser capability method: setAgentControlState')
        }
        return undefined
      },
    })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    expect(() => bridge.setAgentControlState('sess-1', 'stopped')).not.toThrow()
    await flushMicrotasks()

    const methods = calls.map(c => (c.args[0] as BrowserCapabilityRequest).method)
    expect(methods).toEqual(['setAgentControlState', 'clearAgentControl'])
    const degrade = calls[1]!.args[0] as BrowserCapabilityRequest
    expect(degrade.args).toEqual(['sess-1'])
  })

  it('a non-HANDLER_ERROR failure is swallowed without degradation (next awaited call surfaces it)', async () => {
    const { server, calls } = createFakeServer({
      invokeImpl: () => {
        throw new CodedError('BROWSER_NO_CAPABLE_CLIENT', 'host went away')
      },
    })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    expect(() => bridge.setAgentControlState('sess-1', 'taken_over')).not.toThrow()
    await flushMicrotasks()

    expect(calls).toHaveLength(1)
    expect((calls[0]!.args[0] as BrowserCapabilityRequest).method).toBe('setAgentControlState')
  })

  it('a HANDLER_ERROR from a NEW desktop (different message) is NOT degraded and is warn-logged (r1 m6)', async () => {
    const { server, calls } = createFakeServer({
      invokeImpl: () => {
        // A bug in the NEW desktop's own setAgentControlState handler —
        // degrading this to clearAgentControl would unlock the page visually
        // while the server-side gate keeps blocking.
        throw new CodedError('HANDLER_ERROR', 'desktop handler crashed')
      },
    })
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => 'client-A',
    })

    const warns: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warns.push(args) }
    try {
      expect(() => bridge.setAgentControlState('sess-1', 'taken_over')).not.toThrow()
      await flushMicrotasks()
    } finally {
      console.warn = originalWarn
    }

    const methods = calls.map(c => (c.args[0] as BrowserCapabilityRequest).method)
    expect(methods).toEqual(['setAgentControlState'])
    expect(warns.length).toBeGreaterThan(0)
    expect(String(warns[0])).toContain('setAgentControlState')
  })

  it('does not reach the wire without a host client', async () => {
    const { server, calls } = createFakeServer()
    const bridge = new RemoteBrowserPaneManager({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      rpcServer: server,
      getHostClient: () => null,
    })

    bridge.setAgentControlState('sess-1', 'taken_over')
    await flushMicrotasks()

    expect(calls).toHaveLength(0)
  })
})
