/**
 * poo261-project-facts experience-review orchestrator.
 *
 * Real Electron + production renderer modules (ChatPage + the project
 * files/facts surface). Fixture boundaries: window manager / IPC / login
 * state (see README; 配方照抄 poo196-project-context). The fixture store is
 * PROGRAMMABLE: the orchestrator reprograms assets, entries, capabilities,
 * latency, fault codes and the file-dialog queue per scenario. Every pc_*
 * call is logged with latency and outcome; console noise
 * (error/warn/i18next) is captured from the very first webContents.
 * Evidence: screenshots (1440x900) + capture receipts + runtime.json under
 * $POO261_FACTS_EVIDENCE_DIR.
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { encodeRpcErrorCodeInMessage, readRpcErrorCode } from '../../src/shared/rpc-error-bridge'
import type { PcAssetDto, PcCapabilitiesResponse } from '@polo-ai/shared/protocol'
import {
  ACCOUNT_ID,
  CURRENT_USER_ID,
  PRODUCT_SPACE_ID,
  PROJECT_ID,
  SESSION_FACTS,
  WORKSPACE_ID,
  initialAssets,
  initialCapabilities,
  initialEntries,
  sessionsById,
  type FixtureEntry,
} from './fixture-data'

const BUILD = process.env.POO261_FACTS_BUILD_DIR!
const OUT = process.env.POO261_FACTS_EVIDENCE_DIR!
const SOURCE_REF = process.env.POO261_FACTS_SOURCE_REF ?? 'unknown'

interface PcCallLog {
  method: string
  at: string
  ms: number
  outcome: 'ok' | 'fault' | 'error'
  summary: string
}

const result: {
  sourceRef: string
  electronVersion: string
  startedAt: string
  endedAt?: string
  viewport: { width: number; height: number }
  driverChannel: string
  scenarios: { name: string; ok: boolean; checks?: number; detail?: unknown }[]
  checks: { name: string; ok: boolean; detail?: unknown }[]
  consoleNoise: { errors: string[]; warnings: string[]; i18nWarnings: string[] }
  unknownApiCalls: string[]
  pcCalls: PcCallLog[]
  captures: unknown[]
  error?: string
  cleanupError?: string
} = {
  sourceRef: SOURCE_REF,
  electronVersion: process.versions.electron,
  startedAt: new Date().toISOString(),
  viewport: { width: 1440, height: 900 },
  driverChannel: 'BrowserWindow.executeJavaScript + webContents.sendInputEvent',
  scenarios: [],
  checks: [],
  consoleNoise: { errors: [], warnings: [], i18nWarnings: [] },
  unknownApiCalls: [],
  pcCalls: [],
  captures: [],
}

const steps: string[] = []
const mark = (label: string) => { steps.push(label); if (steps.length > 80) steps.shift() }

const check = (name: string, ok: boolean, detail?: unknown) => {
  result.checks.push({ name, ok, detail })
  if (!ok) console.error('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)?.slice(0, 300))
}

/* ── programmable fixture store ─────────────────────────────────────────── */

interface Fault { code: string; message?: string; once?: boolean }

const fixture = {
  assets: initialAssets(),
  entries: initialEntries(),
  capabilities: initialCapabilities() as PcCapabilitiesResponse,
  latencyMs: 40,
  faults: new Map<string, Fault>(),
  onceFired: new Set<string>(),
  downloadDir: join(BUILD, 'fixture-downloads'),
  /** POO-304 (PF-14): the fixture reference tab counter (evidence only). */
  areaTabSeq: 0,
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * POO-261 C8: the R1 admin wire still ALWAYS emits the frozen tag/pin keys
 * (v0.43.x strict-parses), so the store re-attaches the constants when it
 * SERVES a DTO. The stored fixtures themselves carry no tag/pin data.
 */
function servedAsset(asset: PcAssetDto): PcAssetDto {
  return { ...asset, tags: [], pinned: false, pinnedAt: null }
}

function resetFixture() {
  fixture.assets = initialAssets()
  fixture.entries = initialEntries()
  fixture.capabilities = initialCapabilities()
  fixture.faults.clear()
  fixture.onceFired.clear()
}

const nowIso = () => new Date().toISOString()
const in30d = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()

function codedError(code: string, message: string): Error {
  // Production parity: the trusted side answers with a coded failure. ipc
  // serialization drops the `code` property, so the code rides the MESSAGE
  // (rpc-error-bridge marker); the fixture preload strips Electron's
  // "Error invoking remote method…" prefix and re-carries it the same way
  // build-api.ts codedErrors does, and readRpcErrorCode decodes it.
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

async function handlePc(method: string, input: Record<string, unknown>): Promise<unknown> {
  const started = Date.now()
  const jitter = Math.floor(Math.random() * 12)
  await delay(fixture.latencyMs + jitter)
  const fault = fixture.faults.get(method)
  const faultArmed = fault && (!fault.once || !fixture.onceFired.has(method))
  if (fault && faultArmed) {
    fixture.onceFired.add(method)
    result.pcCalls.push({ method, at: nowIso(), ms: Date.now() - started, outcome: 'fault', summary: `${fault.code} ${summarize(input)}` })
    const error = codedError(fault.code, fault.message ?? `fixture fault ${fault.code}`)
    if (readRpcErrorCode(error) !== fault.code) {
      console.error(`fixture: coded error self-check failed for ${fault.code}`)
    }
    throw error
  }
  try {
    const output = computePc(method, input)
    result.pcCalls.push({ method, at: nowIso(), ms: Date.now() - started, outcome: 'ok', summary: summarize(input) })
    return output
  } catch (error) {
    result.pcCalls.push({ method, at: nowIso(), ms: Date.now() - started, outcome: 'error', summary: String(error) })
    throw error
  }
}

async function handlePm(method: string, input: Record<string, unknown>): Promise<unknown> {
  const started = Date.now()
  await delay(fixture.latencyMs)
  const record = (outcome: 'ok' | 'fault', summary: string) => {
    result.pcCalls.push({ method, at: nowIso(), ms: Date.now() - started, outcome, summary })
  }
  try {
    const output = computePm(method, input)
    record('ok', summarize(input))
    return output
  } catch (error) {
    result.pcCalls.push({ method, at: nowIso(), ms: Date.now() - started, outcome: 'error', summary: String(error) })
    throw error
  }
}

function computePm(method: string, input: Record<string, unknown>): unknown {
  switch (method) {
    case 'pmListCollaborationRoster':
      // D4: the all-role minimal roster (the header stack + panel read it).
      return {
        productSpaceId: PROJECT_ID,
        enterpriseName: 'Apollo 项目空间',
        viewerRole: 'manager',
        totalActiveMembers: 3,
        members: [
          { userId: CURRENT_USER_ID, displayName: '林奕', avatarUrl: null, role: 'manager', isSelf: true },
          { userId: 'u-chen-02', displayName: '陈晓', avatarUrl: null, role: 'member', isSelf: false },
          { userId: 'u-zhou-03', displayName: '周然', avatarUrl: null, role: 'member', isSelf: false },
        ],
        nextCursor: null,
      }
    case 'pmListProjectMembers':
      return {
        productSpaceId: PROJECT_ID,
        enterpriseName: 'Apollo 项目空间',
        viewerRole: 'manager',
        members: [
          { membershipId: 'mb-lin', userId: CURRENT_USER_ID, displayName: '林奕', role: 'manager' },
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
              id: PRODUCT_SPACE_ID, kind: 'enterprise', enterpriseId: 'ent-apollo-01',
              name: 'Apollo 项目空间', role: 'manager', accessMode: 'active',
              payer: { kind: 'enterprise', enterpriseId: 'ent-apollo-01' },
            },
          ],
        },
        enterpriseSummaries: [
          { productSpaceId: PRODUCT_SPACE_ID, enterpriseId: 'ent-apollo-01', enterpriseKind: 'organization' },
        ],
      }
    case 'pmListProjects':
      return {
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: 'ent-apollo-01',
        projects: [{
          id: PRODUCT_SPACE_ID,
          organizationEnterpriseId: 'ent-apollo-01',
          organizationProductSpaceId: PRODUCT_SPACE_ID,
          name: 'Apollo 项目空间',
          createdByAccountId: ACCOUNT_ID,
          createdAt: '2026-10-12T09:00:00+08:00',
          updatedAt: '2026-12-01T18:30:00+08:00',
          myRole: 'manager',
        }],
      }
    default:
      throw new Error(`unknown pm fixture method ${method}`)
  }
}

/* ── the pc fixture state machines ──────────────────────────────────────── */

function listAssets(input: Record<string, unknown>) {
  const view = (input.view as 'active' | 'trash') ?? 'active'
  const q = typeof input.q === 'string' ? input.q.toLowerCase() : null
  const factSource = typeof input.factSource === 'string' ? input.factSource : null
  const processing = typeof input.processing === 'string' ? input.processing : null
  const limit = typeof input.limit === 'number' ? input.limit : 50
  const cursor = typeof input.cursor === 'string' ? Number.parseInt(Buffer.from(input.cursor, 'base64').toString('utf8'), 10) : 0

  let pool = fixture.assets.filter((asset) => (view === 'trash' ? asset.status === 'trashed' : asset.status === 'active'))
  if (q) pool = pool.filter((asset) => asset.name.toLowerCase().includes(q))
  if (factSource === 'true') pool = pool.filter((asset) => asset.current.confirmedAt !== null)
  if (processing) pool = pool.filter((asset) => asset.current.processing === processing)
  pool = [...pool].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const page = pool.slice(cursor, cursor + limit)
  const nextCursor = cursor + limit < pool.length
    ? Buffer.from(String(cursor + limit)).toString('base64')
    : undefined
  return { assets: page.map(servedAsset), nextCursor, canManage: fixture.capabilities.canManage }
}

function findAsset(input: Record<string, unknown>): PcAssetDto {
  const asset = fixture.assets.find((candidate) => candidate.id === input.assetId)
  if (!asset) throw codedError('pc_not_found', `asset ${String(input.assetId)} not found`)
  return asset
}

function findEntry(entryId: unknown): FixtureEntry {
  const entry = fixture.entries.find((candidate) => candidate.id === entryId)
  if (!entry) throw codedError('pc_not_found', `entry ${String(entryId)} not found`)
  return entry
}

function entrySummaryOf(entry: FixtureEntry) {
  const { body: _body, history: _history, preTrashStatus: _preTrashStatus, ...summary } = entry
  return summary
}

/** D7: derived at read time — never a stored state. A warning already
 * acknowledged by a later edit (entry.updatedAt past the change moment)
 * disappears again. */
function sourceNoticeOf(entry: FixtureEntry): 'updated' | 'deleted' | null {
  const source = entry.source
  if (entry.status !== 'active' || source?.kind !== 'asset') return null
  const asset = fixture.assets.find((candidate) => candidate.id === source.assetId)
  if (!asset || asset.status !== 'active') return 'deleted'
  if (asset.current.version !== source.version) {
    if (Date.parse(entry.lastEditedAt) >= Date.parse(asset.current.createdAt)) return null
    return 'updated'
  }
  return null
}

function servedEntry(entry: FixtureEntry) {
  const { history: _history, preTrashStatus: _preTrashStatus, ...dto } = entry
  return { ...dto, sourceNotice: sourceNoticeOf(entry) }
}

function servedEntrySummary(entry: FixtureEntry) {
  return { ...entrySummaryOf(entry), sourceNotice: sourceNoticeOf(entry) }
}

function appendEntryHistory(entry: FixtureEntry, kind: 'create' | 'edit' | 'restore', restoredFromVersion: number | null = null) {
  entry.version += 1
  entry.history.push({
    version: entry.version,
    kind,
    title: entry.title,
    bodyPreview: entry.body.slice(0, 200),
    source: entry.source,
    restoredFromVersion,
    createdById: CURRENT_USER_ID,
    createdByName: '林奕',
    createdAt: nowIso(),
  })
}

