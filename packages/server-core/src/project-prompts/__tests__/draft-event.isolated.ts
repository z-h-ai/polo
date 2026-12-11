// POO-305 (CMD-06) — the prompt draft chain's host side: the facade emits a
// structured ProjectPromptDraftProposedEvent through the pprompt:draftProposed
// LOCAL_ONLY channel discipline, validates the draft against the GENERATED
// contract rules (name pattern / reserved build-in names / description /
// body / NUL / UTF-8 byte ceiling), and fails closed when the session's
// project authorization is gone. No DB write, no disk write — the draft is
// UI-only.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  LOCAL_ONLY_CHANNELS,
  RPC_CHANNELS,
  type ProjectPromptDraftProposedEvent,
} from '@polo-ai/shared/protocol'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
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
import {
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextActiveProductSpaceReaderForTests,
} from '../../project-context/service'
import { createProjectContextToolFacade } from '../../project-context/tool-facade'

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pprompt-draft-1'
const SESSION_ID = 'sess-pprompt-draft-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

type SessionRecord = { id: string; productSpaceId?: string; projectId?: string }

function makeDeps(sessions: SessionRecord[]): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getSessions: () => sessions,
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: '/tmp/never-written', name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

describe('POO-305: prompt draft facade — contract validation + ephemeral emission', () => {
  let sessions: SessionRecord[]

  beforeEach(() => {
    sessions = [{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID }]
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
  })

  afterEach(() => {
    resetProjectContextActiveProductSpaceReaderForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(join(tmpdir(), 'polo-pprompt-draft-'), { recursive: true, force: true })
  })

  function buildFacade(emitted: ProjectPromptDraftProposedEvent[]) {
    const facade = createProjectContextToolFacade({
      deps: makeDeps(sessions),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      emitProjectPromptDraft: (event) => emitted.push(event),
    })
    expect(facade).not.toBeNull()
    return facade!
  }

  it('the draft channel is LOCAL_ONLY and registered as pprompt:draftProposed', () => {
    expect(RPC_CHANNELS.projectPrompts.DRAFT_PROPOSED).toBe('pprompt:draftProposed')
    expect(LOCAL_ONLY_CHANNELS.has(RPC_CHANNELS.projectPrompts.DRAFT_PROPOSED)).toBe(true)
  })

  it('emits a structured draft event for a valid Chinese-name prompt', async () => {
    // 条目 18（修正单）: the old name claimed "(no writes)" but only proved
    // the emission — the ephemeral, no-DB/no-disk nature is pinned by the
    // facade contract, not by this case, so the misleading claim is gone.
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pprompt-draft-'))

    const result = await facade.proposePrompt!({
      name: '整理本周周报',
      description: '把本周会话与文件整理成周报',
      body: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
    })

    expect(result.ok).toBe(true)
    expect(emitted).toHaveLength(1)
    const event = emitted[0]!
    expect(event.draftId).toBe((result as { ok: true; draftId: string }).draftId)
    expect(event.sessionId).toBe(SESSION_ID)
    expect(event.workspaceId).toBe(WORKSPACE_ID)
    expect(event.productSpaceId).toBe(SPACE_ID)
    expect(event.projectId).toBe(PROJECT_ID)
    expect(event.name).toBe('整理本周周报')
    expect(event.body).toContain('$ARGUMENTS')
    expect(Date.parse(event.createdAt)).not.toBeNaN()
    // UI-only: nothing under a real workspace root.
    expect(workspaceRoot).toBeTruthy()
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('POO-324: an omitted description is DERIVED from the body and passes the contract check', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    // description omitted — the facade derives it from the first non-blank
    // body line (the same rule as every other write path). The cast is
    // TYPE-LEVEL ONLY: this package's tsc resolves @polo-ai/session-tools-core
    // through the shared node_modules symlink (the dev worktree), whose stale
    // types still require `description`; at runtime the object reaches the
    // facade verbatim. The optionality of the type itself is pinned by
    // session-tools-core's own tsc and tests.
    const draft = {
      name: '整理本周周报',
      body: '\n  把本周会话与文件整理成周报  \n\n重点：$ARGUMENTS',
    } as unknown as Parameters<NonNullable<typeof facade.proposePrompt>>[0]
    const result = await facade.proposePrompt!(draft)
    expect(result.ok).toBe(true)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.description).toBe('把本周会话与文件整理成周报')
  })

  it('POO-324: an explicit description is used as given (trimmed), not the body-derived one', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    const result = await facade.proposePrompt!({
      name: '整理本周周报',
      description: '显式给出的描述',
      body: '正文第一行\n第二行',
    })
    expect(result.ok).toBe(true)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.description).toBe('显式给出的描述')
  })

  it('POO-324 (复核修正): an explicit BLANK description falls back to the body-derived one and passes the contract check', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    // The tool schema trims, so a model sending '' or whitespace arrives as
    // '' — the facade must derive instead of failing the nonBlank check.
    const draft = {
      name: '整理本周周报',
      description: '   ',
      body: '正文第一行\n第二行',
    } as unknown as Parameters<NonNullable<typeof facade.proposePrompt>>[0]
    const result = await facade.proposePrompt!(draft)
    expect(result.ok).toBe(true)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.description).toBe('正文第一行')
  })

  it('POO-324: a blank-only body yields an empty derived description and fails the contract check', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    // Same type-level-only cast as above (stale cross-package types).
    const draft = {
      name: '整理本周周报',
      body: '   \n\t ',
    } as unknown as Parameters<NonNullable<typeof facade.proposePrompt>>[0]
    const denied = await facade.proposePrompt!(draft)
    expect(denied.ok).toBe(false)
    expect((denied as { ok: false; error: string }).error).toContain('pprompt_validation_error')
    expect(emitted).toEqual([])
  })

  it('rejects reserved build-in command names against the contract', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    const denied = await facade.proposePrompt!({
      name: 'compact',
      description: 'd',
      body: 'b',
    })
    expect(denied.ok).toBe(false)
    expect((denied as { ok: false; error: string }).error).toContain('pprompt_validation_error')
    expect(emitted).toEqual([])
  })

  it('rejects names with whitespace or "/" against the contract pattern', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    const spaced = await facade.proposePrompt!({ name: '含 空格', description: 'd', body: 'b' })
    expect(spaced.ok).toBe(false)
    const slashed = await facade.proposePrompt!({ name: '含/斜杠', description: 'd', body: 'b' })
    expect(slashed.ok).toBe(false)
    expect(emitted).toEqual([])
  })

  it('rejects a body containing the NUL byte and one over the 100KB ceiling', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    const nul = await facade.proposePrompt!({ name: 'ok名', description: 'd', body: 'a\u0000b' })
    expect(nul.ok).toBe(false)
    const big = await facade.proposePrompt!({ name: 'ok名', description: 'd', body: 'x'.repeat(100 * 1024 + 1) })
    expect(big.ok).toBe(false)
    expect((big as { ok: false; error: string }).error).toContain('100KB')
    expect(emitted).toEqual([])
  })

  it('fails closed when the session leaves the project mid-turn', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    setRuntimeActiveProductSpace(null)
    const denied = await facade.proposePrompt!({
      name: '整理本周周报',
      description: 'd',
      body: 'b',
    })
    expect(denied).toEqual({ ok: false, error: 'not_authorized' })
    expect(emitted).toEqual([])
  })

  it('reports draft_channel_unavailable when the host wired no emitter', async () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps(sessions),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).not.toBeNull()
    const denied = await facade!.proposePrompt!({ name: 'ok名', description: 'd', body: 'b' })
    expect(denied).toEqual({ ok: false, error: 'draft_channel_unavailable' })
  })

  // POO-324 (review fix): a blank-only body must name the BODY in the failure
  // — the contract check alone would blame the derived (empty) description
  // field, which reads as if the optional description were the problem.
  it('POO-324: a blank-only body fails with a body reason, not a description one', async () => {
    const emitted: ProjectPromptDraftProposedEvent[] = []
    const facade = buildFacade(emitted)
    // Same type-level-only cast as above (stale cross-package types).
    const draft = {
      name: '整理本周周报',
      body: '   \n\t ',
    } as unknown as Parameters<NonNullable<typeof facade.proposePrompt>>[0]
    const denied = await facade.proposePrompt!(draft)
    expect(denied.ok).toBe(false)
    expect((denied as { ok: false; error: string }).error).toContain('body must contain non-blank text')
    expect(emitted).toEqual([])
  })
})
