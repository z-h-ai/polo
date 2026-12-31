import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ProjectMembersChangedEvent } from '@polo-ai/shared/protocol'
import type { ProjectDirectoryEvent } from '@/components/projects/projects-bus'
import type { ProjectMembersScope } from '@/components/project-context/project-members-store'

// AC-C3-7 — the bridge seam: a fake projectMembers:changed push drives the
// REAL bridge component and the REAL projects-bus; the member-roster
// invalidation is observed through a module mock. The other three holders
// (HomePage's dual re-read, TabShellContext's tab-sync re-read, TopBar's bell
// invalidation) consume the SAME bus event asserted here — their one-line
// handlers ride typecheck + code review; the live four-holder behavior stays
// an independent-acceptance path (真机 AC-C3-7 / AC-L2-15).

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

// ── scope mirror: the ProductSpace context double the bridge reads ──────────
// The double carries the REAL ProductSpaceContextValue field names the bridge
// reads (activeProductSpaceId / activeProductSpace.kind+enterpriseId).
interface BridgeContextDouble {
  accountId: string
  activeProductSpaceId: string
  activeProductSpace: { kind: 'enterprise' | 'personal'; enterpriseId?: string }
}
type BridgeScope = BridgeContextDouble | null
const liveScopeHolder: { current: BridgeScope } = { current: null }
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => liveScopeHolder.current,
}))

// ── member-store invalidation mock (the bridge's kind='member' write) ───────
const invalidateMock = mock((_scope: ProjectMembersScope) => {})
mock.module('@/components/project-context/project-members-store', () => ({
  invalidateProjectMembers: invalidateMock,
}))

// ── electronAPI seam: only the projectMembers push the bridge subscribes ────
type Listener = (event: unknown) => void
let pushListener: Listener | null = null
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    onProjectMembersChanged: (cb: Listener) => {
      pushListener = cb
      return () => { pushListener = null }
    },
  },
})

const { cleanup, render, act } = await import('@testing-library/react')
const { ProjectMembersChangedBridge } = await import('../project-members-changed-bridge')
const { subscribeProjectDirectory } = await import('../projects-bus')

function enterpriseScope(): NonNullable<BridgeScope> {
  return {
    accountId: 'acc-1',
    activeProductSpaceId: 'space-1',
    activeProductSpace: { kind: 'enterprise', enterpriseId: 'ent-1' },
  }
}

function personalScope(): NonNullable<BridgeScope> {
  return {
    accountId: 'acc-1',
    activeProductSpaceId: 'space-1',
    activeProductSpace: { kind: 'personal' },
  }
}

/** Rerender handle: the mocked context hook reads the holder at render time,
 * so a scope switch needs an explicit re-render to re-run the mirror effect
 * (in the app the real context change re-renders the consumer). The tick prop
 * rides testing-library's rerender — the bridge re-renders (no hooks of its
 * own needed in the Host), the push subscription ([] deps) stays mounted. */
let bridgeRerender: ((tick: number) => Promise<void>) | null = null

async function renderBridge(): Promise<void> {
  function Host({ tick }: { tick: number }) {
    void tick
    return createElement(ProjectMembersChangedBridge)
  }
  const utils = render(createElement(Host, { tick: 0 }))
  bridgeRerender = async (tick: number) => {
    await act(async () => { utils.rerender(createElement(Host, { tick })) })
  }
  // Flush the subscription effect so pushListener is registered and the
  // scope mirror effect has run with the holder's CURRENT value.
  await act(async () => {})
}

/** Re-render the host after mutating the holder (mirrors a real context change). */
async function rerenderBridge(): Promise<void> {
  await (bridgeRerender?.(1) ?? Promise.resolve())
}

function changedEvent(overrides: Partial<ProjectMembersChangedEvent> = {}): ProjectMembersChangedEvent {
  return {
    v: 1,
    scope: { accountId: 'acc-1', productSpaceId: 'space-1' },
    kind: 'project',
    reason: 'create',
    projectIds: ['proj-1'],
    source: 'cli-direct',
    ...overrides,
  }
}

let busEvents: ProjectDirectoryEvent[] = []
let unsubscribeBus: (() => void) | null = null

beforeEach(() => {
  liveScopeHolder.current = enterpriseScope()
  busEvents = []
  invalidateMock.mockClear()
  unsubscribeBus = subscribeProjectDirectory(event => { busEvents.push(event) })
})

afterEach(() => {
  cleanup()
  unsubscribeBus?.()
  unsubscribeBus = null
  pushListener = null
  bridgeRerender = null
})

