import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

/**
 * POO-358 review fix (B3 + 测试 4) — the shared capability STORE semantics
 * (isolated happy-dom, the real hook):
 *
 * - WRITE-THROUGH: any instance's fetch completion updates EVERY same-key
 *   instance — the file page and the ChatPage conversation (`canShare` →
 *   the conversation entries' visibility gate) converge without timers, on
 *   ONE wire call;
 * - `invalidateProjectCapabilities` refetches for all of them at once
 *   (single-flight) and the previous answer HOLDS while the refresh runs
 *   (刷新期间保留旧面不闪烁);
 * - a failed read is written through as an error face but NEVER adopted as
 *   an answer (the next mount re-reads);
 * - the store partitions per ACCOUNT (review fix m1).
 *
 * These instances stand in for ChatPage + ProjectFileLibrary: the store's
 * write-through notification is exactly the path that flips ChatPage's
 * conversation share gate (the 保存到项目文件 entries' visibility) when the
 * file page (or a settings save) refreshed the answer.
 */

GlobalRegistrator.register()

const { cleanup, render, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const {
  useProjectCapabilities,
  invalidateProjectCapabilities,
  convergeProjectCapabilities,
  resetProjectCapabilitiesCacheForTests,
  PC_CAPABILITIES_CACHE_TTL_MS,
} = await import('../useProjectAssets')

type Caps = Record<string, unknown>
type HookResult = ReturnType<typeof useProjectCapabilities>

const SCOPE = { accountId: 'acct-store', workspaceId: 'ws-store', productSpaceId: 'ps-1', projectId: 'pj-1' }

const EVERYONE: Caps = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: true,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 },
}

/** Controllable wire: the script decides the answer, a `blocked` flag holds
 * a refresh in flight (to prove the old face survives it), and `rejectNext`
 * stages one failure. */
const wire = {
  caps: EVERYONE,
  calls: 0,
  blocked: false,
  rejectNext: null as unknown | null,
}

function pcForbiddenError(): Error {
  return Object.assign(new Error('policy refuses'), { code: 'pc_forbidden' })
}

beforeEach(() => {
  wire.caps = EVERYONE
  wire.calls = 0
  wire.blocked = false
  wire.rejectNext = null
  resetProjectCapabilitiesCacheForTests()
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => {
        wire.calls += 1
        if (wire.rejectNext !== null) {
          const err = wire.rejectNext
          wire.rejectNext = null
          throw err
        }
        while (wire.blocked) await new Promise((resolve) => setTimeout(resolve, 5))
        return { ...wire.caps }
      },
    },
  })
})
afterEach(cleanup)

function MountBoth({ handles }: { handles: { a: HookResult | null; b: HookResult | null } }) {
  handles.a = useProjectCapabilities({ scope: SCOPE, enabled: true })
  handles.b = useProjectCapabilities({ scope: SCOPE, enabled: true })
  return null
}

function MountOne({ handles, scope, enabled = true }: {
  handles: { a: HookResult | null }
  scope: typeof SCOPE | null
  enabled?: boolean
}) {
  handles.a = useProjectCapabilities({ scope, enabled })
  return null
}

