/**
 * POO-265 U1b — local-path agent visibility (plan.md decision B).
 *
 * The assistant's lifecycle commands (windows / focus / close / hide /
 * release) run through `createBrowserWindowLifecycleFns` (extracted verbatim
 * from SessionManager.constructAgentUnlocked). Every consumption of the
 * instance list goes through `agentVisible`, which drops entries with
 * `role: 'user'`; entries without `role` (legacy instances, older desktops)
 * pass unchanged.
 *
 * Covered decision-B lines:
 *  - B「本地路径设防」four sites: `resolveLifecycleWindowTarget` (close/hide/
 *    release targeting), `focusWindow`, `releaseControl('all')`, `listWindows`;
 *  - B「focusWindow 把旧实例绑定到会话后 createForSession 的解析顺序不变」:
 *    focusWindow binds an unbound legacy target with the caller's workspace;
 *  - B「BrowserPaneFns['listWindows'] 返回类型加 role」: the list carries the
 *    shared-DTO role field through to the tool surface.
 *
 * U1b r2 review #5 (decision B extension): role-bearing entries are visible
 * and targetable only to their OWN session — another session's post-turn
 * (unbound) assistant tab is invisible / non-targetable / non-adoptable, so
 * focusWindow's auto-bind can never migrate it (BPM bookkeeping would follow
 * the new session while U2's area membership stays with the old one).
 * Role-less legacy entries keep the baseline rules (unbound stays
 * adoptable). The bare and `remote:<ws>:<sid>` owner-key spellings normalize
 * through the shared `domain/browser-owner-key` strip.
 */

import { describe, expect, it, mock } from 'bun:test'
import { agentVisible, createBrowserWindowLifecycleFns } from '../browser-window-lifecycle'
import type { BrowserInstanceInfo } from '@polo-ai/shared/protocol'

type WindowRow = BrowserInstanceInfo & { currentUrl: string }

function row(overrides: Partial<WindowRow> & { id: string }): WindowRow {
  return {
    url: 'https://example.com',
    title: 'Example',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    boundSessionId: null,
    ownerType: 'manual',
    ownerSessionId: null,
    isVisible: false,
    agentControlActive: false,
    themeColor: null,
    workspaceId: 'ws-a',
    currentUrl: 'https://example.com',
    ...overrides,
  }
}

/** Minimal IBPM double over a fixed row list; records the lifecycle calls. */
function stubBpm(rows: WindowRow[]) {
  const calls: string[] = []
  const bpm = {
    // Snapshot copies — the real BPM serializes fresh info objects per call,
    // so an earlier list is never mutated by later lifecycle effects.
    listInstancesAsync: mock(async () => rows.map((r) => ({ ...r }))),
    getInstanceAsync: mock(async (id: string) => rows.find((r) => r.id === id)),
    bindSession: mock((id: string, sessionId: string, options?: { workspaceId?: string | null }) => {
      calls.push(`bind:${id}:${sessionId}:${options?.workspaceId ?? 'null'}`)
    }),
    focus: mock((id: string) => {
      calls.push(`focus:${id}`)
    }),
    destroyInstance: mock((id: string) => {
      calls.push(`destroy:${id}`)
    }),
    hide: mock((id: string) => {
      calls.push(`hide:${id}`)
    }),
    // Models the real BPM: clearing by session deactivates the overlays of
    // the session's bound instances (user tabs are unbound → untouched).
    clearAgentControl: mock((sessionId: string) => {
      calls.push('clearAgentControl')
      for (const r of rows) {
        if (r.boundSessionId === sessionId) r.agentControlActive = false
      }
    }),
    clearAgentControlForInstance: mock((id: string, _sessionId?: string) => {
      calls.push(`clearInstance:${id}`)
      return { released: true }
    }),
  }
  return { bpm, calls }
}

function lifecycle(rows: WindowRow[], workspaceId = 'ws-a', sessionId = 'sess-1') {
  const { bpm, calls } = stubBpm(rows)
  return { fns: createBrowserWindowLifecycleFns({ bpm: bpm as any, sessionId, workspaceId, log: { info: () => {}, warn: () => {} } }), bpm, calls, workspaceId, sessionId }
}

