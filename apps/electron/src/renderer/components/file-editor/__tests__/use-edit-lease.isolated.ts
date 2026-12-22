/**
 * POO-450 (U12, mechanism 6) — the edit-lease controller:
 * acquire at the first edit intent / before a send, renew every 30s only
 * while the renew conditions hold (stop otherwise), release on leaving a
 * clean file, held-by-other → read-only capability input, expired other-lease
 * + empty read → 「XX 的编辑已中断」, and the UEE-34 degradation trio
 * (not-deployed / feature-disabled / network) that never blocks editing.
 * Plus the pure U3-outcome → capability-matrix mappers.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/use-edit-lease.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

import { createElement } from 'react'
import { useEditLease, leaseInputFromPcEditLeaseResult, leaseInputFromAssetLease, EDIT_LEASE_RENEW_INTERVAL_MS, EDIT_LEASE_INTERACTION_WINDOW_MS } from '../useEditLease'
import type { EditLeaseController, EditLeaseScope } from '../useEditLease'
import { resolveFileEditorPolicy } from '../editability'
import { __resetEditLeaseIdentityForTests, noteHeldLeaseIdentity, isOwnResidualLease } from '../editLeaseIdentity'
import { ManualClock } from './manual-clock'
import type { PcEditLeaseInput, PcEditLeaseResult } from '@polo-ai/shared/protocol'

const { render, cleanup, act } = await import('@testing-library/react')

const SCOPE: EditLeaseScope = {
  workspaceId: 'ws-1',
  productSpaceId: 'ps-1',
  projectId: 'pj-1',
  assetId: 'asset-1',
}

const LEASE = (expiresAt: string, name = '阿珍') => ({
  holderUserId: 'u-other',
  holderDisplayName: name,
  holderDeviceName: 'MacBook',
  acquiredAt: '2026-01-01T00:00:00Z',
  expiresAt,
})

interface LeaseCalls {
  ops: Array<{ op: string; scope?: EditLeaseScope }>
  getAssetIncludeLease: number
  /** The answer per op, consumed in order (last one repeats). */
  answers: PcEditLeaseResult[]
  failNext: boolean
}

function leaseFor(expiresAtMs: number): PcEditLeaseResult {
  return { status: 'held', lease: LEASE(new Date(expiresAtMs).toISOString()) }
}

function installElectronApi(calls: LeaseCalls, options: { assetEditLease?: unknown } = {}) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcEditLease: async (input: PcEditLeaseInput) => {
        calls.ops.push({ op: input.op, scope: input })
        if (calls.failNext) throw new Error('network gone')
        const answer = calls.answers.shift() ?? calls.answers[calls.answers.length - 1]
        if (!answer) throw new Error('no scripted lease answer')
        return answer
      },
      pcGetAsset: async (input: Record<string, unknown>) => {
        if (input.includeEditLease !== true) throw new Error('expected includeEditLease')
        calls.getAssetIncludeLease += 1
        return { asset: { id: input.assetId, ...(options.assetEditLease !== undefined ? { editLease: options.assetEditLease } : {}) } }
      },
    },
  })
}

let captured: EditLeaseController | null = null
let clock: ManualClock
let calls: LeaseCalls

function Probe({ scope, dirty }: { scope: EditLeaseScope | null; dirty?: () => boolean }) {
  captured = useEditLease(scope, {
    hasUnwrittenChanges: dirty ?? (() => false),
  })
  return null
}

async function renderLease(scope: EditLeaseScope | null = SCOPE, options: { dirty?: () => boolean; assetEditLease?: unknown } = {}) {
  await act(async () => {
    render(createElement(Probe, { scope, dirty: options.dirty, key: scope ? scope.assetId : 'none' }))
  })
  await settle()
  return { cleanup }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  clock = new ManualClock()
  const { setEditLeaseClockForTests } = require('../useEditLease') as typeof import('../useEditLease')
  setEditLeaseClockForTests(clock)
  // The residual-identity registry is MODULE-level — it must not leak
  // between tests (an earlier test's record would mask a later test's
  // other-holder marker on the same fixture scope).
  __resetEditLeaseIdentityForTests()
  calls = { ops: [], getAssetIncludeLease: 0, answers: [], failNext: false }
  captured = null
})

