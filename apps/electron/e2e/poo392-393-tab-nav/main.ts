/**
 * POO-392/393 tab-nav harness main process — the acceptance harness for the
 * tab-navigation cards (POO-392 singleton settings tab + keyboard ownership;
 * POO-393 project-tab TopBar residency + unified workspace exits). Structure
 * mirrors e2e/poo368-sidebar-ux/main.ts with the browser-area world REMOVED:
 * this card's surfaces are the tab model, the workbench bar, the settings
 * tab, the ClientPage route stack and the project workspace — no
 * BrowserPaneManager/BrowserAreaManager/CanvasPopupManager instances are ever
 * mounted, so the native-view IPC handlers answer neutral empties.
 *
 * The HOST PAGE mounts the production TabShell + AppShell + ClientPageProvider
 * (see pages/host). Everything this card changed runs as production source:
 * TabShell's toggle/keyboard/deep-link handlers, the settings tab model
 * (openSettingsTabAtom/settingsTabSubpageAtom/lastNonSettingsTabIdAtom),
 * TabShellContext's reactivateTab + the TAB_REACTIVATED bridge, the action
 * registry's ⌃1-3 zone focus, AppShell's skills/prompts Esc layering,
 * ProjectTabSidebar's dirty confirm + saving freeze, ChatPage's files view
 * Esc — only the account / transport / storage boundaries are fixtures.
 *
 * Flow: fixture prep → 1440×900 host window (pages/host) → scenario registry
 * (scenarios/) → evidence (runtime.json + screenshots + scenario JSON) →
 * teardown. Exit code = failed implemented scenarios > 0 ? 1 : 0.
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron'
import { join, resolve, sep } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { validateFilePath } from '@polo-ai/server-core/handlers'
import { registerPoloFileScheme } from '../../src/main/browser-file-protocol'
import { setSyncTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '@polo-ai/server-core/runtime/product-space-executions'
import { scenarios } from './scenarios'
import type { Scenario, ScenarioContext } from './scenarios/types'
import {
  PROJECT_ID,
  initialAssets,
  initialCapabilities,
  initialEntries,
  plainSession,
  processingSession,
  projectSession,
  secondProjectSession,
  type FixtureEntry,
} from './fixture-data'

/** The project tab's carried display name (what openProjectTab publishes and
 * the strip renders; the pm fixture's saved summary starts here). Kept in
 * sync with scenarios/helpers.ts's PROJECT_NAME literal. */
const PROJECT_TAB_NAME = 'Apollo 主项目'

// esbuild compiles this module to CJS for Electron main, where import.meta is
// unavailable — __dirname is the build dir at runtime.
const BUILD = process.env.POO392_BUILD_DIR!
const OUT = process.env.POO392_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO392_SOURCE_REF ?? 'unknown'
const SESSION = 'sess-apollo-main'

// R1: production-surface URL prefixes — file URLs under <BUILD>/pages/ (the
// host page bundle). Both spellings accepted (/tmp is a symlink on macOS).
const BUILD_REAL = (() => { try { return realpathSync(BUILD) } catch { return BUILD } })()
const PRODUCTION_URL_PREFIXES: string[] = [join(BUILD, 'pages'), join(BUILD_REAL, 'pages')]
  .map(dir => pathToFileURL(dir + sep).href)

// The OS boundary is a RECORDER: every stubbed open lands here with the
// running scenario attached; unclaimed records fail the run.
const osOpenRecords: Array<{ scenario: string | null; kind: string; target: string; claimed: boolean; at: string }> = []
let currentScenario: Record<string, unknown> | null = null
const recordOsOpen = (kind: string, target: string) => {
  const scenario = currentScenario ? (currentScenario.id as string) : null
  osOpenRecords.push({ scenario, kind, target, claimed: false, at: new Date().toISOString() })
  console.warn(`[poo392-393-tab-nav] recorded OS ${kind} (scenario: ${scenario ?? 'none'}): ${target}`)
}