function createFixtureEntry(input: { title: string; body: string; source: FixtureEntry['source'] }): FixtureEntry {
  const createdAt = nowIso()
  const entry: FixtureEntry = {
    id: `fe-gen-${fixture.entries.length + 1}-${Date.now().toString(36)}`,
    title: input.title,
    bodyPreview: input.body.slice(0, 200),
    source: input.source,
    sourceNotice: null,
    status: 'active',
    revision: 1,
    version: 1,
    body: input.body,
    createdById: CURRENT_USER_ID,
    createdByName: '林奕',
    createdAt,
    lastEditedById: CURRENT_USER_ID,
    lastEditedByName: '林奕',
    lastEditedAt: createdAt,
    archivedAt: null,
    archivedById: null,
    archivedByName: null,
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    deletedByName: null,
    preTrashStatus: 'active',
    history: [{
      version: 1,
      kind: 'create',
      title: input.title,
      bodyPreview: input.body.slice(0, 200),
      source: input.source,
      restoredFromVersion: null,
      createdById: CURRENT_USER_ID,
      createdByName: '林奕',
      createdAt,
    }],
  }
  fixture.entries.unshift(entry)
  return entry
}

/** Two-char shingle overlap scorer (the fixture's honest stand-in for the
 * semantic related-entries precheck): matches feed the distill card's
 * 「与 N 条已有事实相近」 badge and the entry editor's related box. */
function relatedFor(title: string, body: string, excludeEntryId?: string) {
  const needle = `${title} ${body}`.toLowerCase()
  const shingles = new Set<string>()
  for (let i = 0; i < needle.length - 1; i++) shingles.add(needle.slice(i, i + 2))
  const scored = fixture.entries
    .filter((entry) => entry.status === 'active' && entry.id !== excludeEntryId)
    .map((entry) => {
      const hay = `${entry.title} ${entry.body}`.toLowerCase()
      let hits = 0
      for (const shingle of shingles) {
        if (hay.includes(shingle)) hits += 1
      }
      return { entry, score: shingles.size > 0 ? hits / shingles.size : 0 }
    })
    .filter((candidate) => candidate.score > 0.04)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
  return scored.map((candidate) => ({
    entryId: candidate.entry.id,
    title: candidate.entry.title,
    snippet: candidate.entry.bodyPreview,
    score: Number(candidate.score.toFixed(4)),
  }))
}

function computePc(method: string, input: Record<string, unknown>): unknown {
  // Contract parity: with the feature disabled the polo-admin control plane
  // still answers the capabilities declaration (featureEnabled=false +
  // disabledReason — that IS the disabled face), while every other pc call is
  // rejected with pc_feature_disabled (the surface is closed).
  if (!fixture.capabilities.featureEnabled && method !== 'pcListCapabilities') {
    throw codedError('pc_feature_disabled', 'project file feature is disabled')
  }
  switch (method) {
    case 'pcListCapabilities':
      return clone(fixture.capabilities)
    case 'pcGetSummary':
      return {
        generatedAt: nowIso(),
        assetCount: fixture.assets.filter((asset) => asset.status === 'active').length,
        confirmedCount: fixture.assets.filter((asset) => asset.current.confirmedAt !== null).length,
        overview: 'Apollo 项目空间当前共享文件与事实集中在验收材料。',
        recent: [],
      }
    case 'pcListAssets':
      return listAssets(input)
    case 'pcGetAsset':
      return { asset: servedAsset(findAsset(input)) }
    case 'pcSetConfirmed': {
      // POO-261 D4: confirming is a member action — no capability gate here
      // (the fixture mirrors the admin's authoritative re-check).
      const asset = findAsset(input)
      const body = input.input as { expectedVersion: number; confirmed: boolean }
      if (body.expectedVersion !== asset.current.version) throw codedError('pc_revision_conflict', 'version moved')
      asset.current.confirmedAt = body.confirmed ? nowIso() : null
      asset.current.confirmedByUserId = body.confirmed ? CURRENT_USER_ID : null
      asset.revision += 1
      asset.updatedAt = nowIso()
      return { asset: servedAsset(asset) }
    }
    case 'pcTrashAsset': {
      const asset = findAsset(input)
      if (typeof input.expectedRevision === 'number' && input.expectedRevision !== asset.revision) {
        throw codedError('pc_revision_conflict', 'revision moved')
      }
      asset.status = 'trashed'
      asset.trashedAt = nowIso()
      asset.trashExpiresAt = in30d()
      asset.deletedById = CURRENT_USER_ID
      asset.revision += 1
      asset.updatedAt = nowIso()
      return { asset: servedAsset(asset) }
    }
    case 'pcRestoreAsset': {
      const asset = findAsset(input)
      const body = input.input as { expectedRevision: number }
      if (body.expectedRevision !== asset.revision) throw codedError('pc_revision_conflict', 'revision moved')
      asset.status = 'active'
      asset.trashedAt = null
      asset.trashExpiresAt = null
      asset.deletedById = null
      asset.revision += 1
      asset.updatedAt = nowIso()
      return { asset: servedAsset(asset) }
    }
    case 'pcDownloadAsset': {
      const asset = findAsset(input)
      const version = typeof input.version === 'number' ? input.version : asset.current.version
      mkdirSync(fixture.downloadDir, { recursive: true })
      const safeName = (String(input.targetPath).split('/').pop() ?? 'download.bin').replace(/[/\\:]+/g, '_')
      const savedPath = join(fixture.downloadDir, safeName)
      writeFileSync(savedPath, `POO-261 fixture bytes for ${asset.name} v${version}`)
      return { savedPath }
    }
    case 'pcGetPreviewUrl':
      throw codedError('pc_content_not_indexed', 'no preview for this mime')
    case 'pcReadAsset': {
      const asset = findAsset(input)
      return { kind: 'text', version: asset.current.version, content: `# ${asset.name}\n\nPOO-261 fixture 正文占位。`, truncated: false }
    }
    case 'pcSearchAssets':
      return { degraded: false, hits: [] }
    case 'pcRebuild':
    case 'pcIndexRetry':
      return { jobId: `job-${Date.now()}` }
    case 'pcUploadFile':
      throw codedError('pc_upload_failed', 'the facts harness does not exercise the upload path')
    /* ── POO-261 C2/C6: versions, facts, entry family, related, digest,
       fetch-to-local (the wires this harness is FOR) ───────────────────── */
    case 'pcListAssetVersions': {
      // PF-02 界面侧: the fixture derives per-version rows from the pool —
      // the real versions channel answers newest-first with resolved names.
      const asset = findAsset(input)
      const versions = Array.from({ length: asset.currentVersion }, (_, i) => {
        const version = asset.currentVersion - i
        const isCurrent = version === asset.current.version
        return {
          version,
          sizeBytes: isCurrent ? asset.current.sizeBytes : Math.max(1024, Math.round(asset.current.sizeBytes * (0.9 ** (asset.currentVersion - version)))),
          mime: asset.current.mime,
          createdAt: isCurrent ? asset.current.createdAt : asset.createdAt,
          createdById: asset.current.createdById,
          createdByName: asset.uploaderDisplayName,
          processing: isCurrent ? asset.current.processing : ('indexed' as const),
          confirmedAt: isCurrent ? asset.current.confirmedAt : null,
          confirmedByName: null,
        }
      })
      return { currentVersion: asset.currentVersion, versions }
    }
    case 'pcListFacts': {
      // D13: the unified facts page. Archived/trash list entries only; the
      // active view lists active entries plus fact-source FILES (current
      // version confirmed), entries first by recency, files by update time.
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
          const at = a.kind === 'entry' ? Date.parse((a.entry as { lastEditedAt: string }).lastEditedAt) : Date.parse((a.asset as PcAssetDto).updatedAt)
          const bt = b.kind === 'entry' ? Date.parse((b.entry as { lastEditedAt: string }).lastEditedAt) : Date.parse((b.asset as PcAssetDto).updatedAt)
          return bt - at
        })
      } else {
        const status = view === 'archived' ? 'archived' : 'trashed'
        for (const entry of fixture.entries) {
          if (entry.status !== status) continue
          if (q && !entry.title.toLowerCase().includes(q) && !entry.body.toLowerCase().includes(q)) continue
          items.push({ kind: 'entry', entry: servedEntrySummary(entry) })
        }
      }
      return { items: clone(items.slice(0, limit)) }
    }
    case 'pcCreateEntry': {
      // PF-10: the distill card and the entry editor both write through this
      // one wire — one call per confirmed suggestion (no batch endpoint).
      const body = input.input as { title: string; body: string; source: FixtureEntry['source'] }
      if (!body.title?.trim()) throw codedError('pc_validation_error', 'title required')
      if (!body.body?.trim()) throw codedError('pc_validation_error', 'body required')
      return { entry: servedEntry(createFixtureEntry(body)) }
    }
    case 'pcGetEntry':
      return { entry: servedEntry(findEntry(input.entryId)) }
    case 'pcUpdateEntry': {
      const entry = findEntry(input.entryId)
      const body = input.input as { expectedRevision: number; title: string; body: string; source: FixtureEntry['source'] }
      if (body.expectedRevision !== entry.revision) throw codedError('pc_revision_conflict', 'entry revision moved')
      if (entry.status !== 'active') throw codedError('pc_validation_error', 'entry not active')
      entry.title = body.title
      entry.body = body.body
      entry.bodyPreview = body.body.slice(0, 200)
      entry.source = body.source
      entry.revision += 1
      entry.lastEditedById = CURRENT_USER_ID
      entry.lastEditedByName = '林奕'
      entry.lastEditedAt = nowIso()
      appendEntryHistory(entry, 'edit')
      return { entry: servedEntry(entry) }
    }
    case 'pcDeleteEntry': {
      const entry = findEntry(input.entryId)
      const body = input.input as { expectedRevision: number }
      if (body.expectedRevision !== entry.revision) throw codedError('pc_revision_conflict', 'entry revision moved')
      entry.preTrashStatus = entry.status === 'archived' ? 'archived' : 'active'
      entry.status = 'trashed'
      entry.trashedAt = nowIso()
      entry.trashExpiresAt = in30d()
      entry.deletedById = CURRENT_USER_ID
      entry.deletedByName = '林奕'
      entry.revision += 1
      return { entry: servedEntry(entry) }
    }
    case 'pcListEntryVersions': {
      const entry = findEntry(input.entryId)
      return { currentVersion: entry.version, versions: clone([...entry.history].reverse()) }
    }
    case 'pcGetEntryVersion': {
      const entry = findEntry(input.entryId)
      const version = Number(input.version)
      const row = entry.history.find((candidate) => candidate.version === version)
      if (!row) throw codedError('pc_not_found', `entry version ${version} not found`)
      return { version: { ...clone(row), body: row.bodyPreview } }
    }
    case 'pcRestoreEntryVersion': {
      const entry = findEntry(input.entryId)
      const body = input.input as { expectedRevision: number; version: number }
      if (body.expectedRevision !== entry.revision) throw codedError('pc_revision_conflict', 'entry revision moved')
      if (entry.status !== 'active') throw codedError('pc_validation_error', 'entry not active')
      const row = entry.history.find((candidate) => candidate.version === body.version)
      if (!row) throw codedError('pc_not_found', `entry version ${body.version} not found`)
      entry.title = row.title
      entry.bodyPreview = row.bodyPreview
      entry.source = row.source
      entry.revision += 1
      entry.lastEditedAt = nowIso()
      appendEntryHistory(entry, 'restore', body.version)
      return { entry: servedEntry(entry) }
    }
    case 'pcArchiveEntry': {
      const entry = findEntry(input.entryId)
      const body = input.input as { expectedRevision: number }
      if (body.expectedRevision !== entry.revision) throw codedError('pc_revision_conflict', 'entry revision moved')
      if (entry.status !== 'active') throw codedError('pc_validation_error', 'entry not active')
      entry.status = 'archived'
      entry.archivedAt = nowIso()
      entry.archivedById = CURRENT_USER_ID
      entry.archivedByName = '林奕'
      entry.revision += 1
      return { entry: servedEntry(entry) }
    }
    case 'pcUnarchiveEntry': {
      const entry = findEntry(input.entryId)
      const body = input.input as { expectedRevision: number }
      if (body.expectedRevision !== entry.revision) throw codedError('pc_revision_conflict', 'entry revision moved')
      if (entry.status !== 'archived') throw codedError('pc_validation_error', 'entry not archived')
      entry.status = 'active'
      entry.archivedAt = null
      entry.archivedById = null
      entry.archivedByName = null
      entry.revision += 1
      return { entry: servedEntry(entry) }
    }
    case 'pcRestoreEntry': {
      const entry = findEntry(input.entryId)
      const body = input.input as { expectedRevision: number }
      if (body.expectedRevision !== entry.revision) throw codedError('pc_revision_conflict', 'entry revision moved')
      if (entry.status !== 'trashed') throw codedError('pc_validation_error', 'entry not trashed')
      entry.status = entry.preTrashStatus
      entry.trashedAt = null
      entry.trashExpiresAt = null
      entry.deletedById = null
      entry.deletedByName = null
      entry.revision += 1
      return { entry: servedEntry(entry) }
    }
    case 'pcRelatedEntries': {
      // PF-08: the save-time precheck (entry editor) and the distill card's
      // open-time badge ride the same wire. `pc_library_not_ready` and other
      // faults stay armable through setFault like every method.
      const body = input.input as { title?: string; body?: string; excludeEntryId?: string }
      const related = relatedFor(body.title ?? '', body.body ?? '', body.excludeEntryId)
      return { related }
    }
    case 'pcGetDigest': {
      const active = fixture.assets.filter((asset) => asset.status === 'active')
      const factFiles = active.filter((asset) => asset.current.confirmedAt !== null)
      const factCount = fixture.entries.filter((entry) => entry.status === 'active').length
      const ready = fixture.capabilities.library.status === 'ready'
      return {
        ready,
        fileCount: active.length,
        factFileCount: factFiles.length,
        factCount,
        overview: ready
          ? `项目文件（${active.length} 个，其中 ${factFiles.length} 个事实源）：最近更新集中在验收材料。`
          : '',
        fileNames: ready ? [] : active.slice(0, 100).map((asset) => asset.name),
        generatedAt: nowIso(),
      }
    }
    case 'pcFetchProjectFile': {
      // PF-13 (C6): the CURRENT version "lands" in the build dir (no real
      // download — the harness boundary). `reused` mirrors the registry hit.
      const asset = findAsset(input)
      mkdirSync(fixture.downloadDir, { recursive: true })
      const safeName = asset.name.replace(/[/\\:]+/g, '_')
      const savedPath = join(fixture.downloadDir, safeName)
      const reused = existsSync(savedPath)
      if (!reused) writeFileSync(savedPath, `POO-261 fixture bytes for ${asset.name} v${asset.current.version}`)
      return { path: savedPath, version: asset.current.version, name: asset.name, reused }
    }
    default:
      throw new Error(`fixture: unknown pc method ${method}`)
  }
}

