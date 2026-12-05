/**
 * POO-240 U3/U4b (P5/P6/P7/P9) — the FIRST-ENTRY default-project trigger.
 *
 * Mounted ONCE per committed scope inside AppShell (which sits inside both
 * NavigationProvider and TabShellProvider). The effect keys on the committed
 * scope identity (accountId, activeProductSpaceId, space kind) plus
 * TabShell's `isReady` — the same discipline as Plan P5: shell-internal
 * space switches, sign-ins and recovery re-commits all re-run it because
 * every path republishes the committed scope, while `App.tsx`'s
 * `setAppState('ready')` is never consulted (shell-internal switches bypass
 * it) and the hook never runs inside the switch transaction (the pm list
 * gate needs the committed fence, and tabs must wait for the TabShell
 * hydration that would otherwise overwrite them).
 *
 * Per entry (P5) — BOTH committed kinds run the same discipline since U4b:
 * - A useLayoutEffect writes `pending` for the NEW contextKey BEFORE any
 *   passive effect runs — HomePage's first commit paints straight from its
 *   render-time cached snapshot, so a cached EMPTY directory would flash
 *   「还没有项目」 for one frame if `pending` landed in a passive effect;
 *   the layout-effect write re-renders before the browser paints. Old keys
 *   keep their settled state; re-entering an old key rewrites `pending`
 *   (every entry re-probes).
 * - Enterprise AND personal committed spaces call `pm:ensureDefaultProject`
 *   once per entry (the main process merges concurrent calls per key); the
 *   personal scope travels on the strict personal wire — NO
 *   organizationEnterpriseId key.
 * - Uncommitted scopes and null spaces do nothing at all.
 *
 * Settling (P6/P7): `created` opens the default project and lands its empty
 * state, and ONLY when the user is still where the flow assumed them (home
 * tab active, no project entered); otherwise the result just settles (the
 * marker was written by the main process, the home directory refreshes on
 * return). The OPENING entry follows the created summary's own branch
 * (POO-269 D11/D13): an enterprise summary rides NavigationContext's
 * `enterKnownProjectEmptyState` (the SAME known-project tail
 * routeEnterpriseNewSessionToTarget uses); a personal summary rides
 * enter-project.ts's `enterProjectLandedEmptyState` with the personal ports
 * (enterProjectLightweight drops the enterprise id; the empty-state intent
 * is armed inside the landing navigate's `projectEmptyIntent`).
 * `none`, `aborted`, the 45s timeout and channel-level failures never open
 * anything and never toast. Diagnostics are the main process's job; the
 * renderer writes none.
 *
 * History migration (P9, U4b — personal committed spaces only): a settled
 * ensure with a non-null `targetProjectId` (`created` or `none`) chains ONE
 * `sessions:migratePersonalHistory` call per entry — the main process
 * re-scans every round, there is no "done" marker. The chain rides the SAME
 * scope token: a superseded run's late migration result triggers nothing.
 * The channel never throws to the renderer, but the bridge call itself may
 * — a throw is "not migrated this round" and never disturbs the already
 * settled ensure result or the landing. `ok: false` (including the remote
 * workspace's `fence-not-personal-space`) and `migrated === 0` are the same
 * "not this round" face: no retry, no toast, no failure treatment. Only
 * `ok: true && migrated > 0` reloads the session list (P8 has no tab
 * condition — the `none/observed` flow never opens the project, so a tab
 * gate would strand migrated history until the next restart/space
 * switch/reconnect). The reload rides the SAME atom write App's
 * refreshSessionListMetadataFromServer performs (getSessions +
 * refreshSessionsMetadataAtom, removeMissing: true) — minus the App-level
 * account-session epoch fence and applySnapshotUnderGuard; acceptable
 * because logout/auth failure clears the committed scope and the token is
 * re-checked after the migration result AND after the list receipt — no
 * new state, no new channel.
 */

import { useContext, useLayoutEffect, useRef } from 'react'
import { useSetAtom, useStore } from 'jotai'
import { useTranslation } from 'react-i18next'
import type { PmEnsureDefaultProjectScopeInput, ProjectSummary, SessionsMigratePersonalHistoryResult } from '@polo-ai/shared/protocol'
import { defaultProjectEntryStateAtom, type DefaultProjectEntryState } from '@/atoms/default-project-entry'
import { loadedSessionsAtom, refreshSessionsMetadataAtom } from '@/atoms/sessions'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { HOME_CLIENT_PAGE_ROUTE, useOptionalClientPage } from '@/context/ClientPageContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useOptionalTabShell } from '@/context/TabShellContext'
import { NavigationContext } from '@/contexts/NavigationContext'
import { getActiveProjectRaw } from '@/components/projects/projects-bus'
import { enterProjectLandedEmptyState, enterProjectLightweight, type EnterpriseChatEntryProject } from '@/components/projects/enter-project'
import { toLightweightProjectInput } from '@/components/projects/projects-api'
import { routes } from '@/lib/navigate'
import { HOME_TAB_ID } from '../../shared/tab-browser-types'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'