afterEach(() => {
  cleanup()
  const { setEditLeaseClockForTests } = require('../useEditLease') as typeof import('../useEditLease')
  setEditLeaseClockForTests(null)
  __resetEditLeaseIdentityForTests()
  captured = null
  return settle()
})

describe('POO-450 U12 useEditLease: acquire / renew / stop / release', () => {
  it('the first direct-edit intent ACQUIRES; held arms the 30s renew loop', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    await renderLease()
    // Mount read rides pcGetAsset includeEditLease (a NON-mutating read).
    expect(calls.getAssetIncludeLease).toBe(1)
    expect(captured?.state.phase).toBe('idle')

    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire'])
    expect(captured?.state.phase).toBe('held')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
    // Renew timer armed exactly once.
    expect(clock.pendingCount()).toBe(1)

    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
    expect(captured?.state.phase).toBe('held')
    expect(clock.pendingCount()).toBe(1)
  })

  it('renews only while a condition holds — the acquire itself counts as one interaction, then 停续 when clean', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')

    // The edit intent happened just now → the first tick renews.
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])

    // Clean + no interaction for 60s+ → the next tick STOPS renewing (the
    // marker expires server-side).
    clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
    expect(captured?.state.phase).toBe('idle')
    expect(clock.pendingCount()).toBe(0)
  })

  it('unwritten changes keep it renewing even with a stale interaction; an interaction alone covers its 60s window', async () => {
    let dirty = false
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    await renderLease(SCOPE, { dirty: () => dirty })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()

    // t=30: inside the acquire's interaction window → renew.
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])

    // t=60 / t=90: interaction stale, but unwritten changes → renew (机制 6).
    dirty = true
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew', 'renew', 'renew'])

    // A fresh interaction covers the window alone…
    dirty = false
    await act(async () => { captured?.noteInteraction() })
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew', 'renew', 'renew', 'renew'])

    // …until the window passes with nothing pending → stop.
    clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew', 'renew', 'renew', 'renew'])
    expect(captured?.state.phase).toBe('idle')
    expect(clock.pendingCount()).toBe(0)
  })

  it('leaving a CLEAN held file releases immediately; a dirty file does NOT', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    const view = await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')

    await act(async () => { view.cleanup() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'release'])

    // Dirty: the marker must survive the departure (the write may still land).
    calls.ops.length = 0
    calls.answers = [leaseFor(300_000)]
    const dirtyView = await renderLease(SCOPE, { dirty: () => true })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    await act(async () => { dirtyView.cleanup() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire'])
  })

  it('a session/local mount (no scope) is dormant — no lease calls at all', async () => {
    installElectronApi(calls)
    await renderLease(null)
    expect(captured?.state.phase).toBe('dormant')
    expect(captured?.leaseInput).toBeNull()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(calls.ops).toEqual([])
    expect(calls.getAssetIncludeLease).toBe(0)
  })
})

describe('POO-450 U12 useEditLease: held-by-other → 只读, expiry → 已中断', () => {
  it('held-by-other names the holder and feeds heldByOther:true into the matrix (direct edit OFF, point-and-say ON)', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [{ status: 'held-by-other', lease: LEASE('2026-01-01T01:00:00Z') }]
    await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('阿珍')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: true })
    const policy = resolveFileEditorPolicy({ format: 'markdown', sizeBytes: 10, writeScope: 'own', lease: captured?.leaseInput ?? null })
    expect(policy.directEdit).toBe(false)
    expect(policy.directEditBlockedReason).toBe('lease-held-by-other')
    expect(policy.pointAndSay).toBe(true)
  })

  it('acquiring after the observed other-lease EXPIRED → held again + 「XX 的编辑已中断」', async () => {
    installElectronApi(calls, { assetEditLease: null })
    // First attempt: 阿珍 holds, marker expires at t=60s.
    calls.answers = [{ status: 'held-by-other', lease: LEASE(new Date(60_000).toISOString()) }]
    await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held-by-other')

    // Past the expiry, the second attempt gains the lease…
    clock.advance(120_000)
    calls.answers = [leaseFor(600_000)]
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    // …and the interrupt message names her.
    expect(captured?.state.interruptedHolderName).toBe('阿珍')
    // Editable again while the message lingers.
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
  })

  it('an empty read BEFORE the other-lease expiry is a normal leave — no 「已中断」', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [{ status: 'held-by-other', lease: LEASE(new Date(600_000).toISOString()) }]
    await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held-by-other')

    // 阿珍 releases before her marker expires; our acquire succeeds with no
    // expired predecessor → no interrupt message.
    calls.answers = [leaseFor(1_200_000)]
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    expect(captured?.state.interruptedHolderName).toBeNull()
  })

  it('the mount read surfaces an ALREADY-held marker as 「正在编辑」 before any intent', async () => {
    installElectronApi(calls, { assetEditLease: LEASE('2026-01-01T09:00:00Z', '小周') })
    await renderLease()
    expect(calls.getAssetIncludeLease).toBe(1)
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('小周')
  })
})

