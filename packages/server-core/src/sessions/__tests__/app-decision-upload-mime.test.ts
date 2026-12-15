// POO-373 (CUF-08, review P2-2) — the session APP-DECISION upload seam
// (SessionManager.runTokenBoundUploadPass → chatTransferUploadOneFile): the
// caller passes NO mime, so the create grant the fake admin receives must
// carry the SERVICE-INFERRED mime (same table as the UI entry). Unlike the
// POO-332 T4 suite — which stubs the upload pass — this drives the REAL
// pass end-to-end with a fake admin + an in-process PUT, at the exact seam
// CUF-08 names.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { QuestionResolution } from '@polo-ai/shared/protocol'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { StoredMessage } from '@polo-ai/core/types'
import { APP_DECISION_UPLOAD_CONFIRM_OPTIONS, CHAT_TRANSFER_RESULT_V1, type AppDecisionRequest } from '@polo-ai/session-tools-core'
import { SessionManager, createManagedSession } from '../SessionManager.ts'
import {
  getChatTransferJobByTransferId,
  registerChatTransferJob,
  registerUploadDecisionToken,
  resetChatTransferRegistryForTests,
  type ChatTransferItem,
  type ChatTransferJob,
  type UploadDecisionManifestItem,
} from '../../project-context/chat-transfer-registry'
import {
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../../project-context/service'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'

setupI18n([])
i18n.changeLanguage('zh-Hans')

const ACCOUNT_ID = 'account-answer-mime'
const SPACE_ID = 'space-answer-mime'
const PROJECT_ID = 'prj-answer-mime'
const WORKSPACE_ID = 'ws-answer-mime'
const SESSION_ID = 'sess-answer-mime'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-answer-mime',
  name: 'Answer Mime Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-answer-mime' },
} as unknown as TrustedProductSpaceSummary

const CAPS_BASE = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: true,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
}

let createdInputs: Array<{ mode: 'create' | 'replace'; name?: string; mime?: string }> = []
let realFetch: typeof globalThis.fetch | null = null

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

function makeFakeAdmin(): unknown {
  return {
    capabilities: async () => ({ ...CAPS_BASE }),
    createAsset: (_space: string, _project: string, input: { name: string; sizeBytes: number; mime?: string }) => {
      createdInputs.push({ mode: 'create', name: input.name, mime: input.mime })
      return {
        assetId: `as-${input.name}`,
        uploadId: 'up-answer',
        version: 1,
        uploadUrl: 'https://put.invalid/upload',
        method: 'PUT',
        requiredHeaders: { 'content-length': String(input.sizeBytes) },
        expiresAt: new Date().toISOString(),
        asset: {},
      }
    },
    createUpload: (_space: string, _project: string, _assetId: string, input: { sizeBytes: number; mime?: string }) => {
      createdInputs.push({ mode: 'replace', mime: input.mime })
      return {
        assetId: 'as-replace',
        uploadId: 'up-answer-replace',
        version: 2,
        uploadUrl: 'https://put.invalid/upload',
        method: 'PUT',
        requiredHeaders: { 'content-length': String(input.sizeBytes) },
        expiresAt: new Date().toISOString(),
        asset: {},
      }
    },
    completeUpload: (_space: string, _project: string, assetId: string) =>
      Promise.resolve({ published: true, asset: { id: assetId, name: assetId.replace(/^as-/, ''), currentVersion: 1 } }),
  }
}

