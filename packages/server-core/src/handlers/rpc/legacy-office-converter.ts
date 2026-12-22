/**
 * POO-449 (U10 / UEV-12) — the legacy Office converter behind
 * `file:convert-legacy-office`.
 *
 * Converts a LOCAL legacy document (.doc / .xls / .ppt) into its modern
 * format (.docx / .xlsx / .pptx) so the existing viewers can open it. The
 * SOURCE FILE IS ONLY EVER READ — every product lands in the caller-supplied
 * output directory (the app's `legacy-office-converted/` data dir, injected
 * through `HandlerDeps.legacyOfficeConvertedRoot`), under an idempotent
 * sha-prefixed name, so a user/project folder is never polluted and a
 * re-open of the same source returns the same converted file.
 *
 * Engine order (Plan §2.4 capability matrix):
 *   1. LibreOffice (headless, isolated profile) — best fidelity (images and
 *      tables survive), all three kinds; present only on machines that have
 *      it installed. The isolated `-env:UserInstallation` profile keeps the
 *      run from colliding with a LibreOffice instance the user has open.
 *   2. macOS `textutil` — .doc only (the OS built-in; verified by the U0'
 *      spike to produce a docx-preview-openable OOXML body).
 *   3. SheetJS — .xls only, straight bytes→bytes (BIFF8 read, xlsx write;
 *      the same library powers the xlsx viewer).
 *   No applicable engine available on this machine → `unavailable` (the
 *   renderer explains the LibreOffice install path and keeps the OS exits).
 *
 * Bounds (UEV-16): the caller enforces the 100 MB source cap and runs the
 * conversion through the shared serial document-text queue; each engine
 * honors the 20 s budget (spawn-based engines KILL the child on expiry —
 * a real deadline, not a race).
 *
 * This module is a LEAF: node built-ins, the shared result types, and a
 * dynamic `xlsx` import only — no transport/sessions/diagnostics graph, so
 * isolated tests import it directly.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LEGACY_OFFICE_CONVERT_LIMITS, type ConvertLegacyOfficeResult } from '@polo-ai/shared/utils'
import { sanitizeFilename } from '../utils'

/** The legacy formats this converter understands. */
export type LegacyOfficeKind = 'doc' | 'xls' | 'ppt'

const TARGET_EXTENSIONS: Record<LegacyOfficeKind, 'docx' | 'xlsx' | 'pptx'> = {
  doc: 'docx',
  xls: 'xlsx',
  ppt: 'pptx',
}

/** The legacy kind for a path (slash and backslash separators both work). */
export function legacyExtensionKind(path: string): LegacyOfficeKind | null {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'doc' || ext === 'xls' || ext === 'ppt' ? (ext as LegacyOfficeKind) : null
}

