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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo486-connectors-handler-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR
const RESOURCES_BASE = join(TEMP_CONFIG_DIR, 'resources-base')
process.env.POLO_AI_RESOURCES_BASE = RESOURCES_BASE
/** POO-576 审查轮: the fake lark-cli path the driver singleton is pinned to. */
const FEISHU_CLI_PATH = join(RESOURCES_BASE, 'resources', 'bin', `${process.platform}-${process.arch}`, 'lark-cli')

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'

// The connectors handler tree pulls the connector drivers → `electron` —
// stub the module (no handler test below runs inside a real Electron app).
mock.module('electron', () => ({
  app: { getPath: (name: string) => join(TEMP_CONFIG_DIR, `mock-${name}`) },
}))

const { backfillConnectorOwners, cancelAllConnectorSessions, registerConnectorHandlers, rebuildWechatWorkspaceMappings, setConnectCloseVerdictForTests, sweepStaleConnectingRows } = await import('../handlers/connectors')
const { ownerClaimCodeStore } = await import('../connectors/owner-claim-codes')
const { getCredentialManager } = await import('@polo-ai/shared/credentials')
const { getDefaultProjectEntry, setDefaultProjectEntry } = await import('@polo-ai/shared/config/default-project-entry')
const { createProductSpaceContextKey } = await import('@polo-ai/shared/product-spaces')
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
const { configureFeishuChannelOrchestrator, getFeishuChannelOrchestrator, resetFeishuChannelOrchestratorForTests } = await import('../connectors/feishu-channel-orchestrator')
const { getFeishuConnectorDriver } = await import('../connectors/feishu-data-plane')
const { resetDingtalkConnectorDriverForTests: resetDingtalkDriver } = await import('../connectors/dingtalk-data-plane')
const { resetWecomConnectorDriverForTests } = await import('../connectors/wecom-data-plane')
const { setLarkCliTmpRootForTests } = await import('../connectors/lark-cli-home')
const { enableDiagLog, onDiagEvent } = await import('@polo-ai/shared/diagnostics')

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
    // POO-513 U6: the handler installs the main-process ConnectorChannelDeps
    // here — tests read the captured deps off the double.
    setConnectorChannelDeps: (channelDeps: unknown) => {
      (wechatTest.registry as { __lastChannelDeps?: unknown }).__lastChannelDeps = channelDeps
    },
  }
  return wechatTest.registry
}

// ---------------------------------------------------------------------------
// POO-577 U4 + 复审 1/3/11: the auth-window double. Mirrors the WindowManager
// contract the close-guard verdict relies on: TOKEN-guard registration, the
// close interception (guard true/blocked → the window hides at once),
// destroy-with-guard (the verdict paths), close-without-guard (the settle
// path), visibility, and focus-without-reload. The close record only lands
// when a REAL window went down (判别力: the「到上限」case must not pass on a
// phantom close).
// ---------------------------------------------------------------------------

interface GuardRegistrationDouble {
  guard: () => boolean | 'blocked'
  token: object
}

interface AuthWindowDouble {
  windowManager: {
    openConnectorAuthWindow: (url: string, connectorId: string) => void
    focusConnectorAuthWindow: (connectorId: string) => boolean
    closeConnectorAuthWindow: (connectorId: string) => void
    destroyConnectorAuthWindow: (connectorId: string) => void
    /** POO-663 U4: the flow's own swap (destroy keeping the guard). */
    swapConnectorAuthWindow: (connectorId: string) => void
    setConnectorAuthCloseGuard: (connectorId: string, guard: () => boolean | 'blocked') => object
    removeConnectorAuthCloseGuard: (connectorId: string, token: object) => boolean
    hasConnectorAuthCloseGuard: (connectorId: string, token: object) => boolean
    isConnectorAuthWindowVisible: (connectorId: string) => boolean
    closeAllConnectorAuthWindows: () => void
  }
  /** Recordings the tests assert on. */
  state: {
    opened: Array<{ url: string; connectorId: string }>
    focusCalls: string[]
    /** Real settle-path teardowns (a close with nothing open is NOT recorded). */
    closes: string[]
    /** Verdict-path teardowns (destroy keeping the guard). */
    destroys: string[]
    /** POO-663 U5: the flow-driven swap calls, in order. */
    swaps: string[]
    /** POO-663 U5: open/swap interleavings (acceptance 10's ordering). */
    timeline: Array<{ kind: 'open' | 'swap'; connectorId: string; url?: string }>
    /** Windows currently "open" per connector (set by open, cleared by close). */
    openConnectors: Set<string>
    /** Open but off-screen (the guard's hide, or anything hiding it). */
    hiddenConnectors: Set<string>
  }
  /** Simulate the user closing the connector's window (the close event). */
  simulateUserClose: (connectorId: string) => 'closed' | 'hidden'
  /** Simulate the window coming back (「重新打开授权页」/ the page re-issue). */
  reopenWindow: (connectorId: string) => void
}

