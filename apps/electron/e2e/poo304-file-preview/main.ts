/**
 * POO-304 chat file preview harness main process (structure mirrors
 * e2e/poo265-browser-unify/main.ts).
 *
 * Production code under test: BrowserAreaManager's openFile (preview scope /
 * render scope / reference tabs / dedup / same-name recovery), the file-tab
 * renderer surfaces (FileTabContent → OfficeDocumentView / ProjectFileTabContent
 * / FilePreviewPane), the shared chat-link openers, and the U6 popout carrier
 * rendering office tabs. Only the account / transport / file-read / project
 * boundaries are isolated fixtures: a fixture session in a REAL-home
 * `poo304-test-` workspace (NOT tmpdir — the POO-304 preview containment is
 * judged against home ∪ temp ∪ caller dirs, and this harness pins its own
 * dirs under the real home), plus fixture read channels that carry the
 * PRODUCTION read semantics (validate → bytes; HEIC/HEIF/TIFF transcode via
 * the Electron imageProcessor with the coded refusal; MarkItDown text
 * extraction with the production limits — since POO-318 ON A worker_threads
 * worker, like the production handler) and a fixture project store with a
 * stubbed admin (getAsset/getDownload) behind the REAL
 * PC_FETCH_CONFIRM_BYTES gate.
 *
 * Flow: build dir assets → 1440×900 host window (pages/host) → fixture
 * preparation (probe docs, big xlsx, sips-transcoded images) → scenario
 * registry (scenarios/) → evidence (runtime.json + screenshots + scenario
 * JSON) → teardown. Exit code = failed implemented scenarios > 0 ? 1 : 0.
 */