/** sha256 of a file, streamed (the 100 MB cap makes a full read wasteful). */
export async function sha256File(path: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * The idempotent product name: `<source sha256 first 16>-<sanitized stem>.<new ext>`.
 * The hash prefix means the SAME source bytes always map to the SAME product
 * file (a re-open short-circuits), and different sources never collide.
 */
export function legacyOfficeOutputName(sourcePath: string, sourceSha256: string, kind: LegacyOfficeKind): string {
  const base = basename(sourcePath)
  const stem = base.slice(0, base.lastIndexOf('.') > 0 ? base.lastIndexOf('.') : base.length)
  return `${sourceSha256.slice(0, 16)}-${sanitizeFilename(stem)}.${TARGET_EXTENSIONS[kind]}`
}

/** The narrow logger surface the converter needs (PlatformServices.logger). */
export interface LegacyOfficeConvertLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface LegacyOfficeEngineContext {
  /** Validated, existing source file (read-only). */
  sourcePath: string
  /** The product directory — created by the pipeline before engines run. */
  outputDir: string
  /** The exact product file name the engine must produce. */
  outputName: string
  kind: LegacyOfficeKind
  targetExt: 'docx' | 'xlsx' | 'pptx'
  /** Wall-clock budget for THIS engine's run. */
  timeoutMs: number
  logger: LegacyOfficeConvertLogger
}

export interface LegacyOfficeEngine {
  readonly id: 'libreoffice' | 'textutil' | 'sheetjs'
  /** Whether this engine can convert this KIND at all (format capability). */
  appliesTo(kind: LegacyOfficeKind): boolean
  /** Whether the engine's binary/library exists on THIS machine. */
  isAvailable(): Promise<boolean>
  /** Run the conversion; must leave `<outputDir>/<outputName>` non-empty, or throw. */
  convert(ctx: LegacyOfficeEngineContext): Promise<void>
}

// ---------------------------------------------------------------------------
// process plumbing
// ---------------------------------------------------------------------------

interface RunOutcome {
  code: number | null
  timedOut: boolean
}

/**
 * Enforce the wall-clock budget on ONE engine run. Spawn-based engines kill
 * their child themselves; this is the belt-and-braces rejection so a hung
 * engine (or a fake one in tests) can never wedge the serial queue past the
 * contract's budget. The abandoned promise is prevented from surfacing a
 * later unhandled rejection.
 */
function withDeadline(run: Promise<void>, timeoutMs: number, engineId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`engine ${engineId} exceeded its ${timeoutMs} ms budget`))
    }, timeoutMs)
    timer.unref?.()
    run.then(
      () => { clearTimeout(timer); resolve() },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * Spawn a converter binary, kill it at the deadline (SIGTERM → SIGKILL), and
 * answer with its exit code. stdio is discarded — the renderer-facing result
 * is the closed status set, the local log gets codes, not chatter.
 *
 * Review P2-7: the child is spawned as its own PROCESS GROUP LEADER
 * (`detached` on POSIX) and the deadline kills the whole GROUP
 * (`process.kill(-pid)`) — LibreOffice's headless run can fork helper
 * processes (`soffice.bin`, oosplash), and a direct-child kill could leave
 * them orphaned and holding the profile/output locks.
 */
function runProcess(bin: string, args: string[], timeoutMs: number): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(bin, args, {
        stdio: 'ignore',
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } catch {
      resolve({ code: -1, timedOut: false })
      return
    }
    const killTree = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return
      if (process.platform !== 'win32') {
        // Negative pid = the whole process group (the child is its own group
        // leader via `detached`).
        try {
          process.kill(-child.pid, signal)
          return
        } catch { /* already gone */ }
      }
      try { child.kill(signal) } catch { /* already gone */ }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
      // Some converters ignore SIGTERM — the SIGKILL follows so the deadline
      // is real even then.
      setTimeout(() => { killTree('SIGKILL') }, 1_000).unref?.()
    }, timeoutMs)
    timer.unref?.()
    child.once('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: -1, timedOut })
    })
    child.once('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, timedOut })
    })
  })
}

/** The LibreOffice binary candidates, in probe order (Plan §2.4 step 4). */
export const LIBREOFFICE_CANDIDATES = [
  'soffice', // PATH (brew shim etc.)
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  join(process.env.HOME ?? '~', 'Applications', 'LibreOffice.app', 'Contents', 'MacOS', 'soffice'),
  'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
] as const

/** Convert with LibreOffice's headless converter under an isolated profile.
 * Review P2-7: the budget is the ENGINE CALL's `ctx.timeoutMs` (the caller's
 * contract), not the global constant. */
async function libreOfficeConvert(binary: string, args: string[], timeoutMs: number): Promise<RunOutcome> {
  return await runProcess(binary, args, timeoutMs)
}

/**
 * LibreOffice engine. Availability is probed ONCE per process (`--version`
 * against each candidate; a shim that cannot exec — e.g. a brew wrapper
 * whose app was deleted — fails the probe and the next candidate runs) and
 * cached; tests replace the whole engine list, so the cache never matters
 * there.
 */
let resolvedLibreOffice: string | null | undefined
export function resetLibreOfficeProbeCache(): void {
  resolvedLibreOffice = undefined
}
async function probeLibreOffice(): Promise<string | null> {
  if (resolvedLibreOffice !== undefined) return resolvedLibreOffice
  for (const candidate of LIBREOFFICE_CANDIDATES) {
    // Absolute candidates must exist on disk; the PATH candidate relies on
    // the probe itself (a broken shim answers non-zero).
    if (candidate !== 'soffice' && !existsSync(candidate)) continue
    const outcome = await runProcess(candidate, ['--version'], 10_000)
    if (outcome.code === 0) {
      resolvedLibreOffice = candidate
      return candidate
    }
  }
  resolvedLibreOffice = null
  return null
}

