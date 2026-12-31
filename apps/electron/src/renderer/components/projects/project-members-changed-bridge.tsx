/**
 * ProjectMembersChangedBridge (POO-670 C3, patch 34 + r2.1 corrections) —
 * the ONE seam between the server's `projectMembers:changed` push and the
 * renderer's existing projects-bus holders.
 *
 * Mounted ONCE in AppShell (not per-surface: the push arrives in every
 * window, and the holders — HomePage grid, TabShellContext tab-sync bridge,
 * TopBar bell — already subscribe the bus). The bridge:
 *   1. drops events whose scope is not THIS window's account + committed
 *      ProductSpace (a window of another account/space ignores them),
 *   2. fans every accepted event out as a `directory_changed` bus event —
 *      HomePage re-reads both lists, the tab-sync bridge re-reads the named
 *      rows, the TopBar bell invalidates its per-space cache,
 *   3. for kind='member' additionally invalidates each affected project's
 *      member-store roster (project-members-store.invalidateProjectMembers),
 *      so mounted member panels converge onto the fresh answer.
 *
 * Deliberately NOT a consumer of useProjects — that hook has zero importers
 * (dead by plan, 补丁 34/⑱); the bus is the only refresh seam.
 *
 * The scope is mirrored through refs so the subscription effect is stable:
 * re-subscribing on every scope change would drop events crossing the
 * switch, and the push can land mid-switch.
 */

import { useEffect, useRef } from 'react'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import type { ProjectMembersChangedEvent } from '@polo-ai/shared/protocol'
import { publishProjectDirectoryChanged } from './projects-bus'
import { invalidateProjectMembers } from '../project-context/project-members-store'

export function ProjectMembersChangedBridge() {
  // Mirror of the live committed scope (null = no committed space in this
  // window — every event is then foreign and dropped).
  const liveScopeRef = useRef<{ accountId: string; productSpaceId: string; organizationEnterpriseId?: string } | null>(null)

  useEffect(() => {
    const unsub = window.electronAPI.onProjectMembersChanged((event: ProjectMembersChangedEvent) => {
      const scope = liveScopeRef.current
      // Scope gate: only the events of THIS account + committed space pass.
      if (!scope) return
      if (event.scope.accountId !== scope.accountId) return
      if (event.scope.productSpaceId !== scope.productSpaceId) return

      publishProjectDirectoryChanged(event.reason, event.projectIds)

      if (event.kind === 'member') {
        // Member rosters live only in enterprise spaces — the org scope needs
        // the enterprise id; without it the per-project scope can't be built
        // and there is nothing legitimate to invalidate.
        if (!scope.organizationEnterpriseId) return
        for (const projectId of event.projectIds) {
          invalidateProjectMembers({
            accountId: scope.accountId,
            productSpaceId: scope.productSpaceId,
            organizationEnterpriseId: scope.organizationEnterpriseId,
            projectId,
          })
        }
      }
    })
    return unsub
  }, [])

  // Mirror update in an effect keyed on the live context (insertion-effect
  // style like TopBar's visibleProductSpaceRef).
  const productSpace = useOptionalProductSpaceContext()
  useEffect(() => {
    const active = productSpace?.activeProductSpace
    liveScopeRef.current = productSpace
      ? {
          accountId: productSpace.accountId,
          productSpaceId: productSpace.activeProductSpaceId,
          ...(active?.kind === 'enterprise' && active.enterpriseId
            ? { organizationEnterpriseId: active.enterpriseId }
            : {}),
        }
      : null
  }, [productSpace])

  return null
}