describe('POO-450 U12 useEditLease: degradation (UEE-34) — never blocks', () => {
  it('unavailable/feature-disabled → no 「正在编辑」, editing usable; network keeps the last state', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [{ status: 'unavailable', reason: 'feature-disabled' }]
    await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('unavailable')
    expect(captured?.leaseInput).toEqual({ availability: 'unavailable' })
    const policy = resolveFileEditorPolicy({ format: 'markdown', sizeBytes: 10, writeScope: 'own', lease: captured?.leaseInput ?? null })
    expect(policy.directEdit).toBe(true)

    // A network blip keeps the previous (degraded) state.
    calls.answers = [{ status: 'unavailable', reason: 'network' }]
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('unavailable')

    calls.answers = [{ status: 'forbidden' }]
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('forbidden')
    expect(resolveFileEditorPolicy({ format: 'text', sizeBytes: 10, writeScope: 'own', lease: captured?.leaseInput ?? null }).directEdit).toBe(true)
  })

  it('a transport failure during acquire keeps the last known state and never throws', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.failNext = true
    await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire'])
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
  })
})

describe('POO-450 U12: the U3 outcome → capability-matrix mappers (pure)', () => {
  it('leaseInputFromPcEditLeaseResult maps the six structured outcomes', () => {
    expect(leaseInputFromPcEditLeaseResult({ status: 'held', lease: null }, null)).toEqual({ availability: 'available', heldByOther: false })
    expect(leaseInputFromPcEditLeaseResult({ status: 'held-by-other', lease: LEASE('x') }, null)).toEqual({ availability: 'available', heldByOther: true })
    expect(leaseInputFromPcEditLeaseResult({ status: 'unavailable', reason: 'not-deployed' }, null)).toEqual({ availability: 'unavailable' })
    expect(leaseInputFromPcEditLeaseResult({ status: 'unavailable', reason: 'feature-disabled' }, null)).toEqual({ availability: 'unavailable' })
    // network → 沿用上次状态 (the previous input rides through).
    const previous = { availability: 'available' as const, heldByOther: true }
    expect(leaseInputFromPcEditLeaseResult({ status: 'unavailable', reason: 'network' }, previous)).toEqual(previous)
    expect(leaseInputFromPcEditLeaseResult({ status: 'forbidden' }, previous)).toEqual({ availability: 'unavailable' })
    // release → previous state (the controller drives its own phase).
    expect(leaseInputFromPcEditLeaseResult({ released: true }, previous)).toEqual(previous)
  })

  it('leaseInputFromAssetLease maps the pcGetAsset includeEditLease marker', () => {
    expect(leaseInputFromAssetLease(null, false)).toEqual({ availability: 'available', heldByOther: false })
    expect(leaseInputFromAssetLease(undefined, false)).toEqual({ availability: 'available', heldByOther: false })
    expect(leaseInputFromAssetLease(LEASE('x'), false)).toEqual({ availability: 'available', heldByOther: true })
    // Our own marker is not 「他人正在编辑」.
    expect(leaseInputFromAssetLease(LEASE('x'), true)).toEqual({ availability: 'available', heldByOther: false })
  })
})

