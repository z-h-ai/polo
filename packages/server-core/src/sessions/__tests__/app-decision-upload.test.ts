// POO-332 T4 — the two UPLOAD decision kinds on the app-question chain
// (D13 #5/#7, D5/D6, 丙卡):
//
// - landing: upload_confirm / file_conflict questions carry their own kind +
//   option copy; the awaiting rewrite keeps the P5 direct items' done rows;
//   the transferId↔toolUseId mapping lands on the job (D7 #5).
// - chain (D13 #5): a confirm answer 'upload' whose token manifest still has
//   conflict items lands the SECOND question directly from the main process
//   — a fresh token + a NEW question id under the SAME transferId.
// - execution: the pass is bound to the TOKEN manifest only; replace rides
//   the frozen assetId/revision; ignore skips; cancel lands terminal without
//   touching the project.
// - lifecycle: the skill mutex rejects an upload landing; stop/archive land
//   the row cancelled (kind upload preserved); the restart sweep expires an
//   orphaned awaiting upload marker; the model recap speaks upload.
// - POO-332 T6 (D7 #9 / P17): the done/partial landing arms the processing-
//   status follow-up (files-page budget, pc:getAsset); a phase change re-lands
//   the marker rows' `p` and re-sends tool_result; the budget keeps the last
//   phases; stop/archive/delete terminate it; awaiting/executing never track;
//   a hydrated orphan marker is never re-armed after a restart.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  getSessionFilePath,
  type StoredSession,
} from '@polo-ai/shared/sessions'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { QuestionRequest, QuestionResolution } from '@polo-ai/shared/protocol'
import type { StoredMessage } from '@polo-ai/core/types'
import {
  CHAT_TRANSFER_RESULT_V1,
  APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS,
  APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS,
  APP_DECISION_UPLOAD_CONFIRM_OPTIONS,
  type AppDecisionRequest,
} from '@polo-ai/session-tools-core'
import { SessionManager, createManagedSession } from '../SessionManager.ts'
import {
  dropUploadDecisionToken,
  getChatTransferJobByTransferId,
  getRunningChatTransferJobForSession,
  getUploadDecisionToken,
  registerChatTransferJob,
  registerUploadDecisionToken,
  resetChatTransferRegistryForTests,
  type ChatTransferItem,
  type ChatTransferJob,
  type UploadDecisionManifestItem,
} from '../../project-context/chat-transfer-registry'
import {
  CHAT_TRANSFER_WATCH_LIMITS,
  activeChatTransferProcessingWatchCount,
  hasChatTransferProcessingWatch,
} from '../../project-context/chat-transfer-watch'
import { resetAppDecisionRegistryForTests } from '../../project-skills/decision-registry'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId } from '../../handlers/rpc/trusted-product-space-account'

setupI18n([])
// The zh literals (「上传文件」/「先不上传」/…) ARE the copy under test.
i18n.changeLanguage('zh-Hans')

const SPACE_ID = 'space-enterprise-up'
const PROJECT_ID = 'prj-upload-decision-1'
const WORKSPACE_ID = 'ws-upload-decision-1'

let seq = 0

function manifestItem(partial: Partial<UploadDecisionManifestItem> & { name: string }): UploadDecisionManifestItem {
  seq += 1
  return {
    sizeBytes: 10,
    sha256: 'ab'.repeat(32),
    isUserAttachment: false,
    path: `/Users/u/Downloads/${partial.name}`,
    ...partial,
  }
}

function makeDecision(overrides: Partial<AppDecisionRequest> = {}): AppDecisionRequest {
  seq += 1
  return {
    appDecisionVersion: 1,
    kind: 'upload_confirm',
    transferId: `dt-${seq}`,
    projectName: PROJECT_ID,
    manifest: {
      kind: 'file_batch',
      name: '报告.md',
      fileCount: 1,
      totalBytes: 10,
      sampleNames: ['报告.md'],
    },
    allowedOptionIds: [...APP_DECISION_UPLOAD_CONFIRM_OPTIONS],
    ...overrides,
  }
}

function registerTokenFor(decision: AppDecisionRequest, items: UploadDecisionManifestItem[]): void {
  registerUploadDecisionToken({
    transferId: decision.transferId,
    kind: decision.kind as 'upload_confirm' | 'file_conflict',
    sessionId: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
    allowedOptionIds: decision.allowedOptionIds,
    manifest: items,
    createdAt: Date.now(),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  })
}

const SESSION_ID = 'sess-upload-decision'

function jobItem(partial: Partial<ChatTransferItem> & { name: string }): ChatTransferItem {
  seq += 1
  return {
    id: `it-${seq}`,
    sourcePath: `/Users/u/Downloads/${partial.name}`,
    sizeBytes: 10,
    status: 'pending',
    isUserAttachment: false,
    sha256: 'ab'.repeat(32),
    ...partial,
  }
}

function makeJob(items: ChatTransferItem[], transferId?: string): ChatTransferJob {
  const now = Date.now()
  return registerChatTransferJob({
    jobId: `ct-${seq}`,
    sessionId: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
    sessionTitle: '接口核对',
    ...(transferId ? { transferId } : {}),
    items,
    controller: new AbortController(),
    createdAt: now,
    expiresAt: now + 24 * 60 * 60 * 1000,
    state: 'running',
  })
}

function makeUploadToolMessage(sessionId: string, overrides: Record<string, unknown> = {}): StoredMessage {
  return {
    id: `mt-${Math.random().toString(36).slice(2, 10)}`,
    type: 'tool',
    role: 'tool',
    content: '',
    timestamp: Date.now(),
    toolName: 'upload_project_files',
    toolUseId: `tu-${Math.random().toString(36).slice(2, 10)}`,
    toolStatus: 'executing',
    toolResult: '',
    ...overrides,
  } as unknown as StoredMessage
}

function markerStatusOf(toolResult: string | undefined): string | undefined {
  if (!toolResult) return undefined
  const line = toolResult.split('\n').find(l => l.startsWith(`${CHAT_TRANSFER_RESULT_V1} `))
  if (!line) return undefined
  try {
    return (JSON.parse(line.slice(CHAT_TRANSFER_RESULT_V1.length)) as { status?: string }).status
  } catch {
    return undefined
  }
}

