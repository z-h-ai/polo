// POO-332 T2 — the chat-transfer registry: the D6 user-attachment judgment
// (path + content-hash re-check, folder positions by directory), the one-pull
// same-name check with frozen id+revision bindings, the per-session job
// table's cancel/retry acceptance semantics, and the chunked+async size/sha256
// pass (POO-330's discipline — the main process never holds the whole file).
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  beginChatTransferCancel,
  beginChatTransferRetry,
  collectUserAttachmentIndex,
  consumeUploadDecisionToken,
  createChatTransferProgressThrottle,
  dropUploadDecisionToken,
  fetchSameNameAssetIndex,
  getChatTransferJob,
  getChatTransferJobByTransferId,
  getRunningChatTransferJobForSession,
  getUploadDecisionToken,
  judgeUserAttachment,
  manifestItemsOf,
  matchSameNameConflicts,
  registerChatTransferJob,
  registerUploadDecisionToken,
  resetChatTransferRegistryForTests,
  resolveChatTransferJob,
  streamFileSizeAndSha256,
  CHAT_TRANSFER_REGISTRATION_TTL_MS,
  type ChatTransferItem,
} from '../chat-transfer-registry'
import { readSessionMessages } from '@polo-ai/shared/sessions/jsonl'

const SCOPE = {
  sessionId: 'sess-ct-reg-1',
  workspaceId: 'ws-ct-reg-1',
  productSpaceId: 'space-1',
  projectId: 'prj-1',
}

function makeItem(partial: Partial<ChatTransferItem> & { name: string; sourcePath: string }): ChatTransferItem {
  return {
    id: `it-${Math.random().toString(36).slice(2, 8)}`,
    status: 'pending',
    isUserAttachment: false,
    ...partial,
  }
}

function makeJob(overrides: Partial<Parameters<typeof registerChatTransferJob>[0]> = {}) {
  const now = Date.now()
  return registerChatTransferJob({
    jobId: `ct-${Math.random().toString(36).slice(2, 10)}`,
    sessionId: SCOPE.sessionId,
    workspaceId: SCOPE.workspaceId,
    productSpaceId: SCOPE.productSpaceId,
    projectId: SCOPE.projectId,
    items: [],
    controller: new AbortController(),
    createdAt: now,
    expiresAt: now + CHAT_TRANSFER_REGISTRATION_TTL_MS,
    state: 'running',
    ...overrides,
  })
}

describe('POO-332 T2: chunked + async size/sha256', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'polo-ct-hash-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    resetChatTransferRegistryForTests()
  })

  it('hashes a multi-chunk file to the same digest as a whole-read and reports the size', async () => {
    // 2.5 MB — well over the 1 MiB chunk, so the loop runs several blocks.
    const bytes = Buffer.alloc(2.5 * 1024 * 1024)
    for (let i = 0; i < bytes.length; i += 4096) bytes.write(`block${i % 7}`, i)
    const filePath = join(root, 'big.bin')
    writeFileSync(filePath, bytes)

    const result = await streamFileSizeAndSha256(filePath)
    const expected = createHash('sha256').update(bytes).digest('hex')
    expect(result.sha256).toBe(expected)
    expect(result.size).toBe(bytes.length)
  })

  it('hashes an empty file without reading it whole', async () => {
    const filePath = join(root, 'empty.bin')
    writeFileSync(filePath, Buffer.alloc(0))
    const result = await streamFileSizeAndSha256(filePath)
    expect(result.size).toBe(0)
    expect(result.sha256).toBe(createHash('sha256').digest('hex'))
  })

  it('refuses to start when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(streamFileSizeAndSha256(join(root, 'x.bin'), { signal: controller.signal }))
      .rejects.toMatchObject({ code: 'aborted' })
  })
})

