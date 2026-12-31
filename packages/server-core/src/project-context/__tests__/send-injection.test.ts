import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  resolveSessionProjectContext,
  buildProjectHeaderLines,
  buildProjectFactsHint,
  PC_HEADER_DIGEST_UNAVAILABLE_LINE,
  setProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
  resetProjectContextAdminForTests,
  setProjectContextSendResolveTimeoutForTests,
  resetProjectContextSendResolveTimeoutForTests,
} from '../service'
import {
  setProjectContextLocalRootForTests,
  setProjectContextRegistryDirForTests,
} from '../local-files'
import {
  resetProjectContextLineTextCacheForTests,
  setProjectContextLineTextConverterForTests,
} from '../line-text'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import {
  resetProjectContextResolverForTests,
  setProjectContextResolverAdminForTests,
  setProjectContextResolverSpaceReaderForTests,
  type ProjectMembersAdmin,
} from '../../project-members/project-context-resolver'
import { CodedError, PROJECT_CONTRACT_VERSION_R2, type PersonalProjectSummary } from '@polo-ai/shared/protocol'
import type { PcDigestResponse } from '@polo-ai/shared/admin/project-context-contract'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { ProjectContextAdmin } from '../admin-client'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'

/**
 * POO-215 Q7/U7 + POO-261 C7 send-path tests: the bounded project header is a
 * FIRST-USER-MESSAGE injection built from the digest — ready → overview +
 * fact hint, not-ready → the organizing file-name line, digest failure → the
 * one honest unavailable line; later sends resolve @ references only. The
 * service seams (admin / active-space reader / send timeout) plus the runtime
 * fence setters stand in for the committed enterprise ProductSpace state,
 * exactly like tool-facade.test.ts.
 * POO-269 U2 (D14): the personal committed space rides the same flow — its
 * branch re-proves the session's project through the resolver's personal
 * branch (fake ProjectMembersAdmin here; the live adapter refuses with
 * pm_personal_projects_unsupported until A2).
 */

const ACCOUNT_ID = 'account-1'
const SPACE_ID = 'space-1'
const PROJECT_ID = 'project-1'
const WORKSPACE_ID = 'ws-1'
const SESSION_ID = 'session-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Test Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

const DIGEST: PcDigestResponse = {
  ready: true,
  fileCount: 12,
  factFileCount: 4,
  factCount: 7,
  overview: '项目概况正文。',
  fileNames: [],
  generatedAt: '2026-12-04T00:00:00.000Z',
}

const NOT_READY_DIGEST: PcDigestResponse = {
  ready: false,
  fileCount: 25,
  factFileCount: 0,
  factCount: 0,
  overview: '',
  fileNames: ['需求说明.md', '设计稿.pdf', '会议记录.docx'],
  generatedAt: '2026-12-04T00:00:00.000Z',
}

interface SessionState {
  id: string
  productSpaceId?: string
  projectId?: string
  workspaceId?: string
  messages: Array<{ role: string }>
  preview?: string
}

function makeDeps(session: SessionState): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getSessions: () => [session],
      getSession: async (sessionId: string) =>
        sessionId === session.id
          ? { ...session, messageCount: session.messages.length } as unknown as Awaited<ReturnType<ISessionManager['getSession']>>
          : null,
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    },
  } as unknown as HandlerDeps<ISessionManager>
}

/** Commits the runtime fence + trusted mirror for SPACE_ID / ACCOUNT_ID. */
function commitProjectFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
}

interface AdminCallLog {
  digest: number
  summary: number
  listAssets: number
  getRead: number
}

/** Installs a controllable admin adapter and returns its call log. */
function installAdmin(options?: {
  digest?: PcDigestResponse
  digestError?: Error
  hangDigest?: boolean
}): AdminCallLog {
  const calls: AdminCallLog = { digest: 0, summary: 0, listAssets: 0, getRead: 0 }
  setProjectContextAdminForTests({
    getDigest: async () => {
      calls.digest += 1
      if (options?.hangDigest) return new Promise<PcDigestResponse>(() => {})
      if (options?.digestError) throw options.digestError
      return options?.digest ?? DIGEST
    },
    summary: async () => {
      calls.summary += 1
      throw new Error('unexpected legacy summary call on the C7 header path')
    },
    listAssets: async () => {
      calls.listAssets += 1
      throw new Error('unexpected listAssets call on the C7 header path (置顶段落已删)')
    },
    getRead: async () => {
      calls.getRead += 1
      return { content: '引用正文', version: 1 } as Awaited<ReturnType<ProjectContextAdmin['getRead']>>
    },
  } as unknown as ProjectContextAdmin)
  return calls
}

