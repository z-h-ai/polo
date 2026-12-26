/**
 * POO-486 review round — handler-level regression tests for
 * handlers/connectors.ts (POO-486 P1-4c / P1-5 / P1-6 / P2 dedupe).
 *
 * Runs ISOLATED (own process, the *.isolated.ts lane discipline): it pins
 * POLO_AI_CONFIG_DIR at a temp dir BEFORE any repo module loads, so every
 * connector store write, driver home dir and dws staging dir lands in the
 * temp root — never the developer's real ~/.polo-ai. 红线: the REAL CLIs and
 * the REAL network NEVER run here — the Feishu/DingTalk drivers are pointed
 * at fake shell scripts via POLO_AI_RESOURCES_BASE, and the WeChat gateway is
 * a double (its events are fired by hand).
 */

// ---- Environment pin: MUST run before any repo import (CONFIG_DIR const). ----
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo486-connectors-handler-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR
const RESOURCES_BASE = join(TEMP_CONFIG_DIR, 'resources-base')
process.env.POLO_AI_RESOURCES_BASE = RESOURCES_BASE

import { afterAll, describe, expect, mock, test } from 'bun:test'

// The connectors handler tree pulls the connector drivers → `electron` —
// stub the module (no handler test below runs inside a real Electron app).
mock.module('electron', () => ({
  app: { getPath: (name: string) => join(TEMP_CONFIG_DIR, `mock-${name}`) },
}))

const { registerConnectorHandlers, rebuildWechatWorkspaceMappings, sweepStaleConnectingRows } = await import('../handlers/connectors')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { connectorInstanceKey } = await import('@polo-ai/shared/connectors')
const { feishuHomeDirName, feishuHomeRootForTests } = await import('../connectors/feishu-driver')
const {
  readConnectorInstances,
  removeConnectorInstance,
  upsertConnectorInstance,
} = await import('@polo-ai/shared/connectors/storage')
const {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} = await import('@polo-ai/server-core/runtime/product-space-executions')
const { setTrustedProductSpaceAccountProvider } = await import('@polo-ai/server-core/handlers/rpc/trusted-product-space-account')
const { resetFeishuConnectorDriverForTests } = await import('../connectors/feishu-data-plane')
const { resetDingtalkConnectorDriverForTests: resetDingtalkDriver } = await import('../connectors/dingtalk-data-plane')

const ACCOUNT = 'acc-handler-test'
const SPACE = 'space-handler-test'
const WEB_CONTENTS_ID = 4242

// ---------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------

interface PushRecord { channel: string; payload: Record<string, unknown> }

function makeFakeServer() {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>()
  const pushes: PushRecord[] = []
  const server = {
    handle: (channel: string, fn: (...args: any[]) => Promise<any>) => handlers.set(channel, fn),
    push: (channel: string, _target: unknown, ...payload: unknown[]) => {
      pushes.push({ channel, payload: payload[0] as Record<string, unknown> })
    },
  }
  return {
    server,
    handlers,
    pushes,
    /** CHANGED pushes that carry a terminal connect failure. */
    failurePushes: () => pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED && p.payload.lastConnectFailure),
    call: (channel: string, ...args: unknown[]) => {
      const fn = handlers.get(channel)
      if (!fn) throw new Error(`no handler for ${channel}`)
      return fn({ webContentsId: WEB_CONTENTS_ID }, ...args)
    },
  }
}

/** Executable fake CLI under the resources base the default drivers resolve. */
function writeFakeCli(relative: string, script: string): void {
  const dir = join(RESOURCES_BASE, 'resources', 'bin', `${process.platform}-${process.arch}`)
  mkdirSync(dir, { recursive: true })
  const cliPath = join(dir, relative)
  writeFileSync(cliPath, script, { mode: 0o755 })
  chmodSync(cliPath, 0o755)
}

const FEISHU_CONNECTED_CLI = `#!/bin/sh
case "$1 $2" in
  "config init")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    exec sleep 30
    ;;
  "auth status")
    echo '{"authorized":true}'
    ;;
  *)
    exit 1
    ;;
esac
`

const FEISHU_CLI_EXIT_CLI = `#!/bin/sh
if [ "$1 $2" = "config init" ]; then
  echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
  exit 2
fi
exit 1
`

