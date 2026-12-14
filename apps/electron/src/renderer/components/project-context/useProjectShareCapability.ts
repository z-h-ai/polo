import * as React from 'react'
import type { PcScope } from './useProjectAssets'

/**
 * POO-367 unit 2/3 — the provider-side write gate behind the 保存到项目文件
 * entries: the active project scope's `canShare` capability (PFU-01), read
 * straight from `pcListCapabilities` so the entries inherit the SAME
 * authority the files page enforces. The conversation surface's existing
 * `projectShareEnabled` (= the project-session gate) stays a separate,
 * cheaper check the caller ANDs with this.
 *
 * False while loading or on failure — an entry that can't prove write access
 * hides rather than promises. Re-reads on scope change; failures don't retry
 * (the files view's own banner owns capability error copy).
 */
export function useProjectShareCapability(scope: PcScope | null): boolean {
  const [canShare, setCanShare] = React.useState(false)
  const workspaceId = scope?.workspaceId ?? null
  const productSpaceId = scope?.productSpaceId ?? null
  const projectId = scope?.projectId ?? null

  React.useEffect(() => {
    if (!workspaceId || !productSpaceId || !projectId) {
      setCanShare(false)
      return
    }
    let cancelled = false
    setCanShare(false)
    window.electronAPI.pcListCapabilities({
      workspaceId,
      productSpaceId,
      projectId,
    }).then((capabilities) => {
      if (!cancelled) setCanShare(capabilities.canShare === true)
    }).catch(() => {
      if (!cancelled) setCanShare(false)
    })
    return () => {
      cancelled = true
    }
  }, [workspaceId, productSpaceId, projectId])

  return canShare
}