/* ── fixture stub IPC ───────────────────────────────────────────────────── */

function registerFixtureIpc() {
  ipcMain.handle('fixture-pc', (_e, method: string, input: Record<string, unknown>) => handlePc(method, input ?? {}))
  ipcMain.handle('fixture-pm', (_e, method: string, input: Record<string, unknown>) => handlePm(method, input ?? {}))
  ipcMain.handle('fixture-stub', async (_e, name: string, args: unknown[]) => {
    switch (name) {
      case 'getSessionMessages': {
        const id = String(args?.[0] ?? '')
        const session = sessionsById[id]
        return session ? clone(session) : null
      }
      case 'getSessions':
        return clone([...Object.values(sessionsById)])
      case 'getSession':
        return null
      case 'readPreferences':
        return {}
      case 'writePreferences':
        return { ok: true }
      case 'getAutoCapitalisation':
      case 'getSpellCheck':
        return false
      case 'getSendMessageKey':
        return 'Enter'
      case 'getPendingPlanExecution':
        return null
      case 'getHomeDir':
        return BUILD
      case 'openFileDialog':
        return []
      case 'readFileBinary':
        return Buffer.alloc(4096, 0x61)
      case 'generateThumbnail':
        return null
      case 'cancelProcessing':
      case 'kbSetSessionCollections':
      case 'setAutoCapitalisation':
      case 'setSpellCheck':
      case 'setSendMessageKey':
      case 'sessionCommand':
        return { success: true }
      case 'kbListCollections':
        return []
      case 'adminPaymentHandoff':
        return { ok: false }
      case 'adminGetStatus':
        return {
          adminUrl: 'https://fixture-admin.polo.invalid',
          loggedIn: true,
          userId: 'fixture-admin-user',
          username: 'fixture-admin',
          displayName: 'Fixture Admin',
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
        return []
      case 'getLogoUrl':
        return ''
      case 'readWorkspaceImage':
        // 生产 IPC 对缺失文件答 null（icon-cache.ts 的静默回退依赖这一点）。
        return null
      case 'getUnreadSummary':
        return { total: 0 }
      case 'getWorkspaceSettings':
      case 'getProductSpaceContextStorage':
      case 'getTaskOutput':
      case 'creatorSkillGetSafetyStatus':
        return null
      case 'setRichToolDescriptions':
        return {}
      case 'getSystemTheme':
        return 'light'
      case 'getColorTheme':
      case 'getWorkspaceColorTheme':
        return 'default'
      case 'getAllWorkspaceThemes':
        return {}
      case 'loadPresetTheme':
        return null
      case 'loadPresetThemes':
        return []
      case 'getFilePath':
        return null
      case 'changeLanguage':
        return { ok: true }
      case 'showInFolder':
        return { ok: true }
      case 'productSpaceList':
        return []
      case 'myAppsList':
        return {
          contractVersion: 'poo205-contract-r1',
          productSpaceId: PRODUCT_SPACE_ID,
          apps: [],
        }
      default:
        return {}
    }
  })
  ipcMain.handle('fixture-browser-area', (_e, op: string, input: Record<string, unknown>) => {
    // POO-304 (PF-14): the reference-tab open wire — recorded like the pc*
    // calls so the orchestrator can assert the 「参考了」 click opens the
    // sidebar tab. The harness mounts no area surface, so the mirror answer
    // is the `opened` shape and nothing else happens (the reveal broadcast
    // below is emitted directly).
    if (op === 'openFile') {
      result.pcCalls.push({ method: 'browserArea.openFile', at: nowIso(), ms: 0, outcome: 'ok', summary: summarize(input) })
      fixture.areaTabSeq += 1
      return { status: 'opened', tabId: `fixture-ref-tab-${fixture.areaTabSeq}` }
    }
    return {}
  })
  ipcMain.handle('fixture-unknown-method', (_e, name: string) => {
    if (!result.unknownApiCalls.includes(name)) result.unknownApiCalls.push(name)
    return null
  })
  ipcMain.handle('fixture-unknown-call', () => ({}))
  ipcMain.handle('fixture-program', (_e, program: { op: string; args?: Record<string, unknown> }) => runProgram(program))
}

async function runProgram(program: { op: string; args?: Record<string, unknown> }): Promise<unknown> {
  const args = program.args ?? {}
  switch (program.op) {
    case 'setFault':
      if (args.fault) fixture.faults.set(String(args.method), args.fault as Fault)
      else fixture.faults.delete(String(args.method))
      return true
    case 'setLatency':
      fixture.latencyMs = Number(args.ms)
      return true
    case 'setCapabilities':
      fixture.capabilities = { ...clone(fixture.capabilities), ...(args.capabilities as object) }
      return true
    case 'resetFixture':
      resetFixture()
      return true
    case 'pcCallStats':
      return {
        capabilities: clone(fixture.capabilities),
        total: result.pcCalls.length,
        byMethod: result.pcCalls.reduce<Record<string, number>>((acc, call) => {
          acc[call.method] = (acc[call.method] ?? 0) + 1
          return acc
        }, {}),
        faults: result.pcCalls.filter((call) => call.outcome === 'fault').length,
      }
    default:
      throw new Error(`unknown program op ${program.op}`)
  }
}

const runProgramDirect = <T,>(program: { op: string; args?: Record<string, unknown> }): Promise<T> => runProgram(program) as Promise<T>

/* ── window / observation / capture ─────────────────────────────────────── */

let host: BrowserWindow

function observeWebContents(wc: Electron.WebContents) {
  const tag = () => {
    try {
      const url = wc.getURL()
      return url ? (url.split('/').pop() || url).split('?')[0] : `wc-${wc.id}`
    } catch {
      return `wc-${wc.id}`
    }
  }
  wc.on('console-message', (_e, level: number, message: string, line, sourceId) => {
    const entry = `[${tag()}] ${message} (${sourceId}:${line})`
    if (level >= 3) result.consoleNoise.errors.push(entry)
    else if (level === 2) {
      result.consoleNoise.warnings.push(entry)
      if (/i18next|missingKey|react-i18next/i.test(message)) result.consoleNoise.i18nWarnings.push(entry)
    }
  })
  wc.on('render-process-gone', (_e, d) => result.consoleNoise.errors.push(`[${tag()}] renderer gone: ${JSON.stringify(d)}`))
  // 与生产 window-manager 同判定的子帧导航守卫：夹具页面之外的一律拦下。
  wc.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return
    try {
      const parsed = new URL(details.url)
      if (parsed.protocol === 'file:') {
        const filePath = fileURLToPath(parsed)
        const harnessRoot = resolve(join(BUILD, 'pages'))
        if (filePath === join(harnessRoot, 'host.html') || filePath.startsWith(harnessRoot + sep)) return
      }
      if (details.url.startsWith('about:')) return
    } catch { /* 非 URL 落点一律拦下 */ }
    details.preventDefault()
  })
}

const js = async <T = unknown,>(expr: string): Promise<T> => {
  try {
    return await Promise.race([
      host.webContents.executeJavaScript(expr) as Promise<T>,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`executeJavaScript hang: ${expr.slice(0, 100)}`)), 15000)),
    ]) as Promise<T>
  } catch (error) {
    throw new Error(`js failed: ${String((error as Error)?.message ?? error).slice(0, 160)} :: expr=${expr.slice(0, 120)}`)
  }
}

/** Non-throwing until: resolves false on timeout (for fallback loops). */
async function probeUntil(probe: () => Promise<unknown> | unknown, ms = 15000, step = 80): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if (await probe()) return true
    } catch {
      // transient probe failure — keep polling
    }
    await delay(step)
  }
  return false
}