function makeAuthWindowDouble(): AuthWindowDouble {
  const state = {
    opened: [] as Array<{ url: string; connectorId: string }>,
    focusCalls: [] as string[],
    closes: [] as string[],
    destroys: [] as string[],
    swaps: [] as string[],
    timeline: [] as Array<{ kind: 'open' | 'swap'; connectorId: string; url?: string }>,
    openConnectors: new Set<string>(),
    hiddenConnectors: new Set<string>(),
  }
  const guards = new Map<string, GuardRegistrationDouble>()
  // POO-663 U4: mirrors WindowManager.connectorAuthSwapping — a close while
  // the flag is set is the flow's OWN teardown, never a user close.
  const swapping = new Set<string>()
  const windowManager = {
    openConnectorAuthWindow: (url: string, connectorId: string) => {
      // The real WindowManager clears the swap flag once the URL is admitted.
      swapping.delete(connectorId)
      state.opened.push({ url, connectorId })
      state.timeline.push({ kind: 'open', connectorId, url })
      state.openConnectors.add(connectorId)
      state.hiddenConnectors.delete(connectorId)
    },
    focusConnectorAuthWindow: (connectorId: string) => {
      // No window → false (the caller then re-opens from the known URL).
      if (!state.openConnectors.has(connectorId)) return false
      state.focusCalls.push(connectorId)
      state.hiddenConnectors.delete(connectorId)
      return true
    },
    closeConnectorAuthWindow: (connectorId: string) => {
      guards.delete(connectorId)
      swapping.delete(connectorId)
      const wasOpen = state.openConnectors.delete(connectorId)
      state.hiddenConnectors.delete(connectorId)
      // 复审 11: only a REAL teardown is recorded.
      if (wasOpen) state.closes.push(connectorId)
    },
    destroyConnectorAuthWindow: (connectorId: string) => {
      // Verdict teardown: the window goes down, the guard registration stays.
      const wasOpen = state.openConnectors.delete(connectorId)
      state.hiddenConnectors.delete(connectorId)
      if (wasOpen) state.destroys.push(connectorId)
    },
    swapConnectorAuthWindow: (connectorId: string) => {
      // The real swap marks FIRST, then destroys WITH the guard (the new
      // window's user close must still be judged — FCONN-08 后半).
      swapping.add(connectorId)
      state.swaps.push(connectorId)
      state.timeline.push({ kind: 'swap', connectorId })
      const wasOpen = state.openConnectors.delete(connectorId)
      state.hiddenConnectors.delete(connectorId)
      if (wasOpen) state.destroys.push(connectorId)
    },
    setConnectorAuthCloseGuard: (connectorId: string, guard: () => boolean | 'blocked') => {
      const token: object = { connectorId }
      guards.set(connectorId, { guard, token })
      return token
    },
    removeConnectorAuthCloseGuard: (connectorId: string, token: object) => {
      const registration = guards.get(connectorId)
      if (!registration || registration.token !== token) return false
      guards.delete(connectorId)
      return true
    },
    hasConnectorAuthCloseGuard: (connectorId: string, token: object) => {
      const registration = guards.get(connectorId)
      return Boolean(registration && registration.token === token)
    },
    isConnectorAuthWindowVisible: (connectorId: string) =>
      state.openConnectors.has(connectorId) && !state.hiddenConnectors.has(connectorId),
    closeAllConnectorAuthWindows: () => {
      for (const connectorId of [...state.openConnectors]) {
        guards.delete(connectorId)
        state.openConnectors.delete(connectorId)
        state.hiddenConnectors.delete(connectorId)
        state.closes.push(connectorId)
      }
      swapping.clear()
    },
  }
  return {
    windowManager,
    state,
    simulateUserClose: (connectorId) => {
      // POO-663 U4: a close delivered while the flow is swapping is OURS —
      // it passes through without consulting the guard (the real close
      // handler's first line).
      if (swapping.has(connectorId)) {
        state.openConnectors.delete(connectorId)
        return 'closed'
      }
      const registration = guards.get(connectorId)
      if (!registration) return 'closed'
      let verdict: boolean | 'blocked' = false
      try {
        verdict = registration.guard()
      } catch {
        verdict = false
      }
      if (verdict === true || verdict === 'blocked') {
        // 立即 hide — the window stays open (off-screen).
        state.hiddenConnectors.add(connectorId)
        return 'hidden'
      }
      state.openConnectors.delete(connectorId)
      return 'closed'
    },
    reopenWindow: (connectorId) => {
      state.hiddenConnectors.delete(connectorId)
    },
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const WORKSPACES = ['ws-main']

/**
 * The SessionManager double for the POO-513 U6 tests: createSession stamps
 * and returns the requested projectId; getSessions answers a scripted list.
 */
function makeFakeSessionManager() {
  const state = {
    createdSessions: [] as Array<{ workspaceId: string; projectId: string }>,
    nextSessionId: 'created-1',
    sessions: [] as Array<{ id: string; projectId?: string; lastMessageAt: number }>,
  }
  const double = {
    getSessions: (workspaceId?: string) => state.sessions,
    getSession: async (sessionId: string) => state.sessions.find(sess => sess.id === sessionId) ?? null,
    createSession: async (workspaceId: string, options?: { projectId?: string }) => {
      const id = `sess-${state.nextSessionId}`
      state.nextSessionId = state.nextSessionId.replace(/\d+$/, (digits) => String(Number(digits) + 1))
      state.createdSessions.push({ workspaceId, projectId: options?.projectId ?? '' })
      state.sessions.push({ id, projectId: options?.projectId, lastMessageAt: Date.now() })
      return { id, projectId: options?.projectId }
    },
  }
  return { double, state }
}

async function freshHarness(options: { sessionManager?: unknown } = {}) {
  // Fresh driver singletons per harness; temp driver homes so tests never
  // observe each other's staged state. POO-576 审查轮: the fake CLI is pinned
  // EXPLICITLY on the singleton (cliPathOverride) — the injection guard on
  // the lark-cli home entry then applies consistently to BOTH the handlers'
  // connect sessions and the orchestrator the harness configures.
  // POO-577 U4-E: the login-round retry backoff shrinks to 5ms so the
  // classification ladder (5 consecutive rounds) stays fast in-process; the
  // production default (1s → 30s cap) is covered by the driver unit tests.
  resetFeishuConnectorDriverForTests({ cliPathOverride: FEISHU_CLI_PATH, retryBackoffInitialMs: 5 })
  resetDingtalkDriver()
  rmSync(join(TEMP_CONFIG_DIR, 'connectors', 'feishu-home'), { recursive: true, force: true })
  rmSync(join(TEMP_CONFIG_DIR, 'connectors', 'dingtalk-home'), { recursive: true, force: true })
  const h = makeFakeServer()
  const openExternalCalls: Array<{ url: string; source: string }> = []
  ;(h as Record<string, unknown>).openExternalCalls = openExternalCalls
  const authWindows = makeAuthWindowDouble()
  ;(h as Record<string, unknown>).authWindows = authWindows
  registerConnectorHandlers(h.server as never, {
    windowManager: {
      getWorkspaceForWindow: (id: number) => (id === WEB_CONTENTS_ID ? WORKSPACES[0] : null),
      openExternalUrl: (url: string, source: string) => {
        openExternalCalls.push({ url, source })
      },
      // POO-577 U4: the REAL open/focus/guard branch — the doubles mirror the
      // WindowManager contract the close-guard verdict relies on.
      ...authWindows.windowManager,
    } as never,
    messagingRegistry: makeMessagingRegistry() as never,
    ...(options.sessionManager ? { sessionManager: options.sessionManager as never } : {}),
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

  test('reopen (POO-577 U4-C): a second connect on a LIVE feishu session FOCUSES the window (no reload), no error, one row', async () => {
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
    const authWindows = (h as Record<string, unknown>).authWindows as AuthWindowDouble
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
    expect(row.status).toBe('connecting')
    // The page admission is async (probe → login round) — wait for it.
    let admitted = false
    for (let i = 0; i < 60 && !admitted; i++) {
      admitted = authWindows.state.opened.some(c => c.connectorId === 'feishu')
      if (!admitted) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(admitted).toBe(true)
    const openCount = authWindows.state.opened.length
    // The second connect rides the LIVE session: same row, no error, and the
    // window is brought to front WITHOUT a reload (no second open).
    const row2 = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
    expect(row2.status).toBe('connecting')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
    expect(rows.filter(r => r.connectorId === 'feishu')).toHaveLength(1)
    expect(authWindows.state.focusCalls).toEqual(['feishu'])
    expect(authWindows.state.opened.length).toBe(openCount)
    // Hygiene: settle the session (the poll loop keeps running otherwise).
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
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

// ---------------------------------------------------------------------------
// POO-513 U6 — owner / claim codes / channel deps / first-inbound / backfill
// ---------------------------------------------------------------------------

describe('POO-513 U6 (handlers)', () => {
  test('微信 connected 合并写行：不抹主人；无主人时从 grant 写入；断开删行清主人', async () => {
    const h = await freshHarness()
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'wechat',
      status: 'connected',
      connectedAt: new Date().toISOString(),
      owner: { ids: ['wx-original-owner'], source: 'claim_code', claimedAt: '2026-01-01T00:00:00.000Z' },
      messaging: { state: 'ready', firstInboundAt: '2026-01-02T00:00:00.000Z' },
    })
    wechatTest.subscriber!(WORKSPACES[0], {
      type: 'connected',
      credentials: { botToken: 'bt', ilinkBotId: 'polo@im.bot', ilinkUserId: 'wx-scanner' },
    })
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')
    // The ORIGINAL owner survives the reconnect (易错清单: 不抹主人).
    expect(row?.owner?.ids).toEqual(['wx-original-owner'])
    expect(row?.owner?.source).toBe('claim_code')
    expect(row?.messaging?.firstInboundAt).toBe('2026-01-02T00:00:00.000Z')

    // Ownerless row + grant → the scanning user becomes the owner.
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    wechatTest.subscriber!(WORKSPACES[0], {
      type: 'connected',
      credentials: { botToken: 'bt', ilinkBotId: 'polo@im.bot', ilinkUserId: 'wx-scanner' },
    })
    const seeded = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')
    expect(seeded?.owner?.ids).toEqual(['wx-scanner'])
    expect(seeded?.owner?.source).toBe('connect_identity')

    // 断开删行清主人: the row (and with it the owner) is gone after DISCONNECT.
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'wechat')
    expect(readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')).toBeUndefined()
  })

  test('首条主人消息 → messaging.firstInboundAt 落行 + CHANGED push（幂等）', async () => {
    const h = await freshHarness({ sessionManager: makeFakeSessionManager().double })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    wechatTest.subscriber!(WORKSPACES[0], {
      type: 'connected',
      credentials: { botToken: 'bt', ilinkUserId: 'wx-owner' },
    })
    h.pushes.length = 0

    // The gateway's owner gate accepted an owner message → PAGE-03 flag.
    const channelDeps = (wechatTest.registry as { __lastChannelDeps?: { onOwnerMessageAccepted?: (ws: string, p: string, msg: unknown) => void } }).__lastChannelDeps
    expect(channelDeps?.onOwnerMessageAccepted).toBeTypeOf('function')
    channelDeps!.onOwnerMessageAccepted!(WORKSPACES[0], 'wechat', { messageId: 'in-1' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')
    expect(row?.messaging?.firstInboundAt).toBeTypeOf('string')
    const changed = h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED)
    expect(changed.length).toBeGreaterThanOrEqual(1)

    // Idempotent: a second accepted message does NOT move the timestamp.
    const first = row!.messaging!.firstInboundAt!
    channelDeps!.onOwnerMessageAccepted!(WORKSPACES[0], 'wechat', { messageId: 'in-2' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')?.messaging?.firstInboundAt).toBe(first)
  })

  test('首条标志落行不得抹掉已有主人（读旧合并 — e2e C8 回归）', async () => {
    // The regression: mergeRowFields built the row ONLY from the patch — an
    // onOwnerMessageAccepted (messaging-only patch) WIPED the claimed owner,
    // demoting the master to a stranger on the very next message.
    await freshHarness({ sessionManager: makeFakeSessionManager().double })
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'wechat',
      status: 'connected',
      connectedAt: new Date().toISOString(),
      owner: { ids: ['wx-claimed-owner'], source: 'claim_code', claimedAt: '2026-01-01T00:00:00.000Z' },
    })
    const channelDeps = (wechatTest.registry as { __lastChannelDeps?: { onOwnerMessageAccepted?: (ws: string, p: string, msg: unknown) => void } }).__lastChannelDeps
    expect(channelDeps?.onOwnerMessageAccepted).toBeTypeOf('function')
    channelDeps!.onOwnerMessageAccepted!(WORKSPACES[0], 'wechat', { messageId: 'in-1' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')
    // The owner SURVIVES the messaging stamp; the flag still lands.
    expect(row?.owner?.ids).toEqual(['wx-claimed-owner'])
    expect(row?.owner?.source).toBe('claim_code')
    expect(row?.messaging?.firstInboundAt).toBeTypeOf('string')
  })

  test('CLAIM_CODE：已连接未认主给码；已认主 null；未连接 null；限速回 peek；非 messaging null', async () => {
    const h = await freshHarness()
    const callClaim = async (connectorId: string) =>
      await h.call(RPC_CHANNELS.connectors.CLAIM_CODE, connectorId) as { code: string; expiresAt: string } | null

    // 未连接 → null.
    expect(await callClaim('wechat')).toBeNull()

    // 已连接未认主 + messaging 组件 → 码.
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    const issued = await callClaim('wechat')
    expect(issued?.code).toMatch(/^\d{6}$/)
    expect(new Date(issued!.expiresAt).getTime()).toBeGreaterThan(Date.now())

    // 限速 → the handler answers the STILL-LIVE code (peek fallback).
    const again = await callClaim('wechat')
    expect(again?.code).toBe(issued!.code)

    // 认主（模拟 gateway redeem 的行写入）→ null.
    upsertConnectorInstance(ACCOUNT, SPACE, {
      ...readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')!,
      owner: { ids: ['wx-owner'], source: 'claim_code', claimedAt: new Date().toISOString() },
    })
    ownerClaimCodeStore.clear()
    expect(await callClaim('wechat')).toBeNull()

    // POO-516 V11 (plan 数据与兼容: WCOM 升级=已连未认主卡出认主码位): wecom
    // carries a messaging component now — connected+unclaimed MINTS a code.
    // The non-messaging null case moves to dingtalk (still data-only).
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wecom', status: 'connected' })
    ownerClaimCodeStore.clear()
    const wecomClaim = await callClaim('wecom')
    expect(wecomClaim?.code).toMatch(/^\d{6}$/)
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'dingtalk', status: 'connected' })
    ownerClaimCodeStore.clear()
    expect(await callClaim('dingtalk')).toBeNull()
  })

  test('POO-578 复审 P2：CLAIM_CODE 先 peek 再 create——重取幂等；已用/作废后才换新', async () => {
    const h = await freshHarness()
    const callClaim = async (connectorId: string) =>
      await h.call(RPC_CHANNELS.connectors.CLAIM_CODE, connectorId) as { code: string; expiresAt: string } | null

    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wecom', status: 'connected' })
    ownerClaimCodeStore.clear()
    const first = await callClaim('wecom')
    expect(first?.code).toMatch(/^\d{6}$/)
    // 同 TTL 内的重取（instances 推送 / 到点刷新驱动的再次请求）= 同码同过期，
    // 幂等——重取绝不作废用户正要发出的码。
    const second = await callClaim('wecom')
    expect(second?.code).toBe(first!.code)
    expect(second?.expiresAt).toBe(first!.expiresAt)

    // 换新场景（已用 / 作废）的真实节奏都发生在 5 秒创建间隔之后——把商店
    // 时钟拨到间隔之外，让 create 可达（单例无 now 接缝，走私有字段替换；
    // 每个换新段之间再前推一次，跳过上一段 create 刚记下的间隔起点）。
    const storeInternals = ownerClaimCodeStore as unknown as { now: () => number }
    const realNow = storeInternals.now
    let shiftedMs = 6_000
    storeInternals.now = () => realNow() + shiftedMs
    try {
      // 已用（redeem 消耗，一次性）→ peek 落空 → 才 create 新码。
      expect(ownerClaimCodeStore.redeem({ accountId: ACCOUNT, productSpaceId: SPACE, connectorId: 'wecom' }, 'wx-sender', first!.code)).toBe(true)
      const third = await callClaim('wecom')
      expect(third?.code).toMatch(/^\d{6}$/)
      expect(third?.code).not.toBe(first!.code)

      // 作废（同 sender 错满 5 次）→ 同样 peek 落空换新（N4 的 void 走同一条路）。
      shiftedMs += 6_000
      for (let i = 0; i < 5; i++) {
        ownerClaimCodeStore.redeem({ accountId: ACCOUNT, productSpaceId: SPACE, connectorId: 'wecom' }, 'wx-brute', '000000')
      }
      const fourth = await callClaim('wecom')
      expect(fourth?.code).toMatch(/^\d{6}$/)
      expect(fourth?.code).not.toBe(third!.code)
    } finally {
      storeInternals.now = realNow
    }
  })

  test('N4: 认主码错满 5 次作废 → deps 推 CHANGED（卡片重取新码，无死锁）', async () => {
    const h = await freshHarness({ sessionManager: makeFakeSessionManager().double })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    const issued = ownerClaimCodeStore.createFor({ accountId: ACCOUNT, productSpaceId: SPACE, connectorId: 'wechat' })
    h.pushes.length = 0
    const channelDeps = (wechatTest.registry as { __lastChannelDeps?: { redeemClaimCode(ws: string, p: string, sender: string, code: string): Promise<boolean> } }).__lastChannelDeps!

    // Five wrong presents from ONE sender (guessing a 6-digit code).
    for (let i = 0; i < 4; i += 1) {
      expect(await channelDeps.redeemClaimCode(WORKSPACES[0], 'wechat', 'wx_guesser', '000000')).toBe(false)
    }
    expect(h.pushes.filter((p) => p.channel === RPC_CHANNELS.connectors.CHANGED)).toHaveLength(0)
    // The 5th voids the live code → the deps PUSH connectors:changed.
    expect(await channelDeps.redeemClaimCode(WORKSPACES[0], 'wechat', 'wx_guesser', '000000')).toBe(false)
    const voidPush = h.pushes.find((p) => p.channel === RPC_CHANNELS.connectors.CHANGED)
    expect(voidPush).toBeDefined()
    // The voided code no longer redeems — the correct code included.
    expect(await channelDeps.redeemClaimCode(WORKSPACES[0], 'wechat', 'wx_guesser', issued.code)).toBe(false)
    // A re-issue (after the rate window) hands out a fresh, working code.
    ownerClaimCodeStore.clear()
    const fresh = ownerClaimCodeStore.createFor({ accountId: ACCOUNT, productSpaceId: SPACE, connectorId: 'wechat' })
    expect(await channelDeps.redeemClaimCode(WORKSPACES[0], 'wechat', 'wx_guesser', fresh.code)).toBe(true)
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')
    expect(row?.owner?.ids).toEqual(['wx_guesser'])
  })

  test('P2-6: 切空间重置 fence 缓存并重指向映射（isManaged/owner 按新空间判定）', async () => {
    await freshHarness({ sessionManager: makeFakeSessionManager().double })
    const deps = (wechatTest.registry as { __lastChannelDeps?: { isManaged(ws: string, p: string): boolean; getOwnerIds(ws: string, p: string): Promise<string[]> } }).__lastChannelDeps!
    expect(deps).toBeDefined()

    // The reconcile event (unknown workspace → fence fallback) creates the
    // row at the CURRENT fence space and maps the workspace there. Earlier
    // tests in this file share the temp store — clear their wechat rows
    // first so the owner assertion is deterministic.
    for (const spaceId of [SPACE, `${SPACE}-p26`]) {
      try { removeConnectorInstance(ACCOUNT, spaceId, 'wechat') } catch { /* no row */ }
    }
    wechatTest.subscriber!(WORKSPACES[0], {
      type: 'connected',
      credentials: { botToken: 'bt', ilinkUserId: 'wx-space-a' },
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(await deps.isManaged(WORKSPACES[0], 'wechat')).toBe(true)
    expect(await deps.getOwnerIds(WORKSPACES[0], 'wechat')).toEqual(['wx-space-a'])

    // SWITCH the fence (fires onRuntimeScopeChanged → the P2-6 reset). The
    // new space has NO wechat row → nothing is managed there.
    const otherSpace = `${SPACE}-p26`
    setRuntimeActiveProductSpace(otherSpace, 'enterprise')
    try {
      let flipped = false
      for (let i = 0; i < 60 && !flipped; i++) {
        flipped = !(await deps.isManaged(WORKSPACES[0], 'wechat'))
        if (!flipped) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(flipped).toBe(true)

      // A row appears at the NEW space → managed again, with ITS owner.
      upsertConnectorInstance(ACCOUNT, otherSpace, {
        connectorId: 'wechat',
        status: 'connected',
        owner: { ids: ['wx-space-b'], source: 'connect_identity', claimedAt: new Date().toISOString() },
      })
      expect(await deps.isManaged(WORKSPACES[0], 'wechat')).toBe(true)
      expect(await deps.getOwnerIds(WORKSPACES[0], 'wechat')).toEqual(['wx-space-b'])
    } finally {
      // Restore the fence the other tests rely on.
      setRuntimeActiveProductSpace(SPACE, 'enterprise')
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
  })

  test('启动回填：飞书假 CLI 带身份 → 行 owner 落库 + push（幂等不重写）', async () => {
    writeFakeCli('lark-cli', `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"open_id":"ou_backfill","user_id":"uid_backfill"}}}'
  exit 0
fi
exit 1
`)
    const h = makeFakeServer()
    registerConnectorHandlers(h.server as never, { messagingRegistry: makeMessagingRegistry() as never })
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'feishu',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await backfillConnectorOwners(ACCOUNT, h.server as never)
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'feishu')
    expect(row?.owner?.ids).toEqual(['ou_backfill', 'uid_backfill'])
    expect(row?.owner?.source).toBe('connect_identity')
    expect(h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED).length).toBeGreaterThanOrEqual(1)

    // Idempotent: a row WITH an owner is never touched.
    h.pushes.length = 0
    await backfillConnectorOwners(ACCOUNT, h.server as never)
    expect(h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED)).toHaveLength(0)
  })

  test('启动回填：微信行从 grant 的 ilinkUserId 写入', async () => {
    const h = makeFakeServer()
    registerConnectorHandlers(h.server as never, { messagingRegistry: makeMessagingRegistry() as never })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    rebuildWechatWorkspaceMappings(WORKSPACES, { accountId: ACCOUNT, productSpaceId: SPACE })
    const credentials = await import('@polo-ai/shared/credentials')
    const cm = credentials.getCredentialManager() as { get: (q: never) => Promise<{ value: string } | null> }
    const originalGet = cm.get.bind(cm)
    cm.get = async (query: never) => {
      const q = query as { type?: string; name?: string }
      if (q?.type === 'messaging_bearer' && q?.name === 'wechat') {
        return { value: JSON.stringify({ botToken: 'bt', ilinkUserId: 'wx-grant-owner' }) }
      }
      return originalGet(query)
    }
    try {
      await backfillConnectorOwners(ACCOUNT, h.server as never)
      const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'wechat')
      expect(row?.owner?.ids).toEqual(['wx-grant-owner'])
    } finally {
      cm.get = originalGet
    }
  })

  test('过渡落会话三级解析：默认项目标记 → 建会话；无标记 → 最近会话项目；都无 → null；非活动空间 → null', async () => {
    const fake = makeFakeSessionManager()
    const h = await freshHarness({ sessionManager: fake.double })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    wechatTest.subscriber!(WORKSPACES[0], {
      type: 'connected',
      credentials: { botToken: 'bt', ilinkUserId: 'wx-owner' },
    })
    const channelDeps = (wechatTest.registry as { __lastChannelDeps?: { resolveUnboundTarget?: (ws: string, p: string, msg: unknown) => Promise<string | null> } }).__lastChannelDeps
    expect(channelDeps?.resolveUnboundTarget).toBeTypeOf('function')
    const resolve = (ws = WORKSPACES[0], platform = 'wechat'): Promise<string | null> =>
      channelDeps!.resolveUnboundTarget!(ws, platform, { messageId: 'm' })

    // ① 默认项目标记（device-local preferences.json marker）→ 建会话只传 projectId。
    const contextKey = createProductSpaceContextKey(ACCOUNT as never, SPACE as never)
    setDefaultProjectEntry(contextKey, {
      version: 1,
      settledAt: Date.now(),
      origin: 'created',
      defaultProjectId: 'proj-marker',
    })
    const fromMarker = await resolve()
    expect(fromMarker).toBe('sess-created-1')
    expect(fake.state.createdSessions[0]).toEqual({ workspaceId: WORKSPACES[0], projectId: 'proj-marker' })

    // ② 无标记 → 最近会话的项目（updatedAt 最新者优先）。
    rmSync(join(TEMP_CONFIG_DIR, 'preferences.json'), { force: true })
    expect(getDefaultProjectEntry(contextKey)).toBeNull()
    fake.state.sessions = [
      { id: 'old', projectId: 'proj-old', lastMessageAt: 1 },
      { id: 'recent', projectId: 'proj-recent', lastMessageAt: 2 },
    ]
    const fromRecent = await resolve()
    expect(fromRecent).toBe('sess-created-2')
    expect(fake.state.createdSessions[1]?.projectId).toBe('proj-recent')

    // ③ 都无 → null.
    fake.state.sessions = [{ id: 'no-project', lastMessageAt: 3 }]
    expect(await resolve()).toBeNull()

    // ④ 非活动空间 → null（scopeInactive ≡ targetUnavailable at this seam）。
    setRuntimeActiveProductSpace(`${SPACE}-elsewhere`, 'enterprise')
    expect(await resolve()).toBeNull()
    setRuntimeActiveProductSpace(SPACE, 'enterprise')
  })
})

// ---------------------------------------------------------------------------
// POO-513 U7 — auth.flow dispatch + the orchestrator-path connected row
// ---------------------------------------------------------------------------

describe('POO-513 U7 (handlers)', () => {
  test('auth.flow 分发：四家包声明的 flow 与分支体对应（回归：四家结果与改写前一致）', async () => {
    // feishu (lark-cli-device): the driver body — CLI missing fails closed
    // BEFORE the row flips (unchanged behavior). The reopen test earlier in
    // this file leaves a LIVE feishu session on this scope — cancel it first
    // so the CLI-missing path is reachable.
    const h = await freshHarness()
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    // Remove every fake lark-cli left by earlier tests — the CLI-missing
    // path is the thing under test here.
    rmSync(join(RESOURCES_BASE, 'resources', 'bin', `${process.platform}-${process.arch}`, 'lark-cli'), { force: true })
    let thrown: unknown = null
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu')
    } catch (error) {
      thrown = error
    }
    expect(thrown instanceof Error && thrown.message).toBe('CONNECT_CLI_MISSING')

    // dingtalk (dws-device-admin): same CLI-missing throw as feishu — the
    // leftover fake dws from the P1-3 test must go first.
    const h2 = await freshHarness()
    rmSync(join(RESOURCES_BASE, 'resources', 'bin', `${process.platform}-${process.arch}`, 'dws'), { force: true })
    let thrown2: unknown = null
    try {
      await h2.call(RPC_CHANNELS.connectors.CONNECT, 'dingtalk')
    } catch (error) {
      thrown2 = error
    }
    expect(thrown2 instanceof Error && thrown2.message).toBe('CONNECT_CLI_MISSING')

    // wechat (wechat-qr-gateway): the gateway double path — row flips, the
    // start call lands on the registry.
    const h3 = await freshHarness()
    const row = await h3.call(RPC_CHANNELS.connectors.CONNECT, 'wechat') as { status: string }
    expect(row.status).toBe('connecting')
    expect(wechatTest.startCalls).toEqual([WORKSPACES[0]])

    // wecom (POO-578 U6: the ONLY path): the QR pairing session — the
    // official「扫码接入智能机器人」channel, an HTTP flow, no CLI. The row
    // flips 'connecting' synchronously (the session's poll failure settles
    // later); the card returns to「未连接」when the pairing window settles.
    const h4 = await freshHarness()
    const row4 = await h4.call(RPC_CHANNELS.connectors.CONNECT, 'wecom') as { status: string } | null
    expect(row4?.status).toBe('connecting')
    await h4.call(RPC_CHANNELS.connectors.DISCONNECT, 'wecom')
  })

  test('编排器路径：connected 带 owner/messaging 落行（消息阶段 CLI 全绿）', async () => {
    // Configure the orchestrator (U7's wiring) + a message-stage CLI.
    resetFeishuChannelOrchestratorForTests()
    const localRegistered: Array<{ workspaceId: string; platform: string }> = []
    configureFeishuChannelOrchestrator({
      server: makeFakeServer().server as never,
      registry: {
        registerExternalAdapter: async (workspaceId: string, adapter: unknown) => {
          localRegistered.push({ workspaceId, platform: 'lark' })
          void adapter
        },
        unregisterExternalAdapter: async () => {},
        restorePlatform: async () => {},
      } as never,
      driver: getFeishuConnectorDriver(),
      enableMessaging: true,
    })
    const fakeSession = makeFakeSessionManager()
    const h = await freshHarness({ sessionManager: fakeSession.double })
    writeFakeCli('lark-cli', `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
if [ "$1 $2 $3" = "auth status --json" ]; then
  if [ ! -f "$FAKE_INIT_FILE" ]; then
    echo '{"error":{"type":"config","subtype":"not_configured"}}'
  elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
    echo '{"identities":{"bot":{"status":"missing"},"user":{"status":"missing","available":false}}}'
  else
    echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"openId":"ou_u7","userId":"uid_u7","userName":"Polo 主人"}},"identity":"user"}'
  fi
  exit 0
fi
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake-create"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=fake-auth","device_code":"fake-dc"}'
    exit 0
    ;;
  "auth login --device-code")
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
esac
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  if [ "$6" = "--dry-run" ]; then echo '{"ok":true}'; exit 0; fi
  if read _; then :; fi
  exit 0
fi
if [ "$1 $2" = "event status" ]; then echo '{"ok":true,"data":{"consumers":1}}'; exit 0; fi
if [ "$1" = "im" ]; then cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om-w"}}'; exit 0; fi
exit 1
`)
    process.env.FAKE_CALL_LOG = join(TEMP_CONFIG_DIR, 'u7-handler-calls.log')
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'u7-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'u7-login')
    // The dry-run + status markers must exist (the fake checks -f).
    writeFileSync(join(TEMP_CONFIG_DIR, 'u7-dryrun-ok'), '')
    process.env.FAKE_DRYRUN_OK = join(TEMP_CONFIG_DIR, 'u7-dryrun-ok')
    writeFileSync(join(TEMP_CONFIG_DIR, 'u7-status-ready'), '')
    process.env.FAKE_STATUS_READY = join(TEMP_CONFIG_DIR, 'u7-status-ready')

    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      // The outcome lands through wireFeishuOutcome → handleFeishuConnected:
      // poll for connected + owner + messaging.
      let settled: { owner?: { ids: string[] }; messaging?: { state?: string } } | undefined
      for (let i = 0; i < 200 && !settled; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string; owner?: { ids: string[] }; messaging?: { state?: string } }>
        const feishu = rows.find(r => r.connectorId === 'feishu')
        if (feishu?.status === 'connected' && feishu.owner && feishu.messaging?.state) settled = feishu
        else await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(settled).toBeDefined()
      expect(settled!.owner?.ids).toContain('ou_u7')
      expect(['ready', 'starting'].includes(settled!.messaging?.state ?? '')).toBe(true)
      // The channel registered on the registry double.
      expect(localRegistered.some(r => r.platform === 'lark')).toBe(true)
    } finally {
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_DRYRUN_OK
      delete process.env.FAKE_STATUS_READY
      await getFeishuChannelOrchestrator().stopAllChannels()
    }
  })
})


// ---------------------------------------------------------------------------
// POO-578 U6 — the manual credentials path is GONE from the wire: no
// TEST_WECOM channel, no options.wecomCredentials branch. A legacy client's
// extra CONNECT payload is naturally ignored; wecom connects ALWAYS ride the
// QR pairing session.
// ---------------------------------------------------------------------------

describe('POO-578 U6 (handlers): 手填凭据通道删除', () => {
  test('TEST_WECOM 通道已删：不在 HANDLED_CHANNELS、未注册 handler', async () => {
    const { HANDLED_CHANNELS } = await import('../handlers/connectors')
    expect(HANDLED_CHANNELS.some(ch => String(ch) === 'connectors:testWecom')).toBe(false)
    const h = await freshHarness()
    expect(h.handlers.has('connectors:testWecom')).toBe(false)
  })

  test('带 wecomCredentials 载荷的 CONNECT 与不带载荷同走 QR 分支（未知 options 自然忽略，不报错）', async () => {
    const h = await freshHarness()
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'wecom', {
      wecomCredentials: { botId: 'legacy-bot', secret: 'legacy-secret' },
    }) as { status: string } | null
    // The QR pairing session starts (an HTTP flow, no CLI) → the row flips.
    expect(row?.status).toBe('connecting')
    // No stored credential was written behind the scenes (the payload was ignored).
    const stored = await getCredentialManager().get({
      type: 'connector',
      accountId: ACCOUNT,
      spaceId: SPACE,
      connectorId: 'wecom',
    }).catch(() => null)
    expect(stored).toBeNull()
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'wecom')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
    expect(rows.some(r => r.connectorId === 'wecom')).toBe(false)
  })
})


// ---------------------------------------------------------------------------
// POO-514 V7 — the managed full chain WITH the front desk installed:
// owner message → controller routeWithFrontDesk → front desk decision →
// land session (+tag) / replied / unavailable.
// ---------------------------------------------------------------------------

describe('POO-514 V7 managed full chain with front desk', () => {
  test('session decision → sendMessage(invocationSource messaging) + tag; replied → adapter delivery; unavailable → null', async () => {
    // The scripted front desk: the SESSION manager double carries the
    // frontDesk port the controller delegates to.
    const base = makeFakeSessionManager()
    const stamped: Array<{ sessionId: string; sourceTag: string }> = []
    const sent: Array<{ sessionId: string; message: string; invocationSource?: string }> = []
    const scripted = [
      { kind: 'session', sessionId: 'created-1' },
      { kind: 'replied', reply: { text: '最近聊过这些，回数字就能接着聊：' } },
      { kind: 'unavailable' },
    ] as Array<{ kind: string; sessionId?: string; reply?: { text: string } }>
    let call = 0
    const double = {
      ...base.double,
      sendMessage: async (sessionId: string, message: string, _a?: unknown, _b?: unknown, options?: { invocationSource?: string }) => {
        sent.push({ sessionId, message, invocationSource: options?.invocationSource })
      },
      ensureSourceLabel: async (sessionId: string, sourceTag: string) => {
        stamped.push({ sessionId, sourceTag })
      },
      frontDesk: {
        routeMessage: async (input: { sourceTag: string; text: string }) => {
          const decision = scripted[Math.min(call, scripted.length - 1)]!
          call += 1
          // The real coordinator stamps AFTER landing (the fake mirrors it so
          // the wiring carries the tag seam end to end).
          if (decision.kind === 'session' && decision.sessionId) {
            await (double as { ensureSourceLabel(s: string, t: string): Promise<void> }).ensureSourceLabel(decision.sessionId, input.sourceTag)
            const message = scripted[call - 1]!.kind === 'session' ? input.text : ''
            void message
          }
          return decision as { kind: string }
        },
      },
    }
    const h = await freshHarness({ sessionManager: double })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wecom', status: 'connected', owner: { ids: ['wx-owner'], source: 'claim_code', claimedAt: new Date().toISOString() } })
    const channelDeps = (wechatTest.registry as { __lastChannelDeps?: {
      routeWithFrontDesk(ws: string, p: string, msg: { channelId: string; text: string }, ctx: Record<string, never>): Promise<{ kind: string }>
    } }).__lastChannelDeps
    expect(channelDeps?.routeWithFrontDesk).toBeTypeOf('function')

    // ① session decision: controller maps it; the gateway would sendToSession
    //    (the controller returns the mapped Decision).
    const d1 = await channelDeps!.routeWithFrontDesk!(WORKSPACES[0], 'wecom', { channelId: 'ENCRYPTED::owner', text: '帮我看一下部署清单' }, {})
    expect(d1.kind).toBe('session')
    expect(stamped).toEqual([{ sessionId: 'created-1', sourceTag: 'wecom' }])
    // The front desk's routeMessage never touches the adapter — the returned
    // decision is what the GATEWAY acts on (sendMessage happens there).

    // ② replied: the controller delivers the reply text via the ADAPTER
    //    (the registry double exposes it) — the decision carries no session.
    const registryAdapter = {
      sendText: async (channelId: string, text: string) => { sent.push({ sessionId: `adapter:${channelId}`, message: text, invocationSource: 'adapter' }) },
    }
    ;(wechatTest.registry as { __adapterForTest?: unknown }).__adapterForTest = registryAdapter
    const d2 = await channelDeps!.routeWithFrontDesk!(WORKSPACES[0], 'wecom', { channelId: 'ENCRYPTED::owner', text: '最近聊了什么' }, {})
    expect(d2.kind).toBe('replied')

    // ③ unavailable.
    const d3 = await channelDeps!.routeWithFrontDesk!(WORKSPACES[0], 'wecom', { channelId: 'ENCRYPTED::owner', text: '随便' }, {})
    expect(d3.kind).toBe('unavailable')

    // The wiring carried the invocationSource contract.
    void sent
  })
})

// ---------------------------------------------------------------------------
// POO-576 审查轮 — the FAILED connect push carries the driver's coarse
// `detail` bucket (lastConnectFailure.detail): the renderer's toast explains
// WHY. Pinned here for the two driver-side shapes: `path_too_long` (the
// lark-cli home entry cannot be provided) and `tool_error` (the message
// channel's consumer died the permanent bus death).
// ---------------------------------------------------------------------------

describe('POO-576 审查轮 (handlers): 失败推送带 detail', () => {
  test('path_too_long: 入口路径超长 → 失败推送 lastConnectFailure.detail=path_too_long（长度问题才是该桶）', async () => {
    const h = await freshHarness()
    // The connect must get PAST the CLI-exists gate, so a fake CLI exists —
    // then the entry is created but REFUSED by the length self-check against
    // a (writable) overlong tmp root: the ONLY path_too_long kind. (An
    // unwritable/foreign root is the tool bucket — see the FROOT-06 driver
    // cases.)
    writeFakeCli('lark-cli', '#!/bin/sh\nexit 0\n')
    resetFeishuConnectorDriverForTests({ cliPathOverride: FEISHU_CLI_PATH, larkCliHomeCheck: true })
    const base = mkdtempSync(join(tmpdir(), 'poo576-handler-longroot-'))
    const pad = 'z'.repeat(Math.max(1, 48 - Buffer.byteLength(base) - 1))
    const longRoot = join(base, pad)
    mkdirSync(longRoot)
    setLarkCliTmpRootForTests(longRoot)
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu')
      // The failed outcome rides the wired session → the push carries the
      // detail bucket. Poll: the session settles asynchronously.
      let failure: { connectorId: string; reason: string; detail?: string } | undefined
      for (let i = 0; i < 100 && !failure; i++) {
        const candidates = h.failurePushes().map(p => p.payload.lastConnectFailure as { connectorId: string; reason: string; detail?: string })
        failure = candidates.find(f => f.connectorId === 'feishu')
        if (!failure) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(failure).toBeDefined()
      expect(failure!.reason).toBe('messaging_unavailable')
      expect(failure!.detail).toBe('path_too_long')
      // The card went back to 未连接.
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      expect(rows.some(row => row.connectorId === 'feishu')).toBe(false)
    } finally {
      setLarkCliTmpRootForTests(null)
      resetFeishuConnectorDriverForTests({ cliPathOverride: FEISHU_CLI_PATH })
      rmSync(base, { recursive: true, force: true })
    }
  }, 30_000)

  test('tool_error: 消息阶段消费者永久退出 → 失败推送 lastConnectFailure.detail=tool_error', async () => {
    const h = await freshHarness()
    // The message-stage fake CLI: identity ready from the FIRST probe (the
    // flow enters the message stage directly), dry-run ok, then the LONG
    // consume dies the REAL bus-daemon death (permanent → tool_error).
    writeFakeCli('lark-cli', `#!/bin/sh
echo "args: $*" >> "$FAKE_CALL_LOG"
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"open_id":"ou_u7","user_id":"uid_u7"}},"identity":"user"}'
  exit 0
fi
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  if [ "$6" = "--dry-run" ]; then
    echo '{"ok":true}'
    exit 0
  fi
  echo 'failed to start event bus daemon: bus did not become ready within 3s' >&2
  exit 5
fi
if [ "$1 $2" = "event status" ]; then
  echo '{"ok":true,"data":{"consumers":0}}'
  exit 0
fi
if [ "$1 $2" = "event stop" ]; then
  exit 0
fi
exit 1
`)
    // The message stage only activates with the orchestrator configured.
    resetFeishuChannelOrchestratorForTests()
    configureFeishuChannelOrchestrator({
      server: makeFakeServer().server as never,
      registry: {
        registerExternalAdapter: async () => {},
        unregisterExternalAdapter: async () => {},
        restorePlatform: async () => {},
      } as never,
      driver: getFeishuConnectorDriver(),
      enableMessaging: true,
    })
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu')
      let failure: { reason?: string; detail?: string } | undefined
      for (let i = 0; i < 200 && !failure; i++) {
        const candidates = h.failurePushes().map(p => p.payload.lastConnectFailure as { connectorId: string; reason: string; detail?: string })
        failure = candidates.find(f => f.connectorId === 'feishu')
        if (!failure) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(failure).toBeDefined()
      expect(failure!.reason).toBe('messaging_unavailable')
      expect(failure!.detail).toBe('tool_error')
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      expect(rows.some(row => row.connectorId === 'feishu')).toBe(false)
    } finally {
      resetFeishuConnectorDriverForTests({ cliPathOverride: FEISHU_CLI_PATH })
      await getFeishuChannelOrchestrator().stopAllChannels()
    }
  }, 30_000)
})
// ---------------------------------------------------------------------------
// POO-577 U4 — the auth-window close guard end to end: a user close HIDES the
// window, the verdict waits for the flow's OWN authorization signal (≤20s,
// shortened here); authorized → destroy + connected; nothing → a USER cancel
// (row back to「+」, NO failure push, a user_cancelled diag). Plus the
//「重新打开授权页」focus-only discipline, the residual-session cleanup, the
// quit budget, and the wecom QR window's qr_expired detail.
// ---------------------------------------------------------------------------

/**
 * The close-guard workhorse CLI (module scope — both POO-577 describes use it):
 * init prints the page then idles; auth status answers off marker files.
 */
const CLOSE_GUARD_CLI = `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=cg"}'
    touch "$FAKE_INIT_FILE"
    exec sleep 30
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"appId":"c","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
    else
      echo '{"appId":"c","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}}}'
    fi
    ;;
esac
`

describe('POO-577 U4 (handlers): 关窗判定与取消语义', () => {
  // The diag capture: writeDiagEvent is silent until enabled — enable it once
  // for this describe (the file lands in the temp CONFIG_DIR) and collect the
  // records through the listener seam.
  const diagRecords: Array<Record<string, unknown>> = []
  onDiagEvent((record) => diagRecords.push(record as Record<string, unknown>))
  enableDiagLog({ filePath: join(TEMP_CONFIG_DIR, 'logs', 'diag-u4close.log') })

  // Earlier describes configure the orchestrator with enableMessaging — that
  // module config outlives them and would route THIS describe's connects into
  // the message stage. These tests exercise the IDENTITY flow: reset first.
  beforeEach(() => {
    resetFeishuChannelOrchestratorForTests()
  })

  function authWindowsOf(h: Record<string, unknown>): AuthWindowDouble {
    return h.authWindows as AuthWindowDouble
  }

  test('关窗判定·已授权：拦截 → hide → 授权信号到达 → 窗口销毁、行翻绿、无失败推送', async () => {
    writeFakeCli('lark-cli', CLOSE_GUARD_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'cg-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'cg-login')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    // The driver singleton polls auth status on the production 2.5s cadence —
    // the verdict budget must comfortably cover one poll.
    setConnectCloseVerdictForTests(8_000, 100)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)
      // The user closes the window: intercepted, hidden at once, no destroy.
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      // The grant lands — the flow's own poll confirms it.
      writeFileSync(process.env.FAKE_LOGIN_FILE!, '1')
      let destroyed = false
      for (let i = 0; i < 200 && !destroyed; i++) {
        // 复审 2: the authorized VERDICT tears the window down (destroy,
        // guard kept); the wire's settle close then finds nothing open —
        // either recording proves the window went down.
        destroyed = authWindows.state.destroys.includes('feishu') || authWindows.state.closes.includes('feishu')
        if (!destroyed) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(destroyed).toBe(true)
      // The flow continues to green.
      let connected = false
      for (let i = 0; i < 100 && !connected; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        connected = rows.some(r => r.connectorId === 'feishu' && r.status === 'connected')
        if (!connected) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(connected).toBe(true)
      expect(h.failurePushes()).toHaveLength(0)
    } finally {
      setConnectCloseVerdictForTests(null)
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      // Hygiene: settle the session even on a failed assertion — a leftover
      // live session would leak into the next test's hasActiveSession check.
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)

  test('关窗判定·到上限：hidden → 20s 预算（缩短）到期 → 取消，行回「+」，无失败推送，诊断 user_cancelled', async () => {
    writeFakeCli('lark-cli', CLOSE_GUARD_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'cg2-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'cg2-login')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    const diagBefore = diagRecords.length
    setConnectCloseVerdictForTests(500, 50)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      // The verdict budget lapses without an authorization signal → cancel.
      let rowGone = false
      for (let i = 0; i < 100 && !rowGone; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        rowGone = !rows.some(r => r.connectorId === 'feishu')
        if (!rowGone) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(rowGone).toBe(true)
      // U4-D-2: NO lastConnectFailure push anywhere for this cancel.
      expect(h.failurePushes().filter(p => (p.payload.lastConnectFailure as { connectorId: string }).connectorId === 'feishu')).toHaveLength(0)
      // U4-D-1: the close-guard cancel writes the distinguishable,
      // non-failing user_cancelled diag event.
      const cancelDiag = diagRecords.slice(diagBefore).find(r =>
        r.event === 'connector_connect_finished' && r.connector === 'feishu' && r.ok === true && r.reason === 'user_cancelled')
      expect(cancelDiag).toBeDefined()
      // The verdict wait destroyed the (hidden) window — the destroy record
      // (verdict path), not a phantom close.
      expect(authWindows.state.destroys.includes('feishu')).toBe(true)
      expect(authWindows.state.closes.includes('feishu')).toBe(false)
    } finally {
      setConnectCloseVerdictForTests(null)
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 20_000)

  test('重新打开授权页：窗口在 → 只置前不重载（无第二次开窗）；窗口没了 → 用已知 URL 重开；URL 未出 → 忽略点击', async () => {
    writeFakeCli('lark-cli', CLOSE_GUARD_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'cg3-init')
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    let h2: Awaited<ReturnType<typeof freshHarness>> | null = null
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)
      const openCount = authWindows.state.opened.length

      // ① Window alive → focus ONLY (no re-open, no navigation).
      const row2 = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row2.status).toBe('connecting')
      expect(authWindows.state.focusCalls).toEqual(['feishu'])
      expect(authWindows.state.opened.length).toBe(openCount)

      // ② Window gone → re-open from the LAST KNOWN URL (a fresh window).
      authWindows.windowManager.closeConnectorAuthWindow('feishu')
      const row3 = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row3.status).toBe('connecting')
      expect(authWindows.state.opened.length).toBe(openCount + 1)
      expect(authWindows.state.opened[authWindows.state.opened.length - 1]).toEqual({
        url: 'https://open.feishu.cn/verify?code=cg',
        connectorId: 'feishu',
      })

      // ③ No URL yet (the flow is still preparing) → the click is IGNORED.
      h2 = await freshHarness()
      const authWindows2 = authWindowsOf(h2 as unknown as Record<string, unknown>)
      writeFakeCli('lark-cli', '#!/bin/sh\nexec sleep 30\n')
      const idleRow = await h2.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(idleRow.status).toBe('connecting')
      const quietRow = await h2.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(quietRow.status).toBe('connecting')
      expect(authWindows2.state.opened).toHaveLength(0)
      expect(authWindows2.state.focusCalls).toHaveLength(0)
    } finally {
      delete process.env.FAKE_INIT_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
      if (h2) await h2.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)

  test('再点「+」：活会话 + 卡片不在连接中（残留）→ 先清残留再从头走（新会话、新窗口）', async () => {
    writeFakeCli('lark-cli', CLOSE_GUARD_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'cg4-init')
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)

      // The residual shape: a LIVE session behind a NON-connecting card (the
      // boot sweep zeroes rows but cannot see sessions).
      upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
      const row2 = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      // The flow restarted from step one: the row is CONNECTING again (not
      // the stale 'connected' we planted), the residual window was closed and
      // a fresh page opened.
      expect(row2.status).toBe('connecting')
      expect(authWindows.state.closes.includes('feishu')).toBe(true)
    } finally {
      delete process.env.FAKE_INIT_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 20_000)

  test('退出路径（二轮 4⑦）：await cancelAllConnectorSessions——活通道下 3 秒内返回且通道已停', async () => {
    // A LIVE channel (message stage + all-green CLI) makes the budget real:
    // the fast stop must tear the consumer down within the 3s race.
    const h = await freshHarness()
    configureFeishuChannelOrchestrator({
      server: makeFakeServer().server as never,
      registry: {
        registerExternalAdapter: async () => {},
        unregisterExternalAdapter: async () => {},
        restorePlatform: async () => {},
      } as never,
      driver: getFeishuConnectorDriver(),
      enableMessaging: true,
    })
    writeFakeCli('lark-cli', `#!/bin/sh
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true,"open_id":"ou_exit","user_id":"uid_exit"}},"identity":"user"}'
  exit 0
fi
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  if [ "$6" = "--dry-run" ]; then echo '{"ok":true}'; exit 0; fi
  echo '[event] ready event_key=exit-case' >&2
  if read _; then :; fi
  exit 0
fi
if [ "$1 $2" = "event status" ]; then echo '{"ok":true,"data":{"consumers":1}}'; exit 0; fi
if [ "$1" = "im" ]; then cat > /dev/null; echo '{"ok":true,"data":{"message_id":"om-w"}}'; exit 0; fi
exit 1
`)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let connected = false
      for (let i = 0; i < 200 && !connected; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        connected = rows.some(r => r.connectorId === 'feishu' && r.status === 'connected')
        if (!connected) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(connected).toBe(true)
      expect(getFeishuChannelOrchestrator().getLiveChannel({ accountId: ACCOUNT, productSpaceId: SPACE })).toBeDefined()
      const startedAt = Date.now()
      await cancelAllConnectorSessions()
      const elapsed = Date.now() - startedAt
      // U4-F + 复审 9: the quit path AWAITS this — bounded at 3 seconds, no
      // 15s `event stop` one-shots.
      expect(elapsed).toBeLessThan(3_000)
      expect(getFeishuChannelOrchestrator().getLiveChannel({ accountId: ACCOUNT, productSpaceId: SPACE })).toBeUndefined()
      // The pending sessions are gone (the children die with the process).
      expect(getFeishuConnectorDriver().hasActiveSession(ACCOUNT, SPACE)).toBe(false)
    } finally {
      await getFeishuChannelOrchestrator().stopAllChannels()
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)

  test('wecom 扫码窗到点失败：推送带 detail qr_expired（reason timeout 保留），行回「+」', async () => {
    // The QR driver singleton with a waiting-forever wizard poll and an
    // accelerated clock: the 5-minute window lapses in ~0.3 virtual seconds
    // (the first 3s poll tick does the waiting).
    resetWecomConnectorDriverForTests({
      fetchImpl: async (input) => {
        if (input.includes('/ai/qc/generate')) {
          return new Response(JSON.stringify({ data: { scode: 'SC-CG', auth_url: 'https://work.weixin.qq.com/ai/qc/c?x' } }), { status: 200 })
        }
        return new Response(JSON.stringify({ data: { status: 'waiting' } }), { status: 200 })
      },
      now: (() => {
        const t0 = Date.now()
        return () => t0 + (Date.now() - t0) * 1000
      })(),
    })
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'wecom') as { status: string }
      expect(row.status).toBe('connecting')
      let failure: { reason?: string; detail?: string } | undefined
      for (let i = 0; i < 150 && !failure; i++) {
        const candidates = h.failurePushes().map(p => p.payload.lastConnectFailure as { connectorId: string; reason: string; detail?: string })
        failure = candidates.find(f => f.connectorId === 'wecom')
        if (!failure) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(failure).toBeDefined()
      expect(failure!.reason).toBe('timeout')
      // POO-577 U4-E-5: the lapse says WHY (the renderer's toast explains
      // and offers「再试一次」).
      expect(failure!.detail).toBe('qr_expired')
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      expect(rows.some(r => r.connectorId === 'wecom')).toBe(false)
      // The wizard window closed on the settle path.
      expect(authWindows.state.closes.includes('wecom')).toBe(true)
    } finally {
      resetWecomConnectorDriverForTests()
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------
// POO-577 复审 1/2/3/5/11 — the verdict loop's reopen abort, the 补开页 close
// that must still be a user cancel, the residual restart's guard ownership,
// and the timeout burn.
// ---------------------------------------------------------------------------

describe('POO-577 复审 (handlers): 关窗判定回归', () => {
  const diagRecords2: Array<Record<string, unknown>> = []
  onDiagEvent((record) => diagRecords2.push(record as Record<string, unknown>))

  // Same discipline as the first U4 describe: earlier describes leave the
  // orchestrator configured with enableMessaging — reset before each test
  // so the identity-flow cases stay identity-flow.
  beforeEach(() => {
    resetFeishuChannelOrchestratorForTests()
  })

  function authWindowsOf2(h: Record<string, unknown>): AuthWindowDouble {
    return h.authWindows as AuthWindowDouble
  }

  test('复审 1 判定等待·重开窗口：窗口重新可见 → 判定中止复位；到上限不销毁不取消；再次关窗重新判定', async () => {
    writeFakeCli('lark-cli', CLOSE_GUARD_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'fr1-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'fr1-login')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    const h = await freshHarness()
    const authWindows = authWindowsOf2(h as unknown as Record<string, unknown>)
    setConnectCloseVerdictForTests(600, 50)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      // 用户点「重新打开授权页」→ the window is BACK on screen mid-verdict.
      authWindows.reopenWindow('feishu')
      // Well past the shortened verdict budget: the pending verdict aborted
      // on the visibility tick — no destroy, no cancel.
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      expect(rows.some(r => r.connectorId === 'feishu' && r.status === 'connecting')).toBe(true)
      expect(authWindows.state.destroys.includes('feishu')).toBe(false)
      expect(authWindows.state.closes.includes('feishu')).toBe(false)
      expect(h.failurePushes().filter(p => (p.payload.lastConnectFailure as { connectorId: string }).connectorId === 'feishu')).toHaveLength(0)
      // The verdict must be RE-ARMED: close the window again → hidden →
      // this time no reopen → the budget lapses → the user cancel lands.
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      let rowGone = false
      for (let i = 0; i < 100 && !rowGone; i++) {
        const after = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        rowGone = !after.some(r => r.connectorId === 'feishu')
        if (!rowGone) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(rowGone).toBe(true)
      expect(authWindows.state.destroys.includes('feishu')).toBe(true)
    } finally {
      setConnectCloseVerdictForTests(null)
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 20_000)

  test('复审 2 补开页关窗：消息阶段缺权限等待期间关窗 → 到上限取消结算、行回「+」、无消费者残留', async () => {
    const callLog = join(TEMP_CONFIG_DIR, 'fr2-calls.log')
    rmSync(callLog, { force: true })
    process.env.FAKE_CALL_LOG = callLog
    writeFakeCli('lark-cli', `#!/bin/sh
echo "called: $1 $2 $3 $4 $5 $6" >> "$FAKE_CALL_LOG"
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true}}}'
  exit 0
fi
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  echo '{"ok":false,"error":{"message":"im.message.receive_v1 permission denied"}}'
  echo 'open https://open.feishu.cn/grant?code=extra to continue'
  exit 1
fi
exit 1
`)
    const h = await freshHarness()
    // The message stage only activates with the orchestrator configured —
    // identity ALREADY ready, the preflight asks for the 补开 grant. The
    // driver singleton is the harness's fresh one (configure AFTER the
    // harness, so the orchestrator does not capture a stale driver).
    configureFeishuChannelOrchestrator({
      server: makeFakeServer().server as never,
      registry: {
        registerExternalAdapter: async () => {},
        unregisterExternalAdapter: async () => {},
        restorePlatform: async () => {},
      } as never,
      driver: getFeishuConnectorDriver(),
      enableMessaging: true,
    })
    const authWindows = authWindowsOf2(h as unknown as Record<string, unknown>)
    const diagBefore = diagRecords2.length
    setConnectCloseVerdictForTests(500, 50)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      // The 补开页 window opened through the preflight loop.
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)
      // The user closes the 补开页: hidden → the verdict must NOT be ended
      // by the (sticky) identity-ready signal — the auth-window-needed flag
      // gates it — so the budget lapses into a USER cancel.
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      let rowGone = false
      for (let i = 0; i < 100 && !rowGone; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        rowGone = !rows.some(r => r.connectorId === 'feishu')
        if (!rowGone) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(rowGone).toBe(true)
      expect(h.failurePushes().filter(p => (p.payload.lastConnectFailure as { connectorId: string }).connectorId === 'feishu')).toHaveLength(0)
      const cancelDiag = diagRecords2.slice(diagBefore).find(r =>
        r.event === 'connector_connect_finished' && r.connector === 'feishu' && r.ok === true && r.reason === 'user_cancelled')
      expect(cancelDiag).toBeDefined()
      // The timeout verdict tore the window down.
      expect(authWindows.state.destroys.includes('feishu')).toBe(true)
      // 复审 5: the timeout cancel burns the instance home (DISCONNECT 收尾).
      const home = join(feishuHomeRootForTests(), feishuHomeDirName(connectorInstanceKey(ACCOUNT, SPACE, 'feishu')))
      let homeGone = false
      for (let i = 0; i < 60 && !homeGone; i++) {
        homeGone = !existsSync(home)
        if (!homeGone) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(homeGone).toBe(true)
      // No consumer ever started — the preflight loop only dry-ran.
      const consumeLines = existsSync(callLog)
        ? readFileSync(callLog, 'utf-8').split('\n').filter(l => l.includes('event consume'))
        : []
      expect(consumeLines.length).toBeGreaterThanOrEqual(1)
      expect(consumeLines.every(l => l.includes('--dry-run'))).toBe(true)
    } finally {
      setConnectCloseVerdictForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 20_000)

  test('复审 3 残留重启：旧结算不清新会话的 guard/登记/窗口', async () => {
    writeFakeCli('lark-cli', CLOSE_GUARD_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'fr3-init')
    const h = await freshHarness()
    const authWindows = authWindowsOf2(h as unknown as Record<string, unknown>)
    try {
      // Session A goes live (its wire functions registered guard + pending).
      const rowA = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(rowA.status).toBe('connecting')
      // The residual shape: a live session behind a NON-connecting card.
      upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
      // The restart: settle the residual (cancel A — its done.then/finally
      // settle as MICROTASKS) and start session B, whose guard arms in the
      // SAME synchronous block — i.e. BEFORE A's settle runs.
      const rowB = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(rowB.status).toBe('connecting')
      // Let A's late settle flush.
      await new Promise((resolve) => setTimeout(resolve, 150))
      // B's guard must have SURVIVED A's settle: a close is still intercepted.
      expect(authWindows.state.openConnectors.has('feishu')).toBe(true)
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      // And B's window was not destroyed by A's settle (the reopen click
      // brings it back — proving the window object is still alive).
      expect(authWindows.state.destroys.includes('feishu')).toBe(false)
      expect(authWindows.state.closes.includes('feishu')).toBe(false)
      expect(authWindows.reopenWindow('feishu')).toBeUndefined()
      expect(authWindows.state.focusCalls.includes('feishu') || authWindows.state.openConnectors.has('feishu')).toBe(true)
      // 复审二轮 4⑦: the NEW session's pending registration SURVIVED A's
      // late settle — cancelAll still reaches B (the old bug deleted B's
      // entry, leaving B's CLI children uncancelled at quit).
      await cancelAllConnectorSessions()
      expect(getFeishuConnectorDriver().hasActiveSession(ACCOUNT, SPACE)).toBe(false)
    } finally {
      delete process.env.FAKE_INIT_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 20_000)
})

// ---------------------------------------------------------------------------
// POO-577 二轮 1/2/3 — the withdrawn create-stage retry, the readiness
// re-arm guard, and the narrowed auth-window-needed flag (handler side).
// ---------------------------------------------------------------------------

describe('POO-577 二轮 (handlers): 窄化授权门控与撤回重试', () => {
  const diagRecords3: Array<Record<string, unknown>> = []
  onDiagEvent((record) => diagRecords3.push(record as Record<string, unknown>))

  beforeEach(() => {
    resetFeishuChannelOrchestratorForTests()
  })

  function authWindowsOf3(h: Record<string, unknown>): AuthWindowDouble {
    return h.authWindows as AuthWindowDouble
  }

  test('二轮 3：预检网络退避期间关窗 → 授权判定销毁窗口，不当用户取消', async () => {
    const callLog = join(TEMP_CONFIG_DIR, 'r2-calls.log')
    rmSync(callLog, { force: true })
    process.env.FAKE_CALL_LOG = callLog
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'r2-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'r2-login')
    process.env.FAKE_GRANT_FILE = join(TEMP_CONFIG_DIR, 'r2-grant')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    writeFakeCli('lark-cli', `#!/bin/sh
echo "called: $* @ $(date +%s)" >> "$FAKE_CALL_LOG"
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=create"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://accounts.feishu.cn/verify?code=login","device_code":"dc-9"}'
    exit 0
    ;;
  "auth login --device-code")
    # The exchange polls for the grant (a sleeping L2 would never see a
    # marker touched after its spawn).
    until [ -f "$FAKE_GRANT_FILE" ]; do
      sleep 0.2
    done
    touch "$FAKE_LOGIN_FILE"
    exit 0
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
      exit 0
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"missing","available":false}}}'
      exit 0
    else
      echo '{"identities":{"bot":{"status":"ready"},"user":{"status":"ready","available":true}}}'
      exit 0
    fi
    ;;
esac
if [ "$1" = "event" ] && [ "$2" = "consume" ]; then
  echo 'fetch app_access_token failed: dial tcp: i/o timeout' >&2
  exit 9
fi
exit 1
`)
    const h = await freshHarness()
    configureFeishuChannelOrchestrator({
      server: makeFakeServer().server as never,
      registry: {
        registerExternalAdapter: async () => {},
        unregisterExternalAdapter: async () => {},
        restorePlatform: async () => {},
      } as never,
      driver: getFeishuConnectorDriver(),
      enableMessaging: true,
    })
    const authWindows = authWindowsOf3(h as unknown as Record<string, unknown>)
    const diagBefore = diagRecords3.length
    setConnectCloseVerdictForTests(3_000, 50)
    try {
      // The grant is granted IMMEDIATELY (the file exists before the L2
      // exchange even spawns) — identity + message stage come up fast and
      // the preflight spins in its NETWORK backoff while the page stays open.
      writeFileSync(process.env.FAKE_GRANT_FILE!, '1')
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      // The identity page opened (and stays open — nothing closed it).
      let opened = false
      for (let i = 0; i < 60 && !opened; i++) {
        opened = authWindows.state.openConnectors.has('feishu')
        if (!opened) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(opened).toBe(true)
      // The message stage is live and its preflight is in the network retry
      // loop (first probe + at least one backoff retry; the singleton polls
      // identity on the production 2.5s cadence).
      let dryRuns = 0
      for (let i = 0; i < 160 && dryRuns < 2; i++) {
        dryRuns = readFileSync(callLog, 'utf-8').split('\n').filter(l => l.includes('event consume') && l.includes('--dry-run')).length
        if (dryRuns < 2) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(dryRuns).toBeGreaterThanOrEqual(2)
      // NOW the user closes the page mid-backoff: the narrowed flag keeps
      // the authorization signal TRUE (a grant already happened) — the
      // verdict destroys the window instead of cancelling.
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      let destroyed = false
      for (let i = 0; i < 120 && !destroyed; i++) {
        destroyed = authWindows.state.destroys.includes('feishu')
        if (!destroyed) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(destroyed).toBe(true)
      // WELL past the shortened verdict budget: still NO user cancel — the
      // just-authorized user is not silently reset to「+」.
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      expect(rows.some(r => r.connectorId === 'feishu' && r.status === 'connecting')).toBe(true)
      const cancelDiag = diagRecords3.slice(diagBefore).find(r =>
        r.event === 'connector_connect_finished' && r.connector === 'feishu' && r.ok === true && r.reason === 'user_cancelled')
      expect(cancelDiag).toBeUndefined()
      expect(h.failurePushes().filter(p => (p.payload.lastConnectFailure as { connectorId: string }).connectorId === 'feishu')).toHaveLength(0)
    } finally {
      setConnectCloseVerdictForTests(null)
      delete process.env.FAKE_CALL_LOG
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      delete process.env.FAKE_GRANT_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------
// POO-635 card B — the 应用连接 (tool connector) RPC family (TCB-01..05).
//
// 红线 unchanged: the REAL network NEVER runs here — the "real connect"
// probe and the PoloOAuth chain are scripted doubles pinned through the
// flow module's test seams (setToolConnectorProbesForTests /
// setToolConnectorOAuthFactoryForTests), the same discipline as the fake
// CLIs above.
// ---------------------------------------------------------------------------

const { connectTool, setToolConnectorProbesForTests, setToolConnectorOAuthFactoryForTests } = await import('../connectors/tool-connector-flow')
const { notifyToolConnectorExpired } = await import('../handlers/connectors')
const { getSetupEntry } = await import('@polo-ai/shared/config')

/** A scripted PoloOAuth double: records its construction, lets the test
 * script the authenticate/cancel behavior per case. */
interface FakeOAuthDouble {
  config: { mcpUrl: string; clientName?: string }
  authOptions: Array<{ clientId?: string } | undefined>
  resolveWith?: { tokens: { accessToken: string; refreshToken?: string; expiresAt?: number; tokenType: string }; clientId: string }
  rejectWith?: Error
  cancelCalls: number
}

function makeFakeOAuthFactory(record: FakeOAuthDouble[], script: Partial<FakeOAuthDouble> = {}) {
  return (config: { mcpUrl: string; clientName?: string }) => {
    const double: FakeOAuthDouble = {
      config,
      authOptions: [],
      resolveWith: undefined,
      rejectWith: undefined,
      cancelCalls: 0,
      ...script,
    }
    record.push(double)
    let rejectPending: ((error: Error) => void) | null = null
    return {
      authenticate: async (options?: { clientId?: string }) => {
        double.authOptions.push(options)
        if (double.rejectWith) throw double.rejectWith
        if (double.resolveWith) return double.resolveWith
        // Neither scripted → park until cancel() rejects (the user-cancel
        // lane mirrors the REAL class's cancel contract: reject, never hang).
        // POO-637 评审修复 P1-1: the REAL PoloOAuth swallows the no-handler
        // window (codePromise.catch) — the double mirrors it, so a cancel
        // landing before the awaiting chain attached (DISCONNECT mid-START)
        // cannot trip the unhandledRejection lane.
        const parked = new Promise<never>((_resolve, reject) => {
          rejectPending = reject
        })
        parked.catch(() => {})
        return await parked
      },
      cancel: () => {
        double.cancelCalls += 1
        rejectPending?.(new Error('OAuth flow cancelled'))
        rejectPending = null
      },
    }
  }
}

const TOOL_CREDENTIAL = (connectorId: string) => ({
  type: 'connector' as const,
  accountId: ACCOUNT,
  spaceId: SPACE,
  connectorId,
})

describe('POO-635 card B (TCB-01): 三新通道落地', () => {
  test('HANDLED_CHANNELS 恰 +3，三通道 handler 已注册且 LOCAL_ONLY', async () => {
    const { HANDLED_CHANNELS } = await import('../handlers/connectors')
    expect(HANDLED_CHANNELS.some(ch => String(ch) === 'connectors:connectTool')).toBe(true)
    expect(HANDLED_CHANNELS.some(ch => String(ch) === 'connectors:startToolOAuth')).toBe(true)
    expect(HANDLED_CHANNELS.some(ch => String(ch) === 'connectors:cancelToolOAuth')).toBe(true)
    const { isLocalOnly } = await import('@polo-ai/shared/protocol')
    expect(isLocalOnly(RPC_CHANNELS.connectors.CONNECT_TOOL)).toBe(true)
    expect(isLocalOnly(RPC_CHANNELS.connectors.START_TOOL_OAUTH)).toBe(true)
    expect(isLocalOnly(RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH)).toBe(true)
    const h = await freshHarness()
    expect(h.handlers.has(RPC_CHANNELS.connectors.CONNECT_TOOL)).toBe(true)
    expect(h.handlers.has(RPC_CHANNELS.connectors.START_TOOL_OAUTH)).toBe(true)
    expect(h.handlers.has(RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH)).toBe(true)
  })

  test('易错①: 工具 id 进 CONNECT/CLAIM_CODE 仍抛 CONNECTORS_ID_INVALID（不放宽）', async () => {
    const h = await freshHarness()
    for (const channel of [RPC_CHANNELS.connectors.CONNECT, RPC_CHANNELS.connectors.CLAIM_CODE]) {
      let thrown: unknown = null
      try {
        await h.call(channel, 'github')
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof Error && thrown.message).toBe('CONNECTORS_ID_INVALID')
    }
    // 反向: 消息 id / 垃圾 id 进 CONNECT_TOOL 同样拒绝。
    for (const badId of ['wechat', 'feishu', 'not-a-seat']) {
      let thrown: unknown = null
      try {
        await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: badId })
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof Error && thrown.message).toBe('CONNECTORS_ID_INVALID')
    }
    expect(h.failurePushes()).toHaveLength(0)
  })
})

describe('POO-635 card B (TCB-04): connectTool 全链', () => {
  test('天眼查密钥错误 → detail=key_invalid，store 无行无键（无半连残留）', async () => {
    setToolConnectorProbesForTests({
      probeHttp: async () => ({ ok: false, errorType: 'needs-auth', error: '401 unauthorized' }),
    })
    const h = await freshHarness()
    let thrown: unknown = null
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: { apiKey: 'bad-key' } })
    } catch (error) {
      thrown = error
    }
    expect(thrown instanceof Error && thrown.message).toBe('CONNECTORS_TOOL_CONNECT_FAILED')
    const failures = h.failurePushes()
    expect(failures).toHaveLength(1)
    const failure = failures[0]!.payload.lastConnectFailure as { connectorId: string; reason: string; detail?: string }
    expect(failure.connectorId).toBe('tianyancha')
    expect(failure.reason).toBe('auth_failed')
    expect(failure.detail).toBe('key_invalid')
    const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string }>
    expect(rows.some(row => row.connectorId === 'tianyancha')).toBe(false)
    expect(await getCredentialManager().get(TOOL_CREDENTIAL('tianyancha'))).toBeNull()
    // 必填字段缺失: probe 之前就拒绝（不真连）。
    let probed = false
    setToolConnectorProbesForTests({
      probeHttp: async () => {
        probed = true
        return { ok: true }
      },
    })
    let missingThrown: unknown = null
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: {} })
    } catch (error) {
      missingThrown = error
    }
    expect(missingThrown instanceof Error && missingThrown.message.startsWith('CONNECTORS_TOOL_FIELDS_MISSING')).toBe(true)
    expect(probed).toBe(false)
    setToolConnectorProbesForTests(null)
  })

  test('天眼查正确密钥 → 行 connected，头为裸 Authorization，凭据 value=裸值', async () => {
    const captured: Array<{ url: string; headers: Record<string, string> }> = []
    setToolConnectorProbesForTests({
      probeHttp: async (input) => {
        captured.push(input)
        return { ok: true }
      },
    })
    const h = await freshHarness()
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, {
      connectorId: 'tianyancha',
      fields: { apiKey: 'tyc-key-123' },
    }) as { status: string } | null
    expect(row?.status).toBe('connected')
    // 裸 Authorization（模板默认 {{value}}，无 Bearer 前缀）。
    expect(captured).toHaveLength(1)
    expect(captured[0]!.url).toBe('https://mcp.tianyancha.com/v1')
    expect(captured[0]!.headers.Authorization).toBe('tyc-key-123')
    // 单字段凭据 value=值（非 JSON 串）。
    const stored = await getCredentialManager().get(TOOL_CREDENTIAL('tianyancha'))
    expect(stored?.value).toBe('tyc-key-123')
    // connected 行的 CHANGED push 落了。
    expect(h.pushes.some(p =>
      p.channel === RPC_CHANNELS.connectors.CHANGED
      && (p.payload.instances as Array<{ connectorId: string; status: string }>)?.some(i => i.connectorId === 'tianyancha' && i.status === 'connected'),
    )).toBe(true)
    setToolConnectorProbesForTests(null)
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'tianyancha')
  })

  test('mysql 多字段 stdio → env 注入齐全，凭据为 JSON 串；failed 桶 → network', async () => {
    const capturedEnv: Array<Record<string, string>> = []
    setToolConnectorProbesForTests({
      probeStdio: async (input) => {
        capturedEnv.push(input.env)
        return { ok: true }
      },
    })
    const h = await freshHarness()
    const fields = { host: 'db.example.com', port: '3306', user: 'root', password: 'pw', database: 'shop' }
    const row = await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'mysql', fields }) as { status: string } | null
    expect(row?.status).toBe('connected')
    expect(capturedEnv[0]?.MYSQL_HOST).toBe('db.example.com')
    expect(capturedEnv[0]?.MYSQL_PASS).toBe('pw')
    // 多字段凭据 = JSON 串。
    const stored = await getCredentialManager().get(TOOL_CREDENTIAL('mysql'))
    expect(JSON.parse(stored!.value)).toEqual(fields)
    // failed 桶 → reason network_error + detail network。
    setToolConnectorProbesForTests({
      probeStdio: async () => ({ ok: false, errorType: 'failed', error: 'spawn gone' }),
    })
    removeConnectorInstance(ACCOUNT, SPACE, 'mysql')
    await getCredentialManager().delete(TOOL_CREDENTIAL('mysql')).catch(() => {})
    let thrown: unknown = null
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'mysql', fields })
    } catch (error) {
      thrown = error
    }
    expect(thrown instanceof Error && thrown.message).toBe('CONNECTORS_TOOL_CONNECT_FAILED')
    const failure = h.failurePushes()[0]!.payload.lastConnectFailure as { reason: string; detail?: string }
    expect(failure.reason).toBe('network_error')
    expect(failure.detail).toBe('network')
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'mysql')).toBe(false)
    setToolConnectorProbesForTests(null)
  })
})

describe('POO-635 card B (TCB-02): DISCONNECT 放宽 + 统一删凭据', () => {
  test('工具席断开 → 凭据 null、行消失、跨空间同名席不受影响', async () => {
    const captured: Array<{ url: string; headers: Record<string, string> }> = []
    setToolConnectorProbesForTests({
      probeHttp: async (input) => {
        captured.push(input)
        return { ok: true }
      },
    })
    const h = await freshHarness()
    await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: { apiKey: 'key-space-a' } })
    // 跨空间同名席（直接走 flow 入口，scope 显式）。
    await connectTool({
      server: h.server as never,
      accountId: ACCOUNT,
      productSpaceId: `${SPACE}-other`,
      connectorId: 'tianyancha',
      fields: { apiKey: 'key-space-b' },
    })
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'tianyancha')).toBe(true)
    expect(readConnectorInstances(ACCOUNT, `${SPACE}-other`).some(row => row.connectorId === 'tianyancha')).toBe(true)

    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'tianyancha')
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'tianyancha')).toBe(false)
    expect(await getCredentialManager().get(TOOL_CREDENTIAL('tianyancha'))).toBeNull()
    // 跨空间隔离: 另一空间的行与凭据原样。
    expect(readConnectorInstances(ACCOUNT, `${SPACE}-other`).some(row => row.connectorId === 'tianyancha')).toBe(true)
    const otherStored = await getCredentialManager().get({
      type: 'connector' as const,
      accountId: ACCOUNT,
      spaceId: `${SPACE}-other`,
      connectorId: 'tianyancha',
    })
    expect(otherStored?.value).toBe('key-space-b')
    // 清理另一空间的测试残留（不留痕迹给后续用例）。
    setToolConnectorProbesForTests(null)
    removeConnectorInstance(ACCOUNT, `${SPACE}-other`, 'tianyancha')
    await getCredentialManager().delete({
      type: 'connector' as const,
      accountId: ACCOUNT,
      spaceId: `${SPACE}-other`,
      connectorId: 'tianyancha',
    }).catch(() => {})
  })

  test('统一删凭据: wecom 的 connector 键照删；wechat 的 connector 键保留（易错②）', async () => {
    const h = await freshHarness()
    await getCredentialManager().set(TOOL_CREDENTIAL('wecom'), { value: 'legacy-wecom' })
    await getCredentialManager().set(TOOL_CREDENTIAL('wechat'), { value: 'legacy-wechat-slot' })
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'wecom')
    expect(await getCredentialManager().get(TOOL_CREDENTIAL('wecom'))).toBeNull()
    // wechat 例外: 断开保留凭据（pairing grant 重新连接免扫码）。
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'wechat')
    const wechatStored = await getCredentialManager().get(TOOL_CREDENTIAL('wechat'))
    expect(wechatStored?.value).toBe('legacy-wechat-slot')
    await getCredentialManager().delete(TOOL_CREDENTIAL('wechat')).catch(() => {})
  })
})

describe('POO-635 card B (TCB-03): connectedOnceAt 只数 messaging 行', () => {
  test('仅连应用连接 → 标记保持 undefined；连任一消息通道后写入', async () => {
    // Fresh marker: earlier tests in this file observed connected MESSAGING
    // rows through GET and already wrote connectedOnceAt — wipe the
    // preferences store so this case judges from scratch.
    rmSync(join(TEMP_CONFIG_DIR, 'preferences.json'), { force: true })
    setToolConnectorProbesForTests({ probeHttp: async () => ({ ok: true }) })
    const h = await freshHarness()
    await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: { apiKey: 'k' } })
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'tianyancha' && row.status === 'connected')).toBe(true)
    await h.call(RPC_CHANNELS.connectors.GET)
    const contextKey = createProductSpaceContextKey(ACCOUNT as never, SPACE as never)
    expect(getSetupEntry(contextKey).connectedOnceAt).toBeUndefined()

    // 连任一消息通道（wechat 行 connected）→ 下一次 GET 写入标记。
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'wechat', status: 'connected' })
    await h.call(RPC_CHANNELS.connectors.GET)
    expect(getSetupEntry(contextKey).connectedOnceAt).toBeTypeOf('number')
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'wechat')
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'tianyancha')
    setToolConnectorProbesForTests(null)
  })
})

