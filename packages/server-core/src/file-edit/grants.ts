/**
 * POO-450 (U2): write grants for `external` locations (POO-425 position
 * authorization applied to the file editor).
 *
 * - Renderer-originated writes to an external location ALWAYS need a grant.
 * - Tool (assistant) writes need one only in `ask` mode — the caller passes
 *   the session's mode; U6 wires it (default here: assistant writes need a
 *   grant too, the safe direction).
 * - Levels (POO-425 rule 05): `once` (in-memory, consumed by the next write),
 *   `session` (in-memory per session), `project` → persisted remembered grant
 *   kind `'file'`, `match: 'exact'`, scoped to the workspace (the editor has
 *   no stable project identity until U3/U6 — workspace scope matches the
 *   settings page's granularity).
 * - Any store read failure asks again (never allows silently).
 */

import { rememberedGrantsStore } from '@polo-ai/shared/agent/core/remembered-grants-store'
import type { RememberedGrantScope } from '@polo-ai/shared/agent/core/remembered-grants'
import type { FileEditOrigin } from '@polo-ai/shared/protocol'
import type { PermissionMode } from '@polo-ai/shared/agent/mode-types'

const onceGrants = new Set<string>()
const sessionGrants = new Map<string, Set<string>>()
/**
 * POO-450 review P1-11: session-level grants recorded WITHOUT a sessionId
 * (the IPC handler ctx carries none) fall back to a workspace+path keyed
 * in-memory store, so 「本次会话允许」 granted through file:writeGrant still
 * answers the next write/check from the same workspace.
 */
const workspaceSessionGrants = new Map<string, Set<string>>()

export interface WriteGrantQuery {
  realPath: string
  writeScope: 'own' | 'external' | 'blocked'
  origin?: FileEditOrigin
  /** `ask` → assistant writes need a grant; other modes exempt them. */
  sessionPermissionMode?: PermissionMode
  sessionId?: string
  workspaceId?: string
}

function persistentScope(workspaceId?: string): RememberedGrantScope {
  // `label` is REQUIRED on the scope type — the store's `add` writes it into
  // the group and the read-side parser drops groups without it.
  return workspaceId
    ? { kind: 'workspace', workspaceId, label: '文件编辑位置授权' }
    : { kind: 'workspace', workspaceId: '__default__', label: '文件编辑位置授权' }
}

export function externalGrantRequired(query: Pick<WriteGrantQuery, 'writeScope' | 'origin' | 'sessionPermissionMode'>): boolean {
  if (query.writeScope !== 'external') return false
  if (query.origin?.kind === 'assistant') return query.sessionPermissionMode === 'ask'
  return true
}

export function checkWriteGrant(query: WriteGrantQuery): { required: boolean; granted: boolean } {
  const required = externalGrantRequired(query)
  if (!required) return { required, granted: true }
  const p = query.realPath
  if (onceGrants.has(p)) return { required, granted: true }
  if (query.sessionId && sessionGrants.get(query.sessionId)?.has(p)) return { required, granted: true }
  // Workspace-keyed fallback: a session grant recorded without a sessionId.
  if (query.workspaceId && workspaceSessionGrants.get(query.workspaceId)?.has(p)) return { required, granted: true }
  try {
    if (rememberedGrantsStore.hasFile(persistentScope(query.workspaceId), p)) return { required, granted: true }
  } catch {
    // Store failure asks again — the failure direction is never 「allow」.
  }
  return { required, granted: false }
}

export interface GrantWriteInput {
  realPath: string
  level: 'once' | 'session' | 'project'
  sessionId?: string
  workspaceId?: string
}

/** Record a grant; `project` persists via the remembered-grants store. */
export function grantWrite(input: GrantWriteInput): { ok: true } {
  const p = input.realPath
  if (input.level === 'once') {
    onceGrants.add(p)
    return { ok: true }
  }
  if (input.level === 'session') {
    if (input.sessionId) {
      let set = sessionGrants.get(input.sessionId)
      if (!set) {
        set = new Set()
        sessionGrants.set(input.sessionId, set)
      }
      set.add(p)
      return { ok: true }
    }
    // Review P1-11: no sessionId → key by workspace+path instead of
    // silently succeeding without recording anything.
    if (input.workspaceId) {
      let set = workspaceSessionGrants.get(input.workspaceId)
      if (!set) {
        set = new Set()
        workspaceSessionGrants.set(input.workspaceId, set)
      }
      set.add(p)
      return { ok: true }
    }
    onceGrants.add(p) // no session AND no workspace → once-like memory
    return { ok: true }
  }
  rememberedGrantsStore.add(persistentScope(input.workspaceId), {
    kind: 'file',
    pattern: p,
    label: p,
    match: 'exact',
  })
  return { ok: true }
}

/** Consume the one-shot grant for this path (called by the pipeline on use). */
export function consumeOnceGrant(realPath: string): void {
  onceGrants.delete(realPath)
}

export function dropSessionGrants(sessionId: string): void {
  sessionGrants.delete(sessionId)
}

export function resetWriteGrantsForTests(): void {
  onceGrants.clear()
  sessionGrants.clear()
  workspaceSessionGrants.clear()
}
