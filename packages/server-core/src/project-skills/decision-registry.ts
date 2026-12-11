/**
 * POO-331 S3 / D6 — the in-memory app-decision token registry.
 *
 * When a chat-side write tool needs the user to decide (a same-name skill
 * conflict, a typed-path install confirmation), the main process registers a
 * decision token HERE and exposes only the opaque `transferId` through the
 * pending question. The token binds the session, its workspace / space /
 * project scope, the EXACT manifest (skill package: source path + per-set
 * content hash + file count) and the allowed option ids. Execution consumes
 * the token one-shot and re-runs every gate against it — the answer itself
 * carries only ids and text, never paths.
 *
 * Registrations live in main-process memory ONLY — nothing is written to disk
 * or database — and expire after 24 hours (D6). A restart orphans every token
 * by design: the restart sweep lands orphaned awaiting markers as terminal
 * (`expired`) and pending app questions are dropped instead of restored.
 *
 * Style mirrors draft-registry.ts (same file conventions).
 */

export interface SkillDecisionManifest {
  /** Absolute local path the package was staged from. */
  sourcePath: string
  /** Stable content hash over the staged file set (computeProjectSkillFilesHash). */
  contentHash: string
  fileCount: number
  totalBytes: number
  /** Display name derived from the package (SKILL.md frontmatter or slug). */
  name: string
}

export interface AppDecisionToken {
  transferId: string
  kind: 'skill_install_confirm' | 'skill_conflict'
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  /** The existing skill the overwrite resolution targets (skill_conflict only). */
  existingSkillId?: string
  existingSkillVersion?: number
  suggestedSlug?: string
  /** Whether the viewer may publish a new version directly (skill_conflict only). */
  canDirectEdit?: boolean
  allowedOptionIds: readonly string[]
  manifest: SkillDecisionManifest
  createdAt: number
  /** Epoch ms after which the token no longer resolves. */
  expiresAt: number
}

/** D6: a decision token lives for 24 hours, then it is gone. */
export const APP_DECISION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

const registry = new Map<string, AppDecisionToken>()

/** Registers a decision token; sweeps expired entries first. */
export function registerAppDecisionToken(token: AppDecisionToken): AppDecisionToken {
  sweepExpiredAppDecisionTokens()
  registry.set(token.transferId, token)
  return token
}

export interface AppDecisionTokenScope {
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
}

/**
 * Resolves a decision token WITHOUT consuming it. Returns null when the id is
 * unknown, the token expired, or the caller's scope (session / workspace /
 * space / project) does not match — every one of those is the same "this
 * decision can no longer be trusted" outcome (D6).
 */
export function getAppDecisionToken(
  transferId: string,
  scope: AppDecisionTokenScope,
): AppDecisionToken | null {
  sweepExpiredAppDecisionTokens()
  const token = registry.get(transferId)
  if (!token) return null
  if (token.sessionId !== scope.sessionId) return null
  if (token.workspaceId !== scope.workspaceId) return null
  if (token.productSpaceId !== scope.productSpaceId) return null
  if (token.projectId !== scope.projectId) return null
  return token
}

/**
 * One-shot consumption: resolves under the SAME scope rules as
 * {@link getAppDecisionToken} and deletes the token in the same breath, so a
 * replayed answer can never resolve twice (D6).
 */
export function consumeAppDecisionToken(
  transferId: string,
  scope: AppDecisionTokenScope,
): AppDecisionToken | null {
  const token = getAppDecisionToken(transferId, scope)
  if (!token) return null
  registry.delete(transferId)
  return token
}

/** Drops every token of one session (session delete / stop / archive hooks). */
export function invalidateAppDecisionTokensForSession(sessionId: string): number {
  let removed = 0
  for (const [id, token] of registry) {
    if (token.sessionId === sessionId) {
      registry.delete(id)
      removed += 1
    }
  }
  return removed
}

/**
 * Drops ONE token by id regardless of scope — used when a question can never
 * be answered (mutex rejection at landing): the token must not linger for 24h.
 */
export function dropAppDecisionToken(transferId: string): void {
  registry.delete(transferId)
}

/** Test seam — clears every registration. */
export function resetAppDecisionRegistryForTests(): void {
  registry.clear()
}

function sweepExpiredAppDecisionTokens(): void {
  const now = Date.now()
  for (const [id, token] of registry) {
    if (token.expiresAt <= now) registry.delete(id)
  }
}