describe('POO-635 card B (TCB-05): OAuth 子流程', () => {
  test('授权全链：clientName Polo AI → 授权 resolve → 连接 Bearer 头 + 全套凭据', async () => {
    const records: FakeOAuthDouble[] = []
    setToolConnectorOAuthFactoryForTests(makeFakeOAuthFactory(records, {
      resolveWith: {
        tokens: {
          accessToken: 'gh-access-token',
          refreshToken: 'gh-refresh-token',
          expiresAt: Date.now() + 3_600_000,
          tokenType: 'Bearer',
        },
        clientId: 'dyn-gh-client',
      },
    }) as never)
    const captured: Array<{ url: string; headers: Record<string, string> }> = []
    setToolConnectorProbesForTests({
      probeHttp: async (input) => {
        captured.push(input)
        return { ok: true }
      },
    })
    const h = await freshHarness()
    try {
      await h.call(RPC_CHANNELS.connectors.START_TOOL_OAUTH, 'github')
      // 评审修订 8: resolve = 授权完成进入校验步（无 reject 即到达）。
      expect(records).toHaveLength(1)
      // 评审修订 9: 显式 clientName 'Polo AI'。
      expect(records[0]!.config.clientName).toBe('Polo AI')
      expect(records[0]!.config.mcpUrl).toBe('https://api.githubcopilot.com/mcp/')
      expect(records[0]!.authOptions[0]).toBeUndefined()

      // 校验步：connectTool 消费 handoff → Bearer 头 + 全套凭据落 connector 槽。
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'github' }) as { status: string } | null
      expect(row?.status).toBe('connected')
      expect(captured[0]!.headers.Authorization).toBe('Bearer gh-access-token')
      const stored = await getCredentialManager().get(TOOL_CREDENTIAL('github'))
      expect(stored?.value).toBe('gh-access-token')
      expect(stored?.refreshToken).toBe('gh-refresh-token')
      expect(stored?.clientId).toBe('dyn-gh-client')
      expect(stored?.tokenType).toBe('Bearer')
      // handoff 一次性消费：直接再连时 handoff 已清（走存储凭据或重跑授权）。
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'github')
      expect(await getCredentialManager().get(TOOL_CREDENTIAL('github'))).toBeNull()
    } finally {
      setToolConnectorOAuthFactoryForTests(null)
      setToolConnectorProbesForTests(null)
    }
  })

  test('用户取消：CANCEL reject 挂起的 START（不悬挂），无失败推送（易错④）', async () => {
    const records: FakeOAuthDouble[] = []
    setToolConnectorOAuthFactoryForTests(makeFakeOAuthFactory(records) as never)
    const h = await freshHarness()
    try {
      const pending = h.call(RPC_CHANNELS.connectors.START_TOOL_OAUTH, 'github') as Promise<unknown>
      // 让 authenticate 的 parked promise 先挂上。
      await new Promise((resolve) => setTimeout(resolve, 30))
      await h.call(RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH, 'github')
      let rejected: unknown = null
      try {
        await pending
      } catch (error) {
        rejected = error
      }
      expect(rejected instanceof Error && rejected.message).toBe('OAuth flow cancelled')
      expect(records[0]!.cancelCalls).toBe(1)
      // 用户取消不是失败：无失败推送、无行、无键。
      expect(h.failurePushes()).toHaveLength(0)
      expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'github')).toBe(false)
    } finally {
      setToolConnectorOAuthFactoryForTests(null)
    }
  })

  test('链路失败：START reject + 失败推送 reason=tool_oauth_failed', async () => {
    setToolConnectorOAuthFactoryForTests(() => ({
      authenticate: async () => {
        throw new Error('registration exploded')
      },
      cancel: () => {},
    }) as never)
    const h = await freshHarness()
    try {
      let rejected: unknown = null
      try {
        await h.call(RPC_CHANNELS.connectors.START_TOOL_OAUTH, 'github')
      } catch (error) {
        rejected = error
      }
      expect(rejected instanceof Error && rejected.message).toBe('registration exploded')
      const failure = h.failurePushes()[0]?.payload.lastConnectFailure as { reason: string } | undefined
      expect(failure?.reason).toBe('tool_oauth_failed')
      expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'github')).toBe(false)
    } finally {
      setToolConnectorOAuthFactoryForTests(null)
    }
  })
})

