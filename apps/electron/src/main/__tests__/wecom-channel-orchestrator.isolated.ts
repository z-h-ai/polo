/**
 * POO-516 V11 — the wecom channel orchestrator (the feishu orchestrator's
 * lifecycle mirror), isolated per the lane discipline:
 * POLO_AI_CONFIG_DIR pinned to a temp dir BEFORE any repo module loads.
 *
 * Covers (镜像飞书编排器用例):
 *   - 连接注册: handleWecomConnected merges the row (messaging ready, NO
 *     owner — the claim flow lands it) and registers the bridged adapter;
 *   - 断开顺序: disconnectWecomChannel cancels the session then unregisters
 *     ('wecom'), and the row stays with the caller;
 *   - 启动恢复: a connected row with readable credentials restarts the
 *     channel; credentials unreadable → 孤儿清理 (row removed + pushed);
 *   - 互踢: onDisconnected('kicked') removes the row with the kicked push
 *     (人话提示 reason);
 *   - 巡检不注销 lives in the gateway suite
 *     (packages/messaging-gateway/src/__tests__/gateway-wecom-channel.test.ts
 *     — the sweep never unregisters a wecom external adapter).
 *
 * The driver session runs against the V10 FAKE socket — the real wss://
 * channel never runs here.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo516-wecom-channel-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR

mock.module('electron', () => ({
  ipcMain: { handle: () => {}, on: () => {} },
  app: { isPackaged: false, getPath: () => TEMP_CONFIG_DIR, quit: () => {} },
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null, getAllWindows: () => [] },
  webContents: { fromId: () => undefined, getAllWebContents: () => [] },
  nativeTheme: { shouldUseDarkColors: false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({}) },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
  BrowserView: class {},
}))

import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import type { PlatformType } from '@polo-ai/messaging-gateway'
import {
  WecomConnectorDriver,
  type WecomConnectSession,
  type WecomCredentials,
  type WecomSocket,
} from '../connectors/wecom-driver'
import {
  configureWecomChannelOrchestrator,
  getWecomChannelOrchestrator,
  resetWecomChannelOrchestratorForTests,
  type WecomChannelScope,
} from '../connectors/wecom-channel-orchestrator'

const SCOPE: WecomChannelScope = { accountId: 'acc-orch', productSpaceId: 'space-orch' }
const WS = 'ws-wecom-orch'
const CREDENTIALS: WecomCredentials = { botId: 'bot-orch', secret: 'sec-orch' }

class OrchFakeSocket implements WecomSocket {
  readonly sent: string[] = []
  closed = false
  private openCb: (() => void) | null = null
  private messageCb: ((data: string) => void) | null = null
  private errorCb: ((error: Error) => void) | null = null
  private closeCb: ((code: number, reason: string) => void) | null = null
  send(data: string): void { this.sent.push(data) }
  close(): void { this.closed = true; this.closeCb?.(1000, 'closed') }
  onOpen(cb: () => void): void { this.openCb = cb }
  onMessage(cb: (data: string) => void): void { this.messageCb = cb }
  onError(cb: (error: Error) => void): void { this.errorCb = cb }
  onClose(cb: (code: number, reason: string) => void): void { this.closeCb = cb }
  open(): void { this.openCb?.() }
  acceptAuth(): void {
    const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
    this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode: 0, errmsg: 'ok' }))
  }
  /** Test drives: the server KICKS the channel (互踢 close code). */
  kick(code = 4000): void {
    this.closeCb?.(code, 'kicked')
  }
  /** Test drives: the server answers the auth frame with an error. */
  rejectAuth(errcode: number, errmsg: string): void {
    const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
    this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode, errmsg }))
  }
  /** Test drives: push ONE post-auth server frame into the consumer loop. */
  pushFrame(data: string): void {
    this.messageCb?.(data)
  }
}

import { connectorStoreFileName, readConnectorInstances as storeRead } from '@polo-ai/shared/connectors/storage'

function rowStorePath(): string {
  // The REAL store layout (shared/connectors/storage): the encodeURIComponent
  // file name under <CONFIG_DIR>/connectors/, versioned spaces map inside.
  return join(TEMP_CONFIG_DIR, 'connectors', connectorStoreFileName(SCOPE.accountId))
}

function readRows(): ConnectionInstance[] {
  // Read through the STORE (the versioned shape), never by hand.
  return storeRead(SCOPE.accountId, SCOPE.productSpaceId)
}

function writeRows(instances: ConnectionInstance[]): void {
  const dir = join(TEMP_CONFIG_DIR, 'connectors')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(
    rowStorePath(),
    JSON.stringify({ version: 1, spaces: { [SCOPE.productSpaceId]: instances } }, null, 2),
    'utf-8',
  )
}

