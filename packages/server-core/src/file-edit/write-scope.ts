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
import { realpathSync } from 'node:fs'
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

/**
 * POO-450 review (漏派): macOS symlinks `/var` → `/private/var` (and `home`
 * may be a symlink) — the realPath candidate arrives RESOLVED, so comparing
 * it against the unresolved `tmpdir()`/`homedir()` strings judged a temp
 * file out-of-scope of ITSELF. Resolve the territory roots the same way.
 */
function realpathSafeSync(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

/** realpath 容忍缺失叶路径：解析最深存在祖先并接回余段（POO-628 cnb-76e
 *  归因收口）。候选路径在「新文件写入」时叶不存在，简单回退会把原始串
 *  （/var/…）与已解析的领地目录（/private/var/…）比较——macOS 符号链接
 *  TMPDIR 下 own 误判 blocked。候选与领地必须同一解析策略（与
 *  write-pipeline.ts 的 realpathSafeThroughParents 同一形状）。 */
function realpathThroughParents(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    /* fall through: walk up to the deepest existing ancestor */
  }
  const parts = p.split('/')
  for (let cut = parts.length - 1; cut > 1; cut -= 1) {
    const head = parts.slice(0, cut).join('/')
    try {
      return realpathSync.native(head) + p.slice(head.length)
    } catch {
      /* keep walking up */
    }
  }
  return p
}

/** `~/.polo-ai` internals are off limits except the caller's session dir.
 * CONFIG_DIR resolves like every other root — a tempdir-shaped config dir
 * (POLO_AI_CONFIG_DIR under /var) would silently stop matching once the
 * candidate is resolved. */
function isConfigInternal(realPath: string, ctx: WriteScopeContext): boolean {
  const configRoot = realpathSafeSync(CONFIG_DIR)
  if (!within(realPath, configRoot)) return false
  return !within(realPath, ctx.sessionDir ?? '')
}

export function resolveWriteScope(realPath: string, ctx: WriteScopeContext = {}): {
  scope: FileWriteScope
  reason?: 'out-of-scope' | 'config-internal' | 'classifier-error' | 'classifier-restricted'
} {
  if (!isAbsolute(realPath)) return { scope: 'blocked', reason: 'out-of-scope' }
  // Both sides resolved: an unresolved candidate (e.g. a `/tmp/…` shape on
  // macOS whose real bytes live under `/private/tmp`) must not fall outside
  // its own territory either. 缺失叶走父链回退（POO-628：新文件写入时候选
  // 停在原始串，与已解析领地目录形状失配→own 误判 blocked）。
  const p = normalize(realpathThroughParents(realPath))
  const home = realpathSafeSync(homedir())
  const temp = realpathSafeSync(tmpdir())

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
