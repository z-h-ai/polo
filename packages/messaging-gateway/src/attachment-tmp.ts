/**
 * POO-552 (U5/D3) — tmp discipline for inbound chat media.
 *
 * Adapters download chat blobs into the OS tmpdir under WELL-KNOWN PREFIXES
 * (`lark-` since U2, `polo-ai-messaging-` from the Telegram adapter,
 * `polo-ai-wa-` from the WhatsApp worker) and hand the path to the gateway
 * as `IncomingAttachment.localPath`. The gateway owns the file's lifecycle
 * from there (Plan §3 tmp 纪律):
 *
 *   - Router.route and the managed-platform sendToSession wrap their whole
 *     body in try/finally and call {@link cleanupInboundTmpFiles} on EVERY
 *     exit — reject, unbound, ingest failure, success — so a rejected or
 *     un-routeable media message never leaks its bytes (易错清单 2).
 *   - Gateway.start sweeps leftovers older than {@link INBOUND_TMP_MAX_AGE_MS}
 *     (crashes between download and route leave files nobody owns).
 *
 * Deletion is deliberately narrow: only REGULAR files (lstat — a symlink
 * name is never followed), only DIRECT children of the OS tmpdir, only the
 * known prefixes. Anything else — subdirectories, foreign files, symlinked
 * names — is never touched, even when it rode in as a `localPath`.
 */

import { lstat, readdir, unlink } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { IncomingMessage, MessagingLogger } from './types'

/**
 * The tmp-name prefixes this gateway family writes. Keep in lockstep with
 * the adapters' download helpers — a new prefix here means a new adapter
 * media wave landed without updating this list (Plan 附录 A wave table).
 */
export const INBOUND_TMP_PREFIXES = ['lark-', 'polo-ai-messaging-', 'polo-ai-wa-'] as const

/** A leftover older than this is garbage from a dead process (Plan §3: 24h). */
export const INBOUND_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * The canonical tmpdir parent — realpathed because macOS reports
 * `/var/folders/...` while the files actually live under
 * `/private/var/folders/...`, and a string-compare against the unresolved
 * form would misclassify every real adapter file. Falls back to the
 * unresolved form when realpath fails.
 */
function inboundTmpParent(): string {
  const base = resolve(tmpdir())
  try {
    return realpathSync(base)
  } catch {
    return base
  }
}

/**
 * True when `filePath` is a name this gateway is allowed to delete: a
 * direct child of the OS tmpdir carrying a known prefix. `localPath` values
 * that fail this check are never unlinked — cleanup and sweep share it.
 */
export function isInboundTmpCandidate(filePath: string): boolean {
  if (!filePath || !isAbsolute(filePath)) return false
  const name = basename(filePath)
  if (!INBOUND_TMP_PREFIXES.some((prefix) => name.startsWith(prefix))) return false
  return resolve(dirname(filePath)) === inboundTmpParent()
}

/**
 * The distinct absolute tmp paths an inbound message carries. Collected
 * BEFORE any routing decision so every exit (including rejects, where the
 * attachments are never read) can clean them.
 */
export function collectInboundTmpPaths(msg: IncomingMessage): string[] {
  const paths: string[] = []
  for (const attachment of msg.attachments ?? []) {
    const localPath = attachment.localPath
    if (localPath && isAbsolute(localPath) && !paths.includes(localPath)) paths.push(localPath)
  }
  return paths
}

/**
 * Delete every deletable tmp file the message carried. Best-effort and
 * read-only in effect: a file that fails the candidate check, is not a
 * regular file (directory, symlink, fifo — lstat never follows), or was
 * already removed, is skipped; unlink failures are logged, never thrown.
 * POO-665: a MISSING file (ENOENT) is silently skipped — with the merge
 * layer one batch may be cleaned twice (the sendToSession exit AND a
 * flushed duplicate path), and the second pass must not warn.
 */
export async function cleanupInboundTmpFiles(
  msg: IncomingMessage,
  log?: MessagingLogger,
): Promise<void> {
  for (const path of collectInboundTmpPaths(msg)) {
    if (!isInboundTmpCandidate(path)) continue
    try {
      const info = await lstat(path)
      if (!info.isFile()) continue
      await unlink(path)
      log?.info('inbound chat tmp file removed', {
        event: 'inbound_tmp_removed',
        // basename only — tmp paths carry no secrets, but the log is shared.
        tmpName: basename(path),
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue
      log?.warn('failed to remove inbound chat tmp file', {
        event: 'inbound_tmp_remove_failed',
        tmpName: basename(path),
        error: err,
      })
    }
  }
}

/**
 * Startup sweep: unlink known-prefix REGULAR files sitting directly in the
 * tmpdir whose mtime is older than {@link INBOUND_TMP_MAX_AGE_MS}. Recent
 * files belong to a live turn and stay. Returns the removed count for the
 * startup log line. Never throws.
 */
export async function sweepStaleInboundTmp(log?: MessagingLogger): Promise<number> {
  const parent = inboundTmpParent()
  let entries: string[]
  try {
    entries = await readdir(parent)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of entries) {
    if (!INBOUND_TMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue
    const fullPath = join(parent, name)
    try {
      const info = await lstat(fullPath)
      if (!info.isFile()) continue
      if (Date.now() - info.mtimeMs < INBOUND_TMP_MAX_AGE_MS) continue
      await unlink(fullPath)
      removed += 1
    } catch {
      // A file that vanished mid-sweep or refuses deletion stays — best effort.
    }
  }
  log?.info('inbound chat tmp startup sweep complete', {
    event: 'inbound_tmp_sweep',
    removed,
  })
  return removed
}
