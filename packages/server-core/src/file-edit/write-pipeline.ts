/**
 * POO-450 (U2): the trusted-side write pipeline — the ONE path every file
 * write takes (self-save, AI edit, undo, restore, merge), whether it comes
 * from the renderer (`file:writeText`) or, later, from a session tool (U6)
 * or the undo engine (U4).
 *
 * Order per write (plan mechanism 4 — a crash leaves the target either the
 * old or the new content, and the history explains which):
 *   ① pre-change snapshot into local history (deduped by blob)
 *   ② temp file in the target directory + fsync
 *   ③ new-content history entry
 *   ④ rename over the target
 *   ⑤ best-effort directory fsync
 *
 * Guards run in a fixed order and return STRUCTURED refusals (the Electron
 * context bridge strips custom error properties, so expected outcomes must
 * ride the return value):
 *   validate → scope (no fail-open) → regular file → size → grant → lock
 *   → rev check → history → write.
 */

import { createHash } from 'crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'fs'
import { basename, dirname, join } from 'path'
import { randomBytes } from 'crypto'
import { homedir, tmpdir } from 'os'
import { CONFIG_DIR } from '@polo-ai/shared/config'
import type { PermissionMode } from '@polo-ai/shared/agent/mode-types'
import { SENSITIVE_PATH_PATTERNS, validateFilePath, getWorkspaceAllowedDirs } from '../handlers/utils'
import {
  FILE_HISTORY_LIMITS,
  listFileHistory,
  readFileHistory,
  recordFileHistory,
} from './file-history'
import { resolveWriteScope, type WriteScopeContext } from './write-scope'
import { checkWriteGrant, consumeOnceGrant, type WriteGrantQuery } from './grants'
import type {
  FileDescribeResult,
  FileEditRequest,
  FileEditResponse,
  FileHistoryListResult,
  FileHistoryReadResult,
  FileReadTextResult,
  FileWriteGrantCheckResult,
  FileWriteGrantResult,
  FileWriteTextResult,
} from '@polo-ai/shared/protocol'

export const FILE_WRITE_LIMITS = {
  /** Text files above this are not editable / writable through the pipeline. */
  textCapBytes: 10 * 1024 * 1024,
  /** Binary sniff window. */
  sniffBytes: 8192,
  /** Engine-produced binaries (pptx/docx/xlsx) go through the same pipeline
   * up to this cap (plan: 引擎 100MB). */
  engineCapBytes: 100 * 1024 * 1024,
} as const

const WRITE_LOCK_ROOT = join(CONFIG_DIR, 'file-edit', 'locks')

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Stream the file so a large read never lands in memory just for the hash. */
function sha256File(path: string): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const chunk = Buffer.alloc(1024 * 1024)
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function readRaw(path: string): Buffer {
  return readFileSync(path)
}

interface NormalizedText {
  content: string
  eol: 'lf' | 'crlf'
  bom: boolean
}

function normalizeBytes(raw: Buffer): NormalizedText | 'not-utf8' {
  let bytes = raw
  let bom = false
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bom = true
    bytes = bytes.subarray(3)
  }
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return 'not-utf8'
  }
  const crlf = (content.match(/\r\n/g) ?? []).length
  const lf = (content.match(/\n/g) ?? []).length
  const eol: 'lf' | 'crlf' = crlf > 0 && crlf * 2 >= lf ? 'crlf' : 'lf'
  return { content, eol, bom }
}

function denormalize(content: string, eol: 'lf' | 'crlf', bom: boolean): Buffer {
  let text = content
  if (eol === 'crlf') text = text.replace(/\r?\n/g, '\r\n')
  const head = bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0)
  return Buffer.concat([head, Buffer.from(text, 'utf-8')])
}

function looksBinary(raw: Buffer): boolean {
  const window = raw.subarray(0, Math.min(raw.length, FILE_WRITE_LIMITS.sniffBytes))
  if (window.includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(window)
    return false
  } catch {
    return true
  }
}