describe('POO-332 T2: the user-attachment judgment (D6 — the ONLY免确认 basis)', () => {
  let root: string
  let sessionDir: string
  let sessionFile: string

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), '.polo-poo332-judge-'))
    sessionDir = mkdtempSync(join(homedir(), '.polo-poo332-sess-'))
    sessionFile = join(sessionDir, 'session.jsonl')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(sessionDir, { recursive: true, force: true })
    resetChatTransferRegistryForTests()
  })

  function writeSessionFile(lines: unknown[]): void {
    const content = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
    writeFileSync(sessionFile, content)
  }

  it('accepts a stored-path hit WITHOUT a stored hash (old attachments — path comparison only)', async () => {
    const storedPath = join(root, 'notes.md')
    writeFileSync(storedPath, 'hello')
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '看这个', attachments: [{ id: 'a1', type: 'document', name: 'notes.md', mimeType: 'text/markdown', size: 5, storedPath }] },
    ])
    const index = collectUserAttachmentIndex(sessionFile)
    const judgment = await judgeUserAttachment(storedPath, index)
    expect(judgment.isUserAttachment).toBe(true)
    expect(judgment.uploadPath).toBe(storedPath)
    // The fresh hash rides the judgment — the create grant binds it.
    expect(judgment.sha256).toBe(createHash('sha256').update('hello').digest('hex'))
    expect(judgment.hashMismatch).toBeUndefined()
  })

  it('accepts a hit whose recomputed hash matches the stored contentSha256', async () => {
    const storedPath = join(root, 'report.pdf')
    const bytes = Buffer.from('pdf-bytes')
    writeFileSync(storedPath, bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '附件', attachments: [{ id: 'a1', type: 'document', name: 'report.pdf', mimeType: 'application/pdf', size: bytes.length, storedPath, contentSha256: sha }] },
    ])
    const index = collectUserAttachmentIndex(sessionFile)
    const judgment = await judgeUserAttachment(storedPath, index)
    expect(judgment.isUserAttachment).toBe(true)
    expect(judgment.sha256).toBe(sha)
  })

  it('REFUSES免确认 when the stored copy was rewritten (hash mismatch → confirm)', async () => {
    const storedPath = join(root, 'tampered.md')
    writeFileSync(storedPath, 'original bytes')
    const sha = createHash('sha256').update('original bytes').digest('hex')
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '附件', attachments: [{ id: 'a1', type: 'document', name: 'tampered.md', mimeType: 'text/markdown', size: 14, storedPath, contentSha256: sha }] },
    ])
    // The session dir is model-writable: rewrite the copy behind the judgment.
    writeFileSync(storedPath, 'rewritten by the model')
    const index = collectUserAttachmentIndex(sessionFile)
    const judgment = await judgeUserAttachment(storedPath, index)
    // 「最容易做错的地方」#12: a path match alone must NOT免确认 here.
    expect(judgment.isUserAttachment).toBe(false)
    expect(judgment.hashMismatch).toBe(true)
  })

  it('prefers the compressed image ORIGINAL as the upload path (originalPath first)', async () => {
    const storedPath = join(root, 'photo_small.png')
    const originalPath = join(root, 'photo_original.png')
    writeFileSync(storedPath, 'resized bytes')
    writeFileSync(originalPath, 'original bytes')
    const originalSha = createHash('sha256').update('original bytes').digest('hex')
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '图', attachments: [{ id: 'a1', type: 'image', name: 'photo.png', mimeType: 'image/png', size: 13, storedPath, originalPath, contentSha256: originalSha, wasResized: true }] },
    ])
    const index = collectUserAttachmentIndex(sessionFile)
    // The judgment may be reached through EITHER path — both key into the index.
    for (const asked of [storedPath, originalPath]) {
      const judgment = await judgeUserAttachment(asked, index)
      expect(judgment.isUserAttachment).toBe(true)
      expect(judgment.uploadPath).toBe(originalPath)
      expect(judgment.sha256).toBe(originalSha)
    }
  })

  it('rejects a path with no persisted basis (miss)', async () => {
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '没有附件', attachments: [] },
    ])
    const index = collectUserAttachmentIndex(sessionFile)
    const judgment = await judgeUserAttachment(join(root, 'unrelated.md'), index)
    expect(judgment.isUserAttachment).toBe(false)
    expect(judgment.uploadPath).toBeUndefined()
  })

  it('never免确认 without a persisted session file (empty index)', async () => {
    const index = collectUserAttachmentIndex(join(sessionDir, 'missing.jsonl'))
    expect(index.files.size).toBe(0)
    expect(index.folders.size).toBe(0)
    const judgment = await judgeUserAttachment(join(root, 'x.md'), index)
    expect(judgment.isUserAttachment).toBe(false)
  })

  it('matches a folder POSITION by directory comparison', async () => {
    const folderPath = join(root, '设计稿')
    mkdirSync(folderPath, { recursive: true })
    writeFileSync(join(folderPath, 'a.md'), 'x')
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '文件夹', attachments: [{ id: 'a1', type: 'folder', name: '设计稿', mimeType: 'inode/directory', size: 1, fileCount: 1, storedPath: folderPath, sourcePath: folderPath }] },
    ])
    const index = collectUserAttachmentIndex(sessionFile)
    const judgment = await judgeUserAttachment(folderPath, index)
    expect(judgment.isUserAttachment).toBe(true)
    expect(index.folders.size).toBe(1)
  })

  it('reads the persisted messages through the SAME jsonl reader (portability contract intact)', () => {
    const storedPath = join(root, 'x.md')
    writeFileSync(storedPath, 'x')
    writeSessionFile([
      { id: 'header', type: 'header' },
      { id: 'm1', type: 'user', content: '附件', attachments: [{ id: 'a1', type: 'document', name: 'x.md', mimeType: 'text/markdown', size: 1, storedPath }] },
    ])
    const messages = readSessionMessages(sessionFile)
    expect(messages).toHaveLength(1)
    expect((messages[0] as { attachments?: unknown[] }).attachments).toHaveLength(1)
  })
})

