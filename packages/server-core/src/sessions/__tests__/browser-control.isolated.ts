/**
 * POO-265 U3a — server-side browser control gate, RPC and capability method.
 *
 * Coverage of plan decision E「U3a 服务端」(plan.md lines 180-188), one group
 * per deliverable:
 *
 * 1. `ManagedSession.browserControl { mode, abort }` + the ONE transition
 *    path (`setBrowserControl`): installs a fresh epoch, aborts the outgoing
 *    one, cancels `browserActionAuthorizations` on taken_over/stopped (card
 *    settles as denied; `cancel()` is non-terminal), notifies the desktop
 *    through the OPTIONAL `setAgentControlState` capability, and broadcasts
 *    `browserArea.CONTROL_CHANGED`.
 * 2. `gateBrowserPaneFns` / `gateBrowserControlFn` (domain/browser-control.ts):
 *    `mode !== 'none'` throws the coded `BrowserControlError`; in-flight calls
 *    race the epoch abort and reject with the NEW mode; settled calls are
 *    untouched. Wrapped BEFORE `guardManagedCallbackRecord`
 *    (`assertExecutionCallbackAllowed` untouched — no test needed here, the
 *    guard order is structural).
 * 3. `browser_tool` surfaces the gate as a coded `isError: true` result and
 *    the turn continues (no cancelProcessing, no `browserFastAbortController`
 *    abort) — plan risk row「接管误触发整轮停止」and Proof BROWSER-07 server part.
 * 4. `ownBrowserFastDecider` returns the same-gated fn; `dispose` still
 *    reaches the original (runtime disposal + shutdown drain identity).
 * 5. Turn boundaries: turn start resets to `none` (next message auto
 *    hand-back, spec R2-A) and notifies the desktop; turn end clears.
 * 6. `tool_start` keeps instance resolution + overlay activation inside the
 *    `mode === 'none'` world.
 * 7. RPC `sessions.browserControl`: SAME boundary as `sessions.CANCEL` —
 *    ownership violation and unknown session are refused with the identical
 *    error.
 * 8. Capability degradation lives with `RemoteBrowserPaneManager.test.ts`.
 */

import { describe, expect, it, mock, beforeEach, afterEach } from 'bun:test'
import { SessionManager } from '../SessionManager'
import {
  BrowserControlError,
  BROWSER_AGENT_TAKEN_OVER,
  BROWSER_AGENT_STOPPED,
  gateBrowserPaneFns,
  type BrowserControlGateTarget,
} from '../../domain/browser-control'
import { BrowserActionAuthorization, browserActionDigest, BrowserActionNotDispatched, type BrowserActionConfirmation, type BrowserActionDispatchLease, type BrowserActionFacts, type BrowserActionScope } from '@polo-ai/shared/agent/browser-action-authorization'
import { createBrowserTools, type BrowserPaneFns } from '@polo-ai/shared/agent/browser-tools'
import type { BrowserFastDeciderFn } from '@polo-ai/shared/agent/browser-fast-decider'
import { RPC_CHANNELS, CodedError } from '@polo-ai/shared/protocol'
import type { RpcServer, HandlerFn } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import { registerSessionsHandlers } from '../../handlers/rpc/sessions'
import {
  setRuntimeActiveProductSpaceAccount,
  setRuntimeActiveProductSpace,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
} from '../../handlers/rpc/trusted-product-space-account'

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

/** Managed stub shape — extra keys are the runtime fields each test drives. */
type ManagedStub = { id: string; [key: string]: any }

function makeManaged(id = 'sess-1'): ManagedStub {
  return {
    id,
    workspace: { id: 'ws-a', rootPath: '/tmp/polo-test-ws' },
    messages: [],
    messageQueue: [],
    isProcessing: false,
    processingGeneration: 0,
    runtimeOwnerToken: 'tok-1',
  }
}

/** Full BrowserPaneFns double — only the members under test do anything.
 * Returned as the OBJECT LITERAL type (`satisfies`), so it keeps the implicit
 * index signature `gateBrowserPaneFns`'s constraint needs. */
function makePaneFns(overrides: Partial<BrowserPaneFns> = {}) {
  // navigate & co. route through the authorization path in the tool runtime;
  // this stub hands the dispatch straight through so the recovery leg of the
  // "turn continues" test reaches the capability fns. The gate throws BEFORE
  // this stub while a blocking mode is active, so a throwing body is enough
  // for the blocked legs.
  const authorizeCommand: NonNullable<BrowserPaneFns['authorizeCommand']> = async (_parts, dispatch) => dispatch(
    {
      browserId: 'browser-1', documentId: 'doc-1', url: 'https://example.com/', frameUrl: 'https://example.com/',
      connected: true, tag: 'body', role: 'document', name: '', href: '', inputType: '', formText: '',
      fields: {}, hasInlineMutation: false,
    },
    { id: 'lease-1', issuedAt: Date.now(), expiresAt: Date.now() + 60_000, scope: { accountId: 'a', productSpaceId: 'p', sessionId: 's', generation: 1 } },
  )
  return {
    authorizeCommand,
    openPanel: async () => ({ instanceId: 'browser-1' }),
    navigate: async () => ({ url: 'https://example.com', title: 'Example' }),
    snapshot: async () => ({ url: 'https://example.com', title: 'Example', nodes: [] }),
    click: async () => {},
    clickAt: async () => {},
    drag: async () => {},
    fill: async () => {},
    type: async () => {},
    select: async () => {},
    setClipboard: async () => {},
    getClipboard: async () => '',
    screenshot: async () => ({ imageBuffer: Buffer.from('png'), imageFormat: 'png' }),
    screenshotRegion: async () => ({ imageBuffer: Buffer.from('png'), imageFormat: 'png' }),
    getConsoleLogs: async () => [],
    windowResize: async () => ({ width: 100, height: 100 }),
    getNetworkLogs: async () => [],
    waitFor: async () => ({ ok: true as const, kind: 'selector', elapsedMs: 1, detail: '' }),
    sendKey: async () => {},
    getDownloads: async () => [],
    upload: async () => {},
    scroll: async () => {},
    goBack: async () => {},
    goForward: async () => {},
    evaluate: async () => ({}),
    readText: async () => ({ text: '', truncated: false, totalLength: 0 }),
    focusWindow: async () => ({ instanceId: 'browser-1', title: 't', url: 'u' }),
    releaseControl: async () => ({ action: 'released' as const, affectedIds: [] }),
    closeWindow: async () => ({ action: 'closed' as const, affectedIds: [] }),
    hideWindow: async () => ({ action: 'hidden' as const, affectedIds: [] }),
    listWindows: async () => [],
    detectChallenge: async () => ({ detected: false, provider: 'none', signals: [] }),
    ...overrides,
  } satisfies BrowserPaneFns
}

