import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import {
  PROJECT_SKILL_SLUG_PATTERN,
  type ListProjectSkillsResponse,
  type ProjectSkill,
  type ProjectSkillEnablement,
} from '@polo-ai/shared/admin/project-skills-contract'
import { PROJECT_SKILL_PROJECT_ID_PATTERN } from '@polo-ai/shared/protocol'
import { extractAndValidateProjectSkillArchive } from '@polo-ai/shared/creator-skills'
import { projectSessionStoreRoot } from '@polo-ai/shared/sessions'
import { loadSkill, type LoadedSkill } from '@polo-ai/shared/skills'
import { loadCallableCanonicalSkills, type CanonicalSkillScope } from '../runtime/canonical-skills'
import { resolveProjectSkillsAdmin, type ProjectSkillsAdmin } from './admin-client'

/**
 * POO-253 Part 1 & Part 2 — Project Skills local projection & merged session loading.
 *
 * Local projection invariant:
 * - Lives at `{projectSessionStoreRoot(workspaceRootPath, projectId)}/skills/<slug>/`.
 * - Read-only to the agent; ONLY this synchronizer writes/removes entries inside it.
 * - Synced incrementally from `listProjectSkills` revision + per-skill checksum:
 *   new or changed skills are downloaded via `exportProjectSkill` ZIP, validated
 *   and unpacked through the shared creator-skills archive pipeline, and swapped
 *   atomically into `skills/<slug>/`. Removed skills are deleted from disk.
 *
 * Enterprise project session merging invariant:
 * - Combines the current account's ENABLED subset across three tiers:
 *   1. Project skills (from local projection; enablement from `listProjectSkills`
 *      `skillRefKind === 'project'`, default enabled when no row exists).
 *   2. Space skills (existing `loadCallableCanonicalSkills` path, filtered by the
 *      current account's `skillRefKind === 'space'` override rows in this project).
 *   3. Bundled skills (handled by `base-agent.ts` `loadBundledSkills`; shadowed
 *      when an enabled project skill has the same slug).
 * - Same-slug precedence: project skill wins over space skill and bundled skill.
 * - Single-turn cache boundary: fresh `listProjectSkills` per turn, cached only
 *   within the same `turnId` and evicted on `finish(turnId)`.
 */

const PROJECTION_STATE_FILE = '.project-skills-projection.json'

interface ProjectionSkillRecord {
  id: string
  slug: string
  checksum: string
  updatedAt: string
}

interface ProjectSkillsProjectionState {
  contractVersion: 1
  projectId: string
  revision: string | null
  skills: Record<string, ProjectionSkillRecord>
}

export interface ProjectSkillsProjectionSyncResult {
  projectionRoot: string
  revision: string | null
  skipped: boolean
  added: string[]
  updated: string[]
  removed: string[]
  failed: Array<{ slug: string; skillId: string; reason: string }>
}

/** Root directory for projected project skills: `{storeRoot}/skills`. */
export function projectSkillsProjectionRoot(workspaceRootPath: string, projectId: string): string {
  if (typeof projectId !== 'string' || !PROJECT_SKILL_PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(`Invalid projectId for project skills projection: ${String(projectId)}`)
  }
  const storeRoot = projectSessionStoreRoot(workspaceRootPath, projectId)
  const expectedParent = resolve(workspaceRootPath, 'project-sessions')
  const parentWithSep = expectedParent.endsWith(sep) ? expectedParent : `${expectedParent}${sep}`
  const resolvedStore = resolve(storeRoot)
  if (!resolvedStore.startsWith(parentWithSep) || dirname(resolvedStore) !== expectedParent) {
    throw new Error(`Project skills store root escaped workspace project-sessions: ${projectId}`)
  }
  return join(storeRoot, 'skills')
}

function projectionStatePath(workspaceRootPath: string, projectId: string): string {
  return join(projectSessionStoreRoot(workspaceRootPath, projectId), PROJECTION_STATE_FILE)
}

function isValidSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= 64 && PROJECT_SKILL_SLUG_PATTERN.test(slug)
}