async function until(probe: () => Promise<unknown> | unknown, ms = 15000, step = 80) {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try {
      last = await probe()
      if (last) return last
    } catch (error) {
      last = error
    }
    await delay(step)
  }
  let forensic = ''
  try {
    forensic = await js<string>(`(() => {
      const tab = document.querySelector('[data-testid="pc-tabs"] [data-state="active"]')?.getAttribute('data-testid') ?? 'none'
      const lib = Boolean(document.querySelector('[data-testid="pc-library"]'))
      const kind = Array.from(document.querySelectorAll('[data-testid^="pc-kind-filter-"]')).find(b => b.getAttribute('aria-pressed') === 'true')?.getAttribute('data-testid') ?? 'none'
      const rows = document.querySelectorAll('[data-testid^="pc-asset-row-"]').length
      const factRows = document.querySelectorAll('[data-testid^="pc-fact-row-"]').length
      const detail = document.querySelector('[data-testid="pc-fact-detail"], [data-testid="pc-fact-detail-create"], [data-testid="pc-entry-editor"]')
      const err = document.querySelector('[data-testid="pc-error"], [data-testid="pc-facts-error"], [data-testid="pc-entry-error"]')?.textContent ?? ''
      const toastRegion = document.querySelector('[data-sonner-toaster]')
      const toast = (toastRegion ? (toastRegion.innerText ?? '') : '').slice(0, 50)
      const distill = Boolean(document.querySelector('[data-testid="pc-distill-card"]'))
      const refs = Boolean(document.querySelector('[data-testid="pc-refs-row"]'))
      const related = document.querySelector('[data-testid="pc-related-box"]')?.getAttribute('data-state') ?? 'absent'
      return \`tab=\${tab} lib=\${lib} kind=\${kind} rows=\${rows} factRows=\${factRows} detail=\${Boolean(detail)} err=\${err} toast=\${JSON.stringify(toast)} distill=\${distill} refs=\${refs} related=\${related}\`
    })()`)
  } catch (e) {
    forensic = `forensic failed: ${String(e).slice(0, 80)}`
  }
  throw new Error(`timeout waiting (last=${String(last).slice(0, 140)}; state: ${forensic})`)
}

async function capture(name: string, extra?: Record<string, unknown>) {
  host.show()
  host.focus()
  await delay(280)
  const viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  const image = await host.capturePage()
  const raw = image.toPNG()
  const path = join(OUT, `${name}.png`)
  writeFileSync(path, raw)
  const receipt = {
    schema_version: 1,
    captured_at: new Date().toISOString(),
    url: host.webContents.getURL(),
    scene: { object: `poo261-project-facts ${name}`, source_ref: SOURCE_REF, viewport, ...(extra ?? {}) },
    image: {
      sha256: createHash('sha256').update(raw).digest('hex'),
      width: image.getSize().width,
      height: image.getSize().height,
      device_scale_factor: image.getSize().width / viewport[0],
      full_page: false,
    },
    native_capture: { method: 'BrowserWindow.capturePage' },
  }
  writeFileSync(path.replace(/\.png$/, '.capture.json'), JSON.stringify(receipt, null, 2))
  result.captures.push({ name, path, receipt: path.replace(/\.png$/, '.capture.json') })
}

/* ── helper probes ──────────────────────────────────────────────────────── */

const T = {
  tabs: '[data-testid="pc-tabs"]',
  // POO-221 D2 desktop form: 文件/事实 ride the header's ViewButtons (the
  // Radix tab strip is the COMPACT selector only).
  viewButtons: '[data-testid="pc-view-buttons"]',
  tabMessages: '[data-testid="pc-tab-messages"]',
  tabFiles: '[data-testid="pc-tab-files"]',
  tabFacts: '[data-testid="pc-tab-facts"]',
  library: '[data-testid="pc-library"]',
  // POO-328: the facts pane is gone — the merged library's list is pc-list
  // and its trash facts page keeps pc-facts-list.
  list: '[data-testid="pc-list"]',
  factsList: '[data-testid="pc-facts-list"]',
  factsNew: '[data-testid="pc-facts-new"]',
  // POO-328 D13: the merged library's type filter (替代 pc-facts-kind-*) —
  // 全部 / 文件 / 事实. POO-368 rule 07: the 事实源文件 chip is retired — the
  // second-level 「仅看事实源」 toggle (pc-filter-factsonly) owns that wire.
  kindOf: (kind: string) => `[data-testid="pc-kind-filter-${kind}"]`,
  factSourceOnly: '[data-testid="pc-filter-factsonly"]',
  factViewArchived: '[data-testid="pc-facts-view-archived"]',
  trashKindFiles: '[data-testid="pc-trash-kind-files"]',
  trashKindFacts: '[data-testid="pc-trash-kind-facts"]',
  factRowOf: (kind: string, id: string) => `[data-testid="pc-fact-row-${kind}-${id}"]`,
  factMenuOf: (id: string) => `[data-testid="pc-fact-menu-${id}"]`,
  factDetail: '[data-testid="pc-fact-detail"]',
  factDetailTitle: '[data-testid="pc-fact-detail-title"]',
  factDetailBody: '[data-testid="pc-fact-detail-body"]',
  factDetailMarkedBy: '[data-testid="pc-fact-detail-markedby"]',
  factDetailClose: '[data-testid="pc-fact-detail-close"]',
  entryEditor: '[data-testid="pc-entry-editor"]',
  entryTitleInput: '[data-testid="pc-entry-title-input"]',
  entryBodyInput: '[data-testid="pc-entry-body-input"]',
  entrySave: '[data-testid="pc-entry-save"]',
  entryCancel: '[data-testid="pc-entry-cancel"]',
  relatedBox: '[data-testid="pc-related-box"]',
  relatedTitle: '[data-testid="pc-related-title"]',
  relatedFailed: '[data-testid="pc-related-failed"]',
  relatedEmpty: '[data-testid="pc-related-empty"]',
  relatedList: '[data-testid="pc-related-list"]',
  sourceNoticeIcon: '[data-testid="pc-source-notice-icon"]',
  uploadButton: '[data-testid="pc-upload-button"]',
  trashButtonOf: '[data-testid="pc-trash-button"]',
  search: '[data-testid="pc-search"]',
  bookmarkOf: (assetId: string) => `[data-testid="pc-asset-bookmark-${assetId}"]`,
  rowMenu: (assetId: string) => `[data-testid="pc-asset-menu-${assetId}"]`,
  rowAction: (assetId: string, action: string) => `[data-testid="pc-asset-action-${action}-${assetId}"]`,
  versionsOverlay: '[data-testid="pc-versions-overlay"]',
  versionsPopover: '[data-testid="pc-versions-popover"]',
  versionsHint: '[data-testid="pc-versions-hint"]',
  versionsList: '[data-testid="pc-versions-list"]',
  versionsRowOf: (version: number) => `[data-testid="pc-versions-row-${version}"]`,
  versionsDownloadOf: (version: number) => `[data-testid="pc-versions-download-${version}"]`,
  versionsClose: '[data-testid="pc-versions-close"]',
  distillCard: '[data-testid="pc-distill-card"]',
  distillConfirm: '[data-testid="pc-distill-confirm"]',
  distillSelectionCount: '[data-testid="pc-distill-selection-count"]',
  distillEntryCheckOf: (id: string) => `[data-testid="pc-distill-entry-check-${id}"]`,
  distillRelatedBadgeOf: (id: string) => `[data-testid="pc-distill-related-badge-${id}"]`,
  refsRow: '[data-testid="pc-refs-row"]',
  refsToggle: '[data-testid="pc-refs-toggle"]',
  refsList: '[data-testid="pc-refs-list"]',
  refsItemOf: (kind: string, id: string) => `[data-testid="pc-refs-item-${kind}-${id}"]`,
}

const pressEscape = async () => {
  host.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' } as unknown as Electron.KeyboardInputEvent)
  host.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' } as unknown as Electron.KeyboardInputEvent)
  await delay(350)
}

const clickTab = async (testId: string) => {
  // POO-221 D2 desktop form: aria-pressed carries the state; clicking the
  // ACTIVE one returns to messages. Radix strip = compact fallback. Any
  // other selector is a plain click.
  if (!testId.includes('pc-tab-')) {
    await js<boolean>(`window.__poo261.click('${testId}')`)
    await delay(250)
    return
  }
  // POO-328 D1: ONE view button (文件) — clicking the active one returns to
  // messages. Radix strip = compact fallback (消息/文件).
  const pressedOf = (tab: 'files') => js<string>(`document.querySelector('[data-testid="pc-tab-${tab}"]')?.getAttribute('aria-pressed') ?? 'missing'`)
  const tabId = testId.replace('[data-testid="', '').replace('"]', '')
  const short = tabId.replace('pc-tab-', '')
  if (short === 'messages') {
    const filesPressed = await pressedOf('files')
    if (filesPressed !== 'true') return
    await js<boolean>(`window.__poo261.click('${T.tabFiles}')`)
    const back = await probeUntil(async () => (await pressedOf('files')) === 'false', 3000)
    if (!back) throw new Error('view buttons never returned to messages')
    mark('tab=messages')
    return
  }
  const shortId = short as 'files'
  if (await pressedOf(shortId) === 'true') { mark(`tab=${short}/already`); return }
  for (const mode of ['pointer', 'key', 'click']) {
    if (mode === 'key') await js<boolean>(`window.__poo261.pressEnterOn('${testId}')`)
    else if (mode === 'click') await js<boolean>(`(() => { const el = document.querySelector('${testId}'); if (!el) return false; el.click(); return true })()`)
    else await js<boolean>(`window.__poo261.click('${testId}')`)
    const pressed = await probeUntil(() => js<boolean>(`document.querySelector('${testId}')?.getAttribute('aria-pressed') === 'true'`), 1500)
    if (pressed) { mark(`tab=${short}/${mode}`); return }
  }
  const activeSel = `document.querySelector('[data-testid="pc-tabs"] [data-state="active"]')?.getAttribute('data-testid') === '${tabId}'`
  for (const mode of ['key', 'pointer']) {
    if (mode === 'key') await js<boolean>(`window.__poo261.pressEnterOn('${testId}')`)
    else await js<boolean>(`window.__poo261.click('${testId}')`)
    const retried = await probeUntil(() => js<boolean>(activeSel), 1500)
    if (retried) { mark(`tab=${short}/strip-${mode}`); return }
  }
  throw new Error(`tab ${tabId} never activated`)
}

/** POO-221 D2: the project surface is present in EITHER form. */
const projectSurfaceReady = () => js<boolean>(`window.__poo261.q('${T.viewButtons}') || window.__poo261.q('${T.tabs}')`)

/**
 * Opens a row's action menu (Radix: Enter-on-focus is the production keyboard
 * path; synthetic pointer and .click() as fallbacks).
 */
const openRowMenu = async (assetId: string, action: string): Promise<boolean> => {
  for (const mode of ['key', 'pointer', 'click', 'key']) {
    if (mode === 'key') {
      await js<boolean>(`window.__poo261.pressEnterOn('${T.rowMenu(assetId)}')`)
    } else if (mode === 'pointer') {
      await js<boolean>(`window.__poo261.click('${T.rowMenu(assetId)}')`)
    } else {
      await js<boolean>(`(() => { const el = document.querySelector('${T.rowMenu(assetId)}'); if (!el) return false; el.click(); return true })()`)
    }
    const opened = await probeUntil(() => js<boolean>(`window.__poo261.q('${T.rowAction(assetId, action)}')`), 3000)
    if (opened) { mark(`menu-open=${assetId}/${mode}`); return true }
    await pressEscape()
    await delay(150)
  }
  return false
}

const clickMenuAction = async (assetId: string, action: string) => {
  const opened = await openRowMenu(assetId, action)
  if (!opened) throw new Error(`row menu never opened for ${assetId}/${action}`)
  // Radix MenuItem selection: focus + Enter is the production keyboard path.
  const itemFocused = await js<boolean>(`window.__poo261.pressEnterOn('${T.rowAction(assetId, action)}')`)
  if (!itemFocused) throw new Error(`menu item missing for ${assetId}/${action}`)
  mark(`menu=${assetId}/${action} itemEnter=true`)
  await delay(250)
}

