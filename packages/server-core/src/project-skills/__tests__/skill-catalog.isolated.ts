import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import type { ListProjectSkillsResponse, ProjectSkill, ProjectSkillEnablement } from '@polo-ai/shared/admin/project-skills-contract'
import type { LoadedSkill } from '@polo-ai/shared/skills'
import type { ProjectSkillsAdmin } from '../admin-client'
import {
  loadEnterpriseProjectSessionSkills,
  loadEnterpriseProjectSkillCatalog,
  syncProjectSkillsProjection,
} from '../projection'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222'
const SPACE_ID = 'space-enterprise-1'
const PROJECT_ID = 'prj_22222222-2222-4222-8222-222222222222'
const SKILL_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SKILL_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = '2026-12-08T00:00:00.000Z'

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

describe('POO-293: loadEnterpriseProjectSkillCatalog', () => {
  let workspaceRoot: string
  let spaceRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-pskill-catalog-'))
    spaceRoot = join(workspaceRoot, 'mock-space')
    mkdirSync(spaceRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  function syncOnce(admin: ProjectSkillsAdmin, listResponse: ListProjectSkillsResponse): Promise<unknown> {
    return syncProjectSkillsProjection({ workspaceRootPath: workspaceRoot, projectId: PROJECT_ID, listResponse, admin })
  }

  it('resolves enabled project and space skills into callable and leaves unavailable empty', async () => {
    const md = makeSkillMd('Release Checklist', 'Checks releases', 'release body')
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'release-checklist', name: 'Release Checklist', filesMap: { 'SKILL.md': md } })
    const spaceSkill = makeSpaceSkill('space-keep', 'subj-space-keep', 'art-space-keep', spaceRoot)

    const admin = {
      async listProjectSkills() {
        return {
          contractVersion: 2,
          projectId: PROJECT_ID,
          pendingReviewCount: 0,
          revision: sha256Hex('rev-catalog-1'),
          skills: [skill],
          enablements: [],
        } satisfies ListProjectSkillsResponse
      },
      async exportProjectSkill() {
        return { bytes: makeSkillZip({ 'release-checklist/SKILL.md': md }), checksum: null, etag: null }
      },
    } as unknown as ProjectSkillsAdmin
    await syncOnce(admin, {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-catalog-1'),
      skills: [skill],
      enablements: [],
    })

    const catalog = await loadEnterpriseProjectSkillCatalog({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [spaceSkill],
    })

    expect(catalog.callable.map(s => s.slug).sort()).toEqual(['canonical-subj-spa', 'release-checklist'])
    expect(catalog.callable.find(s => s.slug === 'release-checklist')?.metadata.name).toBe('Release Checklist')
    expect(catalog.unavailable).toEqual([])
    expect(catalog.projectListUnavailable).toBe(false)
  })

  it('reports skills disabled by the current account as unavailable and excludes them from callable', async () => {
    const enabledMd = makeSkillMd('Enabled Skill', 'On', 'on body')
    const disabledProjMd = makeSkillMd('Disabled Project Skill', 'Off for me', 'off body')
    const enabledSkill = makeProjectSkill({ id: SKILL_ID_1, slug: 'enabled-skill', name: 'Enabled Skill', filesMap: { 'SKILL.md': enabledMd } })
    const disabledSkill = makeProjectSkill({ id: SKILL_ID_2, slug: 'disabled-by-me', name: 'Disabled Project Skill', filesMap: { 'SKILL.md': disabledProjMd } })
    const spaceDisabled = makeSpaceSkill('space-off', 'subj-off-1', 'art-off-1', spaceRoot)
    const spaceOther = makeSpaceSkill('space-other-off', 'subj-off-2', 'art-off-2', spaceRoot)

    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-catalog-2'),
      skills: [enabledSkill, disabledSkill],
      enablements: [
        { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'project', skillRefId: SKILL_ID_2, enabled: false, updatedAt: NOW },
        { accountId: ACCOUNT_B, projectId: PROJECT_ID, skillRefKind: 'project', skillRefId: SKILL_ID_1, enabled: false, updatedAt: NOW },
        // spaceDisabled disabled via subjectId; spaceOther via canonicalInstallation.slug.
        { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'space', skillRefId: 'subj-off-1', enabled: false, updatedAt: NOW },
        { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'space', skillRefId: 'space-other-off', enabled: false, updatedAt: NOW },
      ],
    }

    const admin = {
      async listProjectSkills() {
        return listResponse
      },
      async exportProjectSkill(_projectId: string, skillId: string) {
        return {
          bytes: makeSkillZip(skillId === SKILL_ID_1
            ? { 'enabled-skill/SKILL.md': enabledMd }
            : { 'disabled-by-me/SKILL.md': disabledProjMd }),
          checksum: null,
          etag: null,
        }
      },
    } as unknown as ProjectSkillsAdmin
    await syncOnce(admin, listResponse)

    const catalog = await loadEnterpriseProjectSkillCatalog({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [spaceDisabled, spaceOther],
      logger: { warn: () => {} },
    })

    expect(catalog.callable.map(s => s.slug)).toEqual(['enabled-skill'])
    const off = catalog.unavailable.map(u => `${u.source}:${u.slug}:${u.name}`)
    expect(off).toContain(`project:disabled-by-me:Disabled Project Skill`)
    expect(off).toContain(`space:canonical-subj-off:Space space-off`)
    expect(off).toContain(`space:canonical-subj-off:Space space-other-off`)
    // The other account's disablement of enabled-skill must not leak in.
    expect(off.filter(u => u.startsWith('project:enabled-skill'))).toEqual([])
    for (const entry of catalog.unavailable) {
      expect(entry.state).toBe('disabled')
    }
  })

  it('does not report a space skill as unavailable when it is merely shadowed by a same-slug project skill', async () => {
    const sharedMd = makeSkillMd('Project Review', 'Project override', 'project body')
    const projectSkill = makeProjectSkill({ id: SKILL_ID_1, slug: 'code-review', name: 'Project Review', filesMap: { 'SKILL.md': sharedMd } })
    const spaceColliding = makeSpaceSkill('code-review', 'subj-collide', 'art-collide', spaceRoot)

    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-catalog-3'),
      skills: [projectSkill],
      enablements: [],
    }

    const admin = {
      async listProjectSkills() {
        return listResponse
      },
      async exportProjectSkill() {
        return { bytes: makeSkillZip({ 'SKILL.md': sharedMd }), checksum: null, etag: null }
      },
    } as unknown as ProjectSkillsAdmin
    await syncOnce(admin, listResponse)

    const catalog = await loadEnterpriseProjectSkillCatalog({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [spaceColliding],
    })

    expect(catalog.callable).toHaveLength(1)
    expect(catalog.callable[0]!.slug).toBe('code-review')
    expect(catalog.callable[0]!.source).toBe('project')
    expect(catalog.unavailable).toEqual([])
  })

  it('degrades to space skills with empty unavailable when the list endpoint fails, and flags projectListUnavailable', async () => {
    const spaceSkill = makeSpaceSkill('space-keep', 'subj-space-keep', 'art-space-keep', spaceRoot)
    const admin = {
      async listProjectSkills() {
        throw new Error('admin unavailable')
      },
    } as unknown as ProjectSkillsAdmin

    const catalog = await loadEnterpriseProjectSkillCatalog({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [spaceSkill],
      logger: { warn: () => {} },
    })

    expect(catalog.callable.map(s => s.slug)).toEqual([spaceSkill.slug])
    expect(catalog.unavailable).toEqual([])
    // POO-293 patch A3 (review P1-2): the degraded catalog must be
    // distinguishable from a real "nothing named is unavailable" result —
    // mention resolution skips judging entirely when this flag is set,
    // because its `not_found` verdicts would otherwise be snapshotted onto
    // the user message permanently.
    expect(catalog.projectListUnavailable).toBe(true)
  })

  it('flags projectListUnavailable on the notModified branch too — space skills stay callable (patch A4 P3)', async () => {
    const spaceSkill = makeSpaceSkill('space-keep', 'subj-space-keep', 'art-space-keep', spaceRoot)
    // A conditional request (revision/etag sent) answered 304: the response
    // carries NO skill list, so the catalog degrades to space skills exactly
    // like a failed list — and must be marked the same way, or a real project
    // skill would be judged not_found from this degraded view.
    const admin = {
      async listProjectSkills() {
        return { notModified: true as const, revision: sha256Hex('rev-catalog-notmodified') }
      },
    } as unknown as ProjectSkillsAdmin

    const catalog = await loadEnterpriseProjectSkillCatalog({
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [spaceSkill],
    })

    expect(catalog.callable.map(s => s.slug)).toEqual([spaceSkill.slug])
    expect(catalog.unavailable).toEqual([])
    expect(catalog.projectListUnavailable).toBe(true)
  })

  it('loadEnterpriseProjectSessionSkills keeps returning exactly the catalog callable list', async () => {
    const md = makeSkillMd('Only Skill', 'Only', 'only body')
    const skill = makeProjectSkill({ id: SKILL_ID_1, slug: 'only-skill', name: 'Only Skill', filesMap: { 'SKILL.md': md } })
    const disabled = makeProjectSkill({ id: SKILL_ID_2, slug: 'off-skill', name: 'Off Skill', filesMap: { 'SKILL.md': makeSkillMd('Off', 'Off', 'off body') } })

    const listResponse: ListProjectSkillsResponse = {
      contractVersion: 2,
      projectId: PROJECT_ID,
      pendingReviewCount: 0,
      revision: sha256Hex('rev-catalog-4'),
      skills: [skill, disabled],
      enablements: [
        { accountId: ACCOUNT_A, projectId: PROJECT_ID, skillRefKind: 'project', skillRefId: SKILL_ID_2, enabled: false, updatedAt: NOW },
      ],
    }
    const admin = {
      async listProjectSkills() {
        return listResponse
      },
      async exportProjectSkill(_projectId: string, skillId: string) {
        return {
          bytes: makeSkillZip(skillId === SKILL_ID_1
            ? { 'only-skill/SKILL.md': md }
            : { 'off-skill/SKILL.md': makeSkillMd('Off', 'Off', 'off body') }),
          checksum: null,
          etag: null,
        }
      },
    } as unknown as ProjectSkillsAdmin
    await syncOnce(admin, listResponse)

    const input = {
      workspaceRootPath: workspaceRoot,
      projectId: PROJECT_ID,
      scope: { accountId: ACCOUNT_A, productSpaceId: SPACE_ID, fenceGeneration: 1 },
      admin,
      loadSpaceSkills: async () => [] as LoadedSkill[],
    }
    const [merged, catalog] = await Promise.all([
      loadEnterpriseProjectSessionSkills(input),
      loadEnterpriseProjectSkillCatalog(input),
    ])
    expect(merged.map(s => s.slug)).toEqual(catalog.callable.map(s => s.slug))
    expect(catalog.unavailable.map(u => u.slug)).toEqual(['off-skill'])
    expect(catalog.projectListUnavailable).toBe(false)
  })
})