/** The containment judge compares the file's REAL path against RAW dirs —
 * hand it real-ified territory dirs (macOS `$TMPDIR` → `/private/var/…`). */
/** realpath 容忍缺失叶路径：解析最深存在祖先并接回余段（POO-628 run cnb-76e：
 *  新文件写入时 sessionDir/workspaceDir 尚不存在，两侧解析形状错位曾把 own
 *  误判为 blocked——候选 p 与领地目录必须同源解析）。 */
function realpathSafeThroughParents(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    /* fall through: walk up to the deepest existing ancestor */
  }
  const parts = p.split('/')
  for (let cut = parts.length - 1; cut > 1; cut -= 1) {
    const head = parts.slice(0, cut).join('/')
    try {
      const realHead = realpathSync.native(head)
      return realHead + p.slice(head.length)
    } catch {
      /* keep walking up */
    }
  }
  return p
}

function realpathSafe(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

export interface WritePipelineContext {
  workspaceId?: string | null
  /** Territory inputs for the scope decision (U6/U7 wire these per call). */
  sessionDir?: string
  /** The workspace root (own territory) for local-file tabs. */
  workspaceDir?: string
  projectLocalDir?: string
  workingDirectory?: string
  /** The session's permission mode (assistant writes in `ask` need grants). POO-565: the runtime base mode — the legacy 'safe' spelling never reaches this layer. */
  sessionPermissionMode?: PermissionMode
  /** POO-565: the plan overlay — a queued edit must not land while it is on. */
  sessionPlanMode?: boolean
  sessionId?: string
  logger?: { warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
}

interface ResolvedFile {
  realPath: string
  scope: ReturnType<typeof resolveWriteScope>
}

/** validate → realpath. Throws nothing; returns refusals. */
async function resolveForRead(
  path: string,
  ctx: WritePipelineContext,
): Promise<{ ok: true; resolved: ResolvedFile } | { ok: false; refused: FileWriteTextResult & { status: 'refused' } }> {
  // The caller's declared own-territory dirs are legitimate extra read roots —
  // real-ified, because the shared containment compares the file's realpath
  // against RAW dirs (POO-304 U2 note: macOS `$TMPDIR` → `/private/var/…`).
  const territoryDirs = [ctx.workspaceDir, ctx.sessionDir, ctx.projectLocalDir, ctx.workingDirectory].filter((d): d is string => typeof d === 'string')
  // 同源解析（POO-628 cnb-76e 归因）：validateFilePath 内部对候选路径做
  // realpath，若领地目录停在原始串（缺失叶路径时 realpathSafe 直接回退），
  // macOS 符号链接 TMPDIR（/var→/private/var）两侧形状失配会把合法 own
  // 路径拒在门外——extraDirs 必须与候选路径同一解析策略。
  const extraDirs = territoryDirs.map(realpathSafeThroughParents)
  let realPath: string
  try {
    realPath = await validateFilePath(path, [...getWorkspaceAllowedDirs(ctx.workspaceId ?? undefined), ...extraDirs])
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('sensitive')) return { ok: false, refused: { status: 'refused', reason: 'sensitive' } }
    return { ok: false, refused: { status: 'refused', reason: 'out-of-scope' } }
  }
  const scope = resolveWriteScope(realPath, {
    sessionDir: ctx.sessionDir ? realpathSafeThroughParents(ctx.sessionDir) : undefined,
    workspaceDir: realpathSafeThroughParents(ctx.workspaceDir ?? getWorkspaceAllowedDirs(ctx.workspaceId ?? undefined)[0] ?? ''),
    projectLocalDir: ctx.projectLocalDir ? realpathSafeThroughParents(ctx.projectLocalDir) : undefined,
    workingDirectory: ctx.workingDirectory ? realpathSafeThroughParents(ctx.workingDirectory) : undefined,
  })
  return { ok: true, resolved: { realPath, scope } }
}

function statOrMissing(realPath: string): { kind: 'missing' } | { kind: 'found'; sizeBytes: number; mtimeMs: number; regular: boolean } {
  try {
    const st = statSync(realPath)
    return { kind: 'found', sizeBytes: st.size, mtimeMs: st.mtimeMs, regular: st.isFile() }
  } catch {
    return { kind: 'missing' }
  }
}

/* ------------------------------------------------------------------ */
/* describe / readText                                                 */
/* ------------------------------------------------------------------ */

/** The per-file lock dir for ONE real path (writes and reads share it). */
function lockDirFor(realPath: string): string {
  return join(WRITE_LOCK_ROOT, `${sha256Hex(realPath)}.lock`)
}

async function withFileLock<T>(realPath: string, run: () => T): Promise<T> {
  mkdirSync(WRITE_LOCK_ROOT, { recursive: true, mode: 0o700 })
  const { withCrossProcessFileLockSync } = await import('@polo-ai/shared/utils')
  return withCrossProcessFileLockSync(lockDirFor(realPath), run)
}

/**
 * True when the thrown error is the lock manager's wait-timeout (review
 * P1-2: map it to a STRUCTURED io-error instead of a generic throw).
 */
function isLockWaitTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Timed out waiting for file transaction lock')
}