describe('POO-450 review P2: 停续后继续输入重新取租约', () => {
  it('an interaction while idle (no focus change) RE-ACQUIRES instead of staying leaseless', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000), leaseFor(300_000)]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    // The acquire counts as one interaction → the first tick renews.
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
    // 停续: no interaction past the window → the renew loop stops, phase idle.
    clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(captured?.state.phase).toBe('idle')
    expect(clock.pendingCount()).toBe(0)

    // The user resumes typing (a focus event already happened long ago) —
    // noteInteraction must re-acquire, or 「一次一个人改」 silently dies.
    calls.answers = [leaseFor(300_000)]
    await act(async () => { captured?.noteInteraction() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew', 'acquire'])
    expect(captured?.state.phase).toBe('held')
    // And the renew loop is armed again.
    clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew', 'acquire', 'renew'])
  })

  it('an interaction while held-but-not-renewing still resumes the renew loop (no double acquire)', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    await act(async () => { captured?.noteInteraction() })
    await settle()
    // No extra acquire while held.
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire'])
  })
})

describe('POO-450 D6 (staging): the recheck lease read feeds the controller', () => {
  it('an observed lease dto on an idle controller lands held-by-other with the holder name (banner state ready)', async () => {
    installElectronApi(calls, { assetEditLease: null })
    await renderLease()
    expect(captured?.state.phase).toBe('idle')

    // The tab recheck's pcGetAsset includeEditLease read saw another user's
    // marker — fed through noteObservedLease (no extra RPC).
    await act(async () => { captured?.noteObservedLease(LEASE(new Date(clock.now() + 300_000).toISOString())) })
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('阿珍')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: true })
    // No RPC was made — the read already happened in the recheck.
    expect(calls.ops).toEqual([])

    // The capability matrix under this input: direct edit closed, 指着说 and
    // capture untouched (the same verdicts the banner rides).
    const policy = resolveFileEditorPolicy({ format: 'markdown', lease: captured?.leaseInput ?? null })
    expect(policy.directEditMode).toBe('none')
    expect(policy.selectionAllowed).toBe(true)
    expect(policy.pointAndSay).toBe(true)
  })

  it('a second observation of the SAME marker does not churn the state; a NEW holder updates it', async () => {
    installElectronApi(calls, { assetEditLease: null })
    await renderLease()
    const dto = LEASE(new Date(clock.now() + 300_000).toISOString())
    await act(async () => { captured?.noteObservedLease(dto) })
    expect(captured?.state.phase).toBe('held-by-other')
    await act(async () => { captured?.noteObservedLease(dto) })
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('阿珍')

    const other = LEASE(new Date(clock.now() + 300_000).toISOString(), '老王')
    await act(async () => { captured?.noteObservedLease(other) })
    expect(captured?.state.holderName).toBe('老王')
  })

  it('an empty observed read returns to idle; while WE hold, an observed marker is ignored', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    await renderLease()
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    // An observed dto while WE hold is OUR marker — not 「他人正在编辑」.
    await act(async () => { captured?.noteObservedLease(LEASE(new Date(clock.now() + 300_000).toISOString())) })
    expect(captured?.state.phase).toBe('held')

    // The first tick (t=30) sits INSIDE the acquire's interaction window —
    // it renews. The ManualClock fires it at job.at, so settle flushes the
    // renew (and its re-armed timer) before the next advance.
    await act(async () => {
      clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])

    // 停续: the next tick fires past the 60s interaction window → idle; an
    // empty observed read then keeps idle (no state churn).
    await act(async () => {
      clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(captured?.state.phase).toBe('idle')
    await act(async () => { captured?.noteObservedLease(null) })
    expect(captured?.state.phase).toBe('idle')
  })

  it('a dormant controller (no scope) ignores observed reads entirely', async () => {
    installElectronApi(calls, { assetEditLease: null })
    await renderLease(null)
    expect(captured?.state.phase).toBe('dormant')
    await act(async () => { captured?.noteObservedLease(LEASE(new Date(clock.now() + 300_000).toISOString())) })
    expect(captured?.state.phase).toBe('dormant')
    expect(captured?.leaseInput).toBeNull()
  })
})