describe('agentVisible (decision B filter)', () => {
  it('drops role:user entries and keeps role:agent and role-less legacy entries', () => {
    const windows = [
      row({ id: 'user-tab', role: 'user' }),
      row({ id: 'agent-tab', role: 'agent', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ]
    expect(agentVisible(windows, 'sess-1').map((w) => w.id)).toEqual(['agent-tab', 'legacy'])
  })

  it('r2 review #5: drops role-bearing entries owned by ANOTHER session (bare and owner-key spellings normalized alike)', () => {
    const windows = [
      // Session A's post-turn assistant tab, both spellings — invisible to B.
      row({ id: 'foreign-bare', role: 'agent', ownerType: 'manual', ownerSessionId: 'sess-1', boundSessionId: null }),
      row({ id: 'foreign-owner-key', role: 'agent', ownerType: 'manual', ownerSessionId: 'remote:R:s', boundSessionId: null }),
      // Own assistant tab, remote spelling — visible to the owner-key caller.
      row({ id: 'own-owner-key', role: 'agent', ownerType: 'manual', ownerSessionId: 'remote:R:s2', boundSessionId: null }),
      // Role-less entries keep the baseline rules (no ownership filter).
      row({ id: 'legacy-foreign', ownerType: 'manual', ownerSessionId: 'sess-1', boundSessionId: null }),
    ]
    expect(agentVisible(windows, 'sess-2').map((w) => w.id)).toEqual(['legacy-foreign'])
    expect(agentVisible(windows, 'remote:R:s2').map((w) => w.id)).toEqual(['own-owner-key', 'legacy-foreign'])
  })
})

describe('listWindows (local path, decision B site 4)', () => {
  it('never lists user tabs; legacy entries carry through with their role field', async () => {
    const { fns } = lifecycle([
      row({ id: 'user-tab', role: 'user' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ])
    const windows = await fns.listWindows()
    expect(windows.map((w) => w.id)).toEqual(['legacy'])
    // Legacy entries carry no role field (older desktops never emit one).
    expect(windows[0].role).toBeUndefined()
    expect('role' in windows[0]).toBe(false)
  })
})

describe('focusWindow (decision B site 2)', () => {
  it('auto-target skips the session\'s user tab and resolves the bound agent/legacy instance', async () => {
    const { fns } = lifecycle([
      row({ id: 'user-tab', role: 'user', ownerSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ])
    const result = await fns.focusWindow()
    expect(result.instanceId).toBe('legacy')
  })

  it('explicit user-tab id resolves to "not found" — the agent cannot even name it', async () => {
    // A second, agent-visible window keeps the list non-empty so the
    // explicit-id lookup path (not the empty-list early return) is exercised.
    const { fns } = lifecycle([
      row({ id: 'user-tab', role: 'user', ownerSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ])
    await expect(fns.focusWindow('user-tab')).rejects.toThrow('Browser window "user-tab" not found')
  })

  it('an unbound (role-less) target is bound to the session with the caller workspace — order unchanged for createForSession', async () => {
    const { fns, calls } = lifecycle([
      row({ id: 'legacy-unbound', ownerSessionId: 'sess-1' }),
    ])
    const result = await fns.focusWindow()
    expect(result.instanceId).toBe('legacy-unbound')
    // SessionManager.focusWindow:7026-7028 — the bind stamps the workspace;
    // the next createForSession step-3 lookup then finds it unchanged.
    expect(calls).toContain('bind:legacy-unbound:sess-1:ws-a')
    expect(calls).toContain('focus:legacy-unbound')
  })

  it('an UNBOUND AGENT area tab (the U2-era post-turn shape) is bound and focused through the same bindSession seam', async () => {
    // U2 creates agent area tabs unconditionally; after turn end they sit
    // unbound with the owner session retained. This is the case the old
    // role-less-only test did not cover — the real BPM's bindSession
    // delegates it to bindAreaTab so the area key and the session → area
    // index move with the bind (U1b r1 fix #1).
    const { fns, calls } = lifecycle([
      row({ id: 'agent-tab', role: 'agent', ownerType: 'manual', ownerSessionId: 'sess-1', boundSessionId: null }),
    ])
    const result = await fns.focusWindow()
    expect(result.instanceId).toBe('agent-tab')
    expect(calls).toContain('bind:agent-tab:sess-1:ws-a')
    expect(calls).toContain('focus:agent-tab')
  })
})

describe('releaseControl (decision B site 3)', () => {
  it("'all' counts and releases only agent-visible overlays — a user tab's overlay is untouched", async () => {
    const { fns, calls } = lifecycle([
      row({ id: 'user-tab', role: 'user', agentControlActive: true, ownerSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1', agentControlActive: true }),
    ])
    const result = await fns.releaseControl('all')
    expect(result.action).toBe('released')
    expect(result.affectedIds).toEqual(['legacy'])
    expect(calls).toContain('clearAgentControl')
    expect(calls).not.toContain('clearInstance:user-tab')
  })

  it("'all' is a noop when the only active overlay belongs to a user tab", async () => {
    const { fns } = lifecycle([
      row({ id: 'user-tab', role: 'user', agentControlActive: true, ownerSessionId: 'sess-1' }),
    ])
    const result = await fns.releaseControl('all')
    expect(result.action).toBe('noop')
    expect(result.affectedIds).toEqual([])
    expect(result.reason).toContain('No active overlay')
  })

  it('targeted release resolves through the filtered list (resolveLifecycleWindowTarget)', async () => {
    const { fns, calls } = lifecycle([
      row({ id: 'user-tab', role: 'user', ownerSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1', agentControlActive: true }),
    ])
    const result = await fns.releaseControl('legacy')
    expect(result.action).toBe('released')
    expect(calls).toContain('clearInstance:legacy')
  })
})

describe('closeWindow / hideWindow (decision B site 1: resolveLifecycleWindowTarget)', () => {
  it('auto-target never picks the session-owned user tab for close', async () => {
    const { fns, calls } = lifecycle([
      row({ id: 'user-tab', role: 'user', ownerSessionId: 'sess-1' }),
    ])
    const result = await fns.closeWindow()
    expect(result.action).toBe('noop')
    expect(result.affectedIds).toEqual([])
    // The filtered list is empty — from the agent's point of view there is
    // no window at all (the decision-B observable).
    expect(result.reason).toContain('No browser windows are available')
    expect(calls).not.toContain('destroy:user-tab')
  })

  it('auto-target never picks the user tab for hide either', async () => {
    const { fns, calls } = lifecycle([
      row({ id: 'user-tab', role: 'user', ownerSessionId: 'sess-1' }),
    ])
    const result = await fns.hideWindow()
    expect(result.action).toBe('noop')
    expect(calls).not.toContain('hide:user-tab')
  })

  it('explicit user-tab id is rejected as not found (close and hide)', async () => {
    // A second, agent-visible window keeps the filtered list non-empty so the
    // explicit-id lookup path is exercised.
    const { fns, calls } = lifecycle([
      row({ id: 'user-tab', role: 'user', ownerSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ])
    const closed = await fns.closeWindow('user-tab')
    expect(closed.action).toBe('noop')
    expect(closed.reason).toContain('not found')
    const hidden = await fns.hideWindow('user-tab')
    expect(hidden.action).toBe('noop')
    expect(hidden.reason).toContain('not found')
    expect(calls).not.toContain('destroy:user-tab')
    expect(calls).not.toContain('hide:user-tab')
  })

  it('the same-id legacy target still closes normally (entries without role keep working)', async () => {
    const { fns, calls } = lifecycle([
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ])
    const result = await fns.closeWindow()
    expect(result.action).toBe('closed')
    expect(result.affectedIds).toEqual(['legacy'])
    expect(calls).toContain('destroy:legacy')
  })
})

// ---------------------------------------------------------------------------
// U1b r2 review #5: ownership. A role-bearing tab belongs to exactly one
// session — the one that created it. Another session must not see it, target
// it, or (the actual hole: focusWindow's auto-bind) ADOPT it after its turn
// ended. Same assertion style as the user-tab-invisibility cases above; the
// role-less legacy baseline (unbound stays adoptable) is pinned above and
// stays green unchanged.
// ---------------------------------------------------------------------------
describe('cross-session ownership (r2 review #5, decision B extension)', () => {
  // Session A's assistant tab in the post-turn shape: unbound, owner kept.
  const foreignAgentTab = (): WindowRow =>
    row({ id: 'agent-a', role: 'agent', ownerType: 'manual', ownerSessionId: 'sess-a', boundSessionId: null, workspaceId: 'ws-a' })

  it('listWindows from session B never contains A\'s post-turn assistant tab', async () => {
    const { fns } = lifecycle([foreignAgentTab()], 'ws-a', 'sess-b')
    const windows = await fns.listWindows()
    expect(windows.map((w) => w.id)).toEqual([])
  })

  it('focusWindow from session B on A\'s tab rejects "not found" and never binds it', async () => {
    // A second, B-visible window keeps the filtered list non-empty so the
    // explicit-id lookup path (not the empty-list early return) is exercised.
    const { fns, calls } = lifecycle([
      foreignAgentTab(),
      row({ id: 'legacy-b', ownerType: 'session', ownerSessionId: 'sess-b', boundSessionId: 'sess-b' }),
    ], 'ws-a', 'sess-b')
    await expect(fns.focusWindow('agent-a')).rejects.toThrow('Browser window "agent-a" not found')
    // The vulnerability: focusWindow used to BIND the adopted tab to session
    // B here (migrating BPM's bookkeeping while U2's area membership stayed
    // with A). No bind, no focus.
    expect(calls).not.toContain('bind:agent-a:sess-b:ws-a')
    expect(calls).not.toContain('focus:agent-a')
  })

  it('auto-target from session B never resolves A\'s tab — and focusWindow throws "no windows" when it is the only one', async () => {
    const { fns, calls } = lifecycle([foreignAgentTab()], 'ws-a', 'sess-b')
    await expect(fns.focusWindow()).rejects.toThrow('No browser windows available to focus')
    expect(calls).toEqual([])
  })

  it('closeWindow / hideWindow from session B on A\'s tab are noop "not found"', async () => {
    const { fns, calls } = lifecycle([
      foreignAgentTab(),
      row({ id: 'legacy-b', ownerType: 'session', ownerSessionId: 'sess-b', boundSessionId: 'sess-b' }),
    ], 'ws-a', 'sess-b')
    const closed = await fns.closeWindow('agent-a')
    expect(closed.action).toBe('noop')
    expect(closed.reason).toContain('not found')
    const hidden = await fns.hideWindow('agent-a')
    expect(hidden.action).toBe('noop')
    expect(hidden.reason).toContain('not found')
    expect(calls).not.toContain('destroy:agent-a')
    expect(calls).not.toContain('hide:agent-a')
  })

  it('the OWNER session still rebinds its own post-turn assistant tab (cross-turn reuse unaffected)', async () => {
    const { fns, calls } = lifecycle([foreignAgentTab()], 'ws-a', 'sess-a')
    const result = await fns.focusWindow()
    expect(result.instanceId).toBe('agent-a')
    expect(calls).toContain('bind:agent-a:sess-a:ws-a')
    expect(calls).toContain('focus:agent-a')
  })

  it('owner-key spellings normalize: B cannot reach A\'s remotely-run tab, the remote owner still can', async () => {
    // A's assistant tab in the capability-path shape: owner key + remote
    // workspace id. A LOCAL session B (different bare id) must not reach it
    // even though the tab sits in the remote workspace `R` — the comparison
    // is on stripped owner session ids, not workspaces.
    const remoteAgentTab = (): WindowRow =>
      row({ id: 'agent-remote', role: 'agent', ownerType: 'manual', ownerSessionId: 'remote:R:s', boundSessionId: null, workspaceId: 'R' })
    const { fns, calls } = lifecycle([
      remoteAgentTab(),
      row({ id: 'legacy-b', ownerType: 'session', ownerSessionId: 'sess-b', boundSessionId: 'sess-b' }),
    ], 'L', 'sess-b')
    await expect(fns.focusWindow('agent-remote')).rejects.toThrow('not found')
    expect(calls).toEqual([])
    // The remote owner (owner-key spelling of the same session) still can —
    // the strip makes `remote:R:s` and its bare `s` equivalent on both sides.
    const owner = lifecycle([remoteAgentTab()], 'R', 'remote:R:s')
    const result = await owner.fns.focusWindow()
    expect(result.instanceId).toBe('agent-remote')
    expect(owner.calls).toContain('bind:agent-remote:remote:R:s:R')
  })
})