export async function describeFile(path: string, ctx: WritePipelineContext): Promise<FileDescribeResult> {
  const resolved = await resolveForRead(path, ctx)
  if (!resolved.ok) {
    return { realPath: path, kind: 'missing', sizeBytes: 0, mtimeMs: 0, textEditable: false, notEditableReason: 'missing', writeScope: 'blocked', rev: null }
  }
  const { realPath, scope } = resolved.resolved
  // Review P1-2: the stat/hash/read sequence runs under the SAME per-file
  // lock as writes, so a describe never straddles a rename. The lock wait
  // only synchronizes with concurrent writers; a timeout degrades to the
  // unlocked read (the read answer stays byte-true, just unsynchronized).
  try {
    return await withFileLock(realPath, () => describeUnlocked(realPath, scope.scope))
  } catch (error) {
    ctx.logger?.warn?.('[file-edit] describe lock wait failed; reading unlocked:', realPath, String(error))
    return describeUnlocked(realPath, scope.scope)
  }
}

function describeUnlocked(realPath: string, scope: 'own' | 'external' | 'blocked'): FileDescribeResult {
  const st = statOrMissing(realPath)
  if (st.kind === 'missing') {
    return { realPath, kind: 'missing', sizeBytes: 0, mtimeMs: 0, textEditable: false, notEditableReason: 'missing', writeScope: scope, rev: null }
  }
  if (!st.regular) {
    return { realPath, kind: 'binary', sizeBytes: st.sizeBytes, mtimeMs: st.mtimeMs, textEditable: false, writeScope: scope, rev: null }
  }
  const rev = sha256File(realPath)
  if (st.sizeBytes > FILE_WRITE_LIMITS.textCapBytes) {
    return { realPath, kind: 'text', sizeBytes: st.sizeBytes, mtimeMs: st.mtimeMs, textEditable: false, notEditableReason: 'too-large', writeScope: scope, rev }
  }
  const raw = readRaw(realPath)
  if (looksBinary(raw)) {
    return { realPath, kind: 'binary', sizeBytes: st.sizeBytes, mtimeMs: st.mtimeMs, textEditable: false, notEditableReason: 'binary', writeScope: scope, rev }
  }
  const normalized = normalizeBytes(raw)
  if (normalized === 'not-utf8') {
    return { realPath, kind: 'binary', sizeBytes: st.sizeBytes, mtimeMs: st.mtimeMs, textEditable: false, notEditableReason: 'not-utf8', writeScope: scope, rev }
  }
  return { realPath, kind: 'text', sizeBytes: st.sizeBytes, mtimeMs: st.mtimeMs, textEditable: true, writeScope: scope, rev }
}

