/**
 * POO-265 U3b r1 (review M3 + minor 2) — `browser-overlay-control.ts`, the
 * capsule 接管 / 交还 / 停止 invoker. Zero tests in the unit before r1.
 *
 * Covered here:
 *  - LOCAL session keys: loopback `WsRpcClient` with the workspace-bound
 *    handshake; endpoint unregistered → reject (no hang, no client); connect
 *    failure → lastError + destroy; RPC rejection propagates + destroy.
 *  - REMOTE owner keys `remote:R:<sid>`: R is the REMOTE mirror id and MUST
 *    resolve back to the local workspace via `resolveWorkspaceIds`
 *    (`remoteServer.remoteWorkspaceId === R`) — the r1 fix; a locally unknown
 *    R or a workspace hit by LOCAL id without a remote server is a coded
 *    `BROWSER_NO_CAPABLE_CLIENT` error. connectToRemote receives the owning
 *    workspace's url/token/remoteWorkspaceId; r2 (review minor): a remote
 *    connect failure propagates the transport error, and a remote RPC
 *    rejection propagates with the client destroyed in the finally.
 *  - `parseBrowserOwnerKey` comes from server-core/domain (the U1b r2 single
 *    normalizer) — the local duplicate parser is gone.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'

const logs: string[] = []
const stub = (level: string) => (...a: unknown[]) => { logs.push(level + ' ' + a.map(String).join(' ')) }

mock.module('../logger', () => ({
  mainLog: { info: stub('info'), error: stub('error'), warn: stub('warn'), debug: stub('debug') },
  sessionLog: { info: stub('session.info'), error: stub('session.error'), warn: stub('session.warn'), debug: stub('session.debug') },
}))

// Local config as the app really stores it: the LOCAL id differs from the
// remote mirror id (remote workspaces get a generated local id).
const localWorkspaces = [
  { id: 'local-ws-01', name: 'Polo project', remoteServer: { url: 'wss://cloud.example.com', token: 'SECRET-TOKEN-REMOTE', remoteWorkspaceId: 'R-remote-77' } },
  { id: 'local-ws-02', name: 'Scratch', remoteServer: null as any },
]
let workspaceList: typeof localWorkspaces = localWorkspaces
// Keep every other export of shared/config intact — only the workspace list
// is pinned (the real getter would read the user's machine config).
const realConfig = await import('@polo-ai/shared/config')
mock.module('@polo-ai/shared/config', () => ({
  ...realConfig,
  getWorkspaces: () => workspaceList,
}))

class FakeWsRpcClient {
  static instances: FakeWsRpcClient[] = []
  listeners = new Set<(s: any) => void>()
  state: any = { status: 'idle' }
  invoke = mock(async (_channel: string, ..._args: unknown[]) => ({ mode: 'stopped' }))
  destroy = mock(() => {})
  connect = mock(() => {})
  constructor(public url: string, public opts: any) { FakeWsRpcClient.instances.push(this) }
  onConnectionStateChanged(cb: (s: any) => void) {
    this.listeners.add(cb)
    cb(this.state)
    return () => { this.listeners.delete(cb) }
  }
  getConnectionState() { return this.state }
  setState(patch: any) {
    this.state = { ...this.state, ...patch }
    for (const l of [...this.listeners]) l(this.state)
  }
}
mock.module('../../transport/client', () => ({ WsRpcClient: FakeWsRpcClient }))

const connectToRemote = mock(async (_url: string, _token: string, _ws?: string) => ({
  client: { invoke: mock(async () => ({ mode: 'taken_over' })), destroy: mock(() => {}) },
  error: null,
}))
mock.module('../handlers/workspace', () => ({ connectToRemote }))

const { createBrowserControlInvoker, setLocalServerEndpoint } = await import('../browser-overlay-control')
const { CodedError } = await import('@polo-ai/shared/protocol')

beforeEach(() => {
  FakeWsRpcClient.instances.length = 0
  connectToRemote.mockClear()
  logs.length = 0
  workspaceList = localWorkspaces
  setLocalServerEndpoint({ protocol: 'ws', port: 3411, token: 'SECRET-TOKEN-LOCAL' })
})

describe('POO-265 U3b r1: browser-overlay-control invoker', () => {
  it('M3: a REMOTE owner key (remote:R:sid) resolves R back to the local workspace and connects to ITS remote server', async () => {
    const invoke = createBrowserControlInvoker()
    const result = await invoke({ sessionKey: 'remote:R-remote-77:sess-1', workspaceId: 'R-remote-77', mode: 'taken_over' })

    expect(result).toEqual({ mode: 'taken_over' })
    expect(connectToRemote).toHaveBeenCalledTimes(1)
    const [url, token, mirrorId] = connectToRemote.mock.calls[0] as [string, string, string]
    expect(url).toBe('wss://cloud.example.com')
    expect(token).toBe('SECRET-TOKEN-REMOTE')
    expect(mirrorId).toBe('R-remote-77')
    // No loopback client was spun up for a remote session.
    expect(FakeWsRpcClient.instances).toHaveLength(0)
  })

  it('M3: a locally UNKNOWN remote workspace id is a coded BROWSER_NO_CAPABLE_CLIENT rejection (buttons fail loud, not silent)', async () => {
    const invoke = createBrowserControlInvoker()
    let caught: any = null
    try {
      await invoke({ sessionKey: 'remote:R-not-known:sess-1', workspaceId: 'R-not-known', mode: 'taken_over' })
    } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(CodedError)
    expect(caught.code).toBe('BROWSER_NO_CAPABLE_CLIENT')
    expect(String(caught.message)).toContain('R-not-known')
    expect(connectToRemote).not.toHaveBeenCalled()
  })

  it('M3: a REMOTE owner key carrying the LOCAL workspace id hits the record but finds NO remote server — same coded rejection', async () => {
    // U3b r2 (review minor): the previous spelling of this test used an id no
    // record matches, so it exercised the UNKNOWN-id branch while claiming the
    // "matched but remote-less" one. `remote:local-ws-01:sid` is the real
    // local-id hit: resolveWorkspaceIds matches the record by id, its
    // `remoteServer` is null → coded rejection, no connect attempt.
    workspaceList = [{ id: 'local-ws-01', name: 'Polo project', remoteServer: null as any }]
    const invoke = createBrowserControlInvoker()
    let caught: any = null
    try {
      await invoke({ sessionKey: 'remote:local-ws-01:sess-1', workspaceId: 'local-ws-01', mode: 'stopped' })
    } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(CodedError)
    expect(caught.code).toBe('BROWSER_NO_CAPABLE_CLIENT')
    expect(connectToRemote).not.toHaveBeenCalled()
  })

  it('M3 r2: a REMOTE connection failure propagates the transport error', async () => {
    // `as any` on the implementation: the mock's inferred type is pinned to
    // the default (connected-client) shape; the failure path returns
    // `{ client: null, error }` — the real `connectToRemote` union.
    connectToRemote.mockImplementationOnce((async () => ({ client: null, error: 'handshake refused (remote)' })) as any)
    const invoke = createBrowserControlInvoker()
    let caught: any = null
    try {
      await invoke({ sessionKey: 'remote:R-remote-77:sess-1', workspaceId: 'R-remote-77', mode: 'taken_over' })
    } catch (error) { caught = error }
    expect(caught?.message).toBe('handshake refused (remote)')
  })

  it('M3 r2: a REMOTE RPC rejection propagates and the remote client is destroyed in the finally', async () => {
    const remoteDestroy = mock(() => {})
    connectToRemote.mockImplementationOnce(async () => ({
      client: { invoke: mock(async () => { throw new Error('HANDLER_ERROR: remote scope') }), destroy: remoteDestroy },
      error: null,
    }))
    const invoke = createBrowserControlInvoker()
    let caught: any = null
    try {
      await invoke({ sessionKey: 'remote:R-remote-77:sess-1', workspaceId: 'R-remote-77', mode: 'none' })
    } catch (error) { caught = error }
    expect(caught?.message).toBe('HANDLER_ERROR: remote scope')
    expect(remoteDestroy).toHaveBeenCalledTimes(1)
  })

  it('LOCAL hit: connects to the loopback endpoint with the workspace-bound handshake and invokes the session', async () => {
    const invoke = createBrowserControlInvoker()
    const pending = invoke({ sessionKey: 'sess-9', workspaceId: 'local-ws-02', mode: 'stopped' })
    await Bun.sleep(1)
    const client = FakeWsRpcClient.instances.at(-1)!
    expect(client.url).toBe('ws://127.0.0.1:3411')
    expect(client.opts).toMatchObject({ token: 'SECRET-TOKEN-LOCAL', workspaceId: 'local-ws-02', mode: 'local', autoReconnect: false })
    client.setState({ status: 'connected' })
    const result = await pending
    expect(result).toEqual({ mode: 'stopped' })
    const { RPC_CHANNELS } = await import('../../shared/types')
    expect(client.invoke).toHaveBeenCalledWith(RPC_CHANNELS.sessions.BROWSER_CONTROL, 'sess-9', 'stopped')
    expect(client.destroy).toHaveBeenCalledTimes(1)
  })

  it('LOCAL: the endpoint not registered yet rejects without hanging and without creating a client', async () => {
    setLocalServerEndpoint(null)
    const invoke = createBrowserControlInvoker()
    const before = FakeWsRpcClient.instances.length
    let caught: any = null
    try {
      await invoke({ sessionKey: 'sess-9', workspaceId: 'local-ws-02', mode: 'stopped' })
    } catch (error) { caught = error }
    expect(caught?.message).toBe('Local server endpoint is not available yet')
    expect(FakeWsRpcClient.instances.length).toBe(before)
  })

  it('LOCAL: a failed connection rejects with the transport lastError and destroys the client', async () => {
    const invoke = createBrowserControlInvoker()
    const pending = invoke({ sessionKey: 'sess-9', workspaceId: 'local-ws-02', mode: 'stopped' })
    await Bun.sleep(1)
    const client = FakeWsRpcClient.instances.at(-1)!
    client.setState({ status: 'failed', lastError: { kind: 'network', message: 'boom (refused)' } })
    let caught: any = null
    try { await pending } catch (error) { caught = error }
    expect(caught?.message).toBe('boom (refused)')
    expect(client.destroy).toHaveBeenCalledTimes(1)
  })

  it('LOCAL: an RPC rejection propagates and the client is destroyed in the finally', async () => {
    const invoke = createBrowserControlInvoker()
    const pending = invoke({ sessionKey: 'sess-9', workspaceId: 'local-ws-02', mode: 'taken_over' })
    await Bun.sleep(1)
    const client = FakeWsRpcClient.instances.at(-1)!
    client.invoke = mock(async () => { throw new Error('HANDLER_ERROR: scope') })
    client.setState({ status: 'connected' })
    let caught: any = null
    try { await pending } catch (error) { caught = error }
    expect(caught?.message).toBe('HANDLER_ERROR: scope')
    expect(client.destroy).toHaveBeenCalledTimes(1)
  })

  it('minor 2: owner keys are parsed by the shared server-core normalizer; tokens never reach the log', async () => {
    const { parseBrowserOwnerKey } = await import('@polo-ai/server-core/domain')
    // The invoker's remote branch behaves EXACTLY like the shared parser says.
    expect(parseBrowserOwnerKey('remote:R-remote-77:sess-1')).toEqual({ workspaceId: 'R-remote-77', sessionId: 'sess-1' })
    const invoke = createBrowserControlInvoker()
    await invoke({ sessionKey: 'remote:R-remote-77:sess-1', workspaceId: 'R-remote-77', mode: 'none' })
    const joined = logs.join('\n')
    expect(joined).not.toContain('SECRET-TOKEN-LOCAL')
    expect(joined).not.toContain('SECRET-TOKEN-REMOTE')
    expect(joined).toContain('remote workspace R-remote-77 session sess-1')
  })
})