function markerPayloadOf(toolResult: string | undefined): Record<string, unknown> | undefined {
  if (!toolResult) return undefined
  const line = toolResult.split('\n').find(l => l.startsWith(`${CHAT_TRANSFER_RESULT_V1} `))
  if (!line) return undefined
  try {
    return JSON.parse(line.slice(CHAT_TRANSFER_RESULT_V1.length)) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function answerOf(requestId: string, choice: string, text?: string): Extract<QuestionResolution, { action: 'answer' }> {
  return {
    action: 'answer',
    response: {
      requestId,
      answers: [{ questionId: 'app', selectedOptionIds: [choice], ...(text !== undefined ? { text } : {}) }],
    },
  }
}

async function waitFor(predicate: () => boolean, deadlineMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error('waitFor: condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('POO-332 T4: upload decision landing (kind copy, P5 counts, toolUseId)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-uploaddecision-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
    mkdirSync(join(tmpRoot, 'project-sessions', PROJECT_ID), { recursive: true })
  })

  afterEach(() => {
    i18n.changeLanguage('zh-Hans')
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seedLiveSession(messages: StoredMessage[] = []) {
    const managed = createManagedSession(
      {
        id: SESSION_ID,
        name: 'upload decision session',
        createdAt: Date.now(),
        productSpaceId: SPACE_ID,
        projectId: PROJECT_ID,
      },
      { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
    )
    managed.messages = messages as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    return managed
  }

  function readDiskHeader(sessionId: string): Record<string, unknown> {
    const root = join(tmpRoot, 'project-sessions', PROJECT_ID)
    return JSON.parse(readFileSync(getSessionFilePath(root, sessionId), 'utf-8').split('\n')[0]!)
  }

  it('upload_confirm lands: the question copy/options come from the kind table; the awaiting marker keeps the P5 done row; the job is stamped with the toolUseId', async () => {
    const decision = makeDecision()
    // P5: one direct item ALREADY uploaded, one decided item waits.
    const direct = jobItem({ name: '附带.md', status: 'done', isUserAttachment: true, assetId: 'as-direct', version: 3 })
    const decided = jobItem({ name: '报告.md' })
    const job = makeJob([direct, decided], decision.transferId)
    registerTokenFor(decision, [manifestItem({ name: '报告.md' })])
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = seedLiveSession([toolMsg])

    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)

    const pending = sm.getPendingQuestion(SESSION_ID)
    expect(pending?.appDecision?.kind).toBe('upload_confirm')
    expect(pending?.questions[0]?.header).toBe('上传文件')
    expect(pending?.questions[0]?.options.map(o => o.id)).toEqual([...APP_DECISION_UPLOAD_CONFIRM_OPTIONS])
    expect(pending?.questions[0]?.options.find(o => o.id === 'cancel')?.label).toBe('先不上传')

    // The awaiting marker: kind upload, decisionKind, counts INCLUDING the done direct item.
    expect(toolMsg.toolStatus).toBe('completed')
    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload).toMatchObject({
      kind: 'upload',
      status: 'awaiting_user',
      decisionKind: 'upload_confirm',
      total: 2,
      done: 1,
    })
    const rows = payload.rows as Array<Record<string, unknown>>
    expect(rows.find(r => r.n === '附带.md')).toMatchObject({ t: 'done', a: 'as-direct', av: 3 })
    expect(rows.find(r => r.n === '报告.md')).toMatchObject({ t: 'pending' })

    // D7 #5: the transferId↔toolUseId mapping rides the job.
    expect(job.toolUseId).toBe(toolMsg.toolUseId)

    expect(events.map(e => e.type)).toContain('question_request')
    expect(readDiskHeader(SESSION_ID).hasPendingQuestion).toBe(true)
    // The upload token is still live (consumed on the answer).
    expect(getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).not.toBeNull()
  })

  it('file_conflict (single) lands with the frozen conflicts and the three-choice shape', async () => {
    const decision = makeDecision({
      kind: 'file_conflict',
      allowedOptionIds: [...APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS],
      conflicts: [{ name: '报告.md', assetId: 'as-existing', revision: 4 }],
      manifest: { kind: 'file_batch', name: '报告.md', fileCount: 1, totalBytes: 10 },
    })
    const item = jobItem({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })
    makeJob([item], decision.transferId)
    registerTokenFor(decision, [manifestItem({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })])
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = seedLiveSession([toolMsg])

    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)

    const pending = sm.getPendingQuestion(SESSION_ID)
    expect(pending?.appDecision?.kind).toBe('file_conflict')
    expect(pending?.questions[0]?.question).toBe('项目文件库里已有「报告.md」，这次上传怎么处理？')
    expect(pending?.questions[0]?.options.map(o => o.id)).toEqual([...APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS])
    expect(pending?.questions[0]?.options.find(o => o.id === 'create')?.label).toBe('新建一个')
    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload.fileConflicts).toEqual([{ name: '报告.md', assetId: 'as-existing', revision: 4 }])
  })
})

