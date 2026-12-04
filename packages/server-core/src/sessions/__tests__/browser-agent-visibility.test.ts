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

function lifecycle(rows: WindowRow[], workspaceId = 'ws-a') {
  const { bpm, calls } = stubBpm(rows)
  return { fns: createBrowserWindowLifecycleFns({ bpm: bpm as any, sessionId: 'sess-1', workspaceId, log: { info: () => {}, warn: () => {} } }), bpm, calls, workspaceId }
}

describe('agentVisible (decision B filter)', () => {
  it('drops role:user entries and keeps role:agent and role-less legacy entries', () => {
    const windows = [
      row({ id: 'user-tab', role: 'user' }),
      row({ id: 'agent-tab', role: 'agent', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
      row({ id: 'legacy', ownerType: 'session', ownerSessionId: 'sess-1', boundSessionId: 'sess-1' }),
    ]
    expect(agentVisible(windows).map((w) => w.id)).toEqual(['agent-tab', 'legacy'])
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