const toastText = () => js<string>('window.__poo261.toastText()')
// The key rides JSON.stringify, not a quoted literal: the i18n coverage lint
// treats quoted call shapes as static keys, and this stays genuinely dynamic.
const i18nText = (key: string, opts?: Record<string, unknown>) => js<string>(`String(window.__poo261.t(${JSON.stringify(key)}, ${JSON.stringify(opts ?? {})}))`)

const pcMethodCount = (method: string) => result.pcCalls.filter((call) => call.method === method && call.outcome === 'ok').length

/** Real mouse move onto an element's center (Radix Tooltip's hover source). */
const hoverElement = async (selector: string) => {
  const point = await js<[number, number]>(`(() => {
    const el = document.querySelector('${selector}')
    if (!el) return null
    const rect = el.getBoundingClientRect()
    return [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)]
  })()`)
  if (!point) return false
  for (const step of [0, 1, 2]) {
    host.webContents.sendInputEvent({
      type: 'mouseMove',
      x: point[0] - (2 - step) * 2,
      y: point[1] + (2 - step),
    } as unknown as Electron.MouseInputEvent)
    await delay(60)
  }
  host.webContents.sendInputEvent({ type: 'mouseMove', x: point[0], y: point[1] } as unknown as Electron.MouseInputEvent)
  await delay(400)
  return true
}

/* ── scenarios ──────────────────────────────────────────────────────────── */

async function scenarioSmoke() {
  await until(() => js<boolean>('Boolean(window.__poo261 && window.__poo261.ready)'), 20000)
  const viewport = await js<[number, number]>('[window.innerWidth, window.innerHeight]')
  check('[S0] 宿主页就绪', true, { viewport })
  // 内容区高度受 macOS 屏幕工作区约束（标题栏/菜单占用），只钉宽度与下限。
  check('[S0] 窗口视口 1440 宽（高度受屏幕工作区约束 ≥800）', viewport[0] === 1440 && viewport[1] >= 800, viewport)
  check('[S0] electronAPI.pc 桥可达', await js<boolean>('typeof window.electronAPI.pcListCapabilities === "function"'))
  // POO-261 C2/C6 parity (红线③): the C2/C6 channels exist on the bridge.
  check('[S0] C2/C6 新通道全数暴露', await js<boolean>(`['pcListAssetVersions','pcListFacts','pcCreateEntry','pcUpdateEntry','pcDeleteEntry','pcListEntryVersions','pcGetEntryVersion','pcRestoreEntryVersion','pcArchiveEntry','pcUnarchiveEntry','pcRestoreEntry','pcRelatedEntries','pcGetDigest','pcFetchProjectFile'].every(m => typeof window.electronAPI[m] === 'function')`))
  check('[S0] 挂载面所需 electronAPI 方法齐备', await js<boolean>(`['getSessionMessages','getSessions','readPreferences','getHomeDir','getWindowFocusState','onWindowFocusChange','getSendMessageKey','getPendingPlanExecution'].every(m => typeof window.electronAPI[m] === 'function')`))
  // The project session mounts the project surface (fixture session carries
  // projectId — the POO-205 project-surface gate). POO-328 D1 desktop form:
  // ONE 文件 icon rides the header's ViewButtons.
  await until(projectSurfaceReady, 15000)
  const viewButtonCount = await js<number>(`window.__poo261.count('${T.viewButtons} button')`)
  const stripTabCount = await js<number>(`window.__poo261.count('${T.tabs} [role="tab"]')`)
  const factsIconCount = await js<number>(`window.__poo261.count('${T.tabFacts}')`)
  check('[S0] 项目会话视图面挂载（桌面=单个文件图标，事实图标已并入）', viewButtonCount === 1 || stripTabCount === 2, { viewButtonCount, stripTabCount, factsIconCount })
  check('[S0] 头部无事实图标（POO-328 D1）', factsIconCount === 0, { factsIconCount })
  await capture('s0-smoke-facts-messages')
}

/** PF-18 前半（POO-328 迁移）: 顶栏只有「文件」一个图标；消息↔文件切换。 */
async function scenarioViewButtons() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.library}')`), 10000)
  await until(async () => (await js<number>(`window.__poo261.count('[data-testid^="pc-asset-row-"]')`)) >= 5, 10000)
  const filesPressed = await js<string>(`document.querySelector('${T.tabFiles}')?.getAttribute('aria-pressed') ?? 'missing'`)
  check('[PF-18a] 文件分区打开且顶栏文件按钮按压态', filesPressed === 'true', { filesPressed })
  // POO-328 D1: no second icon — the facts icon is gone from the header.
  const factsIconOnFiles = await js<number>(`window.__poo261.count('${T.tabFacts}')`)
  check('[PF-18a] 头部只有文件一个视图图标（无事实图标）', factsIconOnFiles === 0, { factsIconOnFiles })
  // The merged library shows the type filter row (全部 default).
  const kindSelected = await js<string>(`Array.from(document.querySelectorAll('[data-testid^="pc-kind-filter-"]')).find(b => b.getAttribute('aria-pressed') === 'true')?.getAttribute('data-testid') ?? 'none'`)
  check('[PF-18a] 合并库筛选条默认「全部」', kindSelected === 'pc-kind-filter-all', { kindSelected })
  await capture('pf18-files-view')

  // The draft must be typed on the VISIBLE messages tab first.
  await clickTab(T.tabMessages)
  await delay(150)
  await js<boolean>(`window.__poo261.typeInto('[data-tutorial="chat-input"]', '分区切换草稿')`)
  await delay(150)
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.library}')`), 10000)
  check('[PF-18a] 文件分区再次打开出现合并库', await js<boolean>(`window.__poo261.q('${T.library}')`))
  await capture('pf18-facts-view')

  await clickTab(T.tabMessages)
  await delay(200)
  const inputAfterLoop = await js<string>('window.__poo261.inputValue()')
  check('[PF-18a] 分区开↔关↔再开后 ChatDisplay 保持挂载（草稿未丢）', inputAfterLoop.includes('分区切换草稿'), { inputAfterLoop })
  await js<boolean>(`(() => { const el = document.querySelector('[data-tutorial="chat-input"]'); el.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, ''); return true })()`)
}

/** PF-18（POO-328 迁移）: 类型筛选 + 已归档开关 + 回收站「文件 | 事实」切换 + 点条目右侧详情。 */
async function scenarioFactsSegments() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.list}')`), 10000)

  // 全部（默认）：混排 = 活跃文件行（5，旧规格已回收）+ 条目行（4）——合并页
  // 的文件一律是文件行样式。
  const allEntries = await js<number>(`window.__poo261.count('[data-testid^="pc-fact-row-entry-"]')`)
  const allAssets = await js<number>(`window.__poo261.count('[data-testid^="pc-asset-row-"]')`)
  check('[PF-18] 全部类型=文件行+条目行混排', allEntries === 4 && allAssets === 5, { allEntries, allAssets })
  await capture('pf18-kind-entries')

  // 事实类型：只剩条目行。
  await js<boolean>(`window.__poo261.click('${T.kindOf('facts')}')`)
  await delay(500)
  const factsKindEntries = await js<number>(`window.__poo261.count('[data-testid^="pc-fact-row-entry-"]')`)
  const factsKindAssets = await js<number>(`window.__poo261.count('[data-testid^="pc-asset-row-"]')`)
  check('[PF-18] 事实类型只留条目行', factsKindEntries === 4 && factsKindAssets === 0, { factsKindEntries, factsKindAssets })
  await capture('pf18-kind-facts')

  // 「仅看事实源」开关：只剩被标记的文件（POO-368 规则 07——事实视图下开关
  // 隐藏，先回「全部」再开）。
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
  await js<boolean>(`window.__poo261.click('${T.factSourceOnly}')`)
  await delay(500)
  const factSourceEntries = await js<number>(`window.__poo261.count('[data-testid^="pc-fact-row-entry-"]')`)
  const factSourceAssets = await js<number>(`window.__poo261.count('[data-testid^="pc-asset-row-"]')`)
  check('[PF-18] 仅看事实源只留已标记文件', factSourceEntries === 0 && factSourceAssets === 1, { factSourceEntries, factSourceAssets })
  await capture('pf18-factsonly')

  // 回到全部；状态筛选三 chip 在（无「全部」chip）。
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
  const statusChips = await js<number>(`window.__poo261.count('[data-testid^="pc-status-filter-"]')`)
  const statusAllChip = await js<number>(`window.__poo261.count('[data-testid="pc-status-filter-all"]')`)
  check('[PF-18] 状态筛选三 chip 且无「全部」chip', statusChips === 3 && statusAllChip === 0, { statusChips, statusAllChip })

  // 已归档开关（右端）：只有已归档条目，类型与状态筛选隐藏。
  await js<boolean>(`window.__poo261.click('${T.factViewArchived}')`)
  await delay(600)
  const archivedEntries = await js<number>(`window.__poo261.count('[data-testid="pc-fact-row-entry-fe-archived-note"]')`)
  const archivedKinds = await js<number>(`window.__poo261.count('${T.kindOf('all')}')`)
  const archivedStatus = await js<number>(`window.__poo261.count('[data-testid^="pc-status-filter-"]')`)
  check('[PF-18] 已归档视图只有归档条目且类型/状态筛选隐藏', archivedEntries === 1 && archivedKinds === 0 && archivedStatus === 0, { archivedEntries, archivedKinds, archivedStatus })
  await capture('pf18-view-archived')

  // 关掉开关回默认列表。
  await js<boolean>(`window.__poo261.click('${T.factViewArchived}')`)
  await delay(500)
  await until(() => js<boolean>(`window.__poo261.q('${T.factRowOf('entry', 'fe-conclusion')}')`), 8000)

  // 回收站：工具栏单入口 → 「文件 | 事实」切换（默认文件）。
  await js<boolean>(`window.__poo261.click('${T.trashButtonOf}')`)
  await until(() => js<boolean>(`window.__poo261.q('[data-testid="pc-library-trash"]')`), 8000)
  const filesKindPressed = await js<string>(`document.querySelector('${T.trashKindFiles}')?.getAttribute('aria-pressed') ?? 'missing'`)
  check('[PF-18] 回收站默认在「文件」页', filesKindPressed === 'true', { filesKindPressed })
  await js<boolean>(`window.__poo261.click('${T.trashKindFacts}')`)
  await until(() => js<boolean>(`window.__poo261.q('${T.factsList}')`), 8000)
  const trashedEntries = await js<number>(`window.__poo261.count('[data-testid="pc-fact-row-entry-fe-trashed-note"]')`)
  check('[PF-18] 回收站「事实」页只有回收站条目', trashedEntries === 1, { trashedEntries })
  await capture('pf18-view-trash')

  // 页内「← 返回」回到列表 → 点条目 → 右侧详情（宽窗口 detail column）。
  await js<boolean>(`window.__poo261.click('[data-testid="pc-facts-trash-back"]')`)
  await until(() => js<boolean>(`window.__poo261.q('${T.list}')`), 8000)
  await js<boolean>(`window.__poo261.click('${T.factRowOf('entry', 'fe-conclusion')}')`)
  await until(() => js<boolean>(`window.__poo261.q('${T.factDetail}')`), 8000)
  const detailKind = await js<string>(`document.querySelector('${T.factDetail}')?.getAttribute('data-detail-kind')`)
  const detailTitle = (await js<string>(`document.querySelector('${T.factDetailTitle}')?.textContent ?? ''`)).trim()
  check('[PF-18] 点条目右侧出现详情（标题命中）', detailKind === 'entry' && detailTitle.includes('周会对齐的三条结论'), { detailKind, detailTitle })
  // 正文由 pcGetEntry 异步补齐——等它落到详情面板再断言。
  await until(async () => (await js<string>(`document.querySelector('${T.factDetailBody}')?.textContent ?? ''`)).includes('事实沉淀改条目模型'), 8000)
  const detailBody = (await js<string>(`document.querySelector('${T.factDetailBody}')?.textContent ?? ''`)).trim()
  check('[PF-18] 详情呈现条目正文', detailBody.includes('事实沉淀改条目模型'), { detailBody: detailBody.slice(0, 60) })
  await capture('pf18-entry-detail')

  // 关闭详情回到列表。
  await js<boolean>(`window.__poo261.click('${T.factDetailClose}')`)
  await delay(300)
  check('[PF-18] 关闭后详情收起', !(await js<boolean>(`window.__poo261.q('${T.factDetail}')`)))
}