// Native popups are unanswerable in a harness run — neutralize them.
const realBuildFromTemplate = Menu.buildFromTemplate.bind(Menu)
;(Menu as unknown as { buildFromTemplate: (template: unknown) => Electron.Menu }).buildFromTemplate = (template: unknown) => {
  const menu = realBuildFromTemplate(template as never)
  ;(menu as unknown as { popup: (options?: unknown) => void }).popup = () => {}
  return menu
}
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
  auxNativeCalls: Array<{ scenario: string | null; channel: string; method: string; at: string }>
  stubRecords: Array<{ scenario: string | null; method: string; args: unknown[]; at: string }>
  pcCalls: Array<Record<string, unknown>>
  pmCalls: Array<Record<string, unknown>>
  dialogs: Array<Record<string, unknown>>
  observations: Array<{ scenario: string | null; note: string; detail: unknown; at: string }>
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
  auxNativeCalls: [],
  stubRecords: [],
  pcCalls: [],
  pmCalls: [],
  dialogs: [],
  observations: [],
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
let workspace: string | null = null
let sessionDir: string | null = null

/** The REAL-home test root (never tmpdir — fixture-file validation compares
 * against home ∪ temp ∪ caller dirs). Strict `poo392-test-` prefix. */
function makeTestRoot(suffix: string): string {
  const home = realpathSync.native(homedir())
  const root = join(home, `poo392-test-${Date.now().toString(36)}-${suffix}`)
  mkdirSync(root, { recursive: true })
  return realpathSync.native(root)
}

// ── Evidence ───────────────────────────────────────────────────────────────
function evidence(name: string, data?: unknown): string {
  const path = join(OUT, `${sanitize(name)}.json`)
  writeFileSync(path, JSON.stringify({ name, sourceRef: SOURCE_REF, capturedAt: new Date().toISOString(), data: data ?? null }, null, 2))
  result.evidenceFiles.push(path)
  return path
}

async function capture(name: string): Promise<string> {
  const wc = host!.webContents
  const image = await wc.capturePage()
  const png = image.toPNG()
  const path = join(OUT, `${sanitize(name)}.png`)
  writeFileSync(path, png)
  const receipt = {
    schema_version: 1,
    name,
    capturedAt: new Date().toISOString(),
    sourceRef: SOURCE_REF,
    method: 'BrowserWindow.capturePage',
    webContentsId: wc.id,
    url: wc.isDestroyed() ? null : wc.getURL(),
    size: image.getSize(),
    bytes: png.length,
  }
  const receiptPath = path.replace(/\.png$/, '.capture.json')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))
  result.captures.push({ path, capture: receiptPath, webContentsId: wc.id })
  return path
}

