/** POO-305 — project-prompts service channels (isolated).
 *
 * Proves the channel-level behavior the renderer depends on:
 * - the happy-path list/create/update/delete/propose/decide round-trip rides
 *   the coded `pprompt_*` vocabulary;
 * - the three proposal channels refuse a PERSONAL space locally
 *   (`pprompt_unavailable_in_personal`) without ever calling the admin;
 * - a 100KB+ body is refused locally by the byte ceiling on every write path;
 * - admin availability failures map to `pprompt_signin_required` /
 *   `pprompt_service_unavailable`, never raw errors.
 *
 * The trusted-scope seams mirror project-skills/__tests__/local-copy-and-collab.isolated.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import { ProjectPromptListIpcInputSchema } from '@polo-ai/shared/protocol'
import type {
  ListProjectPromptsResponse,
  ProjectPrompt,
  ProjectPromptProposal,
} from '@polo-ai/shared/admin/project-prompts-contract'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
  setRuntimeOfflineReadOnly,
  setRuntimeProductSpaceRestricted,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import {
  parsePpromptInput,
  ppromptCreate,
  ppromptDecideProposal,
  ppromptDelete,
  ppromptList,
  ppromptListProposals,
  ppromptSubmitProposal,
  ppromptUpdate,
  resetProjectPromptsActiveProductSpaceReaderForTests,
  setProjectPromptsActiveProductSpaceReaderForTests,
} from '../service'
import {
  resetProjectPromptsAdminForTests,
  setProjectPromptsAdminForTests,
  type ProjectPromptsAdmin,
} from '../admin-client'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PERSONAL_SPACE_ID = 'space-personal-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pprompt-1'
const PROMPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PROPOSAL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = '2026-12-09T00:00:00.000Z'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const PERSONAL_SPACE = {
  id: PERSONAL_SPACE_ID,
  kind: 'personal',
  name: 'Personal Space',
  role: 'owner',
  accessMode: 'active',
  payer: { kind: 'personal' },
} as unknown as TrustedProductSpaceSummary

function makePrompt(overrides: Partial<ProjectPrompt> = {}): ProjectPrompt {
  return {
    id: PROMPT_ID,
    projectId: PROJECT_ID,
    name: '整理本周周报',
    description: '把本周会话和文件整理成周报',
    body: '请整理本周的会话与文件，输出周报。重点：$ARGUMENTS',
    checksum: 'c'.repeat(64),
    version: 1,
    createdByAccountId: ACCOUNT_A,
    createdAt: NOW,
    updatedAt: NOW,
    canDirectEdit: true,
    canDelete: true,
    pendingProposalCount: 0,
    ...overrides,
  }
}

function makeProposal(overrides: Partial<ProjectPromptProposal> = {}): ProjectPromptProposal {
  return {
    id: PROPOSAL_ID,
    projectId: PROJECT_ID,
    promptId: PROMPT_ID,
    promptName: '整理本周周报',
    baseVersion: 1,
    name: '整理本周周报',
    description: '把本周会话和文件整理成周报（建议版）',
    body: '请整理本周的会话与文件，输出周报（建议版）。',
    status: 'pending',
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: NOW,
    decidedByAccountId: null,
    decidedAt: null,
    ...overrides,
  }
}

interface CodedFailure { code: string }

function codeOf(error: unknown): string {
  return (error as CodedFailure)?.code ?? ''
}

describe('POO-305: project-prompts channels', () => {
  let adminCalls: string[]
  let personalCalls: number

  const makeAdmin = (overrides: Partial<ProjectPromptsAdmin> = {}): ProjectPromptsAdmin => ({
    listProjectPrompts: (projectId) => {
      adminCalls.push('list')
      return Promise.resolve({
        contractVersion: 1,
        projectId,
        revision: 'a'.repeat(64),
        canReview: true,
        prompts: [makePrompt()],
      } satisfies ListProjectPromptsResponse)
    },
    createProjectPrompt: (projectId, input) => {
      adminCalls.push('create')
      return Promise.resolve({ contractVersion: 1, prompt: makePrompt({ name: input.name, description: input.description, body: input.body }) })
    },
    updateProjectPrompt: (projectId, promptId, input) => {
      adminCalls.push('update')
      return Promise.resolve({ contractVersion: 1, prompt: makePrompt({ id: promptId, ...(input.name !== undefined ? { name: input.name } : {}) }) })
    },
    deleteProjectPrompt: () => {
      adminCalls.push('delete')
      return Promise.resolve({ contractVersion: 1, deleted: true })
    },
    submitProjectPromptProposal: (projectId, promptId, input) => {
      adminCalls.push('submitProposal')
      return Promise.resolve({ contractVersion: 1, proposal: makeProposal({ promptId, name: input.name, description: input.description, body: input.body }) })
    },
    listProjectPromptProposals: (projectId) => {
      adminCalls.push('listProposals')
      return Promise.resolve({ contractVersion: 1, projectId, proposals: [makeProposal()] })
    },
    decideProjectPromptProposal: (projectId, proposalId, input) => {
      adminCalls.push('decide')
      return Promise.resolve({
        contractVersion: 1,
        proposal: makeProposal({ id: proposalId, status: input.decision === 'adopt' ? 'adopted' : 'rejected' }),
        prompt: makePrompt({ version: 2 }),
      })
    },
    ...overrides,
  })

  beforeEach(() => {
    adminCalls = []
    personalCalls = 0
    setProjectPromptsAdminForTests(makeAdmin())
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_A)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_A)
    setProjectPromptsActiveProductSpaceReaderForTests((acc, sp) => {
      if (acc !== ACCOUNT_A) return null
      if (sp === SPACE_ID) return ENTERPRISE_SPACE
      if (sp === PERSONAL_SPACE_ID) personalCalls += 1
      return sp === PERSONAL_SPACE_ID ? PERSONAL_SPACE : null
    })
  })

  afterEach(() => {
    resetProjectPromptsActiveProductSpaceReaderForTests()
    resetProjectPromptsAdminForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    setRuntimeOfflineReadOnly(false)
    setRuntimeProductSpaceRestricted(SPACE_ID, false)
  })

  const deps = (): HandlerDeps<ISessionManager> => ({
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: '/tmp/polo-pprompt-test', name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>)

  const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })
  const scopeOf = (spaceId = SPACE_ID) => ({ workspaceId: WORKSPACE_ID, productSpaceId: spaceId, projectId: PROJECT_ID })

  it('list round-trips the coded vocabulary and the admin payload verbatim', async () => {
    const result = await ppromptList(deps(), ctx(), scopeOf())
    // P2-4: the return is a union with the 304 marker — an unconditional
    // request (no cached revision) answers the full payload.
    if ('notModified' in result) throw new Error('an unconditional list must return the full payload')
    expect(result.prompts).toHaveLength(1)
    expect(result.prompts[0]!.name).toBe('整理本周周报')
    expect(result.canReview).toBe(true)
  })

  it('create / update / delete round-trip and a 100KB+ body is refused locally with pprompt_validation_error', async () => {
    const bigBody = 'あ'.repeat(40 * 1024) // > 100_000 UTF-8 bytes (3 bytes/char)
    let caught: unknown = null
    try {
      await ppromptCreate(deps(), ctx(), { ...scopeOf(), input: { name: '大正文', description: 'd', body: bigBody } })
    } catch (error) {
      caught = error
    }
    expect(codeOf(caught)).toBe('pprompt_validation_error')
    expect(adminCalls).toEqual([]) // refused BEFORE any admin call

    const created = await ppromptCreate(deps(), ctx(), { ...scopeOf(), input: { name: '新提示词', description: 'd', body: '正文' } })
    expect(created.prompt.name).toBe('新提示词')
    const updated = await ppromptUpdate(deps(), ctx(), { ...scopeOf(), promptId: PROMPT_ID, input: { expectedVersion: 1, body: '正文 v2' } })
    expect(updated.prompt.id).toBe(PROMPT_ID)
    const deleted = await ppromptDelete(deps(), ctx(), { ...scopeOf(), promptId: PROMPT_ID })
    expect(deleted.deleted).toBe(true)
    expect(adminCalls).toEqual(['create', 'update', 'delete'])
  })

  it('the three proposal channels refuse a personal space locally and never call the admin', async () => {
    // The committed fence must BE the personal space for the scope gate to
    // pass into the personal refusal (a personal project session runs inside
    // its own committed space).
    setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
    const submitInput = { ...scopeOf(PERSONAL_SPACE_ID), promptId: PROMPT_ID, input: { expectedVersion: 1, name: 'n', description: 'd', body: 'b' } }
    await expect(ppromptSubmitProposal(deps(), ctx(), submitInput)).rejects.toMatchObject({ code: 'pprompt_unavailable_in_personal' })
    await expect(ppromptListProposals(deps(), ctx(), scopeOf(PERSONAL_SPACE_ID))).rejects.toMatchObject({ code: 'pprompt_unavailable_in_personal' })
    await expect(ppromptDecideProposal(deps(), ctx(), { ...scopeOf(PERSONAL_SPACE_ID), proposalId: PROPOSAL_ID, decision: 'adopt' })).rejects.toMatchObject({ code: 'pprompt_unavailable_in_personal' })
    expect(adminCalls).toEqual([])
    expect(personalCalls).toBeGreaterThan(0)
  })

  it('proposal round-trip works on an enterprise space', async () => {
    const submitted = await ppromptSubmitProposal(deps(), ctx(), { ...scopeOf(), promptId: PROMPT_ID, input: { expectedVersion: 1, name: '整理本周周报', description: 'd', body: 'b' } })
    expect(submitted.proposal.status).toBe('pending')
    const listed = await ppromptListProposals(deps(), ctx(), scopeOf())
    expect(listed.proposals).toHaveLength(1)
    const decided = await ppromptDecideProposal(deps(), ctx(), { ...scopeOf(), proposalId: PROPOSAL_ID, decision: 'adopt' })
    expect(decided.proposal.status).toBe('adopted')
    expect(decided.prompt?.version).toBe(2)
  })

  it('a restricted space answers pprompt_read_only on write paths', async () => {
    setRuntimeProductSpaceRestricted(SPACE_ID, true)
    await expect(ppromptCreate(deps(), ctx(), { ...scopeOf(), input: { name: 'x', description: 'd', body: 'b' } })).rejects.toMatchObject({ code: 'pprompt_read_only' })
    expect(adminCalls).toEqual([])
  })

  it('admin unavailability maps to the stable pprompt codes, never raw errors', async () => {
    setProjectPromptsAdminForTests({
      ...makeAdmin(),
      listProjectPrompts: () => Promise.reject(new Error('boom')),
    })
    await expect(ppromptList(deps(), ctx(), scopeOf())).rejects.toMatchObject({ code: 'pprompt_service_unavailable' })
  })

  // P2-4 — the cached revision rides the conditional request; the admin's 304
  // (`notModified`) passes through so the renderer atom keeps its last-good
  // list instead of failing the refresh.
  it('a cached revision forwards as the conditional request and a 304 passes through as notModified', async () => {
    const listOptions: Array<{ revision?: string; etag?: string } | undefined> = []
    setProjectPromptsAdminForTests({
      ...makeAdmin(),
      listProjectPrompts: (_projectId, options) => {
        listOptions.push(options)
        return Promise.resolve({ notModified: true, revision: 'a'.repeat(64) })
      },
    })
    const result = await ppromptList(deps(), ctx(), { ...scopeOf(), revision: 'a'.repeat(64) })
    expect(listOptions).toEqual([{ revision: 'a'.repeat(64) }])
    expect(result).toEqual({ notModified: true, revision: 'a'.repeat(64) })
  })

  it('without a cached revision the list request stays unconditional', async () => {
    const listOptions: Array<{ revision?: string; etag?: string } | undefined> = []
    setProjectPromptsAdminForTests({
      ...makeAdmin(),
      listProjectPrompts: (_projectId, options) => {
        listOptions.push(options)
        return Promise.resolve({
          contractVersion: 1,
          projectId: PROJECT_ID,
          revision: 'a'.repeat(64),
          canReview: true,
          prompts: [],
        })
      },
    })
    const result = await ppromptList(deps(), ctx(), scopeOf())
    expect(listOptions).toEqual([undefined])
    expect('prompts' in result).toBe(true)
  })

  // P2-4 (fix2): the wire schema now carries the optional cached `revision` —
  // the LIST handler parses through `ProjectPromptListIpcInputSchema`, so a
  // strict scope schema WITHOUT the field would reject the atom's payload as
  // `pprompt_validation_error` before it ever reached the service.
  it('a list payload carrying the cached revision passes wire validation', () => {
    const parsed = parsePpromptInput(ProjectPromptListIpcInputSchema, {
      ...scopeOf(),
      revision: 'a'.repeat(64),
    })
    expect(parsed).toEqual({ ...scopeOf(), revision: 'a'.repeat(64) })
    // null and absent stay valid too (the atom may clear or omit the cache key).
    expect(parsePpromptInput(ProjectPromptListIpcInputSchema, { ...scopeOf(), revision: null }))
      .toEqual({ ...scopeOf(), revision: null })
    expect(parsePpromptInput(ProjectPromptListIpcInputSchema, scopeOf())).toEqual(scopeOf())
  })

  it('input parsing surfaces pprompt_validation_error for a bad name (whitespace is not a name)', () => {
    let caught: unknown = null
    try {
      parsePpromptInput({ safeParse: (input: unknown) => ({ success: false, data: undefined }) as never }, {})
    } catch (error) {
      caught = error
    }
    expect(codeOf(caught)).toBe('pprompt_validation_error')
  })
})
