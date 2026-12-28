/**
 * POO-576 U3 — the lark-cli home SHORT ENTRY (Electron main only).
 *
 * The official Feishu tool (lark-cli) builds its local event-bus socket at
 * `<HOME>/.lark-cli/events/cli_<16hex>/bus.sock` — a path with a FIXED 47-byte
 * suffix. Unix socket paths are capped by the OS (macOS 104, Linux 107
 * bytes), so a deep real instance home makes the daemon fail to start
 * (`failed to start event bus daemon: bus did not become ready within 3s`,
 * exit 5) and the connect can never turn green.
 *
 * The fix (experiment-verified): keep the login directory where it is. Only
 * when the REAL home cannot fit, create a private directory in the system
 * temp root holding one symlink `h` → real home, and use the LINK path as
 * HOME — the CLI does not resolve HOME symlinks, so every path it builds
 * under the link stays short while the files land in the real directory
 * (a 193-byte home that never boots the daemon goes `[event] ready` within
 * seconds through the entry; a NEW entry still sees and stops an old
 * background daemon). The entry path itself is SELF-CHECKED to leave room
 * for the socket suffix (see below) — an entry that cannot fit is refused,
 * never half-working.
 *
 * POO-576 review round:
 *  - The entry lives at a STABLE per-instance path
 *    `<tmpRoot>/polo-lark-<sha256(realHome) first 12 hex>` — os.tmpdir() on
 *    macOS is itself deep (/var/folders/...), so the default root prefers
 *    `/tmp` (writability-probed; statSync FOLLOWS the symlink — lstat would
 *    misread darwin's /tmp → private/tmp symlink as "not a directory") and
 *    the entry path is SELF-CHECKED after creation (`link + socket suffix ≤
 *    limit`; FROOT-06's "the temp root itself is too long" → LarkCliHomeError
 *    with kind 'path_too_long', never a half-built entry).
 *  - A pre-existing entry is verified (owner + symlink + target) and a
 *    mismatch FAILS CLOSED (LarkCliHomeError, kind 'tool_error') — a foreign
 *    directory is never silently taken over (FROOT-11: the same instance must
 *    resolve to the SAME entry across launches).
 *
 * Discipline:
 *  - win32 limit is unknown → treated as unlimited (no entry, no self-check).
 *  - The temp cleaner wipes entries untouched for 3 days → `ensureLarkCliHome`
 *    refreshes the alias dir and the link access times on EVERY official-tool
 *    call (and every channel health-probe tick), rebuilding a cleaned entry at
 *    the same path.
 *  - `disposeLarkCliHome` removes ONLY the alias dir; the real home is never
 *    touched here (the scorched-earth burn lives in the driver).
 */

import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, lutimesSync, mkdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The fixed byte length of the socket path the CLI appends to its HOME
 * (`/.lark-cli/events/cli_<16hex>/bus.sock` — measured on lark-cli 1.0.101).
 */
export const LARK_CLI_SOCKET_SUFFIX_BYTES = 47

/** The single symlink inside the alias dir (`<aliasDir>/h` → real home). */
const ALIAS_LINK_NAME = 'h'

/**
 * The unix-socket path length cap per platform, MINUS ONE (the NUL terminator
 * sun_path reserves — POO-576 review: conservative on both darwin and linux).
 * darwin: sun_path[104] → 103; linux: sun_path[108] → 107-1 = 106. Other
 * platforms have no verified cap → unlimited (never alias, never self-check).
 */
export function platformSocketPathLimit(platform: NodeJS.Platform = process.platform): number {
  if (platform === 'darwin') return 103
  if (platform === 'linux') return 106
  return Number.POSITIVE_INFINITY
}

/**
 * The alias entry could not be provided (created / verified / rebuilt).
 * `kind` feeds the connect failure's coarse detail bucket: 'path_too_long'
 * ONLY for the entry-path length self-check (the too-long-temp-root family);
 * every other unavailability (unwritable root, foreign/tampered entry, …)
 * is 'tool_error'.
 */
export class LarkCliHomeError extends Error {
  readonly code = 'alias_unavailable'
  readonly kind: 'path_too_long' | 'tool_error'

  constructor(message: string, kind: 'path_too_long' | 'tool_error' = 'tool_error') {
    super(message)
    this.name = 'LarkCliHomeError'
    this.kind = kind
  }
}

/** Where the official tool should run from, and whether an alias is in play. */
export interface LarkCliHomePlan {
  /** The HOME to spawn with — the real home, or the alias link path. */
  home: string
  /** The temp alias dir (present ONLY when usedAlias). */
  aliasDir?: string
  usedAlias: boolean
  /** The untouched instance home the alias points at. */
  realHome: string
}