// The WeChat messaging-gateway double: captures the event subscriber, lets the
// test fire gateway events by hand.
const wechatTest = {
  subscriber: null as null | ((workspaceId: string, event: any) => void),
  startCalls: [] as string[],
  registry: null as unknown,
}
function makeMessagingRegistry() {
  wechatTest.subscriber = null
  wechatTest.startCalls = []
  wechatTest.registry = {
    subscribeWechatEvents: (handler: (workspaceId: string, event: any) => void) => {
      wechatTest.subscriber = handler
      return () => {}
    },
    startWechatConnect: async (workspaceId: string) => {
      wechatTest.startCalls.push(workspaceId)
    },
    disconnectPlatform: async () => {},
  }
  return wechatTest.registry
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const WORKSPACES = ['ws-main']

async function freshHarness() {
  // Fresh driver singletons per harness; temp driver homes so tests never
  // observe each other's staged state.
  resetFeishuConnectorDriverForTests()
  resetDingtalkDriver()
  rmSync(join(TEMP_CONFIG_DIR, 'connectors', 'feishu-home'), { recursive: true, force: true })
  rmSync(join(TEMP_CONFIG_DIR, 'connectors', 'dingtalk-home'), { recursive: true, force: true })
  const h = makeFakeServer()
  const openExternalCalls: Array<{ url: string; source: string }> = []
  ;(h as Record<string, unknown>).openExternalCalls = openExternalCalls
  registerConnectorHandlers(h.server as never, {
    windowManager: {
      getWorkspaceForWindow: (id: number) => (id === WEB_CONTENTS_ID ? WORKSPACES[0] : null),
      openExternalUrl: (url: string, source: string) => {
        openExternalCalls.push({ url, source })
      },
    } as never,
    messagingRegistry: makeMessagingRegistry() as never,
  })
  return h
}

// Trusted scope: the provider + the runtime fence the handlers derive from.
setTrustedProductSpaceAccountProvider(async () => ACCOUNT)
setRuntimeActiveProductSpace(SPACE, 'enterprise')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

afterAll(() => {
  setTrustedProductSpaceAccountProvider(() => Promise.resolve(null))
  resetProductSpaceExecutionRegistryForTests()
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true })
})

