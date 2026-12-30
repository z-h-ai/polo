/**
 * POO-585 sidebar-header two-row harness main process — the acceptance/
 * reproduction harness for the right-sidebar header 重排 card (two rows,
 * filename → tab, actions → 「更多」, zoom/edit fixes). Cloned from
 * e2e/poo450-universal-editor (itself poo449-pane-view + the write/edit
 * pipeline), with the same three precedents composed:
 *
 * - poo265-browser-unify: the REAL BrowserPaneManager + BrowserAreaManager
 *   area world (file tabs in the host page, the popout carrier on the
 *   production browser-area page, the local http fixture server);
 * - poo261-project-facts: the PROGRAMMABLE pc-star/pm-star project store;
 * - poo304-file-preview: the REAL-home `poo585-test-` workspace (preview and
 *   write containment are judged against home ∪ temp ∪ caller dirs — never
 *   tmpdir), production read semantics on the fixture file channels.
 *
 * POO-585 (U12 harness) keeps poo450's full fixture plumbing because the
 * editor-flow scenarios need it; the fixture FILE SET is POO-585's own (the
 * two-row evidence spans pdf / image / markdown / html / code / json / docx /
 * pptx, plus entry / missing / unbound sub-states). The U10 viewer-chrome
 * world (registry-scoped second row, ⋯ menu published actions, ⌘+/−/0 zoom
 * nudges) runs through the PRODUCTION RightSidebarPane + BrowserAreaChrome —
 * this harness changes NO production code.
 *
 * REAL keyboard/mouse injection happens SCENARIO-side through
 * ctx.host.webContents.sendInputEvent (scenarios/helpers.ts pressChord /
 * clickAt / clickSelectorReal and the carrier twins). NO application menu is
 * installed, so ⌘+/−/0 reach Main's before-input-event gate (area-focus
 * gated) exactly like production.
 *
 * The HOST PAGE mounts the production TabShell + AppShell (see pages/host).
 * Only the account / transport / storage boundaries are isolated fixtures —
 *
 * Flow: build dir assets → 1440×900 host window (pages/host) → fixture prep
 * → scenario registry (scenarios/) → evidence (runtime.json + screenshots +
 * scenario JSON) → teardown. Exit code = failed implemented scenarios > 0 ? 1 : 0.
 */
import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, extname, resolve, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, rmSync, statSync, realpathSync, openSync, closeSync, ftruncateSync, writeSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { validateFilePath } from '@polo-ai/server-core/handlers'
// Relative deep import (the exports map has no ./file-edit/write-pipeline
// subpath) — the harness boundary crosses into server-core src like poo449's
// validateFilePath import does, and esbuild resolves the relative path
// directly from this worktree's sources.
import { writeTextFile, dispatchFileEdit, type WritePipelineContext } from '../../../../packages/server-core/src/file-edit/write-pipeline'
import { resetFileHistoryForTests } from '../../../../packages/server-core/src/file-edit/file-history'
import type { FileEditOp, FileEditChangeRecord, FileEditNotDone } from '@polo-ai/shared/protocol'
import { encodeRpcErrorCodeInMessage, readRpcErrorCode } from '../../src/shared/rpc-error-bridge'
import { BrowserPaneManager } from '../../src/main/browser-pane-manager'
import { BrowserAreaManager } from '../../src/main/browser-area-manager'
import { registerPoloFileScheme } from '../../src/main/browser-file-protocol'
import { registerBrowserFileTabClickIpc } from '../../src/main/handlers/browser-area'
import { CanvasPopupManager } from '../../src/main/canvas-popup-manager'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from '../../src/main/webview-security'
import { setSyncTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { scenarios } from './scenarios'
import type { Scenario, ScenarioContext, FixtureServer } from './scenarios/types'
import {
  WORKSPACE_ID,
  PROJECT_NAME,
  PROJECT_ID,
  PRODUCT_SPACE_ID,
  initialAssets,
  initialCapabilities,
  initialEntries,
  projectSession,
  plainSession,
  secondProjectSession,
  planModeSession,
  type FixtureEntry,
} from './fixture-data'

// esbuild compiles this module to CJS for Electron main, where import.meta is
// unavailable — __dirname is the build dir at runtime.
const BUILD = process.env.POO585_BUILD_DIR!
const OUT = process.env.POO585_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO585_SOURCE_REF ?? 'unknown'
const SESSION = 'sess-apollo-main'

const HARNESS_LABEL = 'poo585-sidebar-header'

// R1: production-surface URL prefixes — file URLs under <BUILD>/pages/ (host
// page bundle) or <BUILD>/renderer/ (toolbar / empty-state / canvas-popout /
// browser-area). Both spellings accepted (/tmp is a symlink on macOS).
const BUILD_REAL = (() => { try { return realpathSync(BUILD) } catch { return BUILD } })()
const PRODUCTION_URL_PREFIXES: string[] = [join(BUILD, 'pages'), join(BUILD, 'renderer'), join(BUILD_REAL, 'pages'), join(BUILD_REAL, 'renderer')]
  .map(dir => pathToFileURL(dir + sep).href)

// The OS boundary is a RECORDER: every stubbed open lands here with the
// running scenario attached; scenarios assert against their own records and
// UNCLAIMED records fail the run.
const osOpenRecords: Array<{ scenario: string | null; kind: string; target: string; claimed: boolean; at: string }> = []
let currentScenario: Record<string, unknown> | null = null
const recordOsOpen = (kind: string, target: string) => {
  const scenario = currentScenario ? (currentScenario.id as string) : null
  osOpenRecords.push({ scenario, kind, target, claimed: false, at: new Date().toISOString() })
  console.warn(`[${HARNESS_LABEL}] recorded OS ${kind} (scenario: ${scenario ?? 'none'}): ${target}`)
}

// Native popups are unanswerable in a harness run — neutralize them. The
// application menu is REMOVED (poo449 U0 discipline kept): ⌘Z must reach the
// renderer's file-area capture handler as a plain keydown.
const realBuildFromTemplate = Menu.buildFromTemplate.bind(Menu)
;(Menu as unknown as { buildFromTemplate: (template: unknown) => Electron.Menu }).buildFromTemplate = (template: unknown) => {
  const menu = realBuildFromTemplate(template as never)
  ;(menu as unknown as { popup: (options?: unknown) => void }).popup = () => {}
  return menu
}
Menu.setApplicationMenu(null)
;(dialog as unknown as { showMessageBox: (...args: unknown[]) => unknown }).showMessageBox = async (...args: unknown[]) => {
  const options = ([...args].reverse().find(a => typeof a === 'object' && a !== null && !(a instanceof BrowserWindow)) ?? {}) as Record<string, unknown>
  result.dialogs.push({
    scenario: currentScenario ? (currentScenario.id as string) : null,
    title: options.title ?? null,
    message: options.message ?? null,
    buttons: options.buttons ?? null,
    at: new Date().toISOString(),
  })
  return { response: 0, checkboxChecked: false }
}
;(shell as unknown as { openExternal: (url: string) => Promise<unknown> }).openExternal = async (url: string) => {
  recordOsOpen('shell.openExternal', url)
}

registerPoloFileScheme()

mkdirSync(OUT, { recursive: true })
const result: Record<string, unknown> & {
  scenarios: Array<Record<string, unknown>>
  captures: Array<Record<string, unknown>>
  evidenceFiles: string[]
  consoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; claimed?: boolean }>
  guestConsoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; line: number }>
  osOpenRecords: Array<Record<string, unknown>>
  openFileWireCalls: Array<Record<string, unknown>>
  fileWriteCalls: Array<Record<string, unknown>>
  fileEditCalls: Array<Record<string, unknown>>
  injectedEvents: Array<Record<string, unknown>>
  sendMessageCalls: Array<Record<string, unknown>>
  notificationCalls: Array<Record<string, unknown>>
  pcCalls: Array<Record<string, unknown>>
  dialogs: Array<Record<string, unknown>>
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
  fileWriteCalls: [],
  fileEditCalls: [],
  injectedEvents: [],
  sendMessageCalls: [],
  notificationCalls: [],
  pcCalls: [],
  dialogs: [],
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
const js = <T = unknown>(expr: string): Promise<T> =>
  host!.webContents.executeJavaScript(expr).catch((error: unknown) => {
    // Diagnostic lane: a failed page evaluation names the script head/tail so
    // a TS-only token inside a probe string is findable from the log.
    try { writeFileSync(join(OUT, 'last-failed-script.js'), expr) } catch {}
    console.error(`[${HARNESS_LABEL}] executeJavaScript failed (${String((error as Error)?.message ?? error).slice(0, 160)}); script dumped to last-failed-script.js`)
    throw error
  }) as Promise<T>