/** P5: the ensure command serializes up to three wire requests (list,
 * create, 409 re-read) at PM_REQUEST_TIMEOUT_MS=15s each — a per-request
 * timeout would misjudge a slow-but-successful create, so the guard spans
 * the whole command. */
const DEFAULT_PROJECT_ENTRY_TIMEOUT_MS = 45_000
let defaultProjectEntryTimeoutMs = DEFAULT_PROJECT_ENTRY_TIMEOUT_MS

/** Test-only: override the settle guard for fast timeout/late-result cases. */
export function __setDefaultProjectEntryTimeoutMsForTests(ms: number | null): void {
  defaultProjectEntryTimeoutMs = ms ?? DEFAULT_PROJECT_ENTRY_TIMEOUT_MS
}

/** POO-240 U4b (P8, review fix 2026-12-05): whether ONE migration round must
 * reload the session list. Pure — the gate lives here so the App-side write
 * stays out of the hook's decision path. Plan P8 only asks for the list to
 * reload when the migration moved sessions: `ok: true` with `migrated > 0`.
 * There is deliberately NO "is the user inside the default project's tab"
 * gate — the `none/observed` flow never opens the project (the user stays
 * on Home), so such a gate could never pass and migrated history would only
 * surface after a restart, space switch or reconnect. Superseded rounds are
 * dropped by the token checks around the call, not by this gate. */
export function shouldReloadSessionsAfterMigration(result: SessionsMigratePersonalHistoryResult): boolean {
  return result.ok && result.migrated > 0
}

/** The created ProjectSummary carries every field the lightweight entry
 * consumes — project it onto the entry input (the same mapping the
 * enterprise session-entry path uses for directory rows). */
function projectToEntryInput(project: ProjectSummary): EnterpriseChatEntryProject {
  return {
    id: project.id,
    organizationEnterpriseId: project.organizationEnterpriseId,
    organizationProductSpaceId: project.organizationProductSpaceId,
    name: project.name,
    ...(project.purpose ? { purpose: project.purpose } : {}),
    ...(project.instructions ? { instructions: project.instructions } : {}),
    myRole: project.myRole,
  }
}

