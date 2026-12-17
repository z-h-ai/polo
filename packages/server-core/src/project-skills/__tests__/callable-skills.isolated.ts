/** POO-306 D2 — the composer's callable-skill directory (`pskill:listCallable`).
 *
 * Proves the picker-visible outcome of the SAME catalog the model loads per
 * turn: disabled project skills are gone, account-disabled space skills are
 * gone, a same-slug project skill shadows the space skill, the wire shape
 * maps 1:1 from LoadedSkill, and the catalog's project-list-unavailable
 * degradation refuses the channel (renderer keeps its stale list + retry)
 * instead of presenting a space-only list as truth. POO-403 U2: the bundled
 * system skill (polo-skill-creator) is appended LAST, skipped when a
 * same-slug project/space skill exists or the bundle is missing.
 *
 * The trusted-scope seams mirror local-copy-and-collab.isolated.ts. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type {
  ListProjectSkillsResponse,
  ProjectSkill,
  ProjectSkillEnablement,
} from '@polo-ai/shared/admin/project-skills-contract'
import { BUNDLED_SKILLS_ASSET_DIRNAME, type LoadedSkill, SYSTEM_SKILL_CREATOR_SLUG } from '@polo-ai/shared/skills'
import { clearBundledAssetsRoot, getBundledAssetsRoot, setBundledAssetsRoot } from '@polo-ai/shared/utils/paths'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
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
  pskillListCallableSkills,
  resetProjectSkillsActiveProductSpaceReaderForTests,
  resetProjectSkillsSpaceSkillsLoaderForTests,
  setProjectSkillsActiveProductSpaceReaderForTests,
  setProjectSkillsSpaceSkillsLoaderForTests,
  toProjectCallableSkill,
  toSystemCallableSkill,
} from '../service'
import {
  resetProjectSkillsAdminForTests,
  setProjectSkillsAdminForTests,
  type ProjectSkillsAdmin,
} from '../admin-client'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_11111111-1111-4111-8111-111111111111'
const WORKSPACE_ID = 'ws-pskill-callable-1'
const SKILL_ID_KEEP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SKILL_ID_DISABLED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SKILL_ID_SHADOW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const NOW = '2026-12-08T00:00:00.000Z'

const ACTIVE_ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-1',
  name: 'Enterprise Space',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as TrustedProductSpaceSummary

function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

function makeSkillZip(entries: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) {
    input[k] = typeof v === 'string' ? new TextEncoder().encode(v) : v
  }
  return zipSync(input)
}

function makeSkillMd(name: string, description: string, body: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`
}

function makeProjectSkill(overrides: Partial<ProjectSkill> & { id: string; slug: string; filesMap: Record<string, string> }): ProjectSkill {
  const files = Object.entries(overrides.filesMap).map(([path, content]) => ({
    path,
    sizeBytes: new TextEncoder().encode(content).byteLength,
    sha256: sha256Hex(content),
  }))
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? PROJECT_ID,
    slug: overrides.slug,
    name: overrides.name ?? overrides.slug,
    description: overrides.description ?? `Description for ${overrides.slug}`,
    icon: overrides.icon ?? null,
    source: 'import',
    files,
    checksum: overrides.checksum ?? `sha256:${sha256Hex(JSON.stringify(files))}`,
    createdByAccountId: overrides.createdByAccountId ?? ACCOUNT_A,
    createdAt: overrides.createdAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW,
    version: overrides.version ?? 1,
    versionCount: overrides.versionCount ?? 1,
    canDirectEdit: overrides.canDirectEdit ?? true,
    pendingProposalCount: overrides.pendingProposalCount ?? 0,
  }
}

interface TestEnablement {
  skillRefKind: 'project' | 'space'
  skillRefId: string
  enabled: boolean
}

/** Minimal admin double: the catalog only needs list + export. The export
 * must carry the REAL file bytes — the projection verifies every entry's
 * sha256 against the manifest before it materializes the skill. */