async function readProjectionState(
  workspaceRootPath: string,
  projectId: string,
): Promise<ProjectSkillsProjectionState | null> {
  const path = projectionStatePath(workspaceRootPath, projectId)
  try {
    const raw = await readFile(path, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<ProjectSkillsProjectionState>
    if (
      parsed.contractVersion !== 1
      || parsed.projectId !== projectId
      || typeof parsed.skills !== 'object'
      || parsed.skills === null
    ) {
      return null
    }
    return {
      contractVersion: 1,
      projectId,
      revision: typeof parsed.revision === 'string' ? parsed.revision : null,
      skills: parsed.skills,
    }
  } catch {
    return null
  }
}

async function writeProjectionStateAtomic(
  workspaceRootPath: string,
  projectId: string,
  state: ProjectSkillsProjectionState,
): Promise<void> {
  const storeRoot = projectSessionStoreRoot(workspaceRootPath, projectId)
  await mkdir(storeRoot, { recursive: true, mode: 0o755 })
  const target = projectionStatePath(workspaceRootPath, projectId)
  const temp = join(storeRoot, `.project-skills-projection.${randomUUID()}.tmp`)
  await writeFile(temp, JSON.stringify(state, null, 2), { encoding: 'utf-8', mode: 0o644 })
  await rename(temp, target)
}

function verifyExtractedManifest(
  skill: ProjectSkill,
  extractedFiles: readonly { path: string; sizeBytes: number; sha256: string }[],
): boolean {
  if (skill.files.length === 0) return true
  if (skill.files.length !== extractedFiles.length) return false
  const byPath = new Map(extractedFiles.map(f => [f.path, f]))
  for (const expected of skill.files) {
    const actual = byPath.get(expected.path)
    if (!actual) return false
    if (actual.sizeBytes !== expected.sizeBytes || actual.sha256 !== expected.sha256) {
      return false
    }
  }
  return true
}

/** Per-project serializer so concurrent turns / UI actions never race on disk. */
const syncQueues = new Map<string, Promise<unknown>>()

function enqueueProjectSync<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = syncQueues.get(key) ?? Promise.resolve()
  const next = prev.then(work, work)
  const settled = next.then(() => undefined, () => undefined)
  syncQueues.set(key, settled)
  void settled.finally(() => {
    if (syncQueues.get(key) === settled) {
      syncQueues.delete(key)
    }
  })
  return next
}

/**
 * Incrementally synchronizes `{projectSessionStoreRoot}/skills/<slug>/` with
 * the authoritative `listResponse` from `listProjectSkills`.
 */
export function syncProjectSkillsProjection(input: {
  workspaceRootPath: string
  projectId: string
  listResponse: ListProjectSkillsResponse
  admin?: ProjectSkillsAdmin
}): Promise<ProjectSkillsProjectionSyncResult> {
  const key = `${resolve(input.workspaceRootPath)}\0${input.projectId}`
  return enqueueProjectSync(key, () => runProjectSkillsProjectionSync(input))
}