export function useDefaultProjectEntry(): void {
  const space = useOptionalProductSpaceContext()
  const isReady = useOptionalTabShell()?.isReady ?? false
  const store = useStore()
  const setEntryStates = useSetAtom(defaultProjectEntryStateAtom)
  const navigation = useContext(NavigationContext)
  const clientPage = useOptionalClientPage()
  const { t } = useTranslation()

  const accountId = space?.accountId ?? null
  const productSpaceId = space?.activeProductSpaceId ?? null
  const spaceKind = space?.activeProductSpace.kind ?? null
  const organizationEnterpriseId = space?.activeProductSpace.kind === 'enterprise'
    ? space.activeProductSpace.enterpriseId
    : null
  const contextKey = accountId && productSpaceId
    ? createProductSpaceContextKey(accountId, productSpaceId)
    : null

  // Resolve-time reads take the FRESH closures (P6: the eligibility check
  // and the landing entry reflect the state WHEN THE RESULT ARRIVES, not
  // when the run started; the language too — the display name is resolved
  // inside the run, never at module top level).
  const navigationRef = useRef(navigation)
  navigationRef.current = navigation
  const clientPageRef = useRef(clientPage)
  clientPageRef.current = clientPage
  const defaultNameRef = useRef(() => t('defaultProject.name'))
  defaultNameRef.current = () => t('defaultProject.name')

  // One token per effect run: a newer run (scope change, re-entry, isReady
  // flip) invalidates every still-in-flight predecessor — a late result is
  // dropped entirely (P5), never written and never opened.
  const runTokenRef = useRef(0)

  useLayoutEffect(() => {
    if (!contextKey || !accountId || !productSpaceId || !spaceKind) return

    // U4b (P5): BOTH committed kinds run the full discipline. The scope
    // union is built per branch — the enterprise run carries its narrowed
    // org id, the personal run travels on the strict personal wire with NO
    // organizationEnterpriseId key at all. Uncommitted scopes and null
    // spaces never reach here; an enterprise envelope without its id (a
    // half-published scope) stays inert as before.
    let scopeInput: PmEnsureDefaultProjectScopeInput | null = null
    if (spaceKind === 'enterprise') {
      if (!organizationEnterpriseId) return
      scopeInput = { accountId, productSpaceId, organizationEnterpriseId }
    } else {
      scopeInput = { accountId, productSpaceId }
    }

    // Layout effect ON PURPOSE (P5): this write must land before ANY
    // passive effect and before the browser paints, or the first commit of
    // a cached-empty scope paints 「还没有项目」 one frame too early.
    setEntryStates(previous => ({
      ...previous,
      [contextKey]: { status: 'pending', startedAt: Date.now() },
    }))
    // TabShell not hydrated yet: tabs opened now would be overwritten by the
    // persisted snapshot (P5). The isReady flip re-runs this effect and the
    // run starts there — the key correctly stays `pending` meanwhile.
    if (!isReady) return

    const token = ++runTokenRef.current
    let timer: ReturnType<typeof window.setTimeout> | null = null
    let done = false
    let disposed = false

    // P9 (U4b): ONE migration chain per accepted personal settle with a
    // target project — every entry re-scans (no "done" marker), and the
    // chain rides the SAME scope token as the ensure result: a superseded
    // run's late migration triggers nothing. The channel never throws to
    // the renderer; a bridge-level throw is "not migrated this round" and
    // leaves the settled ensure result and the landing untouched.
    const migratePersonalHistoryAfterSettle = (targetProjectId: string) => {
      void (async () => {
        let result: Awaited<ReturnType<typeof window.electronAPI.migratePersonalHistory>>
        try {
          result = await window.electronAPI.migratePersonalHistory({
            accountId,
            productSpaceId,
            projectId: targetProjectId,
          })
        } catch {
          return
        }
        if (disposed) return
        if (token !== runTokenRef.current) return
        // `ok: false` (including the remote workspace's
        // `fence-not-personal-space`) and `migrated === 0` are the same
        // "not this round" face: no retry, no toast, no failure treatment.
        // A round that moved sessions reloads the list — P8 has no tab
        // condition, and the `none/observed` flow never opens the project,
        // so a tab gate would strand migrated history until the next
        // restart/space switch/reconnect.
        if (!shouldReloadSessionsAfterMigration(result)) return
        // The reload is the SAME atom write App's
        // refreshSessionListMetadataFromServer performs (getSessions +
        // refreshSessionsMetadataAtom, removeMissing: true) — without the
        // App-level account-session epoch fence and applySnapshotUnderGuard.
        // Acceptable because: logout/auth failure clears the committed scope
        // (this effect's cleanup runs on the scope change, and the token is
        // re-checked after the migration result AND again after the
        // getSessions receipt — a superseded scope never lands a list); and
        // this write carries no pending-question hydration of its own.
        try {
          const sessions = await window.electronAPI.getSessions()
          if (disposed) return
          if (token !== runTokenRef.current) return
          store.set(refreshSessionsMetadataAtom, {
            sessions,
            loadedSessionIds: store.get(loadedSessionsAtom),
            removeMissing: true,
          })
        } catch {
          // The list read failed: nothing to reload; diagnostics are the
          // main process's job, the renderer stays quiet.
        }
      })()
    }

    // Settles the round; `true` when THIS result was accepted (written).
    // `open` (created only) runs the opening entry for the created project,
    // and only when the user is still where the flow assumed them (P6).
    const finish = (state: DefaultProjectEntryState, open?: () => Promise<unknown> | void): boolean => {
      if (done || disposed) return false
      // Superseded by a newer run: the late result is dropped whole (P5) —
      // no write, no open. Re-entering the scope re-probes from scratch.
      if (token !== runTokenRef.current) return false
      done = true
      if (timer !== null) window.clearTimeout(timer)
      setEntryStates(previous => ({ ...previous, [contextKey]: state }))
      if (!open) return true
      // P6: open ONLY on `created`, and only when the user is still where
      // the flow assumed them — left the home tab or entered another
      // project during the round-trip → the result merely settles (the
      // marker is the main process's write; the home directory refreshes
      // from its own path when the user returns).
      if (store.get(activeTabIdAtom) !== HOME_TAB_ID) return true
      if (getActiveProjectRaw()?.projectId) return true
      // Review (选做): the home TAB also hosts client sub-routes (circle
      // detail, …) — the user is not on the home surface then, and `created`
      // must not yank them into the default project. ClientPageContext
      // publishes the current route; a missing provider (isolated mounts)
      // stays "home".
      const currentClientRoute = clientPageRef.current?.route ?? HOME_CLIENT_PAGE_ROUTE
      if (currentClientRoute.kind !== 'home') return true
      void open()
      return true
    }

    // The opening entry follows the created summary's own branch
    // (POO-269 D11/D13): an enterprise summary rides NavigationContext's
    // known-project tail; a personal summary rides enter-project.ts's
    // personal entry — enterProjectLightweight drops the enterprise id and
    // the empty-state intent arms inside the landing navigate.
    const openCreatedProject = (created: Extract<
      import('@polo-ai/shared/protocol').PmEnsureDefaultProjectResult,
      { outcome: 'created' }
    >['project']): Promise<unknown> | void => {
      if ('organizationEnterpriseId' in created) {
        const enter = navigationRef.current?.enterKnownProjectEmptyState
        if (!enter) return undefined
        return enter(projectToEntryInput(created))
      }
      return enterProjectLandedEmptyState({
        project: toLightweightProjectInput(created, productSpaceId),
        // The provider's private intent refs arm inside the landing
        // navigate (projectEmptyIntent reads the bus at call time) —
        // nothing to arm earlier from the hook.
        recordEmptyStateIntent: () => {},
        discardEmptyStateIntent: () => {},
        enterProject: candidate => enterProjectLightweight(accountId, candidate, store),
        landEmptyState: () => {
          void navigationRef.current?.navigate(routes.view.allSessions(), { skipAutoSelect: true, projectEmptyIntent: true })
        },
      })
    }

    timer = setTimeout(() => {
      finish({
        status: 'settled',
        outcome: 'timeout',
        targetProjectId: null,
        origin: null,
        settledAt: Date.now(),
      })
    }, defaultProjectEntryTimeoutMs)

    void (async () => {
      try {
        const result = await window.electronAPI.pmEnsureDefaultProject({
          scope: scopeInput,
          name: defaultNameRef.current().trim(),
        })
        const settledAt = Date.now()
        switch (result.outcome) {
          case 'created': {
            // POO-240 U4a (R4): `created.project` is the enterprise | personal
            // summary union — each opens through its own branch and lands the
            // empty state (U4b wires the personal one).
            const created = result.project
            const settled = finish({
              status: 'settled',
              outcome: 'created',
              targetProjectId: result.targetProjectId,
              origin: 'created',
              settledAt,
            }, () => openCreatedProject(created))
            // P9: a personal settle with a target chains ONE migration call.
            if (settled && spaceKind === 'personal') {
              migratePersonalHistoryAfterSettle(result.targetProjectId)
            }
            break
          }
          case 'none': {
            // P6: followers (`none/observed`) and already-marked scopes
            // (`none/marked`) never open anything. Origin comes from the
            // contract (U4a R4): `observed` vouches for "entered with existing
            // projects"; a marked scope reports the MARKER's own origin — a
            // marker settled by a create reads `created`, never "you already
            // had projects".
            const targetProjectId = result.targetProjectId ?? null
            const settled = finish({
              status: 'settled',
              outcome: 'none',
              targetProjectId,
              origin: result.origin,
              settledAt,
            })
            // P9: same chain as `created` — the marked account migrates too.
            if (settled && spaceKind === 'personal' && targetProjectId !== null) {
              migratePersonalHistoryAfterSettle(targetProjectId)
            }
            break
          }
          case 'aborted':
            // P7: no dialog, no renderer-side diagnostics (the main process
            // wrote the `default_project_ensure` event); home as usual. No
            // migration — `targetProjectId` is null (A.4).
            finish({
              status: 'settled',
              outcome: 'aborted',
              targetProjectId: null,
              origin: null,
              settledAt,
            })
            break
        }
      } catch {
        // Channel-level failure (transport, pm_scope_changed mid-flight):
        // the entry simply ends — the same face as `aborted` (P7). A scope
        // change during the flight is handled by the token guard above.
        finish({
          status: 'settled',
          outcome: 'aborted',
          targetProjectId: null,
          origin: null,
          settledAt: Date.now(),
        })
      }
    })()

    return () => {
      disposed = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [contextKey, accountId, productSpaceId, spaceKind, organizationEnterpriseId, isReady, store, setEntryStates])
}
