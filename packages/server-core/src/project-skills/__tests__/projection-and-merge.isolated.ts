import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type {
  ListProjectSkillsResponse,
  ProjectSkill,
  ProjectSkillEnablement,
} from '@polo-ai/shared/admin/project-skills-contract'
import type { LoadedSkill } from '@polo-ai/shared/skills'
import { projectSessionStoreRoot } from '@polo-ai/shared/sessions'
import type { ProjectSkillsAdmin } from '../admin-client'
import {
  createTurnScopedProjectSkillLoader,
  loadEnterpriseProjectSessionSkills,
  loadProjectedProjectSkills,
  mergeProjectAndSpaceSkills,
  projectSkillsProjectionRoot,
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