// ── Programmable pc/pm store (poo261 discipline) ───────────────────────────
const fixture = {
  assets: initialAssets(),
  entries: initialEntries(),
  capabilities: initialCapabilities(),
  latencyMs: 40,
  pmLatencyMs: 40,
  /** The saved project summary the settings save path lands on (PTB-10/11). */
  projectSummary: {
    id: PROJECT_ID,
    name: PROJECT_TAB_NAME,
    purpose: '项目事实与验收口径对齐',
    instructions: '以验收要点文档为准；改动需留痕。',
  },
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function resetFixture() {
  fixture.assets = initialAssets()
  fixture.entries = initialEntries()
  fixture.capabilities = initialCapabilities()
  fixture.latencyMs = 40
  fixture.pmLatencyMs = 40
  fixture.projectSummary = {
    id: PROJECT_ID,
    name: PROJECT_TAB_NAME,
    purpose: '项目事实与验收口径对齐',
    instructions: '以验收要点文档为准；改动需留痕。',
  }
}

const nowIso = () => new Date().toISOString()

const summarize = (input: unknown): string => {
  try {
    const text = JSON.stringify(input)
    return text ? (text.length > 180 ? `${text.slice(0, 180)}…` : text) : ''
  } catch {
    return String(input)
  }
}

function servedAsset(asset: ReturnType<typeof initialAssets>[number]) {
  return { ...clone(asset), tags: [], pinned: false, pinnedAt: null }
}

async function handlePc(method: string, input: Record<string, unknown>): Promise<unknown> {
  await delay(fixture.latencyMs)
  try {
    const output = computePc(method, input)
    let outNote = ''
    if (output && typeof output === 'object') {
      const o = output as { assets?: unknown[]; items?: unknown[] }
      if (Array.isArray(o.assets)) outNote = ` -> ${o.assets.length} assets`
      else if (Array.isArray(o.items)) outNote = ` -> ${o.items.length} items`
    }
    result.pcCalls.push({ method, at: nowIso(), outcome: 'ok', summary: summarize(input) + outNote })
    return output
  } catch (error) {
    result.pcCalls.push({ method, at: nowIso(), outcome: 'error', summary: String(error) })
    throw error
  }
}

function computePc(method: string, input: Record<string, unknown>): unknown {
  switch (method) {
    case 'pcListCapabilities':
      return fixture.capabilities
    case 'pcListAssets':
    case 'pcSearchAssets': {
      const limit = typeof input.limit === 'number' ? input.limit : 50
      const pool = fixture.assets.filter(asset => asset.status === 'active')
      return { assets: pool.slice(0, limit).map(servedAsset), nextCursor: undefined, canManage: fixture.capabilities.canManage }
    }
    case 'pcGetAsset': {
      const asset = fixture.assets.find(candidate => candidate.id === input.assetId)
      if (!asset) throw new Error(`pc_not_found: asset ${String(input.assetId)} not found`)
      return { asset: servedAsset(asset) }
    }
    case 'pcGetSummary':
      return {
        projectId: input.projectId ?? PROJECT_ID,
        name: PROJECT_TAB_NAME,
        fileCount: fixture.assets.filter(a => a.status === 'active').length,
        entryCount: fixture.entries.filter(e => e.status === 'active').length,
      }
    case 'pcListFacts': {
      const items: Array<Record<string, unknown>> = []
      for (const entry of fixture.entries) {
        if (entry.status !== 'active') continue
        items.push({ kind: 'entry', entry: servedEntrySummary(entry) })
      }
      for (const asset of fixture.assets) {
        if (asset.status !== 'active' || asset.current.confirmedAt === null) continue
        items.push({ kind: 'asset', asset: servedAsset(asset), markedByName: '林奕', markedAt: asset.current.confirmedAt })
      }
      return { items: clone(items) }
    }
    case 'pcReadAsset': {
      const path = join(workspace!, 'fixtures', '周会纪要-1212.md')
      return { content: readFileSync(path, 'utf8'), mime: 'text/markdown' }
    }
    case 'pcGetPreviewUrl':
    case 'pcDownloadAsset':
    case 'pcFetchProjectFile':
      return { downloadUrl: 'fixture://download', path: join(workspace!, 'fixtures', '周会纪要-1212.md'), version: 1, name: '周会纪要-1212.md', reused: true, sizeBytes: 64 }
    case 'pcUploadFile':
    case 'pcUpdateAsset':
    case 'pcSetConfirmed':
    case 'pcSetPinned':
    case 'pcTrashAsset':
    case 'pcRestoreAsset':
    case 'pcRebuild':
    case 'pcIndexRetry':
    case 'pcListAssetVersions':
    case 'pcCreateEntry':
    case 'pcGetEntry':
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
      // The scenarios in this harness do not drive these; answer honestly
      // unknown-method so an unexpected call is visible in evidence.
      throw new Error(`fixture-pc: method ${method} is not wired in this harness`)
    default:
      throw new Error(`unknown pc fixture method ${method}`)
  }
}

function servedEntrySummary(entry: FixtureEntry) {
  const { body: _body, history: _history, preTrashStatus: _preTrashStatus, ...summary } = clone(entry)
  return { ...summary, sourceNotice: null }
}

async function handlePm(method: string, input: Record<string, unknown>): Promise<unknown> {
  await delay(method === 'pmUpdateProject' ? fixture.pmLatencyMs : fixture.latencyMs)
  if (method === 'pmUpdateProject') return computePmUpdateProject(input)
  return computePm(method, input)
}

/** POO-393 U4: the settings save wire — latency is the PTB-11 saving-freeze
 * window; every call is recorded (PTB-10's 放弃 path asserts NO call). */
function computePmUpdateProject(input: Record<string, unknown>): unknown {
  const command = (input.command ?? {}) as { name?: string; purpose?: string; instructions?: string; fileEditPolicy?: string | null }
  if (typeof command.name === 'string' && command.name.trim()) fixture.projectSummary.name = command.name.trim()
  if (typeof command.purpose === 'string') fixture.projectSummary.purpose = command.purpose
  if (typeof command.instructions === 'string') fixture.projectSummary.instructions = command.instructions
  result.pmCalls.push({ method: 'pmUpdateProject', at: nowIso(), outcome: 'ok', summary: summarize(command) })
  return {
    project: {
      id: fixture.projectSummary.id,
      name: fixture.projectSummary.name,
      purpose: fixture.projectSummary.purpose,
      instructions: fixture.projectSummary.instructions,
      myRole: 'manager',
      memberCount: 3,
      createdByAccountId: '0f7a2c9e-8b1d-4c3a-9e2f-5a4b6c7d8e9f',
      organizationEnterpriseId: 'ent-apollo-01',
      organizationProductSpaceId: 'ps-apollo',
      createdAt: '2026-10-12T09:00:00+08:00',
      updatedAt: nowIso(),
    },
  }
}

function computePm(method: string, _input: Record<string, unknown>): unknown {
  switch (method) {
    case 'pmListCollaborationRoster':
      return {
        productSpaceId: PROJECT_ID,
        enterpriseName: PROJECT_TAB_NAME,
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
        productSpaceId: 'ps-apollo',
        enterpriseName: PROJECT_TAB_NAME,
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
              name: PROJECT_TAB_NAME, role: 'manager', accessMode: 'active',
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
          name: PROJECT_TAB_NAME,
          createdByAccountId: '0f7a2c9e-8b1d-4c3a-9e2f-5a4b6c7d8e9f',
          createdAt: '2026-10-12T09:00:00+08:00',
          updatedAt: nowIso(),
          myRole: 'manager',
        }],
      }
    default:
      throw new Error(`unknown pm fixture method ${method}`)
  }
}