function createAdminDouble(options: {
  skills: () => ProjectSkill[]
  filesMaps: () => Map<string, Record<string, string>>
  enablements: () => TestEnablement[]
}): ProjectSkillsAdmin {
  const list = (): ListProjectSkillsResponse => ({
    contractVersion: 2,
    projectId: PROJECT_ID,
    pendingReviewCount: 0,
    revision: sha256Hex(JSON.stringify(options.skills().map(s => `${s.id}:${s.version}:${s.checksum}`))),
    skills: options.skills(),
    enablements: options.enablements().map(row => ({
      accountId: ACCOUNT_A,
      projectId: PROJECT_ID,
      skillRefKind: row.skillRefKind,
      skillRefId: row.skillRefId,
      enabled: row.enabled,
      updatedAt: NOW,
    })),
  })
  return {
    async listProjectSkills() {
      return list()
    },
    async exportProjectSkill(_projectId: string, skillId: string) {
      const skill = options.skills().find(s => s.id === skillId)
      const filesMap = options.filesMaps().get(skillId)
      if (!skill || !filesMap) throw new Error(`Missing skill ${skillId}`)
      const entries: Record<string, Uint8Array> = {}
      for (const [p, content] of Object.entries(filesMap)) {
        entries[`${skill.slug}/${p}`] = new TextEncoder().encode(content)
      }
      return { bytes: makeSkillZip(entries), checksum: null, etag: null }
    },
  } as unknown as ProjectSkillsAdmin
}

function makeSpaceSkill(slug: string, name: string): LoadedSkill {
  return {
    slug,
    metadata: { name, description: `Space skill ${name}` },
    content: `Space instructions for ${name}`,
    path: `/tmp/nonexistent/${slug}`,
    source: 'workspace',
  }
}