function stubBpm() {
  return {
    getOrCreateForSession: mock((_sessionId: string, _options?: unknown) => 'browser-1'),
    setAgentControl: mock((_sessionId: string, _meta?: unknown, _options?: unknown) => {}),
    clearAgentControl: mock((_sessionId: string) => {}),
    setAgentControlState: mock((_sessionId: string, _mode: string) => {}),
    clearVisualsForSession: mock(async (_sessionId: string) => {}),
    unbindAllForSession: mock((_sessionId: string) => {}),
  }
}

// ---------------------------------------------------------------------------
// 1+5. Transition path and turn boundaries (SessionManager)
// ---------------------------------------------------------------------------

describe('browserControl transitions (decision E: setBrowserControl + broadcast + desktop notify)', () => {
  it('E-RPC: taken_over installs a fresh epoch, cancels the authorization, notifies the desktop and broadcasts', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)

    const authorization = { cancel: mock(() => {}) }
    manager.browserActionAuthorizations.set(managed.id, authorization)

    const broadcasts: Array<{ channel: string; target: unknown; payload: unknown }> = []
    manager.setEventSink((channel: string, target: unknown, payload: unknown) => {
      broadcasts.push({ channel, target, payload })
    })

    const bpm = stubBpm()
    manager.browserPaneManager = bpm

    const result = manager.setBrowserControl(managed.id, 'taken_over')

    expect(result).toEqual({ mode: 'taken_over' })
    expect(managed.browserControl.mode).toBe('taken_over')
    expect(managed.browserControl.abort).toBeInstanceOf(AbortController)
    expect(authorization.cancel).toHaveBeenCalledTimes(1)
    expect(bpm.setAgentControlState).toHaveBeenCalledWith(managed.id, 'taken_over')
    expect(bpm.clearAgentControl).not.toHaveBeenCalled()
    // r2 N2: the broadcast targets the session's OWN workspace (r1 m1 —
    // `{ to: 'all' }` would leak session ids + control state across
    // workspaces); pinned here so a revert to `{ to: 'all' }` turns red.
    expect(broadcasts).toEqual([{
      channel: RPC_CHANNELS.browserArea.CONTROL_CHANGED,
      target: { to: 'workspace', workspaceId: 'ws-a' },
      payload: { workspaceId: 'ws-a', sessionId: managed.id, mode: 'taken_over' },
    }])
  })

  it('E-RPC: stopped cancels the authorization and notifies with the stopped mode', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const authorization = { cancel: mock(() => {}) }
    manager.browserActionAuthorizations.set(managed.id, authorization)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm

    expect(manager.setBrowserControl(managed.id, 'stopped')).toEqual({ mode: 'stopped' })
    expect(managed.browserControl.mode).toBe('stopped')
    expect(authorization.cancel).toHaveBeenCalledTimes(1)
    expect(bpm.setAgentControlState).toHaveBeenCalledWith(managed.id, 'stopped')
  })

  it('a SYNCHRONOUS setAgentControlState throw still installs the mode and broadcasts (r2 N4)', () => {
    // The m2b shape (r2 review): the desktop capability throws SYNCHRONOUSLY.
    // The transition must not surface the throw — by then the mode is
    // installed and the authorization cancelled, so skipping the broadcast
    // below would leave clients unaware of the new mode.
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const authorization = { cancel: mock(() => {}) }
    manager.browserActionAuthorizations.set(managed.id, authorization)
    const broadcasts: Array<{ channel: string; target: unknown; payload: unknown }> = []
    manager.setEventSink((channel: string, target: unknown, payload: unknown) => {
      broadcasts.push({ channel, target, payload })
    })
    manager.browserPaneManager = {
      setAgentControlState: () => { throw new Error('desktop sync failure') },
      clearAgentControl: () => {},
    }

    expect(() => manager.setBrowserControl(managed.id, 'stopped')).not.toThrow()
    expect(managed.browserControl.mode).toBe('stopped')
    expect(authorization.cancel).toHaveBeenCalledTimes(1)
    expect(broadcasts).toEqual([{
      channel: RPC_CHANNELS.browserArea.CONTROL_CHANGED,
      target: { to: 'workspace', workspaceId: 'ws-a' },
      payload: { workspaceId: 'ws-a', sessionId: managed.id, mode: 'stopped' },
    }])
  })

  it('E-RPC: hand-back (none) restores the capability world and clears the desktop control', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm
    manager.setBrowserControl(managed.id, 'taken_over')

    const broadcasts: Array<{ channel: string; payload: unknown }> = []
    manager.setEventSink((channel: string, _target: unknown, payload: unknown) => {
      broadcasts.push({ channel, payload })
    })

    expect(manager.setBrowserControl(managed.id, 'none')).toEqual({ mode: 'none' })
    expect(managed.browserControl.mode).toBe('none')
    expect(bpm.setAgentControlState).toHaveBeenCalledTimes(1) // only the takeover
    expect(bpm.clearAgentControl).toHaveBeenCalledWith(managed.id)
    expect(broadcasts).toEqual([{
      channel: RPC_CHANNELS.browserArea.CONTROL_CHANGED,
      payload: { workspaceId: 'ws-a', sessionId: managed.id, mode: 'none' },
    }])
  })

  it('E-RPC: same-mode sets are idempotent (no re-cancel, no re-broadcast)', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const authorization = { cancel: mock(() => {}) }
    manager.browserActionAuthorizations.set(managed.id, authorization)
    const broadcasts: unknown[] = []
    manager.setEventSink((_channel: string, _target: unknown, payload: unknown) => broadcasts.push(payload))

    manager.setBrowserControl(managed.id, 'taken_over')
    manager.setBrowserControl(managed.id, 'taken_over')

    expect(authorization.cancel).toHaveBeenCalledTimes(1)
    expect(broadcasts).toHaveLength(1)
  })

  it('E-RPC: an invalid mode literal is rejected', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    expect(() => manager.setBrowserControl(managed.id, 'paused')).toThrow('Invalid browser control mode')
    expect(managed.browserControl).toBeUndefined()
  })

  it('E-RPC: never calls cancelProcessing and never aborts browserFastAbortController (plan risk「接管误触发整轮停止」)', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const cancelProcessingSpy = mock((_sessionId: string, _silent?: boolean) => Promise.resolve())
    manager.cancelProcessing = cancelProcessingSpy
    manager.setProcessing(managed, true)
    const turnSignal = managed.browserFastAbortController.signal as AbortSignal
    expect(turnSignal.aborted).toBeFalse()

    manager.setBrowserControl(managed.id, 'taken_over')
    manager.setBrowserControl(managed.id, 'stopped')

    expect(cancelProcessingSpy).not.toHaveBeenCalled()
    expect(turnSignal.aborted).toBeFalse()
    manager.setProcessing(managed, false)
  })
})

