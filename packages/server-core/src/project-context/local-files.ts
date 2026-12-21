import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'

import { CONFIG_DIR } from '@polo-ai/shared/config'
// POO-365: the project-files root literal lives in the shared access-scope
// classifier so the guard and the fetch flow can never drift apart.
import { LOCAL_PROJECT_FILES_ROOT } from '@polo-ai/shared/agent/core/local-access-scope'

/**
 * POO-261 C6 / D10 — the on-device project folder, maintained entirely on the
 * trusted side.
 *
 * Every project file an Agent (or the 「下载到本机」 menu action) fetches lands
 * under `<root>/<企业空间名>/<项目名>/<文件名>` (root defaults to
 * `~/Polo/项目文件/`). The rules that keep this safe and stable:
 *
 * - the renderer NEVER supplies a path component (交接红线⑦): space and
 *   project names arrive from the trusted session context, file names from
 *   the admin asset record, all sanitized here;
 * - the registry (`${CONFIG_DIR}/project-files/<productSpaceId>.json`)
 *   assigns each asset its on-disk name ONCE — later fetches of the SAME
 *   version reuse it (`reused: true`), a NEWER version overwrites it in
 *   place via an atomic `rename`. Newness is judged ONLY by the registered
 *   version number, never a content hash (an Agent may legitimately edit the
 *   local copy in place — hashing would clobber that work, 交接红线⑥);
 * - a project's deletion on the server never deletes local copies, and a
 *   name change never migrates them — the registry path stays fixed;
 * - bytes stream through a `.name.part` temp file whose sha256 is computed
 *   WHILE writing; a version that carries a checksum must match or the temp
 *   file is discarded. Publish is an atomic `rename` inside the project
 *   folder, containment re-proven before the write.
 */

/** The ONLY root project files may land in — decided by THIS process. */
let localRootOverride: string | null = null

/** Test seam: pin the local root so containment/symlink behavior is
 * observable without touching the user's real project folder. */
export function setProjectContextLocalRootForTests(root: string | null): void {
  localRootOverride = root
}

/** The registry directory under the app config dir. */
let registryDirOverride: string | null = null

/** Test seam: pin the registry directory so registry behavior (corruption
 * recovery, collision bookkeeping) is observable without touching the real
 * app config dir. */
export function setProjectContextRegistryDirForTests(dir: string | null): void {
  registryDirOverride = dir
}

async function projectFilesRoot(): Promise<string> {
  // POO-365: single source of truth — `~/Polo/项目文件` is spelled in the
  // shared access-scope classifier (LOCAL_PROJECT_FILES_ROOT); the `~/`
  // prefix is stripped here because this side wants the absolute form.
  const requested = localRootOverride ?? path.join(homedir(), LOCAL_PROJECT_FILES_ROOT.replace(/^~\/?/, ''))
  // P3 review: NO mkdir here — the >50 MB gate must be able to answer
  // needs-confirm without leaving ANY trace (the root directory included).
  // The publish step's recursive mkdir creates root/space/project in one go;
  // the loose realpath keeps the containment spelling consistent for a root
  // that does not exist yet.
  return realpathLoose(requested)
}

/**
 * POO-365: resolve the LOCAL directory of ONE session's own project —
 * `<root>/<spaceFolder>/<projectFolder>` from that space's registry.
 *
 * Used by the SessionManager to hand the session's own project dir to the
 * agent's access-scope guard as OWN TERRITORY. Isolation is decided HERE and
 * only here: a session sees its own (productSpaceId, projectId) pair — never
 * another space's or another project's directory. Returns null when the
 * session is not a project session, or the registry has no folders assigned
 * yet (nothing was ever fetched for it — the guard then falls back to the
 * root-level rules, and the first fetch will create the directories).
 */
export async function resolveSessionProjectLocalDir(
  productSpaceId: string | undefined,
  projectId: string | undefined,
): Promise<string | null> {
  if (!productSpaceId || !projectId) return null
  const registry = await readRegistry(productSpaceId)
  const project = registry.projects[projectId]
  if (!registry.spaceFolder || !project?.folder) return null
  const root = await projectFilesRoot()
  return realpathLoose(path.join(root, registry.spaceFolder, project.folder))
}