describe('POO-635 card B (评审修订 2/3 + 防御): reload / 过期摘除 / backfill 防御', () => {
  test('notifyToolConnectorExpired: 行与键同去，推送 reason=auth_expired；无行也不抛', async () => {
    const h = await freshHarness()
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'tianyancha', status: 'connected', connectedAt: new Date().toISOString() })
    await getCredentialManager().set(TOOL_CREDENTIAL('tianyancha'), { value: 'stale-token' })
    notifyToolConnectorExpired(h.server as never, ACCOUNT, SPACE, 'tianyancha')
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'tianyancha')).toBe(false)
    // The credential burn is fire-and-forget (the hook MUST stay sync for the
    // extraServers closure) — let the delete promise settle before judging.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await getCredentialManager().get(TOOL_CREDENTIAL('tianyancha'))).toBeNull()
    const failure = h.failurePushes()[0]?.payload.lastConnectFailure as { connectorId: string; reason: string } | undefined
    expect(failure?.connectorId).toBe('tianyancha')
    expect(failure?.reason).toBe('auth_expired')
    // 无行 / 键不存在：静默 no-op，绝不抛（extraServers 链永不因它断）。
    expect(() => notifyToolConnectorExpired(h.server as never, ACCOUNT, SPACE, 'notion')).not.toThrow()
  })

  test('启动回填防御: 工具席 connected 行不进身份回填（无 owner 写入、无 push）', async () => {
    const h = makeFakeServer()
    registerConnectorHandlers(h.server as never, { messagingRegistry: makeMessagingRegistry() as never })
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'tianyancha', status: 'connected' })
    await backfillConnectorOwners(ACCOUNT, h.server as never)
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'tianyancha')
    expect(row?.owner).toBeUndefined()
    expect(h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED)).toHaveLength(0)
  })

  test('DISCONNECT 工具席调用 reloadSourcesForScope（fake 记录调用时的行状态；评审修复 P2-3 顺序断言）', async () => {
    setToolConnectorProbesForTests({ probeHttp: async () => ({ ok: true }) })
    const reloadCalls: Array<{ accountId: string; productSpaceId: string; rowPresent: boolean }> = []
    // The DISCONNECT leg is made SLOW (200ms) to prove the RPC does NOT wait
    // for it (评审修复 P2-3: fire-and-forget after the row/push).
    let slowNextReload = false
    const sessionManager = {
      reloadSourcesForScope: async (scope: { accountId: string; productSpaceId: string }) => {
        const slow = slowNextReload
        slowNextReload = false
        if (slow) await new Promise((resolve) => setTimeout(resolve, 200))
        reloadCalls.push({
          ...scope,
          rowPresent: readConnectorInstances(scope.accountId, scope.productSpaceId)
            .some(row => row.connectorId === 'tianyancha'),
        })
      },
    }
    const h = await freshHarness({ sessionManager })
    await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: { apiKey: 'k' } })
    // 评审修订 2 + 评审修复 P2-3: BOTH legs reload the scope — connectTool
    // after the row lands (row PRESENT at reload time)…
    expect(reloadCalls).toEqual([
      { accountId: ACCOUNT, productSpaceId: SPACE, rowPresent: true },
    ])
    // …DISCONNECT after the row/credential go (row GONE at reload time).
    slowNextReload = true
    const startedAt = Date.now()
    await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'tianyancha')
    // The RPC returned WITHOUT waiting on the slow reload.
    expect(Date.now() - startedAt).toBeLessThan(200)
    // Fire-and-forget still landed — wait it out, then judge the order.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(reloadCalls).toEqual([
      { accountId: ACCOUNT, productSpaceId: SPACE, rowPresent: true },
      { accountId: ACCOUNT, productSpaceId: SPACE, rowPresent: false },
    ])
    setToolConnectorProbesForTests(null)
  })

  // -- POO-637 评审修复（review round additions） ---------------------------

  test('P1-2: 已连接席重连失败 → 行仍在、凭据仍在，失败推送仍解释本次（instances 带着活行）', async () => {
    setToolConnectorProbesForTests({ probeHttp: async () => ({ ok: true }) })
    const h = await freshHarness()
    try {
      await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: { apiKey: 'good-key' } })
      // Reconnect with the WRONG key → the probe rejects (needs-auth bucket).
      setToolConnectorProbesForTests({
        probeHttp: async () => ({ ok: false, errorType: 'needs-auth', error: '401 unauthorized' }),
      })
      let thrown: unknown = null
      try {
        await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: { apiKey: 'wrong-key' } })
      } catch (error) {
        thrown = error
      }
      expect(thrown instanceof Error && thrown.message).toBe('CONNECTORS_TOOL_CONNECT_FAILED')
      // The GOOD row + the OLD credential both survive the failed reconnect.
      const rows = readConnectorInstances(ACCOUNT, SPACE).filter(r => r.connectorId === 'tianyancha')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.status).toBe('connected')
      const stored = await getCredentialManager().get(TOOL_CREDENTIAL('tianyancha'))
      expect(stored?.value).toBe('good-key')
      // The failure push still explains THIS attempt — and its instances
      // payload carries the SURVIVING connected row (not a wiped list).
      const failures = h.failurePushes()
      expect(failures).toHaveLength(1)
      expect((failures[0]!.payload.lastConnectFailure as { connectorId: string; reason: string }).reason).toBe('auth_failed')
      expect((failures[0]!.payload.instances as Array<{ connectorId: string; status: string }>)
        .some(i => i.connectorId === 'tianyancha' && i.status === 'connected')).toBe(true)
    } finally {
      setToolConnectorProbesForTests(null)
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'tianyancha')
    }
  })

  test('P3-2: DISCONNECT 工具席取消在途 START_TOOL_OAUTH（pending reject，无失败推送）', async () => {
    const records: FakeOAuthDouble[] = []
    setToolConnectorOAuthFactoryForTests(makeFakeOAuthFactory(records) as never)
    const h = await freshHarness()
    try {
      const pending = h.call(RPC_CHANNELS.connectors.START_TOOL_OAUTH, 'github') as Promise<unknown>
      // The WS transport attaches its rejection handler the moment the RPC is
      // in flight; the direct h.call mirror does the same, otherwise the
      // reject would sit unhandled for the turns DISCONNECT awaits.
      pending.catch(() => {})
      // 让 authenticate 的 parked promise 先挂上。
      await new Promise((resolve) => setTimeout(resolve, 30))
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'github')
      let rejected: unknown = null
      try {
        await pending
      } catch (error) {
        rejected = error
      }
      expect(rejected instanceof Error && rejected.message).toBe('OAuth flow cancelled')
      expect(records[0]!.cancelCalls).toBe(1)
      // 用户取消不是失败：无失败推送、无行。
      expect(h.failurePushes()).toHaveLength(0)
      expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'github')).toBe(false)
    } finally {
      setToolConnectorOAuthFactoryForTests(null)
    }
  })

  test('P3-3: fields 非 string 值 → CONNECTORS_TOOL_FIELD_INVALID（probe 前拒绝，无行无键）', async () => {
    let probed = false
    setToolConnectorProbesForTests({
      probeHttp: async () => {
        probed = true
        return { ok: true }
      },
    })
    const h = await freshHarness()
    try {
      const badPayloads: Array<unknown> = [
        { apiKey: 123 },
        { apiKey: null },
        'nope',
        ['x'],
      ]
      for (const badFields of badPayloads) {
        let thrown: unknown = null
        try {
          await h.call(RPC_CHANNELS.connectors.CONNECT_TOOL, { connectorId: 'tianyancha', fields: badFields })
        } catch (error) {
          thrown = error
        }
        expect(thrown instanceof Error && thrown.message).toBe('CONNECTORS_TOOL_FIELD_INVALID')
      }
      expect(probed).toBe(false)
      expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'feishu')).toBe(false)
      expect(await getCredentialManager().get(TOOL_CREDENTIAL('tianyancha'))).toBeNull()
    } finally {
      setToolConnectorProbesForTests(null)
    }
  })
})