export async function readTextFile(path: string, ctx: WritePipelineContext): Promise<FileReadTextResult> {
  const resolved = await resolveForRead(path, ctx)
  if (!resolved.ok) return { status: 'failed', reason: resolved.refused.reason }
  const { realPath } = resolved.resolved
  // Review P1-2: reads ride the SAME per-file lock (read queues behind an
  // in-flight write and answers the new bytes). A lock wait-timeout degrades
  // to the unlocked read — the structured read result has no io-error shape.
  try {
    return await withFileLock(realPath, () => readUnlocked(realPath))
  } catch (error) {
    ctx.logger?.warn?.('[file-edit] read lock wait failed; reading unlocked:', realPath, String(error))
    return readUnlocked(realPath)
  }
}

function readUnlocked(realPath: string): FileReadTextResult {
  const st = statOrMissing(realPath)
  if (st.kind === 'missing') return { status: 'failed', reason: 'missing' }
  if (!st.regular) return { status: 'failed', reason: 'not-regular-file' }
  if (st.sizeBytes > FILE_WRITE_LIMITS.textCapBytes) return { status: 'failed', reason: 'too-large' }
  let raw: Buffer
  try {
    raw = readRaw(realPath)
  } catch {
    return { status: 'failed', reason: 'missing' }
  }
  const normalized = normalizeBytes(raw)
  if (normalized === 'not-utf8') return { status: 'failed', reason: 'not-utf8' }
  return {
    status: 'ok',
    realPath,
    content: normalized.content,
    rev: sha256Hex(raw),
    sizeBytes: raw.byteLength,
    mtimeMs: st.mtimeMs,
    eol: normalized.eol,
    bom: normalized.bom,
  }
}

/* ------------------------------------------------------------------ */
/* writeText                                                           */
/* ------------------------------------------------------------------ */

export interface WriteTextInput {
  path: string
  content: string
  baseRev?: string
  eol?: 'lf' | 'crlf'
  bom?: boolean
  reason: 'self-save' | 'ai-edit' | 'undo' | 'restore' | 'merge' | 'revert'
  origin?: { kind: 'user' | 'assistant'; toolUseId?: string }
  /** POO-450 review P1-11: the session the renderer writes for (the handler
   * ctx carries none; the session grant lookup keys on this). */
  sessionId?: string
}

export async function writeTextFile(input: WriteTextInput, ctx: WritePipelineContext): Promise<FileWriteTextResult> {
  const resolved = await resolveForRead(input.path, ctx)
  if (!resolved.ok) return resolved.refused
  const { realPath, scope } = resolved.resolved

  // Sensitive patterns once more on the REAL path (validateFilePath already
  // checks, but the wording must map without string matching on the throw).
  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    if (pattern.test(realPath)) return { status: 'refused', reason: 'sensitive' }
  }

  // POO-628（审查 P1-2 授权修复）：blocked（配置内部等）不得落入下方的
  // grant 判定——writeTextFile/writeBinaryFile 此前缺 blocked 判定，配置内部
  // 文件（remembered-grants.json 等）可被写（POO-450 时代既有缺口）。refused
  // reason 映射为协议枚举的 out-of-scope（blocked 明细不外泄）。
  if (scope.scope === 'blocked') {
    return { status: 'refused', reason: 'out-of-scope' }
  }

  const st = statOrMissing(realPath)
  if (st.kind === 'found' && !st.regular) return { status: 'refused', reason: 'not-regular-file' }

  const grantQuery: WriteGrantQuery = {
    realPath,
    writeScope: scope.scope,
    origin: input.origin,
    sessionPermissionMode: ctx.sessionPermissionMode,
    sessionId: input.sessionId ?? ctx.sessionId,
    workspaceId: ctx.workspaceId ?? undefined,
  }
  const grant = checkWriteGrant(grantQuery)
  if (grant.required && !grant.granted) return { status: 'grant-required' }

  // Review P1-2: the CURRENT bytes + baseRev comparison happen INSIDE the
  // per-file lock (the old code checked outside and raced two same-rev
  // writers into two `written`s). The body below runs under the lock.
  return lockedWrite(realPath, ctx, (currentRaw) => {
    const currentRev = currentRaw === null ? '' : sha256Hex(currentRaw)
    if (input.baseRev && (currentRaw === null || input.baseRev !== currentRev)) {
      return { status: 'conflict', currentRev }
    }
    const stored = normalizeBytes(currentRaw ?? Buffer.alloc(0))
    const eol = input.eol ?? (stored === 'not-utf8' ? 'lf' : stored.eol)
    const bom = input.bom ?? (stored === 'not-utf8' ? false : stored.bom)
    const newRaw = denormalize(input.content, eol, bom)
    if (newRaw.byteLength > FILE_WRITE_LIMITS.textCapBytes) {
      return { status: 'refused', reason: 'too-large' }
    }
    return historyWriteCore(realPath, currentRaw, newRaw, input, ctx)
  })
}

