/**
 * POO-423 — card rule 03 isolated test: ONE simulated text landing through
 * the REAL commit pipeline produces exactly ONE root commit, and the
 * App-level stand-ins (Provider replica, Root replica, shell replica) never
 * re-render because of it.
 *
 * The harness mounts the exact production commit path —
 * useTextDeltaCoalescer → routeAgentEvent (flush-then-commit discipline
 * untouched, card rule 04) → useEventProcessor → updateSessionAtom write with
 * the value-compared metadata commit (POO-416 C1) — under happy-dom with
 * jotai's Provider at the root, and counts ROOT commits with the same
 * DevTools-hook trick the real-client probe uses. react-dom dev builds pass
 * the scheduler priority to onCommitFiberRoot, so sync-lane (priority 1)
 * nested commits are visible if they ever come back.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/event-processor/__tests__/text-landing-commit-scope.isolated.tsx`
 */
import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

// The DevTools hook MUST exist before react-dom initialises — install it
// first, then dynamic-import react-dom and the real modules. react-dom
// captures the hook object at its FIRST inject, so the install is a
// COOPERATIVE registry: every POO-423 test file in the same process attaches
// a listener to the SAME hook instead of replacing it (react-dom would keep
// delivering to the first object it captured).
interface CommitRecord {
  t: number
  /** 1 = sync-lane flush (ImmediateSchedulerPriority), 3 = default lane. */
  priority: number | undefined
}

type CommitListener = (t: number, priority: number | undefined, root: { current: unknown }) => void
interface Poo423HookShape {
  supportsFiber: boolean
  isDisabled: boolean
  renderers: Map<number, unknown>
  inject: () => number
  onCommitFiberRoot: (id: number, root: { current: unknown }, priority?: number) => void
  onPostCommitFiberRoot: () => void
  onCommitFiberUnmount: () => void
  __poo423Listeners?: Set<CommitListener>
}

const commitListeners: Set<CommitListener> = (() => {
  const w = window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: Poo423HookShape }
  if (!w.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      isDisabled: false,
      renderers: new Map(),
      inject: () => 1,
      onCommitFiberRoot(_id: number, root: { current: unknown }, priority?: number) {
        for (const listener of (w.__REACT_DEVTOOLS_GLOBAL_HOOK__ as Poo423HookShape).__poo423Listeners ?? []) {
          listener(performance.now(), priority, root)
        }
      },
      onPostCommitFiberRoot: () => {},
      onCommitFiberUnmount: () => {},
      __poo423Listeners: new Set(),
    }
  }
  const hook = w.__REACT_DEVTOOLS_GLOBAL_HOOK__ as Poo423HookShape
  hook.__poo423Listeners ??= new Set()
  return hook.__poo423Listeners
})()

const commits: CommitRecord[] = []
commitListeners.add((t, priority) => commits.push({ t, priority }))

const { createRoot } = await import('react-dom/client')
const { Provider, useAtomValue, useSetAtom, useStore, useAtom } = await import('jotai')
const {
  initializeSessionsAtom,
  sessionAtomFamily,
  updateSessionAtom,
  windowWorkspaceIdAtom,
} = await import('../../atoms/sessions')
const { useEventProcessor } = await import('../useEventProcessor')
const { useTextDeltaCoalescer } = await import('../useTextDeltaCoalescer')
const { routeAgentEvent } = await import('../route-agent-event')
const { STREAM_TEXT_COMMIT_MIN_INTERVAL_MS } = await import('../text-delta-coalescer')

type Session = import('../../../shared/types').Session
type AgentEvent = import('../types').AgentEvent

const SESSION_ID = 's1'

/** Function-body render counters — the App/AppShell/Provider stand-ins must
 * stay flat across a text landing (card rule 02/03). */
const renderCounts: Record<string, number> = {}
const bump = (name: string) => { renderCounts[name] = (renderCounts[name] ?? 0) + 1 }

function baseSession(): Session {
  return {
    id: SESSION_ID,
    workspaceId: 'ws-1',
    workspaceName: 'Test workspace',
    name: 's1',
    lastMessageAt: 1,
    isProcessing: true,
    messages: [
      { id: 'u0', role: 'user', content: 'question', timestamp: 1, isIntermediate: false, isStreaming: false },
    ],
  } as unknown as Session
}

function delta(text: string, turnId: string): AgentEvent {
  return { type: 'text_delta', sessionId: SESSION_ID, delta: text, turnId } as AgentEvent
}

/** Stand-in for the shell level (AppShell): renders a stable subtree above
 * the chat leaf. A text landing must not run this body. */
function ShellReplica({ children }: { children: React.ReactNode }) {
  bump('ShellReplica')
  return h('div', { 'data-testid': 'shell-replica' }, children)
}

/** The Root replica (main.tsx Root): reads the shared workspace atom above
 * the shell, for the theme provider. */
function RootReplica({ children }: { children: React.ReactNode }) {
  bump('RootReplica')
  const workspaceId = useAtomValue(windowWorkspaceIdAtom)
  return h('div', { 'data-testid': 'root-replica', 'data-ws': String(workspaceId) }, children)
}

/** Stand-in for App's provider band: renders children unchanged. */
function ProvidersReplica({ children }: { children: React.ReactNode }) {
  bump('ProvidersReplica')
  return h('div', { 'data-testid': 'providers-replica' }, children)
}

/** The ChatPage replica: subscribes to the per-session atom and renders the
 * message content — the leaf the text landing is allowed to update. */