describe('POO-332 T2: the same-name check (one paged pull, exact case-sensitive)', () => {
  afterEach(() => resetChatTransferRegistryForTests())

  it('pages to the end and keeps the FIRST binding per name', async () => {
    const pages = [
      { assets: [{ id: 'a-1', name: '报告.md', revision: 3 }, { id: 'a-2', name: 'Cover.png', revision: 1 }], nextCursor: 'c2' },
      { assets: [{ id: 'a-3', name: '报告.md', revision: 9 }, { id: 'a-4', name: 'COVER.png', revision: 2 }], nextCursor: undefined },
    ]
    let calls = 0
    const index = await fetchSameNameAssetIndex(async (query) => {
      calls += 1
      expect(query.limit).toBe(100)
      return pages[calls - 1]!
    })
    expect(calls).toBe(2)
    expect(index.get('报告.md')).toEqual({ assetId: 'a-1', revision: 3 })
    expect(index.get('Cover.png')).toEqual({ assetId: 'a-2', revision: 1 })
    // Case-sensitive (P3): COVER.png is a DIFFERENT name.
    expect(index.get('COVER.png')).toEqual({ assetId: 'a-4', revision: 2 })
    expect(index.get('cover.png')).toBeUndefined()
  })

  it('binds conflicts with the FROZEN id+revision and leaves non-pending rows alone', () => {
    const items = [
      makeItem({ name: '报告.md', sourcePath: '/x/报告.md' }),
      makeItem({ name: 'Cover.png', sourcePath: '/x/Cover.png' }),
      makeItem({ name: 'gone.md', sourcePath: '/x/gone.md', status: 'skipped', reason: 'hidden' }),
    ]
    const index = new Map([
      ['报告.md', { assetId: 'a-1', revision: 3 }],
      ['gone.md', { assetId: 'a-9', revision: 1 }],
    ])
    const conflicts = matchSameNameConflicts(items, index)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]!.item.name).toBe('报告.md')
    expect(conflicts[0]!.binding).toEqual({ assetId: 'a-1', revision: 3 })
    // The binding freezes onto the item for the pending decision.
    conflicts[0]!.item.replaceAssetId = conflicts[0]!.binding.assetId
    conflicts[0]!.item.replaceExpectedRevision = conflicts[0]!.binding.revision
    expect(fileConflictsShape(items)).toEqual([{ name: '报告.md', assetId: 'a-1', revision: 3 }])
  })

  function fileConflictsShape(items: ChatTransferItem[]): Array<{ name: string; assetId: string; revision: number }> {
    return manifestItemsOf(items)
      .filter(item => item.replaceAssetId !== undefined)
      .map(item => ({ name: item.name, assetId: item.replaceAssetId as string, revision: item.replaceExpectedRevision as number }))
  }
})