import { app, BrowserWindow, Menu, dialog, nativeImage, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { join, resolve, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, rmSync, statSync, realpathSync, openSync, writeSync, closeSync, ftruncateSync } from 'node:fs'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { IMAGE_TRANSCODE_UNSUPPORTED, type ExtractDocumentTextResult } from '@polo-ai/shared/utils'
import { validateFilePath, resolvePreviewableFilePath } from '@polo-ai/server-core/handlers'
// PC_FETCH_CONFIRM_BYTES lives in server-core's local-files module, which the
// package exports map does not expose as a subpath (esbuild's src-layout probe
// would find it, but tsc cannot) — a relative import into THIS worktree's
// sources keeps both resolvers honest.
import { PC_FETCH_CONFIRM_BYTES } from '../../../../packages/server-core/src/project-context/local-files'
// POO-318 WT-01: the conversion-seam factory rides the SAME module as the
// limits — the factory bundled here is the PRODUCTION one, so resolveScript()
// looks for `document-text-worker.cjs` beside this bundled main (build.mjs
// emits it there). The worker ENTRY's value side stays out of this bundle —
// only its types cross over, via the runner below (structural typing: the
// exported DocumentTextWorkerHandle already carries the request/reply types).
import { documentTextWorkerFactory, EXTRACT_DOCUMENT_TEXT_LIMITS } from '@polo-ai/server-core/handlers/rpc/files'
import { encodeRpcErrorCodeInMessage, readRpcErrorCode } from '../../src/shared/rpc-error-bridge'
import { BrowserPaneManager } from '../../src/main/browser-pane-manager'
import { BrowserAreaManager } from '../../src/main/browser-area-manager'
import { registerPoloFileScheme } from '../../src/main/browser-file-protocol'
import { registerBrowserFileTabClickIpc } from '../../src/main/handlers/browser-area'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from '../../src/main/webview-security'
// The file channels exercise the PRODUCTION platform image processor (the
// POO-304 D9 HEIC/TIFF fallback lives there) — same shape as the real
// file:readDataUrl handler, which reads deps.platform.imageProcessor.
import { createElectronPlatform } from '../../src/main/platform'
import { setSyncTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { scenarios } from './scenarios'
import type { Scenario, ScenarioContext } from './scenarios/types'

// esbuild compiles this module to CJS for Electron main, where import.meta is
// unavailable — __dirname is the build dir at runtime.
const BUILD = process.env.POO304_BUILD_DIR!
const OUT = process.env.POO304_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO304_SOURCE_REF ?? 'unknown'
const SESSION = 'sess-p304'
const WORKSPACE_ID = 'ws-p304'

// POO-304 fixture project identity (the download folder layout mirrors the
// production `~/Polo/项目文件/<空间>/<项目>/` under the test root).
const PROJECT_SPACE_NAME = 'Apollo 项目空间'
const PROJECT_NAME = 'APO 大屏'

const JSZIP_XLSX_XMLNS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const OFFICE_XLSX_LIBRARY_MAX_BYTES = 26_214_400 // react-xlsx's REAL rejection threshold

// R1: production-surface URL prefixes — file URLs under <BUILD>/pages/ (host
// page bundle) or <BUILD>/renderer/ (toolbar / empty-state / canvas-popout /
// browser-area). Both spellings are accepted (/tmp is a symlink on macOS).
const BUILD_REAL = (() => { try { return realpathSync(BUILD) } catch { return BUILD } })()
const PRODUCTION_URL_PREFIXES: string[] = [join(BUILD, 'pages'), join(BUILD, 'renderer'), join(BUILD_REAL, 'pages'), join(BUILD_REAL, 'renderer')]
  .map(dir => pathToFileURL(dir + sep).href)

// The OS boundary is a RECORDER: every stubbed open lands here with the
// running scenario attached; scenarios assert against their own records and
// UNCLAIMED records fail the run (the fixture never touches the OS unless a
// scenario asserts the handoff).
const osOpenRecords: Array<{ scenario: string | null; kind: string; target: string; claimed: boolean; at: string }> = []
let currentScenario: Record<string, unknown> | null = null
const recordOsOpen = (kind: string, target: string) => {
  const scenario = currentScenario ? (currentScenario.id as string) : null
  osOpenRecords.push({ scenario, kind, target, claimed: false, at: new Date().toISOString() })
  console.warn(`[poo304-file-preview] recorded OS ${kind} (scenario: ${scenario ?? 'none'}): ${target}`)
}

// Native popups are unanswerable in a harness run — neutralize them (the
// production paths run up to the popup; the popup never blocks the run).
const realBuildFromTemplate = Menu.buildFromTemplate.bind(Menu)
;(Menu as unknown as { buildFromTemplate: (template: unknown) => Electron.Menu }).buildFromTemplate = (template: unknown) => {
  const menu = realBuildFromTemplate(template as never)
  ;(menu as unknown as { popup: (options?: unknown) => void }).popup = () => {}
  return menu
}
;(dialog as unknown as { showMessageBox: (...args: unknown[]) => unknown }).showMessageBox = async () => ({ response: 0, checkboxChecked: false })
;(shell as unknown as { openExternal: (url: string) => Promise<unknown> }).openExternal = async (url: string) => {
  recordOsOpen('shell.openExternal', url)
}

registerPoloFileScheme()

/** The production platform services over the real Electron APIs — the file
 * channels call its imageProcessor exactly like the real file:readDataUrl
 * handler (deps.platform.imageProcessor.process). */
const electronPlatform = createElectronPlatform({
  app,
  nativeImage,
  shell,
  nativeTheme: (require('electron') as typeof import('electron')).nativeTheme,
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  isDebugMode: false,
})

mkdirSync(OUT, { recursive: true })
const result: Record<string, unknown> & {
  scenarios: Array<Record<string, unknown>>
  captures: Array<Record<string, unknown>>
  evidenceFiles: string[]
  consoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; claimed?: boolean }>
  guestConsoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; line: number }>
  osOpenRecords: Array<Record<string, unknown>>
  openFileWireCalls: Array<Record<string, unknown>>
  pcCalls: Array<Record<string, unknown>>
  fixtureNotes: Record<string, unknown>
  cleanupErrors: unknown[]
  uncaughtExceptions: string[]
  unhandledRejections: string[]
  orphanChecks: Array<Record<string, unknown>>
} = {
  sourceRef: SOURCE_REF,
  startedAt: new Date().toISOString(),
  scenarios: [],
  captures: [],
  evidenceFiles: [],
  consoleErrors: [],
  guestConsoleErrors: [],
  osOpenRecords: [],
  openFileWireCalls: [],
  pcCalls: [],
  fixtureNotes: {},
  cleanupErrors: [],
  uncaughtExceptions: [],
  unhandledRejections: [],
  orphanChecks: [],
}
try { result.buildFingerprint = readFileSync(join(BUILD, 'build-fingerprint.txt'), 'utf8').trim() } catch {}
const delay = (ms = 150) => new Promise<void>(r => setTimeout(r, ms))
async function until(probe: () => unknown | Promise<unknown>, ms = 15000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 120)}`)
}
const js = <T = unknown>(expr: string): Promise<T> => host!.webContents.executeJavaScript(expr) as Promise<T>
const sanitize = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '-')

let host: BrowserWindow | null = null
let bpm: BrowserPaneManager | null = null
let browserArea: BrowserAreaManager | null = null
let workspace: string | null = null
let outsideDir: string | null = null
let sessionDir: string | null = null

/** The REAL-home workspace root (never tmpdir — see the header note). */
function makeTestRoot(suffix: string): string {
  const home = realpathSync.native(homedir())
  const root = join(home, `poo304-test-${Date.now().toString(36)}-${suffix}`)
  mkdirSync(root, { recursive: true })
  return realpathSync.native(root)
}

// ── Fixture preparation ───────────────────────────────────────────────────
// Everything the scenarios open lives under the REAL home (see makeTestRoot):
// probe documents copied from the build dir, runtime-generated xlsx files
// (jszip, STORE compression — no new dependencies), sips-transcoded images,
// a Chinese-and-spaces named docx copy, an unpreviewable .cmd, and an
// out-of-render-scope html (under the test root but OUTSIDE the session ∪
// workspace scope dirs → preview OK, `polo-file:` render refused → the
// read-only SOURCE tab).
const fixtureInfo: {
  transcodeMethod: { heic: string; tiff: string }
  bigXlsxBytes: number
  outsideHtml: string | null
} = {
  transcodeMethod: { heic: 'none', tiff: 'none' },
  bigXlsxBytes: 0,
  outsideHtml: null,
}

function buildWorkbookXml(sheetNames: string[]): string {
  const sheets = sheetNames.map((name, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${JSZIP_XLSX_XMLNS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets}</sheets></workbook>`
}
function buildWorkbookRels(count: number): string {
  const rels = Array.from({ length: count }, (_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`
}
function buildContentTypes(sheetCount: number): string {
  const overrides = Array.from({ length: sheetCount }, (_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`
}
function buildSheetXml(rows: string[][]): string {
  const body = rows.map((cells, rowIndex) => {
    const rowNumber = rowIndex + 1
    const rowXml = cells.map((value, colIndex) => `<c r="${String.fromCharCode(65 + colIndex)}${rowNumber}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')
    return `<row r="${rowNumber}">${rowXml}</row>`
  }).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${JSZIP_XLSX_XMLNS}"><sheetData>${body}</sheetData></worksheet>`
}

/** A minimal, legal xlsx with the given sheet names/content, STORE-compressed
 * (compression would defeat the TEXT-01 size gate; STORE is a valid zip
 * method Excel/SheetJS both accept). */
async function writeXlsx(path: string, sheets: Array<{ name: string; rows: string[][] }>): Promise<number> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  zip.file('[Content_Types].xml', buildContentTypes(sheets.length))
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
  zip.file('xl/workbook.xml', buildWorkbookXml(sheets.map(s => s.name)))
  zip.file('xl/_rels/workbook.xml.rels', buildWorkbookRels(sheets.length))
  sheets.forEach((sheet, index) => zip.file(`xl/worksheets/sheet${index + 1}.xml`, buildSheetXml(sheet.rows)))
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' })
  writeFileSync(path, buffer)
  return buffer.length
}

/** Convert a png into a transcode-only image with macOS `sips`. Returns the
 * method actually used (`sips` / `desktop-pictures` fallback / `failed`). */
function transcodeImage(sourcePng: string, target: string, format: 'heic' | 'tiff'): string {
  try {
    execFileSync('/usr/bin/sips', ['-s', 'format', format, sourcePng, '--out', target], { stdio: 'ignore' })
    if (existsSync(target) && statSync(target).size > 0) return 'sips'
  } catch { /* fall through to the desktop-pictures fallback */ }
  if (format === 'heic') {
    // Documented fallback: a stock HEIC from the OS wallpaper library.
    const pictures = '/System/Library/Desktop Pictures'
    try {
      const candidates = require('node:fs').readdirSync(pictures).filter((name: string) => name.toLowerCase().endsWith('.heic'))
      if (candidates.length > 0) {
        copyFileSync(join(pictures, candidates[0]), target)
        return 'desktop-pictures'
      }
    } catch { /* no stock picture available */ }
  }
  return 'failed'
}

async function prepareFixtures(): Promise<void> {
  workspace = makeTestRoot('ws')
  outsideDir = makeTestRoot('outside')
  sessionDir = join(workspace, 'sessions', SESSION)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(workspace, 'fixtures'), { recursive: true })
  mkdirSync(join(workspace, 'Polo', '项目文件', PROJECT_SPACE_NAME, PROJECT_NAME), { recursive: true })

  const fixturesFrom = join(__dirname, 'fixtures')
  const probeDocx = join(workspace, 'fixtures', 'probe-docx.docx')
  copyFileSync(join(fixturesFrom, 'probe-docx.docx'), probeDocx)
  copyFileSync(join(fixturesFrom, 'probe-pptx.pptx'), join(workspace, 'fixtures', 'probe-pptx.pptx'))
  copyFileSync(join(fixturesFrom, 'probe-xlsx.xlsx'), join(workspace, 'fixtures', 'probe-xlsx.xlsx'))
  // LINK-01: the SAME document under a Chinese + spaces name.
  copyFileSync(probeDocx, join(workspace, 'fixtures', 'POO304 中文 空格 测试文档.docx'))
  // LINK-02: a script the viewer must refuse (localized face, no English).
  writeFileSync(join(workspace, 'fixtures', '安装脚本.cmd'), '@echo off\r\nexit /b 0\r\n')

  // A real png (1×1, base64) as the sips source; the transcode targets.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
  const pngPath = join(workspace, 'fixtures', '照片.png')
  writeFileSync(pngPath, png)
  fixtureInfo.transcodeMethod.heic = transcodeImage(pngPath, join(workspace, 'fixtures', '照片.heic'), 'heic')
  fixtureInfo.transcodeMethod.tiff = transcodeImage(pngPath, join(workspace, 'fixtures', '照片.tiff'), 'tiff')
  // A CORRUPT transcode-only image: random bytes with the .heic extension —
  // the device image processor must refuse it with the coded error and the
  // tab must show the localized unsupported face.
  writeFileSync(join(workspace, 'fixtures', '损坏图片.heic'), randomBytes(2048))

  // TEXT-01: a REAL .xlsx over the react-xlsx 25 MiB rejection threshold,
  // generated at runtime (fixture files never carry bulk bytes in git).
  const filler = 'POO304文字版本验证内容'.repeat(1800) // ~14.4k chars per cell (< 32767 limit)
  const rows: string[][] = Array.from({ length: 700 }, (_, i) => [`${i + 1} 行`, filler])
  fixtureInfo.bigXlsxBytes = await writeXlsx(join(workspace, 'fixtures', '大表格-超限.xlsx'), [{ name: '超限数据', rows }])
  console.log(`[poo304-file-preview] big xlsx: ${fixtureInfo.bigXlsxBytes} bytes (gate ${OFFICE_XLSX_LIBRARY_MAX_BYTES})`)

  // OFFICE-02: a legal TWO-sheet workbook (the committed probe-xlsx is
  // single-sheet; the sheet-tabs strip needs >1 sheet).
  await writeXlsx(join(workspace, 'fixtures', '多表-排期.xlsx'), [
    { name: '排期', rows: [['阶段', '负责人'], ['开发', '林奕'], ['验收', '陈晓']] },
    { name: '风险', rows: [['风险', '缓解'], ['进度', '周会同步']] },
  ])

  // TAB-03: HTML inside the preview scope (real home) but OUTSIDE the
  // session ∪ workspace scope dirs — read-only SOURCE tab, never a page.
  fixtureInfo.outsideHtml = join(outsideDir, '范围外.html')
  writeFileSync(fixtureInfo.outsideHtml, '<!doctype html><html><body><h1>POO304 范围外 HTML</h1></body></html>\n')
}

/** The generic 100 MB render gate test file: a SPARSE file (header bytes +
 * ftruncate) — `statSync` reports the real size, the disk holds almost
 * nothing, and nothing ever reads it (the gate stops before the viewer). */
function writeSparseFile(path: string, sizeBytes: number): void {
  const fd = openSync(path, 'w')
  try {
    writeSync(fd, Buffer.alloc(64, 0x50))
    ftruncateSync(fd, sizeBytes)
  } finally {
    closeSync(fd)
  }
}

// ── Fixture project store (REF scenarios) ─────────────────────────────────
// The trusted-side shape with a STUBBED admin: getAsset supplies the current
// version/name, getDownload supplies the grant (its `sizeBytes` drives the
// REAL PC_FETCH_CONFIRM_BYTES gate), and the "download" lands the bytes in
// the production folder layout under the test root. The confirm threshold,
// the result contracts and the registry semantics mirror
// server-core's pcFetchProjectFile (verified constants, fixture transport).
interface PcAssetConfig { id: string; name: string; version: number; grantBytes: number; source: 'probe-docx' | 'sparse' }
const pcStore: {
  latencyMs: number
  assets: Map<string, PcAssetConfig>
  calls: Array<{ method: string; input: Record<string, unknown>; at: string; note?: string }>
  registry: Map<string, { path: string; version: number }>
} = {
  latencyMs: 0,
  assets: new Map(),
  calls: [],
  registry: new Map(),
}
function resetPcStore(): void {
  pcStore.latencyMs = 0
  pcStore.calls.length = 0
  pcStore.registry.clear()
  pcStore.assets.clear()
}
function codedPcError(code: string, message: string): Error {
  return new Error(encodeRpcErrorCodeInMessage(code, message))
}

async function fixturePcFetchProjectFile(input: Record<string, unknown>): Promise<unknown> {
  const started = Date.now()
  const record = (note: string) => pcStore.calls.push({ method: 'pcFetchProjectFile', input: JSON.parse(JSON.stringify(input)), at: new Date().toISOString(), note })
  if (pcStore.latencyMs > 0) await delay(pcStore.latencyMs)
  const assetId = String(input.assetId ?? '')
  const asset = pcStore.assets.get(assetId)
  if (!asset) throw codedPcError('pc_not_found', `fixture asset ${assetId} not found`)
  if (typeof input.sessionId === 'string' && input.sessionId !== SESSION) {
    throw codedPcError('pc_forbidden', 'The session is not bound to the requested project')
  }
  const version = asset.version
  const gate = asset.grantBytes > PC_FETCH_CONFIRM_BYTES && input.largeFileConfirmed !== true
  if (gate) {
    record(`needsConfirm ${asset.grantBytes} > ${PC_FETCH_CONFIRM_BYTES}`)
    return { needsConfirm: true, sizeBytes: asset.grantBytes, version, name: asset.name }
  }
  const dir = join(workspace!, 'Polo', '项目文件', PROJECT_SPACE_NAME, PROJECT_NAME)
  mkdirSync(dir, { recursive: true })
  const safeName = asset.name.replace(/[/\\:]+/g, '_')
  const savedPath = join(dir, safeName)
  const registryKey = `${assetId}@v${version}`
  const hit = pcStore.registry.get(registryKey)
  if (hit && hit.path === savedPath) {
    record(`reused ${savedPath}`)
    return { path: savedPath, version, name: asset.name, reused: true, sizeBytes: statSync(savedPath).size }
  }
  if (asset.source === 'sparse') writeSparseFile(savedPath, asset.grantBytes)
  else copyFileSync(join(workspace!, 'fixtures', 'probe-docx.docx'), savedPath)
  pcStore.registry.set(registryKey, { path: savedPath, version })
  record(`saved ${savedPath} (${asset.grantBytes} grant bytes, ${Date.now() - started}ms)`)
  return { path: savedPath, version, name: asset.name, reused: false, sizeBytes: statSync(savedPath).size }
}

function fixturePcGetAsset(input: Record<string, unknown>): unknown {
  pcStore.calls.push({ method: 'pcGetAsset', input: JSON.parse(JSON.stringify(input)), at: new Date().toISOString() })
  const asset = pcStore.assets.get(String(input.assetId ?? ''))
  if (!asset) throw codedPcError('pc_not_found', `fixture asset ${String(input.assetId)} not found`)
  return {
    asset: {
      id: asset.id,
      name: asset.name,
      status: 'active',
      trashedAt: null,
      current: { version: asset.version, checksumSha256: null, confirmedAt: '2026-12-01T09:00:00+08:00' },
    },
  }
}

/** Configure the REF scenario's assets. `grantBytes` rides the REAL
 * PC_FETCH_CONFIRM_BYTES gate (>50 MB asks, ≤50 MB downloads straight away). */
function configurePcAssets(assets: Array<Partial<PcAssetConfig> & { id: string }>): void {
  for (const asset of assets) {
    pcStore.assets.set(asset.id, {
      id: asset.id,
      name: asset.name ?? `${asset.id}.docx`,
      version: asset.version ?? 1,
      grantBytes: asset.grantBytes ?? 1024 * 1024,
      source: asset.source ?? 'probe-docx',
    })
  }
}

// ── POO-318: the document-text conversion runs OFF the main loop ──────────
// Local mirror of server-core files.ts's PRIVATE runner + serial queue (the
// module exports only the factory/limits seams, and packages/ is outside this
// harness's change scope). The semantics follow files.ts verbatim so the
// WT-01 probe exercises the production shape, not a harness approximation:
// - ONE conversion at a time (the queue); concurrent conversions never STACK;
// - one one-shot worker per conversion; every outcome terminates the thread;
// - budget expiry → REAL `worker.terminate()` (markitdown-js' synchronous xlsx
//   parse is only killable on a worker thread);
// - the closed status set is the ONLY thing that crosses back; the raw
//   converter error text stays in this (harness main's) log.

/** One conversion at a time — files.ts enqueueDocumentTextConversion, kept. */
let documentTextConversion: Promise<unknown> = Promise.resolve()
function enqueueDocumentTextConversion<T>(task: () => Promise<T>): Promise<T> {
  // Whichever way the previous conversion settled, the next one starts fresh.
  const run = documentTextConversion.then(task, task)
  documentTextConversion = run.catch(() => undefined)
  return run
}

/** One conversion on one one-shot worker — files.ts convertDocumentTextInWorker,
 * with the deps.platform.logger calls mapped onto the harness console. */
function convertDocumentTextInWorker(workerScript: string, safePath: string): Promise<ExtractDocumentTextResult> {
  return new Promise<ExtractDocumentTextResult>((resolveResult) => {
    const worker = documentTextWorkerFactory.create(workerScript)
    let settled = false
    let budgetTimer: ReturnType<typeof setTimeout> | undefined

    const settle = (result: ExtractDocumentTextResult): Promise<void> => {
      if (settled) return Promise.resolve()
      settled = true
      if (budgetTimer !== undefined) clearTimeout(budgetTimer)
      // One-shot lifecycle — the worker never answers twice. Await terminate
      // so the 'exit' event lands BEFORE the caller's promise resolves.
      return Promise.resolve(worker.terminate()).catch(() => {}).then(() => resolveResult(result))
    }

    budgetTimer = setTimeout(
      () => void settle({ status: 'timeout' }),
      EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs,
    )

    worker.on('message', (reply) => {
      if (!reply || reply.ok !== true) {
        const message = reply && reply.ok === false ? reply.message : 'malformed worker reply'
        console.warn('[poo304-file-preview] extractDocumentText: worker conversion failed:', message)
        void settle({ status: 'failed' })
        return
      }
      if (!reply.text) {
        void settle({ status: 'unsupported' })
        return
      }
      const truncated = reply.text.length > EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
      void settle({
        status: 'ok',
        text: truncated ? reply.text.slice(0, EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars) : reply.text,
        truncated,
      })
    })
    worker.on('error', (error) => {
      console.warn('[poo304-file-preview] extractDocumentText: worker errored:', error instanceof Error ? error.message : error)
      void settle({ status: 'failed' })
    })
    worker.on('exit', (exitCode) => {
      // Died without a reply and without the budget firing (crash / kill).
      if (!settled) {
        console.warn(`[poo304-file-preview] extractDocumentText: worker exited unexpectedly (code ${exitCode})`)
        void settle({ status: 'failed' })
      }
    })

    worker.postMessage({ path: safePath })
  })
}

// ── File channels (PRODUCTION read semantics over fixture transport) ──────
// validateFilePath is the REAL shared validator; the preview scope dirs are
// the session dir ∪ workspace (RAW spellings — the POO-304 口径).
function previewScopeDirs(): string[] {
  return [sessionDir!, workspace!]
}
const readFileDataUrlMimes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
}
const TRANSCODE_IMAGE_EXTENSIONS = new Set(['heic', 'heif', 'tiff', 'tif'])

async function fixtureFileChannel(method: string, args: unknown[]): Promise<unknown> {
  const path = typeof args[0] === 'string' ? args[0] : ''
  if (method === 'readFile') {
    const safePath = await validateFilePath(path, previewScopeDirs())
    return readFileSync(safePath, 'utf8')
  }
  if (method === 'readFileBinary') {
    const safePath = await validateFilePath(path, previewScopeDirs())
    return readFileSync(safePath)
  }
    if (method === 'readFileDataUrl') {
      // Verbatim semantics of server-core's file:readDataUrl: transcode-only
      // extensions go through the PRODUCTION platform image processor (with
      // the POO-304 D9 OS-thumbnail fallback) and a refusal throws the CODED
      // error; everything else is a mime-mapped base64 data URL.
      const safePath = await validateFilePath(path, previewScopeDirs())
      const ext = safePath.split('.').pop()?.toLowerCase() ?? ''
      if (TRANSCODE_IMAGE_EXTENSIONS.has(ext)) {
        try {
          const jpeg = await electronPlatform.imageProcessor.process(safePath, {
            resize: { width: 4096, height: 4096 },
            fit: 'inside',
            format: 'jpeg',
            quality: 90,
          })
          return `data:image/jpeg;base64,${jpeg.toString('base64')}`
        } catch (transcodeError) {
          console.warn(`[poo304-file-preview] readDataUrl: cannot transcode ${ext} on this device:`, transcodeError instanceof Error ? transcodeError.message : transcodeError)
          throw new Error(IMAGE_TRANSCODE_UNSUPPORTED)
        }
      }
    const mime = readFileDataUrlMimes[ext] || 'application/octet-stream'
    return `data:${mime};base64,${readFileSync(safePath).toString('base64')}`
  }
  if (method === 'readFilePreviewDataUrl') return null
  if (method === 'generateThumbnail') return null
  if (method === 'extractDocumentText') {
    // Verbatim semantics of server-core's file:extractDocumentText: validate
    // → 100 MB cap → one conversion at a time → a 20 s budget → 2 M character
    // cap. Only the closed status set crosses back. POO-318 (WT-01): the
    // conversion itself now runs the PRODUCTION way — on a worker_threads
    // worker against the document-text-worker chunk beside this bundled main —
    // so markitdown-js' synchronous xlsx parse blocks the WORKER's loop, not
    // this main loop the WT-01 probe samples. Deliberately NO in-process
    // fallback: that refusal is the whole point of POO-318.
    try {
      const safePath = await validateFilePath(path, previewScopeDirs())
      const info = statSync(safePath)
      if (!info.isFile() || info.size > EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes) return { status: 'failed' }
      return await enqueueDocumentTextConversion(async () => {
        const workerScript = documentTextWorkerFactory.resolveScript()
        return await convertDocumentTextInWorker(workerScript, safePath)
      })
    } catch (error) {
      // resolveScript's explicit chunk-missing error, a worker construction
      // failure, or an abnormal exit — all map to 'failed'.
      console.warn(`[poo304-file-preview] extractDocumentText failed:`, error instanceof Error ? error.message : error)
      return { status: 'failed' }
    }
  }
  throw new Error(`fixture-file: unknown method ${method}`)
}

// ── Evidence ──────────────────────────────────────────────────────────────
function evidence(name: string, data?: unknown): string {
  const path = join(OUT, `${sanitize(name)}.json`)
  writeFileSync(path, JSON.stringify({ name, sourceRef: SOURCE_REF, capturedAt: new Date().toISOString(), data: data ?? null }, null, 2))
  result.evidenceFiles.push(path)
  return path
}

/** Capture a HOST-PAGE ELEMENT region: resolve the element's bounding rect in
 * the page, capture the full page, crop with nativeImage. Returns null when
 * the selector misses or the rect is empty (the caller records that as a
 * check, not an error). The run pins force-device-scale-factor=1; the page's
 * devicePixelRatio is recorded anyway and the rect is scaled by it, with the
 * crop clamped into the bitmap. */
async function captureRegion(name: string, selector: string): Promise<string | null> {
  const rect = await js<{ x: number; y: number; width: number; height: number; dpr: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), dpr: window.devicePixelRatio }
  })()`).catch(() => null)
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null
  const wc = host!.webContents
  const image = await wc.capturePage()
  const png = image.toPNG()
  const full = nativeImage.createFromBuffer(png)
  const bitmap = full.getSize()
  const dpr = Number(rect.dpr) > 0 ? Number(rect.dpr) : 1
  const x = Math.max(0, Math.min(Math.round(rect.x * dpr), bitmap.width - 1))
  const y = Math.max(0, Math.min(Math.round(rect.y * dpr), bitmap.height - 1))
  const width = Math.max(1, Math.min(Math.round(rect.width * dpr), bitmap.width - x))
  const height = Math.max(1, Math.min(Math.round(rect.height * dpr), bitmap.height - y))
  const croppedPng = full.crop({ x, y, width, height }).toPNG()
  const path = join(OUT, `${sanitize(name)}.png`)
  writeFileSync(path, croppedPng)
  const receipt = {
    schema_version: 1,
    name,
    capturedAt: new Date().toISOString(),
    sourceRef: SOURCE_REF,
    method: `capturePage + nativeImage.crop (host page element region: ${selector})`,
    selector,
    elementRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    dpr,
    // capturePage 只截视口：crop 比 element×dpr 小说明元素（部分）在视口外，
    // 调用方应当先 scrollIntoView——这个字段让收据自己交代截断。
    clamped: width !== Math.round(rect.width * dpr) || height !== Math.round(rect.height * dpr),
    crop: { x, y, width, height },
    bitmapSize: bitmap,
    webContentsId: wc.id,
    url: wc.isDestroyed() ? null : wc.getURL(),
    size: { width, height },
    sha256: createHash('sha256').update(croppedPng).digest('hex'),
    bytes: croppedPng.length,
  }
  const receiptPath = path.replace(/\.png$/, '.capture.json')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))
  result.captures.push({ path, capture: receiptPath, webContentsId: wc.id, kind: receipt.method })
  return path
}

async function capture(name: string, target: 'host' | Electron.WebContents): Promise<string> {
  const wc = target === 'host' ? host!.webContents : target
  const image = await wc.capturePage()
  const png = image.toPNG()
  const path = join(OUT, `${sanitize(name)}.png`)
  writeFileSync(path, png)
  const receipt = {
    schema_version: 1,
    name,
    capturedAt: new Date().toISOString(),
    sourceRef: SOURCE_REF,
    method: target === 'host' ? 'BrowserWindow.capturePage (native views excluded)' : 'webContents.capturePage (page captured separately)',
    webContentsId: wc.id,
    url: wc.isDestroyed() ? null : wc.getURL(),
    size: image.getSize(),
    sha256: createHash('sha256').update(png).digest('hex'),
    bytes: png.length,
  }
  const receiptPath = path.replace(/\.png$/, '.capture.json')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))
  result.captures.push({ path, capture: receiptPath, webContentsId: wc.id, kind: receipt.method })
  return path
}

// ── Scenario runner ───────────────────────────────────────────────────────
function selectScenarios() {
  const requested = (process.env.POO304_SCENARIOS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (requested.length === 0) return scenarios
  const unknown = requested.filter(id => !scenarios.some(s => s.id === id))
  if (unknown.length > 0) throw new Error(`Unknown POO304_SCENARIOS ids: ${unknown.join(', ')}. Registered: ${scenarios.map(s => s.id).join(', ')}`)
  return scenarios.filter(s => requested.includes(s.id))
}

let runTokenCounter = 0
function makeCheck(token: number) {
  return (name: string, ok: boolean, detail?: unknown) => {
    const entry = { name, ok, detail: detail === undefined ? null : detail }
    const current = currentScenario
    if (current && (current.runToken as number) === token) {
      ;(current.checks as Array<Record<string, unknown>>).push(entry)
      if (!ok) current.failedChecks = ((current.failedChecks as number) ?? 0) + 1
    } else {
      const owner = result.scenarios.find(s => (s.runToken as number) === token)
      const ownedBy = owner ? (owner.id as string) : `token ${token}`
      result.orphanChecks.push({ ...entry, ownedBy, at: new Date().toISOString() })
      console.error(`  [ORPHAN CHECK] ${name} — check() from ${ownedBy} arrived after that scenario's run ended`)
    }
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` — ${JSON.stringify(detail ?? '')}`}`)
  }
}

const SCENARIO_TIMEOUT_MS = 120000
async function runScenarioGuarded(scenario: { run: (ctx: ScenarioContext) => Promise<void> }, ctx: ScenarioContext): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`scenario timeout after ${SCENARIO_TIMEOUT_MS}ms`)), SCENARIO_TIMEOUT_MS)
  })
  try {
    await Promise.race([scenario.run(ctx), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function resetBetweenScenarios(scenarioId: string): Promise<boolean> {
  try {
    browserArea?.destroyForSession(WORKSPACE_ID, SESSION)
    bpm?.destroyAll()
    await until(() => (bpm?.listInstances().length ?? 0) === 0, 10000)
    resetPcStore()
    if (host && !host.isDestroyed()) await host.webContents.executeJavaScript('window.__harness.reset()')
    return true
  } catch (error) {
    const message = String((error as Error)?.stack ?? error)
    result.cleanupErrors.push(`scenario reset (before ${scenarioId}): ${message}`)
    return false
  }
}

async function runScenarios(ctx: ScenarioContext, selected: Scenario[]): Promise<number> {
  console.log(`[poo304-file-preview] scenarios: ${selected.map(s => s.id as string).join(', ') || '(none)'}`)
  let failed = 0
  for (const scenario of selected) {
    const token = ++runTokenCounter
    const entry: Record<string, unknown> = {
      id: scenario.id,
      title: scenario.title,
      unit: scenario.unit,
      status: scenario.status,
      runToken: token,
      startedAt: new Date().toISOString(),
      failedChecks: 0,
      checks: [],
    }
    console.log(`▶ ${scenario.id} — ${scenario.title}`)
    const resetOk = await resetBetweenScenarios(scenario.id)
    result.scenarios.push(entry)
    currentScenario = entry
    if (!resetOk) {
      entry.ok = false
      entry.error = 'reset between scenarios failed (see cleanupErrors in runtime.json)'
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    const scenarioCtx: ScenarioContext = { ...ctx, check: makeCheck(token) }
    try {
      await runScenarioGuarded(scenario, scenarioCtx)
    } catch (error) {
      entry.ok = false
      entry.error = String((error as { stack?: string })?.stack ?? error)
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    const scenarioConsoleErrors = result.consoleErrors.filter(e => e.scenario === scenario.id && !e.claimed)
    entry.consoleErrorCount = scenarioConsoleErrors.length
    if (scenarioConsoleErrors.length > 0) {
      entry.ok = false
      entry.error = `${entry.error ? `${entry.error}; ` : ''}${scenarioConsoleErrors.length} unclaimed renderer console error(s) during the scenario`
      for (const e of scenarioConsoleErrors.slice(0, 10)) console.error(`  [console] ${e.message}`)
    }
    if (entry.ok === undefined && !entry.failedChecks) {
      entry.ok = true
      console.log(`✓ ${scenario.id}`)
    } else if (entry.ok === undefined) {
      entry.ok = false
      entry.error = `${entry.failedChecks} check(s) failed`
      console.error(`✗ ${scenario.id} — ${entry.error}`)
    }
    entry.endedAt = new Date().toISOString()
    if (!entry.ok) failed++
    currentScenario = null
  }
  return failed
}

// ── Main ──────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
  mkdirSync(join(BUILD, 'profile'), { recursive: true })
  app.setPath('userData', join(BUILD, 'profile'))
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('disable-features', 'MacWebContentsOcclusion')
  await app.whenReady()
  app.dock?.hide()

  await setupI18n()
  await i18n.changeLanguage('zh-Hans')

  setSyncTrustedProductSpaceAccountId('fixture-account')
  setRuntimeActiveProductSpaceAccount('fixture-account')
  setRuntimeActiveProductSpace('fixture-space')

  await prepareFixtures()
  result.fixtureNotes = {
    workspace,
    outsideDir,
    sessionDir,
    transcodeMethod: fixtureInfo.transcodeMethod,
    bigXlsxBytes: fixtureInfo.bigXlsxBytes,
    outsideHtml: fixtureInfo.outsideHtml,
    pcFetchConfirmBytes: PC_FETCH_CONFIRM_BYTES,
  }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-fail-load', (_e, code, desc, url) => {
      console.warn(`[poo304-file-preview] did-fail-load wc=${contents.id} code=${code} desc=${desc} url=${String(url).slice(0, 160)}`)
    })
    contents.on('render-process-gone', (_e, details) => {
      console.warn(`[poo304-file-preview] render-process-gone wc=${contents.id} ${JSON.stringify(details)}`)
    })
    contents.on('console-message', (details) => {
      if (typeof details.level !== 'string' || typeof details.message !== 'string') {
        result.consoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message: `console-message event without usable level/message (Electron API change?)`, url: null })
        return
      }
      if (details.level !== 'error') return
      let pageUrl: string | null = null
      try {
        if (!contents.isDestroyed()) pageUrl = contents.getURL()
      } catch { pageUrl = null }
      const isProduction = pageUrl === null
        || pageUrl.startsWith('data:')
        || PRODUCTION_URL_PREFIXES.some(prefix => pageUrl.startsWith(prefix))
        || (host !== null && !host.isDestroyed() && contents.id === host.webContents.id)
      const scenarioId = currentScenario ? (currentScenario.id as string) : null
      if (!isProduction) {
        result.guestConsoleErrors.push({ webContentsId: contents.id, scenario: scenarioId, message: details.message, url: pageUrl, line: details.lineNumber })
        console.warn(`  [guest console] ${details.message}`)
      } else {
        result.consoleErrors.push({ webContentsId: contents.id, scenario: scenarioId, message: details.message, url: pageUrl })
      }
    })
  })

  host = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    frame: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  })
  const auxiliary = new Map<number, string>()
  const wm = {
    getFocusedWindow: () => host,
    getWorkspaceForWindow: (id: number) => auxiliary.get(id) ?? (host && !host.isDestroyed() && id === host.webContents.id ? WORKSPACE_ID : null),
    getWindowByWorkspace: () => host,
    getAllWindows: () => (host && !host.isDestroyed() ? [{ window: host, workspaceId: WORKSPACE_ID }] : []),
    trackWindow() {},
    untrackWindow() {},
    registerAuxRenderer: (id: number, _hostWindow: BrowserWindow, ws: string) => auxiliary.set(id, ws),
    unregisterAuxRenderer: (id: number) => auxiliary.delete(id),
    registerAuxWindow: (window: BrowserWindow, ws: string) => auxiliary.set(window.webContents.id, ws),
    unregisterAuxWindow: (id: number) => auxiliary.delete(id),
    getRpcEventSink: () => null,
  } as never

  bpm = new BrowserPaneManager()
  bpm.setWindowManager(wm)
  bpm.setSessionNameResolver(() => 'POO304 夹具会话')
  bpm.registerToolbarIpc()

  browserArea = new BrowserAreaManager({
    browserPaneManager: bpm,
    windowManager: wm as never,
    popoutPreloadPath: join(__dirname, 'preload.cjs'),
    listWorkspaces: () => [{ id: WORKSPACE_ID, remoteServer: null }],
  })
  browserArea.attach()
  bpm.setAreaFocusRedirect((id) => browserArea?.focusPopoutForTab(id) ?? false)
  bpm.setAreaPopoutHostsProvider(() => browserArea?.getPopoutWindows() ?? [])

  // The POO-304 scope decision: session dir ∪ workspace (RAW spellings, both
  // under the REAL home — see makeTestRoot). HTML outside these dirs but in
  // the home is previewable as a SOURCE tab (TAB-03).
  browserArea.setOpenFileScopeResolver(() => previewScopeDirs())
  browserArea.setOpenFileSessionDirResolver(() => sessionDir!)

  setWebviewScopeResolver({
    getWorkspaceForWebContentsId: (id: number) => auxiliary.get(id)
      ?? (host && !host.isDestroyed() && id === host.webContents.id ? WORKSPACE_ID : null),
  })
  installWebviewSecurityHandlers()

  const sendToCarriers = (channel: string, ...args: unknown[]) => {
    for (const carrier of browserArea?.getPopoutWindows() ?? []) {
      if (!carrier.isDestroyed()) carrier.webContents.send(channel, ...args)
    }
  }
  bpm.onStateChange(info => {
    browserArea?.onInstanceStateChanged(info)
    if (host && !host.isDestroyed()) host.webContents.send('state', info)
    sendToCarriers('state', info)
  })
  bpm.onRemoved(id => {
    browserArea?.onInstanceRemoved(id)
    if (host && !host.isDestroyed()) host.webContents.send('removed', id)
    sendToCarriers('removed', id)
  })
  browserArea.setActiveSession({ workspaceId: WORKSPACE_ID, sessionId: SESSION })
  registerBrowserFileTabClickIpc({ browserAreaManager: browserArea })
  bpm.onInteracted(id => { if (host && !host.isDestroyed()) host.webContents.send('interacted', id) })
  bpm.onElementPickerEvent(event => { if (host && !host.isDestroyed()) host.webContents.send('picker', event) })
  bpm.onDownloadEvent(event => { if (host && !host.isDestroyed()) host.webContents.send('download', event) })
  bpm.onAreaShortcut?.(payload => { browserArea?.handleInstanceShortcut(payload) })
  bpm.onOpenLinkInNewTab?.(payload => {
    browserArea?.openUrl({ url: payload.url, workspaceId: payload.workspaceId, sessionId: payload.sessionId ?? '', activation: 'active' })
  })
  browserArea.onFindRequested(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-find-requested', payload)
    sendToCarriers('browser-area-find-requested', payload)
  })
  browserArea.onFocusAddressRequested(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-focus-address', payload)
    sendToCarriers('browser-area-focus-address', payload)
  })
  bpm.onOpenRequested((info, target, reason) => {
    browserArea?.presentInstance(info.id, target, reason, { openRequested: true })
    target.webContents.send('open', info, reason)
  })
  browserArea.onAreaChanged(area => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-state', area)
    sendToCarriers('browser-area-state', area)
  })
  browserArea.onAreaRemoved(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-removed', payload)
    sendToCarriers('browser-area-removed', payload)
  })
  browserArea.onFlashTab(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-flash', payload)
    sendToCarriers('browser-area-flash', payload)
  })
  browserArea.onFileFallback(payload => { if (host && !host.isDestroyed()) host.webContents.send('browser-area-file-fallback', payload) })

  // The browserArea surface — the REAL manager. `openFile` forwards the FULL
  // POO-304 input (path/ref/title/reveal/tabId) and RECORDS the wire call so
  // the REF scenarios can assert the renderer-side ref payload.
  ipcMain.handle('fixture-browser-area', (event: IpcMainInvokeEvent, method: string, input: unknown) => {
    const sender = event.sender
    const workspaceId = sender
      ? (auxiliary.get(sender.id)
        ?? (host && !host.isDestroyed() && sender.id === host.webContents.id ? WORKSPACE_ID : null))
      : null
    const manager = browserArea!
    const payload = (input ?? {}) as Record<string, unknown>
    switch (method) {
      case 'list': return manager.list()
      case 'openUrl': return manager.openUrl({ url: String(payload.url), workspaceId, sessionId: String(payload.sessionId), activation: payload.activation as never })
      case 'openFile': {
        result.openFileWireCalls.push({
          scenario: currentScenario ? (currentScenario.id as string) : null,
          workspaceId,
          input: JSON.parse(JSON.stringify(payload)),
          at: new Date().toISOString(),
        })
        return manager.openFile({
          workspaceId,
          sessionId: String(payload.sessionId),
          ...(payload.path !== undefined ? { path: String(payload.path) } : {}),
          ...(payload.relativeToSession !== undefined ? { relativeToSession: payload.relativeToSession === true } : {}),
          ...(payload.ref !== undefined ? { ref: payload.ref as never } : {}),
          ...(payload.title !== undefined ? { title: String(payload.title) } : {}),
          ...(payload.reveal !== undefined ? { reveal: payload.reveal === true } : {}),
          ...(payload.tabId !== undefined ? { tabId: String(payload.tabId) } : {}),
          activation: payload.activation as never,
        })
      }
      case 'openNewTab': return manager.openNewTab({ workspaceId, sessionId: String(payload.sessionId) })
      case 'activateTab': return manager.activateTab({ workspaceId, sessionId: String(payload.sessionId), tabId: String(payload.tabId) })
      case 'closeTab': {
        const hostWindow = BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && win.webContents?.id === sender.id) ?? null
        return manager.closeTab({ workspaceId, sessionId: String(payload.sessionId), tabId: String(payload.tabId), hostWindow, canvasAiActive: false })
      }
      case 'restoreClosedTab': return manager.restoreClosedTab({ workspaceId, sessionId: String(payload.sessionId) })
      case 'moveTab': return manager.moveTab({ workspaceId, sessionId: String(payload.sessionId), tabId: String(payload.tabId), toIndex: Number(payload.toIndex) })
      case 'setCollapsed': return manager.setCollapsed({ workspaceId, sessionId: String(payload.sessionId), collapsed: Boolean(payload.collapsed) })
      case 'popOut': return manager.popOut({ workspaceId, sessionId: String(payload.sessionId), manual: Boolean(payload.manual) })
      case 'returnToSidebar': return manager.returnToSidebar({ workspaceId, sessionId: String(payload.sessionId) })
      case 'focusPopout': return manager.focusPopout({ workspaceId, sessionId: String(payload.sessionId) })
      case 'setActiveSession': manager.setActiveSession({ workspaceId, sessionId: String(payload.sessionId) }); return undefined
      case 'setAreaFocus': manager.setAreaFocus({ workspaceId, sessionId: String(payload.sessionId), focused: Boolean(payload.focused) }); return undefined
      case 'setControlSupported': manager.setControlSupported({ workspaceId, sessionId: String(payload.sessionId), supported: Boolean(payload.supported) }); return undefined
      default: throw new Error(`fixture-browser-area: unknown method ${method}`)
    }
  })

  ipcMain.handle('fixture-browser', async (event: IpcMainInvokeEvent, method: string, ...args: unknown[]) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender)
    const resolveHostWindow = (): BrowserWindow | null =>
      senderWindow && !senderWindow.isDestroyed() ? senderWindow : null
    const senderWorkspaceId = (): string | null => {
      if (!senderWindow || senderWindow.isDestroyed()) return null
      return auxiliary.get(senderWindow.webContents.id)
        ?? (host && !host.isDestroyed() && senderWindow.webContents.id === host.webContents.id ? WORKSPACE_ID : null)
    }
    if (method === 'create') {
      const input = args[0] as string | { id?: string; show?: boolean; bindToSessionId?: string } | undefined
      const workspaceId = senderWorkspaceId()
      const id = typeof input === 'string'
        ? bpm!.createInstance(input, { workspaceId })
        : input?.bindToSessionId
          ? bpm!.createForSession(input.bindToSessionId, { show: false, allowReuseManual: false, workspaceId })
          : bpm!.createInstance(input?.id, { show: false, workspaceId })
      if (typeof input !== 'string' && input?.show) bpm!.focus(id, resolveHostWindow() ?? undefined)
      return id
    }
    if (method === 'list') return bpm!.listInstances()
    if (method === 'embed') {
      const hostWindow = resolveHostWindow()
      if (!hostWindow) throw new Error('[browser-pane] embed failed: host window not found for sender')
      return bpm!.embedInstance(args[0] as string, hostWindow, args[1] as never)
    }
    if (method === 'destroy') return bpm!.requestDestroy(args[0] as string)
    if (method === 'focus') return bpm!.focus(args[0] as string, resolveHostWindow() ?? undefined)
    if (method === 'unembed') {
      const hostWindow = resolveHostWindow()
      if (!hostWindow) return
      return bpm!.unembedInstance(args[0] as string)
    }
    if (method === 'setEmbedBounds') {
      const hostWindow = resolveHostWindow()
      if (!hostWindow) return
      return bpm!.setEmbedBounds(args[0] as string, args[1] as never)
    }
    if (method === 'setEmbedOcclusion') {
      const hostWindow = resolveHostWindow()
      if (!hostWindow) return
      return bpm!.setEmbedOcclusion(hostWindow, args[0] as boolean)
    }
    return (bpm as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[method]?.(...args)
  })

  ipcMain.handle('fixture-file', (_event, method: string, args: unknown[]) => fixtureFileChannel(method, args ?? []))

  ipcMain.handle('fixture-pc', async (_event, method: string, input: unknown) => {
    const payload = (input ?? {}) as Record<string, unknown>
    try {
      let output: unknown
      if (method === 'pcFetchProjectFile') output = await fixturePcFetchProjectFile(payload)
      else if (method === 'pcGetAsset') output = fixturePcGetAsset(payload)
      else throw new Error(`fixture: pc method ${method} is not wired in this harness (recorded as an unknown call)`)
      if (method !== 'pcFetchProjectFile' && method !== 'pcGetAsset') pcStore.calls.push({ method, input: payload, at: new Date().toISOString(), note: 'unknown-method' })
      return output
    } catch (error) {
      pcStore.calls.push({ method, input: payload, at: new Date().toISOString(), note: `error ${error instanceof Error ? error.message : error}` })
      throw error
    }
  })

  ipcMain.handle('fixture-stub', async (_event, name: string, args: unknown[]) => {
    switch (name) {
      // OS-boundary recorders — the fixture NEVER opens anything itself.
      case 'openUrl': recordOsOpen('openUrl', String(args?.[0] ?? '')); return null
      case 'openFile': recordOsOpen('openFile', String(args?.[0] ?? '')); return null
      case 'showInFolder': recordOsOpen('showInFolder', String(args?.[0] ?? '')); return null
      case 'changeLanguage': return { ok: true }
      case 'getSystemTheme': return 'light'
      case 'getColorTheme':
      case 'getWorkspaceColorTheme': return 'default'
      case 'getAutoCapitalisation':
      case 'getSpellCheck': return false
      case 'getSendMessageKey': return 'Enter'
      case 'getPendingPlanExecution': return null
      case 'getHomeDir': return workspace
      case 'openFileDialog': return []
      case 'getTabBrowserApps':
      case 'organizationList':
      case 'getRichToolDescriptions':
      case 'searchFiles':
      case 'getSkills':
      case 'getSkillsUnfiltered':
      case 'getSources':
      case 'getHomeQuickAccess':
      case 'productSpaceListActiveExecutions':
      case 'listLabels':
      case 'listStatuses':
      case 'getSessionFiles': return []
      case 'getWorkspaceSettings':
      case 'getProductSpaceContextStorage':
      case 'getTaskOutput':
      case 'getLogoUrl':
      case 'getFilePath': return null
      case 'readPreferences': return {}
      case 'writePreferences': return { ok: true }
      case 'adminGetStatus':
        return { adminUrl: 'https://fixture-admin.polo.invalid', loggedIn: true, userId: 'fixture-admin-user', username: 'fixture-admin', displayName: 'Fixture Admin' }
      default: return null
    }
  })

  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host', 'host.html'))
  await until(async () => js('Boolean(window.__harness?.ready)'))
  await js(`window.__poo304Workspace = ${JSON.stringify(workspace!)}; true`)
  result.viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  result.dpr = await js('devicePixelRatio')
  result.hostWebContentsId = host.webContents.id

  const ctx: ScenarioContext = {
    host,
    manager: bpm,
    browserArea: browserArea!,
    workspace: workspace!,
    outsideHtml: fixtureInfo.outsideHtml!,
    session: SESSION,
    workspaceId: WORKSPACE_ID,
    evidence,
    capture,
    captureRegion,
    check: () => { throw new Error('ctx.check must be called from within a scenario run(ctx)') },
    guestConsoleErrors: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.guestConsoleErrors.filter(e => e.scenario === currentId).map(e => ({ ...e }))
    },
    consoleErrors: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.consoleErrors
        .filter(e => e.scenario === currentId)
        .map(e => ({ webContentsId: e.webContentsId, message: e.message, url: e.url }))
    },
    osOpens: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return osOpenRecords.filter(r => r.scenario === currentId).map(r => ({ ...r }))
    },
    claimOsOpens: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      for (const record of osOpenRecords) if (record.scenario === currentId) record.claimed = true
    },
    claimConsoleErrors: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      for (const entry of result.consoleErrors) if (entry.scenario === currentId) entry.claimed = true
    },
    openFileWires: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.openFileWireCalls.filter(r => r.scenario === currentId).map(r => ({ ...r }) as {
        scenario: string | null
        workspaceId: string | null
        input: Record<string, unknown>
        at: string
      })
    },
    pcCalls: () => pcStore.calls.map(c => ({ ...c })),
    configurePcAssets,
    setPcFetchDelay: (ms: number) => { pcStore.latencyMs = ms },
  }

  const selected = selectScenarios()
  const selectedTimeoutMs = selected.length * SCENARIO_TIMEOUT_MS + 120000
  rearmGlobalTimeout(selectedTimeoutMs)
  console.log(`[poo304-file-preview] global timeout: ${Math.round(selectedTimeoutMs / 1000)}s (${selected.length} scenario(s) × ${SCENARIO_TIMEOUT_MS / 1000}s + 120s)`)
  const failed = await runScenarios(ctx, selected)

  const unclaimedOpens = osOpenRecords.filter(r => !r.claimed)
  if (unclaimedOpens.length > 0) {
    console.error(`✗ ${unclaimedOpens.length} unclaimed OS open attempt(s): ${unclaimedOpens.map(r => `${r.scenario ?? 'none'}:${r.kind}:${r.target}`).join(', ')}`)
    return failed + 1
  }
  if (result.orphanChecks.length > 0) {
    console.error(`✗ ${result.orphanChecks.length} orphan check(s) after their scenario had ended`)
    return failed + 1
  }
  const outsideScenarioErrors = result.consoleErrors.filter(e => e.scenario === null && !e.claimed)
  if (outsideScenarioErrors.length > 0) {
    console.error(`✗ ${outsideScenarioErrors.length} production-surface console error(s) outside any scenario`)
    for (const e of outsideScenarioErrors.slice(0, 10)) console.error(`  [console] ${e.message}`)
    return failed + 1
  }
  return failed
}

process.on('uncaughtException', error => {
  result.uncaughtExceptions.push(String(error.stack ?? error))
  void finish(1, error)
})
process.on('unhandledRejection', reason => {
  result.unhandledRejections.push(String((reason as Error)?.stack ?? reason))
  void finish(1, reason)
})
app.on('window-all-closed', () => {
  void finish(1, new Error('all windows closed before the run finished'))
})
let finishing = false
const DEFAULT_GLOBAL_TIMEOUT_MS = 300000
let globalTimeoutMs = DEFAULT_GLOBAL_TIMEOUT_MS
let timer = setTimeout(() => finish(1, new Error(`global timeout after ${globalTimeoutMs}ms`)), globalTimeoutMs)
function rearmGlobalTimeout(ms: number): void {
  globalTimeoutMs = ms
  clearTimeout(timer)
  timer = setTimeout(() => finish(1, new Error(`global timeout after ${globalTimeoutMs}ms`)), globalTimeoutMs)
}
async function finish(code: number, error?: unknown): Promise<void> {
  if (finishing) return
  finishing = true
  clearTimeout(timer)
  if (error) result.error = String((error as Error)?.stack ?? error)
  result.osOpenRecords = osOpenRecords.map(r => ({ ...r }))
  try {
    for (const release of [
      () => bpm?.destroyAll(),
      () => { if (host && !host.isDestroyed()) host.destroy() },
      () => {
        // Only OUR test roots ever get deleted (strict prefix check).
        const home = realpathSync.native(homedir())
        for (const dir of [workspace, outsideDir]) {
          if (dir && dir.startsWith(join(home, 'poo304-test-'))) rmSync(dir, { recursive: true, force: true })
        }
      },
    ]) {
      try { await release() } catch (e) { result.cleanupErrors.push(String(e)) }
    }
    for (const window of BrowserWindow.getAllWindows()) {
      try { if (!window.isDestroyed()) window.destroy() } catch (e) { result.cleanupErrors.push(String(e)) }
    }
    result.endedAt = new Date().toISOString()
    result.remainingWindows = BrowserWindow.getAllWindows().length
    writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(result, null, 2))
  } finally {
    const scenarioEntries = result.scenarios
    const passed = scenarioEntries.filter(s => s.ok === true).length
    const failures = code !== 0 && passed === scenarioEntries.length ? 1 : scenarioEntries.length - passed
    console.log(`SCENARIOS ${passed}/${scenarioEntries.length} passed (failures: ${failures}, orphan checks: ${result.orphanChecks.length}, unclaimed OS opens: ${osOpenRecords.filter(r => !r.claimed).length}, cleanup errors: ${result.cleanupErrors.length}${code !== 0 && failures === 0 ? '; global failure — see error above' : ''})`)
    console.log(`EVIDENCE ${OUT}`)
    app.exit(code)
  }
}

process.on('SIGALRM', () => { void finish(1, new Error('terminated by SIGALRM')) })
app.on('before-quit', (event) => {
  event.preventDefault()
  void finish(1, new Error('quit requested before the run finished'))
})

main()
  .then(failed => finish(failed > 0 ? 1 : 0))
  .catch(e => finish(1, e))
