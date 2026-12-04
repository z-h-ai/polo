/**
 * POO-265 decision B id mapping — ONE main-process lookup for the two
 * spellings a workspace id arrives in:
 *
 *  - the LOCAL workspace id (RPC `ctx.workspaceId`, area-tab stamps), and
 *  - the REMOTE mirror id `R` (`ws.remoteServer.remoteWorkspaceId`) that
 *    remotely-run sessions carry (capability owner keys `remote:R:<sid>`,
 *    server-driven presents).
 *
 * Consumers today: `BrowserAreaManager.resolveAreaIds` (U2 area keys) and
 * `browser-overlay-control` (M3 — resolving `remote:R:<sid>` capsule-button
 * invocations back to the workspace whose remote server hosts the session).
 * The lookup itself is silent; callers own their logging (they phrase the
 * "unknown id" consequence differently).
 */

/** Structural view of a workspace record: only the fields the lookup reads. */
export interface WorkspaceLookupRef {
  id: string
  remoteServer?: { remoteWorkspaceId: string } | null
}

export type WorkspaceIdMatch = 'local' | 'remote' | 'unknown'

export interface ResolvedWorkspaceIds<T extends WorkspaceLookupRef = WorkspaceLookupRef> {
  local: string | null
  remote: string | null
  /** The workspace record that matched, when one did (caller's exact type). */
  workspace: T | null
  matched: WorkspaceIdMatch
}

/**
 * Resolve `workspaceId` against a workspace list: local id first, then the
 * remote mirror id. An unknown id is reported as `'unknown'` with the id kept
 * as-is for both halves (the caller decides whether that is an error or the
 * historical "renderer will not see it" fallback — never guessed into another
 * workspace). Generic over the caller's workspace record so narrower shapes
 * (area manager's `WorkspaceRef`) and the full shared `Workspace` both flow
 * through with their own `remoteServer` fields intact.
 */
export function resolveWorkspaceIds<T extends WorkspaceLookupRef>(workspaceId: string | null, workspaces: readonly T[]): ResolvedWorkspaceIds<T> {
  if (!workspaceId) return { local: null, remote: null, workspace: null, matched: 'unknown' }
  const localMatch = workspaces.find((ws) => ws.id === workspaceId)
  if (localMatch) {
    return { local: workspaceId, remote: localMatch.remoteServer?.remoteWorkspaceId ?? null, workspace: localMatch, matched: 'local' }
  }
  const remoteMatch = workspaces.find((ws) => ws.remoteServer?.remoteWorkspaceId === workspaceId)
  if (remoteMatch) {
    return { local: remoteMatch.id, remote: workspaceId, workspace: remoteMatch, matched: 'remote' }
  }
  return { local: workspaceId, remote: workspaceId, workspace: null, matched: 'unknown' }
}