/** PF-01/05/17: 文件行副行来源、行尾书签 wire、无「已就绪」徽标、仅存储悬停。 */
async function scenarioFileRows() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.library}')`), 8000)
  // POO-328: the merged page persists its type filter across scenarios —
  // force 全部 before any row-count expectation.
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
  await until(async () => (await js<number>(`window.__poo261.count('${T.library} [data-testid^="pc-asset-row-"]')`)) >= 5, 10000)

  // 副行来源（PF-01/05）。
  const sublineOf = (id: string) => js<string>(`Array.from(document.querySelectorAll('[data-testid="pc-asset-row-${id}"] span')).map(el => el.textContent.trim()).join('|')`)
  const sessionSubline = await sublineOf('as-facts-meeting')
  const fileSubline = await sublineOf('as-facts-req')
  check('[PF-01] 会话共享行副行=「来自对话《第 44 周周会》」', sessionSubline.includes('来自对话《第 44 周周会》'), { sessionSubline })
  check('[PF-01] 文件上传行副行=「成员上传」', fileSubline.includes('成员上传'), { fileSubline })

  // 无「已就绪」徽标（PF-17 的反面）：indexed 行零状态徽标。
  const readyBadgeCount = await js<number>(`window.__poo261.count('[data-testid="pc-asset-row-as-facts-req"] [data-testid^="pc-asset-status-"]')`)
  check('[PF-17] indexed 行无状态徽标', readyBadgeCount === 0, { readyBadgeCount })

  // 仅存储徽标 + 悬停说明（title 承载，PF-17）。
  const storeOnlyCopy = (await i18nText('projectContext.row.storeOnly')).trim()
  const storeOnlyHint = (await i18nText('projectContext.row.storeOnlyHint')).trim()
  const storeBadge = (await js<string>(`document.querySelector('[data-testid="pc-asset-row-as-facts-brand"] [data-testid^="pc-asset-status-"]')?.textContent ?? ''`)).trim()
  const storeTitle = await js<string>(`document.querySelector('[data-testid="pc-asset-row-as-facts-brand"] [data-testid^="pc-asset-status-"]')?.getAttribute('title') ?? ''`)
  check('[PF-17] 仅存储徽标文案与悬停说明', storeBadge === storeOnlyCopy && storeTitle === storeOnlyHint
    && !(storeOnlyHint.includes('索引') || storeOnlyHint.includes('检索')), { storeBadge, storeTitle })

  // 行尾书签 wire（PF-17/05）：点击写 pcSetConfirmed，行 data-confirmed 翻转。
  const rowConfirmedAttr = (assetId: string) => js<string>(`document.querySelector('[data-testid="pc-asset-row-${assetId}"]')?.getAttribute('data-confirmed')`)
  await until(async () => (await rowConfirmedAttr('as-facts-design')) === 'false', 8000)
  const confirmCallsBefore = pcMethodCount('pcSetConfirmed')
  await js<boolean>(`window.__poo261.click('${T.bookmarkOf('as-facts-design')}')`)
  await until(async () => (await rowConfirmedAttr('as-facts-design')) === 'true', 8000)
  check('[PF-17] 书签点击走 pcSetConfirmed wire', pcMethodCount('pcSetConfirmed') === confirmCallsBefore + 1, { before: confirmCallsBefore, after: pcMethodCount('pcSetConfirmed') })
  const confirmedToastCopy = (await i18nText('projectContext.toast.confirmedSet')).trim()
  check('[PF-17] 书签标记 toast=「已设为事实源」', (await toastText()).includes(confirmedToastCopy), { toastNow: (await toastText()).slice(0, 120) })
  await capture('pf17-bookmark-marked')

  // 书签复位（fixture 回到基线：该文件不进事实源分组），PF-17 序列再重标。
  await js<boolean>(`window.__poo261.click('${T.bookmarkOf('as-facts-design')}')`)
  await until(async () => (await rowConfirmedAttr('as-facts-design')) === 'false', 8000)

  // ── PF-17 重写（POO-368 规则 07）: 「仅看事实源」开关替代事实源文件 chip。──
  // 夹具基线唯一确认文件是 as-facts-req。进页面不勾选时混排含条目；
  // 开「仅看事实源」只剩 as-facts-req；书签标记 as-facts-design 后变 2 行，
  // 复位后回 1 行（关=回原 kind，此处原 kind=全部）。
  await until(async () => (await js<number>(`window.__poo261.count('[data-testid^="pc-fact-row-entry-"]')`)) >= 1, 8000)
  const mixedEntries = await js<number>(`window.__poo261.count('[data-testid^="pc-fact-row-entry-"]')`)
  check('[PF-17] 进页面不勾选时混排含事实条目', mixedEntries >= 1, { mixedEntries })

  await js<boolean>(`window.__poo261.click('${T.factSourceOnly}')`)
  await delay(600)
  const factSourceRows = await js<number>(`window.__poo261.count('${T.library} [data-testid^="pc-asset-row-"]')`)
  const factSourceFactRows = await js<number>(`window.__poo261.count('${T.library} [data-testid^="pc-fact-row-"]')`)
  check('[PF-17] 仅看事实源只留 as-facts-req', factSourceRows === 1 && factSourceFactRows === 0
    && Boolean(await js<boolean>(`window.__poo261.q('[data-testid="pc-asset-row-as-facts-req"]')`)), { factSourceRows, factSourceFactRows })
  await capture('pf17-factsonly')

  // 回「全部」标记第二个文件，再开开关看 2 行。
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(500)
  await until(async () => (await rowConfirmedAttr('as-facts-design')) === 'false', 8000)
  await js<boolean>(`window.__poo261.click('${T.bookmarkOf('as-facts-design')}')`)
  await until(async () => (await rowConfirmedAttr('as-facts-design')) === 'true', 8000)
  await js<boolean>(`window.__poo261.click('${T.factSourceOnly}')`)
  await delay(600)
  const factSourceRowsAfterMark = await js<number>(`window.__poo261.count('${T.library} [data-testid^="pc-asset-row-"]')`)
  check('[PF-17] 标记第二个文件后仅看事实源=2 行', factSourceRowsAfterMark === 2, { factSourceRowsAfterMark })
  await capture('pf17-factsonly-two-rows')

  // 书签复位（fixture 回到基线），开关复位后回 1 行。
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
  await js<boolean>(`window.__poo261.click('${T.bookmarkOf('as-facts-design')}')`)
  await until(async () => (await rowConfirmedAttr('as-facts-design')) === 'false', 8000)
  await js<boolean>(`window.__poo261.click('${T.factSourceOnly}')`)
  await delay(600)
  const factSourceRowsAfterReset = await js<number>(`window.__poo261.count('${T.library} [data-testid^="pc-asset-row-"]')`)
  check('[PF-17] 复位后仅看事实源回 1 行', factSourceRowsAfterReset === 1, { factSourceRowsAfterReset })
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
}

/** PF-02 界面侧: 版本记录浮层（倒序列表 + 下载按钮 + 回退说明）。 */
async function scenarioVersionsPopover() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.library}')`), 8000)
  // POO-328: the merged page persists its type filter across scenarios —
  // force 全部 before any row-count expectation.
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
  await clickMenuAction('as-facts-req', 'versions')
  await until(() => js<boolean>(`window.__poo261.q('${T.versionsPopover}')`), 8000)
  const titleCopy = (await i18nText('projectContext.versions.title')).trim()
  const popoverTitle = (await js<string>(`document.querySelector('${T.versionsPopover} h3')?.textContent ?? ''`)).trim()
  check('[PF-02] 版本记录浮层打开（标题=版本记录）', popoverTitle.includes(titleCopy), { popoverTitle, titleCopy })

  // 倒序：首行=当前版本 v3（currentVersion=3），末行=v1。
  const rows = await js<number[]>(`Array.from(document.querySelectorAll('[data-testid^="pc-versions-row-"]')).map(el => Number((el.getAttribute('data-testid') ?? '').replace('pc-versions-row-', '')))`)
  check('[PF-02] 版本列表倒序（v3 → v1）', rows.length === 3 && rows[0] === 3 && rows[2] === 1, { rows })

  // 每行有下载按钮；说明=回退走重新上传。
  const downloadCount = await js<number>(`window.__poo261.count('[data-testid^="pc-versions-download-"]')`)
  check('[PF-02] 每行有下载按钮', downloadCount === 3, { downloadCount })
  const hintCopy = (await i18nText('projectContext.versions.replaceHint')).trim()
  const hint = (await js<string>(`document.querySelector('${T.versionsHint}')?.textContent ?? ''`)).trim()
  check('[PF-02] 回退说明=「下载旧版后再上传即为新版本」', hint === hintCopy, { hint, hintCopy })
  await capture('pf02-versions-popover')

  // 下载按钮 wire 真实落到 pcDownloadAsset（带版本号）。
  const downloadCallsBefore = pcMethodCount('pcDownloadAsset')
  await js<boolean>(`window.__poo261.click('${T.versionsDownloadOf(1)}')`)
  await until(async () => pcMethodCount('pcDownloadAsset') === downloadCallsBefore + 1, 8000)
  const lastDownload = [...result.pcCalls].reverse().find((call) => call.method === 'pcDownloadAsset')
  check('[PF-02] 旧版下载 wire 携带版本号', Boolean(lastDownload) && Boolean(lastDownload!.summary.includes('"version":1')), { lastDownload: lastDownload?.summary })
  await js<boolean>(`window.__poo261.click('${T.versionsClose}')`)
  await delay(300)
  check('[PF-02] 关闭后浮层收起', !(await js<boolean>(`window.__poo261.q('${T.versionsOverlay}')`)))
}