describe('browserControl turn boundaries (decision E: reset at start, clear at end)', () => {
  it('R2-A: the next message (turn start) hands the browser back automatically and notifies the desktop', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm
    manager.setBrowserControl(managed.id, 'taken_over')
    const outgoingSignal = (managed.browserControl.abort as AbortController).signal

    manager.setProcessing(managed, true)

    expect(managed.browserControl.mode).toBe('none')
    expect(managed.browserControl.abort.signal).not.toBe(outgoingSignal)
    expect(outgoingSignal.aborted).toBeTrue()
    // The auto hand-back must reach the desktop so a takeover taken while the
    // session was idle unlocks on the next message.
    expect(bpm.clearAgentControl).toHaveBeenCalledWith(managed.id)
    manager.setProcessing(managed, false)
  })

  it('turn start from an already-none session is an idempotent no-op (no desktop call, no broadcast)', () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm
    const broadcasts: unknown[] = []
    manager.setEventSink((_channel: string, _target: unknown, payload: unknown) => broadcasts.push(payload))

    manager.setProcessing(managed, true)

    expect(bpm.clearAgentControl).not.toHaveBeenCalled()
    expect(broadcasts).toHaveLength(0)
    manager.setProcessing(managed, false)
  })

  it('steady-state turn: the REAL turn start installs an epoch and a mid-turn stop interrupts the in-flight call (r1 M2)', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)

    // Real turn start — NO manual epoch is preinstalled (the common path).
    manager.setProcessing(managed, true)
    expect(managed.browserControl).toBeDefined()
    expect(managed.browserControl.mode).toBe('none')

    let release!: () => void
    const gated = gateBrowserPaneFns(managed as BrowserControlGateTarget, {
      navigate: async (_url: string) => {
        await new Promise<void>(resolve => { release = resolve })
        return { url: 'x', title: 't' }
      },
    })
    const inFlight = gated.navigate('https://example.com')
    await Bun.sleep(5)

    // The user presses 停止 mid-call in the steady state (no prior transition
    // this turn): the epoch installed at turn start is what races the call.
    manager.setBrowserControl(managed.id, 'stopped')

    await expect(inFlight).rejects.toBeInstanceOf(BrowserControlError)
    await expect(inFlight).rejects.toMatchObject({ code: BROWSER_AGENT_STOPPED })
    release()
    manager.setProcessing(managed, false)
  })

  it('turn end clears the browserControl state entirely and broadcasts none when it changed', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm
    manager.persistSession = mock(() => {})
    const broadcasts: Array<{ channel: string; payload: unknown }> = []
    manager.setEventSink((channel: string, _target: unknown, payload: unknown) => broadcasts.push({ channel, payload }))

    manager.setProcessing(managed, true)
    manager.setBrowserControl(managed.id, 'taken_over')
    broadcasts.length = 0

    await manager.onProcessingStopped(managed.id, 'complete')

    expect(managed.browserControl).toBeUndefined()
    expect(broadcasts).toEqual([{
      channel: RPC_CHANNELS.browserArea.CONTROL_CHANGED,
      payload: { workspaceId: 'ws-a', sessionId: managed.id, mode: 'none' },
    }])
  })

  it('turn end after a normal (none) turn does not broadcast', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    manager.browserPaneManager = stubBpm()
    manager.persistSession = mock(() => {})
    const broadcasts: unknown[] = []
    manager.setEventSink((_channel: string, _target: unknown, payload: unknown) => broadcasts.push(payload))

    manager.setProcessing(managed, true)
    manager.setBrowserControl(managed.id, 'none') // no-op

    await manager.onProcessingStopped(managed.id, 'complete')

    expect(managed.browserControl).toBeUndefined()
    expect(broadcasts).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 6. tool_start keeps the overlay world inside mode === 'none'
// ---------------------------------------------------------------------------

describe('tool_start overlay activation (decision E: getOrCreateForSession + setAgentControl gated)', () => {
  const NAVIGATE_EVENT = {
    type: 'tool_start' as const,
    toolName: 'browser_tool',
    toolUseId: 't-1',
    input: { command: 'navigate https://example.com' },
  }

  it('mode none resolves the instance and activates the overlay as before', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm

    await manager.processEvent(managed, NAVIGATE_EVENT)

    expect(bpm.getOrCreateForSession).toHaveBeenCalledWith(managed.id, { workspaceId: 'ws-a' })
    expect(bpm.setAgentControl).toHaveBeenCalled()
  })

  it('taken_over skips instance resolution and overlay activation (the gated tool call fails with the coded error instead)', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const bpm = stubBpm()
    manager.browserPaneManager = bpm
    manager.setBrowserControl(managed.id, 'taken_over')

    await manager.processEvent(managed, { ...NAVIGATE_EVENT, toolUseId: 't-2' })

    expect(bpm.getOrCreateForSession).not.toHaveBeenCalled()
    expect(bpm.setAgentControl).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 2. The gate (domain/browser-control.ts)
// ---------------------------------------------------------------------------

describe('gateBrowserPaneFns (decision E: mode !== none throws, abort races in-flight)', () => {
  it('mode none passes through to the underlying fn', async () => {
    const managed: { browserControl?: { mode: 'none'; abort: AbortController } } = {
      browserControl: { mode: 'none', abort: new AbortController() },
    }
    const underlying = mock(async (url: string) => ({ url, title: 'Example' }))
    const gated = gateBrowserPaneFns(managed, { navigate: underlying })

    expect(await gated.navigate('https://example.com')).toEqual({ url: 'https://example.com', title: 'Example' })
    expect(underlying).toHaveBeenCalledTimes(1)
  })

  it('taken_over throws the coded error for NEW calls (authorization action path: navigate)', () => {
    const managed: { browserControl?: { mode: 'taken_over'; abort: AbortController } } = {
      browserControl: { mode: 'taken_over', abort: new AbortController() },
    }
    const underlying = mock(async (_url: string) => ({ url: 'x', title: 't' }))
    const gated = gateBrowserPaneFns(managed, { navigate: underlying })

    let caught: unknown
    try {
      void gated.navigate('https://example.com')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(BrowserControlError)
    expect((caught as BrowserControlError).code).toBe(BROWSER_AGENT_TAKEN_OVER)
    expect((caught as Error).message).toContain('[BROWSER_AGENT_TAKEN_OVER]')
    // The message is written for the model: it explains the takeover and the
    // turn-scoped block (「用户已接管，本轮不再操作浏览器」).
    expect((caught as Error).message).toContain('taken over')
    expect((caught as Error).message).toContain('rest of this turn')
    expect(underlying).not.toHaveBeenCalled()
  })

  it('stopped throws the coded error (capability path: screenshot via the gated record)', () => {
    const managed: { browserControl?: { mode: 'stopped'; abort: AbortController } } = {
      browserControl: { mode: 'stopped', abort: new AbortController() },
    }
    const underlying = mock(async (_args?: unknown) => ({ imageBuffer: Buffer.from('png'), imageFormat: 'png' as const }))
    const gated = gateBrowserPaneFns(managed, { screenshot: underlying })

    let caught: unknown
    try {
      void gated.screenshot({})
    } catch (error) {
      caught = error
    }
    expect((caught as BrowserControlError).code).toBe(BROWSER_AGENT_STOPPED)
    expect((caught as Error).message).toContain('[BROWSER_AGENT_STOPPED]')
    expect((caught as Error).message).toContain('stopped')
    expect(underlying).not.toHaveBeenCalled()
  })

  it('an in-flight call races the epoch abort and rejects with the NEW mode', async () => {
    const managed: { browserControl?: { mode: 'none' | 'taken_over'; abort: AbortController } } = {
      browserControl: { mode: 'none', abort: new AbortController() },
    }
    let release!: () => void
    const gated = gateBrowserPaneFns(managed, {
      navigate: async (_url: string) => {
        await new Promise<void>(resolve => { release = resolve })
        return { url: 'x', title: 't' }
      },
    })
    const inFlight = gated.navigate('https://example.com')
    await Bun.sleep(5)

    // The production transition order: install the NEW epoch first, then
    // abort the outgoing one — the race rejects with the new mode.
    const outgoing = managed.browserControl!.abort
    managed.browserControl = { mode: 'taken_over', abort: new AbortController() }
    outgoing.abort()

    await expect(inFlight).rejects.toBeInstanceOf(BrowserControlError)
    await expect(inFlight).rejects.toMatchObject({ code: BROWSER_AGENT_TAKEN_OVER })
    release()
  })

  it('a call that settled before the transition is not rejected by it', async () => {
    const managed: { browserControl?: { mode: 'none' | 'taken_over'; abort: AbortController } } = {
      browserControl: { mode: 'none', abort: new AbortController() },
    }
    const gated = gateBrowserPaneFns(managed, { navigate: async (_url: string) => ({ url: 'x', title: 't' }) })
    const settled = await gated.navigate('https://example.com')
    expect(settled).toEqual({ url: 'x', title: 't' })

    const outgoing = managed.browserControl!.abort
    managed.browserControl = { mode: 'taken_over', abort: new AbortController() }
    outgoing.abort()
  })
})

// ---------------------------------------------------------------------------
// 3. The tool surface: coded isError result, turn continues
// ---------------------------------------------------------------------------

describe('browser_tool surfaces the gate as a coded error and the turn continues', () => {
  type ToolResultShape = { isError?: boolean; content: Array<{ type: string; text: string }> }
  function toolResult(fns: BrowserPaneFns, command: string): Promise<ToolResultShape> {
    const tools = createBrowserTools({
      sessionId: 'sess-1',
      getBrowserPaneFns: () => fns,
    })
    const tool = tools.find(t => (t as { name?: string }).name === 'browser_tool') as unknown as {
      handler: (args: { command: string }) => Promise<ToolResultShape>
    }
    return tool.handler({ command })
  }

  it('taken_over: navigate returns isError true with the coded text (authorization action path)', async () => {
    const managed: { browserControl?: { mode: 'taken_over'; abort: AbortController } } = {
      browserControl: { mode: 'taken_over', abort: new AbortController() },
    }
    const gated = gateBrowserPaneFns(managed, makePaneFns())
    const result = await toolResult(gated, 'navigate https://example.com')

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('[BROWSER_AGENT_TAKEN_OVER]')
    expect(result.content[0]!.text).toContain('taken over')
  })

  it('stopped: screenshot returns isError true with the stopped code (capability path)', async () => {
    const managed: { browserControl?: { mode: 'stopped'; abort: AbortController } } = {
      browserControl: { mode: 'stopped', abort: new AbortController() },
    }
    const gated = gateBrowserPaneFns(managed, makePaneFns())
    const result = await toolResult(gated, 'screenshot')

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('[BROWSER_AGENT_STOPPED]')
  })

  it('the turn continues: after hand-back the same tool succeeds again', async () => {
    const managed: { browserControl?: { mode: 'none' | 'taken_over'; abort: AbortController } } = {
      browserControl: { mode: 'taken_over', abort: new AbortController() },
    }
    const gated = gateBrowserPaneFns(managed, makePaneFns())

    const blocked = await toolResult(gated, 'navigate https://example.com')
    expect(blocked.isError).toBe(true)

    managed.browserControl = { mode: 'none', abort: new AbortController() }
    const recovered = await toolResult(gated, 'navigate https://example.com')
    expect(recovered.isError).toBeUndefined()
    expect(recovered.content[0]!.text).toContain('https://example.com')
  })
})

// ---------------------------------------------------------------------------
// 4. ownBrowserFastDecider is gated by the same state; dispose still reaches
//    the original (runtime disposal + shutdown drain reach it by identity)
// ---------------------------------------------------------------------------

describe('ownBrowserFastDecider gating (decision E: same gate for the suggest path)', () => {
  function instantDecider() {
    const decider = (async (_input: unknown) => ({
      suggestedCommand: null,
      agreement: 'none' as const,
      dangerous: false,
      paths: [],
    })) as unknown as (BrowserFastDeciderFn & { dispose(): Promise<void> })
    ;(decider as { dispose: () => Promise<void> }).dispose = mock(async () => {})
    return decider
  }

  function controlledDecider() {
    const state: { release?: () => void } = {}
    const decider = (async (_input: unknown) => {
      await new Promise<void>(resolve => { state.release = resolve })
      return { suggestedCommand: null, agreement: 'none' as const, dangerous: false, paths: [] }
    }) as unknown as (BrowserFastDeciderFn & { dispose(): Promise<void> })
    ;(decider as { dispose: () => Promise<void> }).dispose = mock(async () => {})
    return { decider, state }
  }

  it('a session-owned decider throws the coded error while taken over', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged() as { id: string; browserControl?: { mode: 'none' | 'taken_over'; abort: AbortController } }
    manager.sessions.set(managed.id, managed)
    managed.browserControl = { mode: 'taken_over', abort: new AbortController() }

    const raw = instantDecider()
    const gated = manager.ownBrowserFastDecider(raw, managed)
    expect(gated).not.toBe(raw)
    expect(manager.browserFastDeciders.has(gated)).toBe(true)

    let caught: unknown
    try {
      await gated({} as never)
    } catch (error) {
      caught = error
    }
    expect((caught as BrowserControlError).code).toBe(BROWSER_AGENT_TAKEN_OVER)
  })

  it('an in-flight suggest races the epoch abort through the same transition order', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged() as { id: string; browserControl?: { mode: 'none' | 'taken_over'; abort: AbortController } }
    manager.sessions.set(managed.id, managed)
    managed.browserControl = { mode: 'none', abort: new AbortController() }

    const { decider, state } = controlledDecider()
    const gated = manager.ownBrowserFastDecider(decider, managed)
    const inFlight = gated({} as never)
    await Bun.sleep(5)

    const outgoing = managed.browserControl!.abort
    managed.browserControl = { mode: 'taken_over', abort: new AbortController() }
    outgoing.abort()

    await expect(inFlight).rejects.toBeInstanceOf(BrowserControlError)
    await expect(inFlight).rejects.toMatchObject({ code: BROWSER_AGENT_TAKEN_OVER })
    state.release!()
  })

  it('dispose still reaches the original and a managed-less owner keeps the raw passthrough', async () => {
    const manager = new SessionManager() as any
    const raw = instantDecider()
    const gated = manager.ownBrowserFastDecider(raw)
    expect(gated).toBe(raw) // passthrough without a control target

    const managed = makeManaged() as { id: string }
    manager.sessions.set(managed.id, managed)
    const raw2 = instantDecider()
    const gated2 = manager.ownBrowserFastDecider(raw2, managed)
    await gated2.dispose()
    expect(raw2.dispose).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// 5. The pending confirmation card: takeover cancels it as a denial;
//    hand-back lets the SAME authorization act again (cancel() is
//    non-terminal)
// ---------------------------------------------------------------------------

describe('browserActionAuthorizations cancel on takeover (decision E: card settles as denied, act continues after hand-back)', () => {
  const SCOPE: BrowserActionScope = {
    accountId: 'account-1',
    productSpaceId: '11111111-2222-4333-8333-555555555555',
    sessionId: 'sess-1',
    generation: 1,
  }

  const PAY_FACTS: BrowserActionFacts = {
    browserId: 'browser-1',
    documentId: 'doc-1',
    url: 'https://shop.example.com/',
    frameUrl: 'https://shop.example.com/',
    connected: true,
    tag: 'button',
    role: 'button',
    name: '支付订单 #1',
    href: '',
    inputType: '',
    formText: '',
    fields: { orderId: '1', recipient: '张三', amount: '1', currency: 'CNY' },
    hasInlineMutation: false,
  }

  function makeAuthorization() {
    const confirmations: BrowserActionConfirmation[] = []
    const policy = {
      version: 1 as const,
      autoAcceptEnabled: false,
      dangerousWords: ['支付'],
    }
    const authorization = new BrowserActionAuthorization({
      scope: () => SCOPE,
      assertCurrent: () => {},
      audit: async () => {},
      policy: async () => ({
        productSpaceId: SCOPE.productSpaceId,
        configVersion: 'v1',
        policyDigest: browserActionDigest(policy),
        policy,
      }),
      facts: async () => PAY_FACTS,
      userMessages: () => [],
      confirm: request => { confirmations.push(request) },
    })
    return { authorization, confirmations }
  }

  it('takeover cancels the pending card as a denial; after hand-back the SAME authorization performs', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const { authorization, confirmations } = makeAuthorization()
    manager.browserActionAuthorizations.set(managed.id, authorization)

    const first = authorization.perform(['pay', '支付订单 #1'], async () => 'ok')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1) // the pending confirmation card

    manager.setBrowserControl(managed.id, 'taken_over')
    await expect(first).rejects.toThrow('denied or cancelled before dispatch')

    // cancel() is non-terminal: after hand-back the same instance acts.
    manager.setBrowserControl(managed.id, 'none')
    const second = authorization.perform(['pay', '支付订单 #1'], async () => 'dispatched-ok')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(2)
    const card = confirmations[1]!
    expect(authorization.resolve(card.requestId, SCOPE, { allowed: true, actionDigest: card.actionDigest })).toBe(true)
    expect(await second).toBe('dispatched-ok')
  })

  it('takeover and stop cancel the pending card without clearing session grants', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const { authorization, confirmations } = makeAuthorization()
    manager.browserActionAuthorizations.set(managed.id, authorization)
    // POO-378 rule 10: a 「始终允许」 grant this session earned earlier.
    const grants = manager.browserLocalSessionGrants
    grants.add(managed.id, 'http://127.0.0.1:5173')

    const first = authorization.perform(['pay', '支付订单 #1'], async () => 'ok')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1) // the pending confirmation card

    // Takeover and stop both cancel the pending card (denial)…
    manager.setBrowserControl(managed.id, 'taken_over')
    await expect(first).rejects.toThrow('denied or cancelled before dispatch')
    manager.setBrowserControl(managed.id, 'stopped')
    // …but neither transition touches the session grant (only session
    // deletion, via clearPendingPermissionRequestsForSession, clears it).
    expect(grants.has(managed.id, 'http://127.0.0.1:5173')).toBe(true)

    manager.clearPendingPermissionRequestsForSession(managed.id)
    expect(grants.has(managed.id, 'http://127.0.0.1:5173')).toBe(false)
  })

  it('stop during an in-flight APPROVED dispatch: truthful audit, no phantom outcome, retry after hand-back pops a NEW card (r1 M3)', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    // r1 M2: the real turn start gives the session a 'none' epoch.
    manager.setProcessing(managed, true)

    const confirmations: BrowserActionConfirmation[] = []
    const phases: string[] = []
    const auditResults: string[] = []
    const policy = { version: 1 as const, autoAcceptEnabled: false, dangerousWords: ['支付'] }
    const authorization = new BrowserActionAuthorization({
      scope: () => SCOPE,
      assertCurrent: () => {},
      audit: async entry => { auditResults.push(`${entry.result}${entry.reason ? '(' + entry.reason + ')' : ''}`) },
      policy: async () => ({
        productSpaceId: SCOPE.productSpaceId,
        configVersion: 'v1',
        policyDigest: browserActionDigest(policy),
        policy,
      }),
      facts: async () => PAY_FACTS,
      userMessages: () => [],
      confirm: request => { confirmations.push(request) },
      settled: (_id, phase) => { phases.push(phase) },
    })
    manager.browserActionAuthorizations.set(managed.id, authorization)

    // N7 (r2): the in-flight window is held open by an EXPLICIT release — no
    // timers, so the dispatch is still open when the stop lands regardless of
    // machine load. Each dispatch entry resolves the current `entered`
    // promise; an aborted lease rejects (what BrowserPaneManager really
    // answers: BrowserActionNotDispatched); `releaseNative()` resolves.
    let releaseNative!: () => void
    let notifyEntered!: () => void
    let entered: Promise<void> = new Promise(resolve => { notifyEntered = resolve })
    let nativeCalls = 0
    const gated = gateBrowserPaneFns(managed as BrowserControlGateTarget, {
      authorizeCommand: (parts: string[], dispatch: (facts: BrowserActionFacts, lease: BrowserActionDispatchLease) => Promise<string>) =>
        authorization.perform(parts, dispatch),
      executeAuthorizedAction: async (
        _parts: string[],
        _facts: BrowserActionFacts,
        _method: string,
        _args: unknown[],
        lease: BrowserActionDispatchLease,
      ): Promise<string> => {
        nativeCalls++
        notifyEntered()
        return await new Promise<string>((resolve, reject) => {
          releaseNative = () => resolve('clicked')
          lease.signal?.addEventListener('abort', () => {
            reject(new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed'))
          }, { once: true })
        })
      },
    })

    const dispatchClick = (facts: BrowserActionFacts, lease: BrowserActionDispatchLease) =>
      gated.executeAuthorizedAction(['click', '@e12'], facts, 'click', ['@e12'], lease)

    const first = gated.authorizeCommand(['click', '@e12'], dispatchClick)
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1)
    const card = confirmations[0]!
    expect(authorization.resolve(card.requestId, SCOPE, { allowed: true, actionDigest: card.actionDigest })).toBe(true)
    await entered // the approved native dispatch is now in flight (explicit, not a timer)

    // The user presses 停止 while the approved click is in flight.
    manager.setBrowserControl(managed.id, 'stopped')

    // The OUTER authorizeCommand still races the epoch abort: the model gets
    // the coded error immediately (not the native PRE_DISPATCH text).
    await expect(first).rejects.toBeInstanceOf(BrowserControlError)
    await expect(first).rejects.toMatchObject({ code: BROWSER_AGENT_STOPPED })
    await Bun.sleep(10) // let the authorization layer finish its bookkeeping

    // r1 M3: executeAuthorizedAction does NOT join the abort race, so the
    // lease abort reaches the native dispatcher and the authorization records
    // the truthful PRE-dispatch outcome — never a phantom
    // dispatched_outcome_unknown / outcome_unverified.
    expect(nativeCalls).toBe(1) // the native dispatcher WAS entered (真在途)
    expect(phases).toEqual(['invalidated_before_dispatch'])
    expect(auditResults.some(result => result.startsWith('outcome_unverified'))).toBe(false)
    expect(auditResults.some(result => result.startsWith('not_dispatched'))).toBe(true)

    // Hand-back unfences the operation: the retry pops a NEW card and
    // dispatches normally (the phantom outcome would have kept it fenced).
    manager.setBrowserControl(managed.id, 'none')
    auditResults.length = 0
    entered = new Promise(resolve => { notifyEntered = resolve }) // N7: rearm for the retry
    const second = gated.authorizeCommand(['click', '@e12'], dispatchClick)
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(2)
    const retryCard = confirmations[1]!
    expect(authorization.resolve(retryCard.requestId, SCOPE, { allowed: true, actionDigest: retryCard.actionDigest })).toBe(true)
    await entered // the retry dispatch is in flight
    releaseNative()
    expect(await second).toBe('clicked')
    expect(nativeCalls).toBe(2)
    manager.setProcessing(managed, false)
  })

  it('stop AFTER approval but BEFORE native dispatch (held getPageMetrics): truthful pre-dispatch record, no phantom outcome, retry after hand-back pops a NEW card (r2 N1)', async () => {
    // The REAL runtime shape (r2 review, repro6): click → authorizeCommand →
    // (approved) → dispatch callback → `await getPageMetrics(fns)` — a GATED
    // evaluate whose rejection `safeEvaluate` swallows — → `fns.click` →
    // `executeAuthorizedAction` (the race-exempt key). The stop lands during
    // the evaluate round-trip; before the r2 N1 fix the exempt key's sync
    // mode check threw `BrowserControlError` there, which `perform`'s catch
    // rewrote into a phantom "dispatched; outcome unknown" record that
    // fenced the action for the rest of the turn.
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    manager.setProcessing(managed, true) // r1 M2: the turn's 'none' epoch

    const confirmations: BrowserActionConfirmation[] = []
    const phases: string[] = []
    const auditResults: string[] = []
    const policy = { version: 1 as const, autoAcceptEnabled: false, dangerousWords: ['支付'] }
    const authorization = new BrowserActionAuthorization({
      scope: () => SCOPE,
      assertCurrent: () => {},
      audit: async entry => { auditResults.push(`${entry.result}${entry.reason ? '(' + entry.reason + ')' : ''}`) },
      policy: async () => ({
        productSpaceId: SCOPE.productSpaceId,
        configVersion: 'v1',
        policyDigest: browserActionDigest(policy),
        policy,
      }),
      facts: async () => PAY_FACTS,
      userMessages: () => [],
      confirm: request => { confirmations.push(request) },
      settled: (_id, phase) => { phases.push(phase) },
    })
    manager.browserActionAuthorizations.set(managed.id, authorization)

    // N7 style — explicit control, no timers: the FIRST evaluate call (the
    // runtime's pre-dispatch getPageMetrics) signals entry and is held open
    // until released; later calls resolve immediately (the retry's metrics).
    // The native dispatcher signals entry and resolves only when released
    // (or rejects on the lease abort).
    const METRICS = { url: 'https://shop.example.com/', scrollY: 0 }
    let evaluateCalls = 0
    let releaseEvaluate!: () => void
    let releaseNative!: () => void
    let notifyEvaluateEntered!: () => void
    let evaluateEntered: Promise<void> = new Promise(resolve => { notifyEvaluateEntered = resolve })
    let notifyNativeEntered!: () => void
    let nativeEntered: Promise<void> = new Promise(resolve => { notifyNativeEntered = resolve })
    let nativeCalls = 0
    const gated = gateBrowserPaneFns(managed as BrowserControlGateTarget, {
      ...makePaneFns(),
      // The click path touches ONLY these members; the rest are inert stubs.
      authorizeCommand: <T>(
        parts: string[],
        dispatch: (facts: BrowserActionFacts, lease: BrowserActionDispatchLease) => Promise<T>,
      ) => authorization.perform<T>(parts, dispatch),
      evaluate: async () => {
        evaluateCalls++
        if (evaluateCalls > 1) return METRICS
        notifyEvaluateEntered()
        return await new Promise<unknown>(resolve => { releaseEvaluate = () => resolve(METRICS) })
      },
      executeAuthorizedAction: async (
        _parts: string[],
        _facts: BrowserActionFacts,
        _method: string,
        _args: unknown[],
        lease: BrowserActionDispatchLease,
      ): Promise<string> => {
        if (lease.signal?.aborted || lease.expiresAt <= Date.now()) {
          throw new BrowserActionNotDispatched('Browser action cancelled before native dispatch; nothing was executed')
        }
        nativeCalls++
        notifyNativeEntered()
        return await new Promise<string>((resolve, reject) => {
          releaseNative = () => resolve('clicked')
          lease.signal?.addEventListener('abort', () => {
            reject(new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed'))
          }, { once: true })
        })
      },
      detectChallenge: async () => ({ detected: false, provider: 'none', signals: [] }),
    })

    const tools = createBrowserTools({ sessionId: managed.id, getBrowserPaneFns: () => gated })
    const browserTool = tools.find(t => (t as { name?: string }).name === 'browser_tool') as unknown as {
      handler: (args: { command: string }) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>
    }

    // 1) the model acts → confirmation card (pay facts) → the user approves
    const first = browserTool.handler({ command: 'click @e12' })
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1)
    const card = confirmations[0]!
    expect(authorization.resolve(card.requestId, SCOPE, { allowed: true, actionDigest: card.actionDigest })).toBe(true)
    // the approved flow is now parked INSIDE the pre-dispatch getPageMetrics
    await evaluateEntered

    // 2) the user presses 停止 inside the pre-dispatch evaluate round-trip
    manager.setBrowserControl(managed.id, 'stopped')

    // The model gets the coded stopped error through the outer abort race.
    const firstResult = await first
    expect(firstResult.isError).toBe(true)
    expect(firstResult.content[0]!.text).toContain('[BROWSER_AGENT_STOPPED]')
    expect(firstResult.content[0]!.text).not.toContain('outcome is unverified')

    // r2 N1: the exempt key's sync mode check must reject with
    // BrowserActionNotDispatched, so the authorization records the truthful
    // PRE-dispatch outcome — never dispatched_outcome_unknown /
    // outcome_unverified, and the native dispatcher was never entered.
    await Bun.sleep(10) // let the authorization layer finish its bookkeeping
    releaseEvaluate() // hygiene: settle the held evaluate; its race already rejected
    expect(nativeCalls).toBe(0)
    expect(phases).toEqual(['invalidated_before_dispatch'])
    expect(auditResults.some(result => result.startsWith('outcome_unverified'))).toBe(false)
    expect(auditResults.some(result => result.startsWith('not_dispatched'))).toBe(true)

    // 3) hand-back unfences the operation: the retry pops a NEW card and
    //    dispatches normally (the phantom outcome would have kept it fenced).
    manager.setBrowserControl(managed.id, 'none')
    auditResults.length = 0
    nativeEntered = new Promise(resolve => { notifyNativeEntered = resolve })
    const second = browserTool.handler({ command: 'click @e12' })
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(2)
    const retryCard = confirmations[1]!
    expect(authorization.resolve(retryCard.requestId, SCOPE, { allowed: true, actionDigest: retryCard.actionDigest })).toBe(true)
    await nativeEntered // the retry native dispatch is in flight
    releaseNative()
    const secondResult = await second
    expect(secondResult.isError).toBeUndefined()
    expect(secondResult.content[0]!.text).toContain('Clicked element @e12')
    expect(nativeCalls).toBe(1)
    expect(auditResults.some(result => result.startsWith('outcome_unverified'))).toBe(false)
    manager.setProcessing(managed, false)
  })
})

// ---------------------------------------------------------------------------
// POO-400 rules 7/8 — external-page cards through the session wiring: a
// blocked action pops a card every time (逐次确认, no grant is ever written),
// a deny is final for the turn, and a takeover cancels the pending card like
// any other.
// ---------------------------------------------------------------------------
describe('external page cards through the session wiring (POO-400 rules 7/8)', () => {
  const EXTERNAL_SCOPE: BrowserActionScope = {
    accountId: 'account-1',
    productSpaceId: '11111111-2222-4333-8333-555555555555',
    sessionId: 'sess-1',
    generation: 1,
  }
  const EXTERNAL_ORIGIN = 'https://bailian.example.com'

  const EXTERNAL_FACTS: BrowserActionFacts = {
    browserId: 'browser-1',
    documentId: 'doc-1',
    url: EXTERNAL_ORIGIN + '/',
    frameUrl: EXTERNAL_ORIGIN + '/',
    connected: true,
    tag: 'button',
    role: 'button',
    name: '收起产品面板',
    href: '',
    inputType: '',
    formText: '',
    fields: {},
    hasInlineMutation: false,
  }

  /** Structural view of the SessionManager grant store — the class member is
   *  private and this file's other helpers already treat the manager as `any`. */
  function makeExternalAuthorization(manager: { browserLocalSessionGrants: { has(sessionId: string, origin: string): boolean; add(sessionId: string, origin: string): void } }) {
    const confirmations: BrowserActionConfirmation[] = []
    const policy = { version: 1 as const, autoAcceptEnabled: false, dangerousWords: ['支付'] }
    const authorization = new BrowserActionAuthorization({
      scope: () => EXTERNAL_SCOPE,
      assertCurrent: () => {},
      audit: async () => {},
      policy: async () => ({
        productSpaceId: EXTERNAL_SCOPE.productSpaceId,
        configVersion: 'v1',
        policyDigest: browserActionDigest(policy),
        policy,
      }),
      facts: async () => EXTERNAL_FACTS,
      userMessages: () => [],
      confirm: request => { confirmations.push(request) },
      // Wired exactly like the SessionManager browser block so the test can
      // prove an external allow NEVER earns a session grant (rule 8).
      sessionGrant: {
        has: (origin: string) => manager.browserLocalSessionGrants.has(EXTERNAL_SCOPE.sessionId, origin),
        add: (origin: string) => manager.browserLocalSessionGrants.add(EXTERNAL_SCOPE.sessionId, origin),
      },
    })
    return { authorization, confirmations }
  }

  it('a blocked external action pops a card, a plain allow dispatches, and the next action re-asks — never any grant', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const { authorization, confirmations } = makeExternalAuthorization(manager)
    manager.browserActionAuthorizations.set(managed.id, authorization)

    const first = authorization.perform(['click', '@e1'], async () => 'ok-1')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1)
    const card = confirmations[0]!
    expect(card.browserAction.card?.variant).toBe('external')
    expect(card.browserAction.card?.scope).toBe('once')
    expect(card.browserAction.card?.main.key).toBe('click')
    // alwaysAllow is meaningless on an external card: resolve refuses it.
    expect(authorization.resolve(card.requestId, EXTERNAL_SCOPE, { allowed: true, alwaysAllow: true, actionDigest: card.actionDigest })).toBe(false)
    // The plain allow dispatches; the external page earns NO session grant.
    expect(authorization.resolve(card.requestId, EXTERNAL_SCOPE, { allowed: true, actionDigest: card.actionDigest })).toBe(true)
    expect(await first).toBe('ok-1')
    expect(manager.browserLocalSessionGrants.has(EXTERNAL_SCOPE.sessionId, EXTERNAL_ORIGIN)).toBe(false)

    // 逐次确认 (rule 8): the same command on the same page asks AGAIN.
    const second = authorization.perform(['click', '@e1'], async () => 'ok-2')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(2)
    const card2 = confirmations[1]!
    expect(authorization.resolve(card2.requestId, EXTERNAL_SCOPE, { allowed: true, actionDigest: card2.actionDigest })).toBe(true)
    expect(await second).toBe('ok-2')
    expect(manager.browserLocalSessionGrants.has(EXTERNAL_SCOPE.sessionId, EXTERNAL_ORIGIN)).toBe(false)
  })

  it('an external deny reports the user denial and a repeat still re-asks for the user decision', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const { authorization, confirmations } = makeExternalAuthorization(manager)
    manager.browserActionAuthorizations.set(managed.id, authorization)

    const first = authorization.perform(['key', 'Escape'], async () => 'never')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1)
    const card = confirmations[0]!
    expect(authorization.resolve(card.requestId, EXTERNAL_SCOPE, { allowed: false, actionDigest: card.actionDigest })).toBe(true)
    await expect(first).rejects.toThrow('The user denied this browser action')

    // Rule 7 (本轮不自动重试) and the host fence: the SAME command may be
    // re-dispatched directly, but it can only ever reach the user's card —
    // never an automatic pass.
    const retry = authorization.perform(['key', 'Escape'], async () => 'ok-retry')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(2)
    const retryCard = confirmations[1]!
    expect(authorization.resolve(retryCard.requestId, EXTERNAL_SCOPE, { allowed: true, actionDigest: retryCard.actionDigest })).toBe(true)
    expect(await retry).toBe('ok-retry')
  })

  it('takeover cancels a pending external card as a denial; after hand-back the same authorization performs', async () => {
    const manager = new SessionManager() as any
    const managed = makeManaged()
    manager.sessions.set(managed.id, managed)
    const { authorization, confirmations } = makeExternalAuthorization(manager)
    manager.browserActionAuthorizations.set(managed.id, authorization)

    const first = authorization.perform(['click', '@e1'], async () => 'ok')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(1)

    manager.setBrowserControl(managed.id, 'taken_over')
    await expect(first).rejects.toThrow('denied or cancelled before dispatch')

    manager.setBrowserControl(managed.id, 'none')
    const second = authorization.perform(['click', '@e1'], async () => 'dispatched-ok')
    await Bun.sleep(10)
    expect(confirmations).toHaveLength(2)
    const card = confirmations[1]!
    expect(authorization.resolve(card.requestId, EXTERNAL_SCOPE, { allowed: true, actionDigest: card.actionDigest })).toBe(true)
    expect(await second).toBe('dispatched-ok')
  })
})