const pushed: Array<{ instances?: ConnectionInstance[]; lastConnectFailure?: { connectorId: string; reason: string } }> = []
const fakeServer = {
  push: jest.fn((_channel: unknown, _target: unknown, payload: { instances?: ConnectionInstance[]; lastConnectFailure?: { connectorId: string; reason: string } }) => {
    pushed.push(payload)
  }),
}
const registryCalls: Array<{ op: 'register' | 'unregister'; platform?: PlatformType }> = []
const fakeRegistry = {
  registerExternalAdapter: jest.fn(async (_workspaceId: string, _adapter: unknown) => {}),
  unregisterExternalAdapter: jest.fn(async (_workspaceId: string, platform: PlatformType) => {
    registryCalls.push({ op: 'unregister', platform })
  }),
}
const fakeLogger = {
  info: () => {}, warn: () => {}, error: () => {},
  child: () => fakeLogger,
}

let sockets: OrchFakeSocket[]
let credentialResult: WecomCredentials | null

beforeEach(() => {
  sockets = []
  credentialResult = CREDENTIALS
  pushed.length = 0
  registryCalls.length = 0
  rmSync(join(TEMP_CONFIG_DIR, 'connectors'), { recursive: true, force: true })
  fakeRegistry.registerExternalAdapter.mockClear()
  fakeRegistry.unregisterExternalAdapter.mockClear()
  fakeServer.push.mockClear()
  resetWecomChannelOrchestratorForTests()
  configureWecomChannelOrchestrator({
    server: fakeServer as never,
    registry: fakeRegistry,
    resolveCredentials: async () => credentialResult,
    enableMessaging: true,
    logger: fakeLogger,
  })
})

afterEach(() => {
  resetWecomChannelOrchestratorForTests()
})

/** A REAL V10 driver session driven to connected against the fake socket. */
async function startConnectedSession(): Promise<{ session: WecomConnectSession; socket: OrchFakeSocket }> {
  const socket = new OrchFakeSocket()
  sockets.push(socket)
  const driver = new WecomConnectorDriver({
    socketFactory: () => socket,
    wsUrl: 'wss://openws.fake',
    authTimeoutMs: 2_000,
    respondTimeoutMs: 300,
    reconnectDelayMs: 30,
  })
  const session = driver.startConnect(
    SCOPE.accountId,
    SCOPE.productSpaceId,
    CREDENTIALS,
    getWecomChannelOrchestrator().wecomConnectHooks(WS, SCOPE),
  )
  socket.open()
  socket.acceptAuth()
  await session.done
  return { session, socket }
}