describe('the shared capability store (POO-358 review fix B3)', () => {
  it('write-through: ONE wire read lands on BOTH same-key instances, and a refreshed verdict flips both (ChatPage canShare included)', async () => {
    const handles: { a: HookResult | null; b: HookResult | null } = { a: null, b: null }
    render(createElement(MountBoth, { handles }))

    // Single flight: two mounted instances, one wire call.
    await waitFor(() => {
      expect(handles.a?.capabilityState).toBe('ok')
      expect(handles.b?.capabilityState).toBe('ok')
    })
    expect(handles.a?.capabilities?.canShare).toBe(true)
    expect(handles.b?.capabilities?.canShare).toBe(true)
    expect(wire.calls).toBe(1)

    // The policy switched under us; the next write-through flips BOTH
    // instances on the same mount — this is the path ChatPage's conversation
    // share gate follows (no timer, no per-instance fetch).
    wire.caps = { ...EVERYONE, canShare: false }
    await act(async () => {
      invalidateProjectCapabilities(SCOPE)
    })
    await waitFor(() => {
      expect(handles.a?.capabilities?.canShare).toBe(false)
      expect(handles.b?.capabilities?.canShare).toBe(false)
    })
    expect(wire.calls).toBe(2)
  })

  it('the previous answer HOLDS while an invalidation-triggered refresh is in flight (旧面不闪烁)', async () => {
    const handles: { a: HookResult | null; b: HookResult | null } = { a: null, b: null }
    render(createElement(MountBoth, { handles }))
    await waitFor(() => expect(handles.a?.capabilityState).toBe('ok'))

    wire.caps = { ...EVERYONE, canShare: false }
    wire.blocked = true
    await act(async () => {
      invalidateProjectCapabilities(SCOPE)
    })
    // The refresh is stuck in flight: the OLD verdict still feeds both
    // instances — no flicker to a loading/empty face mid-refresh.
    expect(wire.calls).toBe(2)
    expect(handles.a?.capabilities?.canShare).toBe(true)
    expect(handles.a?.capabilityState).toBe('ok')
    expect(handles.b?.capabilities?.canShare).toBe(true)

    wire.blocked = false
    await waitFor(() => {
      expect(handles.a?.capabilities?.canShare).toBe(false)
      expect(handles.b?.capabilities?.canShare).toBe(false)
    })
    expect(wire.calls).toBe(2)
  })

  it('a failed read is written through as the generic face but never adopted: a fresh mount re-reads', async () => {
    const handles: { a: HookResult | null; b: HookResult | null } = { a: null, b: null }
    render(createElement(MountBoth, { handles }))
    await waitFor(() => expect(handles.a?.capabilityState).toBe('ok'))

    wire.rejectNext = pcForbiddenError()
    await act(async () => {
      invalidateProjectCapabilities(SCOPE)
    })
    // 读失败的 pc_forbidden（非写操作）保持通用文案: the generic forbidden
    // guidance state + the shared error table's key — on BOTH instances.
    await waitFor(() => {
      expect(handles.a?.capabilityState).toBe('forbidden')
      expect(handles.a?.capabilitiesErrorKey).toBe('projectContext.errors.forbidden')
      expect(handles.b?.capabilityState).toBe('forbidden')
      expect(handles.b?.capabilities).toBeNull()
    })

    // The failure is not a cached answer: a fresh mount re-reads the wire.
    wire.caps = { ...EVERYONE, canShare: false }
    const fresh: { a: HookResult | null } = { a: null }
    cleanup()
    render(createElement(MountOne, { handles: fresh, scope: SCOPE }))
    await waitFor(() => {
      expect(fresh.a?.capabilityState).toBe('ok')
      expect(fresh.a?.capabilities?.canShare).toBe(false)
    })
    expect(wire.calls).toBe(3)
  })

  // Review round 2 (N3): an invalidation must NOT adopt a read that started
  // BEFORE it — the pre-switch answer is discarded (generation-gated), even
  // when it lands AFTER the post-invalidation refetch, and the refetch does
  // NOT join the pre-invalidation read (a fresh wire read starts).
  it('a pre-invalidation in-flight read never writes over the refreshed verdict', async () => {
    // Deterministic wire: each call registers its own deferred resolver.
    const pending: Array<(caps: Record<string, unknown>) => void> = []
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        pcListCapabilities: () => new Promise<Record<string, unknown>>((resolve) => {
          wire.calls += 1
          pending.push(resolve)
        }),
      },
    })

    const handles: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles, scope: SCOPE }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(wire.calls).toBe(1)

    // The policy flipped; the invalidation bumps the generation, drops the
    // stale in-flight slot and starts its OWN read (call 2 — NOT a join).
    wire.caps = { ...EVERYONE, canShare: false }
    await act(async () => {
      invalidateProjectCapabilities(SCOPE)
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(wire.calls).toBe(2)

    // The NEW read lands first, the STALE pre-invalidation read (call 1)
    // lands after with the old answer.
    pending[1]!({ ...wire.caps })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(handles.a?.capabilities?.canShare).toBe(false)
    pending[0]!({ ...EVERYONE })
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The stale true must NOT have overwritten the fresh verdict.
    expect(handles.a?.capabilities?.canShare).toBe(false)
  })

  it('a fresh mount ADOPTS the cached answer without a wire call (TTL-fresh)', async () => {
    const first: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles: first, scope: SCOPE }))
    await waitFor(() => expect(first.a?.capabilityState).toBe('ok'))
    expect(wire.calls).toBe(1)
    cleanup()

    const second: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles: second, scope: SCOPE }))
    await waitFor(() => expect(second.a?.capabilityState).toBe('ok'))
    expect(second.a?.capabilities?.canShare).toBe(true)
    // No new wire call — the fresh answer was adopted (no loading face).
    expect(wire.calls).toBe(1)
  })

  it('the store partitions per ACCOUNT (review fix m1): another account re-reads', async () => {
    const accountA: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles: accountA, scope: SCOPE }))
    await waitFor(() => expect(accountA.a?.capabilityState).toBe('ok'))
    expect(wire.calls).toBe(1)
    cleanup()

    // Same project, DIFFERENT account: never adopts account A's verdict.
    const accountB: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles: accountB, scope: { ...SCOPE, accountId: 'acct-other' } }))
    await waitFor(() => expect(accountB.a?.capabilityState).toBe('ok'))
    expect(wire.calls).toBe(2)

    // Flip the answer for account B only; account A's cached answer is
    // untouched by the other account's key.
    wire.caps = { ...EVERYONE, canShare: false }
    await act(async () => {
      invalidateProjectCapabilities({ ...SCOPE, accountId: 'acct-other' })
    })
    await waitFor(() => expect(accountB.a?.capabilities?.canShare).toBe(false))

    const accountAgain: { a: HookResult | null } = { a: null }
    cleanup()
    render(createElement(MountOne, { handles: accountAgain, scope: SCOPE }))
    await waitFor(() => expect(accountAgain.a?.capabilityState).toBe('ok'))
    // Account A's answer survived (adopted, not re-read; the flip never
    // touched this key).
    expect(accountAgain.a?.capabilities?.canShare).toBe(true)
    expect(wire.calls).toBe(3)
  })

  // Review round 3 (顺手 3): the send-path convergence, driven directly —
  // a TTL-fresh answer costs NO wire call; an expired one re-reads AND
  // writes through to the mounted instances (rule 20: 发送下一条消息即按新
  // 策略呈现).
  it('convergeProjectCapabilities: fresh answer is free, expired answer re-reads and writes through', async () => {
    const handles: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles, scope: SCOPE }))
    await waitFor(() => expect(handles.a?.capabilityState).toBe('ok'))
    expect(wire.calls).toBe(1)

    // Clock shim for the TTL arithmetic (restored in finally).
    const realNow = Date.now
    let clockSkewMs = 0
    Date.now = () => realNow() + clockSkewMs
    try {
      // TTL-fresh: the convergence is free — no wire call, verdict unchanged.
      await act(async () => {
        await convergeProjectCapabilities(SCOPE)
      })
      expect(wire.calls).toBe(1)
      expect(handles.a?.capabilities?.canShare).toBe(true)

      // Past the TTL: the convergence re-reads and the refreshed verdict
      // lands on the mounted instance (write-through, no reload).
      wire.caps = { ...EVERYONE, canShare: false }
      clockSkewMs = PC_CAPABILITIES_CACHE_TTL_MS + 1
      await act(async () => {
        await convergeProjectCapabilities(SCOPE)
      })
      expect(wire.calls).toBe(2)
      expect(handles.a?.capabilities?.canShare).toBe(false)
      expect(handles.a?.capabilityState).toBe('ok')
    } finally {
      Date.now = realNow
    }
  })

  it('enabled=false keeps the instance idle and wire-silent; an invalidate on an unknown scope is a no-op', async () => {
    const handles: { a: HookResult | null } = { a: null }
    render(createElement(MountOne, { handles, scope: SCOPE, enabled: false }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handles.a?.capabilities).toBeNull()
    expect(handles.a?.capabilityState).toBe('idle')
    expect(handles.a?.capabilitiesErrorKey).toBeNull()
    expect(wire.calls).toBe(0)

    // No entry (nothing ever mounted for this scope): invalidating touches
    // nothing and fires no wire read.
    await act(async () => {
      invalidateProjectCapabilities(SCOPE)
    })
    expect(wire.calls).toBe(0)
  })
})
