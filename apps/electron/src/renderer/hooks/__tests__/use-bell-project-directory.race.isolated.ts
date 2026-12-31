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
import type { ProductSpaceContextValue } from '@/context/ProductSpaceContext'

// POO-670 review P3 — the TopBar bell directory's in-flight invalidation race,
// proven on the extracted hook (the bar itself is not mountable in isolation).
// The whole seam is stubbed: pmListProjects answers through DEFERRED promises
// (the test decides when each read settles) and directory events go through
// the REAL projects-bus publisher.
//
// The race: a directory_changed landing while a read is in flight used to be
// swallowed — the in-flight .then committed the PRE-mutation names under a
// fresh spaceKey, so every later ensure() short-circuited on a cache claiming
// freshness while holding stale data (one call total, stale names). With the
//「待重取」marker the settle takes exactly one more read whose names win.

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

// ── electronAPI seam: only pmListProjects, answered via deferreds ────────────
type ProjectsAnswer = { projects: Array<{ id: string; name: string }> }
type Deferred = { resolve: (answer: ProjectsAnswer) => void }

const pmCalls: unknown[] = []
let deferreds: Deferred[] = []
const pmListProjectsMock = mock((_scope: unknown) => {
  pmCalls.push(_scope)
  return new Promise<ProjectsAnswer>((resolve) => { deferreds.push({ resolve }) })
})

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    pmListProjects: pmListProjectsMock,
  },
})

const { cleanup, render, screen, fireEvent, waitFor, act } = await import('@testing-library/react')
const { useBellProjectDirectory } = await import('../use-bell-project-directory')
const { publishProjectDirectoryChanged } = await import('@/components/projects/projects-bus')

// The live-scope mirror double (the hook reads only the three fields below;
// TopBar keeps the real insertion-effect mirror).
const scopeHolder: { current: ProductSpaceContextValue | null } = {
  current: {
    accountId: 'acc-1',
    activeProductSpaceId: 'space-1',
    activeProductSpace: { kind: 'personal' },
  } as unknown as ProductSpaceContextValue,
}

function Host() {
  const { bellProjectNames, ensureBellProjectDirectory } = useBellProjectDirectory(scopeHolder)
  return createElement('div', null,
    createElement('button', { type: 'button', 'data-testid': 'ensure', onClick: () => ensureBellProjectDirectory() }),
    [...bellProjectNames.entries()].map(([id, name]) =>
      createElement('div', { key: id, 'data-testid': `bell-name-${id}` }, name),
    ),
  )
}

function renderHost(): void {
  render(createElement(Host))
}

async function settleRead(index: number, answer: ProjectsAnswer): Promise<void> {
  await act(async () => { deferreds[index]?.resolve(answer) })
}

beforeEach(() => {
  pmCalls.length = 0
  deferreds = []
  pmListProjectsMock.mockClear()
  scopeHolder.current = {
    accountId: 'acc-1',
    activeProductSpaceId: 'space-1',
    activeProductSpace: { kind: 'personal' },
  } as unknown as ProductSpaceContextValue
})

afterEach(() => {
  cleanup()
})

describe('useBellProjectDirectory — POO-670 review P3 in-flight invalidation race', () => {
  it('a directory_changed during an in-flight read chains ONE refetch whose fresh names win', async () => {
    renderHost()
    await act(async () => {}) // flush the subscription effect

    // First read starts and hangs in flight.
    fireEvent.click(screen.getByTestId('ensure'))
    expect(pmCalls).toHaveLength(1)

    // The invalidation lands WHILE the read is in flight: no second call yet
    // (the loading guard holds), but a refetch is marked.
    await act(async () => { publishProjectDirectoryChanged('update', ['proj-1']) })
    expect(pmCalls).toHaveLength(1)

    // The stale read settles — its PRE-mutation commit must not survive: the
    // dirty marker chains exactly one more read.
    await settleRead(0, { projects: [{ id: 'proj-1', name: 'Old Name' }] })
    await waitFor(() => expect(pmCalls).toHaveLength(2))
    // The refetch resolves the SAME live scope (personal: no org key).
    expect(pmCalls[1]).toEqual({ accountId: 'acc-1', productSpaceId: 'space-1' })

    // Fresh names land and stay (no further churn).
    await settleRead(1, { projects: [{ id: 'proj-1', name: 'New Name' }] })
    await waitFor(() => expect(screen.getByTestId('bell-name-proj-1').textContent).toBe('New Name'))
    expect(pmCalls).toHaveLength(2)
  })

  it('without an in-flight read the event refetches directly and re-arms the cache', async () => {
    renderHost()
    await act(async () => {})

    fireEvent.click(screen.getByTestId('ensure'))
    await settleRead(0, { projects: [{ id: 'proj-1', name: 'Old Name' }] })
    await waitFor(() => expect(screen.getByTestId('bell-name-proj-1').textContent).toBe('Old Name'))
    expect(pmCalls).toHaveLength(1)

    // A settled cache serves repeat ensures without a read…
    fireEvent.click(screen.getByTestId('ensure'))
    expect(pmCalls).toHaveLength(1)

    // …and a directory_changed (no read in flight) takes exactly one refetch.
    await act(async () => { publishProjectDirectoryChanged('update', ['proj-1']) })
    expect(pmCalls).toHaveLength(2)
    await settleRead(1, { projects: [{ id: 'proj-1', name: 'New Name' }] })
    await waitFor(() => expect(screen.getByTestId('bell-name-proj-1').textContent).toBe('New Name'))

    // The new commit re-armed the cache — no dirty leftover, no extra reads.
    fireEvent.click(screen.getByTestId('ensure'))
    expect(pmCalls).toHaveLength(2)
  })

  it('the loading guard still collapses repeat ensures into one read', async () => {
    renderHost()
    await act(async () => {})

    fireEvent.click(screen.getByTestId('ensure'))
    fireEvent.click(screen.getByTestId('ensure'))
    fireEvent.click(screen.getByTestId('ensure'))
    expect(pmCalls).toHaveLength(1)
    await settleRead(0, { projects: [{ id: 'proj-1', name: 'Solo' }] })
    await waitFor(() => expect(screen.getByTestId('bell-name-proj-1').textContent).toBe('Solo'))
  })
})
