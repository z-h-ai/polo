import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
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
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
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
  setRuntimeActiveProductSpace(null)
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
    setProjectContextSendResolveTimeoutForTests(0)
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