describe('POO-332 T2: the job table (mutex, cancel acceptance, retry acceptance, TTL)', () => {
  afterEach(() => resetChatTransferRegistryForTests())

  it('surfaces the ONE running job per session and refuses nothing else', () => {
    const running = makeJob()
    const terminal = makeJob({ state: 'terminal', terminalStatus: 'done' })
    expect(getRunningChatTransferJobForSession(SCOPE.sessionId)?.jobId).toBe(running.jobId)
    expect(terminal.state).toBe('terminal')
    expect(getRunningChatTransferJobForSession('other-session')).toBeNull()
  })

  it('cancel acceptance: started (abort fired) / not_found / not_running — and never waits', () => {
    const job = makeJob()
    expect(beginChatTransferCancel(job.jobId, SCOPE)).toBe('started')
    expect(job.cancelRequested).toBe(true)
    expect(job.controller.signal.aborted).toBe(true)
    // Second cancel on the now-cancel-requested (still 'running') job — the
    // executor owns the terminal transition, acceptance stays idempotent.
    expect(beginChatTransferCancel(job.jobId, SCOPE)).toBe('started')
    // Unknown id → not_found.
    expect(beginChatTransferCancel('ct-none', SCOPE)).toBe('not_found')
    // Cross-session id → not_found (the scope guard).
    expect(beginChatTransferCancel(job.jobId, { ...SCOPE, sessionId: 'sess-other' })).toBe('not_found')
    // Terminal job → not_running.
    const done = makeJob({ state: 'terminal', terminalStatus: 'done' })
    expect(beginChatTransferCancel(done.jobId, SCOPE)).toBe('not_running')
  })

  it('retry acceptance: only failed items re-arm, done/skipped stay, no failed → not_running', () => {
    const job = makeJob({
      items: [
        makeItem({ name: 'a.md', sourcePath: '/a.md', status: 'done', assetId: 'as-1', version: 2 }),
        makeItem({ name: 'b.md', sourcePath: '/b.md', status: 'failed', reason: 'service_unavailable' }),
        makeItem({ name: 'c.md', sourcePath: '/c.md', status: 'skipped', reason: 'hidden' }),
      ],
      state: 'terminal',
      terminalStatus: 'partial',
    })
    const outcome = beginChatTransferRetry(job.jobId, SCOPE)
    expect(outcome.status).toBe('started')
    if (outcome.status !== 'started') throw new Error('expected started')
    expect(outcome.job.state).toBe('running')
    expect(outcome.job.terminalStatus).toBeUndefined()
    expect(outcome.job.items.find(i => i.name === 'a.md')).toMatchObject({ status: 'done', assetId: 'as-1' })
    expect(outcome.job.items.find(i => i.name === 'b.md')).toMatchObject({ status: 'pending', reason: undefined })
    expect(outcome.job.items.find(i => i.name === 'c.md')).toMatchObject({ status: 'skipped', reason: 'hidden' })
    expect(outcome.job.controller.signal.aborted).toBe(false)
    // A retry pass on a RUNNING job is refused.
    expect(beginChatTransferRetry(job.jobId, SCOPE).status).toBe('not_running')
  })

  it('retry: nothing to retry → not_running; unknown/cross-session → not_found', () => {
    const allDone = makeJob({ items: [makeItem({ name: 'a.md', sourcePath: '/a.md', status: 'done' })], state: 'terminal', terminalStatus: 'done' })
    expect(beginChatTransferRetry(allDone.jobId, SCOPE).status).toBe('not_running')
    expect(beginChatTransferRetry('ct-none', SCOPE).status).toBe('not_found')
    const partial = makeJob({ items: [makeItem({ name: 'b.md', sourcePath: '/b.md', status: 'failed' })], state: 'terminal', terminalStatus: 'failed' })
    expect(beginChatTransferRetry(partial.jobId, { ...SCOPE, sessionId: 'sess-other' }).status).toBe('not_found')
  })

  it('expired jobs are swept (24h TTL)', () => {
    const job = makeJob({ expiresAt: Date.now() - 1 })
    expect(getChatTransferJob(job.jobId)).toBeNull()
    expect(getRunningChatTransferJobForSession(SCOPE.sessionId)).toBeNull()
  })

  it('POO-332 T4: jobs resolve by jobId OR transferId (the marker carries the token id)', () => {
    const job = makeJob({ transferId: 'dt-mixed' })
    expect(getChatTransferJob(job.jobId)?.jobId).toBe(job.jobId)
    expect(getChatTransferJobByTransferId('dt-mixed')?.jobId).toBe(job.jobId)
    expect(getChatTransferJobByTransferId('dt-none')).toBeNull()
    // The retry/cancel resolver accepts BOTH id spellings.
    expect(resolveChatTransferJob(job.jobId)?.jobId).toBe(job.jobId)
    expect(resolveChatTransferJob('dt-mixed')?.jobId).toBe(job.jobId)
    expect(resolveChatTransferJob('dt-none')).toBeNull()
    // A job WITHOUT a transferId resolves by jobId only.
    const bare = makeJob()
    expect(resolveChatTransferJob(bare.jobId)?.jobId).toBe(bare.jobId)
  })
})

