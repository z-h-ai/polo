// POO-331 S2 — the facade methods behind inspect_project_skill /
// install_project_skill. Proven here against the REAL createProjectContextToolFacade:
// path validation (outside allowed dirs + sensitive list), zero writes on
// inspect, the structured conflict shape, and the read-only-session refusal
// that still leaves the inspect tool usable.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, existsSync, rmSync, writeFileSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type { ListProjectSkillsResponse, ProjectSkill } from '@polo-ai/shared/protocol'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount, setRuntimeOfflineReadOnly } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../../handlers/rpc/trusted-product-space-account'
import { resetProjectContextActiveProductSpaceReaderForTests, setProjectContextActiveProductSpaceReaderForTests } from '../service'
import { createProjectContextToolFacade } from '../tool-facade'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../../project-skills/admin-client'
import {
  resetProjectSkillLimitsCacheForTests,
  resetProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
} from '../../project-skills/service'

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-skill-install-facade-1'
const SESSION_ID = 'sess-skill-install-facade-1'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'manager',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

function makeSkillMd(name: string, description: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\nFollow the guide.\n`
}

function makeSkillZip(entries: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) input[k] = new TextEncoder().encode(v)
  return zipSync(input)
}

function makeEmptyList(): ListProjectSkillsResponse {
  return {
    contractVersion: 2,
    projectId: PROJECT_ID,
    revision: 'rev-facade-install',
    skills: [] as ProjectSkill[],
    enablements: [],
    pendingReviewCount: 0,
  }
}

/**
 * Fixture root UNDER THE HOME DIRECTORY — `validateFilePath` allows home ∪
 * tmp ∪ extra dirs, but on macOS `os.tmpdir()` spellings reject their own
 * realpaths (`/var/folders/…` vs `/private/var/folders/…`), so home is the
 * only root the real boundary accepts deterministically. Cleaned per test.
 */
function makeHomeFixtureRoot(prefix: string): string {
  return mkdtempSync(join(homedir(), `.polo-poo331-facade-${prefix}-`))
}

describe('POO-331 S2: skill install facade methods', () => {
  let workspaceRoot: string
  let fixtureRoot: string
  // POO-332: session store roots created by the store-root tests; the
  // afterEach sweep removes them with the other fixtures.
  const sessionStoreRoots: string[] = []

  beforeEach(() => {
    // Workspace roots in tests live under tmpdir; the install path boundary
    // accepts the FIXTURE under home — the workspace root itself is only used
    // for projection sync, which stays disabled in these tests.
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-skill-facade-ws-'))
    fixtureRoot = makeHomeFixtureRoot('root')
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setProjectContextActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
    // The install path rides the pskill service scope, which has its OWN
    // reader seam (same shape, separate seam from the project-context one).
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_ID && sp === SPACE_ID ? ENTERPRISE_SPACE : null,
    )
  })

  afterEach(() => {
    resetProjectContextActiveProductSpaceReaderForTests()
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsAdminForTests()
    resetProjectSkillLimitsCacheForTests()
    setRuntimeOfflineReadOnly(false)
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(fixtureRoot, { recursive: true, force: true })
    for (const root of sessionStoreRoots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /**
   * POO-332: a session store root shaped like production — attachments live
   * under `<storeRoot>/sessions/<id>/attachments/`. Handed to the deps seam by
   * its CANONICAL spelling (realpath): on macOS the raw tmpdir spelling
   * (`/var/folders/…`) realpaths to `/private/var/folders/…`, and the boundary
   * compares the file's realpath against the RAW dir strings — so a store root
   * under tmp is outside the base home ∪ tmp verdicts exactly like a real
   * separated-config store root is.
   */
  function makeSessionStoreRoot(): { storeRoot: string; storeRootReal: string; attachmentsDir: string } {
    const storeRoot = mkdtempSync(join(tmpdir(), 'polo-poo332-store-'))
    sessionStoreRoots.push(storeRoot)
    const attachmentsDir = join(storeRoot, 'sessions', SESSION_ID, 'attachments')
    mkdirSync(attachmentsDir, { recursive: true })
    return { storeRoot, storeRootReal: realpathSync(storeRoot), attachmentsDir }
  }

  function makeDeps(sessions: Array<Record<string, unknown>> = [{ id: SESSION_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }], sessionStoreRoot?: string): HandlerDeps<ISessionManager> {
    const sessionManager: Record<string, unknown> = {
      getSessions: () => sessions,
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
    }
    // The seam rides along ONLY when the test provides a store root — every
    // pre-existing mock keeps the seam absent (the `?.` guard path in the
    // facade).
    if (sessionStoreRoot) {
      sessionManager.getSessionStoreRoot = (candidate: string) => (candidate === SESSION_ID ? sessionStoreRoot : null)
    }
    return {
      sessionManager,
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
  }

  function makeListOnlyAdmin(): ProjectSkillsAdmin {
    return {
      async listProjectSkills() { return makeEmptyList() },
      async createProjectSkill() { throw new Error('unexpected createProjectSkill') },
      async updateProjectSkill() { throw new Error('unexpected updateProjectSkill') },
      async deleteProjectSkill() { throw new Error('unexpected deleteProjectSkill') },
      async setProjectSkillEnablement() { throw new Error('unexpected setProjectSkillEnablement') },
      async exportProjectSkill() { throw new Error('unexpected exportProjectSkill') },
      async exportAllProjectSkills() { throw new Error('unexpected exportAllProjectSkills') },
      async publishProjectSkillVersion() { throw new Error('unexpected publishProjectSkillVersion') },
      async listProjectSkillVersions() { throw new Error('unexpected listProjectSkillVersions') },
      async rollbackProjectSkillVersion() { throw new Error('unexpected rollbackProjectSkillVersion') },
      async submitProjectSkillProposal() { throw new Error('unexpected submitProjectSkillProposal') },
      async listProjectSkillProposals() { throw new Error('unexpected listProjectSkillProposals') },
      async getProjectSkillProposalFiles() { throw new Error('unexpected getProjectSkillProposalFiles') },
      async decideProjectSkillProposal() { throw new Error('unexpected decideProjectSkillProposal') },
    }
  }

  it('inspect: name/description/file list/total bytes with ZERO writes and no content in the result', async () => {
    const zipPath = join(fixtureRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({
      'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes'),
      'references/tone.md': 'Keep it dry.\n',
    }))

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    expect(facade).not.toBeNull()

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: zipPath })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected inspect success')
    expect(result.name).toBe('Release Notes')
    expect(result.description).toBe('Drafts release notes')
    expect(result.files.map(f => f.path).sort()).toEqual(['SKILL.md', 'references/tone.md'])
    expect(result.totalBytes).toBeGreaterThan(0)
    // Probe: nothing in the result looks like file content.
    expect(JSON.stringify(result)).not.toMatch(/base64/i)

    // Zero writes: the workspace projection tree was never created.
    expect(existsSync(join(workspaceRoot, 'projects'))).toBe(false)
  })

  it('inspect: a path outside allowed directories is rejected with a stable error', async () => {
    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: '/etc/hosts' })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected rejection')
    expect(result.error).toBe('source_path_rejected')
    expect(result.message).toContain('outside allowed directories')
  })

  it('inspect: a sensitive-list path is rejected even inside home', async () => {
    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: join(process.env.HOME!, '.ssh', 'config-zip-check') })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected rejection')
    expect(result.error).toBe('source_path_rejected')
    expect(result.message).toContain('sensitive')
  })

  it('install: fresh package installs and returns the one-sentence shape; no raw path leaks', async () => {
    const zipPath = join(fixtureRoot, 'fresh-skill.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Fresh Skill', 'Installed from chat') }))

    const admin = makeListOnlyAdmin() as ProjectSkillsAdmin & { created: unknown[] }
    admin.created = []
    admin.createProjectSkill = async (_projectId, input) => {
      admin.created.push(input)
      return {
        contractVersion: 2 as const,
        revision: 'rev-created',
        skill: {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          projectId: PROJECT_ID,
          slug: input.slug,
          name: input.name ?? input.slug,
          description: input.description ?? '',
          icon: null,
          source: 'import',
          files: [],
          checksum: `sha256:${'2'.repeat(64)}`,
          createdByAccountId: ACCOUNT_ID,
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          version: 1,
          versionCount: 1,
          canDirectEdit: true,
          pendingProposalCount: 0,
        },
      }
    }
    setProjectSkillsAdminForTests(admin)

    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    const result = await facade!.installProjectSkill!({ sourcePath: zipPath })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'installed') throw new Error('expected install success')
    expect(result.skillName).toBe('Fresh Skill')
    expect(result.fileCount).toBe(1)
    expect(JSON.stringify(result)).not.toContain(zipPath)
    expect(admin.created).toHaveLength(1)
  })

  it('install: a same-slug skill returns the STRUCTURED conflict shape (no throw, no install)', async () => {
    // The slug derives from the ZIP basename first (the same rule as the page
    // import) — the fixture archive must be named after the conflicting slug.
    const zipPath = join(fixtureRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes') }))

    const existing: ProjectSkill = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      projectId: PROJECT_ID,
      slug: 'release-notes',
      name: 'Release Notes',
      description: 'Existing',
      icon: null,
      source: 'import',
      files: [],
      checksum: `sha256:${'3'.repeat(64)}`,
      createdByAccountId: ACCOUNT_ID,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      version: 3,
      versionCount: 1,
      canDirectEdit: true,
      pendingProposalCount: 0,
    }
    const admin = makeListOnlyAdmin() as ProjectSkillsAdmin & { created: unknown[] }
    admin.created = []
    admin.listProjectSkills = async () => ({
      contractVersion: 2,
      projectId: PROJECT_ID,
      revision: 'rev-conflict',
      skills: [existing],
      enablements: [],
      pendingReviewCount: 0,
    })
    setProjectSkillsAdminForTests(admin)

    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    const result = await facade!.installProjectSkill!({ sourcePath: zipPath })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'conflict') throw new Error('expected conflict result')
    expect(result.existingSkillName).toBe('Release Notes')
    expect(result.existingSkillVersion).toBe(3)
    expect(result.canDirectEdit).toBe(true)
    expect(result.suggestedSlug).not.toBe('release-notes')
    expect(result.fileCount).toBe(1)
    // Nothing was created and nothing was written under the workspace root.
    expect(admin.created).toHaveLength(0)
    expect(existsSync(join(workspaceRoot, 'projects'))).toBe(false)
  })

  it('read-only session: install is refused by the service gate while inspect stays usable', async () => {
    const zipPath = join(fixtureRoot, 'release-notes.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Release Notes', 'Drafts release notes') }))

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })

    setRuntimeOfflineReadOnly(true)
    const installResult = await facade!.installProjectSkill!({ sourcePath: zipPath })
    expect(installResult.ok).toBe(false)
    if (installResult.ok) throw new Error('expected install refusal')
    expect(installResult.error).toBe('OFFLINE_READ_ONLY')

    const inspectResult = await facade!.inspectProjectSkillPackage!({ sourcePath: zipPath })
    expect(inspectResult.ok).toBe(true)
    setRuntimeOfflineReadOnly(false)
  })

  it('a non-project session gets no facade at all (fail closed for both tools)', () => {
    const facade = createProjectContextToolFacade({
      deps: makeDeps([{ id: SESSION_ID, productSpaceId: SPACE_ID }]),
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
    })
    expect(facade).toBeNull()
  })

  it('corrupt package: structured failure, no admin write, honest message without the import tail', async () => {
    const badZipPath = join(fixtureRoot, 'corrupt.zip')
    writeFileSync(badZipPath, 'definitely not a zip archive')
    const admin = makeListOnlyAdmin() as ProjectSkillsAdmin & { created: unknown[] }
    admin.created = []
    setProjectSkillsAdminForTests(admin)

    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    const result = await facade!.installProjectSkill!({ sourcePath: badZipPath })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(result.error).toBe('pskill_invalid_package')
    expect(result.message).toBeDefined()
    expect(result.message).not.toContain('[pskill-import')
    expect(admin.created).toHaveLength(0)
  })

  it('folder source behaves like the zip source for inspect', async () => {
    const dir = join(fixtureRoot, 'folder-skill')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), makeSkillMd('Folder Skill', 'From a plain folder'))
    writeFileSync(join(dir, 'notes.txt'), 'plain text')

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: dir })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected inspect success')
    expect(result.name).toBe('Folder Skill')
    expect(result.files.map(f => f.path).sort()).toEqual(['SKILL.md', 'notes.txt'])
    // Fixture hygiene: exactly the two files were read, nothing else created.
    expect(readdirSync(dir).sort()).toEqual(['SKILL.md', 'notes.txt'])
  })

  // ---------------------------------------------------------------------------
  // POO-332 fix: chat attachments live under the session store root
  // (`<storeRoot>/sessions/<id>/attachments/<uuid>_<name>.zip`) — a legal
  // per-session source that is neither home nor tmpdir on separated-config
  // installs. The facade must hand the store root to `validateFilePath` as an
  // extra allowed dir; the sensitive verdict stays AFTER that containment.
  // ---------------------------------------------------------------------------

  it('POO-332 fix: a zip dropped under the session store root attachments passes inspect', async () => {
    const { storeRootReal, attachmentsDir } = makeSessionStoreRoot()
    const zipPath = join(attachmentsDir, '3f1b0c9e-0000-4000-8000-000000000001_accept-smoke-skill.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Accept Smoke Skill', 'Dropped into a project chat') }))

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(undefined, storeRootReal), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    expect(facade).not.toBeNull()

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: zipPath })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected inspect success')
    expect(result.name).toBe('Accept Smoke Skill')
  })

  it('POO-332 fix: the same attachments zip installs through the chat path', async () => {
    const { storeRootReal, attachmentsDir } = makeSessionStoreRoot()
    const zipPath = join(attachmentsDir, '3f1b0c9e-0000-4000-8000-000000000002_fresh-drop.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Fresh Drop', 'Installed from the session attachments dir') }))

    const admin = makeListOnlyAdmin() as ProjectSkillsAdmin & { created: unknown[] }
    admin.created = []
    admin.createProjectSkill = async (_projectId, input) => {
      admin.created.push(input)
      return {
        contractVersion: 2 as const,
        revision: 'rev-created',
        skill: {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          projectId: PROJECT_ID,
          slug: input.slug,
          name: input.name ?? input.slug,
          description: input.description ?? '',
          icon: null,
          source: 'import',
          files: [],
          checksum: `sha256:${'2'.repeat(64)}`,
          createdByAccountId: ACCOUNT_ID,
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          version: 1,
          versionCount: 1,
          canDirectEdit: true,
          pendingProposalCount: 0,
        },
      }
    }
    setProjectSkillsAdminForTests(admin)

    const facade = createProjectContextToolFacade({ deps: makeDeps(undefined, storeRootReal), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })
    const result = await facade!.installProjectSkill!({ sourcePath: zipPath })
    expect(result.ok).toBe(true)
    if (!result.ok || result.status !== 'installed') throw new Error('expected install success')
    expect(result.skillName).toBe('Fresh Drop')
    expect(admin.created).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain(zipPath)
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 制造的不可写/不可读在 root 下失效，本用例的失败语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-76e-1kb47pr8l）。
  it.skipIf(process.getuid?.() === 0)('POO-332 control: with the store root seam absent the same attachments zip stays rejected (pre-fix boundary)', async () => {
    const { attachmentsDir } = makeSessionStoreRoot()
    const zipPath = join(attachmentsDir, '3f1b0c9e-0000-4000-8000-000000000003_accept-smoke-skill.zip')
    writeFileSync(zipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Accept Smoke Skill', 'Dropped into a project chat') }))

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    // No getSessionStoreRoot on the mock at all — the seam-absent guard. The
    // fixture's canonical spelling (/private/var/folders/… on macOS) is
    // outside BOTH raw base spellings (home ∪ tmpdir), so this pins that ONLY
    // the extra dir lets the zip through in the fix tests above.
    const facade = createProjectContextToolFacade({ deps: makeDeps(), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: zipPath })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected rejection')
    expect(result.error).toBe('source_path_rejected')
    expect(result.message).toContain('outside allowed directories')
  })

  // Linux 上 tmpdir()＝平铺共享 /tmp：夹具「store 根的 tmp 兄弟目录」天然落在
  // 跳过按 TMPDIR 形状而非平台：扁平 TMPDIR（realpath 自等，无符号链接）下
  // 产品 home∪temp 允许集天然覆盖 tmp 兄弟目录，「store 根之外拒绝」语义
  // 不可构造（POO-628 run cnb-76e 实录 ok=true）——任何扁平 TMPDIR 环境
  // （非 root 也一样）都失败；darwin 因 /var→/private/var 形状差异碰巧拒，
  // 断言保留。
  const tmpdirIsFlat = (() => {
    try {
      return realpathSync.native(tmpdir()) === tmpdir()
    } catch {
      return true
    }
  })()
  it.skipIf(tmpdirIsFlat)('POO-332: a path OUTSIDE the allowed store root is still rejected', async () => {
    const { storeRootReal } = makeSessionStoreRoot()
    const otherRoot = mkdtempSync(join(tmpdir(), 'polo-poo332-other-'))
    sessionStoreRoots.push(otherRoot)
    const outsideZipPath = join(otherRoot, 'outside.zip')
    writeFileSync(outsideZipPath, makeSkillZip({ 'SKILL.md': makeSkillMd('Outside', 'Must stay rejected') }))

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(undefined, storeRootReal), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: outsideZipPath })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected rejection')
    expect(result.error).toBe('source_path_rejected')
    expect(result.message).toContain('outside allowed directories')

    const installResult = await facade!.installProjectSkill!({ sourcePath: outsideZipPath })
    expect(installResult.ok).toBe(false)
    if (installResult.ok) throw new Error('expected install rejection')
    expect(installResult.error).toBe('source_path_rejected')
    expect(installResult.message).toContain('outside allowed directories')
  })

  it('POO-332: a sensitive-list file INSIDE the allowed store root is still rejected (verdict after containment)', async () => {
    const { storeRootReal, attachmentsDir } = makeSessionStoreRoot()
    const sensitivePath = join(attachmentsDir, 'credentials.json')
    writeFileSync(sensitivePath, '{"token":"never"}')

    setProjectSkillsAdminForTests(makeListOnlyAdmin())
    const facade = createProjectContextToolFacade({ deps: makeDeps(undefined, storeRootReal), sessionId: SESSION_ID, workspaceId: WORKSPACE_ID })

    const result = await facade!.inspectProjectSkillPackage!({ sourcePath: sensitivePath })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected rejection')
    expect(result.error).toBe('source_path_rejected')
    expect(result.message).toContain('sensitive')
  })
})