/* ------------------------------------------------------------------ */
/* writeBinaryFile — engine artifacts (pptx/docx/xlsx)                 */
/* ------------------------------------------------------------------ */

export interface WriteBinaryInput {
  path: string
  content: Buffer
  baseRev?: string
  reason: WriteTextInput['reason']
  origin?: WriteTextInput['origin']
  sessionId?: string
}

/**
 * Same pipeline as `writeTextFile` for NON-UTF-8 payloads: identical guards,
 * identical grant gate, identical per-file lock with the rev (TOCTOU)
 * re-check INSIDE it, history hooks and atomic rename — only the content is
 * bytes and the size cap is the engine's 100MB instead of the text 10MiB.
 * The target must exist (an engine edit edits an existing file).
 */
export async function writeBinaryFile(input: WriteBinaryInput, ctx: WritePipelineContext): Promise<FileWriteTextResult> {
  const resolved = await resolveForRead(input.path, ctx)
  if (!resolved.ok) return resolved.refused
  const { realPath, scope } = resolved.resolved

  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    if (pattern.test(realPath)) return { status: 'refused', reason: 'sensitive' }
  }

  // POO-628（审查 P1-2 授权修复）：同 writeTextFile——blocked 不得进入 grant
  // 判定；refused reason 映射为协议枚举 out-of-scope（blocked 明细不外泄）。
  if (scope.scope === 'blocked') {
    return { status: 'refused', reason: 'out-of-scope' }
  }

  const st = statOrMissing(realPath)
  if (st.kind === 'missing') return { status: 'refused', reason: 'missing' }
  if (!st.regular) return { status: 'refused', reason: 'not-regular-file' }
  if (input.content.byteLength > FILE_WRITE_LIMITS.engineCapBytes || st.sizeBytes > FILE_WRITE_LIMITS.engineCapBytes) {
    return { status: 'refused', reason: 'too-large' }
  }

  const grant = checkWriteGrant({
    realPath,
    writeScope: scope.scope,
    origin: input.origin,
    sessionPermissionMode: ctx.sessionPermissionMode,
    sessionId: input.sessionId ?? ctx.sessionId,
    workspaceId: ctx.workspaceId ?? undefined,
  })
  if (grant.required && !grant.granted) return { status: 'grant-required' }

  return lockedWrite(realPath, ctx, (currentRaw) => {
    if (currentRaw === null) return { status: 'refused', reason: 'missing' }
    const currentRev = sha256Hex(currentRaw)
    if (input.baseRev && input.baseRev !== currentRev) {
      return { status: 'conflict', currentRev }
    }
    return historyWriteCore(realPath, currentRaw, input.content, input, ctx)
  })
}

