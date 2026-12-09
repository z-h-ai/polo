/**
 * POO-265 U8 (Spec D9) — the `openFile` SCOPE resolver factory.
 *
 * The scope is the session's own directory plus the workspace's allowed
 * dirs; `null` means "unresolvable" (remote workspace / unknown session) and
 * sends every open for that area to the sandbox viewer. The resolver is
 * wired in `main/index.ts` before the live SessionManager exists (assigned
 * later in bootstrap) — the factory therefore takes a GETTER and reads the
 * manager on every resolve, so a later assignment is honored (same pattern
 * as the session name resolver).
 *
 * r1 Minor4: a session id is only unique WITHIN its workspace
 * (`SessionManager.getSessionPath` keys a global map by the bare id). Before
 * a session's directory joins the scope, the resolver proves the session
 * belongs to the AREA's workspace — two workspaces reusing one session id
 * must not scope each other's files (the trusted-click path has no
 * `requireCallerWorkspace` backstop like the RPC path does).
 */

import { mainLog } from './logger'
import { getWorkspaceAllowedDirs } from '@polo-ai/server-core/handlers'

/** The slice of SessionManager the resolver needs (structural — tests double it). */
export interface OpenFileScopeSessionSource {
  /** Bare session id → its directory, or null when unresolvable (remote). */
  getSessionPath(sessionId: string): string | null
  /** Sync session summaries carrying `id` + owning `workspaceId`. */
  getSessions(): Array<{ id: string; workspaceId: string }>
}

export type OpenFileScopeResolver = (input: { sessionId: string; workspaceId: string | null }) => string[] | null

/** POO-304 (D3): resolves one session's own directory (or null — unresolvable). */
export type OpenFileSessionDirResolver = (input: { sessionId: string; workspaceId: string | null }) => string | null

export function createOpenFileScopeResolver(
  getSessionManager: () => OpenFileScopeSessionSource | null | undefined,
): OpenFileScopeResolver {
  return ({ sessionId, workspaceId }) => {
    try {
      // Late binding: the wiring site passes `() => sessionManager` — re-read
      // the manager here on every resolve so the resolver never holds the
      // pre-bootstrap `null` it was built with.
      const sessionManager = getSessionManager()
      // r1 Minor4: ownership proof BEFORE the directory lookup — a locally
      // known session parked under ANOTHER workspace resolves to no scope
      // (sandbox viewer), never to that other session's files. A locally
      // unknown session (remote workspace) falls through to the null path
      // below, exactly as before.
      const session = sessionManager?.getSessions().find((s) => s.id === sessionId)
      if (session && session.workspaceId !== workspaceId) {
        mainLog.warn(`[browser-area] openFile scope refused: session ${sessionId} does not belong to workspace ${workspaceId ?? '(none)'}`)
        return null
      }
      const sessionPath = sessionManager?.getSessionPath(sessionId) ?? null
      if (!sessionPath) return null
      return [sessionPath, ...getWorkspaceAllowedDirs(workspaceId)]
    } catch (error) {
      mainLog.warn(`[browser-area] openFile scope resolution failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}

/**
 * POO-304 (D3): the session-DIR resolver — the root of the same-name
 * candidate lookup (`file-candidates.ts`) and the base for
 * `relativeToSession` path resolution. The session directory is a
 * MAIN-process fact; the renderer never derives it. Same late binding and
 * same ownership proof as {@link createOpenFileScopeResolver} — a session
 * parked under ANOTHER workspace resolves to no directory (D3 must not leak
 * another workspace's files into a lookup for this one).
 */
export function createOpenFileSessionDirResolver(
  getSessionManager: () => OpenFileScopeSessionSource | null | undefined,
): OpenFileSessionDirResolver {
  return ({ sessionId, workspaceId }) => {
    try {
      const sessionManager = getSessionManager()
      const session = sessionManager?.getSessions().find((s) => s.id === sessionId)
      // U2 review P3: the ownership refusal is LOGGED like the scope
      // resolver's — a silent null here hides why the D3 lookup is dead.
      if (session && session.workspaceId !== workspaceId) {
        mainLog.warn(`[browser-area] openFile session dir refused: session ${sessionId} does not belong to workspace ${workspaceId ?? '(none)'}`)
        return null
      }
      return sessionManager?.getSessionPath(sessionId) ?? null
    } catch (error) {
      mainLog.warn(`[browser-area] openFile session dir resolution failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}