describe('POO-450 review R2 (D6): 自己的残留租约不是「他人正在编辑」', () => {
  const OWN_DTO = LEASE(new Date(300_000).toISOString()) // whatever OUR acquire answered is ours

  /** acquire → first tick renews → 停续 (phase idle, marker alive server-side,
   * NO release op — the whole premise of the residual-lease window). */
  async function driveToStalledIdle(apiOptions: { assetEditLease?: unknown } = { assetEditLease: null }) {
    installElectronApi(calls, apiOptions)
    calls.answers = [leaseFor(300_000)]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    await act(async () => {
      clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
    await act(async () => {
      clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(captured?.state.phase).toBe('idle')
    // 停续 never released — the marker is still ours on the server.
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
  }

  it('停续 → the recheck observes OUR OWN residual marker → stays idle, no 「【自己】正在编辑」 banner', async () => {
    const apiOptions: { assetEditLease?: unknown } = { assetEditLease: null }
    await driveToStalledIdle(apiOptions)

    await act(async () => { captured?.noteObservedLease(OWN_DTO) })
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.state.holderName).toBeNull()
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })

    // The same answer via the controller's own refresh() read path.
    apiOptions.assetEditLease = OWN_DTO
    await act(async () => { captured?.refresh() })
    await settle()
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.state.holderName).toBeNull()

    // And the ignored read planted nothing into the interrupt machinery: the
    // user resuming to type re-acquires cleanly (the marker is still ours
    // within its TTL) with no 「【自己】的编辑已中断」.
    calls.answers = [leaseFor(900_000)]
    await act(async () => { captured?.noteInteraction() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    expect(captured?.state.interruptedHolderName).toBeNull()
  })

  it('停续 → the recheck observes ANOTHER user\'s marker → normal held-by-other banner (identity never masks others)', async () => {
    await driveToStalledIdle()

    const other = { ...LEASE(new Date(clock.now() + 300_000).toISOString()), holderUserId: 'u-someone-else', holderDisplayName: '老王' }
    await act(async () => { captured?.noteObservedLease(other) })
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('老王')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: true })
    const policy = resolveFileEditorPolicy({ format: 'markdown', lease: captured?.leaseInput ?? null })
    expect(policy.directEditMode).toBe('none')
  })

  it('the refresh() path surfaces another user\'s marker on an idle controller exactly as before (mount-time read unchanged)', async () => {
    installElectronApi(calls, { assetEditLease: LEASE('2026-01-01T09:00:00Z', '小周') })
    await renderLease()
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('小周')
  })
})