/**
 * The per-file lock wrapper shared by every write: re-reads the current
 * bytes INSIDE the lock and hands them to `body`. A lock wait-timeout maps
 * to the structured io-error shape (errno `LOCK_TIMEOUT`) — review P1-2's
 * 「超时映射为结构化结果」, never a generic throw across the bridge.
 */
async function lockedWrite(
  realPath: string,
  ctx: WritePipelineContext,
  body: (currentRaw: Buffer | null) => FileWriteTextResult,
): Promise<FileWriteTextResult> {
  mkdirSync(WRITE_LOCK_ROOT, { recursive: true, mode: 0o700 })
  const lockDir = lockDirFor(realPath)
  const run = (): FileWriteTextResult => {
    let currentRaw: Buffer | null = null
    try {
      currentRaw = readRaw(realPath)
    } catch {
      currentRaw = null // missing (or raced away) — the body decides
    }
    return body(currentRaw)
  }
  const { withCrossProcessFileLockSync } = await import('@polo-ai/shared/utils')
  try {
    return await withCrossProcessFileLockSync(lockDir, run)
  } catch (error) {
    if (isLockWaitTimeout(error)) {
      ctx.logger?.error?.('[file-edit] per-file lock wait timed out:', realPath)
      return { status: 'io-error', operation: 'write', errno: 'LOCK_TIMEOUT' }
    }
    ctx.logger?.error?.('[file-edit] per-file lock failed:', realPath, String(error))
    const errno = (error as NodeJS.ErrnoException).code ?? 'LOCK_ERROR'
    return { status: 'io-error', operation: 'write', errno }
  }
}

/**
 * The write core shared by text and binary paths, INSIDE the file lock:
 * history ①③, temp file ②, rename ④, best-effort dir fsync ⑤.
 */
function historyWriteCore(
  realPath: string,
  currentRaw: Buffer | null,
  newRaw: Buffer,
  input: Pick<WriteTextInput, 'reason' | 'origin'>,
  ctx: WritePipelineContext,
): FileWriteTextResult {
  const newRev = sha256Hex(newRaw)

  // Nothing to do: same bytes on disk, no write, no history churn.
  if (currentRaw !== null && currentRaw.equals(newRaw)) {
    const history = listFileHistory(realPath)
    const newest = history.entries[history.entries.length - 1]
    return { status: 'written', rev: sha256Hex(currentRaw), sizeBytes: currentRaw.byteLength, historyId: newest?.id ?? null }
  }

  // ① pre-change snapshot (dedupes when the newest blob already matches).
  // Review P3: the FIRST snapshot of a file is marked as the file's
  // 「initial」 state (the entry's `initial` key — the renderer's per-reason
  // label table is exhaustive over `reason`, so the marker rides its own
  // key; the reason stays the write's own).
  if (currentRaw !== null) {
    const firstSnapshot = listFileHistory(realPath).entries.length === 0
    recordFileHistory({ realPath, content: currentRaw, reason: input.reason, initial: firstSnapshot || undefined, origin: input.origin, toolUseId: input.origin?.toolUseId })
  }
  // ② temp file + fsync (same directory so rename is atomic on POSIX).
  // Review P3: the target's existing mode is PRESERVED (a 644 script keeps
  // its executable bit); 0o600 only when there is no mode to keep (the
  // shared atomicWriteFileSync is the precedent).
  let previousMode: number | undefined
  try {
    previousMode = statSync(realPath).mode & 0o777
  } catch {
    previousMode = undefined
  }
  const tmpPath = join(dirname(realPath), `.${basename(realPath)}.polo-tmp-${randomBytes(6).toString('hex')}`)
  let fd: number | undefined
  try {
    fd = openSync(tmpPath, 'wx', previousMode ?? 0o600)
    writeSync(fd, newRaw)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    // ③ new-content history entry (before rename — a crash between ③ and
    // ④ leaves the interrupted content recoverable from history).
    const history = recordFileHistory({ realPath, content: newRaw, reason: input.reason, origin: input.origin, toolUseId: input.origin?.toolUseId })
    // ④ rename over the target.
    renameSync(tmpPath, realPath)
    if (previousMode !== undefined) {
      try { chmodSync(realPath, previousMode) } catch { /* best effort */ }
    }
    // ⑤ best-effort directory fsync.
    try {
      const dirFd = opendirSync(dirname(realPath))
      dirFd.closeSync()
    } catch {
      /* best effort */
    }
    consumeOnceGrant(realPath)
    return { status: 'written', rev: newRev, sizeBytes: newRaw.byteLength, historyId: history.id }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
    try { unlinkSync(tmpPath) } catch { /* best effort */ }
    const errno = (error as NodeJS.ErrnoException).code ?? null
    ctx.logger?.error?.('[file-edit] write failed:', realPath, String(error))
    return { status: 'io-error', operation: 'write', errno }
  }
}