async function runProjectSkillsProjectionSync(input: {
  workspaceRootPath: string
  projectId: string
  listResponse: ListProjectSkillsResponse
  admin?: ProjectSkillsAdmin
}): Promise<ProjectSkillsProjectionSyncResult> {
  const { workspaceRootPath, projectId, listResponse } = input
  const admin = input.admin ?? resolveProjectSkillsAdmin()
  const storeRoot = projectSessionStoreRoot(workspaceRootPath, projectId)
  const skillsRoot = projectSkillsProjectionRoot(workspaceRootPath, projectId)

  const prevState = await readProjectionState(workspaceRootPath, projectId)
  const desiredBySlug = new Map<string, ProjectSkill>()
  for (const skill of listResponse.skills) {
    if (!isValidSlug(skill.slug)) continue
    desiredBySlug.set(skill.slug, skill)
  }

  let existingSlugs: string[] = []
  if (existsSync(skillsRoot)) {
    const entries = await readdir(skillsRoot, { withFileTypes: true }).catch(() => [])
    existingSlugs = entries.map(e => e.name)
  }

  // Fast path: revision matches, every expected skill has matching checksum and
  // SKILL.md on disk, and no orphaned entries exist in `skills/`.
  const hasOrphans = existingSlugs.some(name => !desiredBySlug.has(name))
  if (
    prevState
    && prevState.revision === listResponse.revision
    && !hasOrphans
    && [...desiredBySlug.values()].every(skill => {
      const recorded = prevState.skills[skill.slug]
      return (
        recorded !== undefined
        && recorded.id === skill.id
        && recorded.checksum === skill.checksum
        && existsSync(join(skillsRoot, skill.slug, 'SKILL.md'))
      )
    })
  ) {
    return {
      projectionRoot: skillsRoot,
      revision: listResponse.revision,
      skipped: true,
      added: [],
      updated: [],
      removed: [],
      failed: [],
    }
  }

  await mkdir(skillsRoot, { recursive: true, mode: 0o755 })

  const added: string[] = []
  const updated: string[] = []
  const removed: string[] = []
  const failed: Array<{ slug: string; skillId: string; reason: string }> = []
  const nextSkills: Record<string, ProjectionSkillRecord> = {}

  // 1. Remove deleted or orphaned skill directories.
  const resolvedSkillsRoot = resolve(skillsRoot)
  const skillsRootWithSep = resolvedSkillsRoot.endsWith(sep) ? resolvedSkillsRoot : `${resolvedSkillsRoot}${sep}`
  const safeExistingSlugs = new Set(
    existingSlugs.filter(name => name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')),
  )
  const removalCandidates = new Set<string>([
    ...safeExistingSlugs,
    ...Object.keys(prevState?.skills ?? {}).filter(isValidSlug),
  ])
  for (const slug of removalCandidates) {
    if (!desiredBySlug.has(slug)) {
      if (!isValidSlug(slug) && !safeExistingSlugs.has(slug)) continue
      const target = resolve(resolvedSkillsRoot, slug)
      if (
        target === resolvedSkillsRoot
        || !target.startsWith(skillsRootWithSep)
        || dirname(target) !== resolvedSkillsRoot
      ) {
        continue
      }
      await rm(target, { recursive: true, force: true })
      removed.push(slug)
    }
  }

  // 2. Sync added / updated / missing-on-disk skills.
  for (const skill of desiredBySlug.values()) {
    const prev = prevState?.skills[skill.slug]
    const targetDir = join(skillsRoot, skill.slug)
    const upToDate =
      prev !== undefined
      && prev.id === skill.id
      && prev.checksum === skill.checksum
      && existsSync(join(targetDir, 'SKILL.md'))

    if (upToDate) {
      nextSkills[skill.slug] = prev
      continue
    }

    const stageDir = join(storeRoot, `.project-skills-stage-${randomUUID()}`)
    const backupDir = join(storeRoot, `.project-skills-old-${randomUUID()}`)
    try {
      const exported = await admin.exportProjectSkill(projectId, skill.id)
      if ('notModified' in exported) {
        throw new Error('Unexpected 304 Not Modified without conditional request')
      }
      const extracted = await extractAndValidateProjectSkillArchive({
        archiveBytes: exported.bytes,
        slug: skill.slug,
        destinationDir: stageDir,
      })
      if (!verifyExtractedManifest(skill, extracted.files)) {
        throw new Error(`Extracted files did not match skill manifest for '${skill.slug}'`)
      }

      const hadExisting = existsSync(targetDir)
      if (hadExisting) {
        await rename(targetDir, backupDir)
      }
      try {
        await rename(stageDir, targetDir)
      } catch (swapError) {
        // Restore prior directory if final rename failed.
        if (hadExisting && existsSync(backupDir) && !existsSync(targetDir)) {
          await rename(backupDir, targetDir).catch(() => {})
        }
        throw swapError
      }
      if (hadExisting) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {})
      }

      nextSkills[skill.slug] = {
        id: skill.id,
        slug: skill.slug,
        checksum: skill.checksum,
        updatedAt: skill.updatedAt,
      }
      if (prev) updated.push(skill.slug)
      else added.push(skill.slug)
    } catch (error) {
      failed.push({
        slug: skill.slug,
        skillId: skill.id,
        reason: error instanceof Error ? error.message : String(error),
      })
      // Keep prior healthy record if still intact on disk so we don't lose state,
      // while setting revision=null below so the next sync retries this skill.
      if (prev && existsSync(join(targetDir, 'SKILL.md'))) {
        nextSkills[skill.slug] = prev
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const nextRevision = failed.length === 0 ? listResponse.revision : null
  await writeProjectionStateAtomic(workspaceRootPath, projectId, {
    contractVersion: 1,
    projectId,
    revision: nextRevision,
    skills: nextSkills,
  })

  return {
    projectionRoot: skillsRoot,
    revision: nextRevision,
    skipped: false,
    added,
    updated,
    removed,
    failed,
  }
}

/**
 * Loads the current account's ENABLED project skills from the local projection
 * directory (`{projectSessionStoreRoot}/skills/<slug>/`).
 * Project skills default to enabled unless an explicit `enabled: false` row
 * exists for this account + project.
 */
export function loadProjectedProjectSkills(input: {
  workspaceRootPath: string
  projectId: string
  accountId: string
  skills: readonly ProjectSkill[]
  enablements: readonly ProjectSkillEnablement[]
}): LoadedSkill[] {
  const { workspaceRootPath, projectId, accountId, skills, enablements } = input
  const storeRoot = projectSessionStoreRoot(workspaceRootPath, projectId)
  const skillsRoot = projectSkillsProjectionRoot(workspaceRootPath, projectId)

  const projectEnablementByRefId = new Map<string, boolean>()
  for (const row of enablements) {
    if (row.accountId !== accountId || row.projectId !== projectId) continue
    if (row.skillRefKind !== 'project') continue
    projectEnablementByRefId.set(row.skillRefId, row.enabled)
  }

  const loaded: LoadedSkill[] = []
  for (const skill of skills) {
    if (!isValidSlug(skill.slug)) continue
    const enabled =
      projectEnablementByRefId.get(skill.id)
      ?? projectEnablementByRefId.get(skill.slug)
      ?? true
    if (!enabled) continue

    const skillDir = join(skillsRoot, skill.slug)
    const skillMdPath = join(skillDir, 'SKILL.md')
    if (!existsSync(skillMdPath)) continue

    const parsed = loadSkill(storeRoot, skill.slug)
    if (parsed) {
      loaded.push({
        ...parsed,
        slug: skill.slug,
        source: 'project',
        metadata: {
          ...parsed.metadata,
          name: skill.name || parsed.metadata.name,
          description: skill.description || parsed.metadata.description,
          ...(skill.icon ? { icon: skill.icon } : {}),
        },
        projectSkill: {
          id: skill.id,
          projectId,
          checksum: skill.checksum,
        },
      })
      continue
    }

    // Fallback when SKILL.md lacks YAML frontmatter name/description: the
    // authoritative ProjectSkill record provides display metadata while the
    // projected SKILL.md supplies the instruction body.
    try {
      const rawContent = readFileSync(skillMdPath, 'utf-8')
      loaded.push({
        slug: skill.slug,
        metadata: {
          name: skill.name,
          description: skill.description,
          ...(skill.icon ? { icon: skill.icon } : {}),
        },
        content: rawContent,
        path: skillDir,
        source: 'project',
        projectSkill: {
          id: skill.id,
          projectId,
          checksum: skill.checksum,
        },
      })
    } catch {
      // Unreadable projected SKILL.md — skip rather than fail the turn.
    }
  }

  return loaded
}

function isSpaceSkillEnabledForAccount(
  skill: LoadedSkill,
  spaceEnablementByRefId: ReadonlyMap<string, boolean>,
): boolean {
  const candidates = [
    skill.canonicalInstallation?.canonicalSource.subjectId,
    skill.canonicalInstallation?.artifactId,
    skill.canonicalInstallation?.slug,
    skill.slug,
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    const override = spaceEnablementByRefId.get(candidate)
    if (override !== undefined) return override
  }
  return true
}

/**
 * Merges enabled project skills and enabled space skills for an enterprise
 * project session:
 * - Applies the current account's personal override rows (`skillRefKind === 'space'`)
 *   to filter out disabled space skills.
 * - Enforces same-slug precedence: an enabled project skill shadows any space
 *   skill whose slug (or `canonicalInstallation.slug`) matches.
 */
export function mergeProjectAndSpaceSkills(input: {
  projectSkills: readonly LoadedSkill[]
  spaceSkills: readonly LoadedSkill[]
  enablements: readonly ProjectSkillEnablement[]
  accountId: string
  projectId: string
}): LoadedSkill[] {
  const { projectSkills, spaceSkills, enablements, accountId, projectId } = input

  const spaceEnablementByRefId = new Map<string, boolean>()
  for (const row of enablements) {
    if (row.accountId !== accountId || row.projectId !== projectId) continue
    if (row.skillRefKind !== 'space') continue
    spaceEnablementByRefId.set(row.skillRefId, row.enabled)
  }

  const projectSlugs = new Set<string>(projectSkills.map(s => s.slug))
  const filteredSpaceSkills = spaceSkills.filter(skill => {
    if (!isSpaceSkillEnabledForAccount(skill, spaceEnablementByRefId)) {
      return false
    }
    const effectiveSlug = skill.canonicalInstallation?.slug ?? skill.slug
    if (projectSlugs.has(skill.slug) || projectSlugs.has(effectiveSlug)) {
      return false
    }
    return true
  })

  return [...projectSkills, ...filteredSpaceSkills]
}

/**
 * Loads the merged enabled skills (project + space) for one enterprise project
 * session turn:
 * 1. Freshly fetches `listProjectSkills(projectId)` (never reuses cross-turn
 *    stale enablement state).
 * 2. Incrementally syncs the local projection directory `skills/<slug>/`.
 * 3. Reads enabled project skills + loads space skills via `loadCallableCanonicalSkills`.
 * 4. Merges with personal space overrides and same-slug project precedence.
 *
 * Fail-safe degradation: if `listProjectSkills` is unavailable, project skills
 * degrade to empty (`[]`) without serving stale enablement, while space skills
 * remain available through the existing canonical loader.
 */
export async function loadEnterpriseProjectSessionSkills(input: {
  workspaceRootPath: string
  projectId: string
  scope: CanonicalSkillScope
  admin?: ProjectSkillsAdmin
  loadSpaceSkills?: (workspaceRoot: string, scope: CanonicalSkillScope) => Promise<LoadedSkill[]>
  logger?: { warn: (...args: unknown[]) => void }
}): Promise<LoadedSkill[]> {
  const { workspaceRootPath, projectId, scope } = input
  const admin = input.admin ?? resolveProjectSkillsAdmin()
  const loadSpace = input.loadSpaceSkills ?? loadCallableCanonicalSkills

  const [listResult, spaceSkills] = await Promise.all([
    admin.listProjectSkills(projectId).catch((error) => {
      input.logger?.warn?.(
        `[project-skills] listProjectSkills failed for project ${projectId}; continuing with space skills only:`,
        error instanceof Error ? error.message : String(error),
      )
      return null
    }),
    loadSpace(workspaceRootPath, scope),
  ])

  if (!listResult || 'notModified' in listResult) {
    return spaceSkills
  }

  await syncProjectSkillsProjection({
    workspaceRootPath,
    projectId,
    listResponse: listResult,
    admin,
  })

  const projectSkills = loadProjectedProjectSkills({
    workspaceRootPath,
    projectId,
    accountId: scope.accountId,
    skills: listResult.skills,
    enablements: listResult.enablements,
  })

  return mergeProjectAndSpaceSkills({
    projectSkills,
    spaceSkills,
    enablements: listResult.enablements,
    accountId: scope.accountId,
    projectId,
  })
}

/**
 * Single-turn cache boundary for `canonicalSkills.load(turnId)`.
 * Guarantees at most one remote list/sync pass per turn while always fetching
 * fresh state on the next turn (and cleaning up on `finish(turnId)`).
 */
export function createTurnScopedProjectSkillLoader() {
  const inFlightByTurn = new Map<string, Promise<LoadedSkill[]>>()

  return {
    load(
      turnId: string | undefined,
      loader: () => Promise<LoadedSkill[]>,
    ): Promise<LoadedSkill[]> {
      if (!turnId) return loader()
      const existing = inFlightByTurn.get(turnId)
      if (existing) return existing
      const promise = loader().catch((error) => {
        // Don't pin a rejected promise for the rest of the turn.
        if (inFlightByTurn.get(turnId) === promise) {
          inFlightByTurn.delete(turnId)
        }
        throw error
      })
      inFlightByTurn.set(turnId, promise)
      return promise
    },
    clearTurn(turnId: string): void {
      inFlightByTurn.delete(turnId)
    },
    clearAll(): void {
      inFlightByTurn.clear()
    },
  }
}