const sanitize = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '-')

let host: BrowserWindow | null = null
let bpm: BrowserPaneManager | null = null
let browserArea: BrowserAreaManager | null = null
let cpm: CanvasPopupManager | null = null
let server: ReturnType<typeof createServer> | null = null
let workspace: string | null = null
let sessionDir: string | null = null

/** The REAL-home test root (never tmpdir — the POO-304 preview containment
 * compares home ∪ temp ∪ caller dirs; the fixture pins its own dirs under
 * the real home with the strict `poo585-test-` prefix). */
function makeTestRoot(suffix: string): string {
  const home = realpathSync.native(homedir())
  const root = join(home, `poo585-test-${Date.now().toString(36)}-${suffix}`)
  mkdirSync(root, { recursive: true })
  return realpathSync.native(root)
}

// ── Runtime-only helper: a bare sample PNG generated at startup ────────────
// SBH-01/09/10 need an image tab; a tiny VALID PNG (a red square) generated
// in code keeps the committed fixture set text-only. zlib + manual chunks —
// no dependencies.
function writePngFixture(into: string): void {
  const { deflateSync } = require('node:zlib') as typeof import('node:zlib')
  const width = 480
  const height = 320
  // Raw RGBA rows with filter byte 0; a simple two-band pattern so the image
  // is visible in screenshots.
  const row = Buffer.alloc(1 + width * 4)
  const raw = Buffer.alloc(height * row.length)
  for (let y = 0; y < height; y++) {
    row[0] = 0
    for (let x = 0; x < width; x++) {
      const at = 1 + x * 4
      const band = (Math.floor(x / 48) + Math.floor(y / 48)) % 2 === 0
      row[at] = band ? 219 : 66 // R
      row[at + 1] = band ? 89 : 130 // G
      row[at + 2] = band ? 70 : 186 // B
      row[at + 3] = 255 // A
    }
    raw.set(row, y * row.length)
  }
  const idat = deflateSync(raw)
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crcTable: number[] = []
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
    let crc = 0xffffffff
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
    crc = (crc ^ 0xffffffff) >>> 0
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc, 0)
    return Buffer.concat([head, body, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
  writeFileSync(join(into, 'sample-photo.png'), png)
}

// ── Fixture http server (real web pages for the browser-area scenarios) ───
const fixtureCounts = new Map<string, number>()
const fixtureTotal = { hits: 0 }
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
}

async function startFixtureServer(port = 0): Promise<FixtureServer> {
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    let path: string
    try { path = decodeURIComponent((req.url ?? '/').split('?')[0]!) } catch {
      res.writeHead(400); res.end('bad request'); return
    }
    fixtureTotal.hits++
    fixtureCounts.set(path, (fixtureCounts.get(path) ?? 0) + 1)
    const send = (body: Buffer | string, type: string) => {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      res.end(body)
    }
    const notFound = () => { res.writeHead(404); res.end('fixture not found') }
    const serveRoots = [workspace!, join(BUILD, 'fixtures')]
    const insideRoots = (file: string) => {
      const abs = resolve(file)
      return serveRoots.some(root => abs === root || abs.startsWith(root + sep))
    }
    const candidates: Array<[string, string]> = []
    if (path.startsWith('/local-html/')) candidates.push([join(workspace!, 'fixtures', path.slice(1)), path.slice(1)])
    if (path === '/local-html' || path === '/local-html/') candidates.push([join(workspace!, 'fixtures', 'local-html', 'index.html'), 'local-html/index.html'])
    candidates.push([join(BUILD, 'fixtures', path.slice(1)), path.slice(1)])
    if (path === '/') candidates.push([join(BUILD, 'fixtures', 'web-fixture.html'), 'web-fixture.html'])
    for (const [file, label] of candidates) {
      if (!insideRoots(file)) continue
      if (!existsSync(file) || !statSync(file).isFile()) continue
      try { send(readFileSync(file), MIME[extname(file)] ?? 'application/octet-stream') } catch { notFound() }
      void label
      return
    }
    notFound()
  }
  server = createServer(handler)
  await new Promise<void>(r => server!.listen(port, '127.0.0.1', () => r()))
  const address = server!.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  return {
    port: actualPort,
    url: (path: string) => `http://127.0.0.1:${actualPort}${path}`,
    hits: (path?: string) => (path === undefined ? fixtureTotal.hits : fixtureCounts.get(path) ?? 0),
    counts: () => Object.fromEntries(fixtureCounts),
    reset: () => {
      fixtureCounts.clear()
      fixtureTotal.hits = 0
    },
  }
}

// ── Evidence ───────────────────────────────────────────────────────────────
function evidence(name: string, data?: unknown): string {
  const path = join(OUT, `${sanitize(name)}.json`)
  writeFileSync(path, JSON.stringify({ name, sourceRef: SOURCE_REF, capturedAt: new Date().toISOString(), data: data ?? null }, null, 2))
  result.evidenceFiles.push(path)
  return path
}