describe('connectors handler (POO-486 P1-4c / P1-5 / P1-6 review round)', () => {
  test('P1-5: a CLI-missing connect fails the RPC WITHOUT leaving a connecting row', async () => {
    // No fake CLI written yet — the default resolution finds nothing.
    const h = await freshHarness()
    let thrown: unknown = null
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu')
    } catch (error) {
      thrown = error
    }
    expect(thrown instanceof Error && thrown.message).toBe('CONNECT_CLI_MISSING')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
    expect(rows.some(row => row.connectorId === 'feishu' && row.status === 'connecting')).toBe(false)
  })

  test('P1-5: the dingtalk flip-first branch still leaves NO row on a CLI-missing connect', async () => {
    const h = await freshHarness()
    let thrown: unknown = null
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT, 'dingtalk')
    } catch (error) {
      thrown = error
    }
    expect(thrown instanceof Error && thrown.message).toBe('CONNECT_CLI_MISSING')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
    expect(rows.some(row => row.connectorId === 'dingtalk')).toBe(false)
  })

  test('reopen (Today pattern): a second connect on a LIVE feishu session re-opens the same page, no error, one row', async () => {
    // A live login round whose page URL was admitted — the window the user
    // may have closed by accident.
    writeFakeCli('lark-cli', `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    exec sleep 30
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    ;;
  "auth status --json")
    echo '{"appId":"c","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
    ;;
esac
`)
    const h = await freshHarness()
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
    expect(row.status).toBe('connecting')
    // The page admission is async (probe → login round) — wait for it.
    const openExternalCalls = ((h as Record<string, unknown>).openExternalCalls ?? []) as Array<{ url: string; source: string }>
    let admitted = false
    for (let i = 0; i < 60 && !admitted; i++) {
      admitted = openExternalCalls.some(c => c.source === 'connector-feishu')
      if (!admitted) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(admitted).toBe(true)
    // The second connect rides the LIVE session: same row, no error, and the
    // page re-opens through the funnel.
    const row2 = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
    expect(row2.status).toBe('connecting')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
    expect(rows.filter(r => r.connectorId === 'feishu')).toHaveLength(1)
    expect(openExternalCalls.filter(c => c.source === 'connector-feishu').length).toBeGreaterThanOrEqual(2)
  })

  test('P1-5: the row flips only AFTER the driver session exists, then connected lands', async () => {
    writeFakeCli('lark-cli', FEISHU_CONNECTED_CLI)
    const h = await freshHarness()
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
    expect(row.status).toBe('connecting')
    // The connect outcome lands through the wired session: the fake CLI is
    // already authorized, so the very first poll flips the row green.
    let connected = false
    for (let i = 0; i < 100 && !connected; i++) {
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      connected = rows.some(row => row.connectorId === 'feishu' && row.status === 'connected')
      if (!connected) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(connected).toBe(true)
    const greenPush = h.pushes.find(p =>
      p.channel === RPC_CHANNELS.connectors.CHANGED
      && (p.payload.instances as Array<{ status: string }>)?.some(i => i.status === 'connected'))
    expect(greenPush).toBeDefined()
  })

  test('P1-5: cancel — a DISCONNECT during connecting cancels the live session and clears the card', async () => {
    // A login child that idles (never authorizes) keeps the session live.
    writeFakeCli('lark-cli', `#!/bin/sh
case "$1 $2" in
  "config init")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    exec sleep 30
    ;;
  "auth status")
    echo '{"authorized":false}'
    ;;
esac
`)
    const h = await freshHarness()
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
    expect(row.status).toBe('connecting')
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'feishu')).toBe(false)
    const after = h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED)
    const last = after[after.length - 1]
    expect((last?.payload.instances as Array<{ connectorId: string }>)?.some(i => i.connectorId === 'feishu')).toBe(false)
  })

  test('P1-5: the boot sweep zeroes stale connecting rows', async () => {
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wecom', status: 'connecting' })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connecting' })
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.status === 'connecting')).toBe(true)
    sweepStaleConnectingRows(ACCOUNT)
    const rows = readConnectorInstances(ACCOUNT, SPACE)
    expect(rows.some(row => row.status === 'connecting')).toBe(false)
    // A CONNECTED row is never swept (only the spinning ones are).
    upsertConnectorInstance(ACCOUNT, `${SPACE}-keep`, { connectorId: 'feishu', status: 'connected' })
    sweepStaleConnectingRows(ACCOUNT)
    expect(readConnectorInstances(ACCOUNT, `${SPACE}-keep`).some(row => row.connectorId === 'feishu')).toBe(true)
    removeConnectorInstance(ACCOUNT, `${SPACE}-keep`, 'feishu')
  })

  test('P1-4c: a FAILED feishu session burns the instance home (cli_exit, tokens never linger)', async () => {
    writeFakeCli('lark-cli', FEISHU_CLI_EXIT_CLI)
    const h = await freshHarness()
    await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu')
    const home = join(feishuHomeRootForTests(), feishuHomeDirName(connectorInstanceKey(ACCOUNT, SPACE, 'feishu')))
    let homeGone = false
    for (let i = 0; i < 100 && !homeGone; i++) {
      homeGone = !existsSync(home)
      if (!homeGone) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(homeGone).toBe(true)
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'feishu')).toBe(false)
  })

  test('P1-3: a FAILED dingtalk session burns its instance home too (staged dws, temp run root)', async () => {
    writeFakeCli('dws', `#!/bin/sh
if [ "$1 $2" = "auth login" ]; then
  echo '{"verification_url":"https://login.dingtalk.com/device?code=fake"}'
  exit 3
fi
exit 1
`)
    const h = await freshHarness()
    await h.call(RPC_CHANNELS.connectors.CONNECT, 'dingtalk')
    const home = join(TEMP_CONFIG_DIR, 'connectors', 'dingtalk-home', encodeURIComponent(connectorInstanceKey(ACCOUNT, SPACE, 'dingtalk')))
    let homeGone = false
    for (let i = 0; i < 100 && !homeGone; i++) {
      homeGone = !existsSync(home)
      if (!homeGone) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(homeGone).toBe(true)
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'dingtalk')).toBe(false)
  })

  test('P1-6: CONNECT registers the workspace mapping; gateway events reconcile the card; the double announcement toasts once', async () => {
    const h = await freshHarness()
    await h.call(RPC_CHANNELS.connectors.CONNECT, 'wechat')
    expect(wechatTest.startCalls).toEqual([WORKSPACES[0]])
    expect(wechatTest.subscriber).not.toBeNull()

    // The gateway announces the SAME death twice (error while connecting →
    // unavailable after): the failure push (and with it the renderer toast)
    // fires exactly ONCE — the first removal consumed the failure, the
    // second finds no row and stays silent.
    wechatTest.subscriber!(WORKSPACES[0], { type: 'error', message: 'worker exited on startup' })
    wechatTest.subscriber!(WORKSPACES[0], { type: 'unavailable', reason: 'auth', message: 'binding rejected' })
    const failures = h.failurePushes()
    expect(failures).toHaveLength(1)
    const failure = failures[0]!.payload.lastConnectFailure as { connectorId: string; reason: string }
    expect(failure.connectorId).toBe('wechat')
    expect(failure.reason).toBe('network_error')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'wechat')).toBe(false)
  })

  test('P1-6: the boot re-seed maps gateway events back onto their card (restored binding)', async () => {
    const h = await freshHarness()
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected', connectedAt: new Date().toISOString() })
    // Boot re-seed: the (workspace → space) mapping is rebuilt from the store.
    rebuildWechatWorkspaceMappings(WORKSPACES, { accountId: ACCOUNT, productSpaceId: SPACE })
    expect(wechatTest.subscriber).not.toBeNull()
    wechatTest.subscriber!(WORKSPACES[0], { type: 'disconnected', retriable: false, reason: 'logged_out' })
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'wechat')).toBe(false)
    const failures = h.failurePushes()
    expect(failures).toHaveLength(1)
    expect((failures[0]!.payload.lastConnectFailure as { reason: string }).reason).toBe('auth_failed')
  })

  test('P1-6: an unknown workspace without a wechat row is ignored (no fabricated rows)', async () => {
    const h = await freshHarness()
    expect(wechatTest.subscriber).not.toBeNull()
    wechatTest.subscriber!('ws-never-connected', { type: 'unavailable', reason: 'network', message: 'no route' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'wechat')).toBe(false)
    expect(h.failurePushes()).toHaveLength(0)
  })
})