function registryDir(): string {
  return registryDirOverride ?? path.join(CONFIG_DIR, 'project-files')
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

interface LocalFileRecord {
  /** Absolute path assigned once at first fetch — later fetches reuse it. */
  path: string
  version: number
  fetchedAt: string
  /**
   * POO-385 review F7: the ASSET's display name (the server's truth), not
   * the on-disk spelling — a local-first read must answer the same name the
   * admin read would. Absent on pre-F7 records (tolerated below: the on-disk
   * basename stands in, the exact old behavior until the record is rewritten).
   */
  name?: string
  /** POO-385 review F7: 'fact' when the registered version was confirmed
   * server-side; else 'material'. Absent on pre-F7 records → 'material'. */
  layer?: 'fact' | 'material'
}

interface ProjectRecord {
  folder: string
  files: Record<string, LocalFileRecord>
}

interface SpaceRegistry {
  spaceFolder: string
  projects: Record<string, ProjectRecord>
}

const EMPTY_REGISTRY = (): SpaceRegistry => ({ spaceFolder: '', projects: {} })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The registry is derivable state — a corrupt file is REBUILT (D10), never
 * trusted: every field is validated structurally, anything else reads as
 * empty and the next successful fetch rewrites the file atomically. */
async function readRegistry(productSpaceId: string): Promise<SpaceRegistry> {
  try {
    const raw = await readFileUtf8(registryFilePathFor(productSpaceId))
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return EMPTY_REGISTRY()
    const projectsRaw = isRecord(parsed.projects) ? parsed.projects : {}
    const projects: Record<string, ProjectRecord> = {}
    for (const [projectId, projectValue] of Object.entries(projectsRaw)) {
      if (!isRecord(projectValue)) continue
      const filesRaw = isRecord(projectValue.files) ? projectValue.files : {}
      const files: Record<string, LocalFileRecord> = {}
      for (const [assetId, fileValue] of Object.entries(filesRaw)) {
        if (!isRecord(fileValue)) continue
        if (typeof fileValue.path !== 'string' || fileValue.path.length === 0) continue
        if (typeof fileValue.version !== 'number' || !Number.isInteger(fileValue.version) || fileValue.version < 1) continue
        // F7 migration tolerance: pre-F7 records carry neither field — the
        // reader (`lookupProjectFileLocal`) answers name=basename /
        // layer='material' for them, exactly the old behavior.
        const record: LocalFileRecord = {
          path: fileValue.path,
          version: fileValue.version,
          fetchedAt: typeof fileValue.fetchedAt === 'string' ? fileValue.fetchedAt : '',
        }
        if (typeof fileValue.name === 'string' && fileValue.name) record.name = fileValue.name
        if (fileValue.layer === 'fact' || fileValue.layer === 'material') record.layer = fileValue.layer
        files[assetId] = record
      }
      projects[projectId] = {
        folder: typeof projectValue.folder === 'string' ? projectValue.folder : '',
        files,
      }
    }
    return {
      spaceFolder: typeof parsed.spaceFolder === 'string' ? parsed.spaceFolder : '',
      projects,
    }
  } catch {
    return EMPTY_REGISTRY()
  }
}

async function readFileUtf8(filePath: string): Promise<string> {
  return readFile(filePath, 'utf8')
}

function registryFilePathFor(productSpaceId: string): string {
  // The space id is a server identifier; anything outside the safe charset
  // becomes an underscore so it can never traverse or hide the file.
  const safe = productSpaceId.replace(/[^A-Za-z0-9._-]/g, '_')
  return path.join(registryDir(), `${safe}.json`)
}

/** Temp file + rename — a crash mid-write can never corrupt the registry. */
async function writeRegistryAtomic(productSpaceId: string, registry: SpaceRegistry): Promise<void> {
  const dir = registryDir()
  await mkdir(dir, { recursive: true })
  const file = registryFilePathFor(productSpaceId)
  const temp = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`)
  await writeFile(temp, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
  try {
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/* ------------------------------------------------------------------ */
/* First-assignment notification (POO-375 / D2)                        */
/* ------------------------------------------------------------------ */

/**
 * POO-375: invoked by the fetch flow AFTER the registry FIRST assigns the
 * on-disk space/project folders for a (productSpaceId, projectId) pair.
 * Sessions whose agents were created before that first fetch resolved their
 * project local dir as `null` (own-territory for the local project dir was
 * never effective for them); the listener (SessionManager) uses this to
 * backfill those agents. POO-375 (P3 review): the listener may be async and
 * the fetch flow AWAITS it — a fetch returning must imply the backfill
 * already ran (or failed best-effort), never still being in flight. Sync
 * listeners keep working; a throwing/rejecting listener is swallowed here
 * (the backfill is a guard upgrade, never a fetch failure) and must also
 * survive on its own.
 */
type ProjectFolderAssignedNotifier = (productSpaceId: string, projectId: string) => void | Promise<void>

let projectFolderAssignedNotifier: ProjectFolderAssignedNotifier | null = null

export function setProjectFolderAssignedNotifier(notifier: ProjectFolderAssignedNotifier | null): void {
  projectFolderAssignedNotifier = notifier
}

async function notifyProjectFolderAssigned(productSpaceId: string, projectId: string): Promise<void> {
  try {
    await projectFolderAssignedNotifier?.(productSpaceId, projectId)
  } catch (error) {
    // The backfill is a guard upgrade — never a fetch failure.
    console.warn('[project-context] project folder assigned notifier failed:', error)
  }
}

/* ------------------------------------------------------------------ */
/* Registry mutex (per productSpaceId)                                 */
/* ------------------------------------------------------------------ */

/**
 * The registry read-modify-write cycle is NOT atomic across concurrent
 * callers: two fetches that interleave read both see an empty/older
 * registry and the last `writeRegistryAtomic` silently drops the other's
 * record. Each space's fetches therefore run through a per-space promise
 * chain — one read-modify-write at a time, in arrival order, failures never
 * break the chain. Distinct spaces stay independent (and stay parallel).
 */
const registryLocks = new Map<string, Promise<unknown>>()

function withRegistryLock<T>(productSpaceId: string, task: () => Promise<T>): Promise<T> {
  const previous = registryLocks.get(productSpaceId) ?? Promise.resolve()
  const run = previous.then(task, task)
  // The chain carries a never-rejecting tail so a failed fetch cannot turn
  // the NEXT queued fetch into an unhandled rejection.
  const tail: Promise<unknown> = run.then(() => undefined, () => undefined)
  registryLocks.set(productSpaceId, tail)
  void tail.then(() => {
    if (registryLocks.get(productSpaceId) === tail) registryLocks.delete(productSpaceId)
  })
  return run
}

/* ------------------------------------------------------------------ */
/* Cross-registry space-folder names (F1)                              */
/* ------------------------------------------------------------------ */

/**
 * Space folders that are ALREADY claimed by other spaces' registries, folded
 * to lowercase — mac/win filesystems compare case-insensitively, so
 * `Team Files` and `team files` would land in one folder and overwrite each
 * other's files. Every `<productSpaceId>.json` in the registry directory
 * contributes its `spaceFolder`; unreadable or corrupt files contribute
 * nothing (the next fetch there re-derives its own name).
 */
async function collectUsedSpaceFolders(): Promise<Set<string>> {
  const used = new Set<string>()
  let entries: string[]
  try {
    entries = await readdir(registryDir())
  } catch {
    return used
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.')) continue
    try {
      const parsed: unknown = JSON.parse(await readFileUtf8(path.join(registryDir(), entry)))
      if (isRecord(parsed) && typeof parsed.spaceFolder === 'string' && parsed.spaceFolder.length > 0) {
        used.add(parsed.spaceFolder.toLowerCase())
      }
    } catch {
      // Not ours to judge — an unreadable registry claims no name.
    }
  }
  return used
}

/* ------------------------------------------------------------------ */
/* Path-component sanitization (D10)                                   */
/* ------------------------------------------------------------------ */

const FOLDER_NAME_MAX_CHARS = 60
const FILE_NAME_MAX_BYTES = 200

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/** 非法字符换空格、合并空白、NFC、去首尾点空格、Windows 保留名前加 `_`. */
function sanitizeNameComponent(raw: string): string {
  let name = raw.normalize('NFC')
  name = name.replace(/[/\\:*?"<>|]/g, ' ')
  name = name.replace(/[\u0000-\u001f\u007f]/g, ' ')
  name = name.replace(/\s+/g, ' ').trim()
  name = name.replace(/^[.\s]+|[.\s]+$/g, '')
  if (WINDOWS_RESERVED_NAME.test(name)) name = `_${name}`
  return name
}

/** 目录名截 60 字 (characters, D10). */
function truncateFolderName(name: string): string {
  if (name.length <= FOLDER_NAME_MAX_CHARS) return name
  return name.slice(0, FOLDER_NAME_MAX_CHARS).replace(/[.\s]+$/g, '')
}

/** 文件名按 UTF-8 ≤200 字节，超长截主名保扩展名 (D10). */
function truncateFileNameBytes(name: string): string {
  if (Buffer.byteLength(name, 'utf8') <= FILE_NAME_MAX_BYTES) return name
  const ext = path.extname(name)
  const hasExt = ext.length > 0 && ext.length < name.length
  const extPart = hasExt && Buffer.byteLength(ext, 'utf8') < FILE_NAME_MAX_BYTES ? ext : ''
  const main = extPart ? name.slice(0, name.length - ext.length) : name
  const mainBudget = FILE_NAME_MAX_BYTES - Buffer.byteLength(extPart, 'utf8')
  let sliced = Buffer.from(main, 'utf8').subarray(0, mainBudget).toString('utf8')
  // A cut inside a multi-byte sequence yields U+FFFD — drop the tail garbage,
  // then trailing whitespace/dots so the extension joins a clean stem.
  while (sliced.length > 0 && /[\uFFFD\s.]$/.test(sliced)) {
    sliced = sliced.slice(0, -1)
  }
  if (sliced.length === 0) return extPart ? `file${extPart}` : 'file'
  return `${sliced}${extPart}`
}

function sanitizeFolderName(raw: string, fallbackId: string): string {
  const cleaned = truncateFolderName(sanitizeNameComponent(raw))
  return cleaned || truncateFolderName(sanitizeNameComponent(fallbackId)) || fallbackId
}

function sanitizeFileName(raw: string, fallbackId: string): string {
  const cleaned = truncateFileNameBytes(sanitizeNameComponent(raw))
  if (cleaned) return cleaned
  const fallback = truncateFileNameBytes(sanitizeNameComponent(fallbackId))
  return fallback || fallbackId
}

/**
 * POO-385 review F8: a streamed sha256 over ONE existing file (1 MiB-class
 * chunks via the reader's own backpressure — the whole file is never held),
 * the same digest shape the `.part` writer computes while streaming.
 */
async function sha256OfFile(filePath: string): Promise<string> {
  const { createReadStream } = await import('node:fs')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/* ------------------------------------------------------------------ */
/* The fetch flow                                                      */
/* ------------------------------------------------------------------ */

export interface FetchProjectFileToLocalInput {
  productSpaceId: string
  projectId: string
  /** 企业空间名 — from the trusted session context, never the renderer. */
  spaceName: string
  /** 项目名 — from the session record's projectContext snapshot. */
  projectName: string
  assetId: string
  /** The asset's CURRENT server version (authoritative comparison base). */
  version: number
  /** The asset's display name — contributes the file name only. */
  fileName: string
  /** The version's checksum when the admin knows one; null skips verify. */
  checksumSha256: string | null
  /**
   * POO-385 review F7: the version's layer from the admin DTO
   * (`confirmedAt != null → 'fact'`); 'material' when absent.
   */
  layer?: 'fact' | 'material'
  /**
   * Lazy download grant — only invoked when bytes are actually needed.
   * POO-304 (D5): the grant may carry the file's `sizeBytes` (from the admin
   * download authorization) so the >50 MB gate below can ask BEFORE any byte
   * moves; an older admin that omits it simply skips the gate.
   */
  fetchDownload: () => Promise<{ url: string; sizeBytes?: number }>
  /**
   * POO-304 (D5): `true` = the >50 MB confirmation already happened (the
   * caller owns the dialog); `false`/absent = an oversized grant answers
   * `needs-confirm` without writing anything.
   */
  largeFileConfirmed?: boolean
  /** Bridges a granted response body to a node readable we own (same shape
   * as the admin-client download stream). */
  fetchBody?: (url: string) => Promise<ReadableStream<Uint8Array>>
}

/**
 * POO-304 (D5): the result is a union — the saved shape as before, or the
 * oversized gate's `needs-confirm` answer (the grant's byte size; nothing was
 * written, the registry holds no record, and the per-space serial chain was
 * released the moment this returned).
 */
export type FetchProjectFileToLocalResult =
  | { status: 'saved'; path: string; reused: boolean; /** 收口 (rule 15): the copy's byte size on the reused path — the render gates have no other blind spot. */ sizeBytes?: number }
  | { status: 'needs-confirm'; sizeBytes: number }

/**
 * Fetches one asset version into the project folder. Registry version equal
 * + file present → reuse; otherwise download → hash while writing → verify →
 * atomic rename over the (fixed) registered path → registry update.
 *
 * The whole read-modify-write cycle runs under the per-space registry mutex:
 * concurrent fetches of one space serialize (the second sees the first's
 * records), so its registry can never lose a record to a racing rewrite.
 */
export async function fetchProjectFileToLocal(input: FetchProjectFileToLocalInput): Promise<FetchProjectFileToLocalResult> {
  return withRegistryLock(input.productSpaceId, () => fetchProjectFileToLocalLocked(input))
}

/* ------------------------------------------------------------------ */
/* The shared placement flow (POO-385: fetch + upload register)        */
/* ------------------------------------------------------------------ */

/**
 * The identity + destination fields BOTH byte sources need. The fetch flow
 * adds its download grant/confirmation inputs on top; the upload register
 * flow adds its local source path.
 */
interface PlaceProjectFileInput {
  productSpaceId: string
  projectId: string
  /** 企业空间名 — from the trusted session context, never the renderer. */
  spaceName: string
  /** 项目名 — from the session record's projectContext snapshot. */
  projectName: string
  assetId: string
  /** The asset's CURRENT server version (authoritative comparison base). */
  version: number
  /** The asset's display name — contributes the file name only. */
  fileName: string
  /** The version's checksum when the admin knows one; null skips verify. */
  checksumSha256: string | null
  /**
   * POO-385 review F7: the version's layer, derived by the caller from the
   * admin DTO (`confirmedAt != null → 'fact'`); 'material' when absent.
   */
  layer?: 'fact' | 'material'
}

/**
 * The byte source `placeProjectFileLocked` pulls from AFTER the reuse
 * judgment (a reuse never touches it). `needs-confirm` rides through
 * verbatim — the fetch flow's >50 MB gate — and leaves NOTHING on disk.
 */
type PlaceOpenBytesResult =
  | { kind: 'stream'; body: ReadableStream<Uint8Array> }
  | { status: 'needs-confirm'; sizeBytes: number }

type PlaceProjectFileResult =
  | { status: 'saved'; path: string; reused: boolean; sizeBytes?: number }
  | { status: 'needs-confirm'; sizeBytes: number }
  /** The streamed bytes failed the checksum — the temp file is gone, the
   * registry holds no record. Fetch throws; register skips. */
  | { status: 'checksum_mismatch' }
  /** Register-only: the uploaded source IS the registered destination —
   * copying it onto itself would needlessly replace the Agent's edit-target
   * inode, so nothing is written. */
  | { status: 'same_file' }

/**
 * Assigns the (space, project, file) destination for ONE asset version and
 * — when the caller's byte source yields bytes — streams them through a
 * `.name.part` temp file (sha256 computed WHILE writing), verifies the
 * checksum and atomically publishes over the fixed registered path. Shared
 * verbatim by the fetch flow (bytes = the granted download) and the upload
 * register flow (POO-385, bytes = the just-uploaded local file): one directory
 * assignment, one containment proof, one reuse judgment, one registry
 * write, one per-space lock.
 *
 * MUST run under `withRegistryLock` — the read-modify-write cycle is only
 * atomic inside it.
 */
async function placeProjectFileLocked(
  input: PlaceProjectFileInput,
  openBytes: () => Promise<PlaceOpenBytesResult>,
  /** Register-only: the source's realpath, for the self-copy guard. */
  registerSourceRealPath: string | null = null,
): Promise<PlaceProjectFileResult> {
  const registry = await readRegistry(input.productSpaceId)
  const root = await projectFilesRoot()
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep

  // POO-375 (D2): does THIS placement create the space/project folder
  // assignment? A first assignment must reach the listener so
  // already-running agents get their project local dir backfilled before
  // their next tool call.
  const hadSpaceFolder = registry.spaceFolder !== ''
  const hadProjectFolder = (registry.projects[input.projectId]?.folder ?? '') !== ''

  // The space folder is fixed per registry; a NEW assignment checks the
  // OTHER spaces' registries too — two distinct spaces with the same display
  // name must not share (and overwrite) one on-disk folder.
  let spaceFolder = registry.spaceFolder
  if (!spaceFolder) {
    spaceFolder = sanitizeFolderName(input.spaceName, input.productSpaceId)
    const usedSpaceFolders = await collectUsedSpaceFolders()
    if (usedSpaceFolders.has(spaceFolder.toLowerCase())) {
      // 同名空间 → ` (<productSpaceId 前 8 位>)` — the later arrival
      // distinguishes itself, same style as the file-suffix rule.
      const suffixBase = input.productSpaceId.slice(0, 8)
      let candidate = `${spaceFolder} (${suffixBase})`
      let ordinal = 2
      while (usedSpaceFolders.has(candidate.toLowerCase())) {
        candidate = `${spaceFolder} (${suffixBase}-${ordinal})`
        ordinal += 1
      }
      spaceFolder = candidate
    }
    registry.spaceFolder = spaceFolder
  }

  // Project folder: assigned once, name changes never migrate (D10).
  let project = registry.projects[input.projectId]
  if (!project) {
    const folder = sanitizeFolderName(input.projectName, input.projectId)
    // 同名项目 → ` (<projectId 后 8 位>)` — the later arrival distinguishes.
    const collides = Object.values(registry.projects).some(candidate => candidate.folder === folder)
    project = { folder: collides ? `${folder} (${input.projectId.slice(-8)})` : folder, files: {} }
    registry.projects[input.projectId] = project
  }

  // File path: assigned ONCE per asset — the same asset always lands on the
  // same absolute path, later versions overwrite it in place.
  const existing = project.files[input.assetId]
  const projectFolder = path.join(root, spaceFolder, project.folder)
  let targetPath: string
  if (existing && typeof existing.path === 'string' && existing.path.length > 0) {
    targetPath = existing.path
  } else {
    const baseName = sanitizeFileName(input.fileName, input.assetId)
    const taken = new Set(Object.entries(project.files)
      .filter(([claimedId]) => claimedId !== input.assetId)
      .map(([, record]) => path.basename(record.path)))
    // No-clobber: a file the user placed by hand at the candidate path is
    // never overwritten either — on-disk presence joins the same avoidance
    // set, and the asset still gets its own suffixed, fixed path.
    const isTaken = async (name: string): Promise<boolean> => {
      if (taken.has(name)) return true
      try {
        await stat(path.join(projectFolder, name))
        return true
      } catch {
        return false
      }
    }
    let candidate = baseName
    if (await isTaken(candidate)) {
      // 同名文件 → ` (<assetId 前 8 位>)`，不是版本后缀 (拍板点 1).
      const ext = path.extname(baseName)
      const stem = ext ? baseName.slice(0, -ext.length) : baseName
      candidate = `${stem} (${input.assetId.slice(0, 8)})${ext}`
      let ordinal = 2
      while (await isTaken(candidate)) {
        candidate = `${stem} (${input.assetId.slice(0, 8)}-${ordinal})${ext}`
        ordinal += 1
      }
    }
  targetPath = path.join(root, spaceFolder, project.folder, candidate)
  project.files[input.assetId] = {
    path: targetPath,
    version: input.version,
    fetchedAt: new Date().toISOString(),
    name: input.fileName,
    layer: input.layer ?? 'material',
  }
  }

  // Defense in depth: the PROJECT FOLDER itself must resolve INSIDE the
  // local root (realpath — a planted symlink cannot hide) — a registry whose
  // folder components point at `../` fails closed, wiped and reported.
  const projectFolderReal = await realpathLoose(projectFolder)
  if (!projectFolderReal.startsWith(rootWithSep)) {
    // Drop the poisoned PROJECT record so a later fetch reassigns cleanly.
    delete registry.projects[input.projectId]
    await writeRegistryAtomic(input.productSpaceId, registry)
    throw new Error('The project folder escaped the local project files root')
  }
  const projectFolderWithSep = projectFolderReal.endsWith(path.sep) ? projectFolderReal : projectFolderReal + path.sep
  const resolvedTarget = path.resolve(targetPath)
  if (!resolvedTarget.startsWith(projectFolderWithSep)) {
    // Drop the poisoned record so a later fetch reassigns a clean path.
    delete project.files[input.assetId]
    await writeRegistryAtomic(input.productSpaceId, registry)
    // The project folder assignment itself persisted — first-timers notify.
    // Awaited (P3 review) so the backfill cannot still be in flight when the
    // rejection surfaces; failures are swallowed inside (best-effort).
    if (!hadSpaceFolder || !hadProjectFolder) {
      await notifyProjectFolderAssigned(input.productSpaceId, input.projectId)
    }
    throw new Error('The project file destination escaped the project folder')
  }

  // Reuse judgment: REGISTERED VERSION ONLY (红线⑥) — never a content hash.
  if (existing && existing.version === input.version) {
    try {
      const fileStat = await stat(resolvedTarget)
      if (fileStat.isFile()) {
        // 收口 (rule 15 盲区门): the reused copy carries its byte size — a
        // registered oversized copy previously reached the render gates with
        // NO size at all and rendered unguarded.
        return { status: 'saved', path: resolvedTarget, reused: true, sizeBytes: fileStat.size }
      }
    } catch {
      // The registered copy vanished (user deleted it) — fall through to a
      // fresh write at the SAME fixed path.
    }
  }

  // Register-only self-copy guard (POO-385): the uploaded source may BE the
  // registered copy (the user re-uploaded a file fetched earlier, or edited
  // the copy in place and re-uploaded it as a new version). Copying it onto
  // itself would needlessly replace the Agent-visible edit target's inode,
  // so the placement stops here — the registry keeps its record.
  if (registerSourceRealPath) {
    try {
      const targetReal = await realpath(resolvedTarget)
      if (targetReal === registerSourceRealPath) {
        // POO-385 review F8: the disk content IS what the user just uploaded
        // — when a fresh streamed hash matches the upload's own digest, the
        // registry record's version advances to the NEW version (a later
        // local-first read then answers honestly). A mismatch means the file
        // changed under us; the record keeps its old version (the old
        // behavior — skip, never a fabricated registration).
        if (input.checksumSha256 && (await sha256OfFile(resolvedTarget)) === input.checksumSha256) {
          project.files[input.assetId] = {
            path: resolvedTarget,
            version: input.version,
            fetchedAt: new Date().toISOString(),
            name: input.fileName,
            layer: input.layer ?? 'material',
          }
          await writeRegistryAtomic(input.productSpaceId, registry)
        }
        return { status: 'same_file' }
      }
    } catch {
      // The destination does not exist yet — no self-copy is possible.
    }
  }

  // The byte source is taken BEFORE anything on disk is created — the root
  // directory included (the resolve above only READS paths). For the fetch
  // flow this is where the download grant + its >50 MB gate live, so a
  // needs-confirm answer leaves no trace: no bytes, no folder, no registry
  // write (the in-memory assignment above is discarded with this return),
  // and the per-space serial chain is released while the renderer asks
  // the user.
  const source = await openBytes()
  if (!('kind' in source)) {
    return source
  }
  const body = source.body

  await mkdir(projectFolderReal, { recursive: true })

  // Stream to `.name.part`, hashing WHILE writing; a version with a known
  // checksum must match or nothing is published.
  const tempPath = path.join(projectFolderReal, `.${path.basename(resolvedTarget)}.${randomUUID()}.part`)
  const hash = createHash('sha256')
  try {
    const { pipeline } = await import('node:stream/promises')
    const { createWriteStream } = await import('node:fs')
    const hashTransform = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk)
        callback(null, chunk)
      },
    })
    await pipeline(projectContextBodyStream(body), hashTransform, createWriteStream(tempPath, { flags: 'wx' }))
    if (input.checksumSha256 && hash.digest('hex') !== input.checksumSha256) {
      await unlink(tempPath).catch(() => {})
      void body.cancel?.().catch?.(() => {})
      return { status: 'checksum_mismatch' }
    }
    // Atomic publish: a fully written temp file replaces the registered path
    // in one step — an interrupted write can never leave a half-written file
    // at the visible name, and the Agent-visible edit target keeps its inode
    // identity semantics (a fresh rename, never an in-place partial write).
    await rename(tempPath, resolvedTarget)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    void body.cancel?.().catch?.(() => {})
    throw error
  }

  // Only a successful publish updates the registry.
  project.files[input.assetId] = {
    path: resolvedTarget,
    version: input.version,
    fetchedAt: new Date().toISOString(),
    name: input.fileName,
    layer: input.layer ?? 'material',
  }
  await writeRegistryAtomic(input.productSpaceId, registry)
  // POO-375 (D2): the first placement that assigns this pair's on-disk
  // folders notifies the listener so RUNNING agents get their project local
  // dir backfilled (they resolved `null` at creation). Later placements
  // skip — any agent created after a prior placement already holds the
  // assignment. Awaited (P3 review): when this call returns, the backfill
  // has already run or failed best-effort — never still in flight.
  if (!hadSpaceFolder || !hadProjectFolder) {
    await notifyProjectFolderAssigned(input.productSpaceId, input.projectId)
  }
  return { status: 'saved', path: resolvedTarget, reused: false }
}

async function fetchProjectFileToLocalLocked(input: FetchProjectFileToLocalInput): Promise<FetchProjectFileToLocalResult> {
  const placed = await placeProjectFileLocked(input, async () => {
    // POO-304 (D5 + P3 review): the download grant is taken BEFORE anything
    // on disk is created, and an oversized grant answers needs-confirm
    // without writing a byte (the confirmation dialog owns the next move).
    const grant = await input.fetchDownload()
    if (
      typeof grant.sizeBytes === 'number'
      && grant.sizeBytes > PC_FETCH_CONFIRM_BYTES
      && input.largeFileConfirmed !== true
    ) {
      return { status: 'needs-confirm' as const, sizeBytes: grant.sizeBytes }
    }
    const fetchBody = input.fetchBody ?? resolveFetchBody
    const body = await fetchBody(grant.url)
    return { kind: 'stream' as const, body }
  })
  if (placed.status === 'needs-confirm') return placed
  if (placed.status === 'checksum_mismatch') {
    throw new Error('The downloaded file does not match the version checksum')
  }
  if (placed.status !== 'saved') {
    // 'same_file' is unreachable for the fetch flow — its source is a
    // granted URL, never a local path. Fail closed so the union stays honest.
    throw new Error('The fetch placement answered an impossible status')
  }
  return {
    status: 'saved',
    path: placed.path,
    reused: placed.reused,
    ...(placed.sizeBytes !== undefined ? { sizeBytes: placed.sizeBytes } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* POO-385 — register an EXISTING local file as the project copy       */
/* ------------------------------------------------------------------ */

export interface RegisterProjectFileLocalCopyInput {
  productSpaceId: string
  projectId: string
  /** 企业空间名 — from the trusted session context, never the renderer. */
  spaceName: string
  /**
   * 项目名 — the caller derives it with {@link trustedProjectNameOf}; ''
   * when no session bound to this pair carries one. A never-assigned project
   * folder is NOT created from an empty name (防呆 below).
   */
  projectName: string
  assetId: string
  /** The server version this upload published. */
  version: number
  /** The asset's display name — contributes the file name only. */
  fileName: string
  /** The uploader's computed digest of the EXACT bytes at sourcePath. */
  checksumSha256: string
  /**
   * POO-385 review F7: the published version's layer from the upload
   * response (`confirmedAt != null → 'fact'`); 'material' when absent.
   */
  layer?: 'fact' | 'material'
  /** Absolute local path the bytes stream from. */
  sourcePath: string
}

export type RegisterProjectFileLocalCopyResult =
  | { status: 'registered'; path: string; reused: boolean }
  | {
    status: 'skipped'
    reason:
    | 'source_unreadable'
    | 'not_a_regular_file'
    | 'checksum_mismatch'
    | 'same_file'
    | 'no_trusted_project_name'
  }

/**
 * POO-385 (登记即复制): registers an EXISTING local file as the project's
 * on-device copy — right after `pcUploadFile` / the chat transfer published
 * it. The SAME placement discipline as a fetch: directory assignment,
 * containment proof, version-based reuse judgment, `.part` temp write with
 * a while-writing sha256 (which must equal the upload's digest or nothing
 * is published), atomic rename, one registry write, one per-space lock —
 * a concurrent fetch of the same space can never lose a record.
 *
 * The guards: absolute path; `lstat` regular file (a SYMLINK is refused);
 * the source is never the registered destination itself (`same_file`); and
 * 防呆 — a project whose folder was never assigned and whose name is not
 * trusted skips (`no_trusted_project_name`), so the `project-xxxxxxxx`
 * fallback name can never be pinned permanently by an upload.
 *
 * Unlike a fetch there is NO size gate (the bytes are already on this
 * machine), and this function never fails an upload: validation-grade
 * outcomes answer `skipped`, and unexpected disk failures THROW for the
 * call sites to swallow (log only — 上传失败绝不因登记而失败).
 */
export async function registerProjectFileLocalCopy(
  input: RegisterProjectFileLocalCopyInput,
): Promise<RegisterProjectFileLocalCopyResult> {
  if (!path.isAbsolute(input.sourcePath)) {
    return { status: 'skipped', reason: 'source_unreadable' }
  }
  // lstat — a symlink (to anywhere) is not a regular file: the copy must be
  // real bytes on this disk, never an alias the user could later repoint.
  try {
    const sourceLstat = await lstat(input.sourcePath)
    if (!sourceLstat.isFile()) return { status: 'skipped', reason: 'not_a_regular_file' }
  } catch {
    return { status: 'skipped', reason: 'source_unreadable' }
  }
  let sourceRealPath: string
  try {
    sourceRealPath = await realpath(input.sourcePath)
  } catch {
    return { status: 'skipped', reason: 'source_unreadable' }
  }
  return withRegistryLock(input.productSpaceId, async () => {
    // 目录名防呆: a project whose on-disk folder was never assigned must not
    // be pinned forever by the `project-xxxxxxxx` id fallback — without a
    // trusted project name there is nothing legitimate to assign from.
    const registry = await readRegistry(input.productSpaceId)
    if (!input.projectName.trim() && (registry.projects[input.projectId]?.folder ?? '') === '') {
      return { status: 'skipped', reason: 'no_trusted_project_name' }
    }
    const placed = await placeProjectFileLocked(
      input,
      async () => {
        // The bytes are already on this machine — no size gate, no grant.
        const { createReadStream } = await import('node:fs')
        return {
          kind: 'stream' as const,
          body: Readable.toWeb(createReadStream(input.sourcePath)) as unknown as ReadableStream<Uint8Array>,
        }
      },
      sourceRealPath,
    )
    switch (placed.status) {
      case 'saved':
        return { status: 'registered', path: placed.path, reused: placed.reused }
      case 'checksum_mismatch':
        return { status: 'skipped', reason: 'checksum_mismatch' }
      case 'same_file':
        return { status: 'skipped', reason: 'same_file' }
      case 'needs-confirm':
        // Unreachable — the register byte source has no size gate. Narrowed
        // defensively so the union stays honest.
        return { status: 'skipped', reason: 'source_unreadable' }
    }
  })
}

/**
 * POO-450 (U5): advance the recorded version of the project's local copy
 * after an IN-PLACE edit was published — the bytes never moved, so unlike
 * {@link registerProjectFileLocalCopy} there is no copy step (`same_file`
 * would skip and leave the record stale). Updates `version` (+`fetchedAt`,
 * and `name`/`layer` when the publish answered them) on the existing record.
 */
export async function bumpProjectFileLocalVersionRecord(input: {
  productSpaceId: string
  projectId: string
  assetId: string
  version: number
  checksumSha256: string
  name?: string
  layer?: 'fact' | 'material'
}): Promise<{ bumped: boolean }> {
  if (!Number.isInteger(input.version) || input.version < 1) return { bumped: false }
  return withRegistryLock(input.productSpaceId, async () => {
    const registry = await readRegistry(input.productSpaceId)
    const record = registry.projects[input.projectId]?.files[input.assetId]
    if (!record) return { bumped: false }
    record.version = input.version
    record.fetchedAt = new Date().toISOString()
    if (typeof input.name === 'string' && input.name.length > 0) record.name = input.name
    if (input.layer === 'fact' || input.layer === 'material') record.layer = input.layer
    await writeRegistryAtomic(input.productSpaceId, registry)
    return { bumped: true }
  })
}

/**
 * POO-450 (U5): find the asset a local path belongs to (same space+project
 * scope as the registry), for the editor's "this file is a project file"
 * judgment and its `expectedRevision` on publish. Realpath-compared so a
 * symlinked ancestor still matches the registered raw path.
 */
export async function findProjectFileByLocalPath(input: {
  productSpaceId: string
  projectId: string
  localPath: string
}): Promise<{ assetId: string; version: number; name: string } | null> {
  const registry = await readRegistry(input.productSpaceId)
  const files = registry.projects[input.projectId]?.files ?? {}
  let target: string
  try {
    target = await realpath(input.localPath)
  } catch {
    target = path.resolve(input.localPath)
  }
  for (const [assetId, record] of Object.entries(files)) {
    if (typeof record.path !== 'string' || record.path.length === 0) continue
    let candidate: string
    try {
      candidate = await realpath(record.path)
    } catch {
      candidate = path.resolve(record.path)
    }
    if (candidate === target) {
      return { assetId, version: record.version, name: record.name ?? path.basename(target) }
    }
  }
  return null
}

/**
 * POO-450 review P0 (IPC write path): the project local dir a local path
 * belongs to, decided by SCANNING the registries — the own-territory input
 * for `file:writeText` / `file:edit` requests that carry no project
 * identity (the handler ctx knows only the workspace). The directory
 * containment caliber matches the placement flow: the target must resolve
 * inside the registered project folder (realpath — a planted symlink
 * cannot hide). `null` when no registry claims the path.
 */
export async function findProjectLocalDirByLocalPath(localPath: string): Promise<string | null> {
  let target: string
  try {
    target = await realpath(localPath)
  } catch {
    target = path.resolve(localPath)
  }
  let entries: string[]
  try {
    entries = await readdir(registryDir())
  } catch {
    return null
  }
  const root = await projectFilesRoot()
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.startsWith('.')) continue
    // registryFilePathFor re-sanitizes, so the basename reads back the same
    // file it was written from.
    const registry = await readRegistry(entry.slice(0, -'.json'.length))
    if (!registry.spaceFolder) continue
    for (const project of Object.values(registry.projects)) {
      if (!project.folder) continue
      const projectFolder = path.join(root, registry.spaceFolder, project.folder)
      let projectFolderReal: string
      try {
        projectFolderReal = await realpath(projectFolder)
      } catch {
        projectFolderReal = path.resolve(projectFolder)
      }
      const withSep = projectFolderReal.endsWith(path.sep) ? projectFolderReal : projectFolderReal + path.sep
      if (target === projectFolderReal || target.startsWith(withSep)) {
        return projectFolderReal
      }
    }
  }
  return null
}

/**
 * POO-385: the trusted project name for one (productSpaceId, projectId) —
 * the FIRST non-blank `projectContext.name` among the session manager's
 * sessions bound to that pair. '' when none carries one (the register flow
 * then refuses to assign a never-named folder — see 防呆 above). Reads the
 * session list defensively so test doubles without it stay harmless.
 */
export function trustedProjectNameOf(
  deps: { sessionManager?: { getSessions?: () => unknown } },
  productSpaceId: string,
  projectId: string,
): string {
  const sessions = (deps.sessionManager?.getSessions?.() ?? []) as Array<{
    productSpaceId?: string
    projectId?: string
    projectContext?: { name?: string }
  }>
  for (const session of sessions) {
    if (session.productSpaceId !== productSpaceId || session.projectId !== projectId) continue
    const name = session.projectContext?.name?.trim() ?? ''
    if (name) return name
  }
  return ''
}

/**
 * POO-304 (D5): the >50 MB confirmation threshold in BYTES (decimal MB per
 * the spec's 大小 口径: 50MB = 50,000,000 bytes).
 */
export const PC_FETCH_CONFIRM_BYTES = 50_000_000

/**
 * POO-304 (D5): the OFFLINE registry lookup — read-only, lock-free,
 * network-free. When the admin service cannot be reached, the tab content
 * flow falls back to whatever copy is already registered for the asset;
 * `null` when nothing usable is registered (no record, or the file is gone).
 * The caller re-checks nothing here: the answer carries the REGISTERED
 * version, which may be stale — the `unverified` marker on the wire is what
 * tells the user so.
 *
 * P3 review: the record's path gets the SAME directory-containment caliber
 * as the fetch flow (:407-424) — the registered copy must resolve INSIDE the
 * local project-files root (realpath: a planted symlink cannot hide), so a
 * corrupted/tampered registry never hands out an arbitrary path.
 */
export async function lookupProjectFileLocal(
  productSpaceId: string,
  projectId: string,
  assetId: string,
): Promise<{ path: string; version: number; name: string; layer: 'fact' | 'material' } | null> {
  const registry = await readRegistry(productSpaceId)
  const record = registry.projects[projectId]?.files[assetId]
  if (!record || typeof record.path !== 'string' || record.path.length === 0) return null
  try {
    const root = await projectFilesRoot()
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep
    // The file exists (stat below) — realpath it and prove containment.
    const realPath = await realpath(record.path)
    if (!realPath.startsWith(rootWithSep)) return null
    const fileStat = await stat(realPath)
    if (!fileStat.isFile()) return null
    return {
      path: realPath,
      version: record.version,
      // F7: the registry name/layer when the record carries them; a pre-F7
      // record degrades to the on-disk basename / 'material' — exactly the
      // pre-F7 answer, so old registries stay honest until rewritten.
      name: record.name ?? path.basename(realPath),
      layer: record.layer ?? 'material',
    }
  } catch {
    return null
  }
}

/** realpath that tolerates a not-yet-created folder (first fetch creates it). */
async function realpathLoose(dir: string): Promise<string> {
  try {
    return await realpath(dir)
  } catch {
    return path.resolve(dir)
  }
}

async function defaultFetchBody(url: string): Promise<ReadableStream<Uint8Array>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30 * 60_000)
  let response: Response
  try {
    response = await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`Download failed (${response.status})`)
  }
  return response.body as ReadableStream<Uint8Array>
}

/** Test seam: replace the byte transport so download/hash/publish behavior
 * is observable without network access (mirrors the admin-client download
 * root seam pattern). */
let fetchBodyOverride: ((url: string) => Promise<ReadableStream<Uint8Array>>) | null = null

export function setProjectContextFetchBodyForTests(
  fetcher: ((url: string) => Promise<ReadableStream<Uint8Array>>) | null,
): void {
  fetchBodyOverride = fetcher
}

async function resolveFetchBody(url: string): Promise<ReadableStream<Uint8Array>> {
  if (fetchBodyOverride) return fetchBodyOverride(url)
  return defaultFetchBody(url)
}

/** Bridges a granted response body to a node readable we own. Pumping the
 * reader by hand (instead of Readable.fromWeb) matters because a mid-transfer
 * failure must REJECT the write pipeline — fromWeb leaves the node side
 * stalled forever on some runtimes when the web stream errors, which would
 * hang this call and leave the temp file in place. (Same bridge as the
 * admin-client download path.) */
function projectContextBodyStream(body: ReadableStream<Uint8Array>): Readable {
  const reader = body.getReader()
  return new Readable({
    read(this: Readable) {
      void reader.read().then(
        (chunk) => {
          if (chunk.done) this.push(null)
          else this.push(chunk.value)
        },
        (error: unknown) => {
          this.destroy(error instanceof Error ? error : new Error(String(error)))
        },
      )
    },
    destroy(this: Readable, error: Error | null, callback: (error?: Error | null) => void) {
      void reader.cancel().catch(() => {})
      callback(error)
    },
  })
}

/** Test helper: wipe a registry file and (optionally) the local root. Tests
 * own their directories via the seams above; nothing here touches the real
 * user folders. */
export async function resetProjectContextLocalFilesForTests(productSpaceId: string): Promise<void> {
  if (registryDirOverride) {
    await rm(path.join(registryDirOverride, `${productSpaceId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`), { force: true })
  }
}