async function capture(name: string, target: 'host' | Electron.WebContents = 'host'): Promise<string> {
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

// ── Programmable pc/pm store (poo261 discipline) ───────────────────────────
interface Fault { code: string; message?: string; once?: boolean }

const fixture = {
  assets: initialAssets(),
  entries: initialEntries(),
  capabilities: initialCapabilities(),
  latencyMs: 40,
  faults: new Map<string, Fault>(),
  onceFired: new Set<string>(),
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function resetFixture() {
  // 首跑修正: the file-edit HISTORY (per-path rev/version store) persists in
  // this process — a stale「初始」version made SBH-HOLD-15's restore land on an
  // OLD scenario's snapshot (batch 实测 byte-diff). The product's own test
  // seam drops the per-path history so each scenario starts with a clean one.
  try {
    const fixturesDir = join(workspace!, 'fixtures')
    for (const name of readdirSync(fixturesDir)) {
      const full = join(fixturesDir, name)
      try { if (statSync(full).isFile()) resetFileHistoryForTests(full) } catch {}
    }
  } catch { /* workspace not laid out yet */ }
  fixture.assets = initialAssets()
  fixture.entries = initialEntries()
  fixture.capabilities = initialCapabilities()
  fixture.faults.clear()
  fixture.onceFired.clear()
  fixture.latencyMs = 40
}

const nowIso = () => new Date().toISOString()

function codedError(code: string, message: string): Error {
  return new Error(encodeRpcErrorCodeInMessage(code, message))
}

const summarize = (input: unknown): string => {
  try {
    const text = JSON.stringify(input)
    return text ? (text.length > 180 ? `${text.slice(0, 180)}…` : text) : ''
  } catch {
    return String(input)
  }
}

/** POO-261 C8: the R1 admin wire always emits the frozen tag/pin keys — the
 * store re-attaches the constants when it SERVES a DTO. */
function servedAsset(asset: ReturnType<typeof initialAssets>[number]) {
  return { ...clone(asset), tags: [], pinned: false, pinnedAt: null }
}

async function handlePc(method: string, input: Record<string, unknown>): Promise<unknown> {
  const started = Date.now()
  await delay(fixture.latencyMs)
  const fault = fixture.faults.get(method)
  const faultArmed = fault && (!fault.once || !fixture.onceFired.has(method))
  if (fault && faultArmed) {
    fixture.onceFired.add(method)
    result.pcCalls.push({ method, at: nowIso(), outcome: 'fault', summary: `${fault.code} ${summarize(input)}` })
    const error = codedError(fault.code, fault.message ?? `fixture fault ${fault.code}`)
    if (readRpcErrorCode(error) !== fault.code) {
      console.error(`fixture: coded error self-check failed for ${fault.code}`)
    }
    throw error
  }
  try {
    const output = computePc(method, input)
    let outNote = ''
    if (output && typeof output === 'object') {
      const o = output as { assets?: unknown[]; items?: unknown[] }
      if (Array.isArray(o.assets)) outNote = ` -> ${o.assets.length} assets`
      else if (Array.isArray(o.items)) outNote = ` -> ${o.items.length} items`
    }
    result.pcCalls.push({ method, at: nowIso(), outcome: 'ok', summary: summarize(input) + outNote, ms: Date.now() - started })
    return output
  } catch (error) {
    result.pcCalls.push({ method, at: nowIso(), outcome: 'error', summary: String(error) })
    throw error
  }
}

function findAsset(input: Record<string, unknown>) {
  const asset = fixture.assets.find(candidate => candidate.id === input.assetId)
  if (!asset) throw codedError('pc_not_found', `asset ${String(input.assetId)} not found`)
  return asset
}

function findEntry(entryId: unknown): FixtureEntry {
  const entry = fixture.entries.find(candidate => candidate.id === entryId)
  if (!entry) throw codedError('pc_not_found', `entry ${String(entryId)} not found`)
  return entry
}

function servedEntry(entry: FixtureEntry) {
  const { history: _history, preTrashStatus: _preTrashStatus, ...dto } = clone(entry)
  return dto
}

/** D13: the summary face the list rows read (no body/history). */
function servedEntrySummary(entry: FixtureEntry) {
  const { body: _body, history: _history, preTrashStatus: _preTrashStatus, ...summary } = clone(entry)
  return { ...summary, sourceNotice: null }
}

function listAssets(input: Record<string, unknown>) {
  const view = (input.view as 'active' | 'trash') ?? 'active'
  const q = typeof input.q === 'string' ? input.q.toLowerCase() : null
  const factSource = typeof input.factSource === 'string' ? input.factSource : null
  const processing = typeof input.processing === 'string' ? input.processing : null
  const limit = typeof input.limit === 'number' ? input.limit : 50
  const cursor = typeof input.cursor === 'string' ? Number.parseInt(Buffer.from(input.cursor, 'base64').toString('utf8'), 10) : 0

  let pool = fixture.assets.filter(asset => (view === 'trash' ? asset.status === 'trashed' : asset.status === 'active'))
  if (q) pool = pool.filter(asset => asset.name.toLowerCase().includes(q))
  if (factSource === 'true') pool = pool.filter(asset => asset.current.confirmedAt !== null)
  if (processing) pool = pool.filter(asset => asset.current.processing === processing)
  pool = [...pool].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const page = pool.slice(cursor, cursor + limit)
  const nextCursor = cursor + limit < pool.length
    ? Buffer.from(String(cursor + limit)).toString('base64')
    : undefined
  return { assets: page.map(servedAsset), nextCursor, canManage: fixture.capabilities.canManage }
}

function computePc(method: string, input: Record<string, unknown>): unknown {
  switch (method) {
    case 'pcListCapabilities':
      return fixture.capabilities
    case 'pcListAssets':
      return listAssets(input)
    case 'pcSearchAssets':
      return listAssets(input)
    case 'pcGetAsset': {
      const asset = findAsset(input)
      // POO-585 (U3 contract): `includeEditLease` is consumed by the real
      // backend; the fixture serves the asset without a lease key — the
      // renderer's lease layer treats that as not-wired and degrades open.
      return { asset: servedAsset(asset) }
    }
    case 'pcEditLease':
      // POO-585 SBH-HOLD-34 (degrade-open): the backend is not deployed in this
      // fixture — the structured unavailable verdict, never a block.
      return { status: 'unavailable', reason: 'not-deployed' }
    case 'pcGetSummary':
      return {
        projectId: input.projectId ?? PROJECT_ID,
        name: PROJECT_NAME,
        fileCount: fixture.assets.filter(a => a.status === 'active').length,
        entryCount: fixture.entries.filter(e => e.status === 'active').length,
      }
    case 'pcListFacts': {
      const view = (input.view as 'active' | 'archived' | 'trash') ?? 'active'
      const q = typeof input.q === 'string' ? input.q.trim().toLowerCase() : ''
      const kind = (input.kind as 'all' | 'entries' | 'files' | undefined) ?? 'all'
      const limit = typeof input.limit === 'number' ? input.limit : 50
      const items: Array<Record<string, unknown>> = []
      if (view === 'active') {
        if (kind === 'all' || kind === 'entries') {
          for (const entry of fixture.entries) {
            if (entry.status !== 'active') continue
            if (q && !entry.title.toLowerCase().includes(q) && !entry.body.toLowerCase().includes(q)) continue
            items.push({ kind: 'entry', entry: servedEntrySummary(entry) })
          }
        }
        if (kind === 'all' || kind === 'files') {
          for (const asset of fixture.assets) {
            if (asset.status !== 'active' || asset.current.confirmedAt === null) continue
            if (q && !asset.name.toLowerCase().includes(q)) continue
            items.push({ kind: 'asset', asset: servedAsset(asset), markedByName: '林奕', markedAt: asset.current.confirmedAt })
          }
        }
        items.sort((a, b) => {
          const at = a.kind === 'entry' ? Date.parse((a.entry as { lastEditedAt: string }).lastEditedAt) : Date.parse((a.asset as { updatedAt: string }).updatedAt)
          const bt = b.kind === 'entry' ? Date.parse((b.entry as { lastEditedAt: string }).lastEditedAt) : Date.parse((b.asset as { updatedAt: string }).updatedAt)
          return bt - at
        })
      } else {
        const status = view === 'archived' ? 'archived' : 'trashed'
        for (const entry of fixture.entries) {
          if (entry.status !== status) continue
          if (q && !entry.title.toLowerCase().includes(q)) continue
          items.push({ kind: 'entry', entry: servedEntrySummary(entry) })
        }
      }
      return { items: clone(items.slice(0, limit)) }
    }
    case 'pcGetEntry':
      return { entry: servedEntry(findEntry(input.entryId)) }
    case 'pcSetConfirmed': {
      const asset = findAsset(input)
      const confirmed = (input.input as { confirmed?: boolean } | undefined)?.confirmed === true
      asset.current = {
        ...asset.current,
        version: asset.current.version + 1,
        confirmedAt: confirmed ? nowIso() : null,
        confirmedByUserId: confirmed ? 'u-lin-01' : null,
      }
      asset.currentVersion = asset.current.version
      asset.revision += 1
      asset.updatedAt = nowIso()
      return { asset: servedAsset(asset) }
    }
    case 'pcGetPreviewUrl':
      throw codedError('pc_unavailable', 'fixture has no preview URL channel')
    case 'pcReadAsset': {
      const asset = findAsset(input)
      // Serve the matching fixture file from the workspace fixtures dir.
      const candidates: Array<[string, string]> = [
        ['发布笔记.md', 'outline-html.md'],
        ['大纲笔记.md', 'plain-outline.md'],
        ['示例代码.ts', 'sample-code.ts'],
        ['配置样例.json', 'sample-data.json'],
      ]
      const hit = candidates.find(([name]) => name === asset.name)
      const path = hit ? join(workspace!, 'fixtures', hit[1]) : join(workspace!, 'fixtures', 'plain-outline.md')
      return { content: readFileSync(path, 'utf8'), mime: asset.current.mime }
    }
    case 'pcFetchProjectFile': {
      // The project-download path (POO-304 REF semantics, condensed): the
      // current version's file lands in the production folder layout under
      // the test root and the path is answered to the file tab.
      const asset = findAsset(input)
      const dir = join(workspace!, 'Polo', '项目文件', PROJECT_NAME, 'Apollo 主项目')
      mkdirSync(dir, { recursive: true })
      const safeName = asset.name.replace(/[/\\:]+/g, '_')
      const savedPath = join(dir, safeName)
      const source = join(workspace!, 'fixtures', safeName)
      if (!existsSync(savedPath)) {
        if (existsSync(source)) copyFileSync(source, savedPath)
        else writeFileSync(savedPath, `POO585 fixture content for ${asset.name}\n`)
      }
      return { path: savedPath, version: asset.current.version, name: asset.name, reused: existsSync(source), sizeBytes: statSync(savedPath).size }
    }
    case 'pcDownloadAsset':
      return { downloadUrl: 'fixture://download' }
    case 'pcUploadFile':
    case 'pcUpdateAsset':
    case 'pcTrashAsset':
    case 'pcRestoreAsset':
    case 'pcRebuild':
    case 'pcIndexRetry':
    case 'pcListAssetVersions':
    case 'pcCreateEntry':
    case 'pcUpdateEntry':
    case 'pcDeleteEntry':
    case 'pcListEntryVersions':
    case 'pcGetEntryVersion':
    case 'pcRestoreEntryVersion':
    case 'pcArchiveEntry':
    case 'pcUnarchiveEntry':
    case 'pcRestoreEntry':
    case 'pcRelatedEntries':
    case 'pcGetDigest':
    case 'pcSetPinned':
      // The scenarios in this harness do not drive these; answer honestly
      // unknown-method so an unexpected call is visible in evidence.
      throw new Error(`fixture-pc: method ${method} is not wired in this harness`)
    default:
      throw new Error(`unknown pc fixture method ${method}`)
  }
}

function computePm(method: string, _input: Record<string, unknown>): unknown {
  switch (method) {
    case 'pmListCollaborationRoster':
      return {
        productSpaceId: PRODUCT_SPACE_ID,
        enterpriseName: PROJECT_NAME,
        viewerRole: 'manager',
        totalActiveMembers: 3,
        members: [
          { userId: 'u-lin-01', displayName: '林奕', avatarUrl: null, role: 'manager', isSelf: true },
          { userId: 'u-chen-02', displayName: '陈晓', avatarUrl: null, role: 'member', isSelf: false },
          { userId: 'u-zhou-03', displayName: '周然', avatarUrl: null, role: 'member', isSelf: false },
        ],
        nextCursor: null,
      }
    case 'pmListProjectMembers':
      return {
        productSpaceId: PRODUCT_SPACE_ID,
        enterpriseName: PROJECT_NAME,
        viewerRole: 'manager',
        members: [
          { membershipId: 'mb-lin', userId: 'u-lin-01', displayName: '林奕', role: 'manager' },
          { membershipId: 'mb-chen', userId: 'u-chen-02', displayName: '陈晓', role: 'member' },
          { membershipId: 'mb-zhou', userId: 'u-zhou-03', displayName: '周然', role: 'member' },
        ],
        nextCursor: null,
      }
    case 'pmListProductSpacesR3':
      return {
        contractVersion: 'poo196-client-enterprise-r3',
        spaces: {
          contractVersion: 1,
          personalProductSpaceId: 'ps-personal-lin',
          productSpaces: [
            {
              id: 'ps-apollo', kind: 'enterprise', enterpriseId: 'ent-apollo-01',
              name: PROJECT_NAME, role: 'manager', accessMode: 'active',
              payer: { kind: 'enterprise', enterpriseId: 'ent-apollo-01' },
            },
          ],
        },
        enterpriseSummaries: [
          { productSpaceId: 'ps-apollo', enterpriseId: 'ent-apollo-01', enterpriseKind: 'organization' },
        ],
      }
    case 'pmListProjects':
      return {
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: 'ent-apollo-01',
        projects: [{
          id: PROJECT_ID,
          organizationEnterpriseId: 'ent-apollo-01',
          organizationProductSpaceId: 'ps-apollo',
          name: 'Apollo 主项目',
          createdByAccountId: 'acct-lin-01',
          createdAt: '2026-10-12T09:00:00+08:00',
          updatedAt: '2026-12-16T18:30:00+08:00',
          myRole: 'manager',
        }],
      }
    default:
      throw new Error(`unknown pm fixture method ${method}`)
  }
}

// ── File channels (PRODUCTION read semantics over fixture transport) ──────
function previewScopeDirs(): string[] {
  return [sessionDir!, workspace!]
}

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
    const safePath = await validateFilePath(path, previewScopeDirs())
    const ext = safePath.split('.').pop()?.toLowerCase() ?? ''
    const mimes: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
      webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
    }
    const mime = mimes[ext] || 'application/octet-stream'
    return `data:${mime};base64,${readFileSync(safePath).toString('base64')}`
  }
  if (method === 'extractDocumentText') {
    // Text-ish files answer inline; everything else "unsupported" (the
    // office surfaces' text path is not this harness's scope).
    try {
      const safePath = await validateFilePath(path, previewScopeDirs())
      const ext = safePath.split('.').pop()?.toLowerCase() ?? ''
      if (['md', 'txt', 'html', 'ts', 'tsx', 'js'].includes(ext)) return { status: 'ok', text: readFileSync(safePath, 'utf8'), truncated: false }
      return { status: 'unsupported' }
    } catch {
      return { status: 'failed' }
    }
  }
  throw new Error(`fixture-file: unknown method ${method}`)
}

