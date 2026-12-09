import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import {
  PROJECT_SKILL_DESCRIPTION_MAX_CHARS,
  PROJECT_SKILL_ICON_MAX_CHARS,
  PROJECT_SKILL_NAME_MAX_CHARS,
  PROJECT_SKILL_SLUG_PATTERN,
  type ListProjectSkillProposalsResponse,
  type ListProjectSkillsResponse,
  type ProjectSkill,
  type ProjectSkillEnablement,
} from '@polo-ai/shared/admin/project-skills-contract'
import {
  PROJECT_SKILL_PROJECT_ID_PATTERN,
  type ProjectSkillLocalState,
  type ProjectSkillLocalStateErrorCode,
  type ProjectSkillPendingLocalProposal,
} from '@polo-ai/shared/protocol'
import {
  extractAndValidateProjectSkillArchive,
  HARD_PROJECT_SKILL_ARCHIVE_POLICY,
} from '@polo-ai/shared/creator-skills'
import { projectSessionStoreRoot } from '@polo-ai/shared/sessions'
import { loadSkill, type LoadedSkill } from '@polo-ai/shared/skills'
import { loadCallableCanonicalSkills, type CanonicalSkillScope } from '../runtime/canonical-skills'
import { resolveProjectSkillsAdmin, type ProjectSkillsAdmin } from './admin-client'
import { computeProjectSkillDirHash } from './local-copy'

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

/**
 * POO-253 v2: one record per projected skill.
 * - `version` — the server version this record/directory reflects (`0` when
 *   unknown/legacy, which forces one re-sync).
 * - `cleanHash` — `computeProjectSkillDirHash` of the directory right after
 *   the last successful sync (`null` = never verified / needs re-sync).
 * - `local` — present while the copy is PROTECTED from sync overwrites:
 *   either locally dirty or carrying a pending change proposal.
 */
interface ProjectionSkillRecord {
  id: string
  slug: string
  checksum: string
  updatedAt: string
  version: number
  cleanHash: string | null
  /** Set by "discard" while the server copy still has to be re-downloaded; cleared on success. */
  forceResync?: boolean
  local?: {
    baseVersion: number
    serverAhead?: boolean
    pending?: {
      proposalId: string
      note: string
      submittedAt: string
      submittedHash: string
      /** Account that submitted the proposal; a different signed-in account drops the pending record. */
      submittedByAccountId?: string
    }
  }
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

/**
 * Normalizes one on-disk skill record. Records written before the v2 local
 * copy model lack `version`/`cleanHash`; they normalize to `version: 0` /
 * `cleanHash: null`, which the synchronizer treats as "re-sync once".
 */
function normalizeProjectionSkillRecord(raw: unknown, fallbackSlug: string): ProjectionSkillRecord | null {
  if (typeof raw !== 'object' || raw === null) return null
  const rawRecord = raw as Record<string, unknown>
  if (typeof rawRecord.id !== 'string' || rawRecord.id.length === 0) return null
  const localRaw = typeof rawRecord.local === 'object' && rawRecord.local !== null
    ? rawRecord.local as Record<string, unknown>
    : null
  let local: ProjectionSkillRecord['local'] | undefined
  if (localRaw && typeof localRaw.baseVersion === 'number' && localRaw.baseVersion >= 1) {
    const pendingRaw = typeof localRaw.pending === 'object' && localRaw.pending !== null
      ? localRaw.pending as Record<string, unknown>
      : null
    let pending: NonNullable<NonNullable<ProjectionSkillRecord['local']>['pending']> | undefined
    if (
      pendingRaw
      && typeof pendingRaw.proposalId === 'string' && pendingRaw.proposalId.length > 0
      && typeof pendingRaw.note === 'string' && typeof pendingRaw.submittedAt === 'string'
      && typeof pendingRaw.submittedHash === 'string' && pendingRaw.submittedHash.length > 0
    ) {
      pending = {
        proposalId: pendingRaw.proposalId,
        note: pendingRaw.note,
        submittedAt: pendingRaw.submittedAt,
        submittedHash: pendingRaw.submittedHash,
        ...(typeof pendingRaw.submittedByAccountId === 'string' && pendingRaw.submittedByAccountId.length > 0
          ? { submittedByAccountId: pendingRaw.submittedByAccountId }
          : {}),
      }
    }
    local = {
      baseVersion: localRaw.baseVersion,
      ...(localRaw.serverAhead === true ? { serverAhead: true as const } : {}),
      ...(pending ? { pending } : {}),
    }
  }
  return {
    id: rawRecord.id,
    slug: typeof rawRecord.slug === 'string' ? rawRecord.slug : fallbackSlug,
    checksum: typeof rawRecord.checksum === 'string' ? rawRecord.checksum : '',
    updatedAt: typeof rawRecord.updatedAt === 'string' ? rawRecord.updatedAt : '',
    version: typeof rawRecord.version === 'number' && rawRecord.version >= 1 ? rawRecord.version : 0,
    cleanHash: typeof rawRecord.cleanHash === 'string' && rawRecord.cleanHash.length > 0 ? rawRecord.cleanHash : null,
    ...(rawRecord.forceResync === true ? { forceResync: true as const } : {}),
    ...(local ? { local } : {}),
  }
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
    const skills: Record<string, ProjectionSkillRecord> = {}
    for (const [slug, rawRecord] of Object.entries(parsed.skills)) {
      const record = normalizeProjectionSkillRecord(rawRecord, slug)
      if (record && isValidSlug(record.slug)) skills[record.slug] = record
    }
    return {
      contractVersion: 1,
      projectId,
      revision: typeof parsed.revision === 'string' ? parsed.revision : null,
      skills,
    }
  } catch {
    return null
  }
}