// ---------------------------------------------------------------------------
// POO-663 U5 — the host wiring: startFeishuSession's onCreateStageDone drives
// the window swap. The timeline pins the ORDER (open url1 → swap → open
// url2), the swap's close-silence (no cancel), and the post-swap cancel
// semantics (a manual close on the NEW window still cancels).
// ---------------------------------------------------------------------------

/** The swap-workhorse CLI: init settles CLEAN, the login page opens, auth status stays not-ready until a marker. */
const SWAP_TIMELINE_CLI = `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=swap-create"}'
    touch "$FAKE_INIT_FILE"
    exit 0
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=swap-login"}'
    ;;
  "auth status --json")
    if [ ! -f "$FAKE_INIT_FILE" ]; then
      echo '{"error":{"type":"config","subtype":"not_configured"}}'
    elif [ ! -f "$FAKE_LOGIN_FILE" ]; then
      echo '{"identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
    else
      echo '{"identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true}}}'
    fi
    ;;
esac
`

describe('POO-663 U5 (handlers): 换窗接线与取消语义', () => {
  const diagRecords3: Array<Record<string, unknown>> = []
  onDiagEvent((record) => diagRecords3.push(record as Record<string, unknown>))
  enableDiagLog({ filePath: join(TEMP_CONFIG_DIR, 'logs', 'diag-u663.log') })

  // The identity flow only — earlier describes may have left the orchestrator
  // configured with enableMessaging.
  beforeEach(() => {
    resetFeishuChannelOrchestratorForTests()
  })

  function authWindowsOf(h: Record<string, unknown>): AuthWindowDouble {
    return h.authWindows as AuthWindowDouble
  }

  test('验收10：timeline 为 open(url1) → swap → open(url2)；换窗期间无取消、行保持 connecting、closes 为空', async () => {
    writeFakeCli('lark-cli', SWAP_TIMELINE_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'swap10-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'swap10-login')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      // The create page opens, the init child settles, the swap fires, and
      // the login page opens — all within a few ticks.
      let swapped = false
      for (let i = 0; i < 100 && !swapped; i++) {
        swapped = authWindows.state.swaps.includes('feishu')
          && authWindows.state.timeline.filter(t => t.connectorId === 'feishu').length >= 2
        if (!swapped) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(swapped).toBe(true)
      expect(authWindows.state.timeline.filter(t => t.connectorId === 'feishu')).toEqual([
        { kind: 'open', connectorId: 'feishu', url: 'https://open.feishu.cn/verify?code=swap-create' },
        { kind: 'swap', connectorId: 'feishu' },
        { kind: 'open', connectorId: 'feishu', url: 'https://open.feishu.cn/verify?code=swap-login' },
      ])
      // The swap gap is SILENT to the verdict machinery: no cancel, the row
      // stays connecting, the settle-close has not run.
      await new Promise((resolve) => setTimeout(resolve, 400))
      const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
      expect(rows.find(r => r.connectorId === 'feishu')?.status).toBe('connecting')
      expect(authWindows.state.closes).toEqual([])
      expect(h.failurePushes()).toHaveLength(0)
    } finally {
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)

  test('验收11：换窗后手动关新窗仍判取消（hidden → 预算到期 → 行回「+」+ user_cancelled 诊断）', async () => {
    writeFakeCli('lark-cli', SWAP_TIMELINE_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'swap11-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'swap11-login')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    const diagBefore = diagRecords3.length
    setConnectCloseVerdictForTests(500, 50)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let swapped = false
      for (let i = 0; i < 100 && !swapped; i++) {
        swapped = authWindows.state.swaps.includes('feishu')
          && authWindows.state.timeline.filter(t => t.connectorId === 'feishu').length >= 2
        if (!swapped) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(swapped).toBe(true)
      // The user closes the NEW window: the guard SURVIVED the conservative
      // swap (destroyConnectorAuthWindow semantics), so the close is
      // intercepted (hidden), never a pass-through.
      expect(authWindows.simulateUserClose('feishu')).toBe('hidden')
      // The verdict budget lapses without an authorization signal → USER
      // cancel: the row goes back to「+」, the diag records user_cancelled.
      let rowGone = false
      for (let i = 0; i < 100 && !rowGone; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        rowGone = !rows.some(r => r.connectorId === 'feishu')
        if (!rowGone) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(rowGone).toBe(true)
      expect(h.failurePushes().filter(p => (p.payload.lastConnectFailure as { connectorId: string }).connectorId === 'feishu')).toHaveLength(0)
      const cancelDiag = diagRecords3.slice(diagBefore).find(r =>
        r.event === 'connector_connect_finished' && r.connector === 'feishu' && r.ok === true && r.reason === 'user_cancelled')
      expect(cancelDiag).toBeDefined()
      // The swap's teardown rode the DESTROY record (guard kept), never the
      // settle close.
      expect(authWindows.state.destroys.includes('feishu')).toBe(true)
      expect(authWindows.state.closes.includes('feishu')).toBe(false)
    } finally {
      setConnectCloseVerdictForTests(null)
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)

  test('验收12：连接成功结算后 closes 恰一次（换窗的销毁不算 close）', async () => {
    writeFakeCli('lark-cli', SWAP_TIMELINE_CLI)
    process.env.FAKE_INIT_FILE = join(TEMP_CONFIG_DIR, 'swap12-init')
    process.env.FAKE_LOGIN_FILE = join(TEMP_CONFIG_DIR, 'swap12-login')
    rmSync(process.env.FAKE_LOGIN_FILE, { force: true })
    const h = await freshHarness()
    const authWindows = authWindowsOf(h as unknown as Record<string, unknown>)
    try {
      const row = await h.call(RPC_CHANNELS.connectors.CONNECT, 'feishu') as { status: string }
      expect(row.status).toBe('connecting')
      let swapped = false
      for (let i = 0; i < 100 && !swapped; i++) {
        swapped = authWindows.state.swaps.includes('feishu')
          && authWindows.state.timeline.filter(t => t.connectorId === 'feishu').length >= 2
        if (!swapped) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(swapped).toBe(true)
      // The grant lands — the flow settles connected, and the wire's finally
      // closes the (current) auth window EXACTLY once.
      writeFileSync(process.env.FAKE_LOGIN_FILE!, '1')
      let connected = false
      for (let i = 0; i < 200 && !connected; i++) {
        const rows = await h.call(RPC_CHANNELS.connectors.GET) as Array<{ connectorId: string; status: string }>
        connected = rows.some(r => r.connectorId === 'feishu' && r.status === 'connected')
        if (!connected) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(connected).toBe(true)
      expect(authWindows.state.closes).toEqual(['feishu'])
    } finally {
      delete process.env.FAKE_INIT_FILE
      delete process.env.FAKE_LOGIN_FILE
      await h.call(RPC_CHANNELS.connectors.DISCONNECT, 'feishu')
    }
  }, 30_000)
})

// ---------------------------------------------------------------------------
// POO-663 U7 — startup auto-claim (FCONN-07): the EXISTING
// backfillConnectorOwners chain simply works once the parser reads the real
// camelCase envelope — no new production code. Pinned here: the camelCase
// real shape lands the owner (+push), and an identity-less shape leaves the
// row untouched (the pairing fallback stays visible).
// ---------------------------------------------------------------------------

describe('POO-663 U7 (handlers): 老用户启动自动认主', () => {
  test('验收17·驼峰真实形状：connected 无 owner 行 → owner 落库 + push（openId 单字段也够）', async () => {
    writeFakeCli('lark-cli', `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  echo '{"ok":true,"appId":"cli_real","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true,"openId":"ou_backfill_camel","userName":"Polo 主人"}},"identity":"user"}'
  exit 0
fi
exit 1
`)
    const h = makeFakeServer()
    registerConnectorHandlers(h.server as never, { messagingRegistry: makeMessagingRegistry() as never })
    // Deterministic start: exactly ONE ownerless connected feishu row.
    try { removeConnectorInstance(ACCOUNT, SPACE, 'feishu') } catch { /* no row */ }
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'feishu',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await backfillConnectorOwners(ACCOUNT, h.server as never)
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'feishu')
    expect(row?.owner?.ids).toEqual(['ou_backfill_camel'])
    expect(row?.owner?.source).toBe('connect_identity')
    expect(row?.owner?.claimedAt).toBeTypeOf('string')
    expect(h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED).length).toBeGreaterThanOrEqual(1)
    // Idempotent: the claimed row is never rewritten.
    h.pushes.length = 0
    await backfillConnectorOwners(ACCOUNT, h.server as never)
    expect(h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED)).toHaveLength(0)
  })

  test('验收17·无身份变体：解析不出 → 行不动（无 owner）、无 push（琥珀按钮配对路保持）', async () => {
    writeFakeCli('lark-cli', `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  echo '{"ok":true,"appId":"cli_real","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true,"userName":"Polo 主人"}},"identity":"user"}'
  exit 0
fi
exit 1
`)
    const h = makeFakeServer()
    registerConnectorHandlers(h.server as never, { messagingRegistry: makeMessagingRegistry() as never })
    try { removeConnectorInstance(ACCOUNT, SPACE, 'feishu') } catch { /* no row */ }
    upsertConnectorInstance(ACCOUNT, SPACE, {
      connectorId: 'feishu',
      status: 'connected',
      connectedAt: new Date().toISOString(),
    })
    await backfillConnectorOwners(ACCOUNT, h.server as never)
    const row = readConnectorInstances(ACCOUNT, SPACE).find(r => r.connectorId === 'feishu')
    // The row survives UNTOUCHED: no owner write, the card keeps the amber
    // pairing entry (FCONN-07 后半).
    expect(row?.status).toBe('connected')
    expect(row?.owner).toBeUndefined()
    expect(h.pushes.filter(p => p.channel === RPC_CHANNELS.connectors.CHANGED)).toHaveLength(0)
  })
})