describe('POO-332 T2: the upload decision token (D6 — bindings, manifest, one-shot)', () => {
  afterEach(() => resetChatTransferRegistryForTests())

  it('consumes one-shot within scope and refuses replays, drift and expiry', () => {
    const token = registerUploadDecisionToken({
      transferId: 'dt-1',
      kind: 'file_conflict',
      sessionId: SCOPE.sessionId,
      workspaceId: SCOPE.workspaceId,
      productSpaceId: SCOPE.productSpaceId,
      projectId: SCOPE.projectId,
      allowedOptionIds: ['replace', 'create', 'cancel'],
      manifest: manifestItemsOf([makeItem({ name: 'a.md', sourcePath: '/a.md', isUserAttachment: true, sha256: 'ab'.repeat(32) })]),
      createdAt: Date.now(),
      expiresAt: Date.now() + CHAT_TRANSFER_REGISTRATION_TTL_MS,
    })
    expect(consumeUploadDecisionToken(token.transferId, SCOPE)?.manifest[0]?.sha256).toBe('ab'.repeat(32))
    // One-shot: the replay finds nothing.
    expect(consumeUploadDecisionToken(token.transferId, SCOPE)).toBeNull()

    const t2 = registerUploadDecisionToken({
      transferId: 'dt-2',
      kind: 'upload_confirm',
      sessionId: SCOPE.sessionId,
      workspaceId: SCOPE.workspaceId,
      productSpaceId: SCOPE.productSpaceId,
      projectId: SCOPE.projectId,
      allowedOptionIds: ['upload', 'cancel'],
      manifest: [],
      createdAt: Date.now(),
      expiresAt: Date.now() - 1,
    })
    // Expired → null; scope drift → null.
    expect(consumeUploadDecisionToken(t2.transferId, SCOPE)).toBeNull()
    const t3 = registerUploadDecisionToken({
      transferId: 'dt-3',
      kind: 'upload_confirm',
      sessionId: SCOPE.sessionId,
      workspaceId: SCOPE.workspaceId,
      productSpaceId: SCOPE.productSpaceId,
      projectId: SCOPE.projectId,
      allowedOptionIds: ['upload', 'cancel'],
      manifest: [],
      createdAt: Date.now(),
      expiresAt: Date.now() + CHAT_TRANSFER_REGISTRATION_TTL_MS,
    })
    expect(consumeUploadDecisionToken(t3.transferId, { ...SCOPE, projectId: 'prj-other' })).toBeNull()
    expect(dropUploadDecisionToken('dt-3')).toBeUndefined()
    expect(consumeUploadDecisionToken('dt-3', SCOPE)).toBeNull()
  })
})

describe('POO-332 T2: the ≥300 ms progress throttle (first immediate, forced always)', () => {
  it('emits the first call immediately, suppresses the tight tick, passes the forced one', async () => {
    const sent: boolean[] = []
    const throttle = createChatTransferProgressThrottle((forced) => sent.push(forced))
    throttle.maybeEmit(false) // first → immediate
    throttle.maybeEmit(false) // within 300 ms → suppressed
    throttle.maybeEmit(true) // forced → passes
    expect(sent).toEqual([false, true])
    await new Promise(resolve => setTimeout(resolve, 310))
    throttle.maybeEmit(false) // after the window → passes
    expect(sent).toEqual([false, true, false])
  })
})