// ── The skills/prompts fixtures (PTB-06/07's Esc layering needs ONE project
// skill / prompt with a pending review each). ──────────────────────────────
const FIXTURE_ACCOUNT_UUID = '0f7a2c9e-8b1d-4c3a-9e2f-5a4b6c7d8e9f'
const fixtureProjectSkill = {
  id: '9f1c2a34-5b6d-4e8f-9a0b-1c2d3e4f5a6b',
  projectId: PROJECT_ID,
  slug: 'align-facts',
  name: '事实对齐技能',
  description: '按验收要点文档整理事实清单，标注出处与版本。',
  icon: null,
  source: 'chat' as const,
  files: [],
  checksum: `sha256:${'a'.repeat(64)}`,
  createdByAccountId: FIXTURE_ACCOUNT_UUID,
  createdAt: '2026-12-01T09:00:00+08:00',
  updatedAt: '2026-12-13T09:00:00+08:00',
  version: 1,
  versionCount: 1,
  canDirectEdit: true,
  pendingProposalCount: 0,
}
const fixturePromptProposal = {
  id: 'c3d4e5f6-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
  projectId: PROJECT_ID,
  promptId: 'b2c3d4e5-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  promptName: '周报整理',
  baseVersion: 1,
  name: '周报整理-提案',
  description: '把本周会话整理成周报结构（成员提案修订）。',
  body: '请把本周会话按【进展/风险/下一步/附录】四段整理成周报。',
  status: 'pending' as const,
  createdByAccountId: FIXTURE_ACCOUNT_UUID,
  createdAt: '2026-12-12T09:00:00+08:00',
  decidedByAccountId: null,
  decidedAt: null,
}
const fixtureProjectPrompt = {
  id: 'b2c3d4e5-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  projectId: PROJECT_ID,
  name: '周报整理',
  description: '把本周会话整理成周报结构。',
  body: '请把本周会话按【进展/风险/下一步】三段整理成周报。',
  checksum: `sha256:${'b'.repeat(64)}`,
  version: 1,
  createdByAccountId: FIXTURE_ACCOUNT_UUID,
  createdAt: '2026-12-02T09:00:00+08:00',
  updatedAt: '2026-12-13T09:00:00+08:00',
  canDirectEdit: true,
  canDelete: true,
  pendingProposalCount: 0,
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
      webp: 'image/webp', svg: 'image/svg+xml',
    }
    const mime = mimes[ext] || 'application/octet-stream'
    return `data:${mime};base64,${readFileSync(safePath).toString('base64')}`
  }
  if (method === 'extractDocumentText') {
    try {
      const safePath = await validateFilePath(path, previewScopeDirs())
      const ext = safePath.split('.').pop()?.toLowerCase() ?? ''
      if (['md', 'txt', 'html'].includes(ext)) return { status: 'ok', text: readFileSync(safePath, 'utf8'), truncated: false }
      return { status: 'unsupported' }
    } catch {
      return { status: 'failed' }
    }
  }
  throw new Error(`fixture-file: unknown method ${method}`)
}

