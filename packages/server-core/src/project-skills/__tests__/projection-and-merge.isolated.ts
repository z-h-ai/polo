import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import {
  PROJECT_SKILL_HARD_MAX_FILES,
  type ListProjectSkillsResponse,
  type ProjectSkill,
  type ProjectSkillEnablement,
} from '@polo-ai/shared/admin/project-skills-contract'
import type { LoadedSkill } from '@polo-ai/shared/skills'
import { projectSessionStoreRoot } from '@polo-ai/shared/sessions'
import type { ProjectSkillsAdmin } from '../admin-client'
import { computeProjectSkillDirHash, computeProjectSkillFilesHash } from '../local-copy'
import {
  clearProjectSkillLocalState,
  createTurnScopedProjectSkillLoader,
  evaluateProjectSkillLocalStates,
  invalidateProjectSkillProposalsReconciliationCache,
  loadEnterpriseProjectSessionSkills,
  loadProjectedProjectSkills,
  mergeProjectAndSpaceSkills,
  projectSkillsProjectionRoot,
  recordProjectSkillProposalSubmission,
  syncProjectSkillsProjection,
} from '../projection'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_22222222-2222-4222-8222-222222222222'
const SKILL_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SKILL_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = '2026-12-02T00:00:00.000Z'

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
  const checksum = overrides.checksum ?? `sha256:${sha256Hex(JSON.stringify(files))}`
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? PROJECT_ID,
    slug: overrides.slug,
    name: overrides.name ?? overrides.slug,
    description: overrides.description ?? `Description for ${overrides.slug}`,
    icon: overrides.icon ?? null,
    source: overrides.source ?? 'import',
    files,
    checksum,
    createdByAccountId: overrides.createdByAccountId ?? ACCOUNT_A,
    createdAt: overrides.createdAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW,
    version: overrides.version ?? 1,
    versionCount: overrides.versionCount ?? 1,
    canDirectEdit: overrides.canDirectEdit ?? true,
    pendingProposalCount: overrides.pendingProposalCount ?? 0,
  }
}

