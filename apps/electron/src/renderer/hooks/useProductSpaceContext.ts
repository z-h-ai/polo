import { useCallback, useMemo, useRef, useState } from 'react'
import type { WorkbenchWindowContext } from '@polo-ai/shared/protocol'
import type {
  ExecutionSummary,
  ProductSpaceSummary,
} from '@polo-ai/shared/product-spaces'
import { invalidateLegacyOrganizationState } from '@polo-ai/shared/product-spaces'
import {
  clearStoredActiveProductSpaceId,
  clearVerifiedProductSpaceContext,
  createProductSpaceContextKey,
  getProductSpaceContextStorage,
  getStoredActiveProductSpaceId,
  readLegacyCleanupLedger,
  setStoredActiveProductSpaceId,
  setVerifiedProductSpaceContext,
  writeLegacyCleanupLedger,
} from '@/lib/product-space-storage'

export type ProductSpaceFlowState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'contract-blocked'
  | 'error'

export type SpaceSwitchPhase =
  | 'confirm'
  | 'stopping'
  | 'stop-failed'
  | 'target-loading'
  | 'target-failed'
  | 'target-access-lost'

export interface PendingSpaceSwitch {
  targetId: string
  phase: SpaceSwitchPhase
  /** Executions captured when the switch was requested. */
  executions: ExecutionSummary[]
  /** Live per-execution statuses while terminating. */
  statuses: Record<string, ExecutionSummary['status']>
  /** Failure from the most recent stop-all or target verification attempt. */
  errorCode: string | null
}

interface AccountScope {
  accountId: string
  generation: number
}

/**
 * POO-326 U4 (rule 08): minimum interval between two SUCCESSFUL online space
 * list reads started by the automatic triggers. The timestamp is bound to the
 * account id and reset by bootstrap / resetAccountState.
 */
export const AUTO_REFRESH_MIN_INTERVAL_MS = 60_000

/**
 * Read fence captured by the automatic trigger BEFORE it starts a verified
 * refresh: `refreshProductSpaces` re-validates both epochs after every await
 * and discards its result (publishes nothing, starts no fallback
 * transaction) once either moved. Callers that omit the fence keep today's
 * behavior untouched.
 */
export interface ProductSpaceRefreshFence {
  switchIntent: number
  switchGeneration: number
}

/**
 * One in-flight switch operation. Every switch request creates its own
 * record; the one-time Main transaction token and the late-cancel verdict
 * live ON the record instead of shared singleton refs, so a delayed
 * completion of switch A can never consume switch B's token/verdict state or
 * publish over it. Only the record currently in `activeSwitchOpRef` may
 * mutate shared renderer state.
 */
interface SwitchOperation {
  id: number
  /** switchGenerationRef value this operation owns (advanced per request). */
  generation: number
  accountId: string | null
  targetId: string
  /** One-time Main transaction token, owned exclusively by this operation. */
  token: string | null
}

/**
 * Main's authoritative linearization verdict for a switch cancellation
 * (CANCEL_SWITCH response). `cancelled` means the transaction was still
 * cancellable — the switch stays on the origin. `already_committed` means
 * the COMMIT already won its final gate and moved the Main fence: the
 * response carries the committed target plus the CURRENT authoritative fence
 * read-back; the renderer converges to the committed target only while it is
 * still the latest authority. `no_transaction` matches nothing known.
 */
type SwitchCancelOutcome =
  | { outcome: 'cancelled' }
  | { outcome: 'no_transaction' }
  | {
    outcome: 'already_committed'
    committedTargetProductSpaceId: string | null
    activeProductSpaceId: string | null
  }

function isActiveSpace(space: ProductSpaceSummary): boolean {
  return space.accessMode === 'active'
}

function isTerminalExecution(status: ExecutionSummary['status']): boolean {
  return status === 'stopped' || status === 'failed'
}

/**
 * One-shot pre-release cleanup mandated by the shared contract. Only legacy
 * authorization/catalog caches are reachable from the renderer; workspace
 * metadata and user exports are structurally absent from this invalidator.
 */
const legacyStateInvalidator = {
  removeLegacyOrganizationAuthorizationCache: () => {
    try {
      const staleKeys: string[] = []
      // eslint-disable-next-line polo-ai/no-localstorage -- one-time legacy invalidation only
      for (let index = 0; index < localStorage.length; index += 1) {
        // eslint-disable-next-line polo-ai/no-localstorage -- one-time legacy invalidation only
        const key = localStorage.key(index)
        if (
          key
          && (key.startsWith('polo-active-organization:')
            || key.startsWith('polo-verified-organization-context:')
            || key.startsWith('polo-unavailable-organization:'))
        ) {
          staleKeys.push(key)
        }
      }
      for (const key of staleKeys) {
        // eslint-disable-next-line polo-ai/no-localstorage -- one-time legacy invalidation only
        localStorage.removeItem(key)
      }
    } catch {
      // Hardened renderers without localStorage simply keep nothing.
    }
  },
  removeLegacyOrganizationCatalogCache: () => {},
  removeLegacyOrganizationInstallationStateCache: () => {},
  removeLegacyOrganizationRuntimeCache: () => {},
  removeLegacyOrganizationSkillEnablementCache: () => {},
  removeLegacyOrganizationSessionIndex: () => {},
}

export type ProductSpaceSelectionSource = 'stored' | 'memory-invalid' | 'fresh'