// ── POO-585: the write/edit pair served through the PRODUCTION pipeline ────
/**
 * The pipeline context for every fixture write/edit: the isolated REAL-home
 * workspace is the own territory (workspaceDir + sessionDir + workingDirectory),
 * no project local dir (project-tab files live under Polo/项目文件/ INSIDE the
 * workspace, still own territory). Assistant-origin writes run in allow-all —
 * the U6 gating matrix is U6's proof, not this harness's.
 */
function pipelineContext(): WritePipelineContext {
  return {
    workspaceId: WORKSPACE_ID,
    sessionDir: sessionDir!,
    workspaceDir: workspace!,
    projectLocalDir: undefined,
    workingDirectory: workspace!,
    sessionPermissionMode: 'allow-all',
    sessionId: SESSION,
    logger: { warn: (...args: unknown[]) => console.warn(`[${HARNESS_LABEL}][pipeline]`, ...args) },
  }
}

/** SBH-HOLD-25 fault injection: structured io-error answers WITHOUT faking the
 * pipeline. `remaining` counts down; 0/null disarms. */
const writeFault: { operation: 'write' | 'rename' | 'fsync' | 'history'; errno: string | null; remaining: number } = {
  operation: 'write',
  errno: 'EACCES',
  remaining: 0,
}

async function fixtureFileWrite(input: unknown): Promise<unknown> {
  const record = { scenario: currentScenario ? (currentScenario.id as string) : null, at: nowIso(), input: clone(input ?? {}), outcome: '' }
  result.fileWriteCalls.push(record)
  if (writeFault.remaining > 0) {
    writeFault.remaining -= 1
    record.outcome = 'fault:io-error'
    return { status: 'io-error', operation: writeFault.operation, errno: writeFault.errno }
  }
  try {
    const out = await writeTextFile(input as Parameters<typeof writeTextFile>[0], pipelineContext())
    record.outcome = `ok:${(out as { status?: string }).status ?? 'unknown'}`
    return out
  } catch (error) {
    record.outcome = `threw:${String(error).slice(0, 200)}`
    throw error
  }
}

async function fixtureFileEdit(request: unknown): Promise<unknown> {
  const req = (request ?? {}) as Record<string, unknown>
  const record = { scenario: currentScenario ? (currentScenario.id as string) : null, at: nowIso(), request: summarize(request), outcome: '' }
  result.fileEditCalls.push(record)
  try {
    const out = await dispatchFileEdit(req as Parameters<typeof dispatchFileEdit>[0], pipelineContext())
    record.outcome = `ok:${(out as { result?: { status?: string } }).result?.status ?? (out as { op?: string }).op ?? 'unknown'}`
    return out
  } catch (error) {
    record.outcome = `threw:${String(error).slice(0, 200)}`
    throw error
  }
}

