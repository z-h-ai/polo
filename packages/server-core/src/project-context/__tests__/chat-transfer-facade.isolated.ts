// POO-332 T3 — the upload facade end-to-end against a FAKE admin (the exact
// ProjectContextAdmin seam the real admin-client satisfies) plus an in-process
// fetch override for the streaming PUT. Proven here: the direct-execution
// chain (serial uploads, terminal marker payload, source note), original-image
// preference, the scanner include/skip reasons with the tool-layer sensitive
// filter, the structured pending decisions (mixed confirm / same-name single
// and multi, with the frozen id+revision binding), the per-session transfer
// mutex, the progress event sequence and the popover refusal.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount, setRuntimeOfflineReadOnly } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../../handlers/rpc/trusted-product-space-account'
import {
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../service'
import { createProjectContextToolFacade } from '../tool-facade'
import { getChatTransferJob, getRunningChatTransferJobForSession, registerChatTransferJob, resetChatTransferRegistryForTests, consumeUploadDecisionToken } from '../chat-transfer-registry'
import { APP_DECISION_UPLOAD_CONFIRM_OPTIONS } from '@polo-ai/session-tools-core'
import type { ChatTransferProgressEvent } from '@polo-ai/session-tools-core'

const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222'
const SPACE_ID = 'space-enterprise-ct'
const PROJECT_ID = 'prj_22222222-2222-4222-8222-222222222222'
const WORKSPACE_ID = 'ws-ct-facade-1'
const SESSION_ID = 'sess-ct-facade-1'
const SESSION_TITLE = '接口核对'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-ct',
  name: 'Enterprise Space',
  role: 'manager',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-ct' },
} as unknown as TrustedProductSpaceSummary

/** The seeded asset rows the fake list answers with (paged, cursor). */
let seededAssets: Array<{ id: string; name: string; revision: number }> = []
/** The fake create-asset / create-upload calls, in order. */
let createdGrants: Array<{ mode: 'create' | 'replace'; name?: string; checksumSha256: string; sizeBytes: number; mime?: string; source?: { kind: string; note?: string } }> = []

function makeFakeAdmin(overrides: { createAssetFailureFor?: string } = {}): unknown {
  return {
    async capabilities() {
      return { limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 3600 } }
    },
    async listAssets(_space: string, _project: string, query: { limit?: number; cursor?: string }) {
      const start = query.cursor ? Number(query.cursor) : 0
      const limit = query.limit ?? 100
      const page = seededAssets.slice(start, start + limit)
      const next = start + page.length < seededAssets.length ? String(start + page.length) : undefined
      return { assets: page, ...(next !== undefined ? { nextCursor: next } : {}), canManage: true }
    },
    async createAsset(_space: string, _project: string, input: { name: string; sizeBytes: number; checksumSha256: string; mime?: string; source?: { kind: string; note?: string } }) {
      if (overrides.createAssetFailureFor === input.name) {
        throw Object.assign(new Error('Admin rejected the create'), { errorCode: 'pc_service_unavailable' })
      }
      createdGrants.push({ mode: 'create', name: input.name, checksumSha256: input.checksumSha256, sizeBytes: input.sizeBytes, mime: input.mime, source: input.source })
      return {
        assetId: `as-${input.name}`,
        uploadId: 'up-1',
        version: 1,
        uploadUrl: 'https://put.invalid/upload',
        method: 'PUT',
        requiredHeaders: { 'content-length': String(input.sizeBytes) },
        expiresAt: new Date().toISOString(),
        asset: {},
      }
    },
    async createUpload(_space: string, _project: string, _assetId: string, input: { sizeBytes: number; checksumSha256: string; mime?: string }) {
      createdGrants.push({ mode: 'replace', checksumSha256: input.checksumSha256, sizeBytes: input.sizeBytes, mime: input.mime })
      return {
        assetId: 'as-replace',
        uploadId: 'up-2',
        version: 2,
        uploadUrl: 'https://put.invalid/upload',
        method: 'PUT',
        requiredHeaders: { 'content-length': String(input.sizeBytes) },
        expiresAt: new Date().toISOString(),
        asset: {},
      }
    },
    async completeUpload(_space: string, _project: string, assetId: string) {
      return { published: true, asset: { id: assetId, name: assetId.replace(/^as-/, ''), currentVersion: 1 } }
    },
  }
}

interface RecordedPut {
  url: string
  method: string
  bytes: Buffer
}

let recordedPuts: RecordedPut[] = []
let putFailureStatusFor: string | null = null
let realFetch: typeof globalThis.fetch | null = null

function installFakeFetch(): void {
  realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input)
    let bytes = Buffer.alloc(0)
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      const chunks: Uint8Array[] = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
      }
      bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
    }
    const fail = putFailureStatusFor !== null && url.endsWith('upload') && recordedPuts.length === 1
    recordedPuts.push({ url, method: init?.method ?? 'GET', bytes })
    if (fail) {
      return { ok: false, status: 503, body: { cancel: async () => {} } }
    }
    return { ok: true, status: 200, body: { cancel: async () => {} } }
  }) as typeof globalThis.fetch
}

function restoreFetch(): void {
  if (realFetch) globalThis.fetch = realFetch
  realFetch = null
}

