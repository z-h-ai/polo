// POO-331 S3 — the app-decision chain (D13 / D6) at the SessionManager level.
//
// Coverage map (dispatch):
// - landing: tool message rewritten to the awaiting_user marker + pendingQuestion, ONE durable
//   commit; a persist failure rolls everything back and the tool errors.
// - answer routing: an answer to a persisted appDecision question writes NO answer message and
//   never resumes the model; the token is consumed once; the executor binds ONLY the token
//   manifest; the tool message lands terminal (done/failed/cancelled) and the tool_result event
//   is re-sent. Non-app answers keep the existing branch (covered by the request-user-input suite).
// - token guards: option outside the allowed set, replay after consumption, expiry.
// - mutex: an app decision cannot land over a pending question; request_user_input is rejected
//   while an app decision is pending; the model's own question NEVER carries appDecision.
// - restart: pending app questions are dropped (never restored to the input area); orphaned
//   awaiting/executing markers land terminal (expired / interrupted); a live token keeps its row.
// - lifecycle: stop clears the decision, drops the token, lands the row cancelled.
// - follow-up text: rename ≤256 required; overwrite note ≤500 required for non-direct editors.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  getSessionFilePath,
  writeSessionJsonl,
  type StoredSession,
} from '@polo-ai/shared/sessions'
import { setupI18n } from '@polo-ai/shared/i18n'
import type { QuestionRequest, QuestionResolution } from '@polo-ai/shared/protocol'
import type { StoredMessage } from '@polo-ai/core/types'
import { CHAT_TRANSFER_RESULT_V1, type AppDecisionRequest } from '@polo-ai/session-tools-core'
import { SessionManager, createManagedSession } from '../SessionManager.ts'
import {
  getAppDecisionToken,
  registerAppDecisionToken,
  resetAppDecisionRegistryForTests,
} from '../../project-skills/decision-registry'

setupI18n([])

const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj-app-decision-1'
const WORKSPACE_ID = 'ws-app-decision-1'

let transferSeq = 0

function makeDecision(overrides: Partial<AppDecisionRequest> = {}): AppDecisionRequest {
  transferSeq += 1
  return {
    appDecisionVersion: 1,
    kind: 'skill_conflict',
    transferId: `dt-${transferSeq}`,
    projectName: '测试项目',
    manifest: { kind: 'skill_package', name: '接口核对清单', fileCount: 6, totalBytes: 4096 },
    allowedOptionIds: ['overwrite', 'rename', 'cancel'],
    canDirectEdit: false,
    existingSkillName: '接口核对清单',
    existingSkillVersion: 3,
    suggestedSlug: 'api-check-2',
    followUp: {
      rename: { required: true, maxChars: 256 },
      note: { required: true, maxChars: 500 },
    },
    ...overrides,
  }
}

function registerTokenFor(decision: AppDecisionRequest, sessionId: string, overrides: {
  expiresAt?: number
  contentHash?: string
  sourcePath?: string
  canDirectEdit?: boolean
} = {}): void {
  registerAppDecisionToken({
    transferId: decision.transferId,
    // POO-332 widened AppDecisionKind with the two upload kinds; this helper
    // only ever builds SKILL tokens — the cast narrows back to the skill kinds.
    kind: decision.kind as 'skill_install_confirm' | 'skill_conflict',
    sessionId,
    workspaceId: WORKSPACE_ID,
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
    existingSkillId: 'skill-1',
    existingSkillVersion: decision.existingSkillVersion,
    suggestedSlug: decision.suggestedSlug,
    canDirectEdit: overrides.canDirectEdit ?? decision.canDirectEdit,
    allowedOptionIds: decision.allowedOptionIds,
    manifest: {
      sourcePath: overrides.sourcePath ?? '/Users/u/Downloads/api-check.zip',
      contentHash: overrides.contentHash ?? 'a'.repeat(64),
      fileCount: decision.manifest.fileCount,
      totalBytes: decision.manifest.totalBytes,
      name: decision.manifest.name,
    },
    createdAt: Date.now(),
    expiresAt: overrides.expiresAt ?? Date.now() + 24 * 60 * 60 * 1000,
  })
}

function makeTransferToolMessage(sessionId: string, overrides: Record<string, unknown> = {}): StoredMessage {
  return {
    id: `mt-${Math.random().toString(36).slice(2, 10)}`,
    type: 'tool',
    role: 'tool',
    content: '',
    timestamp: Date.now(),
    toolName: 'install_project_skill',
    toolUseId: `tu-${Math.random().toString(36).slice(2, 10)}`,
    toolStatus: 'executing',
    toolResult: '',
    ...overrides,
  } as unknown as StoredMessage
}