// ── POO-585: the synthetic session-event injection channel ─────────────────
/**
 * Delivers a SessionEvent through the EXISTING `stub:onSessionEvent`
 * subscription (the production preload's `onSessionEvent`) to every renderer
 * root — the host window AND every popout carrier. This is the same delivery
 * path production's SessionManager events use in this harness, so the U6
 * bridge (isFileEditorSessionEvent → registry) sees a REAL transport event.
 * No new protocol channel, no tab-protocol whitelist entry (genui isolation
 * precedent).
 */
function broadcastSessionEvent(event: unknown): void {
  const targets: Electron.WebContents[] = []
  if (host && !host.isDestroyed()) targets.push(host.webContents)
  for (const carrier of browserArea?.getPopoutWindows() ?? []) {
    if (!carrier.isDestroyed()) targets.push(carrier.webContents)
  }
  for (const wc of targets) wc.send('stub:onSessionEvent', event)
}

interface InjectInput {
  sessionId?: string
  path?: string
  toolUseId?: string
  /** When present: apply through the production engine FIRST (reason
   * 'ai-edit', origin assistant) and wrap the REAL change records. */
  edits?: FileEditOp[]
  /** Raw injection without apply (deferred/blocked/failed/… statuses). */
  status?: 'applied' | 'partial' | 'nothing-to-do' | 'deferred' | 'blocked' | 'failed'
  changes?: FileEditChangeRecord[]
  notDone?: FileEditNotDone[]
  note?: string
  needsReply?: boolean
  points?: { point: string; done: number; notDone: number }[]
  forkedPath?: string
  appliedAfterWait?: boolean
  heldBy?: string
  /** `open_file_in_sidebar` raw injection. */
  eventType?: 'file_edit_result' | 'open_file_in_sidebar'
  title?: string
}

async function handleInject(input: InjectInput): Promise<unknown> {
  const toolUseId = input.toolUseId ?? `harness-${Date.now().toString(36)}`
  const scenario = currentScenario ? (currentScenario.id as string) : null
  if (input.eventType === 'open_file_in_sidebar') {
    const event = {
      type: 'open_file_in_sidebar',
      sessionId: input.sessionId ?? SESSION,
      path: input.path ?? '',
      ...(input.title ? { title: input.title } : {}),
      toolUseId,
    }
    result.injectedEvents.push({ scenario, event: clone(event), applied: false, at: nowIso() })
    broadcastSessionEvent(event)
    return event
  }
  let status = input.status ?? 'applied'
  let changes = input.changes ?? []
  let notDone = input.notDone ?? []
  let rev: string | undefined = undefined
  let applied = false
  if (input.edits && input.edits.length > 0 && input.path) {
    // The U6 tool path, condensed: apply through the SAME engine + write
    // pipeline, then wrap the outcome as the event payload.
    const response = await dispatchFileEdit({
      op: 'applyEdits',
      path: input.path,
      edits: input.edits,
      reason: 'ai-edit',
      origin: { kind: 'assistant', toolUseId },
    }, pipelineContext()) as { op: string; result: Record<string, unknown> }
    const apply = response.result as {
      status: string
      changes?: FileEditChangeRecord[]
      notDone?: FileEditNotDone[]
      rev?: string
      reason?: string
    }
    applied = true
    if (apply.status === 'applied' || apply.status === 'partial' || apply.status === 'nothing-to-do') {
      status = apply.status as typeof status
      changes = apply.changes ?? []
      notDone = apply.notDone ?? []
      rev = apply.rev
    } else {
      // engine-unavailable / too-large / … → the failure card branch.
      status = 'failed'
      notDone = [{ ...(apply.reason ? { detail: apply.reason } : {}), reason: 'unsupported' } as FileEditNotDone]
    }
  }
  const event = {
    type: 'file_edit_result',
    sessionId: input.sessionId ?? SESSION,
    toolUseId,
    path: input.path ?? '',
    status,
    ...(changes.length > 0 ? { changes } : {}),
    ...(notDone.length > 0 ? { notDone } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.needsReply !== undefined ? { needsReply: input.needsReply } : {}),
    ...(input.points !== undefined ? { points: input.points } : {}),
    ...(rev !== undefined ? { rev } : {}),
    ...(input.heldBy !== undefined ? { heldBy: input.heldBy } : {}),
    ...(input.appliedAfterWait !== undefined ? { appliedAfterWait: input.appliedAfterWait } : {}),
    ...(input.forkedPath !== undefined ? { forkedPath: input.forkedPath } : {}),
  }
  result.injectedEvents.push({ scenario, event: clone(event), applied, at: nowIso() })
  broadcastSessionEvent(event)
  return event
}