async function waitFor(predicate: () => boolean, deadlineMs = 4000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error('waitFor: condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function markerStatusOf(toolResult: string | undefined): string | undefined {
  if (!toolResult) return undefined
  for (const line of toolResult.split('\n')) {
    if (!line.startsWith(`${CHAT_TRANSFER_RESULT_V1} `)) continue
    try {
      return (JSON.parse(line.slice(`${CHAT_TRANSFER_RESULT_V1} `.length)) as { status?: string }).status
    } catch {
      return undefined
    }
  }
  return undefined
}

describe('the app-decision upload pass carries the inferred mime (POO-373 review P2-2)', () => {
  let tmpRoot: string
  let fixtureRoot: string
  let sm: SessionManager
  let sourcePath: string

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-answer-mime-'))
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo373-answer-'))
    sm = new SessionManager()
    createdInputs = []
    resetChatTransferRegistryForTests()
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = () => {}
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => {}
    sm.setProjectContextFacadeDeps(makeDeps())
    mkdirSync(join(tmpRoot, 'project-sessions', PROJECT_ID), { recursive: true })
    // The decided item's bytes live on a REAL file (the pass stats it).
    sourcePath = join(fixtureRoot, '方案R1.md')
    writeFileSync(sourcePath, 'the answer plan')
    // Fence + space + admin + in-process PUT.
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
      if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
      return ENTERPRISE_SPACE
    })
    setProjectContextAdminForTests(makeFakeAdmin() as never)
    realFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
      // Drain the request body like the facade suite's fake fetch — an
      // undrained stream leaves the PUT pipeline orphaned and it ENOENTs on
      // the fixture after afterEach removes it, poisoning the next test.
      if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader()
        for (;;) {
          const { done } = await reader.read()
          if (done) break
        }
      }
      return { ok: true, status: 200, body: { cancel: async () => {} } }
    }) as unknown as typeof globalThis.fetch
  })

  afterEach(() => {
    if (realFetch) globalThis.fetch = realFetch
    realFetch = null
    setProjectContextAdminForTests(null)
    resetProjectContextActiveProductSpaceReaderForTests()
    resetChatTransferRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(fixtureRoot, { recursive: true, force: true })
    i18n.changeLanguage('zh-Hans')
  })

  function answerOf(requestId: string, choice: string): Extract<QuestionResolution, { action: 'answer' }> {
    return {
      action: 'answer',
      response: {
        requestId,
        answers: [{ questionId: 'app', selectedOptionIds: [choice] }],
      },
    }
  }

  it('confirm answer upload: the create grant carries the inferred mime text/markdown', async () => {
    const transferId = 'dt-answer-mime'
    const bytes = 'the answer plan'
    const item: ChatTransferItem = {
      id: 'it-1',
      sourcePath,
      name: '方案R1.md',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      status: 'pending',
      isUserAttachment: false,
    }
    const job: ChatTransferJob = registerChatTransferJob({
      jobId: 'ct-answer-mime',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      sessionTitle: '答案 mime 核对',
      transferId,
      items: [item],
      controller: new AbortController(),
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      state: 'running',
    })
    const manifestItem: UploadDecisionManifestItem = {
      sizeBytes: bytes.length,
      sha256: item.sha256!,
      isUserAttachment: false,
      path: sourcePath,
      name: '方案R1.md',
    }
    const decision: AppDecisionRequest = {
      appDecisionVersion: 1,
      kind: 'upload_confirm',
      transferId,
      projectName: PROJECT_ID,
      manifest: { kind: 'file_batch', name: '方案R1.md', fileCount: 1, totalBytes: bytes.length, sampleNames: ['方案R1.md'] },
      allowedOptionIds: [...APP_DECISION_UPLOAD_CONFIRM_OPTIONS],
    }
    registerUploadDecisionToken({
      transferId,
      kind: 'upload_confirm',
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      allowedOptionIds: decision.allowedOptionIds,
      manifest: [manifestItem],
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    })

    // Seed the live session holding the executing upload tool marker.
    const toolMsg = {
      id: 'mt-answer-mime',
      type: 'tool',
      role: 'tool',
      content: '',
      timestamp: Date.now(),
      toolName: 'upload_project_files',
      toolUseId: 'tu-answer-mime',
      toolStatus: 'executing',
      toolResult: '',
    } as unknown as StoredMessage
    const managed = createManagedSession(
      { id: SESSION_ID, name: 'answer mime session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      { id: WORKSPACE_ID, name: 'WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
    )
    managed.messages = [toolMsg] as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(SESSION_ID, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    const requestId = sm.getPendingQuestion(SESSION_ID)!.requestId

    // NO runTokenBoundUploadPass stub — the REAL pass runs.
    const result = await sm.respondToQuestion(SESSION_ID, answerOf(requestId, 'upload'))
    expect(result).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')

    void job
    expect(createdInputs).toHaveLength(1)
    expect(createdInputs[0]).toMatchObject({ mode: 'create', name: '方案R1.md', mime: 'text/markdown' })
    // POO-373 (追加3 idempotency): the executor settled the job FIRST; the
    // terminal landing's settle rewrite (running + no in-flight → terminal)
    // must not overwrite the executor's outcome.
    const settledJob = getChatTransferJobByTransferId(transferId)!
    expect(settledJob.state).toBe('terminal')
    expect(settledJob.terminalStatus).toBe('done')
  })
})
