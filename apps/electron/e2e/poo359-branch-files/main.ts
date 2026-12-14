/**
 * POO-359 branch session files harness main process (structure mirrors
 * e2e/poo304-file-preview/main.ts).
 *
 * Production code under test:
 * - SessionManager.createSession's REAL branch path (branchFromSessionId /
 *   branchFromMessageId → message path remap + copySessionContentDirsForBranch)
 *   — BRFE-01/04/05/06/08;
 * - the real files RPC read channels' legacy-branch fallback
 *   (validateFilePathWithBranchFallback) served by a REAL WsRpcServer and
 *   consumed by a REAL WsRpcClient over the wire — BRFE-02/08;
 * - BrowserAreaManager.openFile's legacy-branch fallback over a REAL Electron
 *   window face (the production browser-area carrier page renders the tabs) —
 *   BRFE-03.
 *
 * Isolated boundaries (mirroring the repo's own branch tests):
 * - the agent preflight seam (getOrCreateAgent → ensureBranchReady): real
 *   backends need provider credentials this harness must not depend on. The
 *   stub installs the same minimal agent shape the unit tests do; everything
 *   else on the createSession branch path (validation, cold source load,
 *   message remap, content copy, storage writes) is REAL production code;
 * - BRFE-04's personal committed space uses the exported test seams
 *   (setProjectContextResolverAdminForTests …), exactly like
 *   session-personal-project.test.ts;
 * - the renderer file reads go through fixture IPC channels with PRODUCTION
 *   read semantics (the real shared validateFilePath over the session ∪
 *   workspace scope), like POO-304.
 *
 * Flow: build dir assets → 1440×900 host anchor window → real WsRpcServer +
 * files handlers + WsRpcClient → real browser-area managers → scenario
 * registry (scenarios/, run SERIALLY, each failure retried ONCE) → evidence
 * (runtime.json + screenshots + scenario JSON) → teardown. Exit code =
 * failed scenarios > 0 ? 1 : 0.
 */