// ── Scenario runner ───────────────────────────────────────────────────────
function selectScenarios() {
  const requested = (process.env.POO392_SCENARIOS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (requested.length === 0) return scenarios.filter(s => s.status === 'implemented')
  const unknown = requested.filter(id => !scenarios.some(s => s.id === id))
  if (unknown.length > 0) throw new Error(`Unknown POO392_SCENARIOS ids: ${unknown.join(', ')}. Registered: ${scenarios.map(s => s.id).join(', ')}`)
  const selected = scenarios.filter(s => requested.includes(s.id))
  const skipped = selected.filter(s => s.status !== 'implemented')
  if (skipped.length > 0) {
    throw new Error(`Explicitly selected scenario(s) are not runnable: ${skipped.map(s => `${s.id} (${s.skipReason ?? 'not implemented'})`).join('; ')}`)
  }
  return selected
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
      result.orphanChecks.push({ ...entry, ownedBy, at: nowIso() })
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
    if (host && !host.isDestroyed()) {
      // 0) dismiss any Radix menu/popover the previous scenario left open
      //     (a stuck-open account menu would shadow later interactions).
      await host.webContents.executeJavaScript(`window.__harness.dismissMenus()`).catch(() => false)
      // 1) the dirty-confirm chain: confirm first (放弃), then close the
      //    settings dialog cleanly (a dirty dialog asks again on Esc).
      for (let i = 0; i < 4; i++) {
        const state = await host.webContents.executeJavaScript(`(() => ({
          confirm: Boolean(document.querySelector('[data-testid="project-settings-dirty-confirm"]')),
          dialog: Boolean(document.querySelector('[data-testid="project-tab-settings-dialog"]')),
        })())`).catch(() => ({ confirm: false, dialog: false }))
        if (state.confirm) {
          await host.webContents.executeJavaScript(`document.querySelector('[data-testid="confirm-dialog-action"]')?.click()`)
          await delay(250)
          continue
        }
        if (state.dialog) {
          await host.webContents.executeJavaScript(`window.__harness.pressEscape()`)
          await delay(350)
          continue
        }
        break
      }
      // 2) peel the skills/prompts sub-views one Esc per layer (bounded).
      for (let i = 0; i < 6; i++) {
        const viewOpen = await host.webContents.executeJavaScript(`(() => Boolean(
          document.querySelector('[data-testid="project-skill-detail-page"]')
          || document.querySelector('[data-testid="project-skill-review-panel"]')
          || document.querySelector('[data-testid="project-prompt-detail-page"]')
          || document.querySelector('[data-testid="project-prompt-review-panel"]')
          || document.querySelector('[data-testid="project-skills-empty-back"]')
          || document.querySelector('[data-testid="project-prompts-page"]')
        ))()`).catch(() => false)
        if (!viewOpen) break
        await host.webContents.executeJavaScript(`window.__harness.pressEscape()`)
        await delay(300)
      }
      // 3) the files content view back to messages.
      await host.webContents.executeJavaScript(`(() => {
        const btn = Array.from(document.querySelectorAll('[data-testid="pc-tab-files"]')).find(b => b.getAttribute('aria-pressed') === 'true')
        if (!btn) return false
        window.__harness.pressEscape()
        return true
      })()`).catch(() => false)
      await delay(200)
      // 4) close the settings tab + reset its category, restore the project
      //    surface (a previous scenario left on home keeps the right pane
      //    folded through the suspension channel), re-normalize the carried
      //    project name (PTB-11 renamed it), and restore the main session.
      await host.webContents.executeJavaScript(`(() => {
        const tabs = window.__harness.openTabIdsRaw()
        if (tabs.some(t => t.id === 'settings')) window.__harness.closeTab('settings')
        window.__harness.resetSettingsSubpage()
        window.__harness.openProjectTab({ projectId: 'prj-apollo-main', name: 'Apollo 主项目' })
        window.__harness.activateTab('project-prj-apollo-main')
        return true
      })()`).catch(() => {})
      await host.webContents.executeJavaScript(`window.__harness.clientPageNavigate({ kind: 'home' })`).catch(() => {})
      await host.webContents.executeJavaScript(`window.__harness.gotoSession(${JSON.stringify(SESSION)})`).catch(() => {})
      // Harness hygiene: restore the standard viewport.
      const size = host.getSize()
      if (size[0] !== 1440 || size[1] !== 900) host.setSize(1440, 900)
      await delay(400)
      await host.webContents.executeJavaScript('window.__harness.reset()')
    }
    // 5) fixture state + per-scenario call logs.
    resetFixture()
    result.pcCalls.length = 0
    result.pmCalls.length = 0
    result.stubRecords.length = 0
    result.auxNativeCalls.length = 0
    osOpenRecords.length = 0
    return true
  } catch (error) {
    const message = String((error as Error)?.stack ?? error)
    result.cleanupErrors.push(`scenario reset (before ${scenarioId}): ${message}`)
    return false
  }
}

