/**
 * POO-450 (U12, mechanism 6) — the renderer edit-lease controller.
 *
 * The lease is acquired at the first DIRECT-edit intent (MD/text focus) or
 * right before a point-and-say send; renewed every 30s WHILE the renew
 * conditions hold (unwritten changes / upload pending / assistant edit in
 * flight / interaction within the last 60s — otherwise renewing STOPS and the
 * server-side marker expires on its own, ~5 minutes); released immediately on
 * leaving a clean file. `held-by-other` closes direct edit (the capability
 * matrix) and names the holder for the header 「XX 正在编辑」 — there is no
 * 「请她让我改」 button and never a blocking banner. When a previously seen
 * other-lease is read as EMPTY after its `expiresAt` passed, the surface may
 * edit again and `interruptedHolderName` says 「XX 的编辑已中断」; an empty
 * read BEFORE the expiry is a normal leave (no message). A degraded backend
 * (unavailable/forbidden) NEVER blocks editing (UEE-34) — unavailable keeps
 * the last known state across network blips.
 *
 * The `pc:editLease` service answers STRUCTURED outcomes (U3, interface E):
 * acquire/renew → held | held-by-other | unavailable(reason) | forbidden;
 * release → { released }. Every RPC failure path degrades to
 * `unavailable/network` — the controller is allowed to fail silently.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PcEditLeaseDto, PcEditLeaseInput, PcEditLeaseResult } from '@polo-ai/shared/protocol'
import type { FileEditorLeaseInput } from './editability'
import * as leaseIdentity from './editLeaseIdentity'

/** Renew cadence while we hold the lease (mechanism 6: 编辑中每 30 秒续期). */
export const EDIT_LEASE_RENEW_INTERVAL_MS = 30_000
/** Interactions newer than this keep the lease renewing (机制 6: 最近 60s 内有交互). */
export const EDIT_LEASE_INTERACTION_WINDOW_MS = 60_000

/** The pc asset scope every lease op carries (U3 wire input). */
export interface EditLeaseScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
  assetId: string
}

/** Renew-condition probes — the host (useFileEditor) wires them from the
 * registry; defaults keep the lease renewing only on interaction. */
export interface EditLeaseRenewInputs {
  /** 编辑器当前内容 ≠ 最近成功写回内容. */
  hasUnwrittenChanges: () => boolean
  /** 项目文件上传未完成 (U13 wires the journal/pending upload). */
  uploadPending: () => boolean
  /** 助手改动在途 (a tool write claimed on this file / pending instruction). */
  assistantEditInFlight: () => boolean
}

/** Lease phases the header/status renders from. `dormant` = the surface has
 * no project identity (session/local files) — the lease layer is not wired. */
export type EditLeasePhase =
  | 'dormant'
  | 'idle'
  | 'held'
  | 'held-by-other'
  | 'unavailable'
  | 'forbidden'

export interface EditLeaseState {
  phase: EditLeasePhase
  /** Holder display name for 「XX 正在编辑」 (null when the 409 annex was
   * missing — the header shows the generic copy). */
  holderName: string | null
  holderDeviceName: string | null
  /** Epoch ms our current lease expires at (while `held`). */
  expiresAt: number | null
  /** 「XX 的编辑已中断」 — the observed other-lease whose expiry passed
   * before this read/acquire found nothing. Independent of `phase` (the
   * surface edits again while the message still shows); cleared by a normal
   * empty read, a new held-by-other observation, or unmount. */
  interruptedHolderName: string | null
}

export const IDLE_LEASE_STATE: EditLeaseState = {
  phase: 'idle', holderName: null, holderDeviceName: null, expiresAt: null, interruptedHolderName: null,
}
const DORMANT_LEASE_STATE: EditLeaseState = { ...IDLE_LEASE_STATE, phase: 'dormant' }

/* ------------------------------------------------------------------ */
/* Clock seam (renew timer + expiry comparisons must be testable)      */
/* ------------------------------------------------------------------ */

export interface EditLeaseClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
}

const defaultClock: EditLeaseClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
}

let clock: EditLeaseClock = defaultClock

/** Tests install a ManualClock (file-editor/__tests__/manual-clock.ts). */
export function setEditLeaseClockForTests(next: EditLeaseClock | null): void {
  clock = next ?? defaultClock
}