import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell, type IpcMainInvokeEvent } from 'electron'
import { join, dirname, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { normalizePath, IMAGE_TRANSCODE_UNSUPPORTED } from '@polo-ai/shared/utils'
import { projectSessionStoreRoot, readSessionJsonl } from '@polo-ai/shared/sessions'
import { validateFilePath } from '@polo-ai/server-core/handlers'
import { registerFilesHandlers } from '@polo-ai/server-core/handlers/rpc/files'
import { WsRpcServer, WsRpcClient } from '@polo-ai/server-core/transport'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '@polo-ai/server-core/runtime/product-space-executions'
import {
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
  resetProjectContextResolverForTests,
} from '../../../../packages/server-core/src/project-members/project-context-resolver'
import {
  SessionManager,
  setSessionPlatform,
  createManagedSession,
} from '../../../../packages/server-core/src/sessions/SessionManager'
import { BRANCH_COPY_MAX_BYTES } from '../../../../packages/server-core/src/sessions/branch-session-files'
import { createElectronPlatform } from '../../src/main/platform'
import { BrowserPaneManager } from '../../src/main/browser-pane-manager'
import { BrowserAreaManager } from '../../src/main/browser-area-manager'
import { registerPoloFileScheme } from '../../src/main/browser-file-protocol'
import { registerBrowserFileTabClickIpc } from '../../src/main/handlers/browser-area'
import { installWebviewSecurityHandlers, setWebviewScopeResolver } from '../../src/main/webview-security'
import { scenarios } from './scenarios'
import type { Scenario, ScenarioContext, BranchFixtureInput, BranchFixtureResult, SourceSessionInput } from './scenarios/types'

// esbuild compiles this module to CJS for Electron main, where import.meta is
// unavailable — __dirname is the build dir at runtime.
const BUILD = process.env.POO359_BUILD_DIR!
const OUT = process.env.POO359_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO359_SOURCE_REF ?? 'unknown'
const WORKSPACE_ID = 'ws359-e2e'

// R1: production-surface URL prefixes — file URLs under <BUILD>/pages/ (host
// page bundle) or <BUILD>/renderer/ (toolbar / empty-state / canvas-popout /
// browser-area). Both spellings are accepted (/tmp is a symlink on macOS).
const BUILD_REAL = (() => { try { return realpathSync(BUILD) } catch { return BUILD } })()
const PRODUCTION_URL_PREFIXES: string[] = [join(BUILD, 'pages'), join(BUILD, 'renderer'), join(BUILD_REAL, 'pages'), join(BUILD_REAL, 'renderer')]
  .map(dir => pathToFileURL(dir + sep).href)

// The platform seam must be installed BEFORE any SessionManager construction
// (buildBackendHostRuntimeContext asserts it), exactly like the repo's own
// SessionManager tests.
setSessionPlatform({
  appRootPath: BUILD,
  resourcesPath: join(BUILD, 'resources'),
  isPackaged: false,
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
} as never)

registerPoloFileScheme()

// Native popups are unanswerable in a harness run — neutralize them early.
;(dialog as unknown as { showMessageBox: (...args: unknown[]) => unknown }).showMessageBox = async () => ({ response: 0, checkboxChecked: false })
;(shell as unknown as { openExternal: (url: string) => Promise<unknown> }).openExternal = async (url: string) => {
  console.warn(`[poo359-branch-files] recorded shell.openExternal: ${url}`)
}

mkdirSync(OUT, { recursive: true })
const result: Record<string, unknown> & {
  scenarios: Array<Record<string, unknown>>
  captures: Array<Record<string, unknown>>
  evidenceFiles: string[]
  consoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; claimed?: boolean }>
  guestConsoleErrors: Array<{ webContentsId: number; scenario: string | null; message: string; url: string | null; line: number }>
  fixtureNotes: Record<string, unknown>
  cleanupErrors: unknown[]
  uncaughtExceptions: string[]
  unhandledRejections: string[]
} = {
  sourceRef: SOURCE_REF,
  branchCopyMaxBytes: BRANCH_COPY_MAX_BYTES,
  startedAt: new Date().toISOString(),
  scenarios: [],
  captures: [],
  evidenceFiles: [],
  consoleErrors: [],
  guestConsoleErrors: [],
  fixtureNotes: {},
  cleanupErrors: [],
  uncaughtExceptions: [],
  unhandledRejections: [],
}
try { result.buildFingerprint = readFileSync(join(BUILD, 'build-fingerprint.txt'), 'utf8').trim() } catch {}
const delay = (ms = 100) => new Promise<void>(r => setTimeout(r, ms))
async function until(probe: () => unknown | Promise<unknown>, ms = 20000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 140)}`)
}
const sanitize = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '-')

let host: BrowserWindow | null = null
let bpm: BrowserPaneManager | null = null
let browserArea: BrowserAreaManager | null = null

/** The REAL-home workspace root (BRFE-01 口径: under realpath(home) with the
 * poo359-e2e- prefix — never tmpdir). */
function makeTestRoot(suffix: string): string {
  const home = realpathSync.native(homedir())
  const root = join(home, `poo359-e2e-${Date.now().toString(36)}-${suffix}`)
  mkdirSync(root, { recursive: true })
  return root
}
const createdRoots: string[] = []

// ── Hand-written source sessions ──────────────────────────────────────────
// The BRFE-01 口径: hand-write session.jsonl (raw JSON lines, absolute
// source paths embedded straight into the message content — no portable
// tokens) and write the five content dirs. Cold load (readSessionJsonl)
// reads this shape exactly like an on-disk session.
function writeSourceSession(input: SourceSessionInput): { sessionDir: string; sourceDir: string } {
  const sessionDir = join(input.workspaceRoot, 'sessions', input.sessionId)
  mkdirSync(sessionDir, { recursive: true })
  const header: Record<string, unknown> = {
    id: input.sessionId,
    name: input.sessionId,
    workspaceRootPath: input.workspaceRoot,
    sessionStatus: 'todo',
    labels: [],
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    sdkSessionId: `sdk-${input.sessionId}`,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    ...input.header,
  }
  const messages = input.messages ?? []
  const lines = [JSON.stringify(header), ...messages.map(m => JSON.stringify(m))]
  writeFileSync(join(sessionDir, 'session.jsonl'), lines.join('\n') + '\n')
  for (const [dir, files] of Object.entries(input.contentDirs ?? {})) {
    void dir
    for (const file of files) {
      const target = join(sessionDir, file.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, file.content)
    }
  }
  return { sessionDir, sourceDir: join(input.workspaceRoot, 'sessions', input.sessionId) }
}

// ── Real SessionManager branch fixture ────────────────────────────────────
// A FRESH SessionManager per branch fixture (its sessions map, workspace and
// probe cache stay scenario-local). The ONLY stubbed seam is the agent
// preflight — the identical seam the repo's own branch tests stub, because
// the real preflight spawns provider backends needing credentials.
async function branchFixture(input: BranchFixtureInput): Promise<BranchFixtureResult> {
  const workspaceRoot = input.workspaceRoot
  const workspace = { id: WORKSPACE_ID, name: 'poo359-e2e', rootPath: workspaceRoot, createdAt: Date.now() }
  const sm = new SessionManager({ workspace: workspace as never })
  activeSessionManagers.push(sm)
  // Agent preflight boundary: real backends need provider credentials (the
  // repo's own branch tests stub this exact seam). Everything after it —
  // branch validation, cold source load, message remap, content copy,
  // storage writes — is the real production path.
  ;(sm as unknown as {
    getOrCreateAgent: (managed: { agent: unknown }) => Promise<unknown>
  }).getOrCreateAgent = async (managed: { agent: unknown }) => {
    managed.agent = { ensureBranchReady: async () => {}, supportsBranching: true }
    return managed.agent
  }

  let spaceActive = false
  if (input.space) {
    // BRFE-04: a committed PERSONAL space + trusted account (the exact
    // commitPersonalFence recipe from session-personal-project.test.ts) +
    // resolver test seams (fake admin roster). The branch source must be a
    // MANAGED session bound to the space — branch validation refuses sources
    // without the space stamp when a committed space is active.
    const space = input.space
    setRuntimeActiveProductSpace(space.productSpaceId, 'personal')
    setRuntimeActiveProductSpaceAccount(space.accountId)
    setSyncTrustedProductSpaceAccountId(space.accountId)
    setTrustedProductSpaceAccountProvider(async () => space.accountId)
    setProjectContextResolverSpaceReaderForTests((accountId, productSpaceId) =>
      accountId === space.accountId && productSpaceId === space.productSpaceId ? { kind: 'personal' } : null)
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => ({
        contractVersion: 2,
        productSpaceId: space.productSpaceId,
        projects: [{
          id: space.projectId,
          name: space.projectName,
          createdByAccountId: space.accountId,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          myRole: 'owner',
          memberCount: 1,
        }],
      }),
    } as never)
    spaceActive = true

    // Seed the source as a MANAGED session (in-memory record bound to the
    // space), with the messages loaded from the hand-written file so the
    // branch copy slices the real conversation.
    const storeRoot = projectSessionStoreRoot(workspaceRoot, space.projectId)
    const sourceJsonl = join(storeRoot, 'sessions', input.sourceSessionId, 'session.jsonl')
    const cold = readSessionJsonl(sourceJsonl)
    if (!cold) throw new Error(`branchFixture: cannot cold-load the project source session from ${sourceJsonl}`)
    const managed = createManagedSession({
      id: input.sourceSessionId,
      workspaceRootPath: storeRoot,
      name: cold.name ?? input.sourceSessionId,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: space.productSpaceId,
      accountId: space.accountId,
      projectId: space.projectId,
      projectContext: { name: space.projectName },
      sdkSessionId: cold.sdkSessionId,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    } as never, workspace as never, {
      messagesLoaded: true,
      // createManagedSession's runtime default is messages: [] — the loaded
      // conversation must ride the OVERRIDES (same as the repo's own tests),
      // or the validation-time persistSession would rewrite the source
      // file without its message lines.
      messages: cold.messages as never,
    })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(input.sourceSessionId, managed)
  }

  const session = await sm.createSession(WORKSPACE_ID, {
    name: input.createOptions?.name ?? `branch-of-${input.sourceSessionId}`,
    branchFromSessionId: input.sourceSessionId,
    branchFromMessageId: input.branchFromMessageId,
    ...input.createOptions,
  } as never) as unknown as { id: string } & Record<string, unknown>

  const storeRoot = input.space
    ? projectSessionStoreRoot(workspaceRoot, input.space.projectId)
    : workspaceRoot
  const branchDir = normalizePath(join(storeRoot, 'sessions', session.id))
  const sourceDir = input.space
    ? normalizePath(join(projectSessionStoreRoot(workspaceRoot, input.space.projectId), 'sessions', input.sourceSessionId))
    : normalizePath(join(workspaceRoot, 'sessions', input.sourceSessionId))

  if (spaceActive) {
    // Leave no committed-space state behind for the later scenarios.
    resetProjectContextResolverForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
  }

  return { sessionId: session.id, branchDir, sourceDir, storeRoot, session: session as Record<string, unknown> }
}

/** Drop every branch fixture's SessionManager state (fresh per scenario). */
const activeSessionManagers: SessionManager[] = []
function disposeSessionManagers(): void {
  for (const sm of activeSessionManagers.splice(0)) {
    try {
      const sessions = (sm as unknown as {
        sessions: Map<string, { autoRetryTimer?: ReturnType<typeof setTimeout>; agent?: { dispose?: () => Promise<void> | void } }>
      }).sessions
      for (const managed of sessions.values()) {
        if (managed.autoRetryTimer) clearTimeout(managed.autoRetryTimer)
        try { void managed.agent?.dispose?.() } catch { /* best effort */ }
      }
      sessions.clear()
    } catch (error) {
      result.cleanupErrors.push(`sessionManager dispose: ${String(error)}`)
    }
  }
}

// ── Real files RPC (WsRpcServer + production files handlers + WsRpcClient) ─
let rpcServer: WsRpcServer | null = null
let rpcClient: WsRpcClient | null = null
const rpcCalls: Array<{ channel: string; path?: string; ok: boolean; at: string; error?: string; bytes?: number }> = []

async function startRealRpc(): Promise<void> {
  const platform = createElectronPlatform({
    app,
    nativeImage,
    shell,
    nativeTheme: (require('electron') as typeof import('electron')).nativeTheme,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    isDebugMode: false,
  })
  const server = new WsRpcServer({ host: '127.0.0.1', port: 0, serverId: 'poo359-e2e', handlerTimeoutMs: 60000 })
  registerFilesHandlers(server, {
    platform,
    oauthFlowStore: {} as never,
    sessionManager: null,
  } as never)
  await server.listen()
  rpcServer = server
  const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { requestTimeout: 30000 })
  rpcClient = client
}

async function rpcInvoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const record: { channel: string; path?: string; ok: boolean; at: string; error?: string; bytes?: number } = {
    channel,
    path: typeof args[0] === 'string' ? args[0] : undefined,
    ok: true,
    at: new Date().toISOString(),
  }
  rpcCalls.push(record)
  try {
    const out = await rpcClient!.invoke(channel, ...args)
    record.bytes = typeof out === 'string' ? out.length : undefined
    return out
  } catch (error) {
    record.ok = false
    record.error = String((error as Error)?.message ?? error)
    throw error
  }
}

function stopRealRpc(): void {
  try { rpcClient?.destroy() } catch {}
  try { rpcServer?.close() } catch {}
  rpcClient = null
  rpcServer = null
}

// ── Fixture renderer file channels (PRODUCTION read semantics) ────────────
// What the browser-area carrier page reads through electronAPI.* — the real
// shared validateFilePath over the session ∪ workspace scope dirs (POO-304
// 口径), the production platform imageProcessor for transcode-only images.
let fixtureScopeDirs: string[] = []
let electronPlatform: ReturnType<typeof createElectronPlatform> | null = null
const readFileDataUrlMimes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
}
const TRANSCODE_IMAGE_EXTENSIONS = new Set(['heic', 'heif', 'tiff', 'tif'])

async function fixtureFileChannel(method: string, args: unknown[]): Promise<unknown> {
  const path = typeof args[0] === 'string' ? args[0] : ''
  if (method === 'readFile') {
    const safePath = await validateFilePath(path, fixtureScopeDirs)
    return readFileSync(safePath, 'utf8')
  }
  if (method === 'readFileBinary') {
    const safePath = await validateFilePath(path, fixtureScopeDirs)
    return readFileSync(safePath)
  }
  if (method === 'readFileDataUrl') {
    const safePath = await validateFilePath(path, fixtureScopeDirs)
    const ext = safePath.split('.').pop()?.toLowerCase() ?? ''
    if (TRANSCODE_IMAGE_EXTENSIONS.has(ext)) {
      try {
        const jpeg = await electronPlatform!.imageProcessor.process(safePath, {
          resize: { width: 4096, height: 4096 },
          fit: 'inside',
          format: 'jpeg',
          quality: 90,
        })
        return `data:image/jpeg;base64,${jpeg.toString('base64')}`
      } catch {
        throw new Error(IMAGE_TRANSCODE_UNSUPPORTED)
      }
    }
    const mime = readFileDataUrlMimes[ext] || 'application/octet-stream'
    return `data:${mime};base64,${readFileSync(safePath).toString('base64')}`
  }
  if (method === 'readFilePreviewDataUrl') {
    const safePath = await validateFilePath(path, fixtureScopeDirs)
    const preview = await electronPlatform!.imageProcessor.process(safePath, {
      resize: { width: 64, height: 64 },
      fit: 'inside',
      format: 'jpeg',
      quality: 80,
    })
    return `data:image/jpeg;base64,${preview.toString('base64')}`
  }
  if (method === 'generateThumbnail') return null
  if (method === 'extractDocumentText') {
    // No POO-359 scenario opens an office document (that surface is POO-304's
    // harness scope); this channel stays wired for the carrier page's import
    // graph and fails honestly if it is ever reached.
    console.warn('[poo359-branch-files] extractDocumentText reached — no scenario should need it')
    try { await validateFilePath(path, fixtureScopeDirs) } catch { return { status: 'failed' } }
    return { status: 'failed' }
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
    method: target === 'host' ? 'BrowserWindow.capturePage (host anchor)' : 'webContents.capturePage (production carrier page)',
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

// ── Browser-area helpers for the scenarios ────────────────────────────────
function configureArea(input: { sessionId: string; sessionDir: string; workspaceRoot: string }): void {
  fixtureScopeDirs = [input.sessionDir, input.workspaceRoot]
  browserArea!.setOpenFileScopeResolver(() => fixtureScopeDirs)
  browserArea!.setOpenFileSessionDirResolver(() => input.sessionDir)
  browserArea!.setActiveSession({ workspaceId: WORKSPACE_ID, sessionId: input.sessionId })
}

async function resetArea(sessionId: string): Promise<void> {
  try {
    browserArea?.destroyForSession(WORKSPACE_ID, sessionId)
    bpm?.destroyAll()
    await until(() => (bpm?.listInstances().length ?? 0) === 0, 10000)
  } catch (error) {
    result.cleanupErrors.push(`resetArea(${sessionId}): ${String((error as Error)?.stack ?? error)}`)
  }
}

function carrierWindow(sessionId: string): Electron.BrowserWindow | null {
  const list = browserArea?.list() ?? []
  for (const info of list) {
    if (info.sessionId !== sessionId) continue
    const windowId = (info as unknown as { popout?: { windowId?: number } }).popout?.windowId
    if (!windowId) continue
    const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === windowId)
    if (win) return win
  }
  return null
}

function popOut(sessionId: string): void {
  browserArea!.popOut({ workspaceId: WORKSPACE_ID, sessionId, manual: true })
}

// ── Scenario runner (SERIAL + one retry per failed scenario) ──────────────
function selectScenarios() {
  const requested = (process.env.POO359_SCENARIOS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (requested.length === 0) return scenarios
  const unknown = requested.filter(id => !scenarios.some(s => s.id === id))
  if (unknown.length > 0) throw new Error(`Unknown POO359_SCENARIOS ids: ${unknown.join(', ')}. Registered: ${scenarios.map(s => s.id).join(', ')}`)
  return scenarios.filter(s => requested.includes(s.id))
}

let runTokenCounter = 0
let currentScenario: Record<string, unknown> | null = null
const fixtureNotes: Record<string, unknown> = {}

function makeCheck(token: number) {
  return (name: string, ok: boolean, detail?: unknown) => {
    const entry = { name, ok, detail: detail === undefined ? null : detail }
    const current = currentScenario
    if (current && (current.runToken as number) === token) {
      ;(current.checks as Array<Record<string, unknown>>).push(entry)
      if (!ok) current.failedChecks = ((current.failedChecks as number) ?? 0) + 1
    } else {
      console.error(`  [ORPHAN CHECK] ${name} — check() arrived after its scenario's run ended`)
    }
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` — ${JSON.stringify(detail ?? '')}`}`)
  }
}

const SCENARIO_TIMEOUT_MS = 180000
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

async function attemptScenario(scenario: Scenario, ctx: ScenarioContext, attempt: number): Promise<Record<string, unknown>> {
  const token = ++runTokenCounter
  const entry: Record<string, unknown> = {
    id: scenario.id,
    title: scenario.title,
    unit: scenario.unit,
    status: scenario.status,
    attempt,
    runToken: token,
    startedAt: new Date().toISOString(),
    failedChecks: 0,
    checks: [],
  }
  console.log(`▶ ${scenario.id} (attempt ${attempt}) — ${scenario.title}`)
  currentScenario = entry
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
    entry.error = `${entry.error ? `${entry.error}; ` : ''}${scenarioConsoleErrors.length} unclaimed production-surface console error(s) during the scenario`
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
  currentScenario = null
  return entry
}

async function runScenarios(ctx: ScenarioContext, selected: Scenario[]): Promise<number> {
  console.log(`[poo359-branch-files] scenarios (serial): ${selected.map(s => s.id as string).join(', ') || '(none)'}`)
  // Pass 1 — every scenario once, strictly serial (machine load is high).
  const finals = new Map<string, Record<string, unknown>>()
  for (const scenario of selected) {
    disposeSessionManagers()
    finals.set(scenario.id, await attemptScenario(scenario, ctx, 1))
    await delay(250)
  }
  // Pass 2 — ONE retry per failed scenario before it is judged failed
  // (纪律: 单场景失败先重试一次再判负).
  for (const scenario of selected) {
    const first = finals.get(scenario.id)
    if (!first || first.ok === true) continue
    console.log(`↻ ${scenario.id} — first attempt failed, retrying once before judging (machine-load discipline)`)
    for (const e of result.consoleErrors) { if (e.scenario === scenario.id && !e.claimed) e.claimed = true }
    disposeSessionManagers()
    const second = await attemptScenario(scenario, ctx, 2)
    second.firstAttempt = { ok: first.ok, error: first.error, failedChecks: first.failedChecks, checks: first.checks }
    finals.set(scenario.id, second)
    await delay(250)
  }
  result.scenarios = selected.map(s => finals.get(s.id)).filter(Boolean) as Array<Record<string, unknown>>
  return result.scenarios.filter(s => s.ok !== true).length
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

  electronPlatform = createElectronPlatform({
    app,
    nativeImage,
    shell,
    nativeTheme: (require('electron') as typeof import('electron')).nativeTheme,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    isDebugMode: false,
  })

  await startRealRpc()
  result.fixtureNotes.rpcUrl = `ws://127.0.0.1:${rpcServer?.port}`

  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-fail-load', (_e, code, desc, url) => {
      console.warn(`[poo359-branch-files] did-fail-load wc=${contents.id} code=${code} desc=${desc} url=${String(url).slice(0, 160)}`)
    })
    contents.on('render-process-gone', (_e, details) => {
      console.warn(`[poo359-branch-files] render-process-gone wc=${contents.id} ${JSON.stringify(details)}`)
    })
    contents.on('console-message', (details) => {
      if (typeof details.level !== 'string' || typeof details.message !== 'string') {
        result.consoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message: 'console-message event without usable level/message (Electron API change?)', url: null })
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
  bpm.setSessionNameResolver(() => 'POO359 夹具会话')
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
  registerBrowserFileTabClickIpc({ browserAreaManager: browserArea })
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
  browserArea.onFileFallback(payload => {
    if (host && !host.isDestroyed()) host.webContents.send('browser-area-file-fallback', payload)
    fixtureNotes.fileFallback ??= []
    ;(fixtureNotes.fileFallback as unknown[]).push({ ...payload, scenario: currentScenario ? currentScenario.id : null, at: new Date().toISOString() })
  })

  // The browserArea surface — the REAL manager (same wiring as POO-304's
  // fixture bridge, so the production carrier page can drive it).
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
      case 'openFile':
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
      case 'setActiveSession': manager.setActiveSession({ workspaceId: WORKSPACE_ID, sessionId: String(payload.sessionId) }); return undefined
      case 'setAreaFocus': manager.setAreaFocus({ workspaceId: WORKSPACE_ID, sessionId: String(payload.sessionId), focused: Boolean(payload.focused) }); return undefined
      case 'setControlSupported': manager.setControlSupported({ workspaceId: WORKSPACE_ID, sessionId: String(payload.sessionId), supported: Boolean(payload.supported) }); return undefined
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
    // No POO-359 scenario drives a project-file tab; the carrier page's
    // import graph may still reference this family — record and answer null.
    fixtureNotes.pcCalls ??= []
    ;(fixtureNotes.pcCalls as unknown[]).push({ method, input, at: new Date().toISOString() })
    return null
  })

  ipcMain.handle('fixture-stub', async (_event, name: string, args: unknown[]) => {
    switch (name) {
      case 'openUrl':
      case 'openFile':
      case 'showInFolder':
        // OS-boundary recorders — the fixture NEVER opens anything itself.
        fixtureNotes.osBoundary ??= []
        ;(fixtureNotes.osBoundary as unknown[]).push({ name, target: String(args?.[0] ?? ''), scenario: currentScenario ? currentScenario.id : null, at: new Date().toISOString() })
        return null
      case 'getSystemTheme': return 'light'
      case 'getColorTheme':
      case 'getWorkspaceColorTheme': return 'default'
      case 'getAutoCapitalisation':
      case 'getSpellCheck': return false
      case 'getSendMessageKey': return 'Enter'
      case 'getPendingPlanExecution': return null
      case 'getHomeDir': return fixtureScopeDirs[1] ?? null
      case 'openFileDialog': return []
      case 'readPreferences': return {}
      case 'writePreferences': return { ok: true }
      case 'getWorkspaceSettings':
      case 'getProductSpaceContextStorage':
      case 'getTaskOutput':
      case 'getLogoUrl':
      case 'getFilePath':
      case 'getRichToolDescriptions':
      case 'getSkills':
      case 'getSkillsUnfiltered':
      case 'getSources':
      case 'getHomeQuickAccess':
      case 'productSpaceListActiveExecutions':
      case 'listLabels':
      case 'listStatuses':
      case 'getSessionFiles': return []
      case 'adminGetStatus':
        return { adminUrl: '', loggedIn: false, userId: 'fixture-admin-user', username: 'fixture-admin', displayName: 'Fixture Admin' }
      default: return null
    }
  })

  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host', 'host.html'))
  await until(() => !!host && !host.isDestroyed() && host.webContents.getURL().includes('host.html'))

  const ctx: ScenarioContext = {
    host,
    rpc: rpcInvoke,
    branch: branchFixture,
    writeSourceSession,
    makeTestRoot: (suffix) => {
      const root = makeTestRoot(suffix)
      createdRoots.push(root)
      return root
    },
    workspaceId: WORKSPACE_ID,
    evidence,
    capture,
    browserArea: browserArea!,
    manager: bpm!,
    configureArea,
    resetArea,
    carrierWindow,
    popOut,
    check: () => { throw new Error('ctx.check must be called from within a scenario run(ctx)') },
    note: (key, value) => { fixtureNotes[key] = value },
  }

  const selected = selectScenarios()
  const selectedTimeoutMs = selected.length * SCENARIO_TIMEOUT_MS * 2 + 240000
  rearmGlobalTimeout(selectedTimeoutMs)
  console.log(`[poo359-branch-files] global timeout: ${Math.round(selectedTimeoutMs / 1000)}s (${selected.length} scenario(s) × ${SCENARIO_TIMEOUT_MS / 1000}s × 2 attempts + 240s)`)
  const failed = await runScenarios(ctx, selected)

  result.fixtureNotes = { ...fixtureNotes, rpcCalls, rpcUrl: result.fixtureNotes.rpcUrl }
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
  try {
    for (const release of [
      () => disposeSessionManagers(),
      () => stopRealRpc(),
      () => bpm?.destroyAll(),
      () => { if (host && !host.isDestroyed()) host.destroy() },
      () => {
        // Only OUR test roots ever get deleted (strict prefix checks): the
        // REAL-home poo359-e2e- fixture roots.
        const home = realpathSync.native(homedir())
        for (const dir of createdRoots) {
          if (dir.startsWith(join(home, 'poo359-e2e-'))) rmSync(dir, { recursive: true, force: true })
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
    console.log(`SCENARIOS ${passed}/${scenarioEntries.length} passed (failures: ${failures}, cleanup errors: ${result.cleanupErrors.length}${code !== 0 && failures === 0 ? '; global failure — see error above' : ''})`)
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
