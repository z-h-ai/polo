/**
 * POO-240 U3 (P5/P6/P7) — the FIRST-ENTRY default-project trigger.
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
 * Per entry (P5):
 * - A useLayoutEffect writes `pending` for the NEW contextKey BEFORE any
 *   passive effect runs — HomePage's first commit paints straight from its
 *   render-time cached snapshot, so a cached EMPTY directory would flash
 *   「还没有项目」 for one frame if `pending` landed in a passive effect;
 *   the layout-effect write re-renders before the browser paints. Old keys
 *   keep their settled state; re-entering an old key rewrites `pending`
 *   (every entry re-probes).
 * - Enterprise committed spaces call `pm:ensureDefaultProject` once per
 *   entry (the main process merges concurrent calls for the same key).
 * - Personal committed spaces DO NOTHING but settle: the personal branch is
 *   enabled by U4, so the key is written `settled/aborted` explicitly and
 *   never left `pending` (an auto-created project on a build without the
 *   POO-269 surfaces would strand the marker).
 * - Uncommitted scopes and null spaces do nothing at all.
 *
 * Settling (P6/P7): `created` opens the default project and lands its empty
 * state — via NavigationContext's `enterKnownProjectEmptyState`, the SAME
 * known-project tail routeEnterpriseNewSessionToTarget uses — and ONLY when
 * the user is still where the flow assumed them (home tab active, no
 * project entered); otherwise the result just settles (the marker was
 * written by the main process, the home directory refreshes on return).
 * `none`, `aborted`, the 45s timeout and channel-level failures never open
 * anything, never toast and never trigger the history migration (U4 wires
 * that). Diagnostics are the main process's job; the renderer writes none.
 */

import { useContext, useLayoutEffect, useRef } from 'react'
import { useSetAtom, useStore } from 'jotai'
import { useTranslation } from 'react-i18next'
import type { ProjectSummary } from '@polo-ai/shared/protocol'
import { defaultProjectEntryStateAtom, type DefaultProjectEntryState } from '@/atoms/default-project-entry'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { HOME_CLIENT_PAGE_ROUTE, useOptionalClientPage } from '@/context/ClientPageContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useOptionalTabShell } from '@/context/TabShellContext'
import { NavigationContext } from '@/contexts/NavigationContext'
import { getActiveProjectRaw } from '@/components/projects/projects-bus'
import type { EnterpriseChatEntryProject } from '@/components/projects/enter-project'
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

    if (spaceKind !== 'enterprise') {
      // P5: the personal branch stays disabled until U4 (POO-269's Polo
      // retirement + home project surfaces are not in this build). Settle
      // the key at once — never leave it `pending`, never call the command.
      setEntryStates(previous => ({
        ...previous,
        [contextKey]: {
          status: 'settled',
          outcome: 'aborted',
          targetProjectId: null,
          origin: null,
          settledAt: Date.now(),
        },
      }))
      return
    }
    if (!organizationEnterpriseId) return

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

    const finish = (state: DefaultProjectEntryState, openProject?: ProjectSummary) => {
      if (done || disposed) return
      done = true
      if (timer !== null) window.clearTimeout(timer)
      // Superseded by a newer run: the late result is dropped whole (P5) —
      // no write, no open. Re-entering the scope re-probes from scratch.
      if (token !== runTokenRef.current) return
      setEntryStates(previous => ({ ...previous, [contextKey]: state }))
      if (!openProject) return
      // P6: open ONLY on `created`, and only when the user is still where
      // the flow assumed them — left the home tab or entered another
      // project during the round-trip → the result merely settles (the
      // marker is the main process's write; the home directory refreshes
      // from its own path when the user returns).
      if (store.get(activeTabIdAtom) !== HOME_TAB_ID) return
      if (getActiveProjectRaw()?.projectId) return
      // Review (选做): the home TAB also hosts client sub-routes (circle
      // detail, …) — the user is not on the home surface then, and `created`
      // must not yank them into the default project. ClientPageContext
      // publishes the current route; a missing provider (isolated mounts)
      // stays "home".
      const currentClientRoute = clientPageRef.current?.route ?? HOME_CLIENT_PAGE_ROUTE
      if (currentClientRoute.kind !== 'home') return
      const enter = navigationRef.current?.enterKnownProjectEmptyState
      if (!enter) return
      void enter(projectToEntryInput(openProject))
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
          scope: { accountId, productSpaceId, organizationEnterpriseId },
          name: defaultNameRef.current().trim(),
        })
        const settledAt = Date.now()
        switch (result.outcome) {
          case 'created': {
            // POO-240 U4a (R4): `created.project` is the enterprise | personal
            // summary union. Only an enterprise summary can arrive here today
            // — the personal scope settles above without calling the command
            // (U4b wires its landing); a personal summary merely settles.
            const created = result.project
            finish({
              status: 'settled',
              outcome: 'created',
              targetProjectId: result.targetProjectId,
              origin: 'created',
              settledAt,
            }, 'organizationEnterpriseId' in created ? created : undefined)
            break
          }
          case 'none':
            // P6: followers (`none/observed`) and already-marked scopes
            // (`none/marked`) never open anything. Origin comes from the
            // contract (U4a R4): `observed` vouches for "entered with existing
            // projects"; a marked scope reports the MARKER's own origin — a
            // marker settled by a create reads `created`, never "you already
            // had projects".
            finish({
              status: 'settled',
              outcome: 'none',
              targetProjectId: result.targetProjectId ?? null,
              origin: result.origin,
              settledAt,
            })
            break
          case 'aborted':
            // P7: no dialog, no renderer-side diagnostics (the main process
            // wrote the `default_project_ensure` event); home as usual.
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