export function useProductSpaceContextState() {
  const [flowState, setFlowState] = useState<ProductSpaceFlowState>('idle')
  const [productSpaces, setProductSpaces] = useState<ProductSpaceSummary[]>([])
  const [personalProductSpaceId, setPersonalProductSpaceId] = useState<string | null>(null)
  const [activeProductSpaceId, setActiveProductSpaceId] = useState<string | null>(null)
  const [contextVersion, setContextVersion] = useState(0)
  const [error, setError] = useState<{ code: string; message?: string } | null>(null)
  const [pendingSwitch, setPendingSwitch] = useState<PendingSpaceSwitch | null>(null)
  const pendingSwitchRef = useRef<PendingSpaceSwitch | null>(null)
  /** POO-124: how THIS account's bootstrap chose its committed space — the
   * login-time select gate reads it instead of re-deriving from the device
   * ledger, which bootstrap itself overwrites via publishCommittedSelection. */
  const [spaceSelectionSource, setSpaceSelectionSource] = useState<ProductSpaceSelectionSource | null>(null)
  const [unavailableSpaceIds, setUnavailableSpaceIds] = useState<ReadonlySet<string>>(new Set())
  /**
   * POO-142: whether the CURRENT account scope's ProductSpace list was
   * published from an authoritative ONLINE read. An offline/cached restore
   * never sets it, so a device snapshot can never masquerade as an
   * online-verified fact (POO-193 removed the banner that consumed this;
   * the verified fact stays part of the context contract). Reset on every
   * bootstrap start, clearAccount, resetAccountState and the
   * contract-blocked teardown; a plain network failure of a later refresh
   * keeps the last verified fact of this scope.
   */
  const [membershipListVerified, setMembershipListVerified] = useState(false)

  const accountIdRef = useRef<string | null>(null)
  const accountScopeGenerationRef = useRef(0)
  const activeProductSpaceIdRef = useRef<string | null>(null)
  const switchGenerationRef = useRef(0)
  const pendingTargetRef = useRef<string | null>(null)
  const legacyInvalidatedAccountsRef = useRef(new Set<string>())
  const productSpacesRef = useRef<ProductSpaceSummary[]>([])
  productSpacesRef.current = productSpaces
  pendingSwitchRef.current = pendingSwitch
  /** Last verified access mode per space (R32-3 restriction transition). */
  const activeAccessModeRef = useRef(new Map<string, ProductSpaceSummary['accessMode']>())
  /**
   * R33-2: renderer's belief that Main's restriction fence is SET for a
   * space. Set whenever a restriction publication was attempted (Main
   * fences BEFORE stopping, so even a failed stop leaves the fence set);
   * cleared only by a VERIFIED active recovery whose clear succeeded. The
   * recovery path reads this flag — never the cached previousMode — so a
   * verified active refresh always clears a lingering fence.
   */
  const restrictionFenceRef = useRef(new Set<string>())
  const personalProductSpaceIdRef = useRef<string | null>(null)
  personalProductSpaceIdRef.current = personalProductSpaceId
  // Operation-scoped switch bookkeeping (R28): each switch request owns a
  // record; tokens and cancel verdicts live on the record, never on shared
  // singletons, so a delayed completion of switch A cannot consume switch
  // B's state or publish over it.
  const switchOpCounterRef = useRef(0)
  const activeSwitchOpRef = useRef<SwitchOperation | null>(null)
  // Linearization record of the latest user cancellation, bound to the
  // operation it cancelled: the click only closes the dialog and advances
  // the generation — the authoritative Main cancellation verdict decides
  // whether the switch stays on the origin (cancel won the final gate) or
  // converges to the committed target (the COMMIT already wrote the fence
  // before the cancel was scheduled). Only the cancelled operation itself
  // may consume it.
  const lateCancelRef = useRef<{
    opId: number
    generation: number
    outcome: Promise<SwitchCancelOutcome | null>
  } | null>(null)

  // ── POO-326 U4: automatic space-list refresh bookkeeping (rule 08) ──
  /**
   * Switch-intent epoch: bumped at requestSwitch entry BEFORE any await, so
   * a verified refresh that started earlier can detect "a switch was
   * requested while I was reading" and discard its result (publish nothing,
   * start no personal-fallback transaction). The switch generation above
   * moves on every new switch operation, cancellation and bootstrap — the
   * read fence requires BOTH epochs to hold.
   */
  const switchIntentRef = useRef(0)
  /** Single-flight marker of the verified refresh; the auto trigger skips
   * while any refresh (manual, deep-link, retry) is still in flight. */
  const refreshInFlightRef = useRef(false)
  /**
   * Last SUCCESSFUL online list read, bound to the account id so a fresh
   * account never inherits the previous account's 60-second window. Cleared
   * in bootstrap and resetAccountState; written where fetchProductSpaces or
   * verifyTargetStillAccessible succeeded against the server.
   */
  const lastSuccessfulOnlineReadRef = useRef<{ accountId: string | null; at: number }>({ accountId: null, at: 0 })
  /** Mirror of flowState for callback guards — auto refresh fires only when
   * the surface is in its ready state (never over loading/error screens). */
  const flowStateRef = useRef<ProductSpaceFlowState>('idle')
  flowStateRef.current = flowState

  /**
   * Starts a new switch operation: advances the switch generation (every new
   * request invalidates every older operation's in-flight completion) and
   * installs the record as the only operation allowed to mutate shared
   * state.
   */
  const beginSwitchOperation = useCallback((
    accountId: string | null,
    targetId: string,
  ): SwitchOperation => {
    switchGenerationRef.current += 1
    const operation: SwitchOperation = {
      id: ++switchOpCounterRef.current,
      generation: switchGenerationRef.current,
      accountId,
      targetId,
      token: null,
    }
    activeSwitchOpRef.current = operation
    return operation
  }, [])

  /**
   * Continues an existing operation through a new user-driven stage (dialog
   * confirm, retry): the operation identity is kept — its token stays valid
   * — but the generation advances so any older in-flight completion of the
   * same operation becomes stale.
   */
  const renewSwitchOperation = useCallback((operation: SwitchOperation): void => {
    switchGenerationRef.current += 1
    operation.generation = switchGenerationRef.current
    activeSwitchOpRef.current = operation
  }, [])

  const isCurrentAccountScope = useCallback((scope: AccountScope) => (
    accountIdRef.current === scope.accountId
    && accountScopeGenerationRef.current === scope.generation
  ), [])

  const isCurrentSwitchOperation = useCallback((operation: SwitchOperation, generation: number) => (
    activeSwitchOpRef.current === operation
    && operation.generation === generation
    && switchGenerationRef.current === generation
    && accountIdRef.current === operation.accountId
  ), [])

  const persistVerifiedContext = useCallback((
    accountId: string,
    list: ProductSpaceSummary[],
    personalId: string,
    activeId: string | null,
  ) => {
    void setVerifiedProductSpaceContext(accountId, {
      contractVersion: 1,
      personalProductSpaceId: personalId,
      productSpaces: list,
    }, activeId).catch(() => {
      // The live selection stays authoritative; the next verified response
      // retries the device-local write.
    })
  }, [])

  const publishCommittedSelection = useCallback((
    accountId: string,
    list: ProductSpaceSummary[],
    personalId: string,
    productSpaceId: string,
    onlineVerified = true,
  ) => {
    // The Main fence already moved (trusted transaction committed); now the
    // renderer projection is published as one step.
    setStoredActiveProductSpaceId(accountId, productSpaceId)
    if (onlineVerified) persistVerifiedContext(accountId, list, personalId, productSpaceId)
    activeProductSpaceIdRef.current = productSpaceId
    setActiveProductSpaceId(productSpaceId)
    setContextVersion(version => version + 1)
    setFlowState('ready')
    setError(null)

    window.dispatchEvent(new CustomEvent('polo:product-space-changed', {
      detail: {
        accountId,
        productSpaceId,
        contextKey: createProductSpaceContextKey(accountId, productSpaceId),
      },
    }))
  }, [persistVerifiedContext])

  /**
   * The runtime contract-blocked state (PC-F11): revokes the Main fence and
   * tears down every renderer projection. Defined before the switch
   * primitives because PREPARE must fail closed into it when Main reports an
   * incompatible ProductSpace contract.
   */
  const enterContractBlocked = useCallback((accountId: string | null): void => {
    // PC-F11 at runtime: revoke the Main fence synchronously (renderer can
    // only ever clear it) and tear down every renderer projection so the
    // business shell cannot be entered behind a stale context key.
    void window.electronAPI.productSpaceRevokeActiveContext().catch(() => {})
    if (accountId) {
      clearStoredActiveProductSpaceId(accountId)
      void clearVerifiedProductSpaceContext(accountId)
      legacyInvalidatedAccountsRef.current.delete(accountId)
    }
    switchGenerationRef.current += 1
    pendingTargetRef.current = null
    activeProductSpaceIdRef.current = null
    setProductSpaces([])
    setPersonalProductSpaceId(null)
    setActiveProductSpaceId(null)
    setPendingSwitch(null)
    setUnavailableSpaceIds(new Set())
    setMembershipListVerified(false)
    setError({ code: 'product_space_contract_unsupported' })
    setContextVersion(version => version + 1)
    setFlowState('contract-blocked')
  }, [])

  /**
   * Phase 1 of the cancellable trusted switch. PREPARE (Main): verify the
   * target against the account's contract-validated list and create the
   * one-time transaction token BEFORE stopping anything — the token is held
   * by the renderer from here on, so cancelling during the stopping phase
   * is real. Nothing has been stopped when this resolves; the planned
   * executions are returned for the stop dialog.
   */
  const prepareTrustedSwitch = useCallback(async (
    operation: SwitchOperation,
    targetId: string,
  ): Promise<{
    ok: boolean
    token?: string
    errorCode?: string
    statuses: Record<string, ExecutionSummary['status']>
  }> => {
    const generation = operation.generation
    const result = await window.electronAPI.productSpacePrepareSwitch(targetId)
    const statuses: Record<string, ExecutionSummary['status']> = {}
    if (result.success) {
      if (isCurrentSwitchOperation(operation, generation)) {
        // The one-time token is owned by THIS operation only.
        operation.token = result.token
      } else {
        // The operation was superseded while preparing: release the Main
        // transaction immediately instead of parking it until the TTL.
        void window.electronAPI.productSpaceCancelSwitch(result.token).catch(() => {})
      }
      for (const execution of result.executions) {
        statuses[execution.executionId] = execution.status
      }
      return { ok: true, token: result.token, statuses }
    }
    for (const execution of result.executions ?? []) {
      statuses[execution.executionId] = execution.status
    }
    // A PREPARE that revalidated the target against an incompatible server
    // contract must fail closed into contract-blocked — never into the
    // retryable target-failed dialog that keeps the business UI usable.
    if (isCurrentSwitchOperation(operation, generation) && result.errorCode === 'product_space_contract_unsupported') {
      enterContractBlocked(accountIdRef.current)
    }
    return { ok: false, errorCode: result.errorCode, statuses }
  }, [enterContractBlocked, isCurrentSwitchOperation])

  /**
   * Phase 1b: dispatch the terminations covered by the prepared token. Main
   * checks cancellation before every dispatch; SWITCH_CANCELLED means the
   * renderer cancelled while stopping (already-dispatched stops finished,
   * untouched executions keep running).
   */
  const stopPreparedSwitchExecutions = useCallback(async (token: string): Promise<{
    ok: boolean
    errorCode?: string
    statuses: Record<string, ExecutionSummary['status']>
  }> => {
    const result = await window.electronAPI.productSpaceStopSwitchExecutions(token)
    const statuses: Record<string, ExecutionSummary['status']> = {}
    for (const execution of result.executions ?? []) {
      statuses[execution.executionId] = execution.status
    }
    if (result.success) {
      return { ok: true, statuses }
    }
    return { ok: false, errorCode: result.errorCode, statuses }
  }, [])

  const commitPreparedSwitch = useCallback(async (
    operation: SwitchOperation,
    targetId: string,
  ): Promise<void> => {
    // The token stays bound to the operation THROUGH the commit await: a
    // cancel arriving while the commit is in flight must still carry it (the
    // R27 late-cancel linearization reads Main's authoritative verdict).
    const token = operation.token
    if (!token) throw { code: 'SWITCH_TRANSACTION_INVALID' }
    const result = await window.electronAPI.productSpaceCommitSwitch(token, targetId)
    if (operation.token === token) operation.token = null
    if (!result.success) {
      throw { code: result.errorCode ?? 'runtime_commit_failed' }
    }
  }, [])

  const cancelPreparedSwitch = useCallback(async (
    operation: SwitchOperation,
  ): Promise<SwitchCancelOutcome | null> => {
    const token = operation.token
    operation.token = null
    if (!token) return null
    try {
      const result = await window.electronAPI.productSpaceCancelSwitch(token)
      if (!result.success) return null
      if (result.outcome === 'already_committed') {
        return {
          outcome: 'already_committed',
          committedTargetProductSpaceId: result.committedTargetProductSpaceId ?? null,
          activeProductSpaceId: result.activeProductSpaceId ?? null,
        }
      }
      return { outcome: result.outcome === 'cancelled' ? 'cancelled' : 'no_transaction' }
    } catch {
      return null
    }
  }, [])

  /**
   * A switch that lost its generation while Main was preparing (the user
   * cancelled during stopping/target-loading) must still deterministically
   * consume whatever one-time token the prepare produced — otherwise the
   * pending Main transaction lingers until its TTL and a later prepare has
   * to supersede it. Stopping cannot be undone, so cancelling here never
   * revives stopped executions; it only releases the prepared transaction.
   */
  const abandonSwitchIfStale = useCallback(async (operation: SwitchOperation): Promise<boolean> => {
    if (operation.generation === switchGenerationRef.current) return false
    if (activeSwitchOpRef.current === operation) {
      pendingTargetRef.current = null
    }
    await cancelPreparedSwitch(operation)
    return true
  }, [cancelPreparedSwitch])

  /**
   * Trusted reverse transaction used when anything fails after a commit:
   * Main re-runs the same verification/termination for the origin space and
   * atomically restores its fence, after which the renderer republishes the
   * full origin projection.
   */
  const rollbackToOrigin = useCallback(async (
    explicitOriginId?: string,
  ): Promise<boolean> => {
    const accountId = accountIdRef.current
    // The rollback target is the recorded origin of the failing transaction;
    // personal space is only the fallback when no transaction was recorded.
    const originId = explicitOriginId
      ?? personalProductSpaceIdRef.current
      ?? activeProductSpaceIdRef.current
    if (!accountId || !originId) return false
    const operation = beginSwitchOperation(accountId, originId)
    const prepared = await prepareTrustedSwitch(operation, originId)
    if (!prepared.ok) return false
    const stopped = await stopPreparedSwitchExecutions(prepared.token!)
    if (!stopped.ok) {
      await cancelPreparedSwitch(operation)
      return false
    }
    try {
      await commitPreparedSwitch(operation, originId)
    } catch {
      await cancelPreparedSwitch(operation)
      return false
    }
    publishCommittedSelection(
      accountId,
      productSpacesRef.current,
      personalProductSpaceIdRef.current ?? originId,
      originId,
    )
    return true
  }, [beginSwitchOperation, cancelPreparedSwitch, commitPreparedSwitch, prepareTrustedSwitch, publishCommittedSelection, stopPreparedSwitchExecutions])

  /**
   * Bootstrap initial declaration and membership-loss fallbacks run through
   * the same cancellable trusted transaction: Main verifies the target and
   * creates the token, the stop phase terminates origin executions (cancel
   * still possible until each dispatch), and the one-time token commit
   * moves the fence.
   */
  const executeAtomicSwitch = useCallback(async (
    targetId: string,
  ): Promise<{
    ok: boolean
    errorCode?: string
    statuses: Record<string, ExecutionSummary['status']>
  }> => {
    const operation = beginSwitchOperation(accountIdRef.current, targetId)
    const prepared = await prepareTrustedSwitch(operation, targetId)
    if (!prepared.ok) {
      return { ok: false, errorCode: prepared.errorCode, statuses: prepared.statuses }
    }
    const stopped = await stopPreparedSwitchExecutions(prepared.token!)
    if (!stopped.ok) {
      if (stopped.errorCode === 'SWITCH_CANCELLED') {
        return { ok: false, errorCode: 'SWITCH_CANCELLED', statuses: stopped.statuses }
      }
      return { ok: false, errorCode: stopped.errorCode ?? 'runtime_stop_failed', statuses: stopped.statuses }
    }
    try {
      await commitPreparedSwitch(operation, targetId)
      return { ok: true, statuses: stopped.statuses }
    } catch (caught) {
      const record = (caught ?? {}) as Record<string, unknown>
      return {
        ok: false,
        errorCode: typeof record.code === 'string' ? record.code : 'runtime_commit_failed',
        statuses: stopped.statuses,
      }
    }
  }, [beginSwitchOperation, commitPreparedSwitch, prepareTrustedSwitch, stopPreparedSwitchExecutions])

  const applySpaceSelection = useCallback(async (
    accountId: string,
    list: ProductSpaceSummary[],
    personalId: string,
    productSpaceId: string,
  ): Promise<void> => {
    const committed = await executeAtomicSwitch(productSpaceId)
    if (!committed.ok) {
      throw { code: committed.errorCode ?? 'runtime_commit_failed' }
    }
    publishCommittedSelection(accountId, list, personalId, productSpaceId)
  }, [executeAtomicSwitch, publishCommittedSelection])

  const applyListResponse = useCallback((parsed: {
    productSpaces: ProductSpaceSummary[]
    personalProductSpaceId: string
  }) => {
    setProductSpaces(parsed.productSpaces)
    setPersonalProductSpaceId(parsed.personalProductSpaceId)
    // R32-3: remember each space's last verified access mode so a verified
    // refresh can detect the active→read_only restriction transition.
    for (const space of parsed.productSpaces) {
      activeAccessModeRef.current.set(space.id, space.accessMode)
    }
  }, [])

  /** Marks the published list as an ONLINE-verified fact of this scope (POO-142). */
  const markMembershipListVerified = useCallback((): void => {
    setMembershipListVerified(true)
  }, [])

  const fetchProductSpaces = useCallback(async (scope: AccountScope, options?: {
    /** Publish the fetched list into renderer state (default true). */
    publishList?: boolean
  }): Promise<{
    list: ProductSpaceSummary[]
    personalId: string
  } | null> => {
    const result = await window.electronAPI.productSpaceList()
    if (!isCurrentAccountScope(scope)) return null
    if (!result.success) {
      if (result.contractUnsupported) {
        throw { code: 'product_space_contract_unsupported' }
      }
      throw { code: result.errorCode, message: result.message }
    }
    const parsed = result as unknown as {
      productSpaces: ProductSpaceSummary[]
      personalProductSpaceId: string
    }
    if (!parsed.personalProductSpaceId || parsed.productSpaces.length === 0) {
      throw { code: 'product_space_list_invalid' }
    }
    // A membership-loss refresh must not publish the new list before the
    // fallback transaction committed — callers stage it instead.
    if (options?.publishList !== false) {
      applyListResponse(parsed)
    }
    // POO-326 U4: a validated online read moves the auto-refresh window.
    lastSuccessfulOnlineReadRef.current = { accountId: scope.accountId, at: Date.now() }
    return {
      list: parsed.productSpaces,
      personalId: parsed.personalProductSpaceId,
    }
  }, [applyListResponse, isCurrentAccountScope])

  const bootstrap = useCallback(async (accountId: string, launchContext?: WorkbenchWindowContext | null): Promise<
    'ready' | 'contract-blocked' | 'error' | null
  > => {
    const scope = {
      accountId,
      generation: ++accountScopeGenerationRef.current,
    }
    accountIdRef.current = accountId
    switchGenerationRef.current += 1
    pendingTargetRef.current = null
    activeProductSpaceIdRef.current = null
    setProductSpaces([])
    setPersonalProductSpaceId(null)
    setActiveProductSpaceId(null)
    setPendingSwitch(null)
    setUnavailableSpaceIds(new Set())
    setSpaceSelectionSource(null)
    setMembershipListVerified(false)
    setFlowState('loading')
    setError(null)
    restrictionFenceRef.current.clear()
    // POO-326 U4: a new bootstrap's own online read restarts the auto-refresh
    // window from zero — never inherit the previous session's timestamp.
    lastSuccessfulOnlineReadRef.current = { accountId: null, at: 0 }

    let hadPersistedContext = false
    // Whether THIS bootstrap already fetched the authoritative membership
    // list from the server. When it did, a later failure must never fall
    // back to the device-local verified snapshot: that snapshot can be
    // stale (e.g. membership changed to personal-only) and would shadow the
    // authoritative result that is already published.
    let membershipFetchSucceeded = false
    try {
      if (launchContext && launchContext.accountId !== accountId) throw { code: 'launch_account_mismatch' }
      const persisted = await getProductSpaceContextStorage(accountId)
      if (!isCurrentAccountScope(scope)) return null
      hadPersistedContext = Boolean(persisted.verifiedContext)
      // The persisted verified context IS the cross-restart memory, but
      // getStoredActiveProductSpaceId reads the in-process ledger Map, which
      // only carries selections committed in THIS session — without this
      // hydration every cold boot fell back to personal, and the login-time
      // space-select gate misread a returning user as a first login
      // (POO-124 E2E finding; matches the documented restore rule).
      if (persisted.verifiedContext?.activeProductSpaceId) {
        setStoredActiveProductSpaceId(accountId, persisted.verifiedContext.activeProductSpaceId)
      }

      // Direct switch: clear legacy Organization state once, executed by the
      // runtime with verifiable per-step results. Only an all-green run is
      // recorded in the device ledger; any failure (or a failed ledger
      // persistence) keeps the account fail-closed and retried on the next
      // bootstrap — the business surface never opens.
      const ledger = await readLegacyCleanupLedger(accountId)
      if (!ledger && !legacyInvalidatedAccountsRef.current.has(accountId)) {
        const cleanup = await window.electronAPI.productSpaceCleanupLegacyState()
        const ledgerWritten = cleanup.success
          ? await writeLegacyCleanupLedger(accountId, cleanup.results)
          : false
        if (!ledgerWritten) {
          throw { code: 'legacy_cleanup_failed' }
        }
      }
      legacyInvalidatedAccountsRef.current.add(accountId)
      legacyStateInvalidator.removeLegacyOrganizationAuthorizationCache()

      const fetched = await fetchProductSpaces(scope)
      if (!fetched || !isCurrentAccountScope(scope)) return null
      membershipFetchSucceeded = true


      const availableById = new Map<string, ProductSpaceSummary>(fetched.list.map(space => [space.id as string, space]))
      const storedId = launchContext?.productSpaceId ?? getStoredActiveProductSpaceId(accountId)
      const restored = storedId ? availableById.get(storedId) : undefined
      if (launchContext && (!restored || !isActiveSpace(restored))) throw { code: 'launch_space_unavailable' }
      // POO-203 (owner adjudication 2026-11-07, 方案 B1): a first login on
      // this device — no usable memory at all — opens the member's enterprise
      // DIRECTLY: the first ACTIVE enterprise in server list order, never a
      // read_only one. With usable memory the restore rule is untouched, and
      // an unusable memory keeps the confirmation gate in charge (the
      // bootstrap must not auto-enter on its behalf).
      const recommendedEnterprise = storedId
        ? undefined
        : fetched.list.find(space => space.kind === 'enterprise' && space.accessMode === 'active')
      const computeTarget = (): string => (
        restored && isActiveSpace(restored)
          ? restored.id
          : (recommendedEnterprise?.id ?? fetched.personalId)
      )
      const target = computeTarget()
      setSpaceSelectionSource(
        restored && isActiveSpace(restored)
          ? 'stored'
          : (storedId ? 'memory-invalid' : 'fresh'),
      )
      // R34-2/R35-2: reconcile the renderer's ephemeral restriction memory
      // against Main's AUTHORITATIVE fence state. A reload/retryBootstrap
      // erases the local Set but never Main's restriction — without this
      // reconciliation a lingering Main fence would survive every later
      // verified active recovery. Query failure fails closed (the bootstrap
      // errors instead of publishing an unreconciled projection).
      const fenceState = await window.electronAPI.productSpaceGetRestrictionState(accountId, target)
      if (!isCurrentAccountScope(scope)) return null
      if (!fenceState.success) {
        throw { code: fenceState.errorCode ?? 'restriction_state_unavailable' }
      }
      if (fenceState.restricted) {
        restrictionFenceRef.current.add(target)
      } else {
        restrictionFenceRef.current.delete(target)
      }
      // R35-2: when the authoritative membership of the SELECTED space is
      // ACTIVE while Main still reports it restricted, the clear transaction
      // is part of THIS bootstrap — it completes BEFORE applySpaceSelection
      // or any ready publication, never in a later refresh. A clear failure
      // stays fail-closed.
      const targetSpace = fetched.list.find(space => space.id === target)
      if (fenceState.restricted && targetSpace && isActiveSpace(targetSpace)) {
        const cleared = await window.electronAPI.productSpaceRestrictActiveSpace(
          accountId,
          target,
          false,
        )
        // Post-await CAS: the account generation and the selected target
        // ProductSpace must both be unchanged after the clear.
        if (!isCurrentAccountScope(scope) || computeTarget() !== target) {
          return null
        }
        if (!cleared.success || cleared.restricted === true) {
          restrictionFenceRef.current.add(target)
          throw { code: cleared.success ? 'restriction_clear_unverified' : (cleared.errorCode ?? 'restriction_clear_failed') }
        }
        restrictionFenceRef.current.delete(target)
      }
      await applySpaceSelection(accountId, fetched.list, fetched.personalId, target)
      // POO-142: the selection above published THIS online fetch's list, so
      // the account scope now holds an authoritative membership fact. The
      // offline-restore path below must never reach this line.
      markMembershipListVerified()
      return 'ready'
    } catch (caught) {
      if (!isCurrentAccountScope(scope)) return null
      const record = (caught ?? {}) as Record<string, unknown>
      const code = typeof record.code === 'string' ? record.code : 'request_failed'
      setError({ code, message: typeof record.message === 'string' ? record.message : undefined })
      if (code === 'product_space_contract_unsupported') {
        enterContractBlocked(accountId)
        return 'contract-blocked'
      }
      // Offline or server failure of the MEMBERSHIP FETCH itself: restore
      // the read-only offline view from the Main-owned verified snapshot +
      // completed cleanup ledger. Main validates both before moving the
      // fence; resolves, new App/Skill and assistant executions stay blocked
      // until an online switch succeeds.
      //
      // When the fetch SUCCEEDED but a later stage failed, the offline
      // snapshot must not shadow the already-published authoritative list:
      // fail closed into the safe error state instead.
      if (membershipFetchSucceeded || launchContext) {
        setFlowState('error')
        return 'error'
      }
      const restored = await window.electronAPI.productSpaceRestoreOfflineView()
      if (restored.success && isCurrentAccountScope(scope)) {
        setSpaceSelectionSource('stored')
        applyListResponse(restored.snapshot)
        publishCommittedSelection(
          accountId,
          restored.snapshot.productSpaces,
          restored.snapshot.personalProductSpaceId,
          restored.snapshot.activeProductSpaceId,
          false, // A cached read is not a new authority verification.
        )
        return 'ready'
      }
      setFlowState('error')
      return 'error'
    }
  }, [applyListResponse, applySpaceSelection, fetchProductSpaces, isCurrentAccountScope, markMembershipListVerified])

  const refreshProductSpaces = useCallback(async (fence?: ProductSpaceRefreshFence): Promise<ProductSpaceSummary[] | null> => {
    const accountId = accountIdRef.current
    if (!accountId) return null
    const scope = {
      accountId,
      generation: accountScopeGenerationRef.current,
    }
    // POO-326 U4: single-flight — the automatic trigger skips while another
    // refresh is reading; the other callers simply serialize as before.
    refreshInFlightRef.current = true
    // POO-326 U4 read fence: re-read the live epochs after EVERY await. A
    // switch requested (intent epoch) or a switch/bootstrap generation bump
    // while this refresh was in flight voids the rest of the read — the
    // result is discarded: nothing published, no personal-fallback
    // transaction started. Callers without a fence keep today's behavior.
    const fenceIntact = () => (
      !fence
      || (switchIntentRef.current === fence.switchIntent
        && switchGenerationRef.current === fence.switchGeneration)
    )
    try {
      // The fetched list is staged locally: it is only published together
      // with a consistent active selection, never before the membership
      // evaluation completes.
      const fetched = await fetchProductSpaces(scope, { publishList: false })
      if (!fetched) return null
      if (!fenceIntact()) return null

      // R32-3/R33-2: verified restriction transitions of the ACTIVE space.
      // The trusted Main restriction fence is published and every active
      // execution of the space is terminated through the no-confirmation
      // trusted path BEFORE the restricted projection becomes usable.
      // Restoring active access clears the fence WITHOUT restarting prior
      // work — the clear is driven by the authoritative Main fence state
      // (restrictionFenceRef), never by the cached previousMode, and a
      // failed clear is fail-closed. After every restriction/clear await,
      // the account scope generation and the active space are re-checked
      // before anything is published: a replacement account or a newer
      // selection can never be overwritten by this refresh's publication.
      const activeIdNow = activeProductSpaceIdRef.current
      const activeNow = activeIdNow
        ? fetched.list.find(space => space.id === activeIdNow)
        : undefined
      const previousMode = activeIdNow
        ? activeAccessModeRef.current.get(activeIdNow)
        : undefined
      // R34-2: reconcile renderer memory with Main's AUTHORITATIVE
      // restriction state before any transition decision. The local Set is
      // ephemeral (reload/retryBootstrap erases it); Main's fence is not.
      // A query failure while the space is verified active fails closed —
      // publishing an active projection over an unverifiable lingering
      // fence is exactly the defect this reconciliation exists to prevent.
      let mainRestricted: boolean | null = null
      if (activeNow && activeIdNow) {
        const authoritative = await window.electronAPI.productSpaceGetRestrictionState(
          scope.accountId,
          activeIdNow,
        )
        if (!isCurrentAccountScope(scope) || activeProductSpaceIdRef.current !== activeIdNow) {
          return null
        }
        if (!fenceIntact()) return null
        if (authoritative.success) {
          mainRestricted = authoritative.restricted === true
          if (mainRestricted) {
            restrictionFenceRef.current.add(activeIdNow)
          } else {
            restrictionFenceRef.current.delete(activeIdNow)
          }
        } else if (activeNow.accessMode !== 'read_only') {
          setFlowState('error')
          return null
        }
      }
      let restrictionRecovery = false
      if (activeNow && activeIdNow) {
        if (activeNow.accessMode === 'read_only') {
          const restrictionEdge = previousMode !== 'read_only'
          if (restrictionEdge || !restrictionFenceRef.current.has(activeIdNow)) {
            const restricted = await window.electronAPI.productSpaceRestrictActiveSpace(
              scope.accountId,
              activeIdNow,
              true,
            )
            // Post-await scope CAS: the account or active space changed
            // while the restriction RPC was in flight.
            if (!isCurrentAccountScope(scope) || activeProductSpaceIdRef.current !== activeIdNow) {
              return null
            }
            if (!fenceIntact()) return null
            // Main fences before stopping: the fence is authoritative set
            // state even when the stop phase failed.
            restrictionFenceRef.current.add(activeIdNow)
            if (!restricted.success) {
              // Fail closed: the restricted projection never becomes usable
              // while the trusted transition could not be published.
              setFlowState('error')
              return null
            }
          }
        } else if (mainRestricted === true || restrictionFenceRef.current.has(activeIdNow)) {
          // Verified active recovery (R33-2/R34-2): clear the Main fence
          // whenever Main reports it restricted OR local memory still
          // believes it set — never because of a cached previousMode.
          // Clear failure is fail-closed.
          const cleared = await window.electronAPI.productSpaceRestrictActiveSpace(
            scope.accountId,
            activeIdNow,
            false,
          )
          if (!isCurrentAccountScope(scope) || activeProductSpaceIdRef.current !== activeIdNow) {
            return null
          }
          if (!fenceIntact()) return null
          if (!cleared.success || cleared.restricted === true) {
            restrictionFenceRef.current.add(activeIdNow)
            setFlowState('error')
            return null
          }
          restrictionFenceRef.current.delete(activeIdNow)
          // R33-2: the restriction transaction is now COMPLETE — fence
          // cleared, every execution was already terminal, so the business
          // surface is usable again. A previous failed restriction parked
          // the flow on the error page; the verified recovery leaves it.
          restrictionRecovery = true
        }
      }

      const listedIds = new Set<string>(fetched.list.map(space => space.id as string))
      setUnavailableSpaceIds(previous => new Set(
        [...previous].filter(id => listedIds.has(id)),
      ))

      const activeId = activeProductSpaceIdRef.current
      if (!activeId) {
        if (restrictionRecovery) setFlowState('ready')
        applyListResponse({ productSpaces: fetched.list, personalProductSpaceId: fetched.personalId })
        persistVerifiedContext(accountId, fetched.list, fetched.personalId, null)
        markMembershipListVerified()
        return fetched.list
      }
      const active = fetched.list.find(space => space.id === activeId)
      if (active && isActiveSpace(active)) {
        if (restrictionRecovery) setFlowState('ready')
        applyListResponse({ productSpaces: fetched.list, personalProductSpaceId: fetched.personalId })
        persistVerifiedContext(accountId, fetched.list, fetched.personalId, activeId)
        markMembershipListVerified()
        return fetched.list
      }

      // A removed membership makes the space disappear from the server list;
      // membership loss returns the account to personal space without
      // confirmation, per the shared operation contract. The stop-all fence
      // guards this path: the personal fallback transaction must fully
      // commit BEFORE the new list and selection are published together —
      // a half-published refresh can never render. A read-only space stays
      // entered so its restriction reason remains visible.
      if (!active && activeId !== fetched.personalId) {
        // POO-326 U4: a switch requested mid-read voids the refresh BEFORE
        // the personal-fallback transaction starts — never race a switch
        // commit with a membership-loss fallback.
        if (!fenceIntact()) return null
        try {
          await applySpaceSelection(accountId, fetched.list, fetched.personalId, fetched.personalId)
        } catch {
          // Fail-closed: keep the last complete verified projection (the old
          // list is still published state) and surface the safe error page —
          // Apps, assistant, files and writes stay blocked there. Publishing
          // a list that lacks the active space would render a providerless
          // shell.
          setFlowState('error')
          return null
        }
        // POO-326 review fix: the fallback transaction legitimately advances
        // the switch generation (the beginSwitchOperation inside
        // executeAtomicSwitch), so re-comparing the pre-transaction
        // generation here can never hold for a fenced read and the verified
        // membership-loss result was silently discarded — the stale list
        // with the removed enterprise stayed published until the next
        // 60-second window. The transaction's own advance is not a conflict;
        // the hazards left between the committed transaction and this
        // publish are exactly: a switch REQUEST that appeared mid-read (the
        // intent epoch, bumped before any await) and an account-scope
        // teardown/replacement — the same post-await CAS every other
        // publication in this refresh applies.
        if (fence && switchIntentRef.current !== fence.switchIntent) return null
        if (!isCurrentAccountScope(scope)) return null
        if (restrictionRecovery) setFlowState('ready')
        applyListResponse({ productSpaces: fetched.list, personalProductSpaceId: fetched.personalId })
        persistVerifiedContext(accountId, fetched.list, fetched.personalId, fetched.personalId)
        markMembershipListVerified()
        return fetched.list
      }

      if (restrictionRecovery) setFlowState('ready')
      applyListResponse({ productSpaces: fetched.list, personalProductSpaceId: fetched.personalId })
      persistVerifiedContext(accountId, fetched.list, fetched.personalId, activeId)
      markMembershipListVerified()
      return fetched.list
    } catch (caught) {
      const record = (caught ?? {}) as Record<string, unknown>
      const code = typeof record.code === 'string' ? record.code : null
      if (code === 'product_space_contract_unsupported') {
        enterContractBlocked(accountId)
      }
      // Refresh failures keep the current space and its member relationships.
      return null
    } finally {
      refreshInFlightRef.current = false
    }
  }, [applyListResponse, applySpaceSelection, enterContractBlocked, fetchProductSpaces, isCurrentAccountScope, markMembershipListVerified, persistVerifiedContext])

  /**
   * POO-326 U4 (rule 08): the silent automatic read behind the window-focus,
   * account-menu-open and (later) embedded-console triggers. Skips while a
   * refresh is in flight, a switch request/transaction is active, or the
   * flow is not in its ready state; skips within 60 seconds of the last
   * SUCCESSFUL online read (bound to the account) unless `{ force: true }` —
   * the U7 creation-success read bypasses only the interval, never the
   * fence. Runs the SAME verified refresh as every other caller under a read
   * fence — a switch requested mid-read discards the result — and returns
   * `null` on skip or failure with no user-facing error anywhere (rule 08:
   * fail silent).
   */
  const refreshProductSpacesIfStale = useCallback(async (options?: { force?: boolean }): Promise<ProductSpaceSummary[] | null> => {
    const accountId = accountIdRef.current
    if (!accountId) return null
    if (refreshInFlightRef.current) return null
    if (pendingTargetRef.current || pendingSwitchRef.current) return null
    if (flowStateRef.current !== 'ready') return null
    const last = lastSuccessfulOnlineReadRef.current
    if (!options?.force && last.accountId === accountId && Date.now() - last.at < AUTO_REFRESH_MIN_INTERVAL_MS) return null
    return refreshProductSpaces({
      switchIntent: switchIntentRef.current,
      switchGeneration: switchGenerationRef.current,
    })
  }, [refreshProductSpaces])

  // A Catalog403 revokes Main's committed scope while the denied renderer
  // keeps its explanatory snapshot. A later Catalog200 alone cannot restore
  // that scope: use the existing trusted PREPARE → STOP → COMMIT transaction.
  const recoverActiveProductSpace = useCallback(async (): Promise<boolean> => {
    const accountId = accountIdRef.current
    const activeId = activeProductSpaceIdRef.current
    if (!accountId || !activeId || pendingTargetRef.current) return false
    const scope = { accountId, generation: accountScopeGenerationRef.current }
    const generation = switchGenerationRef.current
    const current = () => isCurrentAccountScope(scope)
      && activeProductSpaceIdRef.current === activeId
      && switchGenerationRef.current === generation
      && pendingTargetRef.current === null
    let operation: SwitchOperation | null = null
    try {
      const fetched = await fetchProductSpaces(scope, { publishList: false })
      if (!current() || !fetched) return false
      if (!fetched.list.some(space => space.id === activeId)) {
        throw { code: 'product_space_context_unavailable' }
      }
      operation = beginSwitchOperation(accountId, activeId)
      const ownedGeneration = operation.generation
      pendingTargetRef.current = activeId
      const live = () => isCurrentAccountScope(scope)
        && isCurrentSwitchOperation(operation!, ownedGeneration)
      const prepared = await prepareTrustedSwitch(operation, activeId)
      if (!live()) return false
      if (!prepared.ok) throw { code: prepared.errorCode ?? 'runtime_commit_failed' }
      const stopped = await stopPreparedSwitchExecutions(prepared.token!)
      if (!live()) return false
      if (!stopped.ok) throw { code: stopped.errorCode ?? 'runtime_stop_failed' }
      await commitPreparedSwitch(operation, activeId)
      if (!live()) return false
      applyListResponse({ productSpaces: fetched.list, personalProductSpaceId: fetched.personalId })
      publishCommittedSelection(accountId, fetched.list, fetched.personalId, activeId)
      markMembershipListVerified()
      return true
    } catch (caught) {
      if (isCurrentAccountScope(scope) && activeProductSpaceIdRef.current === activeId
        && (!operation || activeSwitchOpRef.current === operation)) {
        const record = (caught ?? {}) as Record<string, unknown>
        if (record.code === 'product_space_contract_unsupported') {
          enterContractBlocked(accountId)
          return false
        }
        setError({ code: typeof record.code === 'string' ? record.code : 'runtime_commit_failed' })
        setFlowState('error') // Existing error page exposes retryBootstrap.
      }
      return false
    } finally {
      if (operation && activeSwitchOpRef.current === operation) {
        pendingTargetRef.current = null
        if (operation.token) void cancelPreparedSwitch(operation)
      }
    }
  }, [applyListResponse, beginSwitchOperation, cancelPreparedSwitch, commitPreparedSwitch, enterContractBlocked, fetchProductSpaces,
    isCurrentAccountScope, isCurrentSwitchOperation, markMembershipListVerified, prepareTrustedSwitch, publishCommittedSelection, stopPreparedSwitchExecutions])

  const listActiveExecutions = useCallback(async (): Promise<ExecutionSummary[] | null> => {
    const accountId = accountIdRef.current
    const activeId = activeProductSpaceIdRef.current
    if (!accountId || !activeId) return null
    const result = await window.electronAPI.productSpaceListActiveExecutions(
      accountId,
      activeId,
    )
    if (!result.success) {
      throw { code: result.errorCode, message: result.message }
    }
    return result.executions
  }, [])

  const verifyTargetStillAccessible = useCallback(async (
    scope: AccountScope,
    operation: SwitchOperation,
    generation: number,
  ): Promise<'ok' | 'access-lost' | 'unavailable' | 'contract-blocked' | null> => {
    try {
      const result = await window.electronAPI.productSpaceList()
      if (!isCurrentAccountScope(scope) || !isCurrentSwitchOperation(operation, generation)) return null
      if (!result.success) {
        if (result.contractUnsupported) {
          throw { code: 'product_space_contract_unsupported' }
        }
        throw { code: result.errorCode }
      }
      const parsed = result as unknown as {
        productSpaces: ProductSpaceSummary[]
        personalProductSpaceId: string
      }
      applyListResponse(parsed)
      const target = parsed.productSpaces.find(space => space.id === operation.targetId)
      // A read-only (restricted) target stays enterable so its restriction
      // reason and history entry remain visible; only a missing entry means
      // the access was lost.
      if (!target) return 'access-lost'
      persistVerifiedContext(
        scope.accountId,
        parsed.productSpaces,
        parsed.personalProductSpaceId,
        activeProductSpaceIdRef.current,
      )
      // The re-validated list was published by applyListResponse above: the
      // scope again holds an online-verified membership fact (POO-142).
      markMembershipListVerified()
      // POO-326 U4: this authoritative read also restarts the auto-refresh
      // window for the switching account.
      lastSuccessfulOnlineReadRef.current = { accountId: scope.accountId, at: Date.now() }
      return 'ok'
    } catch (caught) {
      if (!isCurrentAccountScope(scope) || !isCurrentSwitchOperation(operation, generation)) return null
      const record = (caught ?? {}) as Record<string, unknown>
      // An incompatible contract discovered while re-validating the target
      // must enter the existing contract-blocked path (revoke the Main
      // fence, clear every business projection) — folding it into
      // "unavailable" would keep the old business UI usable, which violates
      // the fail-closed contract requirement.
      if (record.code === 'product_space_contract_unsupported') {
        enterContractBlocked(scope.accountId)
        return 'contract-blocked'
      }
      return 'unavailable'
    }
  }, [applyListResponse, enterContractBlocked, isCurrentAccountScope, isCurrentSwitchOperation, markMembershipListVerified, persistVerifiedContext])

  const finishSwitchAfterStop = useCallback(async (
    operation: SwitchOperation,
    scope: AccountScope,
  ): Promise<void> => {
    const targetId = operation.targetId
    const generation = operation.generation
    const isCurrent = () => isCurrentAccountScope(scope) && isCurrentSwitchOperation(operation, generation)
    const verification = await verifyTargetStillAccessible(scope, operation, generation)
    // A retry can renew this SAME operation object. Its old stage may neither
    // publish nor cancel the newer stage's token.
    if (operation.generation !== generation) return
    if (await abandonSwitchIfStale(operation)) return
    if (!isCurrent()) return
    if (verification === 'contract-blocked') {
      // enterContractBlocked already revoked the fence, cleared every
      // business projection and bumped the generation (so the abandon check
      // above cancelled the prepared token). Nothing further may run: the
      // catalog staging and commit below would issue business requests in a
      // contract-blocked session.
      return
    }
    if (verification === 'access-lost') {
      setPendingSwitch(previous => (
        previous && previous.targetId === targetId
          ? { ...previous, phase: 'target-access-lost', errorCode: 'product_space_not_found' }
          : previous
      ))
      setUnavailableSpaceIds(previous => new Set([...previous, targetId]))
      return
    }
    if (verification !== 'ok') {
      setPendingSwitch(previous => (
        previous && previous.targetId === targetId
          ? { ...previous, phase: 'target-failed', errorCode: 'service_unavailable' }
          : previous
      ))
      return
    }
    // Staging gate: the target unified Catalog must load and pass the space
    // boundary BEFORE the prepared transaction commits the fence. Nothing
    // from the target space enters the UI until this succeeds, and the fence
    // is still on the origin space if it fails.
    try {
      const catalog = await window.electronAPI.productSpaceGetCatalog(targetId)
      if (!isCurrent()) {
        if (operation.generation === generation) await abandonSwitchIfStale(operation)
        return
      }
      if (!catalog.success) {
        throw { code: catalog.errorCode }
      }
    } catch (caught) {
      if (!isCurrent()) {
        if (operation.generation === generation) await abandonSwitchIfStale(operation)
        return
      }
      const record = (caught ?? {}) as Record<string, unknown>
      const errorCode = typeof record.code === 'string' ? record.code : 'catalog_load_failed'
      if (errorCode === 'product_space_contract_unsupported') {
        enterContractBlocked(scope.accountId)
        return
      }
      setPendingSwitch(previous => (
        previous && previous.targetId === targetId
          ? { ...previous, phase: 'target-failed', errorCode }
          : previous
      ))
      return
    }
    // All prepared conditions are green: atomically move the fence with the
    // one-time transaction token, then publish the renderer projection.
    try {
      await commitPreparedSwitch(operation, targetId)
    } catch (caught) {
      if (!isCurrent()) {
        if (operation.generation === generation) await abandonSwitchIfStale(operation)
        return
      }
      const record = (caught ?? {}) as Record<string, unknown>
      const errorCode = typeof record.code === 'string' ? record.code : 'runtime_commit_failed'
      if (errorCode === 'product_space_contract_unsupported') {
        enterContractBlocked(scope.accountId)
        return
      }
      setPendingSwitch(previous => (
        previous && previous.targetId === targetId
          ? { ...previous, phase: 'target-failed', errorCode }
          : previous
      ))
      return
    }
    // Post-COMMIT generation re-check: a cancel that raced the final commit
    // await (or any newer switch/bootstrap) must never publish a stale
    // target — unless Main's authoritative cancellation verdict reports that
    // THIS operation's commit already won its final gate and the committed
    // target is still the current fence. In that case the switch linearizes
    // to the committed target so the Main fence, the renderer projection,
    // the persisted selection and visible consumers converge on one space.
    if (operation.generation !== switchGenerationRef.current) {
      // CAS: a stale operation must never consume the shared dialog target
      // of a newer switch.
      if (activeSwitchOpRef.current === operation) {
        pendingTargetRef.current = null
      }
      const lateCancel = lateCancelRef.current
      if (lateCancel && lateCancel.opId === operation.id) {
        lateCancelRef.current = null
        if (isCurrentAccountScope(scope)) {
          const resolved = await lateCancel.outcome.catch(() => null)
          if (
            isCurrentAccountScope(scope)
            && resolved?.outcome === 'already_committed'
            && resolved.committedTargetProductSpaceId === targetId
            // The committed target must still be the CURRENT authoritative
            // fence: a newer commit elsewhere keeps the renderer put.
            && resolved.activeProductSpaceId === resolved.committedTargetProductSpaceId
            // No newer switch/bootstrap may have started after the cancel.
            && switchGenerationRef.current === lateCancel.generation
          ) {
            switchGenerationRef.current += 1
            setPendingSwitch(null)
            publishCommittedSelection(
              scope.accountId,
              productSpacesRef.current,
              personalProductSpaceIdRef.current ?? targetId,
              targetId,
            )
          }
        }
      }
      return
    }
    if (!isCurrent()) return
    switchGenerationRef.current += 1
    if (activeSwitchOpRef.current === operation) {
      pendingTargetRef.current = null
    }
    setPendingSwitch(null)
    publishCommittedSelection(
      scope.accountId,
      productSpacesRef.current,
      personalProductSpaceIdRef.current ?? targetId,
      targetId,
    )
  }, [abandonSwitchIfStale, commitPreparedSwitch, enterContractBlocked, isCurrentAccountScope, isCurrentSwitchOperation, publishCommittedSelection, verifyTargetStillAccessible])

  const requestSwitch = useCallback(async (
    targetId: string,
    options?: { knownSpaces?: ReadonlyArray<{ id: string }> },
  ): Promise<void> => {
    // POO-326 U4: a switch intent voids any in-flight fenced auto read —
    // bump BEFORE any await so the fence sees the new epoch everywhere.
    switchIntentRef.current += 1
    const accountId = accountIdRef.current
    const activeId = activeProductSpaceIdRef.current
    if (!accountId || !activeId) {
      throw { code: 'product_space_context_unavailable' }
    }
    if (targetId === activeId) return
    if (pendingTargetRef.current) return
    // R-AT: a caller may hold a FRESHER authoritative list than this context
    // (create-success auto-enter: the refreshed catalog reaches the caller
    // one React commit before the context state does). Prefer it when
    // provided — it comes from the same authoritative fetch this context
    // publishes, so the guard still refuses spaces outside the evaluated
    // membership list.
    const knownSpaces = options?.knownSpaces ?? productSpacesRef.current
    if (!knownSpaces.some(space => space.id === targetId)) return

    const scope = { accountId, generation: accountScopeGenerationRef.current }
    // Reading executions does not yet own a switch. Capture, but do not
    // advance, the generation: an in-flight committed rollback must finish.
    const switchGeneration = switchGenerationRef.current
    const isCurrentRequest = () => (
      isCurrentAccountScope(scope)
      && activeProductSpaceIdRef.current === activeId
      && switchGenerationRef.current === switchGeneration
      && pendingTargetRef.current === null
      // R-AT: accept EITHER list knowing the target — the caller's fresh
      // list or this context's (possibly just-committed) state. Requiring
      // only the context ref here re-introduced the create-auto-enter hang
      // whenever the commit landed after this re-check.
      && (knownSpaces.some(space => space.id === targetId)
        || productSpacesRef.current.some(space => space.id === targetId))
    )

    setError(null)
    let executions: ExecutionSummary[] = []
    try {
      executions = (await listActiveExecutions()) ?? []
    } catch (caught) {
      if (!isCurrentRequest()) return
      const record = (caught ?? {}) as Record<string, unknown>
      setError({
        code: typeof record.code === 'string' ? record.code : 'runtime_list_failed',
      })
      return
    }

    if (!isCurrentRequest()) return

    const statuses: Record<string, ExecutionSummary['status']> = {}
    for (const execution of executions) {
      statuses[execution.executionId] = execution.status
    }
    // Every new switch request owns a fresh operation and advances the
    // generation, so a delayed completion of any older switch can neither
    // consume this operation's state nor publish over it.
    const operation = beginSwitchOperation(accountId, targetId)
    pendingTargetRef.current = targetId
    setPendingSwitch({
      targetId,
      phase: executions.length === 0 ? 'target-loading' : 'confirm',
      executions,
      statuses,
      errorCode: null,
    })

    // No running items: verify the target, finalize the (empty) stop phase,
    // and commit without a stop dialog.
    if (executions.length === 0) {
      const prepared = await prepareTrustedSwitch(operation, targetId)
      if (await abandonSwitchIfStale(operation)) return
      if (!prepared.ok) {
        setPendingSwitch(previous => (
          previous && previous.targetId === targetId
            ? { ...previous, phase: 'target-failed', errorCode: prepared.errorCode ?? 'runtime_stop_failed' }
            : previous
        ))
        return
      }
      const stopped = await stopPreparedSwitchExecutions(prepared.token!)
      if (await abandonSwitchIfStale(operation)) return
      if (!stopped.ok) {
        setPendingSwitch(previous => (
          previous && previous.targetId === targetId
            ? { ...previous, phase: 'target-failed', errorCode: stopped.errorCode ?? 'runtime_stop_failed' }
            : previous
        ))
        return
      }
      await finishSwitchAfterStop(operation, scope)
    }
  }, [abandonSwitchIfStale, beginSwitchOperation, finishSwitchAfterStop, isCurrentAccountScope, listActiveExecutions, prepareTrustedSwitch, stopPreparedSwitchExecutions])

  const confirmStopAndSwitch = useCallback(async (): Promise<void> => {
    const accountId = accountIdRef.current
    const current = pendingSwitch
    if (!accountId || !current) return
    if (current.phase !== 'confirm' && current.phase !== 'stop-failed') return
    // The dialog confirm CONTINUES the operation requestSwitch started: the
    // identity (and its held token) is kept, the generation advances so any
    // older in-flight completion becomes stale.
    const operation = activeSwitchOpRef.current
    if (!operation || operation.targetId !== current.targetId) return
    renewSwitchOperation(operation)
    const scope = {
      accountId,
      generation: accountScopeGenerationRef.current,
    }
    const targetId = current.targetId
    pendingTargetRef.current = targetId
    // R33-3: the phase advances to 'stopping' but every row KEEPS its real
    // status (preparing/running/waiting_for_network). Marking every row
    // 'stopping' before the prepared token exists made the per-item stop
    // button unreachable; per-row 'stopping' is now set only by a real
    // single-stop dispatch.
    setPendingSwitch(previous => (
      previous && previous.targetId === targetId
        ? { ...previous, phase: 'stopping' }
        : previous
    ))
    try {
      // R34 minor: the PREPARE result is named for the phase it represents —
      // the transaction is only *prepared* here; nothing is committed yet.
      const prepared = await prepareTrustedSwitch(operation, targetId)
      if (await abandonSwitchIfStale(operation)) return
      if (!prepared.ok) {
        if (prepared.errorCode === 'runtime_stop_failed') {
          setPendingSwitch(previous => (
            previous && previous.targetId === targetId
              ? {
                  ...previous,
                  phase: 'stop-failed',
                  statuses: prepared.statuses,
                  errorCode: 'runtime_stop_failed',
                }
              : previous
          ))
          return
        }
        setPendingSwitch(previous => (
          previous && previous.targetId === targetId
            ? { ...previous, phase: 'target-failed', errorCode: prepared.errorCode ?? 'runtime_commit_failed' }
            : previous
        ))
        return
      }
      // The token is already held: Main dispatches the terminations now and
      // checks cancellation before every dispatch, so the frozen cancel
      // button is real during this phase.
      const stopped = await stopPreparedSwitchExecutions(prepared.token!)
      if (stopped.errorCode === 'SWITCH_CANCELLED') {
        // The user cancelled during stopping: Main left every not-yet-
        // dispatched execution running and released the transaction.
        return
      }
      if (await abandonSwitchIfStale(operation)) return
      if (!stopped.ok) {
        setPendingSwitch(previous => (
          previous && previous.targetId === targetId
            ? {
                ...previous,
                phase: 'stop-failed',
                statuses: stopped.statuses,
                errorCode: stopped.errorCode ?? 'runtime_stop_failed',
              }
            : previous
        ))
        return
      }
      setPendingSwitch(previous => (
        previous && previous.targetId === targetId
          ? { ...previous, phase: 'target-loading', statuses: stopped.statuses, errorCode: null }
          : previous
      ))
      await finishSwitchAfterStop(operation, scope)
    } catch (caught) {
      if (operation.generation !== switchGenerationRef.current) return
      const record = (caught ?? {}) as Record<string, unknown>
      const errorCode = typeof record.code === 'string' ? record.code : 'runtime_stop_failed'
      setPendingSwitch(previous => {
        if (!previous || previous.targetId !== targetId) return previous
        const statuses: Record<string, ExecutionSummary['status']> = { ...previous.statuses }
        for (const execution of previous.executions) {
          if (statuses[execution.executionId] === 'stopping') {
            statuses[execution.executionId] = 'failed'
          }
        }
        return { ...previous, phase: 'stop-failed', statuses, errorCode }
      })
    }
  }, [abandonSwitchIfStale, finishSwitchAfterStop, pendingSwitch, prepareTrustedSwitch, renewSwitchOperation, stopPreparedSwitchExecutions])

  const retryFailedStops = useCallback(async (): Promise<void> => {
    await confirmStopAndSwitch()
  }, [confirmStopAndSwitch])

  const retryTargetLoad = useCallback(async (): Promise<void> => {
    const accountId = accountIdRef.current
    const targetId = pendingTargetRef.current
    if (!accountId || !targetId) return
    const operation = activeSwitchOpRef.current
    if (!operation || operation.targetId !== targetId) return
    renewSwitchOperation(operation)
    const scope = {
      accountId,
      generation: accountScopeGenerationRef.current,
    }
    setPendingSwitch(previous => (
      previous ? { ...previous, phase: 'target-loading', errorCode: null } : previous
    ))
    // A commit-level failure consumes the one-time token at Main. Retry must
    // re-prepare the trusted transaction (and re-run the stop phase, since
    // commit requires the finalized 'ready' state) before re-staging and
    // committing; a still-held token (pre-commit staging failure) is reused
    // as-is with its already-finalized stop phase.
    if (!operation.token) {
      const prepared = await prepareTrustedSwitch(operation, targetId)
      if (await abandonSwitchIfStale(operation)) return
      if (!prepared.ok) {
        setPendingSwitch(previous => (
          previous && previous.targetId === targetId
            ? { ...previous, phase: 'target-failed', errorCode: prepared.errorCode ?? 'runtime_stop_failed' }
            : previous
        ))
        return
      }
      const stopped = await stopPreparedSwitchExecutions(prepared.token!)
      if (await abandonSwitchIfStale(operation)) return
      if (!stopped.ok) {
        setPendingSwitch(previous => (
          previous && previous.targetId === targetId
            ? { ...previous, phase: 'target-failed', errorCode: stopped.errorCode ?? 'runtime_stop_failed' }
            : previous
        ))
        return
      }
    }
    await finishSwitchAfterStop(operation, scope)
  }, [abandonSwitchIfStale, finishSwitchAfterStop, prepareTrustedSwitch, renewSwitchOperation, stopPreparedSwitchExecutions])

  const stopSwitchExecution = useCallback(async (executionId: string): Promise<void> => {
    // R32-4/R33-3: per-item termination is scoped to the CURRENT switch
    // operation's one-time token (token-, account- and space-checked at
    // Main). Only the SELECTED row moves to 'stopping' for the dispatch;
    // its terminal outcome (or a stale-token/superseded rejection) updates
    // just that row, leaving every other row's real status untouched.
    const token = activeSwitchOpRef.current?.token
    const current = pendingSwitchRef.current
    if (!token || !current) return
    const currentStatus = current.statuses[executionId]
    if (currentStatus === 'stopped' || currentStatus === 'failed' || currentStatus === 'stopping') return
    setPendingSwitch(previous => (
      previous && previous.targetId === current.targetId
        ? { ...previous, statuses: { ...previous.statuses, [executionId]: 'stopping' as const } }
        : previous
    ))
    const result = await window.electronAPI.productSpaceStopExecution(token, executionId)
    // Only terminal outcomes update the per-item status; a transient
    // 'stopping' result leaves the row stopping for retry.
    const status: 'stopped' | 'failed' | null = result.success
      ? 'stopped'
      : result.status === 'failed'
        ? 'failed'
        : null
    if (!status) return
    setPendingSwitch(previous => (
      previous && previous.targetId === current.targetId
        ? { ...previous, statuses: { ...previous.statuses, [executionId]: status } }
        : previous
    ))
  }, [])

  const cancelSwitch = useCallback((): void => {
    const operation = activeSwitchOpRef.current
    switchGenerationRef.current += 1
    const generation = switchGenerationRef.current
    pendingTargetRef.current = null
    setPendingSwitch(null)
    // The click closes the dialog immediately but does NOT irreversibly
    // decide the switch: the authoritative Main cancellation result (stored
    // on the cancelled operation's record for its in-flight COMMIT to
    // consume) decides between staying on the origin and converging to the
    // already-committed target. The record is operation-scoped: a newer
    // switch's own cancel overwrites it, and an older operation can never
    // consume it.
    lateCancelRef.current = operation
      ? {
          opId: operation.id,
          generation,
          outcome: cancelPreparedSwitch(operation),
        }
      : null
  }, [cancelPreparedSwitch])

  const dismissTargetAccessLost = useCallback((): void => {
    cancelSwitch()
  }, [cancelSwitch])

  /**
   * POO-313 (revised D-PC-15): the account teardown that KEEPS the
   * per-account space memory. Logout, re-login and auth failures end the
   * session — Main fence revoked, every ephemeral scope projection torn down
   * (P70-BOOT-03) — but the device ledger and the persisted verified context
   * survive so the SAME account's next bootstrap restores its last-used
   * space directly instead of re-asking through the gate. Forgetting the
   * memory is reserved for paths that must truly forget: clearAccount
   * (contract-incompatible teardown, full app reset).
   */
  const resetAccountState = useCallback((accountId?: string | null) => {
    const targetAccountId = accountId ?? accountIdRef.current
    void window.electronAPI.productSpaceRevokeActiveContext().catch(() => {})
    if (targetAccountId) {
      legacyInvalidatedAccountsRef.current.delete(targetAccountId)
    }
    accountScopeGenerationRef.current += 1
    switchGenerationRef.current += 1
    accountIdRef.current = null
    activeProductSpaceIdRef.current = null
    pendingTargetRef.current = null
    setProductSpaces([])
    setPersonalProductSpaceId(null)
    setActiveProductSpaceId(null)
    setPendingSwitch(null)
    setUnavailableSpaceIds(new Set())
    setMembershipListVerified(false)
    setError(null)
    setContextVersion(version => version + 1)
    setFlowState('idle')
    restrictionFenceRef.current.clear()
    // POO-326 U4: a fresh account must not inherit the previous account's
    // 60-second auto-refresh window.
    lastSuccessfulOnlineReadRef.current = { accountId: null, at: 0 }
  }, [])

  /**
   * Full account teardown INCLUDING the per-account space memory (device
   * ledger + persisted verified context). Only the paths that must truly
   * forget may use it: the contract-incompatible teardown (PC-F11) and the
   * full app reset — Main's auth:logout deletes credentials and config.json
   * but NOT preferences.json, so a reset still has to clear the verified
   * space context explicitly here.
   */
  const clearAccount = useCallback((accountId?: string | null) => {
    const targetAccountId = accountId ?? accountIdRef.current
    if (targetAccountId) {
      clearStoredActiveProductSpaceId(targetAccountId)
      void clearVerifiedProductSpaceContext(targetAccountId)
    }
    resetAccountState(accountId)
  }, [resetAccountState])

  const retryBootstrap = useCallback(async (): Promise<
    'ready' | 'contract-blocked' | 'error' | null
  > => {
    const accountId = accountIdRef.current
    if (!accountId) return null
    return bootstrap(accountId)
  }, [bootstrap])

  const activeProductSpace = useMemo(
    () => productSpaces.find(space => space.id === activeProductSpaceId) ?? null,
    [activeProductSpaceId, productSpaces],
  )

  const accountId = accountIdRef.current
  const productSpaceContextKey = accountId && activeProductSpaceId
    ? createProductSpaceContextKey(accountId, activeProductSpaceId)
    : null

  const selectableSpaces = useMemo(
    () => productSpaces.filter(space => !unavailableSpaceIds.has(space.id)),
    [productSpaces, unavailableSpaceIds],
  )

  return {
    accountId,
    flowState,
    productSpaces: selectableSpaces,
    allProductSpaces: productSpaces,
    membershipListVerified,
    personalProductSpaceId,
    activeProductSpace,
    activeProductSpaceId,
    productSpaceContextKey,
    contextVersion,
    pendingSwitch,
    unavailableSpaceIds,
    spaceSelectionSource,
    error,
    bootstrap,
    refreshProductSpaces,
    refreshProductSpacesIfStale,
    recoverActiveProductSpace,
    retryBootstrap,
    requestSwitch,
    confirmStopAndSwitch,
    retryFailedStops,
    retryTargetLoad,
    cancelSwitch,
    stopSwitchExecution,
    dismissTargetAccessLost,
    resetAccountState,
    clearAccount,
    rollbackToOrigin,
    enterContractBlocked,
  }
}

export type ProductSpaceContextState = ReturnType<typeof useProductSpaceContextState>