// ---------------------------------------------------------------------------
// 7. RPC sessions.browserControl — SAME boundary as sessions.CANCEL
// ---------------------------------------------------------------------------

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SPACE_ID = '11111111-2222-4333-8333-555555555555'
const WORKSPACE_ID = 'ws-1'

describe('RPC sessions.browserControl (decision E: assertions mirror CANCEL)', () => {
  function createHarness(sessionRows: Array<Record<string, unknown>>) {
    const handlers = new Map<string, HandlerFn>()
    const server: RpcServer = {
      handle(channel, handler) {
        handlers.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return undefined
      },
      hasClientCapability() {
        return false
      },
      findClientsWithCapability() {
        return []
      },
    }
    const setBrowserControl = mock((_sessionId: string, mode: string) => ({ mode }))
    const deps = {
      sessionManager: {
        getSessions: () => sessionRows,
        setBrowserControl,
      },
      oauthFlowStore: {},
      platform: {
        appRootPath: '/',
        resourcesPath: '/',
        isPackaged: false,
        appVersion: '0.0.0-test',
        isDebugMode: true,
        logger: { info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}), debug: mock(() => {}) },
      },
    } as unknown as HandlerDeps
    registerSessionsHandlers(server, deps)
    const invoke = async (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`handler not registered: ${channel}`)
      return await handler({ workspaceId: WORKSPACE_ID } as never, ...args)
    }
    return { invoke, setBrowserControl }
  }

  beforeEach(() => {
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setRuntimeActiveProductSpace(SPACE_ID, 'personal')
  })

  afterEach(() => {
    setSyncTrustedProductSpaceAccountId(null)
  })

  const ownedSession = { id: 'sess-1', accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, workspaceId: WORKSPACE_ID }

  it('a caller inside the scope sets the mode and receives { mode }', async () => {
    const { invoke, setBrowserControl } = createHarness([ownedSession])
    const result = await invoke(RPC_CHANNELS.sessions.BROWSER_CONTROL, 'sess-1', 'taken_over')
    expect(result).toEqual({ mode: 'taken_over' })
    expect(setBrowserControl).toHaveBeenCalledWith('sess-1', 'taken_over')
  })

  it('an out-of-workspace session is refused with the SAME error as CANCEL', async () => {
    const stranger = { ...ownedSession, id: 'sess-other', workspaceId: 'ws-stranger' }
    const { invoke } = createHarness([ownedSession, stranger])

    let controlError: unknown
    try {
      await invoke(RPC_CHANNELS.sessions.BROWSER_CONTROL, 'sess-other', 'taken_over')
    } catch (error) {
      controlError = error
    }
    let cancelError: unknown
    try {
      await invoke(RPC_CHANNELS.sessions.CANCEL, 'sess-other')
    } catch (error) {
      cancelError = error
    }
    expect(String(controlError)).toContain('PRODUCT_SPACE_CONTEXT_REQUIRED')
    expect(String(controlError)).toBe(String(cancelError))
  })

  it('an unknown session is refused with the SAME error as CANCEL', async () => {
    const { invoke } = createHarness([ownedSession])

    let controlError: unknown
    try {
      await invoke(RPC_CHANNELS.sessions.BROWSER_CONTROL, 'sess-404', 'none')
    } catch (error) {
      controlError = error
    }
    let cancelError: unknown
    try {
      await invoke(RPC_CHANNELS.sessions.CANCEL, 'sess-404')
    } catch (error) {
      cancelError = error
    }
    expect(String(controlError)).toContain('PRODUCT_SPACE_CONTEXT_REQUIRED')
    expect(String(controlError)).toBe(String(cancelError))
  })

  it('a caller that cannot bind a workspace is refused (fail-closed, like CANCEL)', async () => {
    const handlers = new Map<string, HandlerFn>()
    const server: RpcServer = {
      handle(channel, handler) {
        handlers.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return undefined
      },
      hasClientCapability() {
        return false
      },
      findClientsWithCapability() {
        return []
      },
    }
    const deps = {
      sessionManager: { getSessions: () => [ownedSession], setBrowserControl: mock(() => ({ mode: 'none' })) },
      oauthFlowStore: {},
      platform: {
        appRootPath: '/',
        resourcesPath: '/',
        isPackaged: false,
        appVersion: '0.0.0-test',
        isDebugMode: true,
        logger: { info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}), debug: mock(() => {}) },
      },
    } as unknown as HandlerDeps
    registerSessionsHandlers(server, deps)
    const handler = handlers.get(RPC_CHANNELS.sessions.BROWSER_CONTROL)!
    await expect(handler({} as never, 'sess-1', 'taken_over')).rejects.toThrow('PRODUCT_SPACE_CONTEXT_REQUIRED')
  })

  it('CodedError instances keep their code through the harness (sanity for the degradation contract)', () => {
    const error = new CodedError('HANDLER_ERROR', 'Unknown browser capability method: setAgentControlState')
    expect((error as { code?: string }).code).toBe('HANDLER_ERROR')
  })
})
