import { useEffect, useInsertionEffect, useRef, useState } from 'react'
import { subscribeProjectDirectory } from '@/components/projects/projects-bus'
import type { ProductSpaceContextValue } from '@/context/ProductSpaceContext'

/**
 * The TopBar notification bell's lazily-fetched per-space project directory
 * (moved verbatim out of the bar for POO-670 review P3: the race fix needed a
 * timing test, and the bar itself is not mountable in isolation).
 *
 * Directory facts back the bell rows' project names: open tabs are the instant
 * first source; anything they miss resolves from a bar-lifetime directory
 * fetched once per space (the same pmListProjects read the home grid uses),
 * fetched on first unresolved row and applied on arrival. A failed read stays
 * retryable (no spaceKey commit). POO-670 C3 (patch 34 + r2.1): a server-side
 * directory mutation (`directory_changed` bus event) drops the spaceKey cache
 * and refetches.
 *
 * The race the dirty marker closes (POO-670 review P3): a `directory_changed`
 * landing while a read is in flight used to be swallowed — the in-flight
 * `.then` committed the PRE-mutation names under a fresh spaceKey, so every
 * later ensure() short-circuited on a cache that claims freshness while
 * holding stale data. Now the event marks a refetch pending while loading;
 * when the in-flight read settles, exactly one more read is taken.
 */
export function useBellProjectDirectory(
  visibleProductSpaceRef: { current: ProductSpaceContextValue | null },
): {
  bellProjectNames: Map<string, string>
  ensureBellProjectDirectory: () => void
} {
  const [bellProjectNames, setBellProjectNames] = useState<Map<string, string>>(() => new Map())
  const bellDirectorySpaceRef = useRef<string | null>(null)
  const bellDirectoryLoadingRef = useRef(false)
  // The「待重取」marker: set when a directory_changed lands while a read is in
  // flight, consumed once in that read's .finally (see the header comment).
  const bellDirectoryDirtyRef = useRef(false)

  function ensureBellProjectDirectory() {
    const live = visibleProductSpaceRef.current
    const active = live?.activeProductSpace
    if (!live || !active) return
    const spaceKey = `${live.accountId}:${live.activeProductSpaceId}`
    if (bellDirectoryLoadingRef.current || bellDirectorySpaceRef.current === spaceKey) return
    bellDirectoryLoadingRef.current = true
    const scope = active.kind === 'enterprise'
      ? { accountId: live.accountId, productSpaceId: live.activeProductSpaceId, organizationEnterpriseId: active.enterpriseId }
      : { accountId: live.accountId, productSpaceId: live.activeProductSpaceId }
    window.electronAPI.pmListProjects(scope)
      .then((response) => {
        const names = new Map<string, string>()
        for (const project of response.projects) names.set(project.id, project.name)
        bellDirectorySpaceRef.current = spaceKey
        setBellProjectNames(names)
      })
      .catch(() => {
        // A failed directory read stays retryable (no spaceKey commit) — the
        // next unresolved row fires another read; rows keep the session name.
      })
      .finally(() => {
        bellDirectoryLoadingRef.current = false
        // A directory_changed marked a refetch while THIS read was in flight —
        // take one more read. The spaceKey clear defeats the cache check (the
        // stale .then commit above never survives), and the re-read resolves
        // against the LIVE scope, so a mid-flight space switch refetches the
        // space the bar actually shows.
        if (bellDirectoryDirtyRef.current) {
          bellDirectoryDirtyRef.current = false
          bellDirectorySpaceRef.current = null
          ensureBellProjectDirectory()
        }
      })
  }

  // ensureBellProjectDirectory is rebuilt every render, so the subscription
  // reads it through a ref (the subscription itself stays stable for the
  // bar's lifetime — the same discipline as TopBar's other bus effects).
  const ensureBellProjectDirectoryRef = useRef(ensureBellProjectDirectory)
  useInsertionEffect(() => {
    ensureBellProjectDirectoryRef.current = ensureBellProjectDirectory
  })
  useEffect(() => subscribeProjectDirectory((event) => {
    if (event.type !== 'directory_changed') return
    bellDirectorySpaceRef.current = null
    // In flight: a direct re-read would early-return on the loading guard and
    // the in-flight .then would then overwrite this invalidation with the
    // stale pre-mutation commit — mark a refetch instead.
    if (bellDirectoryLoadingRef.current) {
      bellDirectoryDirtyRef.current = true
      return
    }
    ensureBellProjectDirectoryRef.current()
  }), [])

  return { bellProjectNames, ensureBellProjectDirectory }
}