const FIRST_TURN_SESSION: SessionState = {
  id: SESSION_ID,
  productSpaceId: SPACE_ID,
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  messages: [],
}

const LATER_TURN_SESSION: SessionState = {
  ...FIRST_TURN_SESSION,
  messages: [{ role: 'user' }, { role: 'assistant' }],
}

const REFS = [{ assetId: 'asset-1', version: 2, name: 'spec.md' }]

beforeEach(() => {
  commitProjectFence()
})

afterEach(() => {
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  resetProjectContextSendResolveTimeoutForTests()
  resetProjectContextResolverForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('resolveSessionProjectContext — first-turn header from the digest (POO-261 C7)', () => {
  it('ready digest → the header is the overview + the fact hint (no statistics, no pinned listing)', async () => {
    const calls = installAdmin()
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    expect(resolved?.modelContext).toBeDefined()
    const block = resolved?.modelContext?.block ?? ''
    expect(block).toContain('项目概况正文。')
    expect(block).toContain(buildProjectFactsHint(7))
    // The C3-pinned listing and the old statistics line are gone for good.
    expect(block).not.toContain('项目文件库：')
    expect(block).not.toContain('置顶文件：')
    expect(calls.digest).toBe(1)
    expect(calls.summary).toBe(0)
    expect(calls.listAssets).toBe(0)
  })

  it('not-ready digest → the header is the organizing file-name line (no hint)', async () => {
    installAdmin({ digest: NOT_READY_DIGEST })
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    const block = resolved?.modelContext?.block ?? ''
    expect(block).toContain('项目文件（25 个，内容还在整理中）：需求说明.md、设计稿.pdf、会议记录.docx')
    expect(block).not.toContain(buildProjectFactsHint(0))
  })

  it('not-ready digest caps the name listing at 20 and appends 「等」', async () => {
    installAdmin({ digest: { ...NOT_READY_DIGEST, fileNames: Array.from({ length: 30 }, (_, i) => `文件${i}.md`) } })
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    const block = resolved?.modelContext?.block ?? ''
    expect(block).toContain('文件19.md 等')
    expect(block).not.toContain('文件20.md')
    expect(block).not.toContain('文件29.md')
  })

  it('digest transport failure → the header degrades to the one honest unavailable line (never 「没有文件」)', async () => {
    const calls = installAdmin({ digestError: new Error('admin down') })
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    const block = resolved?.modelContext?.block ?? ''
    expect(block).toContain(PC_HEADER_DIGEST_UNAVAILABLE_LINE)
    expect(block).not.toContain('项目文件（')
    expect(block).not.toContain('个文件')
    // The degrade is still a first-turn injection: the digest was called once.
    expect(calls.digest).toBe(1)
  })

  it('the header is ONLY the overview + the hint — no entry titles or bodies ride it (交接红线⑧)', async () => {
    installAdmin({
      digest: {
        ...DIGEST,
        overview: '本项目的概况：目标、范围与当前进展。',
        factCount: 2,
      },
    })
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    const block = resolved?.modelContext?.block ?? ''
    // Exactly two header lines: the overview prose and the hint. The builder
    // appends nothing else (no entry list, no titles, no bodies), so any
    // future attempt to smuggle entry content into the header fails here.
    expect(block).toBe('<project-context>\n本项目的概况：目标、范围与当前进展。\n'
      + buildProjectFactsHint(2)
      + '\n</project-context>')
  })

  it('an oversized overview is character-truncated with 「…」 and the hint line survives', async () => {
    // 6001 CJK chars ≈ 18 KB — over the block budget (possible only through a
    // broken/unfiltered admin; the contract caps the overview at 4000 chars).
    installAdmin({ digest: { ...DIGEST, overview: '长'.repeat(6000) + '尾' } })
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    const block = resolved?.modelContext?.block ?? ''
    expect(block).toContain('…')
    expect(block).toContain(buildProjectFactsHint(7))
    // The hint rides after the (truncated) overview — it is never the thing
    // that gets cut.
    expect(block.indexOf('…')).toBeLessThan(block.indexOf(buildProjectFactsHint(7)))
    expect(block).not.toContain('尾') // the tail is what got cut
    // The truncation keeps the whole block inside the total budget.
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(16_000)
  })

  it('injects NO header on later turns — the digest is never called', async () => {
    const calls = installAdmin()
    const resolved = await resolveSessionProjectContext(makeDeps(LATER_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    expect(calls.digest).toBe(0)
    expect(calls.summary).toBe(0)
    expect(calls.listAssets).toBe(0)
    // The @ reference resolution is UNCHANGED by the convergence.
    expect(calls.getRead).toBe(1)
    expect(resolved?.references).toHaveLength(1)
    expect(resolved?.references[0].status).toBe('ok')
    expect(resolved?.modelContext?.block).toContain('<project-file')
    expect(resolved?.modelContext?.block).not.toContain('<project-context>')
  })

  it('resolves to undefined on a later turn with no references (zero injection)', async () => {
    installAdmin()
    const resolved = await resolveSessionProjectContext(makeDeps(LATER_TURN_SESSION), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeUndefined()
  })

  it('treats a lazy-header preview signature as "not first" even with an empty message array', async () => {
    installAdmin()
    const lazySession: SessionState = {
      ...FIRST_TURN_SESSION,
      messages: [],
      preview: '之前的用户消息预览',
    }
    const resolved = await resolveSessionProjectContext(makeDeps(lazySession), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeUndefined()
  })

  it('skips the header (fail-closed) when session state is unreadable — never re-floods an old session', async () => {
    installAdmin()
    const deps = makeDeps(FIRST_TURN_SESSION)
    ;(deps.sessionManager as unknown as { getSession: () => Promise<null> }).getSession = async () => null
    const resolved = await resolveSessionProjectContext(deps, SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeUndefined()
  })

  it('on first-turn header timeout the @ references still persist (refs never blocked by the header)', async () => {
    // The budget must be a positive value the refs can win: 0 expires the
    // shared deadline before the refs race even starts (the D7 fallback in
    // service.ts fires), leaving "refs ok" a scheduling coin flip between
    // the 0ms timer and the microtask-settled fake admin — CNB r10
    // (2026-12-31) lost that flip on the Linux runner while macOS always
    // won. What this test proves is "a hung digest loses to the budget
    // while fast refs win it"; 100ms makes both outcomes deterministic.
    setProjectContextSendResolveTimeoutForTests(100)
    installAdmin({ hangDigest: true })
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    expect(resolved?.references).toHaveLength(1)
    expect(resolved?.references[0].status).toBe('ok')
    // The block degrades to references-only; no header section rides it.
    expect(resolved?.modelContext?.block).not.toContain('<project-context>')
    expect(resolved?.modelContext?.block).toContain('<project-file')
  })

  it('still resolves to undefined outside a project session (regression gate)', async () => {
    installAdmin()
    const nonProject: SessionState = { id: SESSION_ID, workspaceId: WORKSPACE_ID, messages: [] }
    const resolved = await resolveSessionProjectContext(makeDeps(nonProject), SESSION_ID, undefined, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeUndefined()
  })
})

describe('buildProjectHeaderLines — pure assembly (POO-261 C7)', () => {
  it('ready → overview + hint, in that order', () => {
    const lines = buildProjectHeaderLines({ digest: DIGEST })
    expect(lines).toEqual([
      '项目概况正文。',
      buildProjectFactsHint(7),
    ])
  })

  it('an empty ready overview collapses to the hint line only', () => {
    const lines = buildProjectHeaderLines({ digest: { ...DIGEST, overview: '  ' } })
    expect(lines).toEqual([buildProjectFactsHint(7)])
  })

  it('not ready → the organizing line only (names joined, no hint)', () => {
    const lines = buildProjectHeaderLines({ digest: NOT_READY_DIGEST })
    expect(lines).toEqual([
      '项目文件（25 个，内容还在整理中）：需求说明.md、设计稿.pdf、会议记录.docx',
    ])
  })

  it('the hint is a bounded single line and counts ride inside it', () => {
    const hint = buildProjectFactsHint(0)
    expect(hint).toContain('0 条事实')
    expect(hint).toContain('未经验证')
    expect(hint).not.toContain('\n')
  })
})

describe('resolveSessionProjectContext — personal committed space (POO-269 U2 / D14)', () => {
  /** The committed PERSONAL space fixture — same shape the space list ships. */
  const PERSONAL_SPACE = {
    id: SPACE_ID,
    kind: 'personal',
    name: '我的空间',
    accessMode: 'active',
    payer: { kind: 'account', accountId: ACCOUNT_ID },
  } as unknown as TrustedProductSpaceSummary

  /** Minimal r2 personal project row — the resolver only reads
   * id/name/purpose/instructions off the list. */
  function personalProject(id: string): PersonalProjectSummary {
    return {
      id,
      name: 'My Personal Project',
      createdByAccountId: ACCOUNT_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      myRole: 'owner',
      memberCount: 1,
    } as PersonalProjectSummary
  }

  /** Commits the runtime fence + trusted mirror + resolver seams for the
   * PERSONAL space, exactly like the enterprise commitProjectFence above. */
  function commitPersonalFence(): void {
    setRuntimeActiveProductSpace(SPACE_ID, 'personal')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
      if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
      return PERSONAL_SPACE
    })
    setProjectContextResolverSpaceReaderForTests(
      (accountId, productSpaceId) => accountId === ACCOUNT_ID && productSpaceId === SPACE_ID
        ? { kind: 'personal' }
        : null,
    )
  }

  it('resolves the first-turn header and @ references for an owned personal project', async () => {
    commitPersonalFence()
    let personalListCalls = 0
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async (accountId: string, productSpaceId: string) => {
        personalListCalls += 1
        expect(accountId).toBe(ACCOUNT_ID)
        expect(productSpaceId).toBe(SPACE_ID)
        return {
          contractVersion: PROJECT_CONTRACT_VERSION_R2,
          productSpaceId: SPACE_ID,
          projects: [personalProject(PROJECT_ID)],
        } as unknown as Awaited<ReturnType<ProjectMembersAdmin['listPersonalProjects']>>
      },
    } as unknown as ProjectMembersAdmin)
    // POO-261 C7 merge: the header is digest-driven now — the pinned list is
    // gone, so the personal-flow assertions ride the digest block + fact hint.
    const calls = installAdmin({})
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    expect(resolved?.modelContext?.block).toContain('项目概况正文。')
    expect(resolved?.modelContext?.block).toContain('本项目有 7 条事实')
    expect(resolved?.references).toHaveLength(1)
    expect(resolved?.references[0].status).toBe('ok')
    // The project was re-proved through the resolver's personal branch, and
    // the pc reads rode on that verdict.
    expect(personalListCalls).toBe(1)
    expect(calls.digest).toBe(1)
    expect(calls.getRead).toBe(1)
  })

  it('stays fail-closed without a committed space (uncommitted / unresolved space)', async () => {
    commitPersonalFence()
    // The committed-space reader returns null — nothing is committed for
    // this caller right now.
    setProjectContextActiveProductSpaceReaderForTests(() => null)
    let personalListCalls = 0
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => { personalListCalls += 1; throw new Error('must not be called') },
    } as unknown as ProjectMembersAdmin)
    const calls = installAdmin()
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeUndefined()
    expect(personalListCalls).toBe(0)
    expect(calls.summary).toBe(0)
    expect(calls.getRead).toBe(0)
  })

  it('personal re-proof unavailable → header skipped, but @ references STILL resolve with per-ref outcomes (zero silent drops)', async () => {
    commitPersonalFence()
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => {
        throw new CodedError('pm_personal_projects_unsupported', 'unsupported until A2')
      },
    } as unknown as ProjectMembersAdmin)
    // The pc backend refuses the reads as well (the real pre-A2 state):
    // every reference must come back MARKED `failed` and persist — the send
    // never silently drops an explicit reference (the enterprise branch
    // behaves identically under the same backend failure).
    let getReadCalls = 0
    setProjectContextAdminForTests({
      summary: async () => { throw new Error('the unproven header must not be asked for') },
      listAssets: async () => { throw new Error('the unproven header must not be asked for') },
      getRead: async () => {
        getReadCalls += 1
        throw new Error('pc read unavailable')
      },
    } as unknown as ProjectContextAdmin)
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    // The unproven project injects NO header…
    expect(resolved).toBeDefined()
    expect(resolved?.modelContext).toBeUndefined()
    // …but every explicit reference was attempted and carries its outcome.
    expect(getReadCalls).toBe(REFS.length)
    expect(resolved?.references).toHaveLength(REFS.length)
    expect(resolved?.references.every(ref => ref.status === 'failed')).toBe(true)
    expect(resolved?.references.every(ref => ref.snippet === null)).toBe(true)
  })

  it('degrades to the persisted snapshot when the personal project is not in the account list', async () => {
    commitPersonalFence()
    setProjectContextResolverAdminForTests({
      listPersonalProjects: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION_R2,
        productSpaceId: SPACE_ID,
        projects: [], // the project vanished from the personal list
      }) as unknown as Awaited<ReturnType<ProjectMembersAdmin['listPersonalProjects']>>,
    } as unknown as ProjectMembersAdmin)
    const calls = installAdmin()
    const resolved = await resolveSessionProjectContext(makeDeps(FIRST_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeUndefined()
    expect(calls.summary).toBe(0)
    expect(calls.getRead).toBe(0)
  })
})