describe('POO-450 review R3 (D6): 租约身份跨重挂载存活——切页签回来不误判自己', () => {
  /** The dto the server answered OUR acquire/renew with — the marker that
   * stays live server-side for the TTL after 停续 (the whole premise of the
   * residual-lease window: no release op was ever sent). */
  const OWN_ACQUIRED_AT = '2026-01-01T00:00:00Z'
  const ownLease = (expiresAt: string, acquiredAt = OWN_ACQUIRED_AT, name = '我自己') => ({
    holderUserId: 'u-other', // whatever the acquire answer said WE are
    holderDisplayName: name,
    holderDeviceName: '这台 Mac',
    acquiredAt,
    expiresAt,
  })

  /** acquire → first tick renews (the marker's expiresAt moves) → 停续
   * (phase idle, renew loop stopped, NO release). */
  async function driveToStalledIdle(dirty = false): Promise<void> {
    calls.answers = [leaseFor(300_000), leaseFor(330_000)]
    await renderLease(SCOPE, { dirty: () => dirty })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    await act(async () => {
      clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
    await act(async () => {
      clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(captured?.state.phase).toBe('idle')
  }

  it('a) 停续 → 切页签卸载（无 release）→ 重挂载读回自己的残留标记 → 保持 idle 不出横幅，交互自愈保留', async () => {
    installElectronApi(calls, { assetEditLease: null })
    await driveToStalledIdle()
    // Tab switch: the editor host unmounts while idle → the cleanup does NOT
    // release; the RENEWED marker stays valid server-side until t=330s.
    await act(async () => { cleanup() })
    await settle()
    expect(calls.ops).not.toContain('release')

    // Tab switch back: a NEW controller instance; the server answers OUR
    // residual marker (the renewed expiresAt).
    installElectronApi(calls, { assetEditLease: ownLease(new Date(330_000).toISOString()) })
    await renderLease(SCOPE, { dirty: () => false })
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.state.holderName).toBeNull()
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
    const policy = resolveFileEditorPolicy({ format: 'markdown', lease: captured?.leaseInput ?? null })
    expect(policy.directEditMode).not.toBe('none')

    // The recheck's observed read of the same marker is ignored too.
    await act(async () => { captured?.noteObservedLease(ownLease(new Date(330_000).toISOString())) })
    expect(captured?.state.phase).toBe('idle')

    // Nothing landed in the interrupt machinery: resuming to type re-acquires
    // cleanly with no 「【自己】的编辑已中断」.
    calls.answers = [leaseFor(900_000)]
    await act(async () => { captured?.noteInteraction() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    expect(captured?.state.interruptedHolderName).toBeNull()
  })

  it('b) 非干净卸载（held + dirty 离开，无 release）→ 重挂载读回自己的标记 → idle', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    const view = await renderLease(SCOPE, { dirty: () => true })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    // A dirty departure keeps the marker (the write may still land) — no
    // release op, phase held at unmount.
    await act(async () => { view.cleanup() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire'])

    installElectronApi(calls, { assetEditLease: ownLease(new Date(300_000).toISOString()) })
    await renderLease(SCOPE, { dirty: () => false })
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.state.holderName).toBeNull()
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
  })

  it('c) 续期应答丢失（服务端已续但应答在途丢失）→ 读回带 EXTENDED expiresAt 的标记 → 仍忽略', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000)]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    // The renew request REACHED the server (expiresAt extended server-side)
    // but the ANSWER was lost — our record still carries the acquire's
    // expiresAt. Identity must not compare expiresAt.
    calls.failNext = true
    await act(async () => {
      clock.advance(EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'renew'])
    expect(captured?.state.phase).toBe('held') // network → keep the last state
    calls.failNext = false
    await act(async () => {
      clock.advance(EDIT_LEASE_INTERACTION_WINDOW_MS + EDIT_LEASE_RENEW_INTERVAL_MS)
      await settle()
    })
    expect(captured?.state.phase).toBe('idle')
    // The read-back marker carries the EXTENDED expiry with the SAME
    // holderUserId + acquiredAt — our own residual lease, not 「他人」.
    await act(async () => { captured?.noteObservedLease(ownLease(new Date(360_000).toISOString())) })
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.state.holderName).toBeNull()
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
  })

  it('d) 同账号另一实例标记（holderUserId 相同、acquiredAt 不同）→ 正常横幅（身份放宽不得遮蔽真实他持）', async () => {
    installElectronApi(calls, { assetEditLease: null })
    await driveToStalledIdle()
    // Another instance of the SAME account took the lease: a fresh acquire
    // always carries a NEW acquiredAt — a genuine other-lease even though
    // holderUserId matches ours.
    await act(async () => {
      captured?.noteObservedLease(ownLease(new Date(clock.now() + 300_000).toISOString(), '2026-02-02T00:00:00Z'))
    })
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('我自己')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: true })
    const policy = resolveFileEditorPolicy({ format: 'markdown', lease: captured?.leaseInput ?? null })
    expect(policy.directEditMode).toBe('none')
  })

  it('e) 重挂载后读回「他人」标记 → 照常出横幅（修复不得遮蔽他人）', async () => {
    installElectronApi(calls, { assetEditLease: null })
    await driveToStalledIdle()
    await act(async () => { cleanup() })
    await settle()
    // A colleague holds the lease now.
    installElectronApi(calls, {
      assetEditLease: { ...LEASE(new Date(clock.now() + 300_000).toISOString()), holderUserId: 'u-someone-else', holderDisplayName: '老王' },
    })
    await renderLease(SCOPE, { dirty: () => false })
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('老王')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: true })
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 review R4 G3: release 的网络失败形态不清身份                  */
/* ------------------------------------------------------------------ */

describe('POO-450 review R4 G3: release 网络失败形态保留残留身份', () => {
  /** The dto shape OUR acquire answered with — the residual marker that
   * stays live server-side for its TTL when a release never settled. */
  const OWN_ACQUIRED = LEASE(new Date(300_000).toISOString())

  it('release 应答 {status:"unavailable",reason:"network"}（生产降级形态，从不 throw）→ 身份保留 → 重挂载读回自己标记保持 idle 且可自愈', async () => {
    installElectronApi(calls, { assetEditLease: null })
    // The acquire answers held; the release's transport loss rides the
    // service's downgrade map as an unavailable/network RESOLUTION.
    calls.answers = [leaseFor(300_000), { status: 'unavailable', reason: 'network' }]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    // Clean leave → release fires; the answer says nothing about the marker.
    await act(async () => { cleanup() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'release'])

    // Remount (tab switch back): the server still answers OUR marker — the
    // surviving identity must mask it (no D6 自锁 with our own name).
    installElectronApi(calls, { assetEditLease: OWN_ACQUIRED })
    await renderLease(SCOPE, { dirty: () => false })
    expect(captured?.state.phase).toBe('idle')
    expect(captured?.state.holderName).toBeNull()
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: false })
    // The self-healing path survives: resuming to type re-acquires cleanly.
    calls.answers = [leaseFor(900_000)]
    await act(async () => { captured?.noteInteraction() })
    await settle()
    expect(captured?.state.phase).toBe('held')
    expect(captured?.state.interruptedHolderName).toBeNull()
  })

  it('对照: 确认 release {released:true} → 身份清除，重挂载读回 dto 照常出「正在编辑」横幅', async () => {
    installElectronApi(calls, { assetEditLease: null })
    calls.answers = [leaseFor(300_000), { released: true }]
    await renderLease(SCOPE, { dirty: () => false })
    await act(async () => { captured?.requestForDirectEdit() })
    await settle()
    await act(async () => { cleanup() })
    await settle()
    expect(calls.ops.map((o) => o.op)).toEqual(['acquire', 'release'])
    // The marker is gone server-side — a read-back dto is a genuine other
    // lease again (the banner must not be masked by a stale identity).
    installElectronApi(calls, { assetEditLease: OWN_ACQUIRED })
    await renderLease(SCOPE, { dirty: () => false })
    expect(captured?.state.phase).toBe('held-by-other')
    expect(captured?.state.holderName).toBe('阿珍')
    expect(captured?.leaseInput).toEqual({ availability: 'available', heldByOther: true })
  })
})