describe('wecom channel orchestrator (POO-516 V11, 镜像飞书编排器)', () => {
  test('连接注册: row merges messaging ready WITHOUT owner; the bridged adapter registers', async () => {
    writeRows([{ connectorId: 'wecom', status: 'connecting' } as ConnectionInstance])
    const { session } = await startConnectedSession()
    await getWecomChannelOrchestrator().handleWecomConnected(WS, SCOPE, session)

    const row = readRows().find(r => r.connectorId === 'wecom')
    expect(row?.status).toBe('connected')
    expect(row?.messaging?.state).toBe('ready')
    // NO owner: the robot's master claims via the owner gate (认主码位).
    expect(row?.owner).toBeUndefined()
    // The bridged adapter registered over the gateway door.
    expect(fakeRegistry.registerExternalAdapter).toHaveBeenCalledTimes(1)
    expect(fakeRegistry.registerExternalAdapter.mock.calls[0]?.[0]).toBe(WS)
    // The live channel carries the session.
    expect(getWecomChannelOrchestrator().getLiveChannel(SCOPE)?.session).toBe(session)
    // NO welcome for wecom — the owner speaks first (no outbound at all here;
    // the sendText delegate goes through sendWecomResponse only on replies).
    expect(getWecomChannelOrchestrator().wantsMessagingStage()).toBe(true)
    // pushes fired for the merge + the re-read.
    expect(pushed.length).toBeGreaterThanOrEqual(1)
  })

  test('断开顺序: session.cancel → adapter unregister (wecom) → row untouched (caller owns it)', async () => {
    writeRows([{ connectorId: 'wecom', status: 'connected' } as ConnectionInstance])
    const { session, socket } = await startConnectedSession()
    await getWecomChannelOrchestrator().handleWecomConnected(WS, SCOPE, session)
    expect(socket.closed).toBe(false)

    await getWecomChannelOrchestrator().disconnectWecomChannel(WS, SCOPE)

    // 停消费: the session cancelled (socket closed by the driver).
    expect(socket.closed).toBe(true)
    void session
    // 注销: the adapter unregistered with platform 'wecom'.
    expect(registryCalls.some(call => call.op === 'unregister' && call.platform === 'wecom')).toBe(true)
    // The row stays with the caller (the DISCONNECT handler removes it).
    expect(readRows().find(r => r.connectorId === 'wecom')?.status).toBe('connected')
    expect(getWecomChannelOrchestrator().getLiveChannel(SCOPE)).toBeUndefined()
  })

  test('启动恢复: connected row + readable credentials restart the channel (messaging ready)', async () => {
    writeRows([{ connectorId: 'wecom', status: 'connected', connectedAt: new Date().toISOString() } as ConnectionInstance])
    await getWecomChannelOrchestrator().restoreChannelsForActiveSpace(WS, SCOPE, CREDENTIALS)

    // The channel started (a live session exists) and the row marked ready.
    expect(getWecomChannelOrchestrator().getLiveChannel(SCOPE)).toBeDefined()
    const row = readRows().find(r => r.connectorId === 'wecom')
    expect(row?.messaging?.state).toBe('ready')
    expect(fakeRegistry.registerExternalAdapter).toHaveBeenCalledTimes(1)
  })

  test('孤儿清理: credentials unreadable → the connected row is removed with the push', async () => {
    writeRows([{ connectorId: 'wecom', status: 'connected', connectedAt: new Date().toISOString() } as ConnectionInstance])
    credentialResult = null
    await getWecomChannelOrchestrator().restoreChannelsForActiveSpace(WS, SCOPE, await (async () => credentialResult)())

    expect(readRows().find(r => r.connectorId === 'wecom')).toBeUndefined()
    expect(pushed.length).toBeGreaterThanOrEqual(1)
    expect(getWecomChannelOrchestrator().getLiveChannel(SCOPE)).toBeUndefined()
  })

  test('互踢: onDisconnected(kicked) removes the row with the kicked push (人话提示 reason)', async () => {
    writeRows([{ connectorId: 'wecom', status: 'connected', connectedAt: new Date().toISOString() } as ConnectionInstance])
    const { session, socket } = await startConnectedSession()
    await getWecomChannelOrchestrator().handleWecomConnected(WS, SCOPE, session)

    // The robot connected elsewhere → the server kicks with the classified
    // close code; the driver fires onDisconnected('kicked') immediately.
    socket.kick(4000)
    await new Promise(resolve => setTimeout(resolve, 40))

    expect(readRows().find(r => r.connectorId === 'wecom')).toBeUndefined()
    const failure = pushed.find(payload => payload.lastConnectFailure)?.lastConnectFailure
    expect(failure?.connectorId).toBe('wecom')
    expect(failure?.reason).toBe('kicked')
    expect(getWecomChannelOrchestrator().getLiveChannel(SCOPE)).toBeUndefined()
  })

  test('权限拒绝 (V10 分类穿透): a first-connect subscribe rejection settles permission_denied', async () => {
    const socket = new OrchFakeSocket()
    sockets.push(socket)
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    const session = driver.startConnect(SCOPE.accountId, SCOPE.productSpaceId, CREDENTIALS, {})
    socket.open()
    // The admin never enabled the smart-robot permission → the classified errcode.
    socket.rejectAuth(48001, 'api unauthorized')
    const outcome = await session.done
    expect(outcome).toMatchObject({ outcome: 'failed', reason: 'permission_denied' })
  })

  test('入站门: the driver onInbound hook feeds the adopted adapter (V10 假 socket 事件)', async () => {
    writeRows([{ connectorId: 'wecom', status: 'connecting' } as ConnectionInstance])
    const { session, socket } = await startConnectedSession()
    const orchestrator = getWecomChannelOrchestrator()
    await orchestrator.handleWecomConnected(WS, SCOPE, session)

    // A V10 callback frame arrives (the fake socket feeding the consumer loop).
    socket.pushFrame(JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'cb-1' },
      body: {
        msgid: 'msg-1', msg_type: 'text', chattype: 'single',
        from: { userid: 'ENCRYPTED::user1' },
        text: { content: '帮我看一下部署清单' },
        response: { rsp_data: 'echo-1' },
      },
    }))
    await new Promise(resolve => setTimeout(resolve, 30))
    // The adapter door is wired (the gateway registered it); the inbound was
    // EMITTED into it — no crash and the channel's lastResponse remembered
    // the echo blob for the next reply.
    const channel = orchestrator.getLiveChannel(SCOPE)
    expect(channel?.lastResponse.get('ENCRYPTED::user1')).toEqual({ rsp_data: 'echo-1' })
  })
})