describe('ProjectMembersChangedBridge — AC-C3-7 fake events drive the seam', () => {
  it('kind=project reason=create fans the push out as a directory_changed bus event', async () => {
    await renderBridge()
    await act(async () => { pushListener!(changedEvent()) })
    expect(busEvents).toHaveLength(1)
    const event = busEvents[0]!
    expect(event.type).toBe('directory_changed')
    if (event.type === 'directory_changed') {
      expect(event.reason).toBe('create')
      expect([...event.projectIds]).toEqual(['proj-1'])
    }
    // Non-member events never touch the rosters.
    expect(invalidateMock).toHaveBeenCalledTimes(0)
  })

  it('every reason rides the same bus event verbatim (archive/restore/update)', async () => {
    await renderBridge()
    for (const reason of ['update', 'archive', 'restore'] as const) {
      await act(async () => { pushListener!(changedEvent({ reason, projectIds: ['proj-9'] })) })
    }
    expect(busEvents.map(event => event.type === 'directory_changed' ? event.reason : event.type)).toEqual(['update', 'archive', 'restore'])
  })

  it('kind=member ALSO invalidates each affected project roster with the org scope', async () => {
    await renderBridge()
    await act(async () => {
      pushListener!(changedEvent({
        kind: 'member',
        reason: 'member_add',
        projectIds: ['proj-1', 'proj-2'],
        source: 'chat',
      }))
    })
    // The bus event still goes out (the holders re-read what they own)…
    expect(busEvents).toHaveLength(1)
    // …plus the roster store drops per project scope.
    expect(invalidateMock).toHaveBeenCalledTimes(2)
    expect(invalidateMock.mock.calls[0]).toEqual([{
      accountId: 'acc-1',
      productSpaceId: 'space-1',
      organizationEnterpriseId: 'ent-1',
      projectId: 'proj-1',
    }])
    expect(invalidateMock.mock.calls[1]?.[0]).toMatchObject({ projectId: 'proj-2' })
  })

  it('kind=member without a resolvable enterprise id skips the roster write (nothing legitimate to invalidate)', async () => {
    liveScopeHolder.current = personalScope()
    await renderBridge()
    await act(async () => {
      pushListener!(changedEvent({ kind: 'member', reason: 'member_remove', projectIds: ['proj-1'] }))
    })
    // The directory event still fans out; only the member-store write is skipped.
    expect(busEvents).toHaveLength(1)
    expect(invalidateMock).toHaveBeenCalledTimes(0)
  })

  it('a foreign ACCOUNT scope is ignored entirely', async () => {
    await renderBridge()
    await act(async () => {
      pushListener!(changedEvent({ scope: { accountId: 'acc-OTHER', productSpaceId: 'space-1' } }))
    })
    expect(busEvents).toHaveLength(0)
    expect(invalidateMock).toHaveBeenCalledTimes(0)
  })

  it('a foreign SPACE scope is ignored entirely', async () => {
    await renderBridge()
    await act(async () => {
      pushListener!(changedEvent({ scope: { accountId: 'acc-1', productSpaceId: 'space-OTHER' } }))
    })
    expect(busEvents).toHaveLength(0)
    expect(invalidateMock).toHaveBeenCalledTimes(0)
  })

  it('a window without a committed scope ignores every event', async () => {
    liveScopeHolder.current = null
    await renderBridge()
    await act(async () => { pushListener!(changedEvent()) })
    expect(busEvents).toHaveLength(0)
    expect(invalidateMock).toHaveBeenCalledTimes(0)
  })

  it('the scope mirror follows the live context without re-subscribing (no dropped events across a switch)', async () => {
    await renderBridge()
    const firstListener = pushListener
    // Switch the committed space (the real context change re-renders the
    // consumer; here the explicit rerender handle does) → the mirror effect
    // re-runs; the push subscription stays the same instance.
    liveScopeHolder.current = {
      accountId: 'acc-1',
      activeProductSpaceId: 'space-2',
      activeProductSpace: { kind: 'enterprise', enterpriseId: 'ent-2' },
    }
    await rerenderBridge()
    expect(pushListener).toBe(firstListener)
    // The OLD space's event is now foreign; the NEW space's event passes.
    await act(async () => { pushListener!(changedEvent()) })
    expect(busEvents).toHaveLength(0)
    await act(async () => {
      pushListener!(changedEvent({ scope: { accountId: 'acc-1', productSpaceId: 'space-2' } }))
    })
    expect(busEvents).toHaveLength(1)
  })
})