/** PF-06/08 界面侧（POO-328 迁移）: 新建条目保存 wire + 相关条目盒防抖与失败降级。 */
async function scenarioEntryCreateAndRelated() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.list}')`), 10000)
  // 类型切到「事实」再新建——保存后新条目出现在同一张列表。
  await js<boolean>(`window.__poo261.click('${T.kindOf('facts')}')`)
  await delay(500)
  await until(() => js<boolean>(`window.__poo261.q('${T.factRowOf('entry', 'fe-conclusion')}')`), 10000)

  // 新建条目 → 编辑器出现在详情位。
  await js<boolean>(`window.__poo261.click('${T.factsNew}')`)
  await until(() => js<boolean>(`window.__poo261.q('${T.entryEditor}')`), 8000)
  const editorMode = await js<string>(`document.querySelector('${T.entryEditor}')?.getAttribute('data-mode')`)
  check('[PF-06] 新建打开创建模式编辑器', editorMode === 'create', { editorMode })
  await capture('pf06-entry-editor')

  // PF-08 防抖：输入标题后立刻不查（<500ms），停顿后才查。
  const relatedCallsBefore = pcMethodCount('pcRelatedEntries')
  await js<boolean>(`window.__poo261.setInputValue('${T.entryTitleInput}', '验收环境的隔离约定')`)
  await delay(200)
  const immediatelyAfter = pcMethodCount('pcRelatedEntries')
  await until(async () => pcMethodCount('pcRelatedEntries') > relatedCallsBefore, 5000)
  check('[PF-08] 相关条目查询停顿约半秒后才发出（输入后立即未查）', immediatelyAfter === relatedCallsBefore, { relatedCallsBefore, immediatelyAfter, after: pcMethodCount('pcRelatedEntries') })

  // 防抖后命中：盒子列出相关条目。
  await until(() => js<boolean>(`window.__poo261.q('${T.relatedList}')`), 8000)
  const relatedItems = await js<number>(`window.__poo261.count('${T.relatedList} [data-testid^="pc-related-item-"]')`)
  check('[PF-08] 相关条目盒列出命中项', relatedItems >= 1, { relatedItems })
  await capture('pf08-related-hits')

  // PF-08 失败降级：注入故障 → 盒子换成降级文案，不拦保存。
  await runProgramDirect({ op: 'setFault', args: { method: 'pcRelatedEntries', fault: { code: 'pc_library_not_ready' } } })
  await js<boolean>(`window.__poo261.setInputValue('${T.entryTitleInput}', '验收环境的隔离约定二')`)
  await until(() => js<boolean>(`window.__poo261.q('${T.relatedFailed}')`), 8000)
  const failedCopy = (await i18nText('projectContext.related.failed')).trim()
  const failedText = (await js<string>(`document.querySelector('${T.relatedFailed}')?.textContent ?? ''`)).trim()
  check('[PF-08] 查询失败呈现降级文案（不拦保存）', failedText.includes(failedCopy.slice(0, 6)), { failedText, failedCopy })
  await capture('pf08-related-failed')
  await runProgramDirect({ op: 'setFault', args: { method: 'pcRelatedEntries', fault: null } })

  // PF-06 保存 wire：正文补齐 → 保存 → pcCreateEntry +1，列表出现新标题。
  await js<boolean>(`window.__poo261.setInputValue('${T.entryBodyInput}', '验收环境的隔离约定：测试库用后即清，数据不落本地。')`)
  await delay(200)
  const createCallsBefore = pcMethodCount('pcCreateEntry')
  await js<boolean>(`window.__poo261.click('${T.entrySave}')`)
  await until(async () => (await toastText()).includes('已保存'), 10000)
  check('[PF-06] 保存走 pcCreateEntry wire', pcMethodCount('pcCreateEntry') === createCallsBefore + 1, { before: createCallsBefore, after: pcMethodCount('pcCreateEntry') })
  await until(async () => (await js<number>(`window.__poo261.count('${T.list}')`)) >= 1
    && (await js<string>(`document.querySelector('${T.list}')?.textContent ?? ''`)).includes('验收环境的隔离约定二'), 10000)
  check('[PF-06] 保存后列表出现新条目', true)
  await capture('pf06-entry-saved')

  // 收尾：编辑器详情仍在（保存后成为打开的详情）；清理回列表态。
  await js<boolean>(`window.__poo261.click('${T.factDetailClose}')`)
  await delay(300)
}

/** PF-10 界面侧: 沉淀卡片（默认全勾、主按钮计数、徽标、逐条 createEntry）。 */
async function scenarioDistillCard() {
  // 卡片在消息分区下直接可见（无需展开活动）。
  await clickTab(T.tabMessages)
  await delay(300)
  await until(() => js<boolean>(`window.__poo261.q('${T.distillCard}')`), 15000)
  check('[PF-10] 沉淀卡片在回答下方呈现', true)

  // 默认全勾 + 主按钮「沉淀 N 条」。
  const checkCount = await js<number>(`window.__poo261.count('${T.distillCard} input[type="checkbox"]:checked')`)
  check('[PF-10] 默认全选（2/2 勾选）', checkCount === 2, { checkCount })
  const selectionText = (await js<string>(`document.querySelector('${T.distillSelectionCount}')?.textContent ?? ''`)).trim()
  check('[PF-10] 已选计数=「已选 2 条」', selectionText.includes('已选 2 条'), { selectionText })
  const confirmCopy = (await i18nText('projectContext.distill.confirm', { count: 2 })).trim()
  const confirmLabel = (await js<string>(`document.querySelector('${T.distillConfirm}')?.textContent ?? ''`)).trim()
  check('[PF-10] 主按钮=「沉淀 2 条」', confirmLabel.replace(/\s/g, '') === confirmCopy.replace(/\s/g, ''), { confirmLabel, confirmCopy })
  await capture('pf10-distill-card')

  // 打开时预查徽标：与 N 条已有事实相近（pcRelatedEntries 已被卡片调用）。
  await until(async () => (await js<number>(`window.__poo261.count('[data-testid^="pc-distill-related-badge-"]')`)) >= 1, 10000)
  const badgeCopy = (await i18nText('projectContext.related.matchCount', { count: 1 })).trim()
  const badgeText = (await js<string>(`document.querySelector('${T.distillRelatedBadgeOf('ds-1')}')?.textContent ?? ''`)).trim()
  check('[PF-10] 相关徽标=「与 1 条已有事实相近」', badgeText.includes('相近') && badgeText.replace(/\D/g, '') === '1', { badgeText, badgeCopy })
  const relatedCalls = result.pcCalls.filter((call) => call.method === 'pcRelatedEntries' && call.outcome === 'ok'
    && call.summary.includes('灰度发布')).length
  check('[PF-10] 打开时逐条预查（每建议一次 pcRelatedEntries）', relatedCalls >= 1, { relatedCalls })

  // 取消一条 → 按钮计数联动。
  await js<boolean>(`window.__poo261.click('${T.distillEntryCheckOf('ds-2')}')`)
  await delay(200)
  const confirmAfterUncheck = (await js<string>(`document.querySelector('${T.distillConfirm}')?.textContent ?? ''`)).trim()
  check('[PF-10] 取消勾选后按钮=「沉淀 1 条」', confirmAfterUncheck.includes('1'), { confirmAfterUncheck })
  await js<boolean>(`window.__poo261.click('${T.distillEntryCheckOf('ds-2')}')`)
  await delay(200)

  // 确认：逐条 pcCreateEntry wire（2 条 → 2 次调用，来源=会话标题）。
  const createCallsBefore = pcMethodCount('pcCreateEntry')
  await js<boolean>(`window.__poo261.click('${T.distillConfirm}')`)
  // 结算态呈现在卡片内（pc-distill-selection-count 换成「已沉淀 N 条」）。
  await until(async () => (await js<string>(`document.querySelector('${T.distillSelectionCount}')?.textContent ?? ''`)).includes('已沉淀 2 条'), 15000)
  const createCalls = pcMethodCount('pcCreateEntry') - createCallsBefore
  check('[PF-10] 确认逐条 createEntry（2 条建议=2 次 wire）', createCalls === 2, { createCalls })
  const createCalls2 = result.pcCalls.filter((call) => call.method === 'pcCreateEntry' && call.outcome === 'ok').slice(-2)
  check('[PF-10] 条目来源=会话标题', createCalls2.every((call) => call.summary.includes('session')), { calls: createCalls2.map((call) => call.summary) })
  await capture('pf10-distill-settled')
}

/** PF-14 界面侧: 「参考了 N 项」收起/展开、两类项、点击开右侧栏页签（不切
 * 分区）、页签菜单跳转（经 revealRequest——「在文件页中显示 / 在事实页打
 * 开」的生产消费路径）。POO-304 P2 review：D12 的分区跳转已退役，点击走
 * browserArea.openFile（ref）开页签。 */
async function scenarioReferencesRow() {
  await clickTab(T.tabMessages)
  await delay(300)
  await until(() => js<boolean>(`window.__poo261.q('${T.refsRow}')`), 15000)
  const collapsedListCount = await js<number>(`window.__poo261.count('${T.refsList}')`)
  const toggleText = (await js<string>(`document.querySelector('${T.refsToggle}')?.textContent ?? ''`)).trim()
  check('[PF-14] 默认收起且标题=「参考了 3 项」', collapsedListCount === 0 && toggleText.includes('参考了 3 项'), { toggleText })
  const ariaBefore = await js<string>(`document.querySelector('${T.refsToggle}')?.getAttribute('aria-expanded')`)
  check('[PF-14] 收起态 aria-expanded=false', ariaBefore === 'false', { ariaBefore })

  // 展开：两类项（条目 1 + 文件 2），层次标注齐。
  await js<boolean>(`window.__poo261.click('${T.refsToggle}')`)
  await until(() => js<boolean>(`window.__poo261.q('${T.refsList}')`), 5000)
  const entryItems = await js<number>(`window.__poo261.count('${T.refsItemOf('entry', 'fe-acceptance')}')`)
  const reqItems = await js<number>(`window.__poo261.count('${T.refsItemOf('asset', 'as-facts-req')}')`)
  const brandItems = await js<number>(`window.__poo261.count('${T.refsItemOf('asset', 'as-facts-brand')}')`)
  check('[PF-14] 展开列出条目与文件两类（去重后 3 项）', entryItems === 1 && reqItems === 1 && brandItems === 1, { entryItems, reqItems, brandItems })
  const listText = (await js<string>(`document.querySelector('${T.refsList}')?.textContent ?? ''`)).trim()
  const materialLabel = (await i18nText('projectContext.references.material')).trim()
  check('[PF-14] 文件项带层次标注（事实/资料）', listText.includes(materialLabel) && listText.includes('文件 v3'), { listText: listText.slice(0, 120) })
  await capture('pf14-refs-expanded')

  // POO-328 D1: only the files view button exists now; the merged library is
  // keep-mounted, so 隐藏与否按 VISIBILITY 判断（面板常驻挂载时 DOM 恒存在）。
  const viewButtonPressed = (tab: 'files') => js<string>(`document.querySelector('[data-testid="pc-tab-${tab}"]')?.getAttribute('aria-pressed') ?? 'missing'`)
  const visibleLibraries = () => js<number>(`Array.from(document.querySelectorAll('${T.library}')).filter(el => el.getBoundingClientRect().width > 0).length`)
  const browserAreaRefCalls = (refId: string) => result.pcCalls.filter((call) => call.method === 'browserArea.openFile'
    && call.outcome === 'ok'
    && call.summary.includes(`"id":"${refId}"`)).length

  // POO-304 P2 review: 文件项点击 → 右侧栏开页签（browserArea.openFile 带
  // ref），**不切分区**——文件视图按钮保持未按下、合并库保持不可见。
  await js<boolean>(`window.__poo261.click('${T.refsItemOf('asset', 'as-facts-req')}')`)
  await until(async () => browserAreaRefCalls('as-facts-req') >= 1, 8000)
  check('[PF-14] 文件项点击走 browserArea.openFile wire（ref）', true, { calls: browserAreaRefCalls('as-facts-req') })
  await delay(400)
  const filesPressedAfterAsset = await viewButtonPressed('files')
  const libraryStillHidden = await visibleLibraries()
  check('[PF-14] 文件项点击不切分区（右侧栏页签承担预览）', filesPressedAfterAsset !== 'true' && libraryStillHidden === 0, { filesPressedAfterAsset, libraryStillHidden })
  await capture('pf14-asset-opens-tab')

  // 条目项点击 → 同一 wire（ref: fact-entry），同样不切分区。
  await js<boolean>(`window.__poo261.click('${T.refsItemOf('entry', 'fe-acceptance')}')`)
  await until(async () => browserAreaRefCalls('fe-acceptance') >= 1, 8000)
  check('[PF-14] 条目项点击走 browserArea.openFile wire（ref）', true, { calls: browserAreaRefCalls('fe-acceptance') })
  await delay(400)
  const filesPressedAfterEntry = await viewButtonPressed('files')
  const libraryHiddenAfterEntry = await visibleLibraries()
  check('[PF-14] 条目项点击不切分区', filesPressedAfterEntry !== 'true' && libraryHiddenAfterEntry === 0, { filesPressedAfterEntry, libraryHiddenAfterEntry })
  await capture('pf14-entry-opens-tab')

  // 页签菜单「在文件页中显示」：经 Main 戳在广播上的 revealRequest
  // （fixture 直接经 stub 通道发出——同一生产消费路径 useProjectReferenceReveal）。
  host.webContents.send('stub:browserAreaStateChanged', {
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_FACTS,
    tabs: [],
    revealRequest: { kind: 'asset', id: 'as-facts-req', nonce: Date.now() },
  })
  await until(() => js<boolean>(`window.__poo261.q('${T.library}')`), 8000)
  await until(async () => (await js<string>(`document.querySelector('[data-testid="pc-asset-row-as-facts-req"]')?.getAttribute('data-highlighted') ?? ''`)) === 'true', 8000)
  check('[PF-14] 页签菜单「在文件页中显示」（revealRequest）→文件页并高亮该行', true)
  await capture('pf14-reveal-files')

  // 页签菜单「查看这条事实」（POO-328 D11 改名）：同一路径，条目 → 合并库
  // 类型「事实」+ 详情打开。
  host.webContents.send('stub:browserAreaStateChanged', {
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_FACTS,
    tabs: [],
    revealRequest: { kind: 'entry', id: 'fe-acceptance', nonce: Date.now() + 1 },
  })
  await until(() => js<boolean>(`window.__poo261.q('${T.factDetail}')`), 8000)
  const revealKind = await js<string>(`Array.from(document.querySelectorAll('[data-testid^="pc-kind-filter-"]')).find(b => b.getAttribute('aria-pressed') === 'true')?.getAttribute('data-testid') ?? 'none'`)
  const detailTitle = (await js<string>(`document.querySelector('${T.factDetailTitle}')?.textContent ?? ''`)).trim()
  check('[PF-14] 页签菜单「查看这条事实」（revealRequest）→合并库类型「事实」且详情打开', revealKind === 'pc-kind-filter-facts' && detailTitle.includes('验收以三分区一致性为准'), { revealKind, detailTitle })
  await capture('pf14-reveal-facts')
  await js<boolean>(`window.__poo261.click('${T.factDetailClose}')`)
  await delay(200)
}