describe('POO-332 T4: the chained second question + the upload execution', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>
  let uploadPasses: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-uploadanswer-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    events = []
    uploadPasses = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => { }
    mkdirSync(join(tmpRoot, 'project-sessions', PROJECT_ID), { recursive: true })
  })

  afterEach(() => {
    i18n.changeLanguage('zh-Hans')
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  function stubUploadPass(): void {
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    ;(sm as unknown as {
      runTokenBoundUploadPass: (
        deps: unknown,
        job: unknown,
        onlyIds: ReadonlySet<string>,
        mode: 'create' | 'replace',
        emitProgress: (e: unknown) => void,
      ) => Promise<'done' | 'partial' | 'failed' | 'cancelled'>
    }).runTokenBoundUploadPass = async (_deps, job, onlyIds, mode, _emitProgress) => {
      const typedJob = job as ChatTransferJob
      uploadPasses.push({ jobId: typedJob.jobId, mode, ids: [...onlyIds] })
      for (const item of typedJob.items) {
        if (onlyIds.has(item.id)) {
          item.status = 'done'
          item.assetId = `as-${item.name}`
          item.version = 1
        }
      }
      return 'done'
    }
  }

  /** Seeds a session that already holds a LANDED upload decision (real landing path). */
  async function seedLanded(parts: {
    decision: AppDecisionRequest
    manifest: UploadDecisionManifestItem[]
    jobItems: ChatTransferItem[]
  }) {
    const { decision, manifest, jobItems } = parts
    registerTokenFor(decision, manifest)
    const job = makeJob(jobItems, decision.transferId)
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'answer session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = [toolMsg] as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    const firstRequestId = sm.getPendingQuestion(SESSION_ID)!.requestId
    return { managed, toolMsg, job, decision, firstRequestId }
  }

  it('chain (D13 #5): confirm answer upload with conflict items lands the SECOND question — new question id, same transferId, file_conflict options', async () => {
    const decision = makeDecision({
      manifest: { kind: 'file_batch', name: '新生成的.md', fileCount: 3, totalBytes: 30 },
      allowedOptionIds: [...APP_DECISION_UPLOAD_CONFIRM_OPTIONS],
    })
    const decided = jobItem({ name: '新生成的.md' })
    const conflictOne = jobItem({ name: '已有甲.md', replaceAssetId: 'as-existing-a', replaceExpectedRevision: 2 })
    const conflictTwo = jobItem({ name: '已有乙.md', replaceAssetId: 'as-existing-b', replaceExpectedRevision: 9 })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [
        manifestItem({ name: '新生成的.md' }),
        manifestItem({ name: '已有甲.md', replaceAssetId: 'as-existing-a', replaceExpectedRevision: 2 }),
        manifestItem({ name: '已有乙.md', replaceAssetId: 'as-existing-b', replaceExpectedRevision: 9 }),
      ],
      jobItems: [decided, conflictOne, conflictTwo],
    })

    // The stub must be live BEFORE the first answer — the chain's pre-pass
    // (the decided non-conflict items) runs inside it.
    stubUploadPass()
    const result = await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'upload'))
    expect(result).toEqual({ status: 'accepted' })
    await waitFor(() => sm.getPendingQuestion(SESSION_ID)?.appDecision?.kind === 'file_conflict')

    // The chained question: a NEW requestId under the SAME transferId.
    // TWO conflict items → the batch three-choice shape (D13 #7).
    const chained = sm.getPendingQuestion(SESSION_ID)!
    expect(chained.requestId).not.toBe(firstRequestId)
    expect(chained.requestId).toMatch(/^q-/)
    expect(chained.appDecision?.transferId).toBe(decision.transferId)
    expect(chained.appDecision?.kind).toBe('file_conflict')
    expect(chained.appDecision?.allowedOptionIds).toEqual([...APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS])
    expect(chained.questions[0]?.options.find(o => o.id === 'replace_all')?.label).toBe('全部替换为新版本')
    expect(chained.appDecision?.conflicts).toEqual([
      { name: '已有甲.md', assetId: 'as-existing-a', revision: 2 },
      { name: '已有乙.md', assetId: 'as-existing-b', revision: 9 },
    ])

    // The row is back to awaiting_user and the second token is live.
    expect(markerStatusOf(toolMsg.toolResult)).toBe('awaiting_user')
    expect(getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })?.kind).toBe('file_conflict')

    // The event sequence published BOTH questions (the chain's publish runs
    // right after the durable commit — wait for it deterministically).
    await waitFor(() => events.filter(e => e.type === 'question_request').length >= 2)
    const questionEvents = events.filter(e => e.type === 'question_request') as Array<Record<string, unknown>>
    expect(questionEvents).toHaveLength(2)

    // Answer the chain: the 'upload' answer ALREADY ran the decided item
    // (create); replace_all now runs ONLY the conflict items in replace mode.
    stubUploadPass()
    const result2 = await sm.respondToQuestion(SESSION_ID, answerOf(chained.requestId, 'replace_all'))
    expect(result2).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')

    expect(uploadPasses).toHaveLength(2)
    expect(uploadPasses[0]).toMatchObject({ mode: 'create', ids: [decided.id] })
    expect(uploadPasses[1]).toMatchObject({ mode: 'replace', ids: [conflictOne.id, conflictTwo.id] })
    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload).toMatchObject({ status: 'done', choice: 'replace_all', done: 3, total: 3 })
    const rows = payload.rows as Array<Record<string, unknown>>
    expect(rows.find(r => r.n === '已有甲.md')).toMatchObject({ t: 'done' })
    expect(rows.find(r => r.n === '新生成的.md')).toMatchObject({ t: 'done' })
  })

  it('confirm answer upload without conflicts: the pass binds ONLY the token manifest (create), terminal done keeps the P5 counts', async () => {
    const decision = makeDecision({
      manifest: { kind: 'file_batch', name: '报告.md', fileCount: 1, totalBytes: 10 },
    })
    const direct = jobItem({ name: '附带.md', status: 'done', isUserAttachment: true, assetId: 'as-direct', version: 3 })
    const decided = jobItem({ name: '报告.md' })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [manifestItem({ name: '报告.md' })],
      jobItems: [direct, decided],
    })
    stubUploadPass()

    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'upload'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')

    expect(uploadPasses).toHaveLength(1)
    expect(uploadPasses[0]).toMatchObject({ mode: 'create', ids: [decided.id] })

    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload).toMatchObject({ status: 'done', choice: 'upload', total: 2, done: 2 })
    // No answer message, no resume owed (the answer is ids only).
    const questionResolved = events.find(e => e.type === 'question_resolved' && e.action === 'answer')
    expect(questionResolved).toBeDefined()
    // One-shot: the token is gone.
    expect(getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })

  it('replace answer (single conflict): mode replace with the FROZEN binding', async () => {
    const decision = makeDecision({
      kind: 'file_conflict',
      allowedOptionIds: [...APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS],
      conflicts: [{ name: '报告.md', assetId: 'as-existing', revision: 4 }],
    })
    const item = jobItem({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [manifestItem({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })],
      jobItems: [item],
    })
    stubUploadPass()

    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'replace'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')
    expect(uploadPasses[0]).toMatchObject({ mode: 'replace' })
    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload.choice).toBe('replace')
  })

  it('create answer: mode create', async () => {
    const decision = makeDecision({
      kind: 'file_conflict',
      allowedOptionIds: [...APP_DECISION_FILE_CONFLICT_SINGLE_OPTIONS],
      conflicts: [{ name: '报告.md', assetId: 'as-existing', revision: 4 }],
    })
    const item = jobItem({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [manifestItem({ name: '报告.md', replaceAssetId: 'as-existing', replaceExpectedRevision: 4 })],
      jobItems: [item],
    })
    stubUploadPass()

    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'create'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')
    expect(uploadPasses[0]).toMatchObject({ mode: 'create' })
  })

  it('ignore answer: the conflict items are SKIPPED (reason ignored), nothing uploads, terminal done counts the skip', async () => {
    const decision = makeDecision({
      kind: 'file_conflict',
      allowedOptionIds: [...APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS],
      conflicts: [
        { name: 'one.md', assetId: 'as-one', revision: 1 },
        { name: 'two.md', assetId: 'as-two', revision: 7 },
      ],
    })
    const items = [
      jobItem({ name: 'one.md', replaceAssetId: 'as-one', replaceExpectedRevision: 1 }),
      jobItem({ name: 'two.md', replaceAssetId: 'as-two', replaceExpectedRevision: 7 }),
    ]
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [
        manifestItem({ name: 'one.md', replaceAssetId: 'as-one', replaceExpectedRevision: 1 }),
        manifestItem({ name: 'two.md', replaceAssetId: 'as-two', replaceExpectedRevision: 7 }),
      ],
      jobItems: items,
    })
    stubUploadPass()

    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'ignore'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')
    expect(uploadPasses).toHaveLength(0)
    expect(items.every(item => item.status === 'skipped' && item.reason === 'ignored')).toBe(true)
    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload).toMatchObject({ status: 'done', choice: 'ignore', done: 0, skipped: 2 })
  })

  it('cancel choice: terminal cancelled immediately, nothing uploads, the token is dropped', async () => {
    const decision = makeDecision()
    const decided = jobItem({ name: '报告.md' })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [manifestItem({ name: '报告.md' })],
      jobItems: [decided],
    })
    stubUploadPass()

    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'cancel'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'cancelled')
    expect(uploadPasses).toHaveLength(0)
    expect(decided.status).toBe('cancelled')
    expect(getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })

  it('no executor wired: lands failed with executor_unavailable (upload copy stays honest)', async () => {
    const decision = makeDecision()
    const decided = jobItem({ name: '报告.md' })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [manifestItem({ name: '报告.md' })],
      jobItems: [decided],
    })
    // projectContextFacadeDeps stays null (default constructor).
    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'upload'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'failed')
    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload).toMatchObject({ status: 'failed', reason: 'executor_unavailable', kind: 'upload' })
  })

  it('the model recap (D13 #11) speaks UPLOAD for an upload terminal row', async () => {
    const decision = makeDecision()
    const decided = jobItem({ name: '报告.md' })
    const { toolMsg, firstRequestId } = await seedLanded({
      decision,
      manifest: [manifestItem({ name: '报告.md' })],
      jobItems: [decided],
    })
    stubUploadPass()
    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'upload'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')

    const recap = (sm as unknown as {
      buildChatTransferModelContext: (m: unknown) => string | null
    }).buildChatTransferModelContext((sm as unknown as { sessions: Map<string, unknown> }).sessions.get(SESSION_ID))
    expect(recap).toContain('上传结果如下')
    expect(recap).toContain('已上传 1 个文件')
    expect(recap).toContain('「上传」')
  })
})