/* ------------------------------------------------------------------ */
/* U3 outcome → capability-matrix lease input (pure)                   */
/* ------------------------------------------------------------------ */

/**
 * Align the U3 structured outcome with the matrix's `FileEditorLeaseInput`.
 * `held`/`held-by-other` are the two live verdicts; `unavailable` (and
 * `forbidden` — a definite cannot) degrade open (UEE-34); a network blip
 * keeps the PREVIOUS state (沿用上次状态, 下个周期重试).
 */
export function leaseInputFromPcEditLeaseResult(
  result: PcEditLeaseResult,
  previous: FileEditorLeaseInput | null,
): FileEditorLeaseInput {
  // The wire result is a PLAIN union (z.union) — `release` has no `status`
  // key, so the membership guard comes before any discriminant switch.
  if (!('status' in result)) {
    // release — the caller drives its own phase; nothing to gate on.
    return previous ?? { availability: 'unknown' }
  }
  switch (result.status) {
    case 'held':
      return { availability: 'available', heldByOther: false }
    case 'held-by-other':
      return { availability: 'available', heldByOther: true }
    case 'unavailable':
      return result.reason === 'network' && previous
        ? previous
        : { availability: 'unavailable' }
    case 'forbidden':
      return { availability: 'unavailable' }
  }
}

/**
 * Mount/refresh reads ride `pcGetAsset includeEditLease` (a NON-mutating
 * read — acquire would take the lease). `weHold` is the controller's own
 * phase knowledge: a marker that is ours is not 「他人正在编辑」.
 */
export function leaseInputFromAssetLease(dto: PcEditLeaseDto | null | undefined, weHold: boolean): FileEditorLeaseInput {
  if (!dto) return { availability: 'available', heldByOther: false }
  return { availability: 'available', heldByOther: !weHold }
}

function holderNameOf(dto: PcEditLeaseDto | null): string | null {
  return dto?.holderDisplayName ?? null
}

/* ------------------------------------------------------------------ */
/* The electronAPI bridge (typed narrow)                               */
/* ------------------------------------------------------------------ */

interface EditLeaseBridge {
  pcEditLease(input: PcEditLeaseInput): Promise<PcEditLeaseResult>
  pcGetAsset(input: { workspaceId: string; productSpaceId: string; projectId: string; assetId: string; includeEditLease?: true }): Promise<{ asset?: { editLease?: PcEditLeaseDto | null } }>
}

function leaseBridge(): EditLeaseBridge | null {
  const api = (window as unknown as { electronAPI?: unknown }).electronAPI as
    | (Partial<EditLeaseBridge> & Record<string, unknown>)
    | undefined
  if (!api || typeof api.pcEditLease !== 'function') return null
  return api as EditLeaseBridge
}

/* ------------------------------------------------------------------ */
/* The controller hook                                                 */
/* ------------------------------------------------------------------ */

export interface EditLeaseController {
  state: EditLeaseState
  /** The capability-matrix input for THIS state (null while dormant). */
  leaseInput: FileEditorLeaseInput | null
  /** 首次直接改意图 (MD/text focus) — acquire unless already held. */
  requestForDirectEdit(): void
  /** 发出指着说 (sendInstruction 前) — acquire unless already held. */
  requestForInstruction(): void
  /** 编辑交互 (focus/typing) — keeps the lease renewing for the window. */
  noteInteraction(): void
  /** Non-mutating re-read via pcGetAsset includeEditLease (mount/周期复核). */
  refresh(): void
  /** D6: feed the tab recheck's OWN pcGetAsset includeEditLease read into
   * this controller (the ONE lease state source). The controller's mount
   * refresh answers the same call once; the recheck re-reads every 60s while
   * the tab lives — without this channel a lease acquired AFTER the mount
   * would never reach the banner/capability inputs until an edit intent. */
  noteObservedLease(dto: PcEditLeaseDto | null | undefined): void
}