/** PF-09 界面侧（POO-328 迁移）: 来源已变更图标（读时推导）+ 悬停说明。 */
async function scenarioSourceNotice() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.list}')`), 10000)
  await js<boolean>(`window.__poo261.click('${T.kindOf('facts')}')`)
  await delay(500)
  await until(() => js<boolean>(`window.__poo261.q('${T.factRowOf('entry', 'fe-source-updated')}')`), 10000)

  // 读时推导：updated（来源文件已到 v3，条目指向 v2）与 deleted（来源已回收）。
  const updatedNotice = await js<string>(`document.querySelector('${T.factRowOf('entry', 'fe-source-updated')} ${T.sourceNoticeIcon}')?.getAttribute('data-notice') ?? 'absent'`)
  const deletedNotice = await js<string>(`document.querySelector('${T.factRowOf('entry', 'fe-source-deleted')} ${T.sourceNoticeIcon}')?.getAttribute('data-notice') ?? 'absent'`)
  const cleanNotice = await js<number>(`window.__poo261.count('${T.factRowOf('entry', 'fe-conclusion')} ${T.sourceNoticeIcon}')`)
  check('[PF-09] 来源已更新条目带 updated 图标', updatedNotice === 'updated', { updatedNotice })
  check('[PF-09] 来源已删除条目带 deleted 图标', deletedNotice === 'deleted', { deletedNotice })
  check('[PF-09] 无来源变更的条目不带图标', cleanNotice === 0, { cleanNotice })

  // 悬停说明（Radix Tooltip 走真实 mouse move）。
  const hoverOk = await hoverElement(`${T.factRowOf('entry', 'fe-source-updated')} ${T.sourceNoticeIcon}`)
  const tooltipCopy = (await i18nText('projectContext.sourceNotice.updated')).trim()
  const tooltipSeen = await probeUntil(async () => (await js<string>(`document.body.lastElementChild?.textContent ?? ''`)).includes(tooltipCopy.slice(0, 6))
    || (await js<string>('window.__poo261.text()')).includes(tooltipCopy), 4000, 100)
  check('[PF-09] 悬停呈现「来源已更新到新版本」', hoverOk && tooltipSeen, { hoverOk, tooltipSeen, tooltipCopy })
  await capture('pf09-source-notice-hover')
}

/** PF-13 界面侧: 「下载到本机」菜单项存在与 wire（C6 拍板点 2；POO-304 FP-24 改名，断言按 i18n 键取值，逻辑不变）。 */
async function scenarioFetchToLocal() {
  await clickTab(T.tabFiles)
  await until(() => js<boolean>(`window.__poo261.q('${T.library}')`), 8000)
  // POO-328: the merged page persists its type filter across scenarios —
  // force 全部 before any row-count expectation.
  await js<boolean>(`window.__poo261.click('${T.kindOf('all')}')`)
  await delay(400)
  await until(async () => (await js<number>(`window.__poo261.count('${T.library} [data-testid^="pc-asset-row-"]')`)) >= 5, 10000)

  // 菜单项存在（带悬停说明：下载到项目文件夹并在文件夹中显示）。
  check('[PF-13] 「下载到本机」菜单项在行菜单中', await openRowMenu('as-facts-design', 'fetch-local'))
  const hintCopy = (await i18nText('projectContext.actions.fetchToLocalHint')).trim()
  const itemTitle = await js<string>(`document.querySelector('${T.rowAction('as-facts-design', 'fetch-local')}')?.getAttribute('title') ?? ''`)
  check('[PF-13] 菜单项悬停说明=项目文件夹去向', itemTitle === hintCopy, { itemTitle, hintCopy })
  const itemCopy = (await i18nText('projectContext.actions.fetchToLocal')).trim()
  const itemText = (await js<string>(`document.querySelector('${T.rowAction('as-facts-design', 'fetch-local')}')?.textContent ?? ''`)).trim()
  check('[PF-13] 菜单项文案=「下载到本机」', itemText.includes(itemCopy), { itemText, itemCopy })

  // POO-304 U2（复查测试缺口）：普通「下载」项的悬停说明（~/Downloads 去向）
  // 也挂了且与「下载到本机」的去向说明互不混淆。
  const downloadsHintCopy = (await i18nText('projectContext.actions.downloadHint')).trim()
  const downloadsTitle = await js<string>(`document.querySelector('${T.rowAction('as-facts-design', 'download')}')?.getAttribute('title') ?? ''`)
  check('[PF-13] 「下载」菜单项悬停说明=系统下载文件夹去向', downloadsTitle === downloadsHintCopy, { downloadsTitle, downloadsHintCopy })

  // wire：点击 → pcFetchProjectFile 一次 → toast 带保存路径。
  const fetchCallsBefore = pcMethodCount('pcFetchProjectFile')
  await js<boolean>(`window.__poo261.pressEnterOn('${T.rowAction('as-facts-design', 'fetch-local')}')`)
  await until(async () => pcMethodCount('pcFetchProjectFile') === fetchCallsBefore + 1, 10000)
  check('[PF-13] 点击走 pcFetchProjectFile wire', true)
  const toastCopy = (await i18nText('projectContext.toast.fetchedToLocal', { path: 'X', name: 'Y' })).replace('X', '').replace('Y', '').trim()
  const toastSeen = await probeUntil(async () => (await toastText()).includes('项目文件夹'), 8000)
  check('[PF-13] toast=「已保存到项目文件夹：…」', toastSeen && toastCopy.length > 0, { toastNow: (await toastText()).slice(0, 140), toastCopy })
  await capture('pf13-fetch-local')
  await pressEscape()
}

process.on('unhandledRejection', (e) => console.error('UNHANDLED', String(e)))
// 9 scenarios × per-scenario waits — 12 min budget.
const timer = setTimeout(() => { result.error = 'global timeout'; finish(1) }, 720_000)

async function finish(code: number) {
  clearTimeout(timer)
  try {
    if (host && !host.isDestroyed()) host.destroy()
  } catch (e) { result.cleanupError = String(e) }
  result.endedAt = new Date().toISOString()
  writeFileSync(join(OUT, 'runtime.json'), JSON.stringify(result, null, 2))
  writeFileSync(join(OUT, 'pc-calls.json'), JSON.stringify(result.pcCalls, null, 2))
  app.exit(code)
}

async function main() {
  await app.whenReady()
  mkdirSync(OUT, { recursive: true })
  registerFixtureIpc()
  host = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      preload: join(BUILD, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
    // 视口断言以内容区为准（macOS 标题栏不吃掉 900px）。
    useContentSize: true,
  })
  observeWebContents(host.webContents)
  host.show()
  await host.loadFile(join(BUILD, 'pages', 'host.html'), { search: 'lang=zh-Hans&theme=light' })
  await delay(400)

  const scenarios: Array<[string, () => Promise<void>]> = [
    ['S0-冒烟', scenarioSmoke],
    ['PF18a-顶栏切换', scenarioViewButtons],
    ['PF18-事实页分段', scenarioFactsSegments],
    ['PF01-文件行', scenarioFileRows],
    ['PF02-版本记录', scenarioVersionsPopover],
    ['PF06-新建条目与相关', scenarioEntryCreateAndRelated],
    ['PF10-沉淀卡片', scenarioDistillCard],
    ['PF14-参考了', scenarioReferencesRow],
    ['PF09-来源变更', scenarioSourceNotice],
    ['PF13-下载到本机', scenarioFetchToLocal],
  ]
  const filter = (process.env.POO261_FACTS_SCENARIOS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const selected = filter.length ? scenarios.filter(([name]) => filter.some(f => name.startsWith(f))) : scenarios
  for (const [name, run] of selected) {
    steps.length = 0
    host.show()
    host.focus()
    const checksBefore = result.checks.length
    try {
      await run()
      result.scenarios.push({ name, ok: true, checks: result.checks.length - checksBefore })
    } catch (error) {
      result.scenarios.push({ name, ok: false, checks: result.checks.length - checksBefore, detail: `${String((error as Error).message).slice(0, 700)} | steps: ${steps.join(' → ')}` })
      console.error(`SCENARIO FAIL ${name}:`, (error as Error).message, '| steps:', steps.join(' → '))
    }
  }

  check('[观测] console 零 error', result.consoleNoise.errors.length === 0, result.consoleNoise.errors.slice(0, 10))
  check('[观测] i18next/react-i18next 零警告', result.consoleNoise.i18nWarnings.length === 0, result.consoleNoise.i18nWarnings.slice(0, 10))
}

main()
  .then(() => {
    const failed = result.checks.filter((c) => !c.ok)
    const failedScenarios = result.scenarios.filter((s) => !s.ok)
    console.log(`CHECKS ${result.checks.length - failed.length}/${result.checks.length} passed; captures=${result.captures.length}; scenarios=${result.scenarios.length - failedScenarios.length}/${result.scenarios.length} ok`)
    for (const scenario of result.scenarios) {
      console.log(`SCENARIO ${scenario.ok ? 'ok' : 'FAIL'} ${scenario.name} checks=${scenario.checks}${scenario.ok ? '' : ` detail=${String(scenario.detail).slice(0, 200)}`}`)
    }
    for (const s of failedScenarios) console.error(`SCENARIO STILL FAILING: ${s.name}`)
    return finish(failed.length || failedScenarios.length ? 1 : 0)
  })
  .catch((e) => {
    result.error = String((e as Error).stack ?? e)
    console.error(e)
    finish(1)
  })