export const libreOfficeEngine: LegacyOfficeEngine = {
  id: 'libreoffice',
  appliesTo: () => true,
  isAvailable: async () => (await probeLibreOffice()) !== null,
  async convert(ctx) {
    const binary = await probeLibreOffice()
    if (!binary) throw new Error('LibreOffice probe failed at convert time')
    // Isolated profile so a user-open LibreOffice instance (or a stale lock
    // in the default profile) cannot make our headless run bail out.
    const profileDir = await mkdtemp(join(tmpdir(), 'polo-legacy-office-profile-'))
    try {
      const outcome = await libreOfficeConvert(binary, [
        `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
        '--headless',
        '--norestore',
        '--convert-to',
        ctx.targetExt,
        '--outdir',
        ctx.outputDir,
        ctx.sourcePath,
      ], ctx.timeoutMs)
      if (outcome.timedOut) throw new Error(`LibreOffice conversion exceeded ${ctx.timeoutMs} ms (killed)`)
      if (outcome.code !== 0) throw new Error(`LibreOffice converter exited with code ${outcome.code}`)
      // soffice names the product `<source stem>.<new ext>` — move it to the
      // idempotent sha-prefixed name the contract promises.
      const produced = join(ctx.outputDir, defaultLibreOfficeProductName(ctx.sourcePath, ctx.targetExt))
      if (!existsSync(produced)) throw new Error('LibreOffice reported success but produced no file')
      await rename(produced, join(ctx.outputDir, ctx.outputName))
    } finally {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {})
    }
  },
}

/** `<source stem>.<target ext>` — soffice's deterministic product name. */
function defaultLibreOfficeProductName(sourcePath: string, targetExt: string): string {
  const base = basename(sourcePath)
  const stem = base.slice(0, base.lastIndexOf('.') > 0 ? base.lastIndexOf('.') : base.length)
  return `${stem}.${targetExt}`
}

/** macOS's built-in doc converter — .doc only, per the capability matrix. */
export const textutilEngine: LegacyOfficeEngine = {
  id: 'textutil',
  appliesTo: (kind) => kind === 'doc',
  async isAvailable() {
    return process.platform === 'darwin' && existsSync('/usr/bin/textutil')
  },
  async convert(ctx) {
    const outcome = await runProcess(
      '/usr/bin/textutil',
      ['-convert', ctx.targetExt, '-output', join(ctx.outputDir, ctx.outputName), ctx.sourcePath],
      ctx.timeoutMs,
    )
    if (outcome.timedOut) throw new Error(`textutil conversion exceeded ${ctx.timeoutMs} ms (killed)`)
    if (outcome.code !== 0) throw new Error(`textutil exited with code ${outcome.code}`)
  },
}

// ---------------------------------------------------------------------------
// SheetJS engine (.xls)
// ---------------------------------------------------------------------------

/** The dynamically imported xlsx module surface this engine uses. */
interface SheetJsModule {
  read(data: Buffer, opts?: { type: 'buffer' }): unknown
  write(wb: unknown, opts: { type: 'buffer'; bookType: 'xlsx' }): Buffer
}

let cachedSheetJs: SheetJsModule | null | undefined
export function resetSheetJsCache(): void {
  cachedSheetJs = undefined
}

async function loadSheetJs(): Promise<SheetJsModule | null> {
  if (cachedSheetJs !== undefined) return cachedSheetJs
  try {
    // The namespace/default dance covers both interops (bun ESM wrapper vs
    // node's cjs-module-lexer on xlsx's `module.exports = XLSX` shape).
    const mod = await import('xlsx')
    const resolved = ((mod as { default?: unknown }).default ?? mod) as SheetJsModule
    if (typeof resolved?.read !== 'function' || typeof resolved?.write !== 'function') throw new Error('xlsx module shape unexpected')
    cachedSheetJs = resolved
    return resolved
  } catch {
    cachedSheetJs = null
    return null
  }
}

export const sheetJsEngine: LegacyOfficeEngine = {
  id: 'sheetjs',
  appliesTo: (kind) => kind === 'xls',
  isAvailable: async () => (await loadSheetJs()) !== null,
  async convert(ctx) {
    const XLSX = await loadSheetJs()
    if (!XLSX) throw new Error('xlsx library unavailable')
    const { readFile, writeFile: writeFileAsync } = await import('node:fs/promises')
    const input = await readFile(ctx.sourcePath)
    if (input.byteLength > LEGACY_OFFICE_CONVERT_LIMITS.sheetJsMaxBytes) {
      // Same cap as the xlsx viewer (25 MiB): a legacy workbook bigger than
      // the viewer could ever show is refused rather than converted.
      throw new Error(`legacy workbook exceeds the ${LEGACY_OFFICE_CONVERT_LIMITS.sheetJsMaxBytes}-byte SheetJS input cap`)
    }
    const workbook = XLSX.read(input, { type: 'buffer' })
    const out = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })
    if (!out || out.byteLength === 0) throw new Error('SheetJS produced an empty workbook')
    // Temp file + rename: a torn write never leaves a "non-empty" product
    // that the idempotency check would later trust.
    const finalPath = join(ctx.outputDir, ctx.outputName)
    const tempPath = `${finalPath}.tmp-${Date.now()}`
    await writeFile(tempPath, out)
    await rename(tempPath, finalPath)
  },
}

/**
 * The default engine chain (mutable bundle — the isolated tests substitute
 * fakes here the same way `documentTextWorkerFactory` does).
 */
export const legacyOfficeEngines: { list: LegacyOfficeEngine[] } = {
  list: [libreOfficeEngine, textutilEngine, sheetJsEngine],
}

// ---------------------------------------------------------------------------
// the conversion pipeline
// ---------------------------------------------------------------------------

export interface LegacyOfficeConversionRequest {
  /** Validated, existing LOCAL source file. Only ever read. */
  sourcePath: string
  /** The product directory (the handler resolves `legacyOfficeConvertedRoot`). */
  outputDir: string
  logger: LegacyOfficeConvertLogger
  /** Defaults to `LEGACY_OFFICE_CONVERT_LIMITS.timeoutMs`. */
  timeoutMs?: number
}

/** Stat the source once, before conversion — the source-immutability test
 * compares sha256 + mtime across the run against these numbers. */
export interface SourceSnapshot {
  sha256: string
  sizeBytes: number
  mtimeMs: number
}

/**
 * Convert one legacy Office file. Idempotent: when the sha-prefixed product
 * already exists and is non-empty, it is returned WITHOUT running any
 * engine. Engines run in list order; the first successful non-empty product
 * wins. Every failure maps onto the closed status set — raw errors only
 * reach the local log.
 */
export async function convertLegacyOfficeFile(
  request: LegacyOfficeConversionRequest,
): Promise<ConvertLegacyOfficeResult> {
  const kind = legacyExtensionKind(request.sourcePath)
  if (!kind) return { status: 'unsupported' }

  const timeoutMs = request.timeoutMs ?? LEGACY_OFFICE_CONVERT_LIMITS.timeoutMs
  const logger = request.logger
  const sourceSha256 = await sha256File(request.sourcePath)
  const outputName = legacyOfficeOutputName(request.sourcePath, sourceSha256, kind)

  await mkdir(request.outputDir, { recursive: true })
  const existing = await stat(join(request.outputDir, outputName)).catch(() => null)
  if (existing?.isFile() && existing.size > 0) {
    logger.info(`convertLegacyOffice: idempotent hit for ${outputName}`)
    return { status: 'ok', path: join(request.outputDir, outputName) }
  }

  // Review P2-7: the engines convert a COPY of the source in a private
  // staging directory — the user's source directory is never a working
  // directory. LibreOffice in particular writes lock artifacts
  // (`.~lock.<name>#`) beside its INPUT and cannot clean them up when it is
  // killed at the deadline; staging the copy makes that a non-event for the
  // source folder. The copy is byte-identical, so the sha-prefixed product
  // name (already computed from the original bytes) and the idempotency key
  // are unchanged, and the staged file keeps the original BASENAME so
  // soffice's `<stem>.<ext>` product name still matches the rename below.
  const stagingDir = await mkdtemp(join(tmpdir(), 'polo-legacy-office-stage-'))
  const stagedSource = join(stagingDir, basename(request.sourcePath))
  try {
    await copyFile(request.sourcePath, stagedSource)

    let applicableCount = 0
    let sawFailure = false
    for (const engine of legacyOfficeEngines.list) {
      if (!engine.appliesTo(kind)) continue
      applicableCount += 1
      let available = false
      try {
        available = await engine.isAvailable()
      } catch (probeError) {
        logger.warn(`convertLegacyOffice: engine ${engine.id} probe threw:`, probeError instanceof Error ? probeError.message : probeError)
      }
      if (!available) continue

      const ctx: LegacyOfficeEngineContext = {
        sourcePath: stagedSource,
        outputDir: request.outputDir,
        outputName,
        kind,
        targetExt: TARGET_EXTENSIONS[kind],
        timeoutMs,
        logger,
      }
      try {
        await withDeadline(engine.convert(ctx), timeoutMs, engine.id)
        const produced = await stat(join(request.outputDir, outputName)).catch(() => null)
        if (produced?.isFile() && produced.size > 0) {
          return { status: 'ok', path: join(request.outputDir, outputName) }
        }
        // The engine claimed success but left nothing usable — treat it like a
        // failure and fall through to the next engine.
        logger.warn(`convertLegacyOffice: engine ${engine.id} produced no file`)
        sawFailure = true
      } catch (convertError) {
        sawFailure = true
        logger.error(
          `convertLegacyOffice: engine ${engine.id} failed:`,
          convertError instanceof Error ? convertError.message : convertError,
        )
        // Clean any torn product so a later engine (or retry) starts clean.
        await unlink(join(request.outputDir, outputName)).catch(() => {})
      }
    }

    // A converter that RAN and failed is 'failed'; only a machine with no
    // usable converter at all is 'unavailable' (the renderer's install hint).
    if (applicableCount === 0) return { status: 'unavailable' }
    return sawFailure ? { status: 'failed' } : { status: 'unavailable' }
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
  }
}