describe('resolveSessionProjectContext — @ reference local-first copy (POO-385 review F6 / F9)', () => {
  let seededDirs: Array<{ root: string; registry: string }>

  /** Seeds a registry + on-disk copy for one asset at the given version. */
  async function seedLocalCopy(assetId: string, fileName: string, bytes: string, version: number): Promise<void> {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-ref-root-'))
    const tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-ref-registry-'))
    setProjectContextLocalRootForTests(tempRoot)
    setProjectContextRegistryDirForTests(tempRegistry)
    seededDirs.push({ root: tempRoot, registry: tempRegistry })
    const projectDir = path.join(await realpath(tempRoot), 'Test Project', '示例项目')
    await mkdir(projectDir, { recursive: true })
    const filePath = path.join(projectDir, fileName)
    await writeFile(filePath, bytes, 'utf8')
    await writeFile(path.join(tempRegistry, `${SPACE_ID}.json`), JSON.stringify({
      spaceFolder: 'Test Project',
      projects: { [PROJECT_ID]: { folder: '示例项目', files: { [assetId]: { path: filePath, version, fetchedAt: '' } } } },
    }), 'utf8')
  }

  beforeEach(() => {
    seededDirs = []
    commitProjectFence()
  })

  afterEach(async () => {
    resetProjectContextLineTextCacheForTests()
    setProjectContextLineTextConverterForTests(null)
    setProjectContextLocalRootForTests(null)
    setProjectContextRegistryDirForTests(null)
    for (const seeded of seededDirs.splice(0)) {
      await rm(seeded.root, { recursive: true, force: true }).catch(() => {})
      await rm(seeded.registry, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('a pure-text local copy at the SAME version answers locally with ZERO admin content reads (F9)', async () => {
    await seedLocalCopy('asset-1', 'spec.md', '本地正文第一行\n本地正文第二行', 2)
    const calls = installAdmin()
    const resolved = await resolveSessionProjectContext(makeDeps(LATER_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    // The local UTF-8 direct read answered: no admin content read, no
    // converter queue — the 4s send budget is untouched.
    expect(calls.getRead).toBe(0)
    expect(resolved?.references).toHaveLength(1)
    expect(resolved?.references[0]?.status).toBe('ok')
    // The snippet (content.slice(0, 200)) carries the whole small body.
    expect(resolved?.references[0]?.snippet).toContain('本地正文第一行')
    expect(resolved?.modelContext?.block).toContain('本地正文第二行')
  })

  it('a BINARY local copy (docx) keeps the admin read and NEVER queues a conversion (review F6)', async () => {
    await seedLocalCopy('asset-1', '会议记录.docx', '%DOCX-not-really', 2)
    const calls = installAdmin()
    let converterRuns = 0
    setProjectContextLineTextConverterForTests(async () => {
      converterRuns += 1
      return { text: 'SHOULD NOT BE USED', truncated: false }
    })
    const resolved = await resolveSessionProjectContext(makeDeps(LATER_TURN_SESSION), SESSION_ID, REFS, WORKSPACE_ID, null, PROJECT_ID)
    expect(resolved).toBeDefined()
    // The worker conversion never starts inside the send budget: binary
    // formats keep the admin read (converted server-side, cached).
    expect(converterRuns).toBe(0)
    expect(calls.getRead).toBe(1)
    expect(resolved?.references[0]?.status).toBe('ok')
    // The admin read's content rides the snippet (the returned references
    // strip the raw `content` field — the body lives in the model context).
    expect(resolved?.references[0]?.snippet).toBe('引用正文')
    expect(resolved?.modelContext?.block).toContain('引用正文')
  })
})