describe('POO-332 T4: lifecycle paths stay kind-agnostic', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-uploadlifecycle-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
    mkdirSync(join(tmpRoot, 'project-sessions', PROJECT_ID), { recursive: true })
  })

  afterEach(() => {
    i18n.changeLanguage('zh-Hans')
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function seedLiveSession(messages: StoredMessage[] = []) {
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'lifecycle session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
    )
    managed.messages = messages as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    return managed
  }

  it('mutex (D13 #6): an upload decision cannot land over a PENDING SKILL question — token dropped, marker untouched', async () => {
    const decision = makeDecision()
    registerTokenFor(decision, [manifestItem({ name: '报告.md' })])
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = seedLiveSession([toolMsg])
    managed.pendingQuestion = {
      requestId: 'q-skill-1',
      sessionId: SESSION_ID,
      createdAt: Date.now(),
      questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [{ id: 'a', label: 'A', description: 'd' }] }],
    }

    await expect((sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)).rejects.toThrow('another question is already awaiting')

    expect(managed.pendingQuestion?.requestId).toBe('q-skill-1')
    expect(toolMsg.toolStatus).toBe('executing')
    expect(getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })

  it('stop clear: the upload row lands cancelled (kind upload, counts preserved) and the token is dropped', async () => {
    const decision = makeDecision()
    const decided = jobItem({ name: '报告.md' })
    const job = makeJob([decided], decision.transferId)
    registerTokenFor(decision, [manifestItem({ name: '报告.md' })])
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = seedLiveSession([toolMsg])
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    expect(job.toolUseId).toBe(toolMsg.toolUseId)

    await (sm as unknown as {
      clearPendingQuestionForSessionLocked: (m: unknown) => Promise<void>
    }).clearPendingQuestionForSessionLocked(managed)

    const payload = markerPayloadOf(toolMsg.toolResult)!
    expect(payload).toMatchObject({ kind: 'upload', status: 'cancelled', total: 1 })
    expect(sm.getPendingQuestion(SESSION_ID)).toBeNull()
    expect(getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })

  it('restart sweep: an orphaned awaiting upload marker lands expired; an executing one lands interrupted (kind upload kept)', async () => {
    const toolMsg = makeUploadToolMessage(SESSION_ID, {
      toolResult: `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({
        v: 1, transferId: 'dt-gone', kind: 'upload', status: 'awaiting_user',
        decisionKind: 'upload_confirm', total: 3, done: 1, failed: 0, skipped: 0,
      })}`,
    })
    const toolMsg2 = makeUploadToolMessage(SESSION_ID, {
      toolResult: `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({
        v: 1, transferId: 'dt-live-2', kind: 'upload', status: 'executing', choice: 'upload',
      })}`,
    })
    const managed = seedLiveSession([toolMsg, toolMsg2])

    const changed = (sm as unknown as {
      sweepOrphanedChatTransferMarkers: (m: unknown) => number
    }).sweepOrphanedChatTransferMarkers(managed)
    expect(changed).toBe(2)
    expect(markerStatusOf(toolMsg.toolResult)).toBe('expired')
    expect(markerPayloadOf(toolMsg.toolResult)!.kind).toBe('upload')
    expect(markerStatusOf(toolMsg2.toolResult)).toBe('interrupted')
    expect(markerPayloadOf(toolMsg2.toolResult)!.choice).toBe('upload')
  })
})