export function useEditLease(scope: EditLeaseScope | null, renewInputs?: Partial<EditLeaseRenewInputs>): EditLeaseController {
  // The scope identity string keys the effect; object identity churns.
  const scopeKey = scope ? `${scope.workspaceId}:${scope.productSpaceId}:${scope.projectId}:${scope.assetId}` : null
  const hasUnwrittenChanges = renewInputs?.hasUnwrittenChanges ?? (() => false)
  const uploadPending = renewInputs?.uploadPending ?? (() => false)
  const assistantEditInFlight = renewInputs?.assistantEditInFlight ?? (() => false)

  const [state, setState] = useState<EditLeaseState>(scope ? IDLE_LEASE_STATE : DORMANT_LEASE_STATE)
  const stateRef = useRef(state)
  stateRef.current = state

  // -Infinity = never interacted (a finite timestamp is always newer; works
  // with any clock including a manual test clock starting at 0).
  const lastInteractionAtRef = useRef(Number.NEGATIVE_INFINITY)
  // The last OTHER-lease we saw (held-by-other): its expiry decides
  // 「已中断」 (past expiry + empty read) vs 「正常离开」 (empty read before).
  const lastSeenOtherRef = useRef<{ holderName: string | null; expiresAt: number } | null>(null)
  // R3 review fix (D6): the identity of the last lease WE held lives in the
  // MODULE-level registry (editLeaseIdentity.ts), keyed by scopeKey. A
  // per-instance ref died with the tab switch that unmounted the controller
  // — the remounted controller then read its own residual marker (停续 left
  // it valid server-side for the TTL) as held-by-other WITH OUR OWN NAME,
  // and the read-only surface could not focus to re-acquire and self-heal.
  // The module record survives every remount; holderDisplayName /
  // holderDeviceName resolve at read time and never participate.
  const renewTimerRef = useRef<unknown>(null)
  const aliveRef = useRef(true)
  const inFlightOpRef = useRef(false)

  const renewInputsRef = useRef({ hasUnwrittenChanges, uploadPending, assistantEditInFlight })
  renewInputsRef.current = { hasUnwrittenChanges, uploadPending, assistantEditInFlight }

  const scopeRef = useRef<EditLeaseScope | null>(scope)
  scopeRef.current = scope

  const stopRenewTimer = useCallback(() => {
    if (renewTimerRef.current !== null) {
      clock.clearTimeout(renewTimerRef.current)
      renewTimerRef.current = null
    }
  }, [])

  /** D6 review fix: does this observed dto carry OUR OWN residual marker?
   * Matching reads are ignored — the surface stays idle, no banner, and
   * nothing lands in lastSeenOtherRef (a later self-acquire must not read as
   * 「自己的编辑已中断」). The identity lives in the module-level registry
   * (per scopeKey) so it survives the tab-switch remount. */
  const isOwnResidualLease = useCallback((dto: PcEditLeaseDto | null | undefined): boolean => {
    return leaseIdentity.isOwnResidualLease(leaseIdentity.scopeKeyOf(scopeRef.current), dto)
  }, [])

  const scheduleRenew = useCallback(() => {
    stopRenewTimer()
    renewTimerRef.current = clock.setTimeout(() => { void renewTick() }, EDIT_LEASE_RENEW_INTERVAL_MS)
    // renewTick is declared below; the hoisted function reference keeps this
    // callback stable.
  }, [stopRenewTimer])

  /** One renew tick: while `held`, evaluate the mechanism-6 conditions —
   * renew when any holds, STOP renewing when none does (the marker then
   * expires server-side; the next edit intent re-acquires). */
  const renewTick = useCallback(async () => {
    renewTimerRef.current = null
    if (!aliveRef.current || stateRef.current.phase !== 'held') return
    const inputs = renewInputsRef.current
    const interactedRecently = clock.now() - lastInteractionAtRef.current < EDIT_LEASE_INTERACTION_WINDOW_MS
    const shouldRenew = inputs.hasUnwrittenChanges()
      || inputs.uploadPending()
      || inputs.assistantEditInFlight()
      || interactedRecently
    if (!shouldRenew) {
      // 停续 — we no longer act as the holder; the marker expires on its own.
      setState((prev) => ({ ...IDLE_LEASE_STATE, interruptedHolderName: prev.interruptedHolderName }))
      return
    }
    const currentScope = scopeRef.current
    const api = leaseBridge()
    if (!currentScope || !api || inFlightOpRef.current) return
    inFlightOpRef.current = true
    try {
      const result = await api.pcEditLease({ ...currentScope, op: 'renew' })
      if (!aliveRef.current) return
      // A plain union — release carries no `status` and cannot answer a renew.
      if (!('status' in result)) return
      switch (result.status) {
        case 'held': {
          // Still ours — refresh the module-level residual identity from the
          // live answer (any controller instance must recognize it later).
          const scopeKey = leaseIdentity.scopeKeyOf(currentScope)
          if (scopeKey && result.lease) {
            leaseIdentity.noteHeldLeaseIdentity(scopeKey, {
              holderUserId: result.lease.holderUserId,
              acquiredAt: result.lease.acquiredAt,
            })
          }
          setState((prev) => ({
            ...prev,
            phase: 'held',
            holderName: null,
            holderDeviceName: null,
            expiresAt: result.lease ? Date.parse(result.lease.expiresAt) : null,
          }))
          scheduleRenew()
          return
        }
        case 'held-by-other': {
          // We lost the lease mid-renew — someone else holds it now; our
          // residual identity is definitely gone.
          {
            const scopeKey = leaseIdentity.scopeKeyOf(currentScope)
            if (scopeKey) leaseIdentity.clearHeldLeaseIdentity(scopeKey)
          }
          lastSeenOtherRef.current = result.lease
            ? { holderName: holderNameOf(result.lease), expiresAt: Date.parse(result.lease.expiresAt) }
            : null
          setState({
            phase: 'held-by-other',
            holderName: holderNameOf(result.lease),
            holderDeviceName: result.lease?.holderDeviceName ?? null,
            expiresAt: result.lease ? Date.parse(result.lease.expiresAt) : null,
            interruptedHolderName: null,
          })
          return
        }
        case 'unavailable': {
          if (result.reason === 'network') {
            // 沿用上次状态, retry on the next tick (UEE-34: never blocks).
            scheduleRenew()
          } else {
            // The feature left the backend — degrade open.
            setState((prev) => ({ ...IDLE_LEASE_STATE, phase: 'unavailable', interruptedHolderName: prev.interruptedHolderName }))
          }
          return
        }
        case 'forbidden':
          setState((prev) => ({ ...IDLE_LEASE_STATE, phase: 'forbidden', interruptedHolderName: prev.interruptedHolderName }))
      }
    } catch {
      // Transport loss → keep the last state, retry on the next tick.
      if (aliveRef.current && stateRef.current.phase === 'held') scheduleRenew()
    } finally {
      inFlightOpRef.current = false
    }
  }, [scheduleRenew])

  /** acquire unless already held / dormant; every answer is best-effort.
   * Gaining the lease ends an observed other-lease — expiry decides whether
   * that reads as 「已中断」 (past expiry) or a normal leave (before it). */
  const acquire = useCallback(async () => {
    const currentScope = scopeRef.current
    if (!currentScope) return
    if (stateRef.current.phase === 'held' || inFlightOpRef.current) return
    const api = leaseBridge()
    if (!api) return
    // An edit intent IS an interaction — it keeps the lease renewing for the
    // window even before the editor reports content.
    lastInteractionAtRef.current = clock.now()
    inFlightOpRef.current = true
    try {
      const result = await api.pcEditLease({ ...currentScope, op: 'acquire' })
      if (!aliveRef.current) return
      // A plain union — release cannot answer an acquire.
      if (!('status' in result)) return
      switch (result.status) {
        case 'held': {
          const seen = lastSeenOtherRef.current
          const interrupted = seen !== null && clock.now() > seen.expiresAt
          lastSeenOtherRef.current = null
          // (Re)acquired — record the lease identity in the module-level
          // registry (D6 review fix): while 停续 leaves our marker valid
          // server-side, ANY controller instance (including a remounted one)
          // must recognize recheck reads of it as our own, not 「他人正在编辑」.
          const scopeKey = leaseIdentity.scopeKeyOf(currentScope)
          if (scopeKey && result.lease) {
            leaseIdentity.noteHeldLeaseIdentity(scopeKey, {
              holderUserId: result.lease.holderUserId,
              acquiredAt: result.lease.acquiredAt,
            })
          }
          setState({
            phase: 'held',
            holderName: null,
            holderDeviceName: null,
            expiresAt: result.lease ? Date.parse(result.lease.expiresAt) : null,
            // A decisive (re)acquire: an expired predecessor names the interrupt
            // message; any fresh acquire without one clears a stale message.
            interruptedHolderName: interrupted ? seen?.holderName ?? null : null,
          })
          scheduleRenew()
          return
        }
        case 'held-by-other': {
          // The server affirms someone else holds it now — our residual
          // identity is gone.
          {
            const scopeKey = leaseIdentity.scopeKeyOf(currentScope)
            if (scopeKey) leaseIdentity.clearHeldLeaseIdentity(scopeKey)
          }
          lastSeenOtherRef.current = result.lease
            ? { holderName: holderNameOf(result.lease), expiresAt: Date.parse(result.lease.expiresAt) }
            : null
          setState({
            phase: 'held-by-other',
            holderName: holderNameOf(result.lease),
            holderDeviceName: result.lease?.holderDeviceName ?? null,
            expiresAt: result.lease ? Date.parse(result.lease.expiresAt) : null,
            interruptedHolderName: null,
          })
          return
        }
        case 'unavailable': {
          if (result.reason !== 'network') {
            // not-deployed / feature-disabled — degrade open (UEE-34).
            setState((prev) => ({ ...IDLE_LEASE_STATE, phase: 'unavailable', interruptedHolderName: prev.interruptedHolderName }))
          }
          // network → 沿用上次状态 (the next intent retries).
          return
        }
        case 'forbidden':
          setState((prev) => ({ ...IDLE_LEASE_STATE, phase: 'forbidden', interruptedHolderName: prev.interruptedHolderName }))
      }
    } catch {
      // Transport loss: keep the last known state (UEE-34).
    } finally {
      inFlightOpRef.current = false
    }
  }, [scheduleRenew])

  const release = useCallback(async () => {
    stopRenewTimer()
    const currentScope = scopeRef.current
    const api = leaseBridge()
    if (!currentScope || !api) return
    try {
      const result = await api.pcEditLease({ ...currentScope, op: 'release' })
      // R4 G3 (H3): only a SETTLED release answer clears the residual
      // identity. The production failure shape RESOLVES as
      // { status: 'unavailable', reason: 'network' } — the pc service's
      // downgrade map rides the return value and never throws for a
      // transport loss — and the marker may still be alive server-side, so
      // a remount must still recognize it as ours (it expires on its own).
      // A release-shaped answer settles the marker either way:
      // released:true means gone; released:false means someone else took it
      // (pc_edit_lease_held) — both leave nothing of ours to recognize.
      if ('status' in result) return
      const scopeKey = leaseIdentity.scopeKeyOf(currentScope)
      if (scopeKey) leaseIdentity.clearHeldLeaseIdentity(scopeKey)
    } catch {
      // A LOST release (transport throw) keeps the record: the marker may
      // still be alive, and a remount must still recognize it (it expires
      // on its own either way).
    }
  }, [stopRenewTimer])

  // Mount/refresh: the non-mutating lease read via pcGetAsset includeEditLease
  // gives the header its initial 「XX 正在编辑」 before any edit intent.
  const refresh = useCallback(() => {
    const currentScope = scopeRef.current
    if (!currentScope) return
    const api = leaseBridge()
    if (!api) return
    void (async () => {
      try {
        const detail = await api.pcGetAsset({ ...currentScope, includeEditLease: true })
        if (!aliveRef.current) return
        const dto = detail?.asset?.editLease ?? null
        if (dto && stateRef.current.phase !== 'held') {
          // D6 review fix: our own residual marker (停续 left it valid for its
          // TTL) — not 「他人正在编辑」; stay idle and record nothing.
          if (isOwnResidualLease(dto)) return
          lastSeenOtherRef.current = { holderName: holderNameOf(dto), expiresAt: Date.parse(dto.expiresAt) }
          setState({
            phase: 'held-by-other',
            holderName: holderNameOf(dto),
            holderDeviceName: dto.holderDeviceName ?? null,
            expiresAt: Date.parse(dto.expiresAt),
            interruptedHolderName: null,
          })
        } else if (!dto && stateRef.current.phase !== 'held') {
          // Empty read: an observed lease gone before its expiry = normal
          // leave (no 「已中断」); gone after = already surfaced by acquire.
          lastSeenOtherRef.current = null
          setState((prev) => ({ ...IDLE_LEASE_STATE, interruptedHolderName: prev.interruptedHolderName }))
        }
      } catch {
        // Degraded read → keep the last state (UEE-34).
      }
    })()
  }, [isOwnResidualLease])

  useEffect(() => {
    aliveRef.current = true
    if (!scope) {
      setState(DORMANT_LEASE_STATE)
      return
    }
    setState(IDLE_LEASE_STATE)
    // R3 (D6): no per-instance identity reset here — the residual-identity
    // registry is module-level and keyed by scopeKey, so a REMOUNT of the
    // same scope must keep its record (that is the whole fix); another
    // scope's record is never consulted.
    refresh()
    return () => {
      aliveRef.current = false
      stopRenewTimer()
      lastSeenOtherRef.current = null
      // 离开文件且干净 → 立即释放; dirty / pending upload / assistant write
      // keep the marker until the write settles (it expires otherwise).
      const clean = !renewInputsRef.current.hasUnwrittenChanges()
        && !renewInputsRef.current.uploadPending()
        && !renewInputsRef.current.assistantEditInFlight()
      if (clean && stateRef.current.phase === 'held') void release()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey])

  const requestForDirectEdit = useCallback(() => { void acquire() }, [acquire])
  const requestForInstruction = useCallback(() => { void acquire() }, [acquire])
  const noteInteraction = useCallback(() => {
    lastInteractionAtRef.current = clock.now()
    // An interaction while held-but-not-renewing resumes the renew loop.
    if (stateRef.current.phase === 'held') {
      if (renewTimerRef.current === null) scheduleRenew()
      return
    }
    // P2 (停续恢复): renewing STOPPED when the interactions ran out (phase
    // back to idle) — the user resuming to type WITHOUT a focus change (the
    // marker just expired) must RE-ACQUIRE, or 「一次一个人改」 silently dies
    // and only the CAS guard remains. held-by-other / unavailable / forbidden
    // keep their verdicts (the acquire itself re-decides on explicit intents).
    if (stateRef.current.phase === 'idle') void acquire()
  }, [scheduleRenew, acquire])

  // D6: the tab recheck's observed lease read — refresh()'s dto semantics,
  // minus the RPC (the recheck already made the read; this only adopts its
  // answer). While WE hold the lease an observed marker is ours, not 「他人」;
  // while dormant there is no lease layer to feed.
  const noteObservedLease = useCallback((dto: PcEditLeaseDto | null | undefined) => {
    const current = stateRef.current
    if (current.phase === 'held' || current.phase === 'dormant') return
    if (dto) {
      // D6 review fix: a dto matching our own residual marker (停续 left it
      // valid server-side for its TTL) is not 「他人正在编辑」 — ignore it and
      // stay idle (noteInteraction keeps its self-healing acquire path).
      if (isOwnResidualLease(dto)) return
      const holderName = holderNameOf(dto)
      const expiresAt = Date.parse(dto.expiresAt)
      lastSeenOtherRef.current = { holderName, expiresAt }
      if (current.phase === 'held-by-other' && current.holderName === holderName && current.expiresAt === expiresAt) return
      setState({
        phase: 'held-by-other',
        holderName,
        holderDeviceName: dto.holderDeviceName ?? null,
        expiresAt,
        interruptedHolderName: null,
      })
      return
    }
    // Empty read while not held: the observed lease is gone — a normal leave
    // (the 「已中断」 message, if any, survives the phase reset).
    lastSeenOtherRef.current = null
    if (current.phase === 'idle' && current.holderName === null && current.expiresAt === null) return
    setState((prev) => ({ ...IDLE_LEASE_STATE, interruptedHolderName: prev.interruptedHolderName }))
  }, [isOwnResidualLease])

  const leaseInput = useMemo<FileEditorLeaseInput | null>(() => {
    if (state.phase === 'dormant') return null
    if (state.phase === 'held-by-other') return { availability: 'available', heldByOther: true }
    if (state.phase === 'held' || state.phase === 'idle') {
      return { availability: 'available', heldByOther: false }
    }
    return { availability: 'unavailable' }
  }, [state.phase])

  return { state, leaseInput, requestForDirectEdit, requestForInstruction, noteInteraction, refresh, noteObservedLease }
}