async function runScenarios(ctx: ScenarioContext, selected: Scenario[]): Promise<number> {
  console.log(`[poo392-393-tab-nav] scenarios: ${selected.map(s => s.id as string).join(', ') || '(none)'}`)
  let failed = 0
  for (const scenario of selected) {
    const token = ++runTokenCounter
    const entry: Record<string, unknown> = {
      id: scenario.id,
      title: scenario.title,
      unit: scenario.unit,
      covers: scenario.covers,
      status: scenario.status,
      runToken: token,
      startedAt: nowIso(),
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
    const scenarioCtx: ScenarioContext = {
      ...ctx,
      check: makeCheck(token),
      recordObservation: (note, detail) => {
        result.observations.push({ scenario: scenario.id, note, detail: detail ?? null, at: nowIso() })
      },
    }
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
    entry.endedAt = nowIso()
    if (!entry.ok) failed++
    currentScenario = null
    // Per-scenario assertion manifest (<ID>.json next to <ID>.png): the
    // replayable record the EVIDENCE table points at.
    evidence(scenario.id, {
      id: scenario.id,
      title: scenario.title,
      unit: scenario.unit,
      covers: scenario.covers,
      status: scenario.status,
      ok: entry.ok,
      failedChecks: entry.failedChecks,
      consoleErrorCount: entry.consoleErrorCount,
      ...(entry.error ? { error: entry.error } : {}),
      checks: entry.checks,
    })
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

  // Isolated REAL-home workspace: session dir + one text fixture (the
  // fixture-file channel's honest read scope). Removed on teardown.
  workspace = makeTestRoot('ws')
  sessionDir = join(workspace, 'sessions', SESSION)
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(workspace, 'fixtures'), { recursive: true })
  writeFileSync(join(workspace, 'fixtures', '周会纪要-1212.md'), '# 周会纪要\n\nPOO392 fixture markdown。\n')
  result.fixtureNotes = { workspace, sessionDir }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('did-fail-load', (_e, code, desc, url) => {
      console.warn(`[poo392-393-tab-nav] did-fail-load wc=${contents.id} code=${code} desc=${desc} url=${String(url).slice(0, 160)}`)
    })
    contents.on('render-process-gone', (_e, details) => {
      console.warn(`[poo392-393-tab-nav] render-process-gone wc=${contents.id} ${JSON.stringify(details)}`)
    })
    contents.on('console-message', (details) => {
      if (typeof details.level !== 'string' || typeof details.message !== 'string') {
        result.consoleErrors.push({ webContentsId: contents.id, scenario: currentScenario ? (currentScenario.id as string) : null, message: 'console-message event without usable level/message (Electron API change?)', url: null })
        return
      }
      if (details.level !== 'error') return
      // Known environment noise, recorded but never judged (React DEV
      // diagnostic build warnings; the harness runs the shell on file://).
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

  // Native-view IPC handlers — this harness mounts NO native instances; the
  // shell's area-sync reads answer neutral empties and every other call is
  // recorded for evidence (an unexpected native-view call is visible).
  const recordAux = (channel: string, method: string) => {
    result.auxNativeCalls.push({ scenario: currentScenario ? (currentScenario.id as string) : null, channel, method, at: nowIso() })
  }
  ipcMain.handle('fixture-browser', (_event, method: string) => {
    if (method === 'list') return []
    recordAux('browserPane', String(method))
    return null
  })
  ipcMain.handle('fixture-browser-area', (_event, method: string) => {
    if (method === 'list') return []
    recordAux('browserArea', String(method))
    return null
  })
  ipcMain.handle('fixture-canvas-pane', (_event, method: string) => {
    recordAux('canvasPane', String(method))
    return null
  })

  ipcMain.handle('fixture-file', (_event, method: string, args: unknown[]) => fixtureFileChannel(method, args ?? []))

  ipcMain.handle('fixture-pc', async (_event, method: string, input: unknown) => handlePc(method, (input ?? {}) as Record<string, unknown>))
  ipcMain.handle('fixture-pm', async (_event, method: string, input: unknown) => handlePm(method, (input ?? {}) as Record<string, unknown>))

  ipcMain.handle('fixture-stub', async (_event, name: string, args: unknown[]) => {
    switch (name) {
      // OS-boundary recorders — the fixture NEVER opens anything itself.
      case 'openUrl': recordOsOpen('openUrl', String(args?.[0] ?? '')); return null
      case 'openFile': recordOsOpen('openFile', String(args?.[0] ?? '')); return null
      case 'showInFolder': recordOsOpen('showInFolder', String(args?.[0] ?? '')); return null
      // Audited wire: the processing interrupt (PTB-07 asserts NO call).
      case 'cancelProcessing':
        result.stubRecords.push({ scenario: currentScenario ? (currentScenario.id as string) : null, method: name, args: clone(args ?? []), at: nowIso() })
        return { ok: true }
      // Project skills channels (the skills view refresh on open).
      case 'pskillList':
        return { skills: [clone(fixtureProjectSkill)], enablements: [], pendingReviewCount: 1 }
      case 'pskillGetLocalState': return { skills: [] }
      case 'pskillListCallable':
      case 'pskillListPersonalSkills':
      case 'pskillListProposals':
      case 'pskillListVersions': return { skills: [], items: [] }
      // Project prompts directory channels (the prompts view).
      case 'ppromptList':
        return {
          contractVersion: 1,
          projectId: PROJECT_ID,
          revision: `sha256:${'c'.repeat(64)}`,
          canReview: true,
          prompts: [clone(fixtureProjectPrompt)],
        }
      case 'ppromptListProposals':
        return { proposals: [clone(fixturePromptProposal)] }
      // Settings-tab page mounts (appearance/tools): non-null faces — a null
      // here used to crash AppearanceSettingsPage (presetThemes.filter on
      // null) and take the whole host tree down with it.
      case 'loadPresetThemes': return []
      case 'getAllWorkspaceThemes': return {}
      case 'getToolIconMappings': return []
      case 'getToolIconConfigPath': return '/tmp/polo-fixture-config/tool-icons/tool-icons.json'
      case 'getNotificationsEnabled': return false
      case 'getKeepAwakeWhileRunning': return false
      case 'getSession':
        // ChatPage's message loader path asks Main for the session record —
        // the seeded atom already carries it; answer an honest miss.
        return null
      case 'getSessionMessages': {
        const sessionId = String(args?.[0] ?? '')
        const session = sessionId === 'sess-apollo-main'
          ? projectSession as unknown as { messages: unknown[] }
          : sessionId === 'sess-apollo-second'
            ? secondProjectSession as unknown as { messages: unknown[] }
            : sessionId === 'sess-apollo-plain'
              ? plainSession as unknown as { messages: unknown[] }
              : sessionId === 'sess-apollo-processing'
                ? processingSession as unknown as { messages: unknown[] }
                : null
        return session ? session.messages : []
      }
      case 'getSessions': return []
      case 'sessionCommand': return { ok: true }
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
      case 'readPreferences': return {}
      case 'writePreferences': return { ok: true }
      case 'adminGetStatus':
        return { adminUrl: 'https://fixture-admin.polo.invalid', loggedIn: true, userId: 'fixture-account', username: 'fixture-admin', displayName: 'Fixture Admin' }
      default: return null
    }
  })

  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host', 'host.html'))
  await until(async () => js('Boolean(window.__harness?.ready)'))
  await js(`window.__poo392Session = ${JSON.stringify(SESSION)}; true`)
  // Land on the PROJECT session (the project workbench surface). The shell's
  // auto-select may already have picked it; an explicit navigate is idempotent.
  await js('window.__harness.gotoSession(window.__poo392Session)')
  await until(async () => js(`Boolean(document.querySelector('[data-testid="pc-members-button"]')) || Boolean(document.querySelector('[data-testid="chat-input"]'))`))
  result.viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  result.dpr = await js('devicePixelRatio')
  result.hostWebContentsId = host.webContents.id

  const ctx: ScenarioContext = {
    host,
    workspace: workspace!,
    session: SESSION,
    workspaceId: 'ws-apollo',
    evidence,
    capture,
    check: () => { throw new Error('ctx.check must be called from within a scenario run(ctx)') },
    recordObservation: () => {},
    emit: (channel: string, ...args: unknown[]) => {
      if (host && !host.isDestroyed()) host.webContents.send(channel, ...args)
    },
    js: (expr: string) => js(expr),
    until,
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
    dialogs: () => {
      const currentId = currentScenario ? (currentScenario.id as string) : null
      return result.dialogs.filter(d => d.scenario === currentId).map(d => ({ ...d }))
    },
    pcCalls: () => result.pcCalls.map(c => ({ ...c })) as Array<{ method: string; outcome: string; summary: string }>,
    pmCalls: () => result.pmCalls.map(c => ({ ...c })) as Array<{ method: string; outcome: string; summary: string }>,
    stubCalls: (method: string) => result.stubRecords
      .filter(r => r.method === method)
      .map(r => ({ scenario: r.scenario, args: r.args, at: r.at })),
    setPmLatency: (ms: number) => { fixture.pmLatencyMs = ms },
    pmSummary: () => ({ ...fixture.projectSummary }),
  }

  const selected = selectScenarios()
  const selectedTimeoutMs = selected.length * SCENARIO_TIMEOUT_MS + 120000
  rearmGlobalTimeout(selectedTimeoutMs)
  console.log(`[poo392-393-tab-nav] global timeout: ${Math.round(selectedTimeoutMs / 1000)}s (${selected.length} scenario(s) × ${SCENARIO_TIMEOUT_MS / 1000}s + 120s)`)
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
      () => { if (host && !host.isDestroyed()) host.destroy() },
      () => {
        // Only OUR test roots ever get deleted (strict prefix check).
        const home = realpathSync.native(homedir())
        if (workspace && workspace.startsWith(join(home, 'poo392-test-'))) {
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