describe('POO-306: pskillListCallableSkills (composer callable directory)', () => {
  let workspaceRoot: string
  let skills: ProjectSkill[]
  let filesMaps: Map<string, Record<string, string>>
  let enablements: TestEnablement[]
  let spaceSkills: LoadedSkill[]
  let bundledAssetsRoot: string
  let savedBundledAssetsRoot: string | undefined

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-callable-'))
    mkdirSync(join(workspaceRoot, 'project-sessions'), { recursive: true })
    skills = []
    filesMaps = new Map()
    enablements = []
    spaceSkills = []
    // POO-403 R2: pin the bundled assets root to a temp fixture bundle so the
    // system-skill assertions resolve polo-skill-creator through the FIRST
    // candidate (packaged/fixture root). Without this, the dev-checkout
    // fallback — relative to process.cwd() — decides the outcome: green from
    // the repo root, red from packages/server-core.
    savedBundledAssetsRoot = getBundledAssetsRoot()
    bundledAssetsRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-callable-bundle-'))
    mkdirSync(join(bundledAssetsRoot, 'electron/resources', BUNDLED_SKILLS_ASSET_DIRNAME, SYSTEM_SKILL_CREATOR_SLUG), { recursive: true })
    writeFileSync(
      join(bundledAssetsRoot, 'electron/resources', BUNDLED_SKILLS_ASSET_DIRNAME, SYSTEM_SKILL_CREATOR_SLUG, 'SKILL.md'),
      '---\nname: "技能创建助手"\ndescription: "引导用户在项目里创建技能或常用提示词。"\n---\n\nBundled instructions.\n',
    )
    setBundledAssetsRoot(join(bundledAssetsRoot, 'electron'))
    setProjectSkillsAdminForTests(createAdminDouble({
      skills: () => skills,
      filesMaps: () => filesMaps,
      enablements: () => enablements,
    }))
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_A)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_A)
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_A)
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_A && sp === SPACE_ID ? ACTIVE_ENTERPRISE_SPACE : null,
    )
    setProjectSkillsSpaceSkillsLoaderForTests(async () => spaceSkills)
  })

  afterEach(() => {
    resetProjectSkillsActiveProductSpaceReaderForTests()
    resetProjectSkillsSpaceSkillsLoaderForTests()
    resetProjectSkillsAdminForTests()
    setRuntimeActiveProductSpace(null)
    setRuntimeActiveProductSpaceAccount(null)
    setSyncTrustedProductSpaceAccountId(null)
    setTrustedProductSpaceAccountProvider(async () => null)
    if (savedBundledAssetsRoot === undefined) clearBundledAssetsRoot()
    else setBundledAssetsRoot(savedBundledAssetsRoot)
    rmSync(bundledAssetsRoot, { recursive: true, force: true })
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  const deps = (): HandlerDeps<ISessionManager> => ({
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: workspaceRoot, name: 'WS' }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>)

  const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })
  const scopeOf = () => ({ workspaceId: WORKSPACE_ID, productSpaceId: SPACE_ID, projectId: PROJECT_ID })

  const seedProjectSkill = (id: string, slug: string, name: string, icon: string | null = null): void => {
    const filesMap = { 'SKILL.md': makeSkillMd(name, `${name} 的描述`, `body of ${slug}`) }
    const files = Object.entries(filesMap).map(([path, content]) => ({
      path,
      sizeBytes: new TextEncoder().encode(content).byteLength,
      sha256: sha256Hex(content),
    }))
    filesMaps.set(id, filesMap)
    skills.push(makeProjectSkill({
      id,
      slug,
      name,
      icon,
      filesMap,
      checksum: `sha256:${sha256Hex(JSON.stringify(files))}`,
      files: files as unknown as ProjectSkill['files'],
    }))
  }

  it('disabled project skills never reach the picker; enabled ones map to the wire shape', async () => {
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单', '🚀')
    seedProjectSkill(SKILL_ID_DISABLED, 'old-skill', '旧技能')
    enablements.push({ skillRefKind: 'project', skillRefId: SKILL_ID_DISABLED, enabled: false })

    const { skills: callable } = await pskillListCallableSkills(deps(), ctx(), scopeOf())

    // Project skills first; the POO-403 system skill always rides last.
    expect(callable.map(s => s.slug)).toEqual(['release-checklist', SYSTEM_SKILL_CREATOR_SLUG])
    const kept = callable.find(s => s.slug === 'release-checklist')!
    expect(kept).toMatchObject({
      slug: 'release-checklist',
      name: '发布检查清单',
      description: '发布检查清单 的描述',
      icon: '🚀',
      source: 'project',
      skillId: SKILL_ID_KEEP,
      spaceName: null,
    })
  })

  it('a same-slug project skill shadows the space skill; disabled space skills disappear', async () => {
    seedProjectSkill(SKILL_ID_SHADOW, 'release-checklist', '项目版发布检查')
    spaceSkills.push(
      makeSpaceSkill('release-checklist', '空间版发布检查'),
      makeSpaceSkill('space-tool', '空间工具'),
      makeSpaceSkill('space-off', '空间已停用'),
    )
    enablements.push({ skillRefKind: 'space', skillRefId: 'space-off', enabled: false })

    const { skills: callable } = await pskillListCallableSkills(deps(), ctx(), scopeOf())

    const bySlug = new Map(callable.map(s => [s.slug, s]))
    // Same slug: exactly ONE row, and it is the PROJECT skill.
    expect(callable.filter(s => s.slug === 'release-checklist')).toHaveLength(1)
    expect(bySlug.get('release-checklist')?.source).toBe('project')
    expect(bySlug.get('release-checklist')?.name).toBe('项目版发布检查')
    expect(bySlug.get('release-checklist')?.skillId).toBe(SKILL_ID_SHADOW)
    // Enabled space skill rides along with the space shape.
    expect(bySlug.get('space-tool')).toMatchObject({
      slug: 'space-tool',
      name: '空间工具',
      source: 'space',
      skillId: null,
      spaceName: null,
    })
    // Account-disabled space skill is gone.
    expect(bySlug.has('space-off')).toBe(false)
    // No personal-global skills leak in; the only bundled entry is the single
    // POO-403 system skill, appended last.
    expect(callable).toHaveLength(3)
    expect(callable[callable.length - 1]?.slug).toBe(SYSTEM_SKILL_CREATOR_SLUG)
  })

  it('the catalog project-list-unavailable degradation refuses the channel', async () => {
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单')
    // Break ONLY the list RPC: the catalog degrades to space-only and marks
    // projectListUnavailable — the channel must throw, not serve that list.
    setProjectSkillsAdminForTests({
      async listProjectSkills() {
        throw new Error('admin rpc down')
      },
    } as unknown as ProjectSkillsAdmin)

    let code: string | undefined
    try {
      await pskillListCallableSkills(deps(), ctx(), scopeOf())
    } catch (error) {
      code = (error as { code?: string }).code
    }
    expect(code).toBe('pskill_service_unavailable')
  })

  it('a read-only space serves an EMPTY directory (assertWritable alignment)', async () => {
    // 复查 P3: the reader gate must ALSO honor the offline read-only runtime
    // fence and the space restriction fence — same rule as assertWritable.
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单')

    // Case 1: restricted active space.
    setRuntimeProductSpaceRestricted(SPACE_ID, true)
    try {
      expect(await pskillListCallableSkills(deps(), ctx(), scopeOf())).toEqual({ skills: [] })
    } finally {
      setRuntimeProductSpaceRestricted(SPACE_ID, false)
    }

    // Case 2: offline read-only runtime.
    setRuntimeOfflineReadOnly(true)
    try {
      expect(await pskillListCallableSkills(deps(), ctx(), scopeOf())).toEqual({ skills: [] })
    } finally {
      setRuntimeOfflineReadOnly(false)
    }

    // Case 3 (修正单 2 N6): the space reader itself reports a read-only
    // accessMode — the `accessMode !== 'active'` branch of the gate, which
    // the two RUNTIME fences above do not cover.
    setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
      acc === ACCOUNT_A && sp === SPACE_ID
        ? { ...ACTIVE_ENTERPRISE_SPACE, accessMode: 'read_only' } as unknown as TrustedProductSpaceSummary
        : null,
    )
    try {
      expect(await pskillListCallableSkills(deps(), ctx(), scopeOf())).toEqual({ skills: [] })
    } finally {
      // Restore the active-space reader for the sanity check below.
      setProjectSkillsActiveProductSpaceReaderForTests((acc, sp) =>
        acc === ACCOUNT_A && sp === SPACE_ID ? ACTIVE_ENTERPRISE_SPACE : null,
      )
    }
    expect(await pskillListCallableSkills(deps(), ctx(), scopeOf()).then(r => r.skills.length)).toBe(2)
  })

  it('a productSpaceId that does not match the scope is refused (pskill_forbidden)', async () => {
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单')

    let code: string | undefined
    try {
      await pskillListCallableSkills(deps(), ctx(), { ...scopeOf(), productSpaceId: 'space-elsewhere' })
    } catch (error) {
      code = (error as { code?: string }).code
    }
    expect(code).toBe('pskill_forbidden')
  })

  it('an online canonical space skill keeps its canonical-<hash> slug 1:1', async () => {
    // 复查 P3: space skills installed by the online canonical loader carry the
    // `canonical-<hash>` slug — the wire shape must preserve it unchanged
    // (the renderer's mention/badge path keys on the slug).
    const canonicalSlug = `canonical-${sha256Hex('canonical-identity').slice(0, 64)}`
    spaceSkills.push(makeSpaceSkill(canonicalSlug, '线上空间技能'))

    const { skills: callable } = await pskillListCallableSkills(deps(), ctx(), scopeOf())

    const canonical = callable.find(s => s.slug === canonicalSlug)
    expect(canonical).toMatchObject({
      slug: canonicalSlug,
      name: '线上空间技能',
      source: 'space',
      skillId: null,
      spaceName: null,
    })
  })

  it('POO-403: appends the bundled system skill LAST with the system wire shape', async () => {
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单')

    const { skills: callable } = await pskillListCallableSkills(deps(), ctx(), scopeOf())

    expect(callable).toHaveLength(2)
    const system = callable[callable.length - 1]!
    expect(system).toMatchObject({
      slug: SYSTEM_SKILL_CREATOR_SLUG,
      name: '技能创建助手',
      source: 'system',
      skillId: null,
      spaceName: null,
    })
    expect(system.description).not.toBe('')
    // Project entry keeps its leading position.
    expect(callable[0]).toMatchObject({ slug: 'release-checklist', source: 'project' })
  })

  it('POO-403: a same-slug project skill suppresses the system entry', async () => {
    // Baseline FIRST (R2): with the fixture bundle in place and no same-slug
    // project skill, the system entry IS appended — proving the fixture
    // resolves and the suppression asserted below is load-bearing (without a
    // bundle the same toHaveLength(1) would pass for the wrong reason).
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单')
    const baseline = await pskillListCallableSkills(deps(), ctx(), scopeOf())
    expect(baseline.skills.map(s => s.slug)).toEqual(['release-checklist', SYSTEM_SKILL_CREATOR_SLUG])

    // Swap the roster for a same-slug project skill: the system entry is
    // suppressed — exactly ONE row, and it is the user's PROJECT skill —
    // the bundled tier is the lowest precedence, mirroring the fallback rule.
    skills = []
    filesMaps = new Map()
    seedProjectSkill(SKILL_ID_KEEP, SYSTEM_SKILL_CREATOR_SLUG, '我的技能创建助手')

    const { skills: callable } = await pskillListCallableSkills(deps(), ctx(), scopeOf())

    expect(callable).toHaveLength(1)
    expect(callable[0]).toMatchObject({
      slug: SYSTEM_SKILL_CREATOR_SLUG,
      source: 'project',
      skillId: SKILL_ID_KEEP,
    })
  })

  it('POO-403: a bundle without the system skill appends nothing', async () => {
    seedProjectSkill(SKILL_ID_KEEP, 'release-checklist', '发布检查清单')
    // Point the packaged assets root at a fixture bundle that ships other
    // bundled skills but NOT polo-skill-creator (the first root candidate
    // wins, so the dev-checkout fallback never runs).
    const root = mkdtempSync(join(tmpdir(), 'polo-pskill-callable-nobundle-'))
    const savedAssetsRoot = getBundledAssetsRoot()
    try {
      mkdirSync(join(root, 'electron/resources', BUNDLED_SKILLS_ASSET_DIRNAME, 'polo-upload-app'), { recursive: true })
      writeFileSync(
        join(root, 'electron/resources', BUNDLED_SKILLS_ASSET_DIRNAME, 'polo-upload-app/SKILL.md'),
        '---\nname: "Upload an App to Polo"\ndescription: "Enterprise guide."\n---\nBundled instructions.\n',
      )
      setBundledAssetsRoot(join(root, 'electron'))

      const { skills: callable } = await pskillListCallableSkills(deps(), ctx(), scopeOf())

      expect(callable.map(s => s.slug)).toEqual(['release-checklist'])
    } finally {
      if (savedAssetsRoot === undefined) clearBundledAssetsRoot()
      else setBundledAssetsRoot(savedAssetsRoot)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('POO-306: toProjectCallableSkill (pure mapping)', () => {
  it('maps project-skill provenance, icon and empty description', () => {
    const skill: LoadedSkill = {
      slug: 'release-checklist',
      metadata: { name: '发布检查清单', description: '' },
      content: 'body',
      path: '/tmp/x',
      source: 'project',
      projectSkill: { id: SKILL_ID_KEEP, projectId: PROJECT_ID, checksum: 'sha256:x' },
    }
    expect(toProjectCallableSkill(skill)).toEqual({
      slug: 'release-checklist',
      name: '发布检查清单',
      description: '',
      icon: null,
      source: 'project',
      skillId: SKILL_ID_KEEP,
      spaceName: null,
    })
  })

  it('maps space provenance without a skill id', () => {
    const skill = makeSpaceSkill('space-tool', '空间工具')
    const mapped = toProjectCallableSkill(skill)
    expect(mapped.source).toBe('space')
    expect(mapped.skillId).toBeNull()
    expect(mapped.spaceName).toBeNull()
    expect(mapped.icon).toBeNull()
  })
})

describe('POO-403: toSystemCallableSkill (pure mapping)', () => {
  it('maps the bundled skill to the read-only system shape', () => {
    const loaded: LoadedSkill = {
      slug: SYSTEM_SKILL_CREATOR_SLUG,
      metadata: { name: '技能创建助手', description: '引导用户在项目里创建技能或常用提示词。', icon: '🛠️' },
      content: '正文',
      path: '/tmp/bundle/polo-skill-creator',
      source: 'bundled',
    }
    expect(toSystemCallableSkill(loaded)).toEqual({
      slug: SYSTEM_SKILL_CREATOR_SLUG,
      name: '技能创建助手',
      description: '引导用户在项目里创建技能或常用提示词。',
      icon: '🛠️',
      source: 'system',
      skillId: null,
      spaceName: null,
    })
  })

  it('falls back to null icon and empty description like the project mapping', () => {
    const loaded = makeSpaceSkill('x', 'y')
    const mapped = toSystemCallableSkill({ ...loaded, slug: SYSTEM_SKILL_CREATOR_SLUG, source: 'bundled' })
    expect(mapped.source).toBe('system')
    expect(mapped.icon).toBeNull()
    expect(mapped.skillId).toBeNull()
    expect(mapped.spaceName).toBeNull()
  })
})