describe('POO-332 T3: the upload facade end-to-end (fake admin + in-process PUT)', () => {
  let workspaceRoot: string
  let fixtureRoot: string
  let sessionDir: string
  let progressEvents: ChatTransferProgressEvent[]

  beforeEach(() => {
    // Fixture + session dir + workspace root under HOME — the real path
    // boundary accepts home ∪ tmp, but macOS tmp spellings reject their own
    // realpaths (POO-331 lesson), so every boundary-crossing path (incl. the
    // F1 legacy layout root under the workspace) lives under the home dir.
    workspaceRoot = mkdtempSync(join(homedir(), '.polo-poo373-ws-'))
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo332-files-'))
    sessionDir = mkdtempSync(join(homedir(), '.polo-poo332-ct-sess-'))
    seededAssets = []
    createdGrants = []
    recordedPuts = []
    putFailureStatusFor = null
    progressEvents = []
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
    setProjectContextAdminForTests(makeFakeAdmin() as never)
    installFakeFetch()
  })

  afterEach(() => {
    restoreFetch()
    setProjectContextAdminForTests(null)
    resetProjectContextActiveProductSpaceReaderForTests()
    resetChatTransferRegistryForTests()
    setRuntimeOfflineReadOnly(false)
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(fixtureRoot, { recursive: true, force: true })
    rmSync(sessionDir, { recursive: true, force: true })
  })

  function makeDeps(sessions: Array<Record<string, unknown>> = [
    { id: SESSION_ID, name: SESSION_TITLE, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID },
  ]): HandlerDeps<ISessionManager> {
    return {
      sessionManager: {
        getSessions: () => sessions,
        getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
        getSessionPath: (candidate: string) => (candidate === SESSION_ID ? sessionDir : null),
        // POO-373 F1: the storage dir + the legacy layout dir, as the real
        // SessionManager reports them.
        getSessionArtifactRoots: () => [sessionDir, join(workspaceRoot, 'sessions', SESSION_ID)],
      },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
  }

  function makeFacade(deps = makeDeps()) {
    const facade = createProjectContextToolFacade({
      deps,
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitChatTransferProgress: event => progressEvents.push(event),
    })
    expect(facade).not.toBeNull()
    return facade!
  }

  function seedAttachment(attachment: Record<string, unknown>): void {
    writeFileSync(join(sessionDir, 'session.jsonl'), [
      JSON.stringify({ id: 'header', type: 'header' }),
      JSON.stringify({ id: 'm1', type: 'user', content: '附件', timestamp: Date.now(), attachments: [attachment] }),
    ].join('\n') + '\n')
  }

  it('direct chain: a user-attached file uploads in-turn (checksum = content, source note, done rows)', async () => {
    const filePath = join(fixtureRoot, 'notes.md')
    writeFileSync(filePath, 'meeting notes')
    const sha = createHash('sha256').update('meeting notes').digest('hex')
    seedAttachment({ id: 'a1', type: 'document', name: 'notes.md', mimeType: 'text/markdown', size: 13, storedPath: filePath, contentSha256: sha })

    const result = await makeFacade().uploadProjectFiles!({ paths: [filePath] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected uploaded')
    expect(result.payload.status).toBe('done')
    expect(result.payload).toMatchObject({ total: 1, done: 1, failed: 0, skipped: 0 })

    // The create grant bound the FRESH content hash and the session source note.
    expect(createdGrants).toHaveLength(1)
    expect(createdGrants[0]).toMatchObject({ mode: 'create', name: 'notes.md', checksumSha256: sha })
    expect(createdGrants[0]?.source).toEqual({ kind: 'session', note: `来自对话：${SESSION_TITLE}` })

    // The bytes streamed to the granted URL are the file's bytes.
    expect(recordedPuts).toHaveLength(1)
    expect(recordedPuts[0]?.bytes.toString('utf8')).toBe('meeting notes')

    // Rows: name/state/asset reference + version (the jump target, T5).
    expect(result.payload.rows).toEqual([{ n: 'notes.md', s: 13, t: 'done', a: 'as-notes.md', av: 1 }])
    // The first line is model-facing, honest, never Error-led (D8).
    expect(result.firstLine.startsWith('Error:')).toBe(false)
    expect(result.firstLine.startsWith('error:')).toBe(false)
    expect(result.firstLine.startsWith('[ERROR]')).toBe(false)

    // The progress sequence: forced transitions then ONE terminal event.
    expect(progressEvents.length).toBeGreaterThanOrEqual(2)
    expect(progressEvents[0]).toMatchObject({ type: 'chat_transfer_progress', status: 'executing', isTerminal: false, total: 1, done: 0 })
    expect(progressEvents[progressEvents.length - 1]).toMatchObject({ status: 'done', isTerminal: true, done: 1, sessionId: SESSION_ID })
  })

  it('compressed images upload the ORIGINAL (originalPath first) with the original hash', async () => {
    const storedPath = join(fixtureRoot, 'photo_small.png')
    const originalPath = join(fixtureRoot, 'photo_original.png')
    writeFileSync(storedPath, 'resized')
    writeFileSync(originalPath, 'original-png-bytes')
    const originalSha = createHash('sha256').update('original-png-bytes').digest('hex')
    seedAttachment({ id: 'a1', type: 'image', name: 'photo.png', mimeType: 'image/png', size: 8, storedPath, originalPath, contentSha256: originalSha, wasResized: true })

    // The model points at the STORED path; the upload still takes the original.
    const result = await makeFacade().uploadProjectFiles!({ paths: [storedPath] })
    expect(result.ok).toBe(true)
    expect(createdGrants[0]).toMatchObject({ name: 'photo.png', checksumSha256: originalSha })
    expect(recordedPuts[0]?.bytes.toString('utf8')).toBe('original-png-bytes')
  })

  it('partial: one PUT failure keeps the rest; rows carry the fixed reason and retryable', async () => {
    const a = join(fixtureRoot, 'a.md')
    const b = join(fixtureRoot, 'b.md')
    writeFileSync(a, 'aaa')
    writeFileSync(b, 'bbb')
    seedAttachment({ id: 'a1', type: 'document', name: 'a.md', mimeType: 'text/markdown', size: 3, storedPath: a, contentSha256: createHash('sha256').update('aaa').digest('hex') })
    // b.md rides the folder position of the same attachment message — simplest:
    // a second attachment row.
    const lines = [
      JSON.stringify({ id: 'header', type: 'header' }),
      JSON.stringify({ id: 'm1', type: 'user', content: '附件', timestamp: Date.now(), attachments: [
        { id: 'a1', type: 'document', name: 'a.md', mimeType: 'text/markdown', size: 3, storedPath: a, contentSha256: createHash('sha256').update('aaa').digest('hex') },
        { id: 'a2', type: 'document', name: 'b.md', mimeType: 'text/markdown', size: 3, storedPath: b, contentSha256: createHash('sha256').update('bbb').digest('hex') },
      ] }),
    ]
    writeFileSync(join(sessionDir, 'session.jsonl'), lines.join('\n') + '\n')

    // The FIRST PUT succeeds, the SECOND fails — one network failure, one done.
    realFetch = globalThis.fetch
    let putCount = 0
    globalThis.fetch = (async (): Promise<{ ok: boolean; status: number; body: { cancel: () => Promise<void> } }> => {
      putCount += 1
      if (putCount === 2) return { ok: false, status: 503, body: { cancel: async () => {} } }
      return { ok: true, status: 200, body: { cancel: async () => {} } }
    }) as unknown as typeof globalThis.fetch

    const result = await makeFacade().uploadProjectFiles!({ paths: [a, b] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected uploaded')
    expect(result.payload.status).toBe('partial')
    expect(result.payload).toMatchObject({ done: 1, failed: 1, retryable: true })
    const failedRow = result.payload.rows?.find(row => row.t === 'failed')
    expect(failedRow?.r).toBe('service_unavailable')
    expect(result.firstLine.startsWith('Error:')).toBe(false)
  })

  it('scanner folder: included entries upload, skip reasons ride verbatim, sensitive hits get not_authorized', async () => {
    const folderPath = join(fixtureRoot, '设计稿')
    mkdirSync(join(folderPath, 'node_modules'), { recursive: true })
    writeFileSync(join(folderPath, 'a.md'), 'ok')
    writeFileSync(join(folderPath, 'node_modules', 'dep.js'), 'dep')
    writeFileSync(join(folderPath, '.hidden.md'), 'h')
    writeFileSync(join(folderPath, 'empty.md'), '')
    writeFileSync(join(folderPath, 'binary.bin'), 'raw')
    writeFileSync(join(folderPath, 'credentials.json'), '{"k":"v"}')
    seedAttachment({ id: 'a1', type: 'folder', name: '设计稿', mimeType: 'inode/directory', size: 20, fileCount: 6, storedPath: folderPath, sourcePath: folderPath })

    const result = await makeFacade().uploadProjectFiles!({ paths: [folderPath] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected uploaded')
    // Exactly ONE upload — a.md (the folder position免确认 covers the entries).
    expect(createdGrants.map(grant => grant.name)).toEqual(['a.md'])
    expect(result.payload).toMatchObject({ total: 6, done: 1, skipped: 5 })
    const reasonBySuffix = (suffix: string) => result.payload.rows?.find(row => row.n.endsWith(suffix))?.t
    expect(result.payload.rows?.find(row => row.n === 'node_modules')).toMatchObject({ t: 'skipped', r: 'dependency_dir' })
    expect(result.payload.rows?.find(row => row.n === '.hidden.md')).toMatchObject({ t: 'skipped', r: 'hidden' })
    expect(result.payload.rows?.find(row => row.n === 'empty.md')).toMatchObject({ t: 'skipped', r: 'empty' })
    expect(result.payload.rows?.find(row => row.n === 'binary.bin')).toMatchObject({ t: 'skipped', r: 'binary_format' })
    // The tool-layer sensitive filter wins over the scanner (P10) — fixed vocabulary.
    expect(result.payload.rows?.find(row => row.n === 'credentials.json')).toMatchObject({ t: 'skipped', r: 'not_authorized' })
    void reasonBySuffix
    expect(result.payload.rows?.find(row => row.n === 'a.md')).toMatchObject({ t: 'done' })
  })

  it('mixed batch (P5): the user attachment uploads in-turn, the non-attachment waits at upload_confirm', async () => {
    const attached = join(fixtureRoot, 'attached.md')
    const foreign = join(fixtureRoot, 'generated.md')
    writeFileSync(attached, 'user attachment')
    writeFileSync(foreign, 'model generated')
    const sha = createHash('sha256').update('user attachment').digest('hex')
    seedAttachment({ id: 'a1', type: 'document', name: 'attached.md', mimeType: 'text/markdown', size: 16, storedPath: attached, contentSha256: sha })

    const result = await makeFacade().uploadProjectFiles!({ paths: [attached, foreign] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user')
    expect(result.payload.status).toBe('awaiting_user')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(result.payload.allowedOptionIds).toEqual([...APP_DECISION_UPLOAD_CONFIRM_OPTIONS])
    // P5: 免确认 items upload IMMEDIATELY — the question landing must not
    // interrupt them; only the decided item waits.
    expect(createdGrants).toHaveLength(1)
    expect(createdGrants[0]).toMatchObject({ mode: 'create', name: 'attached.md', checksumSha256: sha })
    expect(recordedPuts).toHaveLength(1)
    expect(recordedPuts[0]?.bytes.toString('utf8')).toBe('user attachment')
    // The awaiting snapshot keeps the done row AND the pending one.
    expect(result.payload.rows?.find(row => row.n === 'attached.md')).toMatchObject({ t: 'done', a: 'as-attached.md', av: 1 })
    expect(result.payload.rows?.find(row => row.n === 'generated.md')).toMatchObject({ t: 'pending' })
    expect(result.payload).toMatchObject({ total: 2, done: 1, failed: 0, skipped: 0 })
    // The token binds EXACTLY the decided items — the direct item never rides it.
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.kind).toBe('upload_confirm')
    expect(token?.manifest.map(item => item.name)).toEqual(['generated.md'])
    expect(token?.manifest[0]?.isUserAttachment).toBe(false)
    expect(consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })

  it('tampered attachment: hash mismatch turns the user attachment into a confirm case (REAL layout: the copy lives under the session attachments/ tree)', async () => {
    // The production layout stores the session copy of a user attachment at
    // <sessionDir>/attachments/<id>_<name> (handlers/rpc/files.ts) — the
    // fixture must sit THERE so the tampered copy also exercises the P1-2
    // attachments/ runtime-subtree rule (which would confirm a non-attachment
    // item at that position even if the hash re-check somehow passed it).
    mkdirSync(join(sessionDir, 'attachments'), { recursive: true })
    const attached = join(sessionDir, 'attachments', 'a1_victim.md')
    writeFileSync(attached, 'rewritten after store')
    const sha = createHash('sha256').update('original stored bytes').digest('hex')
    seedAttachment({ id: 'a1', type: 'document', name: 'victim.md', mimeType: 'text/markdown', size: 24, storedPath: attached, contentSha256: sha })

    const result = await makeFacade().uploadProjectFiles!({ paths: [attached] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user — hash mismatch must NOT免确认')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('same-name single: file_conflict pending with the FROZEN assetId+revision (three-choice shape)', async () => {
    const attached = join(fixtureRoot, '报告.md')
    writeFileSync(attached, 'report')
    seedAttachment({ id: 'a1', type: 'document', name: '报告.md', mimeType: 'text/markdown', size: 6, storedPath: attached, contentSha256: createHash('sha256').update('report').digest('hex') })
    seededAssets = [{ id: 'as-existing', name: '报告.md', revision: 4 }]

    const result = await makeFacade().uploadProjectFiles!({ paths: [attached] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user')
    expect(result.payload.decisionKind).toBe('file_conflict')
    expect(result.payload.allowedOptionIds).toEqual(['replace', 'create', 'cancel'])
    expect(result.payload.fileConflicts).toEqual([{ name: '报告.md', assetId: 'as-existing', revision: 4 }])
    expect(result.payload.rows?.find(row => row.n === '报告.md')).toMatchObject({ t: 'conflict' })
    expect(createdGrants).toHaveLength(0)
    // The binding rides the token manifest for the resolve step.
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.kind).toBe('file_conflict')
    expect(token?.manifest[0]).toMatchObject({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })
  })

  it('AFH-C-15 chain shape: direct + confirm + conflict in ONE call — the direct item uploads now, the token binds confirm+conflict (bindings kept)', async () => {
    const attached = join(fixtureRoot, '附带.md')
    const foreign = join(fixtureRoot, 'generated.md')
    const clashing = join(fixtureRoot, '已有.md')
    writeFileSync(attached, 'attached-bytes')
    writeFileSync(foreign, 'generated-bytes')
    writeFileSync(clashing, 'clashing-bytes')
    seedAttachment({ id: 'a1', type: 'document', name: '附带.md', mimeType: 'text/markdown', size: 14, storedPath: attached, contentSha256: createHash('sha256').update('attached-bytes').digest('hex') })
    seededAssets = [{ id: 'as-clash', name: '已有.md', revision: 6 }]

    const result = await makeFacade().uploadProjectFiles!({ paths: [attached, foreign, clashing] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user')
    // P5: the unconflicted attachment uploads IMMEDIATELY.
    expect(createdGrants.map(grant => grant.name)).toEqual(['附带.md'])
    // The FIRST question is the confirm kind (D13 #5: 先确认、后同名).
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(result.payload.allowedOptionIds).toEqual([...APP_DECISION_UPLOAD_CONFIRM_OPTIONS])
    expect(result.payload.fileConflicts).toEqual([{ name: '已有.md', assetId: 'as-clash', revision: 6 }])
    expect(result.payload.rows?.find(row => row.n === '附带.md')).toMatchObject({ t: 'done' })
    expect(result.payload.rows?.find(row => row.n === 'generated.md')).toMatchObject({ t: 'pending' })
    expect(result.payload.rows?.find(row => row.n === '已有.md')).toMatchObject({ t: 'conflict' })
    // The token binds EXACTLY the decided items — both kinds of them.
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.kind).toBe('upload_confirm')
    expect(token?.manifest.map(item => item.name).sort()).toEqual(['generated.md', '已有.md'])
    expect(token?.manifest.find(item => item.name === '已有.md')).toMatchObject({ replaceAssetId: 'as-clash', replaceExpectedRevision: 6 })
  })

  it('same-name multi: two conflicts land the batch shape (replace_all/create_all/ignore)', async () => {
    const one = join(fixtureRoot, 'one.md')
    const two = join(fixtureRoot, 'two.md')
    writeFileSync(one, 'one')
    writeFileSync(two, 'two')
    writeFileSync(join(sessionDir, 'session.jsonl'), [
      JSON.stringify({ id: 'header', type: 'header' }),
      JSON.stringify({ id: 'm1', type: 'user', content: '附件', timestamp: Date.now(), attachments: [
        { id: 'a1', type: 'document', name: 'one.md', mimeType: 'text/markdown', size: 3, storedPath: one, contentSha256: createHash('sha256').update('one').digest('hex') },
        { id: 'a2', type: 'document', name: 'two.md', mimeType: 'text/markdown', size: 3, storedPath: two, contentSha256: createHash('sha256').update('two').digest('hex') },
      ] }),
    ].join('\n') + '\n')
    seededAssets = [
      { id: 'as-one', name: 'one.md', revision: 1 },
      { id: 'as-two', name: 'two.md', revision: 7 },
    ]

    const result = await makeFacade().uploadProjectFiles!({ paths: [one, two] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user')
    expect(result.payload.decisionKind).toBe('file_conflict')
    expect(result.payload.allowedOptionIds).toEqual(['replace_all', 'create_all', 'ignore'])
    expect(result.payload.fileConflicts).toEqual([
      { name: 'one.md', assetId: 'as-one', revision: 1 },
      { name: 'two.md', assetId: 'as-two', revision: 7 },
    ])
    expect(createdGrants).toHaveLength(0)
  })

  it('per-session mutex: a running transfer makes the next call fail honestly', async () => {
    const attached = join(fixtureRoot, 'mutex.md')
    writeFileSync(attached, 'x')
    seedAttachment({ id: 'a1', type: 'document', name: 'mutex.md', mimeType: 'text/markdown', size: 1, storedPath: attached, contentSha256: createHash('sha256').update('x').digest('hex') })
    // Seed a RUNNING job for this session (as if another transfer is live).
    const { registerChatTransferJob } = await import('../chat-transfer-registry')
    registerChatTransferJob({
      jobId: 'ct-live',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      items: [],
      controller: new AbortController(),
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      state: 'running',
    })
    const result = await makeFacade().uploadProjectFiles!({ paths: [attached] })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected refusal')
    expect(result.error).toBe('transfer_already_running')
    expect(createdGrants).toHaveLength(0)
  })

  it('edit-popover sessions are refused outright (D13 #12)', async () => {
    const filePath = join(fixtureRoot, 'pop.md')
    writeFileSync(filePath, 'x')
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, origin: 'edit-popover', productSpaceId: SPACE_ID, projectId: PROJECT_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })!
    const result = await facade.uploadProjectFiles!({ paths: [filePath] })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected refusal')
    expect(result.error).toBe('popover_session_unsupported')
  })

  // ---------------------------------------------------------------------------
  // POO-367 (PFU-14, 业务规则 4) as RESTORED by POO-373: the WHOLE session
  // directory (root included) skips the confirm card — real sessions write
  // plan files at the root. The session's RUNTIME-INTERNAL positions (the
  // registered host writes: transcript + sidecars/temps, api-error.json /
  // tool-metadata.json + atomic temps, host notes/audit files, the meta//
  // attachments//long_responses//downloads//tmp/ subtrees, hidden segments)
  // still ask; symlink escapes confirm because items carry their REAL path;
  // conflicts always ask.
  // ---------------------------------------------------------------------------

  it('PFU-14: a data/ artifact uploads DIRECTLY without a confirm card', async () => {
    // The Agent's own artifact area (POO-325): no attachment position, but
    // inside sessionDir/data — the exemption uploads it.
    const dataDir = join(sessionDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const generated = join(dataDir, '方案.md')
    writeFileSync(generated, 'agent generated in data dir')
    const sha = createHash('sha256').update('agent generated in data dir').digest('hex')

    const result = await makeFacade().uploadProjectFiles!({ paths: [generated] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected direct upload')
    expect(result.payload).toMatchObject({ total: 1, done: 1, failed: 0, skipped: 0 })
    expect(createdGrants).toHaveLength(1)
    expect(createdGrants[0]).toMatchObject({ mode: 'create', name: '方案.md', checksumSha256: sha })
    // No decision token exists — nothing went to the question path.
    expect('transferId' in result).toBe(false)
  })

  it('POO-373: a session-ROOT generated file uploads DIRECTLY (the data/-only narrowing is undone)', async () => {
    // Real sessions write plan files at the session root (e.g. 方案R1.md) —
    // the exemption covers the whole session directory again, and the
    // inferred mime rides the upload request (same table as the UI entry).
    const generated = join(sessionDir, '方案R1.md')
    writeFileSync(generated, 'agent generated at root')
    const sha = createHash('sha256').update('agent generated at root').digest('hex')

    const result = await makeFacade().uploadProjectFiles!({ paths: [generated] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected direct upload for a root-level file')
    expect(result.payload).toMatchObject({ total: 1, done: 1, failed: 0, skipped: 0 })
    expect(createdGrants).toHaveLength(1)
    expect(createdGrants[0]).toMatchObject({ mode: 'create', name: '方案R1.md', checksumSha256: sha, mime: 'text/markdown' })
    expect('transferId' in result).toBe(false)
  })

  it('POO-373: session.jsonl walks the confirm card (runtime internal files never免确认)', async () => {
    // The transcript itself lives at the root — a model reaching for it must
    // still ask even though the root is otherwise exempt.
    const transcript = join(sessionDir, 'session.jsonl')
    writeFileSync(transcript, '{"id":"header","type":"header"}\n')

    const result = await makeFacade().uploadProjectFiles!({ paths: [transcript] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user for session.jsonl')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('POO-373: session.jsonl SIDECARS walk the confirm card', async () => {
    const sidecar = join(sessionDir, 'session.jsonl.bak')
    writeFileSync(sidecar, 'sidecar bytes')

    const result = await makeFacade().uploadProjectFiles!({ paths: [sidecar] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user for a session.jsonl sidecar')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('POO-373 (P1-2): api-error.json / tool-metadata.json / notes.md walk the confirm card', async () => {
    // Host bookkeeping + the host-written notes file at the root (round-2
    // registry): each alone still asks. The registry resets between the
    // iterations — a landed upload_confirm question holds the session's
    // transfer mutex until its answer, and each iteration is a FRESH
    // question.
    for (const name of ['api-error.json', 'tool-metadata.json', 'notes.md']) {
      createdGrants = []
      resetChatTransferRegistryForTests()
      const host = join(sessionDir, name)
      writeFileSync(host, '{"host":true}')

      const result = await makeFacade().uploadProjectFiles!({ paths: [host] })
      expect(result.ok).toBe(true)
      if (!result.ok || result.status !== 'awaiting_user') throw new Error(`expected awaiting_user for ${name}`)
      expect(result.payload.decisionKind).toBe('upload_confirm')
      expect(createdGrants).toHaveLength(0)
    }
  })

  it('POO-373: files under the top-level meta/ tree walk the confirm card', async () => {
    mkdirSync(join(sessionDir, 'meta'), { recursive: true })
    const anchor = join(sessionDir, 'meta', 'pi-turn-anchors.json')
    writeFileSync(anchor, '{"anchors":[]}')

    const result = await makeFacade().uploadProjectFiles!({ paths: [anchor] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user for a meta/ file')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('POO-373: hidden (dot-prefixed) segments walk the confirm card', async () => {
    // The Agent runtime's own hidden state directories and root dotfiles.
    mkdirSync(join(sessionDir, '.pi-agent'), { recursive: true })
    const hidden = join(sessionDir, '.pi-agent', 'state.json')
    writeFileSync(hidden, '{"state":1}')
    const dotfile = join(sessionDir, '.hidden-plan.md')
    writeFileSync(dotfile, 'dot-prefixed')

    const result = await makeFacade().uploadProjectFiles!({ paths: [hidden, dotfile] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user for hidden paths')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('POO-373 (P1-2): the WHOLE session directory as the argument — the Agent file rides direct, every runtime position lands in the confirm set (never the direct chain)', async () => {
    // The model asks to upload the session directory ITSELF. The exemption
    // must NOT sweep the runtime files along: the root plan uploads in-turn,
    // while notes.md / api-error.json / the meta tree wait at upload_confirm
    // and the transcript is scanner-skipped (.jsonl is not an included
    // extension) — either way NOTHING runtime goes up without a question.
    writeFileSync(join(sessionDir, '方案.md'), 'the plan')
    writeFileSync(join(sessionDir, 'notes.md'), '{"host":true}')
    writeFileSync(join(sessionDir, 'api-error.json'), '{"error":null}')
    writeFileSync(join(sessionDir, 'session.jsonl'), '{"id":"header","type":"header"}\n')
    mkdirSync(join(sessionDir, 'meta'), { recursive: true })
    writeFileSync(join(sessionDir, 'meta', 'pi-turn-anchors.json'), '{"anchors":[]}')
    // All four remaining host-owned subtrees: each file must land in the
    // confirm set, never in the direct chain.
    mkdirSync(join(sessionDir, 'attachments'), { recursive: true })
    writeFileSync(join(sessionDir, 'attachments', 'copy.docx'), 'attachment copy bytes')
    mkdirSync(join(sessionDir, 'long_responses'), { recursive: true })
    writeFileSync(join(sessionDir, 'long_responses', 'turn-42.md'), 'spilled response')
    mkdirSync(join(sessionDir, 'downloads'), { recursive: true })
    writeFileSync(join(sessionDir, 'downloads', 'page.html'), '<html></html>')
    mkdirSync(join(sessionDir, 'tmp'), { recursive: true })
    writeFileSync(join(sessionDir, 'tmp', 'resized.png'), 'resized bytes')

    const result = await makeFacade().uploadProjectFiles!({ paths: [sessionDir] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user — runtime files must not ride the direct chain')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    // ONLY the Agent-authored plan went up without a question.
    expect(createdGrants.map(grant => grant.name)).toEqual(['方案.md'])
    // The confirm set carries every included runtime FILE, one by one (the
    // scanner's display names are basenames — the meta/ prefix only appears
    // on collisions; directories recurse without a manifest row).
    const manifestNames = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })?.manifest.map(item => item.name)
    expect(manifestNames).toEqual(expect.arrayContaining([
      'notes.md', 'api-error.json', 'pi-turn-anchors.json',
      'copy.docx', 'turn-42.md', 'page.html', 'resized.png',
    ]))
    expect(manifestNames).not.toContain('方案.md')
    // The transcript: scanner-skipped (binary_format), never uploaded, never asked.
    expect(result.payload.rows?.find(row => row.n === 'session.jsonl')).toMatchObject({ t: 'skipped', r: 'binary_format' })
  })

  // ---------------------------------------------------------------------------
  // Review round 2, P1-1: the folder branch must scan the boundary's REAL
  // path. A symlink INSIDE the session dir whose TARGET is outside (spelled
  // with a trailing slash, so lstat follows the link and the folder branch
  // runs) used to be scanned at the RAW spelling — entries were joined
  // LEXICALLY under the session dir and outside files rode the exemption.
  // ---------------------------------------------------------------------------

  it('POO-373 (P1-1): a symlinked directory spelled WITH a trailing slash scans its REAL (outside) root — entries confirm', async () => {
    const escapeTarget = join(fixtureRoot, 'escape-slash')
    mkdirSync(escapeTarget, { recursive: true })
    writeFileSync(join(escapeTarget, 'x.md'), 'bytes outside the session')
    await symlinkSync(escapeTarget, join(sessionDir, 'linkdir'))

    // The trailing slash forces lstat onto the TARGET — the folder branch.
    const result = await makeFacade().uploadProjectFiles!({ paths: [`${join(sessionDir, 'linkdir')}/`] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user — the escape must not ride the exemption')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.kind).toBe('upload_confirm')
    expect(token?.manifest.map(item => item.name)).toEqual(['x.md'])
  })

  it('POO-373 (P1-1): a SUBDIRECTORY reached through the symlink scans the real outside root — entries confirm', async () => {
    const escapeTarget = join(fixtureRoot, 'escape-sub')
    mkdirSync(join(escapeTarget, 'sub'), { recursive: true })
    writeFileSync(join(escapeTarget, 'sub', 'y.md'), 'deeper outside bytes')
    await symlinkSync(escapeTarget, join(sessionDir, 'linkdir2'))

    const result = await makeFacade().uploadProjectFiles!({ paths: [join(sessionDir, 'linkdir2', 'sub')] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user — the nested escape must confirm')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.kind).toBe('upload_confirm')
    expect(token?.manifest.map(item => item.name)).toEqual(['y.md'])
  })

  it('POO-373 (P2-1): the session path behind a SYMLINKED WORKSPACE ancestor still exempts in-session artifacts', async () => {
    // The real P2-1 shape: the WORKSPACE root above the session dir is
    // itself a symlink, so the raw getSessionPath / artifact-roots spelling
    // never lexically contains the items' REAL paths (which fold the
    // ancestor) — the exemption would silently die. The facade folds
    // ANCESTOR links of each root (the root's own final segment stays
    // spelled — see the F1 symlink case), so the artifact uploads directly.
    const realWsRoot = mkdtempSync(join(homedir(), '.polo-poo373-wsreal-'))
    const linkRoot = mkdtempSync(join(homedir(), '.polo-poo373-wslink-'))
    try {
      const wsLink = join(linkRoot, 'ws-link')
      await symlinkSync(realWsRoot, wsLink)
      // The storage layout spelled THROUGH the link (the session dir itself
      // is a REAL directory at the end of the ancestor chain).
      const storageRootSpelling = join(wsLink, 'project-sessions', PROJECT_ID, 'sessions', SESSION_ID)
      mkdirSync(storageRootSpelling, { recursive: true })
      writeFileSync(join(storageRootSpelling, '方案R1.md'), 'plan behind the linked workspace')

      const linkedDeps = {
        sessionManager: {
          getSessions: () => [
            { id: SESSION_ID, name: SESSION_TITLE, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID },
          ],
          getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
          getSessionPath: (candidate: string) => (candidate === SESSION_ID ? storageRootSpelling : null),
          getSessionArtifactRoots: () => [storageRootSpelling],
        },
        platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      } as unknown as HandlerDeps<ISessionManager>
      const facade = createProjectContextToolFacade({
        deps: linkedDeps,
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        emitChatTransferProgress: event => progressEvents.push(event),
      })
      expect(facade).not.toBeNull()

      const result = await facade!.uploadProjectFiles!({ paths: [join(storageRootSpelling, '方案R1.md')] })
      expect(result.ok).toBe(true)
      if (!result.ok || result.status !== 'uploaded') throw new Error('expected the linked-workspace spelling to keep the exemption alive')
      expect(createdGrants.map(grant => grant.name)).toEqual(['方案R1.md'])
      expect('transferId' in result).toBe(false)
    } finally {
      rmSync(realWsRoot, { recursive: true, force: true })
      rmSync(linkRoot, { recursive: true, force: true })
    }
  })

  it('PFU-14 (P2-7d/ancestral): a symlinked ancestor INSIDE data/ pointing OUTSIDE confirms', async () => {
    // The link directory lives in data/ but its TARGET is elsewhere: the
    // uploaded file's REAL path resolves through the ancestor link and is
    // NOT inside data/ → confirm card (the escape does not inherit the
    // exemption from the link's spelling).
    const dataDir = join(sessionDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const escapeTarget = join(fixtureRoot, 'escape-out')
    mkdirSync(escapeTarget, { recursive: true })
    writeFileSync(join(escapeTarget, 'x.md'), 'bytes outside data')
    await symlinkSync(escapeTarget, join(dataDir, 'linkdir'))

    const result = await makeFacade().uploadProjectFiles!({ paths: [join(dataDir, 'linkdir', 'x.md')] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected the ancestral escape to confirm')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('PFU-14 (P2-7d/ancestral): a symlinked ancestor pointing INTO data/ uploads directly', async () => {
    // The mirror case: the file is reached through an outer link, but its
    // REAL path resolves INSIDE sessionDir/data — the bytes genuinely live
    // in the Agent's artifact area → direct upload (real-path authority,
    // not the requested spelling).
    const dataDir = join(sessionDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, '真身.md'), 'bytes inside data')
    const outerDir = join(fixtureRoot, 'outer-linkdir')
    mkdirSync(outerDir, { recursive: true })
    await symlinkSync(dataDir, join(outerDir, 'into-data'))

    const result = await makeFacade().uploadProjectFiles!({ paths: [join(outerDir, 'into-data', '真身.md')] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected the into-data real path to be exempt')
    expect(createdGrants.map(grant => grant.name)).toEqual(['真身.md'])
    expect('transferId' in result).toBe(false)
  })

  it('PFU-14 (P2-7d): a SYMLINK argument (escape or not) never rides the exemption — fail closed', async () => {
    // lstat does not follow links, so a symlink ARGUMENT is neither a
    // directory nor a file: the item FAILS outright — it can never reach the
    // data/ exemption NOR the confirm card. Pinned in both target states:
    const dataDir = join(sessionDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    // (1) target inside allowed dirs (the session dir, outside data/):
    const insideTarget = join(sessionDir, 'attachments-store')
    mkdirSync(insideTarget, { recursive: true })
    writeFileSync(join(insideTarget, 'leak.md'), 'leaked bytes')
    const insideLink = join(dataDir, 'link-inside.md')
    await symlinkSync(join(insideTarget, 'leak.md'), insideLink)
    // (2) target OUTSIDE the session dir entirely:
    const outsideLink = join(dataDir, 'link-outside.md')
    await symlinkSync(join(fixtureRoot, 'nonexistent-external.md'), outsideLink)

    const result = await makeFacade().uploadProjectFiles!({ paths: [insideLink, outsideLink] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected the terminal snapshot')
    // No grants (nothing uploaded through the exemption), no decision token,
    // and BOTH rows report the honest failure.
    expect(createdGrants).toHaveLength(0)
    expect('transferId' in result).toBe(false)
    expect(result.payload.rows?.find(row => row.n === 'link-inside.md')).toMatchObject({ t: 'failed' })
    expect(result.payload.rows?.find(row => row.n === 'link-outside.md')).toMatchObject({ t: 'failed' })
  })

  it('PFU-14 mixed: the data/ artifact uploads in-turn, the FOREIGN file still waits at upload_confirm', async () => {
    const dataDir = join(sessionDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const inSession = join(dataDir, '本轮方案.md')
    const foreign = join(fixtureRoot, '外部.md')
    writeFileSync(inSession, 'inside the data dir')
    writeFileSync(foreign, 'outside the session dir')

    const result = await makeFacade().uploadProjectFiles!({ paths: [inSession, foreign] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user for the foreign file')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    // The exempt item already uploaded; only the foreign item is decided.
    expect(createdGrants.map(grant => grant.name)).toEqual(['本轮方案.md'])
    expect(result.payload.rows?.find(row => row.n === '本轮方案.md')).toMatchObject({ t: 'done' })
    expect(result.payload.rows?.find(row => row.n === '外部.md')).toMatchObject({ t: 'pending' })
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.kind).toBe('upload_confirm')
    expect(token?.manifest.map(item => item.name)).toEqual(['外部.md'])
  })

  it('PFU-14: a data/ artifact CLASHING with an existing asset still asks file_conflict', async () => {
    const dataDir = join(sessionDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const clashing = join(dataDir, '已有.md')
    writeFileSync(clashing, 'clashing bytes')
    seededAssets = [{ id: 'as-clash', name: '已有.md', revision: 7 }]

    const result = await makeFacade().uploadProjectFiles!({ paths: [clashing] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected the conflict question')
    expect(result.payload.decisionKind).toBe('file_conflict')
    expect(createdGrants).toHaveLength(0)
    expect(result.payload.fileConflicts).toEqual([{ name: '已有.md', assetId: 'as-clash', revision: 7 }])
  })
  // ---------------------------------------------------------------------------
  // POO-373 F1 — the exemption judges EVERY artifact root. Release evidence:
  // the Agent writes into the LEGACY layout dir `{workspaceRoot}/sessions/
  // {id}` (the backend's dataFolderPath/plansFolderPath fallback) while
  // session.jsonl / attachments / downloads live in the project STORAGE dir
  // (`getSessionPath`). makeDeps reports both roots like the real
  // SessionManager now does.
  // ---------------------------------------------------------------------------

  it('POO-373 (F1): files under the LEGACY layout dir upload DIRECTLY (root / data / plans)', async () => {
    const legacyRoot = join(workspaceRoot, 'sessions', SESSION_ID)
    mkdirSync(legacyRoot, { recursive: true })
    writeFileSync(join(legacyRoot, '方案R1.md'), 'plan at the legacy root')
    mkdirSync(join(legacyRoot, 'data'), { recursive: true })
    writeFileSync(join(legacyRoot, 'data', 'agent.json'), '{"agent":1}')
    mkdirSync(join(legacyRoot, 'plans'), { recursive: true })
    writeFileSync(join(legacyRoot, 'plans', 'step.md'), 'plan step')

    const result = await makeFacade().uploadProjectFiles!({ paths: [
      join(legacyRoot, '方案R1.md'),
      join(legacyRoot, 'data', 'agent.json'),
      join(legacyRoot, 'plans', 'step.md'),
    ] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected the legacy-layout artifacts to upload directly')
    expect(result.payload).toMatchObject({ total: 3, done: 3, failed: 0, skipped: 0 })
    expect(createdGrants.map(grant => grant.name).sort()).toEqual(['agent.json', 'step.md', '方案R1.md'])
    expect('transferId' in result).toBe(false)
  })

  it('POO-373 (F1): the STORAGE dir keeps exempting its data/ artifacts', async () => {
    mkdirSync(join(sessionDir, 'data'), { recursive: true })
    const stored = join(sessionDir, 'data', 'storage-artifact.md')
    writeFileSync(stored, 'artifact in the storage layout')

    const result = await makeFacade().uploadProjectFiles!({ paths: [stored] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected the storage-layout artifact to upload directly')
    expect(createdGrants.map(grant => grant.name)).toEqual(['storage-artifact.md'])
    expect('transferId' in result).toBe(false)
  })

  it('POO-373 (F1): runtime internals under EITHER root walk the confirm card', async () => {
    const legacyRoot = join(workspaceRoot, 'sessions', SESSION_ID)
    mkdirSync(legacyRoot, { recursive: true })
    writeFileSync(join(legacyRoot, 'session.jsonl'), '{"id":"header","type":"header"}\n')
    mkdirSync(join(sessionDir, 'attachments'), { recursive: true })
    writeFileSync(join(sessionDir, 'attachments', 'copy.docx'), 'attachment copy bytes')
    mkdirSync(join(legacyRoot, 'downloads'), { recursive: true })
    writeFileSync(join(legacyRoot, 'downloads', 'page.html'), '<html></html>')
    mkdirSync(join(sessionDir, '.pi-agent'), { recursive: true })
    writeFileSync(join(sessionDir, '.pi-agent', 'state.json'), '{"state":1}')

    const result = await makeFacade().uploadProjectFiles!({ paths: [
      join(legacyRoot, 'session.jsonl'),
      join(sessionDir, 'attachments', 'copy.docx'),
      join(legacyRoot, 'downloads', 'page.html'),
      join(sessionDir, '.pi-agent', 'state.json'),
    ] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user for internals under either root')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
    const token = consumeUploadDecisionToken(result.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })
    expect(token?.manifest.map(item => item.name).sort()).toEqual(['copy.docx', 'page.html', 'session.jsonl', 'state.json'])
  })

  it('POO-373 (F1): files OUTSIDE both roots walk the confirm card', async () => {
    const foreign = join(fixtureRoot, '外部.md')
    writeFileSync(foreign, 'outside both artifact roots')

    const result = await makeFacade().uploadProjectFiles!({ paths: [foreign] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user outside both roots')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  it('POO-373 (F1): the LEGACY dir itself a SYMLINK outside — its files confirm', async () => {
    const escapeTarget = join(fixtureRoot, 'legacy-escape')
    mkdirSync(escapeTarget, { recursive: true })
    writeFileSync(join(escapeTarget, '外逃.md'), 'bytes parked behind the legacy link')
    // Replace the legacy-layout dir spelling with a symlink to the outside.
    const legacyRoot = join(workspaceRoot, 'sessions', SESSION_ID)
    mkdirSync(join(workspaceRoot, 'sessions'), { recursive: true })
    await symlinkSync(escapeTarget, legacyRoot)

    const result = await makeFacade().uploadProjectFiles!({ paths: [join(legacyRoot, '外逃.md')] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'awaiting_user') throw new Error('expected awaiting_user — the legacy link must not import the exemption')
    expect(result.payload.decisionKind).toBe('upload_confirm')
    expect(createdGrants).toHaveLength(0)
  })

  // ---------------------------------------------------------------------------
  // POO-373 F2 — a CANCELLED confirm card must not hold the per-session
  // upload mutex. The old cancel left the job `running` with every item
  // cancelled until the registry TTL (~24h), so the next upload refused with
  // transfer_already_running; the fixed cancel lands the job terminal.
  // ---------------------------------------------------------------------------

  it('POO-373 (F2): the post-cancel job shape does NOT hold the upload mutex; the old stuck shape still refuses', async () => {
    const attached = join(fixtureRoot, '重传.md')
    writeFileSync(attached, 'retry after cancel')
    const sha = createHash('sha256').update('retry after cancel').digest('hex')
    seedAttachment({ id: 'a1', type: 'document', name: '重传.md', mimeType: 'text/markdown', size: 18, storedPath: attached, contentSha256: sha })

    // The OLD stuck shape — exactly what the pre-F2 cancel left behind: a
    // RUNNING job whose items are all cancelled. The facade refuses the
    // session's next upload with transfer_already_running (the pinned,
    // user-visible bug surface this card removes).
    const now = Date.now()
    const stuckItems = [{ id: 'it-1', sourcePath: attached, name: '重传.md', sizeBytes: 18, status: 'cancelled' as const, isUserAttachment: false }]
    registerChatTransferJob({
      jobId: 'ct-stuck-cancel',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      items: stuckItems,
      controller: new AbortController(),
      createdAt: now,
      expiresAt: now + 60_000,
      state: 'running',
    })
    const stuck = await makeFacade().uploadProjectFiles!({ paths: [attached] })
    expect(stuck.ok).toBe(false)
    if (stuck.ok) throw new Error('expected the stuck shape to refuse')
    expect(stuck.error).toBe('transfer_already_running')

    // The POST-cancel shape — what the fixed cancel leaves: the SAME job
    // landed terminal. The mutex is free and the identical upload proceeds.
    resetChatTransferRegistryForTests()
    registerChatTransferJob({
      jobId: 'ct-settled-cancel',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      items: stuckItems,
      controller: new AbortController(),
      createdAt: now,
      expiresAt: now + 60_000,
      state: 'terminal',
      terminalStatus: 'cancelled',
    })
    const after = await makeFacade().uploadProjectFiles!({ paths: [attached] })
    expect(after.ok).toBe(true)
    if (!after.ok || after.status !== 'uploaded') throw new Error('expected the user attachment to upload after the mutex was released')
    expect(after.payload).toMatchObject({ total: 1, done: 1 })
    expect(createdGrants.map(grant => grant.name)).toEqual(['重传.md'])
  })

  // ---------------------------------------------------------------------------
  // POO-373 (追加3) — the no-executor leak surfaces. Each registered the job
  // `running` and then exited WITHOUT an executor pass: the snapshot branch
  // (A) and a post-registration throw on the question path (B3; B2 lives at
  // the SessionManager boundary). Each would hold the session's upload
  // mutex until the 24h registry TTL.
  // ---------------------------------------------------------------------------

  it('POO-373 (追加3 A): an all-failed manifest lands the job terminal and releases the session mutex', async () => {
    // Neither path exists — both items fail at the boundary (source_unreadable).
    const missingOne = join(fixtureRoot, 'missing-a.md')
    const missingTwo = join(fixtureRoot, 'missing-b.md')

    const result = await makeFacade().uploadProjectFiles!({ paths: [missingOne, missingTwo] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected the failed snapshot')
    expect(result.payload).toMatchObject({ total: 2, failed: 2, done: 0 })
    // The snapshot's status and the job's terminal status AGREE.
    expect(result.payload.status).toBe('failed')
    const job = getChatTransferJob(result.jobId)
    expect(job?.state).toBe('terminal')
    expect(job?.terminalStatus).toBe('failed')
    // The mutex is released — a second upload in the SAME session proceeds
    // instead of refusing transfer_already_running.
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    const second = await makeFacade().uploadProjectFiles!({ paths: [missingOne] })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error(`expected the second call to proceed, got ${(second as { error?: string }).error}`)
  })

  it('POO-373 (追加3 A): an all-skipped batch (only hidden files) releases the session mutex too', async () => {
    const folder = join(fixtureRoot, 'hidden-only')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '.hidden.md'), 'h')
    writeFileSync(join(folder, '.DS_Store'), 'x')

    const result = await makeFacade().uploadProjectFiles!({ paths: [folder] })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'uploaded') throw new Error('expected the skipped snapshot')
    expect(result.payload).toMatchObject({ total: 2, skipped: 2, done: 0, failed: 0 })
    // The snapshot's status and the job's terminal status AGREE (the
    // existing no-failures wording of terminalStatusOf).
    const job = getChatTransferJob(result.jobId)
    expect(job?.state).toBe('terminal')
    expect(job?.terminalStatus).toBe('done')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
  })

  it('POO-373 (追加3 B3): a throwing progress observer on the question path rejects AND leaves no running job', async () => {
    const attached = join(fixtureRoot, 'boom.md')
    writeFileSync(attached, 'attached bytes')
    const foreign = join(fixtureRoot, 'watched.md')
    writeFileSync(foreign, 'generated bytes')
    const sha = createHash('sha256').update('attached bytes').digest('hex')
    seedAttachment({ id: 'a1', type: 'document', name: 'boom.md', mimeType: 'text/markdown', size: 14, storedPath: attached, contentSha256: sha })

    const explodingFacade = createProjectContextToolFacade({
      deps: makeDeps(),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitChatTransferProgress: () => {
        throw new Error('progress sink exploded')
      },
    })
    expect(explodingFacade).not.toBeNull()
    // The direct pass runs through the exploding observer — the facade
    // surfaces the error instead of a snapshot…
    await expect(explodingFacade!.uploadProjectFiles!({ paths: [attached, foreign] })).rejects.toThrow('progress sink exploded')
    // …and the registered job did NOT strand running (mutex released).
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
  })
})