function ChatLeaf({ sessionId }: { sessionId: string }) {
  bump('ChatLeaf')
  const session = useAtomValue(sessionAtomFamily(sessionId))
  return h('div', { 'data-testid': 'chat-leaf' },
    h('span', { 'data-testid': 'last-content' }, session?.messages[session.messages.length - 1]?.content ?? ''))
}

/** The App replica: owns the coalescer + commitAgentEvent's commit path
 * (App.tsx:2263-2331, streaming branch). */
function DriverHarness({ onReady, initial }: {
  onReady: (port: { route: (event: AgentEvent) => void }) => void
  initial: Session
}) {
  const initializeSessions = useSetAtom(initializeSessionsAtom)
  const updateSessionDirect = useSetAtom(updateSessionAtom)
  const store = useStore()
  const { processAgentEvent } = useEventProcessor()

  const commitRef = React.useRef<(event: AgentEvent) => void>(() => {})
  commitRef.current = (event: AgentEvent) => {
    const atomSession = store.get(sessionAtomFamily(event.sessionId)) ?? null
    const { session: updatedSession, effects } = processAgentEvent(event, atomSession, 'ws-1')
    void effects
    updateSessionDirect(event.sessionId, () => updatedSession)
  }

  const coalescer = useTextDeltaCoalescer((event) => commitRef.current(event))

  React.useEffect(() => {
    initializeSessions([initial])
    onReady({
      route: (event: AgentEvent) => {
        routeAgentEvent(event, event.sessionId, coalescer, (routed) => commitRef.current(routed))
      },
    })
  }, [])

  return null
}

function HarnessApp({ onReady, initial }: {
  onReady: (port: { route: (event: AgentEvent) => void }) => void
  initial: Session
}) {
  return h(Provider, null,
    h(ProvidersReplica, null,
      h(RootReplica, null,
        h(ShellReplica, null,
          h(DriverHarness, { onReady, initial }),
          h(ChatLeaf, { sessionId: SESSION_ID })))))
}

/** Flush one macrotask (real timers — the coalescer lands via setTimeout). */
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('POO-423 rule 03 — one text landing, one root commit, scoped re-render', () => {
  it('a landing (leading edge) = exactly 1 root commit; App-level stand-ins do not re-render; text is byte-identical', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const portHolder: { port?: { route: (event: AgentEvent) => void } } = {}
    root.render(h(HarnessApp, {
      onReady: (port) => { portHolder.port = port },
      initial: baseSession(),
    }))
    await settle(80)
    expect(portHolder.port).toBeDefined()
    // The hook is live: mount commits reached this file's listener.
    expect(commits.length).toBeGreaterThan(0)

    const baseline = commits.length
    renderCounts.ProvidersReplica = 0
    renderCounts.RootReplica = 0
    renderCounts.ShellReplica = 0
    renderCounts.ChatLeaf = 0

    // ONE landing, leading-edge shape (the session has been idle > 100 ms):
    // the coalescer applies this delta immediately through commitAgentEvent.
    portHolder.port!.route(delta('Hello ', 't1'))
    await settle(60)

    const landingCommits = commits.slice(baseline)
    expect(landingCommits).toHaveLength(1)
    expect(landingCommits[0].priority).toBe(3) // default lane — no nested sync flush
    expect(renderCounts.ChatLeaf).toBe(1) // the subscribed leaf updates
    expect(renderCounts.ShellReplica).toBe(0) // shell stand-in untouched
    expect(renderCounts.RootReplica).toBe(0) // root stand-in untouched
    expect(renderCounts.ProvidersReplica).toBe(0) // provider band untouched
    expect(container.querySelector('[data-testid="last-content"]')?.textContent).toBe('Hello ')

    root.unmount()
    container.remove()
  })

  it('a landing (coalescer timer path) = exactly 1 root commit; the merged buffer lands byte-identical text', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const portHolder: { port?: { route: (event: AgentEvent) => void } } = {}
    root.render(h(HarnessApp, {
      onReady: (port) => { portHolder.port = port },
      initial: baseSession(),
    }))
    await settle(80)
    expect(portHolder.port).toBeDefined()

    // First delta primes the throttle window (leading edge). The settle stays
    // INSIDE the 100 ms window so the next delta takes the buffered path.
    portHolder.port!.route(delta('Hello ', 't1'))
    await settle(40)

    const baseline = commits.length
    renderCounts.ProvidersReplica = 0
    renderCounts.RootReplica = 0
    renderCounts.ShellReplica = 0
    renderCounts.ChatLeaf = 0
    ;(globalThis as Record<string, unknown>).__poo423Writes = 0

    // ONE landing through the coalescer TIMER: two deltas inside the window
    // merge into one buffer; the timer lands the merged event (the real
    // client's `…0 100 0…` per-landing cadence).
    portHolder.port!.route(delta('world', 't1'))
    portHolder.port!.route(delta('!', 't1'))
    await settle(STREAM_TEXT_COMMIT_MIN_INTERVAL_MS + 60)

    const landingCommits = commits.slice(baseline)
    expect(landingCommits).toHaveLength(1)
    expect(landingCommits[0].priority).toBe(3)
    expect(renderCounts.ChatLeaf).toBe(1)
    expect(renderCounts.ShellReplica).toBe(0)
    expect(renderCounts.RootReplica).toBe(0)
    expect(renderCounts.ProvidersReplica).toBe(0)
    // Byte-identical: both deltas landed, in order, exactly once.
    expect(container.querySelector('[data-testid="last-content"]')?.textContent).toBe('Hello world!')

    root.unmount()
    container.remove()
  })
})