type ProjectionStateWriter = (
  workspaceRootPath: string,
  projectId: string,
  state: ProjectSkillsProjectionState,
) => Promise<void>

let projectionStateWriterOverride: ProjectionStateWriter | null = null

export function setProjectionStateWriterForTests(writer: ProjectionStateWriter | null): void {
  projectionStateWriterOverride = writer
}

async function writeProjectionStateAtomic(
  workspaceRootPath: string,
  projectId: string,
  state: ProjectSkillsProjectionState,
): Promise<void> {
  if (projectionStateWriterOverride) {
    await projectionStateWriterOverride(workspaceRootPath, projectId, state)
    return
  }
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
 * POO-253 v2 reconciliation: runs at the START of a sync, only when some
 * record carries a `local.pending` proposal. Looks the proposal up in
 * `listProjectSkillProposals().mine`:
 * - adopted   → record reflects the resulting version, `cleanHash` becomes the
 *   submitted content hash (the directory IS the adopted content), `local` cleared;
 * - rejected  → `local.pending` dropped (dirty detection returns to comparing
 *   against `cleanHash`), `baseVersion` kept;
 * - pending   → untouched;
 * - not found / submitted by a DIFFERENT account → `local` dropped entirely so
 *   the synchronizer owns the copy again (the pending proposal was never this
 *   account's, e.g. after an account switch on this machine).
 * Returns the (possibly mutated) state plus whether it must be persisted.
 * Best-effort: a failed proposals read leaves the state unchanged.
 * Reads are de-duplicated through a short per-project TTL so consecutive turns
 * with a pending proposal do not add an admin request per turn; callers must
 * invalidate the cache when a proposal is submitted or decided locally.
 */
const PROPOSALS_RECONCILE_TTL_MS = 30_000
const proposalsReconcileCache = new Map<string, { at: number; proposals: ListProjectSkillProposalsResponse }>()

function proposalsReconcileCacheKey(projectId: string, accountId?: string): string {
  return `${projectId}\0${accountId ?? ''}`
}

export function invalidateProjectSkillProposalsReconciliationCache(projectId: string, accountId?: string): void {
  if (accountId !== undefined) {
    proposalsReconcileCache.delete(proposalsReconcileCacheKey(projectId, accountId))
    return
  }
  const prefix = `${projectId}\0`
  for (const key of proposalsReconcileCache.keys()) {
    if (key.startsWith(prefix)) {
      proposalsReconcileCache.delete(key)
    }
  }
}

async function reconcilePendingProposals(input: {
  workspaceRootPath: string
  projectId: string
  accountId?: string
  state: ProjectSkillsProjectionState | null
  listResponse: ListProjectSkillsResponse
  admin: ProjectSkillsAdmin
}): Promise<{ state: ProjectSkillsProjectionState | null; mutated: boolean }> {
  const { workspaceRootPath, projectId, accountId, state, listResponse, admin } = input
  if (!state) return { state, mutated: false }
  const pendingEntries = Object.values(state.skills).filter(record => record.local?.pending)
  if (pendingEntries.length === 0) return { state, mutated: false }

  let proposals: ListProjectSkillProposalsResponse | null = null
  const cacheKey = proposalsReconcileCacheKey(projectId, accountId)
  const cached = proposalsReconcileCache.get(cacheKey)
  if (cached && Date.now() - cached.at < PROPOSALS_RECONCILE_TTL_MS) {
    proposals = cached.proposals
  } else {
    try {
      proposals = await admin.listProjectSkillProposals(projectId)
      proposalsReconcileCache.set(cacheKey, { at: Date.now(), proposals })
    } catch {
      // Reconciliation is best-effort; the next sync retries while pending.
      proposals = null
    }
  }

  let mutated = false
  const skills = { ...state.skills }
  for (const record of pendingEntries) {
    const pending = record.local!.pending!
    const nextRecord: ProjectionSkillRecord = { ...record }
    const submittedByAnotherAccount = pending.submittedByAccountId !== undefined
      && accountId !== undefined
      && pending.submittedByAccountId !== accountId
    const proposal = proposals?.mine.find(candidate => candidate.id === pending.proposalId)
    if (submittedByAnotherAccount || (proposals !== null && !proposal)) {
      // The pending proposal is not this account's (or no longer exists in the
      // viewer's proposal list): drop the whole protection so the copy goes
      // back to ordinary dirty tracking / sync ownership.
      delete nextRecord.local
      skills[record.slug] = nextRecord
      mutated = true
      continue
    }
    if (!proposal || proposal.status === 'pending') continue
    if (proposal.status === 'adopted') {
      const skill = listResponse.skills.find(candidate => candidate.id === record.id)
      nextRecord.version = proposal.resultingVersion ?? nextRecord.version
      if (skill) nextRecord.checksum = skill.checksum
      nextRecord.cleanHash = pending.submittedHash
      delete nextRecord.local
    } else {
      const { pending: _dropped, ...rest } = record.local!
      nextRecord.local = rest
    }
    skills[record.slug] = nextRecord
    mutated = true
  }
  if (!mutated) return { state, mutated: false }
  const nextState: ProjectSkillsProjectionState = { ...state, skills }
  await writeProjectionStateAtomic(workspaceRootPath, projectId, nextState)
  return { state: nextState, mutated: true }
}

/**
 * Incrementally synchronizes `{projectSessionStoreRoot}/skills/<slug>/` with
 * the authoritative `listResponse` from `listProjectSkills`.
 */
export function syncProjectSkillsProjection(input: {
  workspaceRootPath: string
  projectId: string
  listResponse: ListProjectSkillsResponse
  /** Current account id; enables dropping pending proposals submitted by a different account. */
  accountId?: string
  admin?: ProjectSkillsAdmin
}): Promise<ProjectSkillsProjectionSyncResult> {
  const key = `${resolve(input.workspaceRootPath)}\0${input.projectId}`
  return enqueueProjectSync(key, () => runProjectSkillsProjectionSync(input))
}

async function runProjectSkillsProjectionSync(input: {
  workspaceRootPath: string
  projectId: string
  listResponse: ListProjectSkillsResponse
  accountId?: string
  admin?: ProjectSkillsAdmin
}): Promise<ProjectSkillsProjectionSyncResult> {
  const { workspaceRootPath, projectId, listResponse } = input
  const admin = input.admin ?? resolveProjectSkillsAdmin()
  const storeRoot = projectSessionStoreRoot(workspaceRootPath, projectId)
  const skillsRoot = projectSkillsProjectionRoot(workspaceRootPath, projectId)

  // D3: Best-effort cleanup of leftover temp directories from a prior crashed
  // sync. Safe because `enqueueProjectSync` serializes all syncs for this storeRoot.
  try {
    const storeEntries = await readdir(storeRoot)
    for (const name of storeEntries) {
      if (name.startsWith('.project-skills-stage-') || name.startsWith('.project-skills-old-')) {
        await rm(join(storeRoot, name), { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch {
    // storeRoot may not exist yet on first sync.
  }

  const prevStateRead = await readProjectionState(workspaceRootPath, projectId)
  // POO-253 v2: settle pending proposals BEFORE any sync decision, so an
  // adopted proposal does not keep its skill "protected" against the very
  // sync that would confirm it.
  const { state: prevState } = await reconcilePendingProposals({
    workspaceRootPath,
    projectId,
    accountId: input.accountId,
    state: prevStateRead,
    listResponse,
    admin,
  })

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

  // Fast path: revision matches, every expected skill has a v2 record
  // (version + cleanHash present) with matching checksum and SKILL.md on
  // disk, and no orphaned entries exist in `skills/`.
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
        && recorded.version >= 1
        && recorded.cleanHash !== null
        && recorded.forceResync !== true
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
  // POO-253 v2 review fix: set when a swap already replaced the directory with
  // the server content but a later step (hash/incremental state write) failed.
  // The download itself succeeded, so the skill is NOT reported in `failed` —
  // counting it there made pskillDiscardLocalChanges misread a completed
  // discard as a service outage. The flag only keeps the final write from
  // claiming the list revision so the next sync re-runs and confirms the state.
  let stateWritePending = false
  const nextSkills: Record<string, ProjectionSkillRecord> = {}

  const visited = new Set<string>()
  // POO-253 v2 review fix: persist progress right after each successful swap
  // (with `revision: null` — only the final write below may claim the list
  // revision). A crash mid-sync then never leaves a swapped directory paired
  // with a stale record, which would read as "dirty" and stay protected.
  const persistIncrementalProgress = async (): Promise<void> => {
    const carried: Record<string, ProjectionSkillRecord> = {}
    for (const [slug, record] of Object.entries(prevState?.skills ?? {})) {
      if (desiredBySlug.has(slug) && !visited.has(slug) && nextSkills[slug] === undefined) {
        carried[slug] = record
      }
    }
    await writeProjectionStateAtomic(workspaceRootPath, projectId, {
      contractVersion: 1,
      projectId,
      revision: null,
      skills: { ...carried, ...nextSkills },
    })
  }

  // 1. Remove deleted or orphaned skill directories. Server deletions are
  // authoritative even for locally-protected copies.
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

  // 2. Sync added / updated / missing-on-disk skills — unless the local copy
  // is protected (locally dirty or carrying local/pending state), in which
  // case a server-side change never overwrites it and only marks
  // `local.serverAhead = true`.
  for (const skill of desiredBySlug.values()) {
    visited.add(skill.slug)
    const prev = prevState?.skills[skill.slug]
    const targetDir = join(skillsRoot, skill.slug)
    const hasCleanState =
      prev !== undefined
      && prev.id === skill.id
      && prev.version >= 1
      && prev.cleanHash !== null
    const serverUnchanged =
      hasCleanState
      && prev.forceResync !== true
      && prev.version === skill.version
      && prev.checksum === skill.checksum

    if (serverUnchanged && existsSync(join(targetDir, 'SKILL.md'))) {
      nextSkills[skill.slug] = prev
      continue
    }

    if (serverUnchanged && existsSync(targetDir)) {
      // POO-253 v2 review fix: the server is unchanged but SKILL.md is gone —
      // the directory may still carry other local edits, so treat it as
      // protected instead of re-downloading over them.
      const existingLocal = prev.local ?? { baseVersion: prev.version }
      nextSkills[skill.slug] = {
        ...prev,
        local: { ...existingLocal },
      }
      continue
    }

    if (hasCleanState && !serverUnchanged && prev.forceResync !== true && existsSync(targetDir)) {
      // The server moved: protect a locally modified / pending copy. A record
      // flagged forceResync (discard pending re-download) is never protected —
      // the discard asked for the server version to come back.
      const hashResult = await computeProjectSkillDirHash(targetDir)
      const dirMatchesClean = hashResult.hash !== null && hashResult.hash === prev.cleanHash
      if (prev.local || !dirMatchesClean) {
        const existingLocal = prev.local ?? { baseVersion: prev.version }
        nextSkills[skill.slug] = {
          ...prev,
          local: { ...existingLocal, serverAhead: true },
        }
        continue
      }
    }

    const stageDir = join(storeRoot, `.project-skills-stage-${randomUUID()}`)
    const backupDir = join(storeRoot, `.project-skills-old-${randomUUID()}`)
    let swapped = false
    try {
      const exported = await admin.exportProjectSkill(projectId, skill.id)
      if ('notModified' in exported) {
        throw new Error('Unexpected 304 Not Modified without conditional request')
      }
      const extracted = await extractAndValidateProjectSkillArchive({
        archiveBytes: exported.bytes,
        slug: skill.slug,
        destinationDir: stageDir,
        policy: HARD_PROJECT_SKILL_ARCHIVE_POLICY,
      })
      if (!verifyExtractedManifest(skill, extracted.files)) {
        throw new Error(`Extracted files did not match skill manifest for '${skill.slug}'`)
      }

      // POO-253 v2 review fix (B): when a directory already exists on disk but
      // has NO usable state record (state file deleted/corrupted/unreadable),
      // never overwrite it blindly. Compare staged server bytes against disk:
      // identical → adopt clean record without swapping; different → keep disk
      // untouched and leave unrecorded so evaluate reports unknown base version.
      // Legacy v0 records (`prev !== undefined && prev.version === 0`) keep
      // their one-time resync behavior.
      if (prev === undefined && existsSync(targetDir)) {
        const stageHash = (await computeProjectSkillDirHash(stageDir)).hash
        const diskHash = (await computeProjectSkillDirHash(targetDir)).hash
        if (stageHash !== null && diskHash !== null && stageHash === diskHash) {
          nextSkills[skill.slug] = {
            id: skill.id,
            slug: skill.slug,
            checksum: skill.checksum,
            updatedAt: skill.updatedAt,
            version: skill.version,
            cleanHash: stageHash,
          }
          await persistIncrementalProgress()
        }
        continue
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
          await rename(backupDir, targetDir).catch((restoreError) => {
            console.error(
              `[project-skills] failed to restore backup '${backupDir}' to '${targetDir}'; keeping backup:`,
              restoreError instanceof Error ? restoreError.message : String(restoreError),
            )
          })
        }
        throw swapError
      }
      swapped = true
      if (hadExisting) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {})
      }

      const cleanHash = (await computeProjectSkillDirHash(targetDir)).hash
      nextSkills[skill.slug] = {
        id: skill.id,
        slug: skill.slug,
        checksum: skill.checksum,
        updatedAt: skill.updatedAt,
        version: skill.version,
        cleanHash,
      }
      if (prev) updated.push(skill.slug)
      else added.push(skill.slug)
      await persistIncrementalProgress()
    } catch (error) {
      // A swapped directory means the download succeeded — report only the
      // pending state write (see `stateWritePending`), never a `failed` skill.
      if (!swapped) {
        failed.push({
          slug: skill.slug,
          skillId: skill.id,
          reason: error instanceof Error ? error.message : String(error),
        })
      } else {
        stateWritePending = true
        console.error(
          `[project-skills] server content for '${skill.slug}' was swapped but the state write is pending:`,
          error instanceof Error ? error.message : String(error),
        )
      }
      // Keep prior healthy record if still intact on disk so we don't lose state,
      // while setting revision=null below so the next sync retries this skill.
      // Never overwrite `nextSkills[skill.slug]` with `prev` once the directory
      // has already been swapped to the new server content.
      // POO-253 v2 review fix: a `forceResync` record (discard waiting for the
      // re-download) is kept even when SKILL.md is missing — dropping it sent
      // the next sync down the "no record" branch (unknown base version) and
      // the discard could then never complete without a second manual attempt.
      if (!swapped && prev && (prev.forceResync === true || existsSync(join(targetDir, 'SKILL.md')))) {
        nextSkills[skill.slug] = prev
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      if (existsSync(targetDir)) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => {})
      } else if (existsSync(backupDir)) {
        console.error(
          `[project-skills] keeping backup directory '${backupDir}' because '${targetDir}' is missing after failed swap`,
        )
      }
    }
  }

  const nextRevision = failed.length === 0 && !stateWritePending ? listResponse.revision : null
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
      // POO-253 v2 review fix: local frontmatter wins only when it is a real,
      // non-blank string within the contract limits — anything else falls back
      // to the authoritative server metadata.
      const localName = typeof parsed.metadata.name === 'string'
        && parsed.metadata.name.trim().length > 0
        && parsed.metadata.name.length <= PROJECT_SKILL_NAME_MAX_CHARS
        ? parsed.metadata.name
        : null
      const localDescription = typeof parsed.metadata.description === 'string'
        && parsed.metadata.description.trim().length > 0
        && parsed.metadata.description.length <= PROJECT_SKILL_DESCRIPTION_MAX_CHARS
        ? parsed.metadata.description
        : null
      const localIcon = typeof parsed.metadata.icon === 'string'
        && parsed.metadata.icon.trim().length > 0
        && parsed.metadata.icon.length <= PROJECT_SKILL_ICON_MAX_CHARS
        ? parsed.metadata.icon
        : null
      loaded.push({
        ...parsed,
        slug: skill.slug,
        source: 'project',
        // POO-253 v2: machine-local working copies win — the agent sees the
        // member's local frontmatter before the team-wide server metadata
        // (turn paths never hash; the sync owns dirty tracking).
        metadata: {
          ...parsed.metadata,
          name: localName ?? skill.name,
          description: localDescription ?? skill.description,
          ...(localIcon
            ? { icon: localIcon }
            : typeof skill.icon === 'string' && skill.icon.length > 0 ? { icon: skill.icon } : {}),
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
 * POO-293: one enterprise project session skill catalog — the callable skills
 * (the same list `loadEnterpriseProjectSessionSkills` returns) plus the
 * entries that exist in the project/space skill lists but were excluded
 * ONLY because the current account disabled them (`state: 'disabled'`).
 * Exclusions for any other reason (validation/download/projection failure,
 * or a space skill merely shadowed by a same-slug project skill) do NOT
 * count as unavailable.
 */
export interface EnterpriseProjectSkillCatalog {
  callable: LoadedSkill[]
  unavailable: Array<{
    slug: string
    name: string
    source: 'project' | 'space'
    state: 'disabled'
  }>
  /**
   * POO-293 patch A3 (review P1-2), patch A4 (review P3): true when the
   * project skill list is NOT usable — the `listProjectSkills` RPC failed, or
   * the caller sent conditional revision/etag headers and got a `notModified`
   * response back (no skill list in the body). The catalog then degrades to
   * space skills only and its `not_found` verdicts would be wrong for real
   * project skills. Mention resolution must skip judging entirely in that
   * case instead of snapshotting a bogus classification onto the user
   * message.
   */
  projectListUnavailable: boolean
}

/**
 * Loads the merged enabled skills (project + space) for one project session
 * turn — in EITHER committed space kind (POO-269 D6: a personal project
 * session reuses this loader verbatim) — together with the disabled-only
 * exclusions (POO-293):
 * 1. Freshly fetches `listProjectSkills(projectId)` (never reuses cross-turn
 *    stale enablement state).
 * 2. Incrementally syncs the local projection directory `skills/<slug>/`.
 * 3. Reads enabled project skills + loads space skills via `loadCallableCanonicalSkills`.
 * 4. Merges with personal space overrides and same-slug project precedence.
 *
 * Fail-safe degradation: if `listProjectSkills` is unavailable (RPC failure,
 * or a conditional request answered `notModified` — no skill list), project
 * skills degrade to empty (`[]`) without serving stale enablement, while space
 * skills remain available through the existing canonical loader; `unavailable`
 * is empty and `projectListUnavailable` is true in that case.
 */
export async function loadEnterpriseProjectSkillCatalog(input: {
  workspaceRootPath: string
  projectId: string
  scope: CanonicalSkillScope
  admin?: ProjectSkillsAdmin
  loadSpaceSkills?: (workspaceRoot: string, scope: CanonicalSkillScope) => Promise<LoadedSkill[]>
  logger?: { warn: (...args: unknown[]) => void }
}): Promise<EnterpriseProjectSkillCatalog> {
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

  if (!listResult) {
    return { callable: spaceSkills, unavailable: [], projectListUnavailable: true }
  }
  if ('notModified' in listResult) {
    // POO-293 patch A4 (review P3): a 304 response carries NO skill list —
    // exactly like a failed list, the catalog here degrades to space skills
    // only, and a real project skill named in a message would be misjudged
    // `not_found` with that verdict snapshotted onto the user message.
    // Mark the list unavailable so mention resolution skips judging entirely,
    // same as the failed-list branch above.
    return { callable: spaceSkills, unavailable: [], projectListUnavailable: true }
  }

  // POO-253 v2 review fix: a projection sync failure (e.g. the state file
  // cannot be written) must not take down the whole skill load — degrade to
  // whatever the on-disk projection currently holds.
  try {
    await syncProjectSkillsProjection({
      workspaceRootPath,
      projectId,
      listResponse: listResult,
      accountId: scope.accountId,
      admin,
    })
  } catch (error) {
    input.logger?.warn?.(
      `[project-skills] projection sync failed for project ${projectId}; continuing with the on-disk projection:`,
      error instanceof Error ? error.message : String(error),
    )
  }

  // POO-293: project skills this account explicitly disabled. Mirrors the
  // enablement lookup of `loadProjectedProjectSkills` (id, then slug).
  const projectEnablementByRefId = new Map<string, boolean>()
  for (const row of listResult.enablements) {
    if (row.accountId !== scope.accountId || row.projectId !== projectId) continue
    if (row.skillRefKind !== 'project') continue
    projectEnablementByRefId.set(row.skillRefId, row.enabled)
  }
  const unavailable: EnterpriseProjectSkillCatalog['unavailable'] = []
  for (const skill of listResult.skills) {
    if (!isValidSlug(skill.slug)) continue
    const enabled =
      projectEnablementByRefId.get(skill.id)
      ?? projectEnablementByRefId.get(skill.slug)
      ?? true
    if (!enabled) {
      unavailable.push({ slug: skill.slug, name: skill.name, source: 'project', state: 'disabled' })
    }
  }

  const projectSkills = loadProjectedProjectSkills({
    workspaceRootPath,
    projectId,
    accountId: scope.accountId,
    skills: listResult.skills,
    enablements: listResult.enablements,
  })

  const callable = mergeProjectAndSpaceSkills({
    projectSkills,
    spaceSkills,
    enablements: listResult.enablements,
    accountId: scope.accountId,
    projectId,
  })

  // POO-293: space skills that were loaded but excluded because the current
  // account disabled them. A space skill dropped only because a same-slug
  // project skill shadows it is NOT unavailable — it stays reachable through
  // the project skill and is classified `resolved` there.
  const spaceEnablementByRefId = new Map<string, boolean>()
  for (const row of listResult.enablements) {
    if (row.accountId !== scope.accountId || row.projectId !== projectId) continue
    if (row.skillRefKind !== 'space') continue
    spaceEnablementByRefId.set(row.skillRefId, row.enabled)
  }
  for (const skill of spaceSkills) {
    if (isSpaceSkillEnabledForAccount(skill, spaceEnablementByRefId)) continue
    unavailable.push({ slug: skill.slug, name: skill.metadata.name, source: 'space', state: 'disabled' })
  }

  return { callable, unavailable, projectListUnavailable: false }
}

/**
 * Loads the merged enabled skills (project + space) for one project session
 * turn — in EITHER committed space kind (POO-269 D6: a personal project
 * session reuses this loader verbatim):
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
  const catalog = await loadEnterpriseProjectSkillCatalog(input)
  return catalog.callable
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

// ============================================================================
// POO-253 v2 — machine-local working-copy state (collaborative editing)
// ============================================================================

function projectionSyncKey(workspaceRootPath: string, projectId: string): string {
  return `${resolve(workspaceRootPath)}\0${projectId}`
}

/**
 * Evaluates the machine-local working-copy state for every listed skill.
 * `dirty` compares the live directory hash against the pending proposal's
 * submitted content while a proposal is outstanding, otherwise against the
 * last synced content hash. Directories beyond the static package limits are
 * reported via `localError` (and count as dirty — they cannot be submitted
 * nor proven clean).
 */
export async function evaluateProjectSkillLocalStates(input: {
  workspaceRootPath: string
  projectId: string
  skills: readonly ProjectSkill[]
}): Promise<ProjectSkillLocalState[]> {
  const key = projectionSyncKey(input.workspaceRootPath, input.projectId)
  return enqueueProjectSync(key, async () => {
    const skillsRoot = projectSkillsProjectionRoot(input.workspaceRootPath, input.projectId)
    const state = await readProjectionState(input.workspaceRootPath, input.projectId)

    const results: ProjectSkillLocalState[] = []
    for (const skill of input.skills) {
      if (!isValidSlug(skill.slug)) continue
      const record = state?.skills[skill.slug]
      const path = join(skillsRoot, skill.slug)
      const local = record?.local
      const pending: ProjectSkillPendingLocalProposal | null = local?.pending
        ? { proposalId: local.pending.proposalId, note: local.pending.note, submittedAt: local.pending.submittedAt }
        : null
      const dirExists = existsSync(path)
      const hashResult = await computeProjectSkillDirHash(path)
      const neverSynced = record === undefined && !dirExists
      const baseVersionKnown = record !== undefined && record.version >= 1
      // POO-253 v2 review fix: when no record exists (but a directory does) or
      // the record never carried a server version, the copy's base version is
      // unknown — it must NOT be folded to the current server version, or a
      // stale copy could be submitted as if it were based on it.
      // POO-253 v2 (render-review R1-4): every branch also reports a STABLE
      // `localErrorCode` (one-to-one with these branches) so the renderer can
      // localize; the raw English `localError` stays for logs/tooltips.
      let localError: string | null
      let localErrorCode: ProjectSkillLocalStateErrorCode | null
      if (!baseVersionKnown && !neverSynced) {
        localError = 'Local copy base version unknown; discard local changes to restore the team version'
        localErrorCode = 'base_version_unknown'
      } else if (record?.forceResync) {
        localError = 'A previous discard did not finish re-downloading the server copy; retry discard or sync'
        localErrorCode = 'resync_failed'
      } else if (record !== undefined && dirExists && !existsSync(join(path, 'SKILL.md'))) {
        localError = 'SKILL.md is missing'
        localErrorCode = 'skill_md_missing'
      } else {
        localError = hashResult.localError
        localErrorCode = hashResult.localError !== null
          ? (hashResult.localErrorCode ?? 'unknown')
          : null
      }
      const reference = local?.pending?.submittedHash ?? record?.cleanHash ?? null
      const dirty = neverSynced
        ? false
        : hashResult.hash === null || reference === null || hashResult.hash !== reference
      const baseVersion = local?.baseVersion ?? (record && record.version >= 1 ? record.version : skill.version)
      const serverHasNewerVersion = local != null && skill.version !== local.baseVersion
      results.push({
        slug: skill.slug,
        skillId: skill.id,
        path,
        baseVersion,
        dirty,
        pending,
        serverHasNewerVersion,
        localError,
        localErrorCode,
      })
    }
    return results
  })
}

/**
 * Records a successful direct-editor publish (or rollback) of the local copy:
 * the record moves to the new server version/checksum, the directory content
 * hash at submission time becomes the new `cleanHash`, and any `local`
 * protection is cleared.
 */
export async function recordProjectSkillPublish(input: {
  workspaceRootPath: string
  projectId: string
  skillId: string
  slug: string
  version: number
  checksum: string
  cleanHash: string
}): Promise<void> {
  const key = projectionSyncKey(input.workspaceRootPath, input.projectId)
  await enqueueProjectSync(key, async () => {
    const state = await readProjectionState(input.workspaceRootPath, input.projectId)
    const skills: Record<string, ProjectionSkillRecord> = { ...(state?.skills ?? {}) }
    const existing = Object.values(skills).find(record => record.id === input.skillId)
    const slug = existing?.slug ?? input.slug
    skills[slug] = {
      id: input.skillId,
      slug,
      checksum: input.checksum,
      updatedAt: existing?.updatedAt ?? '',
      version: input.version,
      cleanHash: input.cleanHash,
    }
    await writeProjectionStateAtomic(input.workspaceRootPath, input.projectId, {
      contractVersion: 1,
      projectId: input.projectId,
      revision: state?.revision ?? null,
      skills,
    })
  })
}

/**
 * Records a successful member proposal submission: the copy becomes protected
 * (`local`) with the proposal's submitted content hash so later edits show as
 * dirty against what was submitted, not against the team version.
 */
export async function recordProjectSkillProposalSubmission(input: {
  workspaceRootPath: string
  projectId: string
  skillId: string
  slug: string
  baseVersion: number
  proposalId: string
  note: string
  submittedAt: string
  submittedHash: string
  /** Account that submitted; a later sync under a different account drops the pending record. */
  submittedByAccountId: string
}): Promise<void> {
  const key = projectionSyncKey(input.workspaceRootPath, input.projectId)
  await enqueueProjectSync(key, async () => {
    const state = await readProjectionState(input.workspaceRootPath, input.projectId)
    const skills: Record<string, ProjectionSkillRecord> = { ...(state?.skills ?? {}) }
    const existing = Object.values(skills).find(record => record.id === input.skillId)
    const slug = existing?.slug ?? input.slug
    const base = existing ?? {
      id: input.skillId,
      slug,
      checksum: '',
      updatedAt: '',
      version: input.baseVersion,
      cleanHash: null,
    }
    skills[slug] = {
      ...base,
      slug,
      local: {
        baseVersion: input.baseVersion,
        pending: {
          proposalId: input.proposalId,
          note: input.note,
          submittedAt: input.submittedAt,
          submittedHash: input.submittedHash,
          submittedByAccountId: input.submittedByAccountId,
        },
      },
    }
    await writeProjectionStateAtomic(input.workspaceRootPath, input.projectId, {
      contractVersion: 1,
      projectId: input.projectId,
      revision: state?.revision ?? null,
      skills,
    })
  })
}

/**
 * Discard: clears the skill's local protection and flags the record
 * `forceResync` so the next sync unconditionally re-downloads the server
 * version over the local directory. `version`/`cleanHash` are KEPT: if the
 * re-download fails, the machine still knows which server version the on-disk
 * copy was based on, so dirty tracking and revision conflict checks stay
 * meaningful. `forceResync` is cleared by the successful re-download.
 */
export async function clearProjectSkillLocalState(input: {
  workspaceRootPath: string
  projectId: string
  skillId: string
  slug?: string
}): Promise<void> {
  const key = projectionSyncKey(input.workspaceRootPath, input.projectId)
  await enqueueProjectSync(key, async () => {
    const state = await readProjectionState(input.workspaceRootPath, input.projectId)
    const record = state
      ? Object.values(state.skills).find(candidate => candidate.id === input.skillId)
      : undefined
    const skills = { ...(state?.skills ?? {}) }
    if (record) {
      skills[record.slug] = {
        ...record,
        forceResync: true,
      }
      delete skills[record.slug]!.local
    } else if (input.slug) {
      skills[input.slug] = {
        id: input.skillId,
        slug: input.slug,
        checksum: '',
        updatedAt: '',
        version: 0,
        cleanHash: null,
        forceResync: true,
      }
    } else {
      return
    }
    await writeProjectionStateAtomic(input.workspaceRootPath, input.projectId, {
      contractVersion: 1,
      projectId: input.projectId,
      revision: null,
      skills,
    })
  })
}
