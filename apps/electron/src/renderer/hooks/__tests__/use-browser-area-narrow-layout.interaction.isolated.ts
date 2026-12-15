/**
 * POO-265 U6 — the narrow-layout follow hook (`use-browser-area-narrow-layout`)
 * interaction coverage over REAL atoms:
 * - narrow + tabs + not carried → AUTO popOut (manual: false);
 * - wide again → only the AUTO carrier returns (manual stays);
 * - switching conversations while narrow → the PREVIOUS session's auto carrier
 *   returns, the new session's area pops out;
 * - a manual carrier of the previous conversation is untouched;
 * - no tabs → no pop-out request.
 * r1 (review M2): AUTO pop-out is EDGE-only (went narrow / first tab while
 * narrow / conversation switch); a carrier that vanished while narrow is a
 * USER close → the area COLLAPSES instead of re-popping out; a collapsed
 * area never auto-pops; a manual (entry-click) carrier survives widening and
 * its narrow-layout close does not become an auto carrier.
 * F7 (final review): the vanish rule skips a carrier THIS hook returned —
 * a quick A→B→A while narrow lands the hook's own `popout=null` broadcast
 * after the switch-back, and it must not collapse A (consumed one-shot).
 * final-fix2: the attribution follows the CARRIER INSTANCE — the re-narrow
 * AUTO carrier after a wide-again self-return is a new instance, and the
 * user closing IT must still collapse (the BROWSER-08 regression of the
 * un-keyed Set).
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { Provider, createStore } = await import('jotai')
const { browserAreaMirrorsAtom, upsertAreaInfo } = await import('@/atoms/browser-area')
const { useBrowserAreaNarrowLayout } = await import('../use-browser-area-narrow-layout')

const WS = 'ws-a'
const SESSION_A = 'sess-a'
const SESSION_B = 'sess-b'

const calls: Array<{ fn: string; args: unknown[] }> = []
const sync = {
  popOut: async (sessionId: string, manual: boolean) => {
    calls.push({ fn: 'popOut', args: [sessionId, manual] })
    return null
  },
  returnToSidebar: async (sessionId: string) => {
    calls.push({ fn: 'returnToSidebar', args: [sessionId] })
    return null
  },
  setCollapsed: async (sessionId: string, collapsed: boolean) => {
    calls.push({ fn: 'setCollapsed', args: [sessionId, collapsed] })
    return null
  },
}

function makeInfo(sessionId: string, popout: unknown, opts: { collapsed?: boolean } = {}) {
  return {
    workspaceId: WS,
    remoteWorkspaceId: null,
    sessionId,
    tabs: [{ id: `${sessionId}-t1`, kind: 'web' as const, role: 'user' as const, title: 'T', url: 'https://example.com' }],
    activeTabId: `${sessionId}-t1`,
    collapsed: opts.collapsed ?? false,
    recentlyClosed: [],
    popout,
  }
}

function seed(store: ReturnType<typeof createStore>, sessionId: string, popout: unknown, opts: { empty?: boolean; collapsed?: boolean } = {}) {
  const info = makeInfo(sessionId, popout, opts)
  if (opts.empty) info.tabs = []
  store.set(browserAreaMirrorsAtom, upsertAreaInfo(store.get(browserAreaMirrorsAtom), info as never))
}

let currentProps = { isAutoCompact: false, currentSessionId: SESSION_A as string | null }
let lastStore: ReturnType<typeof createStore> | null = null
let view: ReturnType<typeof render> | null = null
function Probe() {
  useBrowserAreaNarrowLayout({ ...currentProps, activeWorkspaceId: WS, remoteWorkspaceId: null, sync })
  return null
}
async function mountAndSet(store: ReturnType<typeof createStore>, props: typeof currentProps) {
  // One PERSISTENT Probe: the hook's switch-follow depends on surviving across
  // a conversation change (a remount would forget the previous session).
  currentProps = props
  if (!view || lastStore !== store) {
    cleanup()
    lastStore = store
    await act(async () => {
      view = render(createElement(Provider, { store }, createElement(Probe)))
    })
  } else {
    await act(async () => {
      view!.rerender(createElement(Provider, { store }, createElement(Probe)))
    })
  }
}

afterEach(() => {
  cleanup()
  view = null
  lastStore = null
  calls.length = 0
  currentProps = { isAutoCompact: false, currentSessionId: SESSION_A }
})

describe('POO-265 U6: the narrow-layout follow hook (Spec D7 / decision H)', () => {
  it('narrow + tabs + not carried → AUTO popOut(manual:false); wide again → the auto carrier returns', async () => {
    const store = createStore()
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'popOut', args: [SESSION_A, false] }])

    calls.length = 0
    // Carried AUTO → widening returns it.
    seed(store, SESSION_A, { windowId: 7, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'returnToSidebar', args: [SESSION_A] }])
  })

  it('a MANUAL carrier is never auto-returned on widening', async () => {
    const store = createStore()
    seed(store, SESSION_A, { windowId: 7, manual: true, bounds: null })
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })
    expect(calls).toEqual([])
  })

  it('no tabs → no pop-out request; an already-carried area is not popped again', async () => {
    const store = createStore()
    seed(store, SESSION_A, null, { empty: true })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    calls.length = 0
    seed(store, SESSION_A, { windowId: 7, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])
  })

  it('switching conversations while narrow: the previous AUTO carrier yields, the new area pops out', async () => {
    const store = createStore()
    seed(store, SESSION_A, { windowId: 7, manual: false, bounds: null })
    seed(store, SESSION_B, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    calls.length = 0
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_B })
    expect(calls).toEqual([
      { fn: 'returnToSidebar', args: [SESSION_A] },
      { fn: 'popOut', args: [SESSION_B, false] },
    ])
  })

  it('switching conversations while narrow: a MANUAL carrier of the previous session stays', async () => {
    const store = createStore()
    seed(store, SESSION_A, { windowId: 7, manual: true, bounds: null })
    seed(store, SESSION_B, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    calls.length = 0

    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_B })
    expect(calls).toEqual([{ fn: 'popOut', args: [SESSION_B, false] }])
  })

  it('no current session → inert', async () => {
    const store = createStore()
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: null })
    expect(calls).toEqual([])
  })

  it('r1 M2: the carrier vanishing while narrow (user close) collapses the area instead of re-popping out', async () => {
    const store = createStore()
    seed(store, SESSION_A, { windowId: 7, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // The user closed the carrier (red traffic light / 「放回主窗口」): the
    // mirror's popout drops to null. No AUTO rebuild — the area collapses
    // (tabs kept, entry chip).
    calls.length = 0
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'setCollapsed', args: [SESSION_A, true] }])

    // The collapsed mirror arrives: still no pop-out request.
    calls.length = 0
    seed(store, SESSION_A, null, { collapsed: true })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])
  })

  it('r1 M2: an entry-click MANUAL pop-out of a collapsed area survives widening', async () => {
    const store = createStore()
    seed(store, SESSION_A, null, { collapsed: true })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    // Collapsed: the hook itself never auto-pops — the entry click (AppShell
    // wiring) drives the manual path.
    expect(calls).toEqual([])

    // Entry click outcome: collapse cleared + a MANUAL carrier.
    calls.length = 0
    seed(store, SESSION_A, { windowId: 7, manual: true, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // Widening: the manual carrier is NEVER auto-returned.
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })
    expect(calls).toEqual([])
  })

  it('r1 M2: a COLLAPSED area never auto-pops on the wide → narrow edge', async () => {
    const store = createStore()
    seed(store, SESSION_A, null, { collapsed: true })
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    calls.length = 0
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])
  })

  it('r1 M2: a WIDE-layout MANUAL carrier closed while narrow does not become an auto carrier', async () => {
    const store = createStore()
    seed(store, SESSION_A, { windowId: 7, manual: true, bounds: null })
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })

    // Narrow arrives while the manual carrier is up: untouched.
    calls.length = 0
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // The user closes it while narrow: no AUTO rebuild — the area collapses.
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'setCollapsed', args: [SESSION_A, true] }])
  })

  it('F7: quick A→B→A while narrow — the hook\'s OWN yield of A must not collapse A when its stale broadcast lands', async () => {
    const store = createStore()
    seed(store, SESSION_A, { windowId: 7, manual: false, bounds: null })
    seed(store, SESSION_B, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // A → B: the hook yields A's auto carrier and pops B out.
    calls.length = 0
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_B })
    expect(calls).toEqual([
      { fn: 'returnToSidebar', args: [SESSION_A] },
      { fn: 'popOut', args: [SESSION_B, false] },
    ])
    // Main's broadcast for the popOut lands: B carried. A's popout=null
    // broadcast has NOT landed yet (the mirror still shows A carried).
    seed(store, SESSION_B, { windowId: 8, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_B })
    calls.length = 0

    // B → A BEFORE A's popout=null broadcast: A's mirror still shows the
    // (being-torn-down) carrier, so the switch-follow only yields B.
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'returnToSidebar', args: [SESSION_B] }])

    // A's popout=null broadcast arrives: the vanish is the HOOK'S OWN yield —
    // the area stays EXPANDED (no user close, no collapse).
    calls.length = 0
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    // B's return broadcast lands afterwards: nothing new happens either.
    seed(store, SESSION_B, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // And the attribution is consumed one-shot: a LATER genuine vanish of a
    // freshly created carrier still collapses.
    seed(store, SESSION_A, { windowId: 9, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    calls.length = 0
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'setCollapsed', args: [SESSION_A, true] }])
  })

  it('F7 final-fix2 (BROWSER-08): the wide-again self-return of carrier W1 must not eat the vanish of the re-narrow carrier W2 — the user close still collapses', async () => {
    const store = createStore()
    // Narrow: the AUTO pop-out edge fires (carrier W1 follows).
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'popOut', args: [SESSION_A, false] }])

    // W1 (windowId 7) broadcast lands.
    seed(store, SESSION_A, { windowId: 7, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })

    // Widen: the wide-again return — the hook attributes the self-return to W1.
    calls.length = 0
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'returnToSidebar', args: [SESSION_A] }])

    // W1's popout=null broadcast lands while STILL wide: no longer carried.
    calls.length = 0
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: false, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // Narrow again: a fresh AUTO pop-out — a NEW carrier W2 (windowId 8).
    calls.length = 0
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'popOut', args: [SESSION_A, false] }])

    // W2 broadcast lands: a DIFFERENT windowId voids the W1 attribution.
    calls.length = 0
    seed(store, SESSION_A, { windowId: 8, manual: false, bounds: null })
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([])

    // The user closes W2 (red traffic light): the vanish must COLLAPSE the
    // area — the stale W1 self-return must not eat it.
    calls.length = 0
    seed(store, SESSION_A, null)
    await mountAndSet(store, { isAutoCompact: true, currentSessionId: SESSION_A })
    expect(calls).toEqual([{ fn: 'setCollapsed', args: [SESSION_A, true] }])
  })
})