function makeSpaceSkill(slug: string, subjectId: string, artifactId: string, rootDir: string): LoadedSkill {
  const dir = join(rootDir, `space-${slug}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), makeSkillMd(slug, `Space skill ${slug}`, `Space instructions for ${slug}`))
  return {
    slug: `canonical-${subjectId.slice(0, 8)}`,
    metadata: { name: `Space ${slug}`, description: `Space skill ${slug}` },
    content: `Space instructions for ${slug}`,
    path: dir,
    source: 'workspace',
    canonicalInstallation: {
      artifactId,
      slug,
      version: '1.0.0',
      archiveChecksum: 'a'.repeat(64),
      contentDigest: 'b'.repeat(64),
      installedAt: NOW,
      canonicalSource: {
        accountId: ACCOUNT_A,
        productSpaceId: SPACE_ID,
        subjectKind: 'enterprise_instance',
        subjectId,
        versionId: 'v-1',
      },
    },
  }
}

describe('POO-253 Part 1: Project skills local projection incremental sync', () => {
  let workspaceRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-proj-'))
  })

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('incrementally syncs added, unchanged, updated, and deleted project skills under project store root', async () => {
    const skill1V1Md = makeSkillMd('API Reviewer', 'Checks OpenAPI contracts', 'v1 instructions')
    const skill2V1Md = makeSkillMd('SQL Linter', 'Reviews migrations', 'sql v1 instructions')
    const skill1V2Md = makeSkillMd('API Reviewer', 'Checks OpenAPI contracts v2', 'v2 updated instructions')

    const skill1V1 = makeProjectSkill({
      id: SKILL_ID_1,
      slug: 'api-reviewer',
      name: 'API Reviewer',
      description: 'Checks OpenAPI contracts',
      filesMap: { 'SKILL.md': skill1V1Md, 'rules/check.txt': 'rule-v1' },
    })
    const skill2V1 = makeProjectSkill({
      id: SKILL_ID_2,
      slug: 'sql-linter',
      name: 'SQL Linter',
      description: 'Reviews migrations',
      filesMap: { 'SKILL.md': skill2V1Md },
    })
    const skill1V2 = makeProjectSkill({
      id: SKILL_ID_1,
      slug: 'api-reviewer',
      name: 'API Reviewer',
      description: 'Checks OpenAPI contracts v2',
      filesMap: { 'SKILL.md': skill1V2Md, 'rules/check.txt': 'rule-v2' },
    })

    const exportCalls: string[] = []
    let currentArchives = new Map<string, Uint8Array>([
      // Single-root ZIP layout (<slug>/...)
      [SKILL_ID_1, makeSkillZip({
        'api-reviewer/SKILL.md': skill1V1Md,
        'api-reviewer/rules/check.txt': 'rule-v1',
      })],
      // Flat ZIP layout (SKILL.md at root)
      [SKILL_ID_2, makeSkillZip({
        'SKILL.md': skill2V1Md,
      })],
    ])

    const admin = {
      async exportProjectSkill(_projectId: string, skillId: string) {
        exportCalls.push(skillId)
        const bytes = currentArchives.get(skillId)
        if (!bytes) throw new Error(`Missing mock archive for ${skillId}`)
        return { bytes, checksum: null, etag: null }
      },
    } as unknown as ProjectSkillsAdmin

    const rev1 = sha256Hex('rev-1')
    const list1: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: rev1,
      skills: [skill1V1, skill2V1],
      enablements: [],
    }

    // 1. Initial sync: both skills added under `{projectSessionStoreRoot}/skills/<slug>/`
    const res1 = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: list1,
      admin,
    })
    const expectedRoot = join(projectSessionStoreRoot(workspaceRoot, PROJECT_ID), 'skills')
    expect(res1.projectionRoot).toBe(expectedRoot)
    expect(res1.skipped).toBe(false)
    expect(res1.added.sort()).toEqual(['api-reviewer', 'sql-linter'])
    expect(res1.updated).toEqual([])
    expect(res1.removed).toEqual([])
    expect(res1.failed).toEqual([])
    expect(exportCalls).toEqual([SKILL_ID_1, SKILL_ID_2])
    expect(readFileSync(join(expectedRoot, 'api-reviewer', 'rules', 'check.txt'), 'utf-8')).toBe('rule-v1')
    expect(readFileSync(join(expectedRoot, 'sql-linter', 'SKILL.md'), 'utf-8')).toBe(skill2V1Md)

    // 2. Re-sync with same revision: fast-path no-op (zero export downloads)
    exportCalls.length = 0
    const res2 = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: list1,
      admin,
    })
    expect(res2.skipped).toBe(true)
    expect(exportCalls).toEqual([])

    // 3. Incremental update: ONLY skill1 changed, skill2 unchanged → only skill1 downloaded
    currentArchives.set(SKILL_ID_1, makeSkillZip({
      'api-reviewer/SKILL.md': skill1V2Md,
      'api-reviewer/rules/check.txt': 'rule-v2',
    }))
    const list2: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-2'),
      skills: [skill1V2, skill2V1],
      enablements: [],
    }
    const res3 = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: list2,
      admin,
    })
    expect(res3.skipped).toBe(false)
    expect(res3.added).toEqual([])
    expect(res3.updated).toEqual(['api-reviewer'])
    expect(res3.removed).toEqual([])
    expect(exportCalls).toEqual([SKILL_ID_1])
    expect(readFileSync(join(expectedRoot, 'api-reviewer', 'rules', 'check.txt'), 'utf-8')).toBe('rule-v2')

    // 4. Incremental delete: skill2 removed from list → directory deleted from projection
    exportCalls.length = 0
    const list3: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-3'),
      skills: [skill1V2],
      enablements: [],
    }
    const res4 = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: list3,
      admin,
    })
    expect(res4.removed).toEqual(['sql-linter'])
    expect(res4.added).toEqual([])
    expect(res4.updated).toEqual([])
    expect(exportCalls).toEqual([])
    expect(existsSync(join(expectedRoot, 'sql-linter'))).toBe(false)
    expect(existsSync(join(expectedRoot, 'api-reviewer', 'SKILL.md'))).toBe(true)
  })

  it('rejects malicious/binary ZIP archives during sync without poisoning existing projection', async () => {
    const goodMd = makeSkillMd('Good Skill', 'Valid', 'Good body')
    const goodSkill = makeProjectSkill({
      id: SKILL_ID_1,
      slug: 'good-skill',
      filesMap: { 'SKILL.md': goodMd },
    })
    const badSkill = makeProjectSkill({
      id: SKILL_ID_2,
      slug: 'bad-skill',
      filesMap: {},
    })

    const elfBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00])
    const admin = {
      async exportProjectSkill(_projectId: string, skillId: string) {
        if (skillId === SKILL_ID_1) {
          return { bytes: makeSkillZip({ 'SKILL.md': goodMd }), checksum: null, etag: null }
        }
        return {
          bytes: makeSkillZip({ 'SKILL.md': goodMd, 'bin/evil': elfBytes }),
          checksum: null,
          etag: null,
        }
      },
    } as unknown as ProjectSkillsAdmin

    const res = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-bad'),
        skills: [goodSkill, badSkill],
        enablements: [],
      },
      admin,
    })

    expect(res.added).toEqual(['good-skill'])
    expect(res.failed.length).toBe(1)
    expect(res.failed[0]!.slug).toBe('bad-skill')
    expect(res.revision).toBeNull()
    expect(existsSync(join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'good-skill', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'bad-skill'))).toBe(false)
  })

  it('[P0-2] rejects projectId traversal and ignores malicious projection state keys without deleting parent directories', async () => {
    expect(() => projectSkillsProjectionRoot(workspaceRoot, '..')).toThrow()
    expect(() => projectSkillsProjectionRoot(workspaceRoot, 'prj_invalid')).toThrow()

    const storeRoot = projectSessionStoreRoot(workspaceRoot, PROJECT_ID)
    const skillsRoot = projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID)
    const sessionsVictimDir = join(storeRoot, 'sessions')
    mkdirSync(skillsRoot, { recursive: true })
    mkdirSync(sessionsVictimDir, { recursive: true })
    writeFileSync(join(sessionsVictimDir, 'keep.json'), '{"ok":true}', 'utf-8')

    // Poison projection state with traversal keys (the on-disk state file's
    // own contractVersion stays 1 — only the wire contract moved to v2)
    writeFileSync(
      join(storeRoot, '.project-skills-projection.json'),
      JSON.stringify({
        contractVersion: 1,
        projectId: PROJECT_ID,
        revision: 'old-rev',
        skills: {
          '..': { id: SKILL_ID_1, slug: '..', checksum: 'x', updatedAt: NOW },
          '../sessions': { id: SKILL_ID_2, slug: '../sessions', checksum: 'y', updatedAt: NOW },
        },
      }),
      'utf-8',
    )

    const admin = {
      async exportProjectSkill() {
        throw new Error('unexpected exportProjectSkill')
      },
    } as unknown as ProjectSkillsAdmin

    const res = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-clean'),
        skills: [],
        enablements: [],
      },
      admin,
    })

    expect(res.removed).toEqual([])
    expect(existsSync(join(sessionsVictimDir, 'keep.json'))).toBe(true)
    expect(existsSync(storeRoot)).toBe(true)
  })

  it('POO-253 v2: legacy records without version/cleanHash re-sync once, then stabilize on the fast path', async () => {
    const skillMd = makeSkillMd('Legacy Skill', 'Written before the v2 local-copy model', 'legacy body')
    const skill = makeProjectSkill({
      id: SKILL_ID_1,
      slug: 'legacy-skill',
      filesMap: { 'SKILL.md': skillMd },
    })

    const exportCalls: string[] = []
    const admin = {
      async exportProjectSkill(_projectId: string, skillId: string) {
        exportCalls.push(skillId)
        return { bytes: makeSkillZip({ 'legacy-skill/SKILL.md': skillMd }), checksum: null, etag: null }
      },
    } as unknown as ProjectSkillsAdmin

    // Pre-v2 state file: records carry no version/cleanHash.
    const storeRoot = projectSessionStoreRoot(workspaceRoot, PROJECT_ID)
    mkdirSync(storeRoot, { recursive: true })
    writeFileSync(
      join(storeRoot, '.project-skills-projection.json'),
      JSON.stringify({
        contractVersion: 1,
        projectId: PROJECT_ID,
        revision: sha256Hex('rev-legacy'),
        skills: {
          'legacy-skill': { id: SKILL_ID_1, slug: 'legacy-skill', checksum: skill.checksum, updatedAt: NOW },
        },
      }),
      'utf-8',
    )

    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-legacy'),
      skills: [skill],
      enablements: [],
    }

    // Even with the SAME revision the v2 fast path refuses to trust a record
    // without version/cleanHash: the skill is re-downloaded exactly once.
    const res1 = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      admin,
    })
    expect(res1.skipped).toBe(false)
    expect(exportCalls).toEqual([SKILL_ID_1])
    expect(readFileSync(join(projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID), 'legacy-skill', 'SKILL.md'), 'utf-8')).toBe(skillMd)

    const res2 = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      admin,
    })
    expect(res2.skipped).toBe(true)
    expect(exportCalls).toEqual([SKILL_ID_1])
  })
})

describe('POO-253 Part 2: Enterprise project session merging, personal enablement, and slug precedence', () => {
  let workspaceRoot: string
  let spaceRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-merge-'))
    spaceRoot = join(workspaceRoot, 'mock-space')
    mkdirSync(spaceRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('filters disabled project & space skills for current account and gives project skills precedence on same slug', async () => {
    const sharedMd = makeSkillMd('Project Review', 'Project override for code-review', 'Project review rules')
    const disabledProjMd = makeSkillMd('Disabled Project Skill', 'Turned off by Account A', 'Off body')
    const projectShared = makeProjectSkill({
      id: SKILL_ID_1,
      slug: 'code-review',
      name: 'Project Review',
      description: 'Project override for code-review',
      filesMap: { 'SKILL.md': sharedMd },
    })
    const projectDisabled = makeProjectSkill({
      id: SKILL_ID_2,
      slug: 'disabled-by-me',
      name: 'Disabled Project Skill',
      description: 'Turned off by Account A',
      filesMap: { 'SKILL.md': disabledProjMd },
    })

    const spaceColliding = makeSpaceSkill('code-review', 'subj-collide', 'art-collide', spaceRoot)
    const spaceDisabled = makeSpaceSkill('space-off', 'subj-space-off', 'art-space-off', spaceRoot)
    const spaceEnabled = makeSpaceSkill('space-keep', 'subj-space-keep', 'art-space-keep', spaceRoot)

    const enablements: ProjectSkillEnablement[] = [
      // Account A disables projectDisabled and spaceDisabled
      { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'project', skillRefId: SKILL_ID_2, enabled: false, updatedAt: NOW },
      { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'space', skillRefId: 'subj-space-off', enabled: false, updatedAt: NOW },
      // Account B disables projectShared — MUST NOT affect Account A
      { accountId: ACCOUNT_B, projectId: PROJECT_ID, skillRefKind: 'project', skillRefId: SKILL_ID_1, enabled: false, updatedAt: NOW },
    ]

    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-merge'),
      skills: [projectShared, projectDisabled],
      enablements,
    }

    const admin = {
      async listProjectSkills() {
        return listResponse
      },
      async exportProjectSkill(_projectId: string, skillId: string) {
        if (skillId === SKILL_ID_1) {
          return { bytes: makeSkillZip({ 'SKILL.md': sharedMd }), checksum: null, etag: null }
        }
        return { bytes: makeSkillZip({ 'SKILL.md': disabledProjMd }), checksum: null, etag: null }
      },
    } as unknown as ProjectSkillsAdmin

    const merged = await loadEnterpriseProjectSessionSkills({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [spaceColliding, spaceDisabled, spaceEnabled],
    })

    // Expected:
    // - 'code-review' comes from PROJECT (shadows spaceColliding)
    // - 'disabled-by-me' is EXCLUDED (disabled by Account A)
    // - 'space-off' is EXCLUDED (space override disabled by Account A)
    // - 'space-keep' is INCLUDED
    expect(merged.length).toBe(2)
    expect(merged[0]!.slug).toBe('code-review')
    expect(merged[0]!.source).toBe('project')
    expect(merged[0]!.projectSkill?.id).toBe(SKILL_ID_1)
    expect(merged[1]!.canonicalInstallation?.slug).toBe('space-keep')
  })

  it('re-exposes space skill when same-slug project skill is disabled by the user', () => {
    const spaceSkill = makeSpaceSkill('code-review', 'subj-1', 'art-1', spaceRoot)
    const projDisabled = loadProjectedProjectSkills({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_A,
      skills: [makeProjectSkill({ id: SKILL_ID_1, slug: 'code-review', filesMap: {} })],
      enablements: [
        { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'project', skillRefId: SKILL_ID_1, enabled: false, updatedAt: NOW },
      ],
    })
    expect(projDisabled).toEqual([])

    const merged = mergeProjectAndSpaceSkills({
      projectSkills: projDisabled,
      spaceSkills: [spaceSkill],
      enablements: [],
      accountId: ACCOUNT_A,
      projectId: PROJECT_ID,
    })
    expect(merged.length).toBe(1)
    expect(merged[0]!.canonicalInstallation?.slug).toBe('code-review')
  })

  it('caches within a single turnId and fetches fresh enablement on the next turn', async () => {
    const turnLoader = createTurnScopedProjectSkillLoader()
    let calls = 0
    let enabled = true

    const loadFresh = async (): Promise<LoadedSkill[]> => {
      calls += 1
      return enabled
        ? [{
            slug: 'release-check',
            metadata: { name: 'Release Check', description: 'Checks release readiness' },
            content: 'body',
            path: '/tmp/release-check',
            source: 'project',
            projectSkill: { id: SKILL_ID_1, projectId: PROJECT_ID, checksum: 'sha256:' + 'a'.repeat(64) },
          }]
        : []
    }

    // Two calls within turn-1 hit loader only once
    const [a, b] = await Promise.all([
      turnLoader.load('turn-1', loadFresh),
      turnLoader.load('turn-1', loadFresh),
    ])
    expect(calls).toBe(1)
    expect(a.length).toBe(1)
    expect(b.length).toBe(1)

    // User toggles enablement off before turn-2
    turnLoader.clearTurn('turn-1')
    enabled = false

    const nextTurn = await turnLoader.load('turn-2', loadFresh)
    expect(calls).toBe(2)
    expect(nextTurn).toEqual([])
  })
})

describe('POO-253 v2 review fixes: projection durability, discard safety, and local state', () => {
  let workspaceRoot: string

  const storeRoot = () => projectSessionStoreRoot(workspaceRoot, PROJECT_ID)
  const statePath = () => join(storeRoot(), '.project-skills-projection.json')
  const skillsRoot = () => projectSkillsProjectionRoot(workspaceRoot, PROJECT_ID)
  const readStateFile = (): {
    revision: string | null
    skills: Record<string, { id: string; version: number; checksum: string; cleanHash: string | null; forceResync?: boolean; local?: Record<string, unknown> }>
  } => JSON.parse(readFileSync(statePath(), 'utf-8'))

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-review-'))
  })

  afterEach(() => {
    invalidateProjectSkillProposalsReconciliationCache(PROJECT_ID)
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  function exportThrowingAdmin(message: string): ProjectSkillsAdmin {
    return {
      async exportProjectSkill() {
        throw new Error(message)
      },
      async listProjectSkillProposals() {
        return { contractVersion: 2, projectId: PROJECT_ID, reviewable: [], mine: [] }
      },
    } as unknown as ProjectSkillsAdmin
  }

  it('persists each skill record right after its swap, so a later failure cannot pair a new directory with a stale record', async () => {
    const md1 = makeSkillMd('First Skill', 'First', 'first v1')
    const md2 = makeSkillMd('Second Skill', 'Second', 'second v1')
    const skill1v1 = makeProjectSkill({ id: SKILL_ID_1, slug: 'first-skill', filesMap: { 'SKILL.md': md1 } })
    const skill2v1 = makeProjectSkill({ id: SKILL_ID_2, slug: 'second-skill', filesMap: { 'SKILL.md': md2 } })
    const v1Md = makeSkillMd('First Skill', 'First', 'first v1')
    const v2Md = makeSkillMd('First Skill', 'First', 'first v2')
    const skill1v2 = makeProjectSkill({ id: SKILL_ID_1, slug: 'first-skill', version: 2, filesMap: { 'SKILL.md': v2Md } })
    const skill2v2 = makeProjectSkill({ id: SKILL_ID_2, slug: 'second-skill', version: 2, filesMap: { 'SKILL.md': makeSkillMd('Second Skill', 'Second', 'second v2') } })

    // Initial clean sync of both skills at v1.
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-v1'),
        skills: [skill1v1, skill2v1],
        enablements: [],
      },
      admin: {
        async exportProjectSkill(_p: string, skillId: string) {
          return {
            bytes: makeSkillZip(skillId === SKILL_ID_1
              ? { 'first-skill/SKILL.md': md1 }
              : { 'second-skill/SKILL.md': md2 }),
            checksum: null,
            etag: null,
          }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // Server moves BOTH skills to v2; skill2's download explodes mid-sync,
    // AFTER skill1 was swapped. The export mock snapshots the state file at
    // that exact moment.
    let snapshotAtSkill2Export: { revision: string | null; skills: Record<string, { version: number; checksum: string; cleanHash: string | null }> } | null = null
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-v2'),
        skills: [skill1v2, skill2v2],
        enablements: [],
      },
      admin: {
        async exportProjectSkill(_p: string, skillId: string) {
          if (skillId === SKILL_ID_1) {
            return { bytes: makeSkillZip({ 'first-skill/SKILL.md': v2Md }), checksum: null, etag: null }
          }
          snapshotAtSkill2Export = JSON.parse(readFileSync(statePath(), 'utf-8'))
          throw new Error('network down during second download')
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // While the sync was still running, skill1's new record was already on
    // disk (not the stale v1 record the end-of-sync write alone would leave).
    expect(snapshotAtSkill2Export).not.toBeNull()
    expect(snapshotAtSkill2Export!.skills['first-skill'].version).toBe(2)
    expect(snapshotAtSkill2Export!.skills['first-skill'].checksum).toBe(skill1v2.checksum)
    // Mid-flight writes never claim the list revision.
    expect(snapshotAtSkill2Export!.revision).toBeNull()

    // The completed sync reports skill2 as failed, keeps revision null, and
    // neither skill reads as dirty (records and directories agree).
    const states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v2, skill2v1],
    })
    expect(states.find(s => s.slug === 'first-skill')).toMatchObject({ dirty: false, localError: null })
    expect(states.find(s => s.slug === 'second-skill')).toMatchObject({ dirty: false, localError: null })
  })

  it('keeps the prior healthy record when a download fails, without marking the untouched copy dirty', async () => {
    const md1 = makeSkillMd('Retry Skill', 'Retry', 'retry v1')
    const skill1v1 = makeProjectSkill({ id: SKILL_ID_1, slug: 'retry-skill', filesMap: { 'SKILL.md': md1 } })
    const skill1v2 = makeProjectSkill({
      id: SKILL_ID_1,
      slug: 'retry-skill',
      version: 2,
      filesMap: { 'SKILL.md': makeSkillMd('Retry Skill', 'Retry', 'retry v2') },
    })

    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-r1'),
        skills: [skill1v1],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'retry-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // Server moved to v2 but the download fails: the v1 record must survive
    // untouched so the copy stays provably clean and the next sync retries.
    const failed = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-r2'),
        skills: [skill1v2],
        enablements: [],
      },
      admin: exportThrowingAdmin('server unavailable'),
    })
    expect(failed.failed.map(f => f.slug)).toEqual(['retry-skill'])
    expect(failed.revision).toBeNull()
    const record = readStateFile().skills['retry-skill']
    expect(record).toMatchObject({ version: 1, checksum: skill1v1.checksum })
    expect(record.cleanHash).toBeTruthy()

    let states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v2],
    })
    expect(states[0]).toMatchObject({ dirty: false, localError: null, baseVersion: 1 })

    // The next sync retries the download and lands on v2.
    const retried = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-r2'),
        skills: [skill1v2],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'retry-skill/SKILL.md': makeSkillMd('Retry Skill', 'Retry', 'retry v2') }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    expect(retried.updated).toEqual(['retry-skill'])
    expect(retried.failed).toEqual([])
    states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v2],
    })
    expect(states[0]).toMatchObject({ dirty: false, baseVersion: 2 })
  })

  it('discard failure keeps version/cleanHash with forceResync and reports a localError instead of an unknown baseline', async () => {
    const md1 = makeSkillMd('Discard Skill', 'Discard', 'discard v1')
    const skill1v1 = makeProjectSkill({ id: SKILL_ID_1, slug: 'discard-skill', filesMap: { 'SKILL.md': md1 } })
    const v2Md = makeSkillMd('Discard Skill', 'Discard', 'discard v2')
    const skill1v2 = makeProjectSkill({ id: SKILL_ID_1, slug: 'discard-skill', version: 2, filesMap: { 'SKILL.md': v2Md } })

    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-d1'),
        skills: [skill1v1],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'discard-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // Local edit + server advance → the copy is protected.
    writeFileSync(join(skillsRoot(), 'discard-skill', 'SKILL.md'), makeSkillMd('Discard Skill', 'Discard', 'LOCAL EDIT'), 'utf-8')
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-d2'),
        skills: [skill1v2],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'discard-skill/SKILL.md': v2Md }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    expect(readStateFile().skills['discard-skill'].local).toBeDefined()

    // Discard: the record keeps its known baseline and flags forceResync.
    await clearProjectSkillLocalState({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, skillId: SKILL_ID_1 })
    const cleared = readStateFile().skills['discard-skill']
    expect(cleared.version).toBe(1)
    expect(cleared.cleanHash).toBeTruthy()
    expect(cleared.forceResync).toBe(true)
    expect(cleared.local).toBeUndefined()

    // The re-download fails: the record is NOT zeroed, so the baseline stays known.
    const failed = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-d2'),
        skills: [skill1v2],
        enablements: [],
      },
      admin: exportThrowingAdmin('download failed after discard'),
    })
    expect(failed.failed.map(f => f.slug)).toEqual(['discard-skill'])
    const kept = readStateFile().skills['discard-skill']
    expect(kept.version).toBe(1)
    expect(kept.cleanHash).toBeTruthy()
    expect(kept.forceResync).toBe(true)

    // The evaluation reports the unfinished discard instead of folding the
    // base version to the server's current version.
    const states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v2],
    })
    expect(states[0]).toMatchObject({
      baseVersion: 1,
      serverHasNewerVersion: false,
    })
    expect(states[0]!.localError).toContain('discard')
    expect(states[0]!.dirty).toBe(true)

    // Once the download succeeds the flag clears and the copy is clean on v2.
    const recovered = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-d2'),
        skills: [skill1v2],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'discard-skill/SKILL.md': v2Md }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    expect(recovered.failed).toEqual([])
    const healed = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v2],
    })
    expect(healed[0]).toMatchObject({ dirty: false, baseVersion: 2, localError: null })
    expect(readFileSync(join(skillsRoot(), 'discard-skill', 'SKILL.md'), 'utf-8')).toContain('discard v2')
  })

  it('a missing SKILL.md with an unchanged server is protected with a localError instead of re-downloaded over local files', async () => {
    const md1 = makeSkillMd('Fragile Skill', 'Fragile', 'fragile v1')
    const skill1v1 = makeProjectSkill({ id: SKILL_ID_1, slug: 'fragile-skill', filesMap: { 'SKILL.md': md1, 'notes/extra.txt': 'keep me' } })

    const exportCalls: string[] = []
    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-f1'),
      skills: [skill1v1],
      enablements: [],
    }
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      admin: {
        async exportProjectSkill(_p: string, skillId: string) {
          exportCalls.push(skillId)
          return { bytes: makeSkillZip({ 'fragile-skill/SKILL.md': md1, 'fragile-skill/notes/extra.txt': 'keep me' }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // A local companion edit + a lost SKILL.md while the server is unchanged.
    writeFileSync(join(skillsRoot(), 'fragile-skill', 'notes', 'extra.txt'), 'LOCALLY EDITED', 'utf-8')
    rmSync(join(skillsRoot(), 'fragile-skill', 'SKILL.md'))
    exportCalls.length = 0

    const res = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      admin: {
        async exportProjectSkill(_p: string, skillId: string) {
          exportCalls.push(skillId)
          return { bytes: makeSkillZip({ 'fragile-skill/SKILL.md': md1, 'fragile-skill/notes/extra.txt': 'keep me' }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    // Protected: nothing was re-downloaded and the local edit survived.
    expect(exportCalls).toEqual([])
    expect(res.failed).toEqual([])
    expect(readFileSync(join(skillsRoot(), 'fragile-skill', 'notes', 'extra.txt'), 'utf-8')).toBe('LOCALLY EDITED')

    const states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v1],
    })
    expect(states[0]!.localError).toBe('SKILL.md is missing')
    expect(states[0]!.dirty).toBe(true)

    // Discard restores the server copy (SKILL.md back, local edit gone).
    await clearProjectSkillLocalState({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, skillId: SKILL_ID_1 })
    const restored = await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      admin: {
        async exportProjectSkill(_p: string, skillId: string) {
          exportCalls.push(skillId)
          return { bytes: makeSkillZip({ 'fragile-skill/SKILL.md': md1, 'fragile-skill/notes/extra.txt': 'keep me' }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    expect(restored.failed).toEqual([])
    expect(exportCalls).toEqual([SKILL_ID_1])
    expect(existsSync(join(skillsRoot(), 'fragile-skill', 'SKILL.md'))).toBe(true)
    const healed = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill1v1],
    })
    expect(healed[0]).toMatchObject({ dirty: false, localError: null })
  })

  it('a never-synced skill (no record, no directory) reports the read error and is not dirty', async () => {
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'ghost-skill', filesMap: { 'SKILL.md': makeSkillMd('Ghost', 'Ghost', 'body') } })
    const states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill],
    })
    expect(states[0]!.dirty).toBe(false)
    expect(states[0]!.localError).toContain('does not exist')
    expect(states[0]!.pending).toBeNull()
  })

  it('drops a pending proposal submitted by a different account, and one missing from the viewer proposal list', async () => {
    const md1 = makeSkillMd('Switch Skill', 'Switch', 'switch v1')
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'switch-skill', filesMap: { 'SKILL.md': md1 } })
    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-s1'),
      skills: [skill],
      enablements: [],
    }
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'switch-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
        async listProjectSkillProposals() {
          return { contractVersion: 2, projectId: PROJECT_ID, reviewable: [], mine: [] }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // Another account's pending proposal on this machine.
    await recordProjectSkillProposalSubmission({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skillId: SKILL_ID_1,
      slug: 'switch-skill',
      baseVersion: 1,
      proposalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      note: 'someone else',
      submittedAt: '2026-12-03T00:00:00.000Z',
      submittedHash: sha256Hex('whatever'),
      submittedByAccountId: ACCOUNT_B,
    })
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      accountId: ACCOUNT_A,
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'switch-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
        async listProjectSkillProposals() {
          return { contractVersion: 2, projectId: PROJECT_ID, reviewable: [], mine: [] }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    let states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill],
    })
    expect(states[0]!.pending).toBeNull()
    // The clean copy went back to ordinary (clean) tracking.
    expect(states[0]!.dirty).toBe(false)

    // A pending proposal that is gone from the viewer's mine list is dropped too.
    await recordProjectSkillProposalSubmission({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skillId: SKILL_ID_1,
      slug: 'switch-skill',
      baseVersion: 1,
      proposalId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      note: 'vanished',
      submittedAt: '2026-12-03T00:00:00.000Z',
      submittedHash: sha256Hex('vanished'),
      submittedByAccountId: ACCOUNT_A,
    })
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse,
      accountId: ACCOUNT_A,
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'switch-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
        async listProjectSkillProposals() {
          return { contractVersion: 2, projectId: PROJECT_ID, reviewable: [], mine: [] }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill],
    })
    expect(states[0]!.pending).toBeNull()
    expect(states[0]!.dirty).toBe(false)
  })

  it('de-duplicates the reconciliation proposals read within the TTL and refetches after invalidation', async () => {
    const md1 = makeSkillMd('Ttl Skill', 'Ttl', 'ttl v1')
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'ttl-skill', filesMap: { 'SKILL.md': md1 } })
    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-t1'),
      skills: [skill],
      enablements: [],
    }
    const PROPOSAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const pendingProposal = {
      id: PROPOSAL_ID,
      projectId: PROJECT_ID,
      skillId: SKILL_ID_1,
      slug: 'ttl-skill',
      skillName: 'Ttl Skill',
      skillIcon: null,
      submittedByAccountId: ACCOUNT_A,
      submittedByName: 'Member A',
      baseVersion: 1,
      note: 'ttl',
      fileCount: 1,
      files: [],
      checksum: `sha256:${sha256Hex('ttl')}`,
      status: 'pending',
      submittedAt: '2026-12-03T00:00:00.000Z',
      reviewedAt: null,
      reviewedByName: null,
      resultingVersion: null,
    } as const
    let proposalsReads = 0
    const admin = {
      async exportProjectSkill() {
        return { bytes: makeSkillZip({ 'ttl-skill/SKILL.md': md1 }), checksum: null, etag: null }
      },
      async listProjectSkillProposals() {
        proposalsReads += 1
        // Still pending — reconciliation must keep the local record.
        return {
          contractVersion: 2,
          projectId: PROJECT_ID,
          reviewable: [],
          mine: [pendingProposal],
        } as never
      },
    } as unknown as ProjectSkillsAdmin

    await syncProjectSkillsProjection({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, listResponse, accountId: ACCOUNT_A, admin })
    expect(proposalsReads).toBe(0)

    await recordProjectSkillProposalSubmission({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skillId: SKILL_ID_1,
      slug: 'ttl-skill',
      baseVersion: 1,
      proposalId: PROPOSAL_ID,
      note: 'ttl',
      submittedAt: '2026-12-03T00:00:00.000Z',
      submittedHash: sha256Hex('ttl'),
      submittedByAccountId: ACCOUNT_A,
    })

    // First sync with a pending record fetches the proposals; the second one
    // within the TTL reuses the cached read.
    await syncProjectSkillsProjection({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, listResponse, accountId: ACCOUNT_A, admin })
    expect(proposalsReads).toBe(1)
    await syncProjectSkillsProjection({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, listResponse, accountId: ACCOUNT_A, admin })
    expect(proposalsReads).toBe(1)
    expect(readStateFile().skills['ttl-skill'].local).toBeDefined()

    invalidateProjectSkillProposalsReconciliationCache(PROJECT_ID)
    await syncProjectSkillsProjection({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, listResponse, accountId: ACCOUNT_A, admin })
    expect(proposalsReads).toBe(2)
  })

  it('hash determinism: NFC/NFD-normalized paths and code-unit ordering produce identical fingerprints; packaging noise is excluded', async () => {
    const bytesA = new TextEncoder().encode('alpha')
    const bytesB = new TextEncoder().encode('beta')
    const nfc = 'caf\u00e9-notes.md'
    const nfd = 'cafe\u0301-notes.md'
    expect(computeProjectSkillFilesHash([{ path: nfc, bytes: bytesA }]))
      .toBe(computeProjectSkillFilesHash([{ path: nfd, bytes: bytesA }]))
    // Order-independent, and the ordering follows code units (B < a), not
    // locale collation (which would put 'a.txt' before 'B.txt').
    const mixed = [
      { path: 'a.txt', bytes: bytesA },
      { path: 'B.txt', bytes: bytesB },
    ]
    expect(computeProjectSkillFilesHash(mixed)).toBe(computeProjectSkillFilesHash([...mixed].reverse()))

    // Noise exclusion: adding packaging noise files never changes the dir hash.
    const dir = join(workspaceRoot, 'hash-target')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), makeSkillMd('Hash', 'Hash', 'body'), 'utf-8')
    const before = await computeProjectSkillDirHash(dir)
    mkdirSync(join(dir, '__MACOSX'), { recursive: true })
    writeFileSync(join(dir, '__MACOSX', 'junk'), 'noise', 'utf-8')
    writeFileSync(join(dir, '.DS_Store'), 'noise', 'utf-8')
    const after = await computeProjectSkillDirHash(dir)
    expect(after.hash).toBe(before.hash)
    expect(before.localError).toBeNull()
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 制造的不可写/不可读在 root 下失效，本用例的失败语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-76e-1kb47pr8l）。
  it.skipIf(process.getuid?.() === 0)('an unreadable file surfaces as hash null plus a localError, never as a thrown error', async () => {
    const dir = join(workspaceRoot, 'unreadable-target')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), makeSkillMd('Locked', 'Locked', 'body'), 'utf-8')
    writeFileSync(join(dir, 'secret.txt'), 'nope', 'utf-8')
    chmodSync(join(dir, 'secret.txt'), 0o000)
    try {
      const result = await computeProjectSkillDirHash(dir)
      expect(result.hash).toBeNull()
      expect(result.localError).toContain("Unable to read 'secret.txt'")
    } finally {
      chmodSync(join(dir, 'secret.txt'), 0o644)
    }
  })

  it('evaluate reports localError for over-limit directories and for symlinks inside a synced copy', async () => {
    const seedKnownRecord = (slug: string, skillId: string): void => {
      mkdirSync(storeRoot(), { recursive: true })
      writeFileSync(statePath(), JSON.stringify({
        contractVersion: 1,
        projectId: PROJECT_ID,
        revision: null,
        skills: {
          [slug]: {
            id: skillId,
            slug,
            checksum: `sha256:${'a'.repeat(64)}`,
            updatedAt: NOW,
            version: 1,
            cleanHash: `b${'b'.repeat(63)}`,
          },
        },
      }), 'utf-8')
    }

    // Over-limit directory (more files than PROJECT_SKILL_HARD_MAX_FILES).
    const oversizedSkill = makeProjectSkill({ id: SKILL_ID_1, slug: 'oversized-skill', filesMap: {} })
    const oversizedDir = join(skillsRoot(), 'oversized-skill')
    mkdirSync(oversizedDir, { recursive: true })
    writeFileSync(join(oversizedDir, 'SKILL.md'), makeSkillMd('Oversized', 'Oversized', 'body'), 'utf-8')
    for (let i = 0; i < PROJECT_SKILL_HARD_MAX_FILES + 1; i += 1) {
      writeFileSync(join(oversizedDir, `pad-${String(i).padStart(4, '0')}.txt`), 'x', 'utf-8')
    }
    seedKnownRecord('oversized-skill', SKILL_ID_1)
    let states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [oversizedSkill],
    })
    expect(states[0]!.localError).toContain(`maximum of ${PROJECT_SKILL_HARD_MAX_FILES} files`)
    expect(states[0]!.dirty).toBe(true)

    // Symlinked entry inside an otherwise synced copy.
    const linkedSkill = makeProjectSkill({ id: SKILL_ID_2, slug: 'linked-skill', filesMap: {} })
    const linkedDir = join(skillsRoot(), 'linked-skill')
    mkdirSync(linkedDir, { recursive: true })
    writeFileSync(join(linkedDir, 'SKILL.md'), makeSkillMd('Linked', 'Linked', 'body'), 'utf-8')
    symlinkSync('/etc/hosts', join(linkedDir, 'dangling.txt'))
    seedKnownRecord('linked-skill', SKILL_ID_2)
    states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [linkedSkill],
    })
    expect(states[0]!.localError).toContain('Symbolic links')
    expect(states[0]!.dirty).toBe(true)
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 制造的不可写/不可读在 root 下失效，本用例的失败语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-76e-1kb47pr8l）。
  it.skipIf(process.getuid?.() === 0)('evaluate on an unreadable projected directory reports the localError and counts as dirty', async () => {
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'unreadable-skill', filesMap: {} })
    const skillDir = join(skillsRoot(), 'unreadable-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), makeSkillMd('Unreadable', 'Unreadable', 'body'), 'utf-8')

    // A directory without a synced record has an unknown base version — that
    // error wins and submission would be refused.
    let states = await evaluateProjectSkillLocalStates({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      skills: [skill],
    })
    expect(states[0]!.localError)
      .toBe('Local copy base version unknown; discard local changes to restore the team version')
    expect(states[0]!.dirty).toBe(true)

    // Sync once so the record exists, then make a file unreadable: the read
    // error is reported and the copy counts as dirty.
    const md1 = makeSkillMd('Unreadable', 'Unreadable', 'body')
    const syncedSkill = makeProjectSkill({ id: SKILL_ID_1, slug: 'unreadable-skill', filesMap: { 'SKILL.md': md1 } })
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-u1'),
        skills: [syncedSkill],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'unreadable-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })
    writeFileSync(join(skillDir, 'blob.bin'), 'x'.repeat(16), 'utf-8')
    chmodSync(join(skillDir, 'blob.bin'), 0o000)
    try {
      states = await evaluateProjectSkillLocalStates({
        workspaceRootPath: workspaceRoot,
        projectId: PROJECT_ID,
        skills: [syncedSkill],
      })
      expect(states[0]!.localError).toContain('Unable to read')
      expect(states[0]!.dirty).toBe(true)
    } finally {
      chmodSync(join(skillDir, 'blob.bin'), 0o644)
    }
  })

  it('a projection state write failure degrades loadEnterpriseProjectSessionSkills to the on-disk projection', async () => {
    const md1 = makeSkillMd('Degrade Skill', 'Degrade', 'degrade v1')
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'degrade-skill', filesMap: { 'SKILL.md': md1 } })
    const spaceRoot = join(workspaceRoot, 'mock-space')
    mkdirSync(spaceRoot, { recursive: true })
    const spaceSkillDir = join(spaceRoot, 'space-degrade')
    mkdirSync(spaceSkillDir, { recursive: true })
    writeFileSync(join(spaceSkillDir, 'SKILL.md'), makeSkillMd('Space Degrade', 'Space degrade', 'space body'), 'utf-8')

    // Sync once with a writable state file so the projection exists on disk.
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-g1'),
        skills: [skill],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'degrade-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // Break state persistence: the state file path becomes a directory, so
    // every subsequent atomic write fails.
    rmSync(statePath())
    mkdirSync(statePath(), { recursive: true })

    const warnings: unknown[][] = []
    const merged = await loadEnterpriseProjectSessionSkills({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin: {
        async listProjectSkills() {
          return {
            contractVersion: 2,
            projectId: PROJECT_ID,
            pendingReviewCount: 0,
            revision: sha256Hex('rev-g2'),
            skills: [skill],
            enablements: [],
          }
        },
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'degrade-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
      loadSpaceSkills: async () => [{
        slug: 'space-degrade',
        metadata: { name: 'Space Degrade', description: 'Space degrade' },
        content: 'space body',
        path: spaceSkillDir,
        source: 'workspace',
      }],
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    })

    // The projected project skill and the space skill are both still served.
    expect(merged.map(s => s.slug).sort()).toEqual(['degrade-skill', 'space-degrade'])
    expect(merged.find(s => s.slug === 'degrade-skill')?.source).toBe('project')
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('loadProjectedProjectSkills falls back to server metadata for blank or over-limit local frontmatter', async () => {
    const md1 = makeSkillMd('Server Name', 'Server description', 'gate body')
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'gate-skill', name: 'Server Name', description: 'Server description', filesMap: { 'SKILL.md': md1 } })
    await syncProjectSkillsProjection({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      listResponse: {
        contractVersion: 2,
        projectId: PROJECT_ID,
        pendingReviewCount: 0,
        revision: sha256Hex('rev-m1'),
        skills: [skill],
        enablements: [],
      },
      admin: {
        async exportProjectSkill() {
          return { bytes: makeSkillZip({ 'gate-skill/SKILL.md': md1 }), checksum: null, etag: null }
        },
      } as unknown as ProjectSkillsAdmin,
    })

    // Over-limit local name (300 chars > 256) and blank description.
    writeFileSync(
      join(skillsRoot(), 'gate-skill', 'SKILL.md'),
      `---\nname: "${'x'.repeat(300)}"\ndescription: "   "\n---\n\ngate body\n`,
      'utf-8',
    )
    let loaded = loadProjectedProjectSkills({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_A,
      skills: [skill],
      enablements: [],
    })
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.metadata.name).toBe('Server Name')
    expect(loaded[0]!.metadata.description).toBe('Server description')

    // A valid local name still wins.
    writeFileSync(
      join(skillsRoot(), 'gate-skill', 'SKILL.md'),
      makeSkillMd('Local Winner', 'Local description', 'gate body'),
      'utf-8',
    )
    loaded = loadProjectedProjectSkills({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      accountId: ACCOUNT_A,
      skills: [skill],
      enablements: [],
    })
    expect(loaded[0]!.metadata.name).toBe('Local Winner')
    expect(loaded[0]!.metadata.description).toBe('Local description')
  })
})