/* ------------------------------------------------------------------ */
/* POO-450 review R4 G5: 身份表 FIFO 封顶（对齐 LAST_RECHECK_ENTRIES_MAX） */
/* ------------------------------------------------------------------ */

describe('POO-450 review R4 G5: editLeaseIdentity 封顶 200', () => {
  const key = (n: number) => `ws:sp:pj:asset-${n}`
  const dto = (acquiredAt: string) => ({ holderUserId: 'u-me', acquiredAt })

  it('第 201 条记录逐出最久未刷新的 scope；续期刷新位置后不被逐出', () => {
    __resetEditLeaseIdentityForTests()
    for (let i = 0; i < 200; i++) noteHeldLeaseIdentity(key(i), dto(`t${i}`))
    // Full table: the oldest record still answers.
    expect(isOwnResidualLease(key(0), dto('t0'))).toBe(true)
    // The 201st record evicts asset-0 (longest idle).
    noteHeldLeaseIdentity(key(201), dto('t201'))
    expect(isOwnResidualLease(key(0), dto('t0'))).toBe(false)
    expect(isOwnResidualLease(key(201), dto('t201'))).toBe(true)
    // A renew REFRESHES the record's position (delete+set) — asset-1 survives.
    noteHeldLeaseIdentity(key(1), dto('t1-renewed'))
    noteHeldLeaseIdentity(key(202), dto('t202'))
    expect(isOwnResidualLease(key(1), dto('t1-renewed'))).toBe(true)
    // asset-2 is now the longest-idle and took the eviction instead.
    expect(isOwnResidualLease(key(2), dto('t2'))).toBe(false)
    expect(isOwnResidualLease(key(202), dto('t202'))).toBe(true)
  })
})