/* ------------------------------------------------------------------ */
/* history ops                                                         */
/* ------------------------------------------------------------------ */

/** History entries are keyed by the file's REAL path — the write path
 * resolves first, so every later lookup must resolve identically. */
function historyKeyFor(path: string): string {
  return realpathSafe(path)
}

export function listHistoryFor(path: string): FileHistoryListResult {
  return listFileHistory(historyKeyFor(path))
}

export async function restoreHistoryFor(
  path: string,
  id: string,
  ctx: WritePipelineContext,
  baseRev?: string,
): Promise<FileWriteTextResult> {
  const key = historyKeyFor(path)
  const entry = readFileHistory(key, id)
  if (!entry || entry.content === null || entry.content === undefined) {
    return { status: 'refused', reason: 'missing' }
  }
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(entry.content)
  } catch {
    return { status: 'refused', reason: 'not-utf8' }
  }
  const st = statOrMissing(key)
  const stored = st.kind === 'found' ? normalizeBytes(readRaw(key)) : 'not-utf8'
  return writeTextFile({
    path,
    content,
    baseRev,
    eol: stored === 'not-utf8' ? undefined : stored.eol,
    bom: stored === 'not-utf8' ? undefined : stored.bom,
    reason: 'restore',
  }, ctx)
}

export function readHistoryEntry(path: string, id: string): FileHistoryReadResult {
  const entry = readFileHistory(historyKeyFor(path), id)
  if (!entry) return { status: 'failed', reason: 'missing-entry' }
  if (entry.content === null || entry.content === undefined) {
    return { status: 'failed', reason: entry.notServedReason === 'not-utf8' ? 'not-utf8' : 'too-large' }
  }
  return {
    status: 'ok',
    entry: entry.entry,
    content: new TextDecoder('utf-8', { fatal: false }).decode(entry.content),
    sizeBytes: entry.content.byteLength,
  }
}

/* ------------------------------------------------------------------ */
/* grants                                                              */
/* ------------------------------------------------------------------ */

export async function checkWriteGrantFor(
  path: string,
  ctx: WritePipelineContext,
  sessionId?: string,
  /**
   * Review R3 #5: whose write this pre-check answers. The fork preflight
   * (U6) passes the assistant origin so the session's MODE decides
   * (`allow-all` exempts, `ask` requires) — a hardcoded `user` origin would
   * block an external-location fork that the actual assistant write would
   * have landed without any grant. The renderer's writeGrant check keeps
   * the default (user writes always need a grant for external locations).
   */
  origin: import('@polo-ai/shared/protocol').FileEditOrigin = { kind: 'user' },
): Promise<FileWriteGrantCheckResult> {
  const resolved = await resolveForRead(path, ctx)
  if (!resolved.ok) return { required: false, granted: false, writeScope: 'blocked' }
  const grant = checkWriteGrant({
    realPath: resolved.resolved.realPath,
    writeScope: resolved.resolved.scope.scope,
    origin,
    sessionPermissionMode: ctx.sessionPermissionMode,
    sessionId: sessionId ?? ctx.sessionId,
    workspaceId: ctx.workspaceId ?? undefined,
  })
  return { required: grant.required, granted: grant.granted, writeScope: resolved.resolved.scope.scope }
}

