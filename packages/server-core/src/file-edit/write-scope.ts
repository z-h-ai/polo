/**
 * POO-450 (U2): the write pipeline's scope decision — WHERE a path may be
 * written, decided WITHOUT the read-side classifier's fail-open (the plan
 * explicitly overrides it here: a classifier error must BLOCK, never allow).
 *
 *   own      — inside the session dir / workspace dir / project local dir /
 *              working directory (the caller's own territory).
 *   external — a POO-425 `confirm` target of kind `personal_folder` only.
 *              Writable after a grant (LocalFileEditPermissionCard, UEE-31).
 *   blocked  — everything else: another app's territory, another project,
 *              `~/.polo-ai` internals (except the caller's session dir),
 *              classifier errors, computer-scope targets.
 */

import { isAbsolute, normalize } from 'path'
import { homedir, tmpdir } from 'os'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import { classifySinglePathStrict, type LocalAccessScopeContext } from '@polo-ai/shared/agent/core/local-access-scope'

export type FileWriteScope = 'own' | 'external' | 'blocked'

export interface WriteScopeContext extends LocalAccessScopeContext {
  /** The session artifacts dir (own territory; usually under CONFIG_DIR). */
  sessionDir?: string
  /** Workspace directory (own territory). */
  workspaceDir?: string
  /** The project files' local copy root (own territory). */
  projectLocalDir?: string
  /** The session's working directory (own territory). */
  workingDirectory?: string
}

function within(child: string, parent: string | undefined): boolean {
  if (!parent) return false
  if (child === parent) return true
  return child.startsWith(parent.endsWith('/') ? parent : parent + '/')
}

/** `~/.polo-ai` internals are off limits except the caller's session dir. */
function isConfigInternal(realPath: string, ctx: WriteScopeContext): boolean {
  if (!within(realPath, CONFIG_DIR)) return false
  return !within(realPath, ctx.sessionDir ?? '')
}

export function resolveWriteScope(realPath: string, ctx: WriteScopeContext = {}): {
  scope: FileWriteScope
  reason?: 'out-of-scope' | 'config-internal' | 'classifier-error' | 'classifier-restricted'
} {
  if (!isAbsolute(realPath)) return { scope: 'blocked', reason: 'out-of-scope' }
  const p = normalize(realPath)
  const home = homedir()
  const temp = tmpdir()

  // Own territory first — includes the project's local file copies and the
  // session dir even though the latter lives under CONFIG_DIR.
  if (within(p, ctx.sessionDir ?? '') || within(p, ctx.workspaceDir ?? '') ||
      within(p, ctx.projectLocalDir ?? '') || within(p, ctx.workingDirectory ?? '')) {
    return { scope: 'own' }
  }
  if (isConfigInternal(p, ctx)) return { scope: 'blocked', reason: 'config-internal' }
  // Outside every allowed read root (home ∪ temp) — validateFilePath would
  // reject reads here too; keep the pipeline's verdict independent.
  if (!within(p, home) && !within(p, temp)) return { scope: 'blocked', reason: 'out-of-scope' }

  let result
  try {
    // The STRICT entry: a classifier internal error THROWS here (the shared
    // read-side entry fails open; the write side must not — review P1-1).
    result = classifySinglePathStrict(p, ctx)
  } catch {
    return { scope: 'blocked', reason: 'classifier-error' }
  }
  if (result.action === 'allow') return { scope: 'own' }
  if (result.action === 'confirm' && result.target?.kind === 'personal_folder') {
    return { scope: 'external' }
  }
  return { scope: 'blocked', reason: 'classifier-restricted' }
}