/**
 * Test seam: redirect the alias temp root (default: `/tmp` when writable,
 * else os.tmpdir()). `null` restores the default. The driver tests use this
 * to observe entries and to point the resolver at an unwritable directory
 * (FROOT-06).
 */
let testTmpRoot: string | null = null

export function setLarkCliTmpRootForTests(dir: string | null): void {
  testTmpRoot = dir
}

/**
 * The DEFAULT alias root prefers `/tmp` (a SHORT path — os.tmpdir() on macOS
 * is a deep /var/folders/... tree that can itself overflow the entry budget),
 * falling back to os.tmpdir() when /tmp is not a writable directory. The
 * directory check uses statSync (FOLLOWS symlinks): on darwin /tmp IS a
 * symlink to /private/tmp, and an lstat check would misclassify it as
 * "not a directory" — silently disabling the whole short-entry mechanism.
 */
function defaultAliasTmpRoot(): string {
  try {
    accessSync('/tmp', constants.W_OK)
    if (statSync('/tmp').isDirectory()) return '/tmp'
  } catch {
    // Fall through to os.tmpdir().
  }
  return tmpdir()
}

function aliasTmpRoot(): string {
  return testTmpRoot ?? defaultAliasTmpRoot()
}

/**
 * The STABLE entry name for one real home (POO-576 review, FROOT-11): the
 * same instance resolves to the SAME entry path across launches, restarts
 * and machines — a new entry can see and stop an old background daemon.
 */
export function larkCliAliasDirName(realHome: string): string {
  return `polo-lark-${createHash('sha256').update(realHome, 'utf8').digest('hex').slice(0, 12)}`
}

function aliasLinkPath(aliasDir: string): string {
  return join(aliasDir, ALIAS_LINK_NAME)
}

/** The alias dir must be a directory owned by the CURRENT user (defense in depth). */
function verifyAliasDirOwnership(aliasDir: string): void {
  const stat = lstatSync(aliasDir)
  if (!stat.isDirectory()) {
    throw new Error(`alias entry is not a directory: ${aliasDir}`)
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`alias entry is not owned by the current user: ${aliasDir}`)
  }
}

/**
 * Resolve the HOME for one official-tool session. Fits → the real home as-is;
 * too long → the STABLE private alias dir (`polo-lark-<sha256(realHome)…>`)
 * with a `h` symlink to the real home. A pre-existing dir is VERIFIED (owner,
 * symlink, target) — a mismatch fails closed (`LarkCliHomeError`), never a
 * silent takeover. After creation the entry path is self-checked against the
 * socket budget: `link + suffix ≤ limit`, else the entry is cleaned up and
 * `LarkCliHomeError` throws (the temp root itself is too long — FROOT-06).
 */