describe('POO-332 T6: the processing-status follow-up after the landing (D7 #9 / P17)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>
  const realLimits = { intervalMs: 5_000, budgetMs: 60_000 }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-uploadwatch-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => { }
    mkdirSync(join(tmpRoot, 'project-sessions', PROJECT_ID), { recursive: true })
    realLimits.intervalMs = CHAT_TRANSFER_WATCH_LIMITS.intervalMs
    realLimits.budgetMs = CHAT_TRANSFER_WATCH_LIMITS.budgetMs
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 20
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 400
  })

  afterEach(() => {
    i18n.changeLanguage('zh-Hans')
    // Also stops every armed follow-up (registry reset owns the watch teardown).
    resetChatTransferRegistryForTests()
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = realLimits.intervalMs
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = realLimits.budgetMs
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  function seedLiveSession(messages: StoredMessage[] = []) {
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'watch session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = messages as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    return managed
  }

  function stubUploadPass(): void {
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    ;(sm as unknown as {
      runTokenBoundUploadPass: (
        deps: unknown,
        job: unknown,
        onlyIds: ReadonlySet<string>,
        mode: 'create' | 'replace',
        emitProgress: (e: unknown) => void,
      ) => Promise<'done' | 'partial' | 'failed' | 'cancelled'>
    }).runTokenBoundUploadPass = async (_deps, job, onlyIds, _mode, _emitProgress) => {
      const typedJob = job as ChatTransferJob
      for (const item of typedJob.items) {
        if (onlyIds.has(item.id)) {
          item.status = 'done'
          item.assetId = `as-${item.name}`
          item.version = 1
        }
      }
      return 'done'
    }
  }

  /** The one seam the follow-up's asset reads go through — stubbed per test. */
  function stubWatchGetAsset(impl: (assetId: string) => Promise<string>): { reads: string[] } {
    const reads: string[] = []
    ;(sm as unknown as {
      chatTransferWatchGetAsset: (deps: unknown, scope: unknown, assetId: string) => Promise<string>
    }).chatTransferWatchGetAsset = async (_deps, _scope, assetId) => {
      reads.push(assetId)
      return impl(assetId)
    }
    return { reads }
  }

  function toolResultEventsOf(toolUseId: string): Array<Record<string, unknown>> {
    return events.filter(e => e.type === 'tool_result' && e.toolUseId === toolUseId)
  }

  function rowsOf(toolMsg: { toolResult?: string }): Array<Record<string, unknown>> {
    return (markerPayloadOf(toolMsg.toolResult)!.rows ?? []) as Array<Record<string, unknown>>
  }

  /** Seeds a landed upload decision + the live session, answers `upload`, waits for the done row. */
  async function landDoneUpload(parts: { getAssetImpl: (assetId: string) => Promise<string> }) {
    const decision = makeDecision()
    const decided = jobItem({ name: '报告.md' })
    registerTokenFor(decision, [manifestItem({ name: '报告.md' })])
    const job = makeJob([decided], decision.transferId)
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = seedLiveSession([toolMsg])
    stubUploadPass()
    const { reads } = stubWatchGetAsset(parts.getAssetImpl)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    const firstRequestId = sm.getPendingQuestion(SESSION_ID)!.requestId
    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'upload'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')
    // The terminal commit arms the follow-up slightly AFTER the marker flips
    // (persist → flush → event → arm) — wait for the arm itself, never for
    // the marker alone.
    await waitFor(() => hasChatTransferProcessingWatch(decision.transferId))
    return { decision, job, toolMsg, managed, reads }
  }

  it('done 落定后跟查启动：首轮观测把 rows[].p 落为 processing 并重发 tool_result；就绪后落为 indexed 并早停', async () => {
    let answer = 'processing'
    const { decision, toolMsg, reads } = await landDoneUpload({ getAssetImpl: async () => answer })
    expect(hasChatTransferProcessingWatch(decision.transferId)).toBe(true)

    // First observation (immediate): the absent p becomes the real phase, the
    // marker row is re-landed, and the renderer gets a fresh tool_result.
    await waitFor(() => rowsOf(toolMsg)[0]?.p === 'processing')
    expect(reads).toEqual(['as-报告.md'])
    const processingEvents = toolResultEventsOf(toolMsg.toolUseId!).filter(e => String(e.result).includes('"p":"processing"'))
    expect(processingEvents.length).toBeGreaterThanOrEqual(1)
    // The head line stays byte-identical; ONLY the marker's p moved.
    expect(toolMsg.content).toContain('已按用户的选择上传完成')

    // Second observation: processing → indexed (a terminal phase) — the row
    // re-lands once more and the follow-up ends early (nothing left to track).
    answer = 'indexed'
    await waitFor(() => !hasChatTransferProcessingWatch(decision.transferId))
    await waitFor(() => rowsOf(toolMsg)[0]?.p === 'indexed')
    const readsAtStop = reads.length
    await sleep(80)
    expect(reads.length).toBe(readsAtStop)
    expect(rowsOf(toolMsg)[0]).toMatchObject({ n: '报告.md', t: 'done', a: 'as-报告.md', av: 1, p: 'indexed' })
  })

  it('预算用完：跟查停止，末次状态保留在标记行，不再读资产也不再改写', async () => {
    const { decision, toolMsg, reads } = await landDoneUpload({ getAssetImpl: async () => 'processing' })
    await waitFor(() => rowsOf(toolMsg)[0]?.p === 'processing')
    await waitFor(() => !hasChatTransferProcessingWatch(decision.transferId), 2000)
    // The budget (400ms) ended the follow-up; the LAST observed phase stays.
    expect(rowsOf(toolMsg)[0]?.p).toBe('processing')
    const readsAtExpiry = reads.length
    const eventCountAtExpiry = toolResultEventsOf(toolMsg.toolUseId!).length
    await sleep(80)
    expect(reads.length).toBe(readsAtExpiry)
    expect(toolResultEventsOf(toolMsg.toolUseId!).length).toBe(eventCountAtExpiry)
  })

  it('停止生命周期终止跟查（clearPendingQuestionForSessionLocked），末次 p 保留', async () => {
    const { decision, toolMsg, managed } = await landDoneUpload({ getAssetImpl: async () => 'processing' })
    await waitFor(() => rowsOf(toolMsg)[0]?.p === 'processing')
    expect(hasChatTransferProcessingWatch(decision.transferId)).toBe(true)

    await (sm as unknown as {
      clearPendingQuestionForSessionLocked: (m: unknown) => Promise<void>
    }).clearPendingQuestionForSessionLocked(managed)

    expect(hasChatTransferProcessingWatch(decision.transferId)).toBe(false)
    // The row keeps whatever it landed (末态保留), head line untouched.
    expect(markerStatusOf(toolMsg.toolResult)).toBe('done')
  })

  it('归档终止跟查（archiveSession）', async () => {
    const { decision } = await landDoneUpload({ getAssetImpl: async () => 'processing' })
    expect(hasChatTransferProcessingWatch(decision.transferId)).toBe(true)
    await sm.archiveSession(SESSION_ID)
    expect(hasChatTransferProcessingWatch(decision.transferId)).toBe(false)
  })

  it('删除终止跟查（deleteSession），重启后载入孤儿标记不重启跟查', async () => {
    const decision = makeDecision()
    const decided = jobItem({ name: '报告.md' })
    registerTokenFor(decision, [manifestItem({ name: '报告.md' })])
    makeJob([decided], decision.transferId)
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = seedLiveSession([toolMsg])
    stubUploadPass()
    stubWatchGetAsset(async () => 'processing')
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    const firstRequestId = sm.getPendingQuestion(SESSION_ID)!.requestId
    await sm.respondToQuestion(SESSION_ID, answerOf(firstRequestId, 'upload'))
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')
    await waitFor(() => hasChatTransferProcessingWatch(decision.transferId))

    await sm.deleteSession(SESSION_ID)
    expect(hasChatTransferProcessingWatch(decision.transferId)).toBe(false)
  })

  it('重启后载入携带 done 标记（含末次 p）的孤儿会话：扫尾不动它，也不重启跟查', () => {
    const toolMsg = makeUploadToolMessage(SESSION_ID, {
      toolResult: `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({
        v: 1, transferId: 'ct-restart-1', kind: 'upload', status: 'done',
        total: 1, done: 1, failed: 0, skipped: 0, retryable: false,
        rows: [{ n: 'a.md', t: 'done', a: 'as-a', av: 1, p: 'processing' }],
      })}`,
    })
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    stubWatchGetAsset(async () => 'processing')
    const managed = seedLiveSession([toolMsg])
    // The session-load sweep only heals awaiting_user/executing markers — a
    // done row keeps its last known p and NO watch is ever armed for it.
    const changed = (sm as unknown as {
      sweepOrphanedChatTransferMarkers: (m: unknown) => number
    }).sweepOrphanedChatTransferMarkers(managed)
    expect(changed).toBe(0)
    expect(markerPayloadOf(toolMsg.toolResult)!.status).toBe('done')
    expect((markerPayloadOf(toolMsg.toolResult)!.rows as Array<Record<string, unknown>>)[0]?.p).toBe('processing')
    expect(hasChatTransferProcessingWatch('ct-restart-1')).toBe(false)
  })

  it('直传路径：tool_result 观察缝对 done/partial 启动跟查；awaiting_user/executing/cancelled 不跟查', async () => {
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    stubWatchGetAsset(async () => 'processing')
    const toolMsg = makeUploadToolMessage(SESSION_ID, { toolStatus: 'completed' })
    seedLiveSession([toolMsg])
    const observe = (toolResult: string, toolName = 'upload_project_files') => (sm as unknown as {
      observeChatTransferToolResultForProcessingWatch: (m: unknown, toolName: string, toolResult: string) => void
    }).observeChatTransferToolResultForProcessingWatch(
      (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(SESSION_ID),
      toolName,
      toolResult,
    )

    // Awaiting/executing snapshots never track (要求 3).
    observe(`${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ v: 1, transferId: 'ct-direct-1', kind: 'upload', status: 'awaiting_user', decisionKind: 'upload_confirm' })}`)
    observe(`${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ v: 1, transferId: 'ct-direct-1', kind: 'upload', status: 'executing' })}`)
    expect(hasChatTransferProcessingWatch('ct-direct-1')).toBe(false)

    // The direct terminal: done with an asset row — armed through the SAME
    // seam processEvent calls (the marker id is the direct jobId).
    observe(`${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({
      v: 1, transferId: 'ct-direct-1', kind: 'upload', status: 'done',
      total: 1, done: 1, failed: 0, skipped: 0, retryable: false,
      rows: [{ n: 'a.md', t: 'done', a: 'as-a', av: 1 }],
    })}`)
    expect(hasChatTransferProcessingWatch('ct-direct-1')).toBe(true)

    // Any other tool's result is one cheap name check away — never parsed.
    observe(`${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ v: 1, transferId: 'ct-direct-2', kind: 'upload', status: 'done' })}`, 'read_file')
    expect(hasChatTransferProcessingWatch('ct-direct-2')).toBe(false)
    expect(hasChatTransferProcessingWatch('ct-direct-1')).toBe(true)

    // The direct failed/cancelled outcome stops the follow-up.
    observe(`${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ v: 1, transferId: 'ct-direct-1', kind: 'upload', status: 'cancelled', total: 1, done: 0, failed: 0, skipped: 0 })}`)
    expect(hasChatTransferProcessingWatch('ct-direct-1')).toBe(false)
  })

  it('安装结果（kind install）永远不跟查', async () => {
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    stubWatchGetAsset(async () => 'processing')
    seedLiveSession([])
    ;(sm as unknown as {
      observeChatTransferTerminalForProcessingWatch: (m: unknown, payload: Record<string, unknown>) => void
    }).observeChatTransferTerminalForProcessingWatch(
      (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(SESSION_ID),
      { v: 1, transferId: 'dt-install-1', kind: 'install', status: 'done', installed: { name: 'X', fileCount: 2 } },
    )
    expect(activeChatTransferProcessingWatchCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// POO-373 F2 — cancelling the confirm card must RELEASE the per-session
// upload mutex. Release-attachment F2 (release-verify): a cancelled confirm
// card left the job `running` until its registry TTL (~24h), so every later
// upload in the session refused with `transfer_already_running`. Now the
// undecided items are marked cancelled and — when nothing is in flight —
// the job lands terminal right there; an in-flight (executor-owned) item
// keeps the job running until the executor settles it.
// ---------------------------------------------------------------------------

describe('POO-373 F2: cancelling the upload question releases the session mutex', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>
  // The POO-373 追加3 B2 boundary runs THROUGH guardManagedCallback — the
  // runtime trusted-scope fence must be up and the managed session must
  // carry the SAME account for the guard to admit the landing.
  const ACCOUNT_ID = 'account-f2-boundary'

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-cancelmutex-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => { }
    mkdirSync(join(tmpRoot, 'project-sessions', PROJECT_ID), { recursive: true })
  })

  afterEach(() => {
    i18n.changeLanguage('zh-Hans')
    resetAppDecisionRegistryForTests()
    resetChatTransferRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  /** Seeds a session that already holds a LANDED upload_confirm question. */
  async function seedConfirm(jobItems: ChatTransferItem[], manifestItems?: UploadDecisionManifestItem[]) {
    const decision = makeDecision({
      manifest: { kind: 'file_batch', name: '报告.md', fileCount: jobItems.length, totalBytes: 10 * jobItems.length, sampleNames: jobItems.map(i => i.name) },
    })
    registerTokenFor(decision, manifestItems ?? jobItems.map(item => manifestItem({ name: item.name, replaceAssetId: item.replaceAssetId, replaceExpectedRevision: item.replaceExpectedRevision })))
    const job = makeJob(jobItems, decision.transferId)
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'cancel mutex session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = [toolMsg] as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    const requestId = sm.getPendingQuestion(SESSION_ID)!.requestId
    return { decision, job, toolMsg, requestId, managed }
  }

  /** The production callback boundary (guard + POO-373 abandonment). */
  function boundaryFor(managed: unknown): (decision: AppDecisionRequest, generationAtRequest: number) => Promise<void> {
    return (sm as unknown as {
      buildAppDecisionRequestedCallback: (m: unknown) => (d: AppDecisionRequest, g: number) => Promise<void>
    }).buildAppDecisionRequestedCallback(managed)
  }

  it('cancel: the undecided items land cancelled AND the job is released (state terminal, status cancelled)', async () => {
    const decided = jobItem({ name: '报告.md' })
    const { decision, requestId } = await seedConfirm([decided])

    const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'cancel'))
    expect(result).toEqual({ status: 'accepted' })

    // POO-373 F2: the mutex is GONE — a later upload in this session can start.
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    const job = getChatTransferJobByTransferId(decision.transferId)!
    expect(job.state).toBe('terminal')
    expect(job.terminalStatus).toBe('cancelled')
    expect(decided.status).toBe('cancelled')
  })

  it('mixed batch: the in-flight direct item is NOT cancelled and keeps the job running until the executor settles it', async () => {
    const direct = jobItem({ name: '附带.md', status: 'done', isUserAttachment: true, assetId: 'as-direct', version: 1 })
    const inFlight = jobItem({ name: '在传.md', status: 'uploading', isUserAttachment: true })
    const decided = jobItem({ name: '报告.md' })
    const { requestId } = await seedConfirm([direct, inFlight, decided])

    await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'cancel'))

    // The executor-owned item keeps running and is untouched by the cancel;
    // the undecided item is cancelled; the job is STILL running (the
    // executor lands its terminal state).
    expect(inFlight.status).toBe('uploading')
    expect(decided.status).toBe('cancelled')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).not.toBeNull()
    expect(direct.status).toBe('done')
  })

  it('mixed batch settled: with an already-uploaded direct item the released job lands partial', async () => {
    const direct = jobItem({ name: '附带.md', status: 'done', isUserAttachment: true, assetId: 'as-direct', version: 1 })
    const decided = jobItem({ name: '报告.md' })
    const { decision, requestId } = await seedConfirm([direct, decided])

    await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'cancel'))

    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    const job = getChatTransferJobByTransferId(decision.transferId)!
    expect(job.state).toBe('terminal')
    // The P5 direct item's success makes the settled job partial (executor's
    // cancel landing semantics).
    expect(job.terminalStatus).toBe('partial')
  })
  // ---------------------------------------------------------------------------
  // POO-373 (追加3 B2) — the boundary abandons the question's job on ANY
  // pre-commit rejection (guard, CLI authority, stale generation, another
  // question pending, missing token): the registered job would otherwise
  // sit `running` until the 24h TTL holding the session mutex. A COMMITTED
  // question (delivered) is NEVER abandoned — its post-commit failures
  // belong to the answer chain.
  // ---------------------------------------------------------------------------

  it('追加3 B2: a stale-generation landing rejection abandons the question job', async () => {
    const decided = jobItem({ name: '报告.md' })
    const decision = makeDecision()
    const job = makeJob([decided], decision.transferId)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'b2 session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)

    // generation 0 is current (seedConfirm lands with 0); ANY other one is stale.
    await expect(boundaryFor(managed)(decision, 7)).rejects.toThrow('no longer active')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    expect(job.state).toBe('terminal')
    expect(decided.status).toBe('cancelled')
    expect(job.terminalStatus).toBe('cancelled')
  })

  it('追加3 B2: another question already pending abandons the SECOND job, not the first', async () => {
    const decided = jobItem({ name: '报告.md' })
    const { managed, requestId } = await seedConfirm([decided])
    expect(sm.getPendingQuestion(SESSION_ID)?.requestId).toBe(requestId)

    const second = jobItem({ name: '第二批.md' })
    const secondDecision = makeDecision({ manifest: { kind: 'file_batch', name: '第二批.md', fileCount: 1, totalBytes: 10, sampleNames: ['第二批.md'] } })
    const secondJob = makeJob([second], secondDecision.transferId)

    await expect(boundaryFor(managed)(secondDecision, 0)).rejects.toThrow('another question is already awaiting')
    // The SECOND job is abandoned; the FIRST question's job is untouched
    // (the answer chain owns it).
    expect(getRunningChatTransferJobForSession(SESSION_ID)).not.toBeNull()
    expect(secondJob.state).toBe('terminal')
    expect(getChatTransferJobByTransferId(secondDecision.transferId)!.state).toBe('terminal')
    const firstJob = getChatTransferJobByTransferId((await Promise.resolve((sm.getPendingQuestion(SESSION_ID)!.appDecision!.transferId))) as string)
    expect(firstJob?.state).toBe('running')
  })

  it('追加3 B2: a missing token abandons the question job', async () => {
    const decided = jobItem({ name: '报告.md' })
    const decision = makeDecision()
    const job = makeJob([decided], decision.transferId)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'b2 session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    // NO token registered — the landing fails closed.

    await expect(boundaryFor(managed)(decision, 0)).rejects.toThrow('token is no longer valid')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    expect(job.state).toBe('terminal')
    expect(job.terminalStatus).toBe('cancelled')
  })

  it('追加3 B2: the CLI-authority refusal abandons the question job', async () => {
    const decided = jobItem({ name: '报告.md' })
    const decision = makeDecision()
    const job = makeJob([decided], decision.transferId)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'b2 session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    ;(sm as unknown as { cliAuthority: unknown }).cliAuthority = { refuse: true } as never
    try {
      // The guard's CLI branch refuses BEFORE the closure (so the literal
      // CLI_INTERACTIVE_REQUEST_UNSUPPORTED never surfaces here) — the
      // point of this case is the ABANDONMENT on any boundary refusal.
      await expect(boundaryFor(managed)(decision, 0)).rejects.toThrow()
    } finally {
      ;(sm as unknown as { cliAuthority: unknown }).cliAuthority = null
    }
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    expect(job.state).toBe('terminal')
  })

  it('追加3 B2: a COMMITTED question survives a throwing handoff — no mis-abandonment', async () => {
    // First question cancelled normally (F2 semantics release its job).
    const first = jobItem({ name: '报告.md' })
    const firstSeed = await seedConfirm([first])
    await sm.respondToQuestion(SESSION_ID, answerOf(firstSeed.requestId, 'cancel'))
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()

    // The handoff AFTER the durable commit explodes.
    const realHandoff = (sm as unknown as { handoffAfterQuestionCommitted: unknown }).handoffAfterQuestionCommitted
    ;(sm as unknown as { handoffAfterQuestionCommitted: unknown }).handoffAfterQuestionCommitted = async () => {
      throw new Error('handoff exploded')
    }
    try {
      const secondDecision = makeDecision({ manifest: { kind: 'file_batch', name: '第二批.md', fileCount: 1, totalBytes: 10, sampleNames: ['第二批.md'] } })
      const secondJob = makeJob([jobItem({ name: '第二批.md' })], secondDecision.transferId)
      registerTokenFor(secondDecision, [manifestItem({ name: '第二批.md' })])

      await expect(boundaryFor(firstSeed.managed)(secondDecision, 0)).rejects.toThrow('handoff exploded')
      // The question IS committed (in front of the user) — the job must NOT
      // be abandoned; the answer chain owns it.
      expect(secondJob.state).toBe('running')
      expect(getRunningChatTransferJobForSession(SESSION_ID)).not.toBeNull()
      expect(sm.getPendingQuestion(SESSION_ID)?.appDecision?.transferId).toBe(secondDecision.transferId)
      // 增量复审 P3-1: the delivered set only ever holds ids whose handoff is
      // still in flight — a settled (failed) handoff leaves it EMPTY.
      expect((sm as unknown as { appDecisionDeliveredTransferIds: Set<string> }).appDecisionDeliveredTransferIds.size).toBe(0)
    } finally {
      ;(sm as unknown as { handoffAfterQuestionCommitted: unknown }).handoffAfterQuestionCommitted = realHandoff
    }
  })

  it('追加3 C: an unresolvable token lands the row expired AND releases the job', async () => {
    const decided = jobItem({ name: '报告.md' })
    const { decision, toolMsg, requestId } = await seedConfirm([decided])

    // The token disappears while the card hangs (scope rebind / chain-conflict
    // rollback drop) — the answer can only land stale/expired.
    dropUploadDecisionToken(decision.transferId)
    const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'upload'))
    expect(result).toEqual({ status: 'stale' })

    // The row landed expired and the JOB was released (leak C: previously it
    // sat `running` with a still-`pending` item until the 24h TTL).
    expect(markerStatusOf(toolMsg.toolResult)).toBe('expired')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    const job = getChatTransferJobByTransferId(decision.transferId)!
    expect(job.state).toBe('terminal')
    expect(decided.status).toBe('cancelled')
  })
  // ---------------------------------------------------------------------------
  // POO-373 (追加3 F/G/H) — answer branches that land the row terminal
  // WITHOUT running the executor also settle the job now (single choke point
  // in landAppDecisionTerminal): ignore choice (F — the multi-conflict card
  // is a MAINSTREAM path), a chained conflict question that cannot land (G)
  // and executor_unavailable (H).
  // ---------------------------------------------------------------------------

  it('追加3 F: the multi-conflict IGNORE choice lands the row done, items skipped, and releases the job', async () => {
    const one = jobItem({ name: '甲.md', replaceAssetId: 'as-a', replaceExpectedRevision: 2 })
    const two = jobItem({ name: '乙.md', replaceAssetId: 'as-b', replaceExpectedRevision: 5 })
    const decision = makeDecision({
      kind: 'file_conflict',
      allowedOptionIds: [...APP_DECISION_FILE_CONFLICT_MULTI_OPTIONS],
      conflicts: [
        { name: '甲.md', assetId: 'as-a', revision: 2 },
        { name: '乙.md', assetId: 'as-b', revision: 5 },
      ],
      manifest: { kind: 'file_batch', name: '甲.md', fileCount: 2, totalBytes: 20, sampleNames: ['甲.md', '乙.md'] },
    })
    registerTokenFor(decision, [
      manifestItem({ name: '甲.md', replaceAssetId: 'as-a', replaceExpectedRevision: 2 }),
      manifestItem({ name: '乙.md', replaceAssetId: 'as-b', replaceExpectedRevision: 5 }),
    ])
    const job = makeJob([one, two], decision.transferId)
    const toolMsg = makeUploadToolMessage(SESSION_ID)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'ignore session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = [toolMsg] as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    const requestId = sm.getPendingQuestion(SESSION_ID)!.requestId

    // The ignore branch needs a non-null executor deps seam (it never RUNS
    // the pass — the stub only crosses the null check).
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' } as never
    const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'ignore'))
    expect(result).toEqual({ status: 'accepted' })

    // The row lands done (nothing failed), the items are skipped…
    expect(markerStatusOf(toolMsg.toolResult)).toBe('done')
    expect(one.status).toBe('skipped')
    expect(two.status).toBe('skipped')
    // …and the job is RELEASED — before the fix it sat `running` until the
    // 24h TTL on this mainstream path.
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    expect(job.state).toBe('terminal')
    expect(job.terminalStatus).toBe('done')
  })

  it('追加3 G: a chained conflict question that cannot land releases the job (row cancelled)', async () => {
    const conflictOne = jobItem({ name: '甲.md', replaceAssetId: 'as-a', replaceExpectedRevision: 2 })
    const conflictTwo = jobItem({ name: '乙.md', replaceAssetId: 'as-b', replaceExpectedRevision: 5 })
    const decision = makeDecision()
    // The token manifest holds ONLY conflict items — the 'upload' answer has
    // nothing decided to upload, and the chained question must land next.
    registerTokenFor(decision, [
      manifestItem({ name: '甲.md', replaceAssetId: 'as-a', replaceExpectedRevision: 2 }),
      manifestItem({ name: '乙.md', replaceAssetId: 'as-b', replaceExpectedRevision: 5 }),
    ])
    const job = makeJob([conflictOne, conflictTwo], decision.transferId)
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'chain session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)

    // OCCUPY the question slot: the chained conflict question will refuse
    // (Gate3) and the branch lands the row cancelled instead. The chain
    // pre-pass needs a non-null executor deps seam (it never RUNS — the
    // decided set is empty; the stub only crosses the null check).
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' } as never
    const token = getUploadDecisionToken(decision.transferId, {
      sessionId: SESSION_ID, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })!
    ;(managed as unknown as { pendingQuestion: unknown }).pendingQuestion = {
      requestId: 'q-fake-occupant',
      sessionId: SESSION_ID,
      createdAt: Date.now(),
      questions: [],
      invocationSource: 'internal',
    }
    // The CHAIN orchestration (confirm answer 'upload' with an all-conflict
    // manifest): empty decided set → terminal land; the chained question then
    // refuses on the occupied slot → the row lands cancelled.
    await (sm as unknown as {
      continueUploadDecisionAfterAnswer: (s: string, t: unknown, c: string) => Promise<void>
    }).continueUploadDecisionAfterAnswer(SESSION_ID, token, 'upload')
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = null

    expect(conflictOne.status).toBe('cancelled')
    expect(conflictTwo.status).toBe('cancelled')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    expect(job.state).toBe('terminal')
  })

  it('追加3 H: executor_unavailable lands the row failed AND releases the job', async () => {
    // The F2 describe wires NO projectContextFacadeDeps — the executor seam
    // is absent, exactly the executor_unavailable branch.
    const decided = jobItem({ name: '报告.md' })
    const { decision, toolMsg, requestId } = await seedConfirm([decided])

    const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'upload'))
    expect(result).toEqual({ status: 'accepted' })

    expect(markerStatusOf(toolMsg.toolResult)).toBe('failed')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
    const job = getChatTransferJobByTransferId(decision.transferId)!
    expect(job.state).toBe('terminal')
    expect(job.terminalStatus).toBe('failed')
  })
  it('追加3: an answer whose token vanishes between commit and consume lands the row expired and releases the job', async () => {
    const decided = jobItem({ name: '报告.md' })
    const { decision, toolMsg, requestId } = await seedConfirm([decided])

    // The token disappears in the window between the durable commit and the
    // one-shot consume (simulated at the consume seam).
    const smAny = sm as unknown as { consumeAnyAppDecisionToken: unknown }
    const realConsume = smAny.consumeAnyAppDecisionToken
    smAny.consumeAnyAppDecisionToken = () => null
    try {
      const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'upload'))
      expect(result).toEqual({ status: 'accepted' })
      // The row landed EXPIRED (not stuck `executing`)…
      expect(markerStatusOf(toolMsg.toolResult)).toBe('expired')
      // …and the job was released by the leak-C settle inside the expiry.
      expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
      expect(getChatTransferJobByTransferId(decision.transferId)!.state).toBe('terminal')
      expect(decided.status).toBe('cancelled')
    } finally {
      delete smAny.consumeAnyAppDecisionToken
    }
  })
  // ---------------------------------------------------------------------------
  // 增量复审 P2 — the hydration sweep's abandonment is bound to the
  // hydrating session. Branch creation copies the source session's messages
  // up to the branch point (including a still-awaiting upload marker) and
  // hydrates them on load; the token stays bound to the SOURCE session, so
  // the sweep's scope check always fails THERE. Without the session binding
  // the unbound lookup abandoned the SOURCE session's live upload job —
  // its confirm card and token kept hanging while the job was already
  // terminal, and answering「上传」uploaded 0 files and landed cancelled.
  // ---------------------------------------------------------------------------

  it('追加3 增量 P2: branching off a pending-upload row does NOT abandon the SOURCE session job; the source answer still uploads', async () => {
    const decided = jobItem({ name: '报告.md' })
    const { decision, toolMsg, requestId, managed } = await seedConfirm([decided])
    const sourceJob = getChatTransferJobByTransferId(decision.transferId)!
    expect(sourceJob.state).toBe('running')

    // Create the branch's on-disk session as a COPY of the source's
    // persisted messages (what createSession's branch copy produces): it
    // carries the still-awaiting upload marker.
    const storeRoot = join(tmpRoot, 'project-sessions', PROJECT_ID)
    const branchId = 'sess-branch-of-upload'
    mkdirSync(dirname(getSessionFilePath(storeRoot, branchId)), { recursive: true })
    const { copyFileSync } = await import('node:fs')
    copyFileSync(getSessionFilePath(storeRoot, SESSION_ID), getSessionFilePath(storeRoot, branchId))
    const branchManaged = createManagedSession(
      { id: branchId, name: 'branch of upload session', accountId: ACCOUNT_ID, createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    // createSession seeds branches with messagesLoaded=false — the load
    // (and its sweep) happens lazily on the first messages access.
    expect(branchManaged.messagesLoaded).toBe(false)

    // The production path: ensureMessagesLoaded → loadMessagesFromDisk →
    // the orphaned-marker sweep.
    await (sm as unknown as {
      ensureMessagesLoaded: (m: unknown) => Promise<void>
    }).ensureMessagesLoaded(branchManaged)

    // P2: the sweep expired the BRANCH's copied marker, but the SOURCE
    // session's live job must be untouched (same transferId, OTHER session).
    expect(sourceJob.state).toBe('running')
    expect(decided.status).toBe('pending')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).not.toBeNull()

    // And the source session's answer STILL uploads: stub the executor pass
    // (the marker row lands done with 1 upload)…
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' } as never
    const uploaded: string[] = []
    ;(sm as unknown as {
      runTokenBoundUploadPass: (
        deps: unknown,
        job: unknown,
        onlyIds: ReadonlySet<string>,
        mode: 'create' | 'replace',
        emitProgress: (e: unknown) => void,
      ) => Promise<'done' | 'partial' | 'failed' | 'cancelled'>
    }).runTokenBoundUploadPass = async (_deps, jobArg, onlyIds, _mode, _emitProgress) => {
      const typedJob = jobArg as ChatTransferJob
      for (const item of typedJob.items) {
        if (onlyIds.has(item.id)) {
          uploaded.push(item.name)
          item.status = 'done'
          item.assetId = `as-${item.name}`
          item.version = 1
        }
      }
      return 'done'
    }

    const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'upload'))
    expect(result).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')

    // …one file uploaded, the row done, the job released.
    expect(uploaded).toEqual(['报告.md'])
    expect(markerStatusOf(toolMsg.toolResult)).toBe('done')
    expect(decided.status).toBe('done')
    expect(getRunningChatTransferJobForSession(SESSION_ID)).toBeNull()
  })
})