function awaitingMarkerLine(transferId: string): string {
  return `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({
    v: 1,
    transferId,
    kind: 'install',
    status: 'awaiting_user',
    conflict: { existingName: '接口核对清单', existingVersion: 3, canDirectEdit: false, suggestedSlug: 'api-check-2' },
  })}`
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

function makeAppQuestion(sessionId: string, decision: AppDecisionRequest): QuestionRequest {
  return {
    requestId: `q-app-${Math.random().toString(36).slice(2, 8)}`,
    sessionId,
    createdAt: Date.now(),
    questions: [
      {
        id: 'app',
        header: 'Install skill',
        question: 'What should happen?',
        options: decision.allowedOptionIds.map(optionId => ({ id: optionId, label: optionId, description: optionId })),
      },
    ],
    appDecision: decision,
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

/** Waits until a captured tool_result event carries the given marker status (the「落定」re-send). */
async function waitForTerminalEvent(events: Array<Record<string, unknown>>, status: string): Promise<void> {
  await waitFor(() => (events.filter(e => e.type === 'tool_result') as Array<Record<string, unknown>>)
    .some(e => markerStatusOf(e.result as string) === status))
}

describe('POO-331 S3: app decision landing (single durable commit + rollback)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appdecision-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
  })

  afterEach(() => {
    resetAppDecisionRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return {
      id: WORKSPACE_ID,
      name: 'Test Workspace',
      rootPath: tmpRoot,
      createdAt: Date.now(),
    } as never
  }

  function seedLiveSession(sessionId: string, messages: StoredMessage[] = []) {
    const managed = createManagedSession(
      {
        id: sessionId,
        name: 'app decision session',
        createdAt: Date.now(),
        productSpaceId: SPACE_ID,
        projectId: PROJECT_ID,
      },
      buildWorkspace(),
    )
    managed.messages = messages as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  function flushCalls(): { count: number } {
    const counter = { count: 0 }
    const real = (Object.getPrototypeOf(sm) as { flushSession: (id: string) => Promise<void> }).flushSession
    ;(sm as unknown as { flushSession: (id: string) => Promise<void> }).flushSession = (id: string) => {
      counter.count += 1
      return real.call(sm, id)
    }
    return counter
  }

  // Project-bound sessions persist under {workspaceRoot}/project-sessions/{projectId}/
  // (storeRootForManaged) — read THAT layout, not the legacy workspace root.
  function projectSessionsRoot(): string {
    // projectSessionStoreRoot = {workspaceRoot}/project-sessions/{projectId};
    // getSessionFilePath appends sessions/<id>/session.jsonl itself.
    return join(tmpRoot, 'project-sessions', PROJECT_ID)
  }

  function readDiskHeader(sessionId: string): Record<string, unknown> {
    const path = getSessionFilePath(projectSessionsRoot(), sessionId)
    return JSON.parse(readFileSync(path, 'utf-8').split('\n')[0]!)
  }

  function readDiskMessages(sessionId: string): Array<Record<string, unknown>> {
    const path = getSessionFilePath(projectSessionsRoot(), sessionId)
    const lines = readFileSync(path, 'utf-8').trim().split('\n').slice(1)
    return lines.map(l => JSON.parse(l))
  }

  it('lands: tool message → awaiting_user marker, pendingQuestion stamped main-process side, ONE flush, token still live', async () => {
    const sessionId = 'land-1'
    const decision = makeDecision()
    registerTokenFor(decision, sessionId)
    const toolMsg = makeTransferToolMessage(sessionId)
    const managed = seedLiveSession(sessionId, [toolMsg])

    const flush = flushCalls()
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    expect(flush.count).toBe(1)

    const pending = sm.getPendingQuestion(sessionId)
    expect(pending?.requestId).toMatch(/^q-/)
    expect(pending?.sessionId).toBe(sessionId)
    expect(pending?.appDecision?.transferId).toBe(decision.transferId)
    // Main process stamps the identity; the decision is data-only.
    expect(pending?.questions[0]?.id).toBe('app')

    expect(toolMsg.toolStatus).toBe('completed')
    expect(markerStatusOf(toolMsg.toolResult)).toBe('awaiting_user')
    expect(toolMsg.toolResult).toContain(decision.transferId)

    const eventTypes = events.map(e => e.type)
    expect(eventTypes).toContain('question_request')
    expect(eventTypes).toContain('tool_result')

    // Token still resolvable (consumption happens on the answer).
    expect(getAppDecisionToken(decision.transferId, {
      sessionId, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).not.toBeNull()

    // Durable: the header carries the pending question and the message on disk is rewritten.
    const header = readDiskHeader(sessionId)
    expect(header.hasPendingQuestion).toBe(true)
    const diskTool = readDiskMessages(sessionId).find(m => m.toolUseId === toolMsg.toolUseId)
    expect(markerStatusOf(diskTool?.toolResult as string)).toBe('awaiting_user')
  })

  it('persist failure rolls back BOTH mutations, drops the token, and throws (the tool errors)', async () => {
    const sessionId = 'land-fault-1'
    const decision = makeDecision()
    registerTokenFor(decision, sessionId)
    const toolMsg = makeTransferToolMessage(sessionId)
    const managed = seedLiveSession(sessionId, [toolMsg])

    const real = (Object.getPrototypeOf(sm) as { flushSession: (id: string) => Promise<void> }).flushSession
    let failures = 0
    ;(sm as unknown as { flushSession: (id: string) => Promise<void> }).flushSession = (id: string) => {
      failures += 1
      if (failures === 1) return Promise.reject(new Error('disk gone'))
      return real.call(sm, id)
    }

    await expect((sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)).rejects.toThrow('Failed to persist the app decision')

    // Rollback: executing tool message restored, no pending question, no events.
    expect(toolMsg.toolStatus).toBe('executing')
    expect(toolMsg.toolResult).toBe('')
    expect(sm.getPendingQuestion(sessionId)).toBeNull()
    expect(events.map(e => e.type)).not.toContain('question_request')
    // Token invalidated — a retry cannot resolve a half-landed decision.
    expect(getAppDecisionToken(decision.transferId, {
      sessionId, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })

  it('mutex (D13 #6): an app decision cannot land over a pending question — rejected, token dropped, tool message untouched', async () => {
    const sessionId = 'land-mutex-1'
    const decision = makeDecision()
    registerTokenFor(decision, sessionId)
    const toolMsg = makeTransferToolMessage(sessionId)
    const managed = seedLiveSession(sessionId, [toolMsg])
    const regular: QuestionRequest = {
      requestId: 'q-regular-1',
      sessionId,
      createdAt: Date.now(),
      questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [{ id: 'a', label: 'A', description: 'd' }] }],
    }
    managed.pendingQuestion = regular

    await expect((sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)).rejects.toThrow('another question is already awaiting')

    expect(managed.pendingQuestion?.requestId).toBe('q-regular-1')
    expect(toolMsg.toolStatus).toBe('executing')
    expect(getAppDecisionToken(decision.transferId, {
      sessionId, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
  })
})

describe('POO-331 S3: the model can neither piggyback nor break the app chain', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appdecision-model-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
  })

  afterEach(() => {
    resetAppDecisionRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  function seedLiveSession(sessionId: string, messages: StoredMessage[] = []) {
    const managed = createManagedSession(
      { id: sessionId, name: 'model question session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = messages as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  it('GUARD: a model request_user_input question NEVER carries appDecision (field-by-field assembly)', async () => {
    const sessionId = 'model-guard-1'
    const managed = seedLiveSession(sessionId, [makeTransferToolMessage(sessionId)])
    const questions = [
      {
        id: 'q1',
        header: 'Deploy',
        question: 'Deploy to staging now?',
        options: [
          { id: 'now', label: 'Deploy now', description: 'Start immediately' },
          { id: 'later', label: 'Wait', description: 'Hold off' },
        ],
      },
    ]
    await (sm as unknown as {
      routeAgentQuestionRequested: (m: unknown, q: unknown, g: number) => Promise<void>
    }).routeAgentQuestionRequested(managed, questions, 0)

    const pending = sm.getPendingQuestion(sessionId)
    expect(pending).not.toBeNull()
    expect('appDecision' in (pending as object)).toBe(false)
    expect(pending?.appDecision).toBeUndefined()
    // And answering it takes the REGULAR branch (resume owed) — covered by the
    // request-user-input suite; here just confirm no token machinery engaged.
  })

  it('mutex gate 4: request_user_input is rejected while an app decision is pending', async () => {
    const sessionId = 'model-mutex-1'
    const decision = makeDecision()
    registerTokenFor(decision, sessionId)
    const managed = seedLiveSession(sessionId, [makeTransferToolMessage(sessionId)])
    managed.pendingQuestion = makeAppQuestion(sessionId, decision)

    const questions = [
      {
        id: 'q1',
        header: 'Deploy',
        question: 'Deploy to staging now?',
        options: [
          { id: 'now', label: 'Deploy now', description: 'Start immediately' },
          { id: 'later', label: 'Wait', description: 'Hold off' },
        ],
      },
    ]
    await expect((sm as unknown as {
      routeAgentQuestionRequested: (m: unknown, q: unknown, g: number) => Promise<void>
    }).routeAgentQuestionRequested(managed, questions, 0)).rejects.toThrow('app decision is awaiting')

    // The app decision stays authoritative.
    expect(managed.pendingQuestion?.appDecision?.transferId).toBe(decision.transferId)
  })
})

describe('POO-331 S3: answer routing on the persisted appDecision', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>
  let resumeAttempts: number
  let installInputs: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appdecision-answer-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    events = []
    resumeAttempts = 0
    installInputs = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => {
      resumeAttempts += 1
    }
  })

  afterEach(() => {
    resetAppDecisionRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  /** Seeds a session that already holds a LANDED app decision (via the real landing path). */
  async function seedLanded(sessionId: string, decisionOverrides: Partial<AppDecisionRequest> = {}, tokenOverrides: {
    contentHash?: string
    canDirectEdit?: boolean
    expiresAt?: number
  } = {}) {
    const decision = makeDecision(decisionOverrides)
    registerTokenFor(decision, sessionId, tokenOverrides)
    const toolMsg = makeTransferToolMessage(sessionId)
    const managed = createManagedSession(
      { id: sessionId, name: 'answer session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = [toolMsg] as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    return { managed, toolMsg, decision, requestId: sm.getPendingQuestion(sessionId)!.requestId }
  }

  function stubExecutor(result: unknown | ((input: Record<string, unknown>) => unknown), deps = { stub: 'deps' }): void {
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = deps
    ;(sm as unknown as {
      runTokenBoundSkillInstall: (deps: unknown, ctx: unknown, input: Record<string, unknown>) => Promise<unknown>
    }).runTokenBoundSkillInstall = async (_deps, _ctx, input) => {
      installInputs.push(input)
      return typeof result === 'function' ? (result as (i: Record<string, unknown>) => unknown)(input) : result
    }
  }

  function readDiskHeader(sessionId: string): Record<string, unknown> {
    const root = join(tmpRoot, 'project-sessions', PROJECT_ID)
    return JSON.parse(readFileSync(getSessionFilePath(root, sessionId), 'utf-8').split('\n')[0]!)
  }

  function readDiskMessages(sessionId: string): Array<Record<string, unknown>> {
    const root = join(tmpRoot, 'project-sessions', PROJECT_ID)
    const lines = readFileSync(getSessionFilePath(root, sessionId), 'utf-8').trim().split('\n').slice(1)
    return lines.map(l => JSON.parse(l))
  }

  it('overwrite answer: NO answer message, NO resume, token consumed once, executor bound to the token manifest, tool message lands done', async () => {
    const sessionId = 'answer-overwrite-1'
    const { toolMsg, requestId, decision } = await seedLanded(sessionId)
    stubExecutor({
      status: 'installed', mode: 'published',
      skill: { id: 'skill-1', slug: 'api-check', name: '接口核对清单', version: 4 },
      fileCount: 6,
    })

    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite', 'fix typo'))
    expect(result).toEqual({ status: 'accepted' })
    expect(resumeAttempts).toBe(0)

    await waitForTerminalEvent(events, 'done')
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'done')

    // The executor saw ONLY the token manifest + the answer text — no path ever rode the answer.
    expect(installInputs).toHaveLength(1)
    expect(installInputs[0]).toMatchObject({
      sourcePath: '/Users/u/Downloads/api-check.zip',
      expectedContentHash: 'a'.repeat(64),
      overwriteSkillId: 'skill-1',
      note: 'fix typo',
    })

    const markerLine = toolMsg.toolResult!.split('\n').find(l => l.startsWith(`${CHAT_TRANSFER_RESULT_V1} `))!
    const payload = JSON.parse(markerLine.slice(CHAT_TRANSFER_RESULT_V1.length)) as Record<string, unknown>
    expect(payload.status).toBe('done')
    expect(payload.choice).toBe('overwrite')
    expect((payload.installed as Record<string, unknown>).name).toBe('接口核对清单')
    expect((payload.installed as Record<string, unknown>).fileCount).toBe(6)

    // No answer/cancel user message was written for the app decision.
    const diskMessages = readDiskMessages(sessionId)
    expect(diskMessages.some(m => m.questionResponse)).toBe(false)

    // Token consumed one-shot.
    expect(getAppDecisionToken(decision.transferId, {
      sessionId, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()

    // Events: question_resolved(answer) + the tool_result re-send.
    expect(events.some(e => e.type === 'question_resolved' && e.action === 'answer')).toBe(true)
    const toolResults = events.filter(e => e.type === 'tool_result') as Array<Record<string, unknown>>
    expect(toolResults.length).toBeGreaterThanOrEqual(2)
    expect(markerStatusOf(toolResults[toolResults.length - 1]!.result as string)).toBe('done')

    // Disk: the terminal row is durable and the pending header is cleared.
    const header = readDiskHeader(sessionId)
    expect(header.hasPendingQuestion).toBe(false)
    const diskTool = diskMessages.find(m => m.toolUseId === toolMsg.toolUseId)
    expect(markerStatusOf(diskTool?.toolResult as string)).toBe('done')
  })

  it('execution failure: tool message lands failed with a FIXED reason vocabulary word', async () => {
    const sessionId = 'answer-fail-1'
    const { toolMsg, requestId } = await seedLanded(sessionId)
    stubExecutor(async () => {
      throw Object.assign(new Error('Unable to read local skill source'), { code: 'pskill_import_read_failed' })
    })

    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite', 'fix typo'))
    expect(result).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'failed')

    const markerLine = toolMsg.toolResult!.split('\n').find(l => l.startsWith(`${CHAT_TRANSFER_RESULT_V1} `))!
    const payload = JSON.parse(markerLine.slice(CHAT_TRANSFER_RESULT_V1.length)) as Record<string, unknown>
    expect(payload.status).toBe('failed')
    expect(payload.reason).toBe('source_unreadable')
    // Honest head line — never Error:-led (D8).
    expect(toolMsg.toolResult!.split('\n')[0]!.startsWith('Error:')).toBe(false)
  })

  it('no executor wired (deps absent): lands failed with executor_unavailable', async () => {
    const sessionId = 'answer-nodeps-1'
    const { toolMsg, requestId } = await seedLanded(sessionId)
    // projectContextFacadeDeps stays null (default constructor).
    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite', 'fix typo'))
    expect(result).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'failed')
    const markerLine = toolMsg.toolResult!.split('\n').find(l => l.startsWith(`${CHAT_TRANSFER_RESULT_V1} `))!
    expect((JSON.parse(markerLine.slice(CHAT_TRANSFER_RESULT_V1.length)) as Record<string, unknown>).reason).toBe('executor_unavailable')
  })

  it('cancel choice: terminal immediately, project untouched, no execution', async () => {
    const sessionId = 'answer-cancel-1'
    const { toolMsg, requestId } = await seedLanded(sessionId)
    stubExecutor({ status: 'installed', mode: 'created', skill: { id: 'x', slug: 'x', name: 'x', version: 1 }, fileCount: 1 })

    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'cancel'))
    expect(result).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(toolMsg.toolResult) === 'cancelled')
    expect(installInputs).toHaveLength(0)
  })

  it('暂不回答 (= cancel): readable record + cancelled marker + token dropped, model not resumed', async () => {
    const sessionId = 'answer-skip-1'
    const { toolMsg, requestId } = await seedLanded(sessionId)
    stubExecutor({ status: 'installed', mode: 'created', skill: { id: 'x', slug: 'x', name: 'x', version: 1 }, fileCount: 1 })

    const result = await sm.respondToQuestion(sessionId, { action: 'cancel', requestId })
    expect(result).toEqual({ status: 'cancelled' })
    expect(resumeAttempts).toBe(0)
    expect(markerStatusOf(toolMsg.toolResult)).toBe('cancelled')
    expect(getAppDecisionToken((sm.getPendingQuestion(sessionId)?.appDecision?.transferId) ?? 'none', {
      sessionId, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()

    const diskMessages = readDiskMessages(sessionId)
    const record = diskMessages.find(m => m.questionResolution)
    expect(record).toBeDefined()
    expect((record!.questionResolution as Record<string, unknown>).requestId).toBe(requestId)
  })

  it('option outside the token allowed set → transient_failure, nothing mutated', async () => {
    const sessionId = 'guard-option-1'
    const { requestId } = await seedLanded(sessionId)
    const before = sm.getPendingQuestion(sessionId)?.requestId

    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'install'))
    expect(result.status).toBe('transient_failure')
    expect(sm.getPendingQuestion(sessionId)?.requestId).toBe(before)
    expect(installInputs).toHaveLength(0)
    expect(resumeAttempts).toBe(0)
  })

  it('replay: a second question reusing a CONSUMED transferId resolves stale and lands the row expired', async () => {
    const sessionId = 'guard-replay-1'
    const seeded = await seedLanded(sessionId)
    stubExecutor({
      status: 'installed', mode: 'published',
      skill: { id: 'skill-1', slug: 'api-check', name: '接口核对清单', version: 4 }, fileCount: 6,
    })
    const first = await sm.respondToQuestion(sessionId, answerOf(seeded.requestId, 'overwrite', 'fix typo'))
    expect(first).toEqual({ status: 'accepted' })
    await waitFor(() => markerStatusOf(seeded.toolMsg.toolResult) === 'done')

    // Simulate a replayed/stale duplicate question carrying the SAME (already consumed) transferId.
    const replayDecision = makeDecision({ transferId: seeded.decision.transferId })
    const replayAnswer = makeAppQuestion(sessionId, replayDecision)
    seeded.managed.pendingQuestion = replayAnswer

    const second = await sm.respondToQuestion(sessionId, answerOf(replayAnswer.requestId, 'overwrite', 'fix typo'))
    expect(second).toEqual({ status: 'stale' })
    expect(seeded.managed.pendingQuestion).toBeUndefined()
    expect(markerStatusOf(seeded.toolMsg.toolResult)).toBe('expired')
  })

  it('expired token → stale + row landed expired', async () => {
    const sessionId = 'guard-expired-1'
    // POO-373 test-only determinism fix: the OLD shape (`expiresAt:
    // Date.now() + 1` + a 5 ms sleep) raced the landing's own token guard —
    // when the landing took longer than 1 ms the registry swept the token
    // BEFORE the question ever landed and the landing threw instead
    // (~7-10% single-shot flake, reproduced at the 330d5dc19 baseline; not a
    // product race). Now: land with a far-future expiry, pin the landing
    // success explicitly, then freeze the process clock just past the
    // expiry — the registry sweep reads Date.now(), so no real waiting and
    // no millisecond margin is involved. setSystemTime is process-wide; the
    // finally restores it.
    const expiresAt = Date.now() + 60_000
    const { requestId, toolMsg, decision } = await seedLanded(sessionId, {}, { expiresAt })
    expect(sm.getPendingQuestion(sessionId)?.requestId).toBe(requestId)
    setSystemTime(expiresAt + 1)
    try {
      const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite', 'fix typo'))
      expect(result).toEqual({ status: 'stale' })
      expect(sm.getPendingQuestion(sessionId)).toBeNull()
      expect(markerStatusOf(toolMsg.toolResult)).toBe('expired')
      expect(toolMsg.toolResult).toContain(decision.transferId)
    } finally {
      setSystemTime()
    }
  })

  it('rename slug STILL taken → refused before consumption; the question stays pending', async () => {
    const sessionId = 'guard-rename-taken-1'
    const { requestId } = await seedLanded(sessionId)
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    ;(sm as unknown as {
      checkAppDecisionRenameSlugAvailable: (token: unknown, newName: string) => Promise<{ ok: boolean; message?: string }>
    }).checkAppDecisionRenameSlugAvailable = async () => ({ ok: false, message: 'taken' })

    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'rename', 'Another Name'))
    expect(result).toEqual({ status: 'transient_failure', message: 'taken' })
    // Nothing consumed, nothing landed, the form stays.
    expect(sm.getPendingQuestion(sessionId)?.requestId).toBe(requestId)
    expect(installInputs).toHaveLength(0)
  })
})

describe('POO-331 S3: follow-up text rules (D13 #8)', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appdecision-text-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = () => {}
    ;(sm as unknown as { sendMessage: () => Promise<void> }).sendMessage = async () => {}
  })

  afterEach(() => {
    resetAppDecisionRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  async function seedLanded(sessionId: string, decisionOverrides: Partial<AppDecisionRequest> = {}) {
    const decision = makeDecision(decisionOverrides)
    registerTokenFor(decision, sessionId)
    const toolMsg = makeTransferToolMessage(sessionId)
    const managed = createManagedSession(
      { id: sessionId, name: 'text session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = [toolMsg] as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    await (sm as unknown as {
      routeAgentAppDecisionRequested: (m: unknown, d: AppDecisionRequest, g: number) => Promise<void>
    }).routeAgentAppDecisionRequested(managed, decision, 0)
    return { requestId: sm.getPendingQuestion(sessionId)!.requestId }
  }

  it('rename is required and caps at 256 characters', async () => {
    const sessionId = 'text-rename-1'
    const { requestId } = await seedLanded(sessionId)

    const missing = await sm.respondToQuestion(sessionId, answerOf(requestId, 'rename'))
    expect(missing.status).toBe('transient_failure')

    const tooLong = await sm.respondToQuestion(sessionId, answerOf(requestId, 'rename', '名'.repeat(257)))
    expect(tooLong.status).toBe('transient_failure')

    // Nothing mutated by either attempt.
    expect(sm.getPendingQuestion(sessionId)?.requestId).toBe(requestId)
  })

  it('overwrite note is required for a member without direct-edit rights and caps at 500 characters', async () => {
    const sessionId = 'text-note-1'
    const { requestId } = await seedLanded(sessionId) // canDirectEdit: false → note required

    const missing = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite'))
    expect(missing.status).toBe('transient_failure')

    const tooLong = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite', 'n'.repeat(501)))
    expect(tooLong.status).toBe('transient_failure')

    expect(sm.getPendingQuestion(sessionId)?.requestId).toBe(requestId)
  })

  it('a direct editor may overwrite WITHOUT a note', async () => {
    const sessionId = 'text-note-optional-1'
    const localInputs: Array<Record<string, unknown>> = []
    const { requestId } = await seedLanded(sessionId, {
      canDirectEdit: true,
      followUp: { rename: { required: true, maxChars: 256 } },
    })
    ;(sm as unknown as { projectContextFacadeDeps: unknown }).projectContextFacadeDeps = { stub: 'deps' }
    ;(sm as unknown as {
      runTokenBoundSkillInstall: (deps: unknown, ctx: unknown, input: Record<string, unknown>) => Promise<unknown>
    }).runTokenBoundSkillInstall = async (_d, _c, input) => {
      localInputs.push(input)
      return { status: 'installed', mode: 'published', skill: { id: 's', slug: 's', name: 's', version: 2 }, fileCount: 1 }
    }

    const result = await sm.respondToQuestion(sessionId, answerOf(requestId, 'overwrite'))
    expect(result).toEqual({ status: 'accepted' })
    expect(localInputs[0]).toMatchObject({ overwriteSkillId: 'skill-1' })
  })
})

describe('POO-331 S3: restart sweep (D13 #9)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appdecision-restart-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
  })

  afterEach(() => {
    resetAppDecisionRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  function seedColdSession(sessionId: string, opts: { messages?: StoredMessage[]; pendingQuestion?: QuestionRequest }) {
    // Project-bound store root — must match storeRootForManaged or the loader
    // would never find the seeded record (projectSessionStoreRoot layout).
    const root = join(tmpRoot, 'project-sessions', PROJECT_ID)
    const filePath = getSessionFilePath(root, sessionId)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored: StoredSession = {
      id: sessionId,
      workspaceRootPath: tmpRoot,
      name: 'restart session',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: opts.messages ?? [],
      ...(opts.pendingQuestion ? { pendingQuestion: opts.pendingQuestion } : {}),
    } as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id: sessionId, name: stored.name, createdAt: stored.createdAt, productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  it('a pending app question is DROPPED (never restored to the input area)', async () => {
    const sessionId = 'restart-drop-1'
    const decision = makeDecision()
    const pending = makeAppQuestion(sessionId, decision)
    seedColdSession(sessionId, { pendingQuestion: pending })

    await (sm as unknown as { ensureMessagesLoaded: (m: unknown) => Promise<void> })
      .ensureMessagesLoaded((sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId))

    expect(sm.getPendingQuestion(sessionId)).toBeNull()
  })

  it('an orphaned awaiting_user marker lands expired; an executing marker lands interrupted', async () => {
    const sessionId = 'restart-sweep-1'
    const dead = makeTransferToolMessage(sessionId, { toolResult: awaitingMarkerLine('dt-dead-1') })
    const running = makeTransferToolMessage(sessionId, {
      toolResult: `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({ v: 1, transferId: 'dt-run-1', kind: 'install', status: 'executing', choice: 'overwrite' })}`,
    })
    seedColdSession(sessionId, { messages: [dead, running] })

    await (sm as unknown as { ensureMessagesLoaded: (m: unknown) => Promise<void> })
      .ensureMessagesLoaded((sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId))

    // The loader maps stored messages into NEW Message objects — assert via the
    // live session's messages (and disk), not the seed references.
    const managed = (sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as { messages: Array<Record<string, unknown>> }
    const loadedDead = managed.messages.find(m => m.toolUseId === dead.toolUseId) as { toolResult?: string }
    const loadedRunning = managed.messages.find(m => m.toolUseId === running.toolUseId) as { toolResult?: string }
    expect(markerStatusOf(loadedDead?.toolResult)).toBe('expired')
    expect(markerStatusOf(loadedRunning?.toolResult)).toBe('interrupted')
    expect(loadedDead?.toolResult).toContain('dt-dead-1')
    expect(loadedRunning?.toolResult).toContain('dt-run-1')
    // Durable.
    const diskRoot = join(tmpRoot, 'project-sessions', PROJECT_ID)
    const lines = readFileSync(getSessionFilePath(diskRoot, sessionId), 'utf-8').trim().split('\n').slice(1)
    const diskDead = lines.map(l => JSON.parse(l)).find(m => m.toolUseId === dead.toolUseId)
    expect(markerStatusOf(diskDead?.toolResult as string)).toBe('expired')
  })

  it('a LIVE token keeps its awaiting_user row untouched across a message reload', async () => {
    const sessionId = 'restart-live-1'
    const decision = makeDecision()
    registerTokenFor(decision, sessionId)
    const live = makeTransferToolMessage(sessionId, { toolResult: awaitingMarkerLine(decision.transferId) })
    seedColdSession(sessionId, { messages: [live] })

    await (sm as unknown as { ensureMessagesLoaded: (m: unknown) => Promise<void> })
      .ensureMessagesLoaded((sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId))

    expect(markerStatusOf(live.toolResult)).toBe('awaiting_user')
  })
})

describe('POO-331 S3: stop lifecycle + the next-turn model recap (D13 #11)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let events: Array<Record<string, unknown>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-appdecision-lifecycle-'))
    sm = new SessionManager()
    resetAppDecisionRegistryForTests()
    events = []
    ;(sm as unknown as { sendEvent: (e: unknown) => void }).sendEvent = (e: unknown) => {
      events.push(e as Record<string, unknown>)
    }
  })

  afterEach(() => {
    resetAppDecisionRegistryForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function buildWorkspace() {
    return { id: WORKSPACE_ID, name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  }

  function seedLive(sessionId: string, messages: StoredMessage[]) {
    const managed = createManagedSession(
      { id: sessionId, name: 'lifecycle session', createdAt: Date.now(), productSpaceId: SPACE_ID, projectId: PROJECT_ID },
      buildWorkspace(),
    )
    managed.messages = messages as never
    managed.messagesLoaded = true
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
    return managed
  }

  it('stop clears the app decision: token dropped, tool message lands cancelled, question_resolved cancel', async () => {
    const sessionId = 'stop-1'
    const decision = makeDecision()
    registerTokenFor(decision, sessionId)
    // Realistic fixture: the landed awaiting row the decision is waiting on.
    const toolMsg = makeTransferToolMessage(sessionId, { toolResult: awaitingMarkerLine(decision.transferId) })
    const managed = seedLive(sessionId, [toolMsg])
    managed.pendingQuestion = makeAppQuestion(sessionId, decision)

    await (sm as unknown as { clearPendingQuestionForSession: (m: unknown) => Promise<void> })
      .clearPendingQuestionForSession(managed)

    expect(managed.pendingQuestion).toBeUndefined()
    expect(markerStatusOf(toolMsg.toolResult)).toBe('cancelled')
    expect(getAppDecisionToken(decision.transferId, {
      sessionId, workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID,
    })).toBeNull()
    expect(events.some(e => e.type === 'question_resolved' && e.action === 'cancel')).toBe(true)
    expect(events.some(e => e.type === 'tool_result')).toBe(true)
    expect(managed.questionLifecycleTombstone?.reason).toBe('stopped')
  })

  it('model recap: terminal transfer AFTER the last assistant body is injected; a direct execution (assistant follows) is NOT', () => {
    const sessionId = 'recap-1'
    const doneMarker = `${CHAT_TRANSFER_RESULT_V1} ${JSON.stringify({
      v: 1, transferId: 'dt-done-1', kind: 'install', status: 'done', choice: 'overwrite',
      installed: { name: '接口核对清单', fileCount: 6 },
    })}`

    // Direct-execution shape: user → tool(done) → assistant with body → nothing to inject.
    const direct = seedLive('recap-direct', [
      { id: 'm1', role: 'user', type: 'user', content: 'install', timestamp: Date.now() },
      { id: 'm2', role: 'tool', type: 'tool', content: '', timestamp: Date.now(), toolName: 'install_project_skill', toolUseId: 'tu-1', toolResult: doneMarker, toolStatus: 'completed' },
      { id: 'm3', role: 'assistant', type: 'assistant', content: '已安装完成。', timestamp: Date.now() },
    ] as unknown as StoredMessage[])
    expect((sm as unknown as { buildChatTransferModelContext: (m: unknown) => string | null }).buildChatTransferModelContext(direct)).toBeNull()

    // App-decision shape: user → tool(done) with NO assistant after → recap due.
    const viaAsk = seedLive('recap-ask', [
      { id: 'm1', role: 'user', type: 'user', content: 'install', timestamp: Date.now() },
      { id: 'm2', role: 'tool', type: 'tool', content: '', timestamp: Date.now(), toolName: 'install_project_skill', toolUseId: 'tu-2', toolResult: doneMarker, toolStatus: 'completed' },
    ] as unknown as StoredMessage[])
    const recap = (sm as unknown as { buildChatTransferModelContext: (m: unknown) => string | null }).buildChatTransferModelContext(viaAsk)
    expect(recap).not.toBeNull()
    expect(recap).toContain('接口核对清单')
    expect(recap).toContain('6')

    // Non-terminal rows are never injected.
    const awaiting = seedLive('recap-await', [
      { id: 'm1', role: 'user', type: 'user', content: 'install', timestamp: Date.now() },
      { id: 'm2', role: 'tool', type: 'tool', content: '', timestamp: Date.now(), toolName: 'install_project_skill', toolUseId: 'tu-3', toolResult: awaitingMarkerLine('dt-wait-1'), toolStatus: 'completed' },
    ] as unknown as StoredMessage[])
    expect((sm as unknown as { buildChatTransferModelContext: (m: unknown) => string | null }).buildChatTransferModelContext(awaiting)).toBeNull()
  })
})