export function resolveLarkCliHome(realHome: string, opts?: { limitBytes?: number }): LarkCliHomePlan {
  const limit = opts?.limitBytes ?? platformSocketPathLimit()
  if (Buffer.byteLength(realHome, 'utf8') + LARK_CLI_SOCKET_SUFFIX_BYTES <= limit) {
    // Fits (win32's Infinity lands here too) — no entry, no self-check.
    return { home: realHome, usedAlias: false, realHome }
  }

  let aliasDir = ''
  let createdHere = false
  try {
    aliasDir = join(aliasTmpRoot(), larkCliAliasDirName(realHome))
    let stat: ReturnType<typeof lstatSync> | null = null
    try {
      stat = lstatSync(aliasDir)
    } catch {
      stat = null
    }
    if (!stat) {
      // Fresh creation (0o700 — private by construction). The parent root
      // must already exist: a missing root is an LarkCliHomeError, not a
      // surprise mkdir outside the sanctioned temp roots.
      mkdirSync(aliasDir, { mode: 0o700 })
      createdHere = true
      verifyAliasDirOwnership(aliasDir)
      symlinkSync(realHome, aliasLinkPath(aliasDir), 'dir')
    } else {
      // Fail-closed verification of the pre-existing entry — a foreign or
      // tampered directory is NEVER taken over.
      verifyAliasDirOwnership(aliasDir)
      let link: ReturnType<typeof lstatSync>
      try {
        link = lstatSync(aliasLinkPath(aliasDir))
      } catch {
        throw new Error('alias entry exists but its link is missing')
      }
      if (!link.isSymbolicLink()) {
        throw new Error('alias entry link is not a symlink')
      }
    }
    if (readlinkSync(aliasLinkPath(aliasDir)) !== realHome) {
      throw new Error('alias link does not point at the real home')
    }
    // POO-576 review (FROOT-06): the entry path itself must leave room for
    // the CLI's fixed 47-byte socket suffix. os.tmpdir() on macOS is deep —
    // an overflowing entry is useless; clean it up and fail honestly with
    // the path_too_long detail kind (length problems are THE path_too_long
    // bucket; every other unavailability is tool_error).
    const linkPath = aliasLinkPath(aliasDir)
    if (Buffer.byteLength(linkPath, 'utf8') + LARK_CLI_SOCKET_SUFFIX_BYTES > limit) {
      throw new LarkCliHomeError(
        `alias entry path too long (${Buffer.byteLength(linkPath, 'utf8') + LARK_CLI_SOCKET_SUFFIX_BYTES} > ${limit} bytes): ${linkPath}`,
        'path_too_long',
      )
    }
  } catch (error) {
    // Never leave a half-built entry behind (the real home is not touched).
    // A pre-existing foreign dir is left alone — only OUR creation is reaped.
    if (createdHere && aliasDir) {
      try {
        rmSync(aliasDir, { recursive: true, force: true })
      } catch {
        // Cleanup is best-effort; the throw below carries the real cause.
      }
    }
    // The rewrap PRESERVES the detail kind: the length self-check's
    // path_too_long must survive the "alias unavailable" wording.
    const kind = error instanceof LarkCliHomeError ? error.kind : 'tool_error'
    const message = error instanceof Error ? error.message : String(error)
    throw new LarkCliHomeError(`lark-cli home alias unavailable: ${message}`, kind)
  }
  return { home: aliasLinkPath(aliasDir), aliasDir, usedAlias: true, realHome }
}

/**
 * Refresh + repair the alias entry right before an official-tool call:
 * the link must exist and point at the SAME real home (rebuilt at the same
 * path otherwise), and both the alias dir and the link get their access
 * times refreshed so the 3-day temp cleaner never eats a live entry.
 * Throws `LarkCliHomeError` only when the entry cannot be provided at all;
 * the plain access-time refresh is best-effort.
 */
export function ensureLarkCliHome(plan: LarkCliHomePlan): void {
  if (!plan.usedAlias || !plan.aliasDir) return
  const { aliasDir, realHome } = plan
  const link = aliasLinkPath(aliasDir)

  // The temp cleaner may have removed the whole dir — recreate it at the
  // SAME path so plan.home (the link path) stays valid. A placeholder that
  // is NOT a current-user directory (foreign file/dir) is never reclaimed —
  // that is an LarkCliHomeError, not a silent takeover.
  let stat: ReturnType<typeof lstatSync> | null = null
  try {
    stat = lstatSync(aliasDir)
  } catch {
    stat = null
  }
  if (!stat) {
    try {
      mkdirSync(aliasDir, { recursive: true, mode: 0o700 })
      verifyAliasDirOwnership(aliasDir)
    } catch (error) {
      throw new LarkCliHomeError(
        `lark-cli home alias entry cannot be restored: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  } else {
    try {
      verifyAliasDirOwnership(aliasDir)
    } catch (error) {
      throw new LarkCliHomeError(
        `lark-cli home alias entry invalid: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // The link must exist and still point at the same real home.
  let linkOk = false
  try {
    linkOk = readlinkSync(link) === realHome
  } catch {
    linkOk = false
  }
  if (!linkOk) {
    try {
      rmSync(link, { force: true })
      symlinkSync(realHome, link, 'dir')
    } catch (error) {
      throw new LarkCliHomeError(
        `lark-cli home alias link cannot be restored: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // Keep the 3-day temp cleaner away (best-effort — a failed refresh must
  // not break a live official-tool call).
  const now = new Date()
  try {
    utimesSync(aliasDir, now, now)
  } catch {
    // Best-effort.
  }
  try {
    lutimesSync(link, now, now)
  } catch {
    // Best-effort (also covers platforms without lutimes support).
  }
}

/**
 * Drop the alias entry. Only ever removes the temp alias dir — the real home
 * (login state) is NEVER touched here; the driver owns its lifecycle.
 */
export function disposeLarkCliHome(plan: LarkCliHomePlan): void {
  if (!plan.usedAlias || !plan.aliasDir) return
  try {
    rmSync(plan.aliasDir, { recursive: true, force: true })
  } catch {
    // Best-effort: a locked alias dir must not fail the session teardown.
  }
}