// ── Scenario runner ───────────────────────────────────────────────────────
function selectScenarios() {
  const rawRequested = (process.env.POO585_SCENARIOS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (rawRequested.length === 0) return scenarios.filter(s => s.status === 'implemented')
  const unknown = rawRequested.filter(id => !scenarios.some(s => s.id === id))
  if (unknown.length > 0) throw new Error(`Unknown POO585_SCENARIOS ids: ${unknown.join(', ')}. Registered: ${scenarios.map(s => s.id).join(', ')}`)
  return scenarios.filter(s => rawRequested.includes(s.id))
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

const SCENARIO_TIMEOUT_MS = 300000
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

/** Main-side park probe: for every live instance, whether a native view is
 * currently embedded in the host window (poo368 SX-05 discipline). */
function nativeFacesSnapshot(): Array<Record<string, unknown>> {
  return (bpm?.listInstances() ?? []).map(info => ({
    id: info.id,
    hostMode: info.hostMode ?? 'popup',
    embedded: info.hostMode === 'embedded',
  }))
}

async function resetBetweenScenarios(fixtureServer: FixtureServer, scenarioId: string): Promise<boolean> {
  try {
    // The AREA goes first — a carrier dies with its area.
    browserArea?.destroyForSession(WORKSPACE_ID, SESSION)
    browserArea?.destroyForSession(WORKSPACE_ID, 'sess-apollo-plan')
    bpm?.destroyAll()
    await until(() => (bpm?.listInstances().length ?? 0) === 0, 10000)
    cpm?.destroyAll()
    resetFixture()
    fixtureServer.reset()
    osOpenRecords.length = 0
    writeFault.remaining = 0
    if (host && !host.isDestroyed()) {
      // Clear any SHELL OVERLAY the previous scenario left up (global
      // settings surface / skills view).
      for (let i = 0; i < 3; i++) {
        const overlayGone = await host.webContents.executeJavaScript(`(() => {
          const surface = document.querySelector('[data-testid="global-settings-surface"]')
          if (surface) { const back = document.querySelector('[data-testid="global-settings-back"]'); if (back) { back.click(); return false } }
          const skillsBack = document.querySelector('[data-testid="project-skills-empty-back"]')
          if (skillsBack) { skillsBack.click(); return false }
          return true
        })()`).catch(() => false)
        if (overlayGone) break
        await delay(300)
      }
      // Harness hygiene: restore the standard viewport and a project surface
      // before the next scenario.
      const size = host.getSize()
      if (size[0] !== 1440 || size[1] !== 900) host.setSize(1440, 900)
      // A crashed scenario can leave Radix layers (dropdown/dialog/panel)
      // open on the body — synthetic Esc through the host bridge clears
      // them so they cannot bleed into the next scenario.
      for (let i = 0; i < 4; i++) {
        const layers = await host.webContents.executeJavaScript('window.__harness.bodyLayers().length').catch(() => -1)
        if (layers === 0) break
        if (layers < 0) break
        await host.webContents.executeJavaScript('window.__harness.pressEscape()').catch(() => {})
        await delay(250)
      }
      const leftoverLayers = await host.webContents.executeJavaScript('window.__harness.bodyLayers().length').catch(() => -1)
      if (leftoverLayers > 0) {
        result.cleanupErrors.push(`reset (before ${scenarioId}): ${leftoverLayers} body layer(s) survived the Esc sweep`)
      }
      await host.webContents.executeJavaScript(`(() => {
        const tabs = window.__harness.openTabs()
        const main = tabs.find(t => t.type === 'project' && t.id.includes('${PROJECT_ID}'))
        if (main && window.__harness.activeTabId() === main.id) return true
        if (main) { window.__harness.activateTab(main.id); return true }
        window.__harness.openProjectTab({ projectId: '${PROJECT_ID}', name: 'Apollo 主项目' })
        return true
      })()`).catch(() => {})
      // Restore the harness's main conversation (the pane binds per session).
      await host.webContents.executeJavaScript(`window.__harness.gotoSession(${JSON.stringify(SESSION)})`).catch(() => {})
      await delay(400)
      await host.webContents.executeJavaScript('window.__harness.reset()')
      // 首跑修正: drop the fileEditorRegistry entries/timers too — the host
      // page singleton survives the area destroy and made the next scenario's
      // editor mount skip the disk read (stale document cross-write, SBH-HOLD-14
      // batch 实测).
      await host.webContents.executeJavaScript('window.__harness.registryReset?.()').catch(() => {})
    }
    return true
  } catch (error) {
    const message = String((error as Error)?.stack ?? error)
    result.cleanupErrors.push(`scenario reset (before ${scenarioId}): ${message}`)
    return false
  }
}

async function runScenarios(ctx: ScenarioContext, fixtureServer: FixtureServer, selected: Scenario[]): Promise<number> {
  console.log(`[${HARNESS_LABEL}] scenarios: ${selected.map(s => s.id as string).join(', ') || '(none)'}`)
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
    const resetOk = await resetBetweenScenarios(fixtureServer, scenario.id)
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
  // No application menu — ⌘Z is injected as a REAL keydown and must reach the
  // renderer (the file-area capture / the editor's own undo). The popup
  // neutralization above stays for context menus.
  Menu.setApplicationMenu(null)

  await setupI18n()
  await i18n.changeLanguage('zh-Hans')

  setSyncTrustedProductSpaceAccountId('fixture-account')
  setRuntimeActiveProductSpaceAccount('fixture-account')
  setRuntimeActiveProductSpace('fixture-space')

  // Isolated REAL-home workspace: session dir + fixture files. Removed on
  // teardown (strict poo585-test- prefix check).
  workspace = makeTestRoot('ws')
  sessionDir = join(workspace, 'sessions', SESSION)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(workspace, 'fixtures', 'local-html'), { recursive: true })

  // The POO-585 fixture set (committed under fixtures/, laid into the
  // workspace under production-looking names), plus the runtime-generated
  // PNG. The pdf/pptx/docx binaries reuse the proven poo449/poo304 fixtures
  // (copied into the build dir by build.mjs).
  const fixturesFrom = join(__dirname, 'fixtures')
  const workspaceFixtureCopies: Array<[string, string]> = [
    ['guide-toc.pdf', '产品指南-带目录.pdf'],
    ['guide-60p.pdf', '产品指南-60页.pdf'],
    ['deck-budget-12.pptx', '季度汇报-12页.pptx'],
    ['probe-docx.docx', '规格说明.docx'],
    ['outline-html.md', '发布笔记.md'],
    ['plain-outline.md', '大纲笔记.md'],
    ['sample-code.ts', '示例代码.ts'],
    ['sample-data.json', '配置样例.json'],
    ['plain-notes.txt', '纯文本笔记.txt'],
    ['archive.zip', '打包产物.zip'],
    // SBH-07 页签铺满/均分：同内容的长文件名副本（页签截断模式才生效）。
    ['outline-html.md', '发布笔记-往返副本.md'],
    ['guide-toc.pdf', '产品指南-二〇二六年十二月版-带书签目录.pdf'],
    ['guide-60p.pdf', '产品使用手册-完整版-六〇页合订本.pdf'],
    ['deck-budget-12.pptx', '季度经营汇报-第十二周-预算与营收分析演示.pptx'],
    ['web-fixture.html', 'local-html/index.html'],
    ['embedded-page.html', '内嵌页面.html'],
  ]
  for (const [fixtureName, workspaceName] of workspaceFixtureCopies) {
    const source = join(fixturesFrom, fixtureName)
    if (!existsSync(source)) {
      result.missingFixtures = [...((result.missingFixtures as string[] | undefined) ?? []), fixtureName]
      console.warn(`[${HARNESS_LABEL}] fixture ${fixtureName} not available on this machine — skipped`)
      continue
    }
    copyFileSync(source, join(workspace, 'fixtures', workspaceName))
  }
  writePngFixture(join(workspace, 'fixtures'))
  // SBH-25: the READ-ONLY code/JSON faces (the copy-all publishers) only
  // mount above the editor's FILE_EDITOR_READONLY_BYTES cap (10 MiB) — local
  // code/json under the cap render the plain-text EDITABLE face (poo450's
  // direct-edit, kept by POO-585). Generated at runtime, never committed.
  const roBlock = `/** POO585 read-only fixture block: 只读验收用重复段。 */\nexport interface Block${'X'} { id: string; label: string }\n`
  let roCode = `/** 大代码库-只读验收 fixture（>${10 * 1024 * 1024}B，运行时生成） */\n`
  while (roCode.length < 10.6 * 1024 * 1024) roCode += roBlock
  writeFileSync(join(workspace, 'fixtures', '大代码库-只读验收.ts'), roCode)
  result.readOnlyFixtures = [
    { path: join(workspace, 'fixtures', '大代码库-只读验收.ts'), bytes: statSync(join(workspace, 'fixtures', '大代码库-只读验收.ts')).size },
  ]

  result.fixtureNotes = { workspace, sessionDir }

  const fixtureServer = await startFixtureServer()
  result.fixtureServer = { url: `http://127.0.0.1:${fixtureServer.port}`, workspace }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-fail-load', (_e, code, desc, url) => {
      console.warn(`[${HARNESS_LABEL}] did-fail-load wc=${contents.id} code=${code} desc=${desc} url=${String(url).slice(0, 160)}`)
    })
    contents.on('render-process-gone', (_e, details) => {
      console.warn(`[${HARNESS_LABEL}] render-process-gone wc=${contents.id} ${JSON.stringify(details)}`)
    })
    contents.on('console-message', (details) => {
      if (typeof details.level !== 'string' || typeof details.message !== 'string') {
        result.consoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message: 'console-message event without usable level/message (Electron API change?)', url: null })
        return
      }
      if (details.level !== 'error') return
      // Known environment noise, recorded but never judged (the harness runs
      // the shell on file:// where pdf.js worker loading warns by design).
      if (details.message.includes('Loading PDF.js worker may not work')
        || details.message.includes('validateDOMNesting')) {
        result.guestConsoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message: details.message, url: null, line: details.lineNumber })
        return
      }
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
    // Visual-parity with the product main window (window-manager.ts: hidden
    // title bar + inset traffic lights at {18,17}).
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 18, y: 17 },
    }),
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
    // U7: the AREA shortcut sources — the host shortcut listener attaches to
    // every managed MAIN window's webContents (attach() iterates this list;
    // ⌘+/−/0 zoom nudges die at the gate without it — SBH-10 首跑实录:
    // zero peekAreaFocusRecord calls from a missing stub).
    getMainWindowWebContents: () => (host && !host.isDestroyed() ? [host] : []),
    isManagedMainWindowWebContents: (id: number) => Boolean(host && !host.isDestroyed() && id === host.webContents.id),
    onMainWindowCreated: (_cb: (win: BrowserWindow) => void) => () => {},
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
  bpm.setSessionNameResolver(() => 'POO585 夹具会话')
  bpm.registerToolbarIpc()

  browserArea = new BrowserAreaManager({
    browserPaneManager: bpm,
    windowManager: wm as never,
    popoutPreloadPath: join(__dirname, 'preload.cjs'),
    listWorkspaces: () => [{ id: WORKSPACE_ID, remoteServer: null }],
  })
  browserArea.attach()
  // SBH-10 diagnostic lane: trace the host-shortcut chain (gate → dispatch →
  // nudge) so a dead ⌘+ names its break. Harness-only wrappers over the
  // manager's internals; production code untouched.
  if (process.env.POO585_KEYBOARD_TRACE === '1') {
    const ba = browserArea as unknown as Record<string, (...args: unknown[]) => unknown>
    const wrap = (name: string, note: (args: unknown[]) => string) => {
      const orig = ba[name]
      if (typeof orig !== 'function') return
      ba[name] = (...args: unknown[]) => {
        console.log(`[${HARNESS_LABEL}][shortcut] ${name} ${note(args)}`)
        return orig.apply(browserArea, args)
      }
    }
    wrap('peekAreaFocusRecord', (args) => `ws=${String(args[0])}`)
    wrap('dispatchHostShortcut', (args) => `wc=${String(args[0])} action=${String(args[1])}`)
    wrap('dispatchAreaShortcut', (args) => `action=${String(args[1])}`)
    wrap('emitZoomNudge', (args) => `action=${String(args[0])}`)
  }
  bpm.setAreaFocusRedirect((id) => browserArea?.focusPopoutForTab(id) ?? false)
  bpm.setAreaPopoutHostsProvider(() => browserArea?.getPopoutWindows() ?? [])

  const fixtureSessionPath = sessionDir!
  browserArea.setOpenFileScopeResolver(() => previewScopeDirs())
  browserArea.setOpenFileSessionDirResolver(() => fixtureSessionPath)

  // Canvas world wiring (poo265 parity) — no canvas-app scenarios in U14, but
  // the area manager expects the lookup hooks at attach time.
  copyFileSync(join(__dirname, 'preload.cjs'), join(__dirname, 'bootstrap-preload.cjs'))
  cpm = new CanvasPopupManager()
  cpm.setWindowManager(wm)
  browserArea.setCanvasPopupManager(cpm)
  cpm.setAreaPopoutWindowLookup((workspaceId, sessionId) => browserArea?.getPopoutWindowForSession(workspaceId, sessionId) ?? null)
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
  // POO-585 (plan §2.4): the viewer zoom nudge — the production transport
  // pushes browserArea.ZOOM_REQUESTED to 'all'; the fixture bridge carries the
  // same payload on `browser-area-zoom-requested` (see preload.ts).
  browserArea.onZoomRequested?.((payload) => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-zoom-requested', payload)
    sendToCarriers('browser-area-zoom-requested', payload)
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

  // The REAL browserArea surface (poo304 face), sender-resolved.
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
      case 'openCanvasTab': {
        // No canvas-app scenarios in this harness — refuse with identity
        // check semantics rather than silently accepting anything.
        throw new Error('fixture-browser-area: openCanvasTab is not wired in poo585-sidebar-header')
      }
      case 'pinCanvasTab': {
        console.warn(`[${HARNESS_LABEL}] fixture pinCanvasTab audit recorded: ${String((payload.app as Record<string, unknown> | undefined)?.appId)}`)
        return { ok: true }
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
    if (method === 'findInPage') return bpm!.findInPage(args[0] as string, args[1] as string, args[2] as { forward?: boolean; findNext?: boolean } | undefined)
    if (method === 'stopFindInPage') return bpm!.stopFindInPage(args[0] as string, args[1] as never)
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
    if (method === 'setElementPicking') return bpm!.setElementPicking(args[0] as string, args[1] as boolean, args[2] as never)
    if (method === 'emptyStateLaunch') return bpm!.handleEmptyStateLaunchFromRenderer(event.sender.id, args[0] as never)
    return (bpm as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[method]?.(...args)
  })

  ipcMain.handle('fixture-canvas-pane', (event: IpcMainInvokeEvent, method: string, ...args: unknown[]) => {
    const manager = cpm!
    const senderWindow = BrowserWindow.fromWebContents(event.sender)
    const resolveHostWindow = (): BrowserWindow | null =>
      senderWindow && !senderWindow.isDestroyed() ? senderWindow : null
    const senderWorkspaceId = (): string | null => {
      if (!senderWindow || senderWindow.isDestroyed()) return null
      return auxiliary.get(senderWindow.webContents.id)
        ?? (host && !host.isDestroyed() && senderWindow.webContents.id === host.webContents.id ? WORKSPACE_ID : null)
    }
    switch (method) {
      case 'embed': return manager.embed(String(args[0]), args[1] as never, resolveHostWindow()!, senderWorkspaceId(), args[2] as never)
      case 'unembed': {
        manager.assertOwner(String(args[0]), event.sender.id, senderWorkspaceId(), args[1] as string | undefined)
        return manager.unembed(String(args[0]), event.sender.id, args[1] as string | undefined)
      }
      case 'setEmbedOcclusion': {
        const hostWindow = resolveHostWindow()
        if (!hostWindow) return
        return manager.setEmbedOcclusion(hostWindow, args[0] as boolean)
      }
      case 'hide': return manager.hide(String(args[0]))
      case 'destroy': return manager.destroy(String(args[0]))
      case 'release': { if (event.sender.id) manager.releaseForHost(event.sender.id); return undefined }
      case 'detachToPopup': return manager.detachToPopup(String(args[0]), args[1] as never, senderWorkspaceId())
      case 'attachFromPopup': return manager.attachFromPopup(String(args[0]))
      case 'focus': return manager.focus(String(args[0]))
      default: throw new Error(`fixture-canvas-pane: unknown method ${method}`)
    }
  })

  // Test entry: drive the assistant tab exactly like production's tool path.
  ipcMain.handle('fixture-agent-tab', (_event, sessionId: string) => {
    return bpm!.createForSession(sessionId, { show: false, allowReuseManual: false, workspaceId: WORKSPACE_ID })
  })

  ipcMain.handle('fixture-file', (_event, method: string, args: unknown[]) => fixtureFileChannel(method, args ?? []))

  ipcMain.handle('fixture-file-write', (_event, input: unknown) => fixtureFileWrite(input))
  ipcMain.handle('fixture-file-edit', (_event, request: unknown) => fixtureFileEdit(request))
  ipcMain.handle('fixture-inject', (_event, input: InjectInput) => handleInject(input ?? {}))

  ipcMain.handle('fixture-pc', async (_event, method: string, input: unknown) => handlePc(method, (input ?? {}) as Record<string, unknown>))
  ipcMain.handle('fixture-pm', async (_event, method: string, input: unknown) => {
    await delay(fixture.latencyMs)
    return computePm(method, (input ?? {}) as Record<string, unknown>)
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
      case 'getSendMessageKey':
        // The exact production enum the mini input reads (MiniInputCard:
        // 'enter' | 'cmd-enter'). poo449 answered 'Enter' for its composer;
        // the editor card needs the lowercase value to actually bind.
        return 'enter'
      case 'getPendingPlanExecution': return null
      case 'getHomeDir': return workspace
      case 'openFileDialog': return []
      case 'getSession':
        // ChatPage's message loader path asks Main for the session record —
        // the seeded atom already carries it; answer an honest miss.
        return null
      case 'getSessionMessages': {
        const sessionId = String(args?.[0] ?? '')
        const session = sessionId === SESSION
          ? projectSession as unknown as { messages: unknown[] }
          : sessionId === 'sess-apollo-second'
            ? secondProjectSession as unknown as { messages: unknown[] }
            : sessionId === 'sess-apollo-plain'
              ? plainSession as unknown as { messages: unknown[] }
              : sessionId === 'sess-apollo-plan'
                ? planModeSession as unknown as { messages: unknown[] }
                : null
        return session ? session.messages : []
      }
      case 'getSessions': return []
      case 'sessionCommand': return { ok: true }
      case 'sendMessage': {
        // The popout window's direct send bridge (FileEditorMount: no shell
        // provider → electronAPI.sendMessage). Recorded, never delivered.
        result.sendMessageCalls.push({
          scenario: currentScenario ? (currentScenario.id as string) : null,
          window: 'renderer',
          sessionId: args?.[0] ?? null,
          message: args?.[1] ?? null,
          options: args?.[4] ?? null,
          at: new Date().toISOString(),
        })
        return { ok: true }
      }
      case 'showNotification': {
        // The appliedAfterWait notification (AppliedAfterWaitNotice).
        result.notificationCalls.push({
          scenario: currentScenario ? (currentScenario.id as string) : null,
          title: args?.[0] ?? null,
          body: args?.[1] ?? null,
          workspaceId: args?.[2] ?? null,
          sessionId: args?.[3] ?? null,
          at: new Date().toISOString(),
        })
        return { ok: true }
      }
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
      // Array/object-shaped surfaces the shell reads eagerly — a null would
      // crash the mount (AppShell useViews reads configs.length).
      case 'listViews':
      case 'getAutomations':
      case 'getAutomationHistory':
      case 'getAllDrafts':
      case 'getDismissedUpdateVersion': return []
      case 'checkForUpdates': return { available: false, currentVersion: '0.0.0-fixture' }
      case 'getUpdateInfo': return { available: false, downloadState: 'idle', currentVersion: '0.0.0-fixture' }
      case 'getUnreadSummary': return { hasUnreadByWorkspace: {}, unreadCountByWorkspace: {} }
      case 'pskillList': return { skills: [], enablements: [], pendingReviewCount: 0 }
      case 'pskillGetLocalState': return { skills: [] }
      case 'pskillListCallable':
      case 'pskillListPersonalSkills':
      case 'pskillListProposals':
      case 'pskillListVersions': return { skills: [], items: [] }
      case 'readPreferences': return {}
      case 'writePreferences': return { ok: true }
      case 'adminGetStatus':
        return { adminUrl: 'https://fixture-admin.polo.invalid', loggedIn: true, userId: 'fixture-admin-user', username: 'fixture-admin', displayName: 'Fixture Admin' }
      default: return null
    }
  })

  // POO585_KEYBOARD_TRACE=1: log every keyDown the host window sees at the
  // Main input pipe (the poo449 lane) — the SBH-10 zoom-nudge path runs
  // through Main's before-input-event gate.
  if (process.env.POO585_KEYBOARD_TRACE === '1') {
    host.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      console.log(`[${HARNESS_LABEL}][kbd] key=${input.key} meta=${input.meta} ctrl=${input.control} shift=${input.shift} prevented=${event.defaultPrevented ? 'yes' : 'no'}`)
    })
  }

  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host', 'host.html'))
  await until(async () => js('Boolean(window.__harness?.ready)'))
  // The host page renders web links against the fixture base URL.
  await js(`window.__poo585FixtureBase = ${JSON.stringify(`http://127.0.0.1:${fixtureServer.port}`)}; true`)
  await js(`window.__poo585Workspace = ${JSON.stringify(workspace!)}; true`)
  await js(`window.__poo585Session = ${JSON.stringify(SESSION)}; true`)
  // Land on the PROJECT session (the project surface the UEE matrix drives).
  await js('window.__harness.gotoSession(window.__poo585Session)')
  await until(async () => js(`Boolean(document.querySelector('[data-testid="pc-members-button"]')) || Boolean(document.querySelector('[data-testid="chat-input"]'))`))
  result.viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  result.dpr = await js('devicePixelRatio')
  result.hostWebContentsId = host.webContents.id

  const ctx: ScenarioContext = {
    host,
    manager: bpm,
    browserArea: browserArea!,
    fixtureServer,
    workspace: workspace!,
    session: SESSION,
    workspaceId: WORKSPACE_ID,
    evidence,
    capture,
    check: () => { throw new Error('ctx.check must be called from within a scenario run(ctx)') },
    js: (expr: string) => js(expr),
    until,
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
    claimConsoleErrors: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      for (const entry of result.consoleErrors) if (entry.scenario === currentId) entry.claimed = true
    },
    osOpens: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return osOpenRecords.filter(r => r.scenario === currentId).map(r => ({ ...r }))
    },
    claimOsOpens: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      for (const record of osOpenRecords) if (record.scenario === currentId) record.claimed = true
    },
    dialogs: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.dialogs.filter(d => d.scenario === currentId).map(d => ({ ...d }))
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
    fileWriteCalls: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.fileWriteCalls.filter(r => r.scenario === currentId).map(r => ({ ...r })) as Array<{ input: Record<string, unknown>; outcome: string }>
    },
    fileEditCalls: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.fileEditCalls.filter(r => r.scenario === currentId).map(r => ({ ...r })) as Array<{ request: string; outcome: string }>
    },
    /** The synthetic session-event injection (interface D). Applies `edits`
     * through the production engine first when present; delivers through the
     * production onSessionEvent subscription to every renderer root. */
    injectFileEditResult: (input) => handleInject(input ?? {}),
    configureWriteFault: (fault) => {
      if (fault) {
        writeFault.operation = fault.operation ?? 'write'
        writeFault.errno = fault.errno ?? 'EACCES'
        writeFault.remaining = fault.remainingFailures
      } else {
        writeFault.remaining = 0
      }
    },
    clipboardWrite: (text) => { clipboard.writeText(text) },
    sendMessageCalls: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.sendMessageCalls.filter(r => r.scenario === currentId).map(r => ({ ...r })) as Array<{ sessionId: unknown; message: unknown; options: unknown }>
    },
    notificationCalls: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.notificationCalls.filter(r => r.scenario === currentId).map(r => ({ ...r })) as Array<{ title: unknown; body: unknown }>
    },
    carriers: () => (browserArea?.getPopoutWindows() ?? []).filter(w => !w.isDestroyed()),
    pcCalls: () => result.pcCalls.map(c => ({ ...c })) as Array<{ method: string; outcome: string; summary: string }>,
    configureFault: (method: string, fault: { code: string; message?: string; once?: boolean } | null) => {
      if (fault) fixture.faults.set(method, fault)
      else fixture.faults.delete(method)
    },
    setLatency: (ms: number) => { fixture.latencyMs = ms },
    nativeFaces: nativeFacesSnapshot,
  }

  const selected = selectScenarios()
  const selectedTimeoutMs = selected.length * SCENARIO_TIMEOUT_MS + 120000
  rearmGlobalTimeout(selectedTimeoutMs)
  console.log(`[${HARNESS_LABEL}] global timeout: ${Math.round(selectedTimeoutMs / 1000)}s (${selected.length} scenario(s) × ${SCENARIO_TIMEOUT_MS / 1000}s + 120s)`)
  const failed = await runScenarios(ctx, fixtureServer, selected)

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
      () => {
        browserArea?.destroyForSession(WORKSPACE_ID, SESSION)
        browserArea?.destroyForSession(WORKSPACE_ID, 'sess-apollo-plan')
      },
      () => bpm?.destroyAll(),
      () => { try { cpm?.destroyAll() } catch (e) { result.cleanupErrors.push(String(e)) } },
      () => { if (host && !host.isDestroyed()) host.destroy() },
      () => new Promise<void>(r => (server ? server.close(() => r()) : r())),
      () => {
        // Only OUR test roots ever get deleted (strict prefix check).
        const home = realpathSync.native(homedir())
        if (workspace && workspace.startsWith(join(home, 'poo585-test-'))) {
          rmSync(workspace, { recursive: true, force: true })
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
    console.log(`SCENARIOS ${passed}/${scenarioEntries.length} passed (failures: ${failures}, orphan checks: ${result.orphanChecks.length}, unclaimed OS opens: ${osOpenRecords.filter(r => !r.claimed).length}, stubbed dialogs: ${result.dialogs.length}, cleanup errors: ${result.cleanupErrors.length}${code !== 0 && failures === 0 ? '; global failure — see error above' : ''})`)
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