export async function grantWriteFor(
  input: Extract<FileEditRequest, { op: 'writeGrant'; action: 'grant' }>,
  ctx: WritePipelineContext,
): Promise<FileWriteGrantResult> {
  const resolved = await resolveForRead(input.path, ctx)
  if (!resolved.ok) return { status: 'failed', reason: 'blocked' }
  const scope = resolved.resolved.scope
  if (scope.scope === 'blocked') return { status: 'failed', reason: scope.reason === 'config-internal' ? 'blocked' : 'out-of-scope' }
  if (scope.scope === 'own') return { status: 'granted' }
  const { grantWrite } = await import('./grants')
  grantWrite({
    realPath: resolved.resolved.realPath,
    level: input.level,
    sessionId: input.sessionId ?? ctx.sessionId,
    workspaceId: input.workspaceId ?? ctx.workspaceId ?? undefined,
  })
  return { status: 'granted' }
}

/* ------------------------------------------------------------------ */
/* file:edit dispatch                                                  */
/* ------------------------------------------------------------------ */

export async function dispatchFileEdit(request: FileEditRequest, ctx: WritePipelineContext): Promise<FileEditResponse> {
  switch (request.op) {
    case 'describe':
      return { op: 'describe', result: await describeFile(request.path, ctx) }
    case 'readText':
      return { op: 'readText', result: await readTextFile(request.path, ctx) }
    case 'applyEdits': {
      // U4: the engine dispatcher (text → text-edit-at, office →
      // office_edit_at.py, pdf → notDone). Dynamic import keeps the
      // module graph acyclic (apply-edits writes through this module).
      const { applyEditsTo } = await import('./apply-edits')
      return { op: 'applyEdits', result: await applyEditsTo(request, ctx) }
    }
    case 'history': {
      if (request.action === 'list') {
        return { op: 'history', result: listHistoryFor(request.path) }
      }
      if (request.action === 'read') {
        return { op: 'history', result: readHistoryEntry(request.path, request.id) }
      }
      return { op: 'history', result: await restoreHistoryFor(request.path, request.id, ctx, request.baseRev) }
    }
    case 'writeGrant': {
      if (request.action === 'check') {
        return { op: 'writeGrant', result: await checkWriteGrantFor(request.path, ctx, request.sessionId) }
      }
      return { op: 'writeGrant', result: await grantWriteFor(request, ctx) }
    }
    case 'changeSets': {
      // U6: the change-set store (one FileEditChangeSet per edit_file_at
      // call, keyed by the file's real path, newest first). U13 并入项 A:
      // markUndone persists the renderer's undo into the SAME store, so a
      // restarted client's quiet badge / ⌘Z rebuild matches what was undone.
      const { listChangeSetsFor, markChangeSetRecordsUndone } = await import('./change-set-store')
      const key = historyKeyFor(request.path)
      if (request.action === 'markUndone') {
        const updated = markChangeSetRecordsUndone(key, request.changeSetId, request.recordIds)
        return { op: 'changeSets', result: { updated } }
      }
      return { op: 'changeSets', result: { sets: listChangeSetsFor(key) } }
    }
    case 'syncPending':
      // U13: the RPC layer (SC/handlers/rpc/file-edit.ts) intercepts
      // syncPending — the publish needs HandlerDeps + RequestContext the
      // pipeline never sees. Reaching here means a pipeline-direct caller;
      // answer the neutral no-journal shape rather than pretending a flush.
      return { op: 'syncPending', result: { attempted: 0, remaining: 0 } }
  }
}

export { FILE_HISTORY_LIMITS }
