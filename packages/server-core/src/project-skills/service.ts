import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { getProductSpaceContextStorage } from '@polo-ai/shared/config'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  CreateProjectSkillInputSchema,
  PROJECT_SKILL_DESCRIPTION_MAX_CHARS,
  PROJECT_SKILL_ICON_MAX_CHARS,
  PROJECT_SKILL_MAX_ARCHIVE_BYTES,
  PROJECT_SKILL_MAX_FILE_BYTES,
  PROJECT_SKILL_MAX_FILES,
  PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES,
  PROJECT_SKILL_NAME_MAX_CHARS,
  PROJECT_SKILL_PROJECT_ID_PATTERN,
  PROJECT_SKILL_SLUG_MAX_CHARS,
  PROJECT_SKILL_SLUG_PATTERN,
  PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS,
  PublishProjectSkillVersionInputSchema,
  SetProjectSkillEnablementInputSchema,
  SubmitProjectSkillProposalInputSchema,
  UpdateProjectSkillInputSchema,
  type DecideProjectSkillProposalResponse,
  type DeleteProjectSkillResponse,
  deriveProjectSkillSlug,
  type ListProjectSkillProposalsResponse,
  type ListProjectSkillVersionsResponse,
  type ListProjectSkillsResponse,
  type ProjectSkillCopySpaceSkillIpcInput,
  type ProjectSkillCreateIpcInput,
  type ProjectSkillCreateIpcInputUnion,
  type ProjectSkillCreateFromDraftIpcInput,
  type ProjectSkillDecideProposalIpcInput,
  type ProjectSkillDeleteIpcInput,
  type ProjectSkillExportAllIpcInput,
  type ProjectSkillExportIpcInput,
  type ProjectSkillExportResult,
  type ProjectSkillGetFilesIpcInput,
  type ProjectSkillGetFilesResult,
  type ProjectSkillGetLocalStateResult,
  type ProjectSkillGetSourceIpcInput,
  type ProjectSkillGetSourceResult,
  type ProjectSkillImportFromLocalIpcInput,
  type ProjectSkillImportFromPersonalIpcInput,
  type ProjectSkillListIpcInput,
  type ProjectSkillListCallableIpcInput,
  type ProjectSkillListCallableResult,
  type ProjectCallableSkill,
  type ProjectSkillListPersonalSkillsIpcInput,
  type ProjectSkillListPersonalSkillsResult,
  type ProjectSkillLocalState,
  type ProjectSkillMutationResponse,
  type ProjectSkill as ProjectSkillFromContract,
  type ProjectSkillPersonalSkillSummary,
  type ProjectSkillProposalFilesResponse,
  type ProjectSkillProposalTargetIpcInput,
  type ProjectSkillRollbackIpcInput,
  type ProjectSkillSetEnablementIpcInput,
  type ProjectSkillSubmitLocalCopyIpcInput,
  type ProjectSkillSubmitLocalCopyResult,
  type ProjectSkillTargetIpcInput,
  type ProjectSkillUpdateIpcInput,
  type SetProjectSkillEnablementResponse,
  encodeProjectSkillImportFailureDetail,
  type ProjectSkillImportFailureDetail,
  type ProjectSkillImportFailureLimits,
  type ProjectSkillImportFailureReason,
} from '@polo-ai/shared/protocol'
import {
  CreatorSkillArchiveError,
  HARD_PROJECT_SKILL_ARCHIVE_POLICY,
  extractAndValidateProjectSkillArchive,
  isCreatorSkillPackagingNoise,
  parseSafeYamlFrontmatter,
  validateProjectSkillFiles,
  type ProjectSkillArchivePolicy,
} from '@polo-ai/shared/creator-skills'
import { GLOBAL_AGENT_SKILLS_DIR, loadBundledSkill, SYSTEM_SKILL_CREATOR_SLUG, type LoadedSkill } from '@polo-ai/shared/skills'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handlers/handler-deps'
import { currentWorkspaceId, getBoundWorkspace } from '../handlers/rpc/skills'
import {
  captureCompleteTrustedSessionScopeToken,
  isTrustedSessionScopeTokenCurrent,
  resolveTrustedProductSpaceAccountId,
  type TrustedSessionScopeToken,
} from '../handlers/rpc/trusted-product-space-account'
import {
  getRuntimeActiveProductSpace,
  getRuntimeFenceGeneration,
  isRuntimeFenceBoundToAccount,
  isRuntimeOfflineReadOnly,
  isRuntimeProductSpaceRestricted,
} from '../runtime/product-space-executions'
import { loadProductSpaceSkills, type CanonicalSkillScope } from '../runtime/canonical-skills'
import {
  ProjectSkillsAdminUnavailableError,
  projectSkillsErrorCodeOf,
  resolveProjectSkillsAdmin,
  type ProjectSkillsAdmin,
} from './admin-client'
import { computeProjectSkillFilesHash } from './local-copy'
import {
  getProjectSkillDraft,
  consumeProjectSkillDraft,
  PROJECT_SKILL_DRAFT_TTL_MS,
  registerProjectSkillDraft,
} from './draft-registry'
import {
  clearProjectSkillLocalState,
  evaluateProjectSkillLocalStates,
  invalidateProjectSkillProposalsReconciliationCache,
  loadEnterpriseProjectSkillCatalog,
  projectSkillsProjectionRoot,
  recordProjectSkillProposalSubmission,
  recordProjectSkillPublish,
  syncProjectSkillsProjection,
  type ProjectSkillsProjectionSyncResult,
} from './projection'

/**
 * POO-253 project-skills service layer.
 *
 * Mirrors `project-context/service.ts`:
 * - Every entry derives authorization from the committed ProductSpace fence
 *   (enterprise OR personal, POO-269 D7) + bound workspace + post-await CAS.
 *   The three proposal channels alone stay enterprise-only, refused locally.
 * - All admin calls execute in the main/server process via AdminClient; the
 *   renderer never holds admin credentials.
 * - Export writes ZIP archives atomically to a user-chosen save path (via
 *   `deps.showSaveDialog` or OS Downloads fallback) without overwriting existing files.
 * - Import from local ZIP/folder or from `~/.agents/skills` performs strict
 *   static validation and creates an unlinked one-time copy in the project.
 */

export const PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED = 'PRODUCT_SPACE_CONTEXT_REQUIRED'

export function pskillError(code: string, message?: string): Error {
  return Object.assign(new Error(message ?? code), { code })
}

/**
 * POO-268: a `pskill_*` error with a structured import-failure detail. The
 * context bridge clones Errors from `message` alone, so the detail is both a
 * live `detail` property (direct callers) and a `[pskill-import {…}]` tail on
 * the message (renderer after the bridge) — decoded by
 * `decodeProjectSkillImportFailureDetail`.
 */
export function pskillImportError(
  code: string,
  message: string,
  detail: ProjectSkillImportFailureDetail,
): Error {
  return Object.assign(new Error(`${message} ${encodeProjectSkillImportFailureDetail(detail)}`), { code, detail })
}

/** Issue code on `CreatorSkillArchiveError` → the localized import-failure key. */
const IMPORT_FAILURE_REASON_BY_ISSUE: Readonly<Record<string, ProjectSkillImportFailureReason>> = {
  max_archive_bytes_exceeded: 'archive_too_large',
  max_file_bytes_exceeded: 'file_too_large',
  max_expanded_bytes_exceeded: 'expanded_too_large',
  max_file_count_exceeded: 'too_many_files',
  max_entry_count_exceeded: 'too_many_files',
  invalid_zip: 'invalid_zip',
  entry_read_failed: 'invalid_zip',
  invalid_path: 'invalid_path',
  path_too_long: 'invalid_path',
  absolute_path: 'invalid_path',
  path_traversal: 'invalid_path',
  duplicate_path: 'duplicate_path',
  portable_path_conflict: 'duplicate_path',
  path_type_conflict: 'duplicate_path',
  skill_structure_type_mismatch: 'duplicate_path',
  unsupported_entry_type: 'unsupported_entry_type',
  nested_archive: 'nested_archive',
  executable_binary: 'executable_binary',
  missing_skill_md: 'missing_skill_md',
  empty_skill_md: 'empty_skill_md',
  empty_archive: 'missing_skill_md',
  skill_md_invalid: 'unreadable_skill_md',
  checksum_mismatch: 'invalid_zip',
  archive_checksum_mismatch: 'invalid_zip',
  content_digest_mismatch: 'invalid_zip',
}

export interface ProjectSkillsScope {
  workspace: { id: string; rootPath: string; name: string; remoteServer?: unknown }
  /** POO-269 D7: the committed space of either kind — personal projects serve
   * the same skill surface (the admin route stays responsible for authority;
   * personal project rows carry `canDirectEdit: true`, so edits publish). */
  space: TrustedProductSpaceSummary
  accountId: string
  token: TrustedSessionScopeToken
}

type ActiveProductSpaceReader = (
  accountId: string,
  productSpaceId: string,
) => TrustedProductSpaceSummary | null

const defaultActiveProductSpaceReader: ActiveProductSpaceReader = (accountId, productSpaceId) => {
  const verified = getProductSpaceContextStorage(accountId)?.verifiedContext
  if (!verified || verified.activeProductSpaceId !== productSpaceId) return null
  return verified.list.productSpaces.find(space => space.id === productSpaceId) ?? null
}

let activeProductSpaceReader: ActiveProductSpaceReader = defaultActiveProductSpaceReader
let personalSkillsRootOverride: string | null = null
let exportFallbackDirOverride: string | null = null

export function setProjectSkillsActiveProductSpaceReaderForTests(reader: ActiveProductSpaceReader | null): void {
  activeProductSpaceReader = reader ?? defaultActiveProductSpaceReader
}

export function resetProjectSkillsActiveProductSpaceReaderForTests(): void {
  activeProductSpaceReader = defaultActiveProductSpaceReader
}

export function setProjectSkillsPersonalRootForTests(root: string | null): void {
  personalSkillsRootOverride = root
}

export function setProjectSkillsExportFallbackDirForTests(dir: string | null): void {
  exportFallbackDirOverride = dir
}

/**
 * POO-253 v2 test seam for the space-skill loader used by
 * `pskillCopySpaceSkillToProject`. Production resolves through
 * `loadProductSpaceSkills` (the same composition behind the renderer's
 * `skills:get` list — bundled + canonical rows carrying
 * `canonicalInstallation`).
 */
type SpaceSkillsLoader = (
  workspaceRootPath: string,
  scope: { accountId: string; productSpaceId: string; fenceGeneration: number },
) => Promise<LoadedSkill[]>

let spaceSkillsLoaderOverride: SpaceSkillsLoader | null = null

export function setProjectSkillsSpaceSkillsLoaderForTests(loader: SpaceSkillsLoader | null): void {
  spaceSkillsLoaderOverride = loader
}

export function resetProjectSkillsSpaceSkillsLoaderForTests(): void {
  spaceSkillsLoaderOverride = null
}

async function loadInstalledSpaceSkills(
  workspaceRootPath: string,
  scope: ProjectSkillsScope,
): Promise<LoadedSkill[]> {
  if (spaceSkillsLoaderOverride) {
    return spaceSkillsLoaderOverride(workspaceRootPath, {
      accountId: scope.accountId,
      productSpaceId: scope.space.id,
      fenceGeneration: getRuntimeFenceGeneration(),
    })
  }
  return loadProductSpaceSkills(scope.workspace.rootPath, {
    accountId: scope.accountId,
    productSpaceId: scope.space.id,
    fenceGeneration: getRuntimeFenceGeneration(),
  })
}

function personalSkillsRoot(): string {
  return personalSkillsRootOverride ?? GLOBAL_AGENT_SKILLS_DIR
}

function theAdmin(): ProjectSkillsAdmin {
  return resolveProjectSkillsAdmin()
}

const DEFAULT_RUNTIME_PROJECT_SKILL_POLICY: ProjectSkillArchivePolicy = {
  maxArchiveBytes: PROJECT_SKILL_MAX_ARCHIVE_BYTES,
  maxFileBytes: PROJECT_SKILL_MAX_FILE_BYTES,
  maxUncompressedBytes: PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES,
  maxFiles: PROJECT_SKILL_MAX_FILES,
}

/**
 * Legacy pre-POO-268 admin defaults used ONLY when a live admin server returns
 * HTTP 404 on `GET /api/project-skills/limits`, preventing the client from
 * sending a 20 MiB package to an older server still enforcing 5/2/10 MiB.
 */
const LEGACY_ADMIN_PROJECT_SKILL_POLICY: ProjectSkillArchivePolicy = {
  maxArchiveBytes: 5 * 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024,
  maxUncompressedBytes: 10 * 1024 * 1024,
  maxFiles: 200,
}

const RUNTIME_POLICY_CACHE_TTL_MS = 60_000
/**
 * Failed /limits fetches fall back to the built-in policy and are negative-
 * cached for this window, so a flapping or slow admin cannot turn every
 * import into a repeated multi-second outbound stall. Successful reads keep
 * the longer `RUNTIME_POLICY_CACHE_TTL_MS` above.
 */
const RUNTIME_POLICY_FAILURE_CACHE_TTL_MS = 30_000

let runtimePolicyCache: {
  source: NonNullable<ProjectSkillsAdmin['getProjectSkillLimits']>
  policy: ProjectSkillArchivePolicy
  expiresAt: number
} | null = null

let runtimePolicyFetch: {
  source: NonNullable<ProjectSkillsAdmin['getProjectSkillLimits']>
  promise: Promise<ProjectSkillArchivePolicy>
} | null = null

export function resetProjectSkillLimitsCacheForTests(): void {
  runtimePolicyCache = null
  runtimePolicyFetch = null
}

function policyToFailureLimits(policy: ProjectSkillArchivePolicy): ProjectSkillImportFailureLimits {
  return {
    maxArchiveBytes: policy.maxArchiveBytes,
    maxFileBytes: policy.maxFileBytes,
    maxUncompressedBytes: policy.maxUncompressedBytes,
    maxFiles: policy.maxFiles,
  }
}

async function resolveRuntimeProjectSkillPolicy(): Promise<ProjectSkillArchivePolicy> {
  const admin = theAdmin()
  const fetcher = admin.getProjectSkillLimits
  if (typeof fetcher !== 'function') {
    return DEFAULT_RUNTIME_PROJECT_SKILL_POLICY
  }
  const now = Date.now()
  if (runtimePolicyCache && runtimePolicyCache.source === fetcher && runtimePolicyCache.expiresAt > now) {
    return runtimePolicyCache.policy
  }
  // In-flight dedup: concurrent callers share one pending /limits request.
  if (runtimePolicyFetch && runtimePolicyFetch.source === fetcher) {
    return runtimePolicyFetch.promise
  }
  const fetchPromise = (async () => {
    try {
      const response = await fetcher()
      const policy: ProjectSkillArchivePolicy = {
        maxArchiveBytes: response.limits.maxArchiveBytes,
        maxFileBytes: response.limits.maxFileBytes,
        maxUncompressedBytes: response.limits.maxUncompressedBytes,
        maxFiles: response.limits.maxFiles,
      }
      runtimePolicyCache = { source: fetcher, policy, expiresAt: Date.now() + RUNTIME_POLICY_CACHE_TTL_MS }
      return policy
    } catch (error) {
      const status = (error as { status?: unknown })?.status
      // 404 keeps the legacy pre-POO-268 semantics; any other failure falls
      // back to the new defaults — both are negative-cached briefly.
      const policy = status === 404
        ? LEGACY_ADMIN_PROJECT_SKILL_POLICY
        : DEFAULT_RUNTIME_PROJECT_SKILL_POLICY
      runtimePolicyCache = {
        source: fetcher,
        policy,
        expiresAt: Date.now() + RUNTIME_POLICY_FAILURE_CACHE_TTL_MS,
      }
      return policy
    }
  })()
  runtimePolicyFetch = { source: fetcher, promise: fetchPromise }
  void fetchPromise.finally(() => {
    if (runtimePolicyFetch?.promise === fetchPromise) runtimePolicyFetch = null
  })
  return fetchPromise
}

function mapAdminFailure(error: unknown): Error {
  if (error instanceof ProjectSkillsAdminUnavailableError) {
    return pskillError(error.code === 'pskill_signed_out' ? 'pskill_signin_required' : 'pskill_service_unavailable')
  }
  const code = projectSkillsErrorCodeOf(error)
  if (code === 'pskill_payload_too_large' || (error as { status?: unknown })?.status === 413) {
    // Admin limits may have been lowered since we cached them — bust cache so
    // the next attempt reads fresh values immediately.
    runtimePolicyCache = null
  }
  if (code) return pskillError(code, error instanceof Error ? error.message : code)
  if ((error as { status?: unknown })?.status === 401) {
    return pskillError('pskill_signin_required')
  }
  return pskillError('pskill_service_unavailable', error instanceof Error ? error.message : undefined)
}

function mapArchiveValidationFailure(error: unknown, policy?: ProjectSkillArchivePolicy): Error {
  if (error instanceof CreatorSkillArchiveError) {
    const first = error.issues.find(candidate => candidate.severity === 'error') ?? error.issues[0]
    if (error.code === 'archive_policy_exceeded') {
      return pskillImportError('pskill_payload_too_large', error.message, {
        reason: 'invalid_package',
        ...(first ? importFailureDetailOf(first) : {}),
        ...(policy ? { limits: policyToFailureLimits(policy) } : {}),
      })
    }
    if (error.code === 'checksum_mismatch' || error.code === 'content_digest_mismatch') {
      return pskillError('pskill_invalid_package', error.message)
    }
    return pskillImportError('pskill_invalid_package', error.message, {
      reason: 'invalid_package',
      ...(first ? importFailureDetailOf(first) : {}),
    })
  }
  return pskillError('pskill_invalid_package', error instanceof Error ? error.message : String(error))
}

function importFailureDetailOf(
  issue: CreatorSkillArchiveError['issues'][number],
): Pick<ProjectSkillImportFailureDetail, 'reason' | 'path' | 'actual' | 'limit'> {
  return {
    reason: IMPORT_FAILURE_REASON_BY_ISSUE[issue.code] ?? 'invalid_package',
    ...(issue.path ? { path: issue.path } : {}),
    ...(issue.actual !== undefined ? { actual: issue.actual } : {}),
    ...(issue.limit !== undefined ? { limit: issue.limit } : {}),
  }
}

async function requireProjectSkillsScope(
  ctx: RequestContext,
  workspaceId: string,
  deps: HandlerDeps,
): Promise<ProjectSkillsScope> {
  const callerWorkspaceId = currentWorkspaceId(ctx, deps)
  const token = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
  if (!token) throw pskillError(PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted caller scope is available')
  const trustedAccountId = await resolveTrustedProductSpaceAccountId()
  if (!isTrustedSessionScopeTokenCurrent(token)) {
    throw pskillError(PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The trusted scope changed during the operation')
  }
  if (!trustedAccountId) {
    throw pskillError(PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted Admin session is available')
  }
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(trustedAccountId)) {
    throw pskillError(PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No committed ProductSpace is active for this account')
  }
  const space = activeProductSpaceReader(trustedAccountId, activeProductSpaceId)
  if (!space || space.id !== activeProductSpaceId) {
    throw pskillError(PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The active ProductSpace is not resolvable for this account')
  }
  // POO-269 D7: the gate opens to a committed PERSONAL space too (PSP-08) —
  // EXCEPT the three proposal channels, which stay locally refused in
  // `assertEnterpriseSpaceForProposals` (a personal project has no review flow).
  const workspace = getBoundWorkspace(ctx, workspaceId, deps)
  if (!workspace) throw pskillError('workspace_context_mismatch', 'Workspace context mismatch')
  return {
    workspace: workspace as ProjectSkillsScope['workspace'],
    space: space as ProjectSkillsScope['space'],
    accountId: trustedAccountId,
    token,
  }
}

function assertScopeCurrent(scope: ProjectSkillsScope): void {
  if (!isTrustedSessionScopeTokenCurrent(scope.token)) {
    throw pskillError(PSKILL_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The trusted scope changed during the operation')
  }
}

function assertRequestedSpace(scope: ProjectSkillsScope, productSpaceId: string): void {
  if (productSpaceId !== scope.space.id) {
    throw pskillError('pskill_forbidden', 'The requested project is not in the active ProductSpace')
  }
}

/**
 * POO-269 D7: the three proposal channels (listProposals / getProposalFiles /
 * decideProposal) keep their LOCAL personal-space refusal — a personal project
 * has no review flow, so there is nothing for these to address. Every other
 * pskill channel is served from the personal space by the opened gate.
 */
function assertEnterpriseSpaceForProposals(scope: ProjectSkillsScope): void {
  if (scope.space.kind !== 'enterprise') {
    throw pskillError('pskill_unavailable_in_personal', 'Skill change proposals are only available in an enterprise project')
  }
}

function assertRequestedProject(projectId: string): void {
  if (typeof projectId !== 'string' || !PROJECT_SKILL_PROJECT_ID_PATTERN.test(projectId)) {
    throw pskillError('pskill_validation_error', 'A valid projectId (prj_<uuid>) is required for project skills')
  }
}

function assertWritable(scope: ProjectSkillsScope): void {
  if (isRuntimeOfflineReadOnly()) {
    throw pskillError('OFFLINE_READ_ONLY', 'The offline read-only view cannot modify project skills')
  }
  if (scope.space.accessMode !== 'active' || isRuntimeProductSpaceRestricted(scope.space.id)) {
    throw pskillError('pskill_read_only', 'This project is read-only right now')
  }
}

export function parsePskillInput<T>(
  schema: { safeParse(input: unknown): { success: boolean; data?: T } },
  raw: unknown,
): T {
  const result = schema.safeParse(raw)
  if (!result.success || result.data === undefined) {
    throw pskillError('pskill_validation_error', 'Invalid project skills request payload')
  }
  return result.data
}

function normalizeSlugCandidate(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECT_SKILL_SLUG_MAX_CHARS)
    .replace(/-+$/g, '')
  if (normalized) return normalized
  // Non-ASCII folder/archive names (e.g. CJK skill names) fall back to a stable
  // kebab-case slug so import succeeds without forcing manual renaming.
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 8)
  return `skill-${digest}`
}

function stripFrontmatterBlock(markdown: string): string {
  const source = markdown.replace(/^﻿/, '')
  const match = source.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)
  return match ? source.slice(match[0].length) : source
}

function deriveMarkdownFallbackMetadata(markdown: string): {
  name?: string
  description?: string
} {
  const body = stripFrontmatterBlock(markdown)
  const lines = body.split(/\r?\n/)
  let heading: string | undefined
  let description: string | undefined
  let inCodeFence = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (/^(`{3,}|~{3,})/.test(line)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence || !line) continue
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/)
    if (headingMatch) {
      if (!heading) {
        const candidate = headingMatch[1]!.trim().slice(0, PROJECT_SKILL_NAME_MAX_CHARS)
        if (candidate) heading = candidate
      }
      continue
    }
    if (!description) {
      const cleaned = line.replace(/^[-*+>\s]+/, '').trim()
      if (cleaned) {
        description = cleaned.slice(0, Math.min(PROJECT_SKILL_DESCRIPTION_MAX_CHARS, 240))
      }
    }
    if (heading && description) break
  }

  return {
    ...(heading ? { name: heading } : {}),
    ...(description ? { description } : heading ? { description: heading.slice(0, PROJECT_SKILL_DESCRIPTION_MAX_CHARS) } : {}),
  }
}

function parseFrontmatterMetadata(skillMdContent: string): {
  name?: string
  description?: string
  icon?: string
} {
  const parsed = parseSafeYamlFrontmatter(skillMdContent)
  if (!parsed.ok) {
    if (parsed.reason === 'unsupported_engine') {
      throw pskillError('pskill_invalid_package', parsed.message)
    }
    return deriveMarkdownFallbackMetadata(skillMdContent)
  }
  const data = parsed.data
  const fallback = deriveMarkdownFallbackMetadata(skillMdContent)
  const name = typeof data.name === 'string' && data.name.trim().length > 0
    ? data.name.trim().slice(0, PROJECT_SKILL_NAME_MAX_CHARS)
    : fallback.name
  const description = typeof data.description === 'string' && data.description.trim().length > 0
    ? data.description.trim().slice(0, PROJECT_SKILL_DESCRIPTION_MAX_CHARS)
    : fallback.description
  const icon = typeof data.icon === 'string' && data.icon.trim().length > 0
    ? data.icon.trim().slice(0, PROJECT_SKILL_ICON_MAX_CHARS)
    : undefined
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(icon ? { icon } : {}),
  }
}

async function readLocalSkillDirectory(
  dirPath: string,
  policy: ProjectSkillArchivePolicy = DEFAULT_RUNTIME_PROJECT_SKILL_POLICY,
): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  let root: string
  try {
    root = await realpath(dirPath)
  } catch (error) {
    // POO-253 v2 review fix: raw fs errors surface as coded pskill failures.
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw pskillError('pskill_not_found', `Skill source directory not found: ${dirPath}`)
    }
    throw pskillError(
      'pskill_service_unavailable',
      `Unable to resolve the skill source directory: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const collected: Array<{ path: string; bytes: Uint8Array }> = []
  let fileCount = 0
  let totalBytes = 0

  const walk = async (currentDir: string, relativePrefix: string): Promise<void> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (error) {
      throw pskillError(
        'pskill_service_unavailable',
        `Unable to list the skill directory: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    for (const entry of entries) {
      const relPath = relativePrefix
        ? `${relativePrefix}/${entry.name.normalize('NFC')}`
        : entry.name.normalize('NFC')
      if (isCreatorSkillPackagingNoise(relPath)) continue

      const fullPath = path.join(currentDir, entry.name)
      let entryStat: Awaited<ReturnType<typeof lstat>>
      try {
        entryStat = await lstat(fullPath)
      } catch (error) {
        throw pskillError(
          'pskill_service_unavailable',
          `Unable to inspect skill file '${relPath}': ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (entryStat.isSymbolicLink()) {
        throw pskillError('pskill_invalid_package', `Symbolic links are not allowed in project skills ('${relPath}')`)
      }
      if (entryStat.isDirectory()) {
        await walk(fullPath, relPath)
        continue
      }
      if (!entryStat.isFile()) {
        throw pskillError('pskill_invalid_package', `Special file '${relPath}' is not allowed in project skills`)
      }
      fileCount += 1
      if (fileCount > policy.maxFiles) {
        throw pskillImportError('pskill_payload_too_large', `Skill exceeds maximum of ${policy.maxFiles} files`, {
          reason: 'too_many_files',
          path: relPath,
          actual: fileCount,
          limit: policy.maxFiles,
          limits: policyToFailureLimits(policy),
        })
      }
      if (entryStat.size > policy.maxFileBytes) {
        throw pskillImportError('pskill_payload_too_large', `File '${relPath}' exceeds maximum of ${policy.maxFileBytes} bytes`, {
          reason: 'file_too_large',
          path: relPath,
          actual: entryStat.size,
          limit: policy.maxFileBytes,
          limits: policyToFailureLimits(policy),
        })
      }
      totalBytes += entryStat.size
      if (totalBytes > policy.maxUncompressedBytes) {
        throw pskillImportError('pskill_payload_too_large', `Skill exceeds maximum uncompressed size of ${policy.maxUncompressedBytes} bytes`, {
          reason: 'expanded_too_large',
          path: relPath,
          actual: totalBytes,
          limit: policy.maxUncompressedBytes,
          limits: policyToFailureLimits(policy),
        })
      }
      let bytes: Buffer
      try {
        bytes = await readFile(fullPath)
      } catch (error) {
        throw pskillError(
          'pskill_service_unavailable',
          `Unable to read skill file '${relPath}': ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      collected.push({ path: relPath, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) })
    }
  }

  await walk(root, '')
  return collected
}

async function syncProjectionBestEffort(
  deps: HandlerDeps,
  workspaceRootPath: string,
  projectId: string,
  listResponse?: ListProjectSkillsResponse,
  accountId?: string,
): Promise<ProjectSkillsProjectionSyncResult | null> {
  try {
    const admin = theAdmin()
    const fresh = listResponse ?? await admin.listProjectSkills(projectId)
    if (!fresh || 'notModified' in fresh) return null
    return await syncProjectSkillsProjection({
      workspaceRootPath,
      projectId,
      listResponse: fresh,
      accountId,
      admin,
    })
  } catch (error) {
    deps.platform.logger?.warn(
      `[project-skills] projection sync warning for project ${projectId}:`,
      error instanceof Error ? error.message : String(error),
    )
    return null
  }
}

function sanitizeExportFileName(raw: string, fallback: string): string {
  const base = path.basename(raw ?? '').trim().replace(/[<>:"/\\|?*\u0000-\u001F]+/g, '-')
  if (!base || base === '.' || base === '..') return fallback
  return base.toLowerCase().endsWith('.zip') ? base : `${base}.zip`
}

async function writeExportBytesAtomic(targetPath: string, bytes: Uint8Array): Promise<string> {
  const resolvedTarget = path.resolve(targetPath)
  const parentDir = path.dirname(resolvedTarget)
  await mkdir(parentDir, { recursive: true })
  const parentStat = await lstat(parentDir)
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw pskillError('pskill_export_failed', 'Refusing to export into a symbolic link or non-directory parent')
  }
  try {
    const existingStat = await lstat(resolvedTarget)
    if (existingStat.isSymbolicLink()) {
      throw pskillError('pskill_export_failed', 'Refusing to export to a symbolic link target')
    }
    throw pskillError('pskill_export_failed', `Export destination already exists: ${resolvedTarget}`)
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'pskill_export_failed') throw error
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw pskillError('pskill_export_failed', error instanceof Error ? error.message : 'Unable to inspect export target')
    }
  }

  const tempPath = path.join(parentDir, `.pskill-export-${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, bytes, { mode: 0o644, flag: 'wx' })
    try {
      await link(tempPath, resolvedTarget)
    } catch (linkError) {
      const code = (linkError as NodeJS.ErrnoException)?.code
      if (code === 'EXDEV' || code === 'ENOSYS') {
        await writeFile(resolvedTarget, bytes, { mode: 0o644, flag: 'wx' })
      } else {
        throw linkError
      }
    }
    await unlink(tempPath).catch(() => {})
    return resolvedTarget
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    if ((error as { code?: unknown })?.code === 'pskill_export_failed') throw error
    throw pskillError('pskill_export_failed', error instanceof Error ? error.message : 'Failed to write exported ZIP')
  }
}

async function allocateFallbackExportPath(defaultFileName: string): Promise<string> {
  const root = exportFallbackDirOverride ?? path.join(homedir(), 'Downloads')
  await mkdir(root, { recursive: true })
  const realRoot = await realpath(root)
  const ext = path.extname(defaultFileName)
  const stem = ext ? defaultFileName.slice(0, -ext.length) : defaultFileName
  for (let ordinal = 0; ordinal < 100; ordinal += 1) {
    const name = ordinal === 0 ? defaultFileName : `${stem} (${ordinal + 1})${ext}`
    const candidate = path.join(realRoot, name)
    try {
      await lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate
      throw error
    }
  }
  throw pskillError('pskill_export_failed', `No free download slot for ${defaultFileName}`)
}

async function resolveExportSavePath(
  deps: HandlerDeps,
  ctx: RequestContext,
  options: { defaultFileName: string },
): Promise<string | null> {
  if (typeof deps.showSaveDialog === 'function') {
    return deps.showSaveDialog({
      defaultFileName: options.defaultFileName,
      filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
      webContentsId: ctx.webContentsId,
    })
  }
  return allocateFallbackExportPath(options.defaultFileName)
}

function validateInlineFilesOrArchive(
  input: {
    files?: Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }>
    archiveBase64?: string
  },
  policy: ProjectSkillArchivePolicy,
): void {
  if (input.files) {
    const rawFiles = input.files.map(file => {
      const bytes = file.encoding === 'base64'
        ? Uint8Array.from(Buffer.from(file.content, 'base64'))
        : new TextEncoder().encode(file.content)
      return { path: file.path, bytes }
    })
    try {
      validateProjectSkillFiles(rawFiles, policy)
    } catch (error) {
      throw mapArchiveValidationFailure(error, policy)
    }
  }
}

// ============================================================================
// Public Service Operations (called by RPC handlers)
// ============================================================================

export async function pskillList(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillListIpcInput,
): Promise<ListProjectSkillsResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  let response: ListProjectSkillsResponse | { notModified: true; revision: string | null }
  try {
    response = await theAdmin().listProjectSkills(input.projectId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  if ('notModified' in response) {
    throw pskillError('pskill_service_unavailable', 'Unexpected 304 response without conditional header')
  }

  invalidateProjectSkillProposalsReconciliationCache(input.projectId, scope.accountId)
  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, response, scope.accountId)
  return response
}

// ============================================================================
// POO-306 D2 — the composer's callable-skill directory (pskill:listCallable)
// ============================================================================

/**
 * Maps one entry of the turn loader's merged catalog to the wire shape.
 * Exported pure for the isolated suite; every field is derived from the
 * LoadedSkill itself — disabled skills and same-slug-shadowed space skills
 * never reach this function (the catalog already dropped them).
 */
export function toProjectCallableSkill(skill: LoadedSkill): ProjectCallableSkill {
  return {
    slug: skill.slug,
    name: skill.metadata.name,
    description: skill.metadata.description ?? '',
    icon: skill.metadata.icon ?? null,
    source: skill.projectSkill ? 'project' : 'space',
    skillId: skill.projectSkill?.id ?? null,
    // The canonical installation metadata carries no displayable space name
    // (only subject ids); the nullable key stays reserved for a future
    // source of one.
    spaceName: null,
  }
}

/**
 * POO-403 U2: maps the bundled system skill (polo-skill-creator) to the same
 * wire shape. It has no project-skill row and no owning space — it lives in
 * the app bundle and is read-only, so both ids stay null and the renderer
 * treats it as a separate "system" surface.
 */
export function toSystemCallableSkill(loaded: LoadedSkill): ProjectCallableSkill {
  return {
    slug: loaded.slug,
    name: loaded.metadata.name,
    description: loaded.metadata.description ?? '',
    icon: loaded.metadata.icon ?? null,
    source: 'system',
    skillId: null,
    spaceName: null,
  }
}

/**
 * POO-306 D2: the read-only "nameable in THIS project" directory for the
 * composer ('+' menu / '$' panel). Loads through the SAME turn loader the
 * model uses (`loadEnterpriseProjectSkillCatalog`), so what the picker lists
 * is exactly what a `[skill:slug]` mention resolves. Scope construction and
 * re-verification mirror the `canonicalSkills.load` callback / the POO-293
 * per-message catalog load (trusted scope + fence generation + post-await
 * CAS); a read-only (non-active) space loads nothing.
 */
export async function pskillListCallableSkills(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillListCallableIpcInput,
): Promise<ProjectSkillListCallableResult> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  const generation = getRuntimeFenceGeneration()
  const canonicalScope: CanonicalSkillScope = {
    accountId: scope.accountId,
    productSpaceId: scope.space.id,
    fenceGeneration: generation,
  }
  // Same rule as the turn loader's resolveCanonicalSkillContext gate: a
  // read-only space starts no turns and names no skills. The runtime fences
  // are checked too — aligned with `assertWritable` (复查 P3): an offline
  // read-only runtime or a restricted space serves the same empty directory,
  // without implying the reader-backed `scope.space.accessMode` is the only
  // authority.
  if (isRuntimeOfflineReadOnly()
    || scope.space.accessMode !== 'active'
    || isRuntimeProductSpaceRestricted(scope.space.id)) {
    return { skills: [] }
  }

  const catalog = await loadEnterpriseProjectSkillCatalog({
    workspaceRootPath: scope.workspace.rootPath,
    projectId: input.projectId,
    scope: canonicalScope,
    // Honor the service-level test seam for space-skill injection; production
    // callers keep the catalog's own canonical loader (same as session turns).
    ...(spaceSkillsLoaderOverride ? { loadSpaceSkills: spaceSkillsLoaderOverride } : {}),
  })
  assertScopeCurrent(scope)
  // POO-293 patch A3/A4 degradation: when the project-skill list is unusable
  // the catalog degrades to space skills only — presenting that as the
  // picker's truth would silently hide real project skills, so the channel
  // refuses instead and the renderer keeps its previous list + retry.
  if (catalog.projectListUnavailable) {
    throw pskillError('pskill_service_unavailable', 'Project skill list is currently unavailable')
  }

  const skills = catalog.callable.map(toProjectCallableSkill)
  // POO-403 U2: the bundled system skill is appended last so it always sits
  // after project and space skills. Skip it when the bundle is missing or a
  // same-slug project/space skill already owns the name (the user's own
  // skill wins, mirroring the bundled-tier fallback precedence).
  if (!skills.some(skill => skill.slug === SYSTEM_SKILL_CREATOR_SLUG)) {
    const systemSkill = loadBundledSkill(SYSTEM_SKILL_CREATOR_SLUG)
    if (systemSkill) {
      skills.push(toSystemCallableSkill(systemSkill))
    }
  }
  return { skills }
}

async function resolveSafeProjectedSkillDir(
  workspaceRootPath: string,
  projectId: string,
  slug: string,
): Promise<{ realSkillsRoot: string; realSkillDir: string; skillDir: string }> {
  const skillsRoot = projectSkillsProjectionRoot(workspaceRootPath, projectId)
  const resolvedRoot = path.resolve(skillsRoot)
  const skillDir = path.resolve(resolvedRoot, slug)
  const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  if (!skillDir.startsWith(rootWithSep) || path.dirname(skillDir) !== resolvedRoot) {
    throw pskillError('pskill_validation_error', 'Skill path escaped projection root')
  }

  // Verify every path segment under workspaceRootPath is a real directory, not a symlink.
  const projectSessionsDir = path.resolve(workspaceRootPath, 'project-sessions')
  const projectStoreDir = path.resolve(projectSessionsDir, projectId)
  for (const dirCandidate of [projectSessionsDir, projectStoreDir, resolvedRoot, skillDir]) {
    let dirStat: Awaited<ReturnType<typeof lstat>>
    try {
      dirStat = await lstat(dirCandidate)
    } catch {
      throw pskillError('pskill_not_found', `Projected skill directory not found for '${slug}'`)
    }
    if (dirStat.isSymbolicLink()) {
      throw pskillError('pskill_validation_error', `Symbolic link is not allowed in projection path for '${slug}'`)
    }
    if (!dirStat.isDirectory()) {
      throw pskillError('pskill_not_found', `Projected skill directory not found for '${slug}'`)
    }
  }

  let realSkillsRoot: string
  let realSkillDir: string
  try {
    realSkillsRoot = await realpath(resolvedRoot)
    realSkillDir = await realpath(skillDir)
  } catch {
    throw pskillError('pskill_not_found', `Projected skill directory not found for '${slug}'`)
  }
  const realRootWithSep = realSkillsRoot.endsWith(path.sep) ? realSkillsRoot : `${realSkillsRoot}${path.sep}`
  if (
    !realSkillDir.startsWith(realRootWithSep)
    || path.dirname(realSkillDir) !== realSkillsRoot
    || path.basename(realSkillDir) !== slug
  ) {
    throw pskillError('pskill_validation_error', 'Projected skill directory escaped projection root')
  }
  return { realSkillsRoot, realSkillDir, skillDir }
}

/**
 * Reads the projected `SKILL.md` source directly from the local projection
 * directory (`{projectSessionStoreRoot}/skills/<slug>/SKILL.md`).
 * Never triggers a ZIP export/unpack on miss — returns `pskill_not_found` so
 * the renderer can prompt the user to retry after sync completes.
 */
export async function pskillGetSource(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillGetSourceIpcInput,
): Promise<ProjectSkillGetSourceResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  if (!PROJECT_SKILL_SLUG_PATTERN.test(input.slug)) {
    throw pskillError('pskill_validation_error', 'Invalid project skill slug')
  }

  const { realSkillsRoot, realSkillDir, skillDir } = await resolveSafeProjectedSkillDir(
    scope.workspace.rootPath,
    input.projectId,
    input.slug,
  )

  const skillMdPath = path.join(skillDir, 'SKILL.md')
  let content: string
  try {
    const fileStat = await lstat(skillMdPath)
    if (fileStat.isSymbolicLink()) {
      throw pskillError('pskill_validation_error', `Symbolic link is not allowed for '${input.slug}/SKILL.md'`)
    }
    if (!fileStat.isFile()) {
      throw pskillError('pskill_not_found', `Projected SKILL.md not found for '${input.slug}'`)
    }
    const realSkillMd = await realpath(skillMdPath)
    const realSkillDirWithSep = realSkillDir.endsWith(path.sep) ? realSkillDir : `${realSkillDir}${path.sep}`
    const realRootWithSep = realSkillsRoot.endsWith(path.sep) ? realSkillsRoot : `${realSkillsRoot}${path.sep}`
    if (!realSkillMd.startsWith(realSkillDirWithSep) || !realSkillMd.startsWith(realRootWithSep)) {
      throw pskillError('pskill_validation_error', 'Projected SKILL.md escaped projection root')
    }
    content = await readFile(realSkillMd, 'utf-8')
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    if (code === 'pskill_not_found' || code === 'pskill_validation_error') throw error
    throw pskillError('pskill_not_found', `Projected SKILL.md not found for '${input.slug}'`)
  }
  assertScopeCurrent(scope)
  return { content }
}

/**
 * Reads all files in the local projection directory
 * (`{projectSessionStoreRoot}/skills/<slug>/`) so the renderer can submit the
 * complete package file set when saving SKILL.md source edits without dropping
 * companion files.
 */
export async function pskillGetFiles(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillGetFilesIpcInput,
): Promise<ProjectSkillGetFilesResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  if (!PROJECT_SKILL_SLUG_PATTERN.test(input.slug)) {
    throw pskillError('pskill_validation_error', 'Invalid project skill slug')
  }

  const { realSkillDir } = await resolveSafeProjectedSkillDir(
    scope.workspace.rootPath,
    input.projectId,
    input.slug,
  )

  const collected = await readLocalSkillDirectory(realSkillDir, HARD_PROJECT_SKILL_ARCHIVE_POLICY)
  collected.sort((a, b) => a.path.localeCompare(b.path))
  assertScopeCurrent(scope)
  return {
    files: collected.map(file => ({
      path: file.path,
      contentBase64: Buffer.from(file.bytes).toString('base64'),
    })),
  }
}

export async function pskillCreate(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillCreateIpcInputUnion,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  // POO-331 S6: the draft branch — the draft card sends the staged draft id
  // plus the (possibly user-edited) display fields; the package bytes are
  // re-read server-side from the registered source path.
  if ('draftId' in input) {
    return pskillCreateFromDraft(deps, scope, input)
  }

  const parsedPayload = parsePskillInput(CreateProjectSkillInputSchema, input.input)
  const policy = await resolveRuntimeProjectSkillPolicy()
  assertScopeCurrent(scope)
  validateInlineFilesOrArchive(parsedPayload, policy)
  if (parsedPayload.archiveBase64) {
    const archiveBytes = Uint8Array.from(Buffer.from(parsedPayload.archiveBase64, 'base64'))
    try {
      await extractAndValidateProjectSkillArchive({ archiveBytes, slug: parsedPayload.slug, policy })
    } catch (error) {
      throw mapArchiveValidationFailure(error, policy)
    }
  }

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().createProjectSkill(input.projectId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

/**
 * POO-331 S6 — the draft branch of `pskill:create` (D4). Re-validates the
 * scope, resolves the staged draft (unknown / expired / scope drift all answer
 * `pskill_draft_changed`), re-reads the package from the staged source path
 * with the exact page-import gates, and compares content hashes — a package
 * that moved or changed between staging and confirmation never reaches the
 * project (R7). On match it creates with the「对话创建」source ('chat') and
 * consumes the registration.
 */
async function pskillCreateFromDraft(
  deps: HandlerDeps,
  scope: ProjectSkillsScope,
  input: ProjectSkillCreateFromDraftIpcInput,
): Promise<ProjectSkillMutationResponse> {
  const draft = getProjectSkillDraft(input.draftId, {
    workspaceId: input.workspaceId,
    productSpaceId: input.productSpaceId,
    projectId: input.projectId,
  })
  if (!draft) {
    throw pskillError('pskill_draft_changed', 'The staged skill draft is no longer available (expired, scope changed, or the app restarted); ask the agent to propose the skill again')
  }

  assertScopeCurrent(scope)
  const loaded = await loadAndValidateLocalSkillPackage(draft.sourcePath)
  const reloadedHash = computeProjectSkillFilesHash(loaded.files)
  if (reloadedHash !== draft.contentHash) {
    throw pskillError('pskill_draft_changed', 'The staged skill package changed since the draft was proposed; ask the agent to propose the skill again')
  }

  const payload = parsePskillInput(CreateProjectSkillInputSchema, {
    slug: input.input.slug,
    ...(input.input.name?.trim() ? { name: input.input.name.trim() } : { name: draft.name }),
    description: draft.description,
    ...(draft.icon ? { icon: draft.icon } : {}),
    source: 'chat',
    files: loaded.files.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().createProjectSkill(input.projectId, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  consumeProjectSkillDraft(input.draftId)
  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

export async function pskillUpdate(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillUpdateIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const parsedPayload = parsePskillInput(UpdateProjectSkillInputSchema, input.input)
  const policy = await resolveRuntimeProjectSkillPolicy()
  assertScopeCurrent(scope)
  validateInlineFilesOrArchive(parsedPayload, policy)
  if (parsedPayload.archiveBase64) {
    const archiveBytes = Uint8Array.from(Buffer.from(parsedPayload.archiveBase64, 'base64'))
    try {
      await extractAndValidateProjectSkillArchive({ archiveBytes, policy })
    } catch (error) {
      throw mapArchiveValidationFailure(error, policy)
    }
  }

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().updateProjectSkill(input.projectId, input.skillId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

export async function pskillDelete(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillDeleteIpcInput,
): Promise<DeleteProjectSkillResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  let response: DeleteProjectSkillResponse
  try {
    response = await theAdmin().deleteProjectSkill(input.projectId, input.skillId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

export async function pskillSetEnablement(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillSetEnablementIpcInput,
): Promise<SetProjectSkillEnablementResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const parsedPayload = parsePskillInput(SetProjectSkillEnablementInputSchema, input.input)

  let response: SetProjectSkillEnablementResponse
  try {
    response = await theAdmin().setProjectSkillEnablement(input.projectId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  return response
}

export async function pskillExport(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillExportIpcInput,
): Promise<ProjectSkillExportResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  const defaultFileName = sanitizeExportFileName(
    input.suggestedFileName ?? `${input.skillId}.zip`,
    'project-skill.zip',
  )
  const destination = await resolveExportSavePath(deps, ctx, {
    defaultFileName,
  })
  if (!destination) return { canceled: true }
  assertScopeCurrent(scope)

  let exported: Awaited<ReturnType<ProjectSkillsAdmin['exportProjectSkill']>>
  try {
    exported = await theAdmin().exportProjectSkill(input.projectId, input.skillId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  if ('notModified' in exported) {
    throw pskillError('pskill_export_failed', 'Unexpected 304 response while exporting project skill')
  }

  const savedPath = await writeExportBytesAtomic(destination, exported.bytes)
  return {
    canceled: false,
    savedPath,
    sizeBytes: exported.bytes.byteLength,
    checksum: exported.checksum,
  }
}

export async function pskillExportAll(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillExportAllIpcInput,
): Promise<ProjectSkillExportResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  const defaultFileName = sanitizeExportFileName(
    input.suggestedFileName ?? `${input.projectId}-skills.zip`,
    'project-skills.zip',
  )
  const destination = await resolveExportSavePath(deps, ctx, {
    defaultFileName,
  })
  if (!destination) return { canceled: true }
  assertScopeCurrent(scope)

  let exported: Awaited<ReturnType<ProjectSkillsAdmin['exportAllProjectSkills']>>
  try {
    exported = await theAdmin().exportAllProjectSkills(input.projectId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  if ('notModified' in exported) {
    throw pskillError('pskill_export_failed', 'Unexpected 304 response while exporting project skills')
  }

  const savedPath = await writeExportBytesAtomic(destination, exported.bytes)
  return {
    canceled: false,
    savedPath,
    sizeBytes: exported.bytes.byteLength,
    revision: exported.revision,
  }
}

/**
 * POO-331 S1: the load-and-validate half of the local import, extracted
 * verbatim from `pskillImportFromLocal` so the chat-side orchestrator
 * (`installProjectSkillFromLocal`) and the inspect tool run the EXACT same
 * package gates as the skills page: lstat → symlink refusal → zip vs folder
 * dispatch → runtime policy limits → structural + SKILL.md validation.
 * Purely local reads — nothing is published, written, or uploaded here.
 */
interface LoadedLocalSkillPackage {
  files: Array<{ path: string; bytes: Uint8Array }>
  skillMdContent: string
  inferredSlug: string | undefined
}

/**
 * Chat attachments are stored on disk as `<uuid>_<originalName>` (see the
 * `files` RPC store path) inside the session's attachments dir. That prefix is
 * per-send random: a skill slug derived from it can never match across
 * installs, so the same-name conflict question (POO-331) would never fire and
 * every re-install of the SAME package would silently create a duplicate
 * skill. Strip it before the stored basename becomes a slug candidate; plain
 * package names and real `<slug>/SKILL.md` archive roots are untouched.
 */
function stripStoredAttachmentPrefix(rawName: string): string {
  return rawName.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_/i, "")
}

async function loadAndValidateLocalSkillPackage(sourcePath: string): Promise<LoadedLocalSkillPackage> {
  let sourceStat: Awaited<ReturnType<typeof lstat>>
  try {
    sourceStat = await lstat(sourcePath)
  } catch {
    throw pskillImportError('pskill_import_read_failed', `Unable to read local skill source: ${sourcePath}`, { reason: 'read_failed' })
  }
  if (sourceStat.isSymbolicLink()) {
    throw pskillImportError('pskill_invalid_package', 'Symbolic links cannot be imported as project skills', { reason: 'symlink_source' })
  }

  let validatedFiles: Array<{ path: string; bytes: Uint8Array }>
  let skillMdContent: string
  let inferredSlug: string | undefined

  const policy = await resolveRuntimeProjectSkillPolicy()

  if (sourceStat.isFile()) {
    if (!sourcePath.toLowerCase().endsWith('.zip')) {
      throw pskillImportError('pskill_invalid_package', 'Local skill file import requires a .zip archive or a skill folder', { reason: 'unsupported_source' })
    }
    if (sourceStat.size === 0 || sourceStat.size > policy.maxArchiveBytes) {
      throw pskillImportError(
        'pskill_payload_too_large',
        `ZIP archive must be between 1 and ${policy.maxArchiveBytes} bytes`,
        {
          reason: 'archive_too_large',
          actual: sourceStat.size,
          limit: policy.maxArchiveBytes,
          limits: policyToFailureLimits(policy),
        },
      )
    }
    let archiveBytes: Uint8Array
    try {
      const buf = await readFile(sourcePath)
      archiveBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    } catch {
      throw pskillImportError('pskill_import_read_failed', `Failed to read ZIP file: ${sourcePath}`, { reason: 'read_failed' })
    }
    try {
      const extracted = await extractAndValidateProjectSkillArchive({ archiveBytes, policy })
      validatedFiles = extracted.files
      skillMdContent = extracted.skillMdContent
      inferredSlug = extracted.inferredSlug ?? stripStoredAttachmentPrefix(path.basename(sourcePath, path.extname(sourcePath)))
    } catch (error) {
      throw mapArchiveValidationFailure(error, policy)
    }
  } else if (sourceStat.isDirectory()) {
    const rawFiles = await readLocalSkillDirectory(sourcePath, policy)
    try {
      const validated = validateProjectSkillFiles(rawFiles, policy)
      validatedFiles = validated.files
      skillMdContent = validated.skillMdContent
      inferredSlug = stripStoredAttachmentPrefix(path.basename(sourcePath))
    } catch (error) {
      throw mapArchiveValidationFailure(error, policy)
    }
  } else {
    throw pskillImportError('pskill_invalid_package', 'Import source must be a .zip file or a directory', { reason: 'unsupported_source' })
  }

  return { files: validatedFiles, skillMdContent, inferredSlug }
}

export async function pskillImportFromLocal(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillImportFromLocalIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const loaded = await loadAndValidateLocalSkillPackage(input.sourcePath)
  assertScopeCurrent(scope)
  const { files: validatedFiles, skillMdContent, inferredSlug } = loaded

  const frontmatter = parseFrontmatterMetadata(skillMdContent)
  const slug = input.slug ?? normalizeSlugCandidate(inferredSlug ?? frontmatter.name ?? '')
  if (!slug || !PROJECT_SKILL_SLUG_PATTERN.test(slug)) {
    throw pskillImportError('pskill_validation_error', 'Unable to determine a valid kebab-case skill slug; please provide one explicitly', { reason: 'slug_invalid' })
  }

  const payload = parsePskillInput(CreateProjectSkillInputSchema, {
    slug,
    ...(input.name ?? frontmatter.name ? { name: input.name ?? frontmatter.name } : {}),
    ...(input.description ?? frontmatter.description ? { description: input.description ?? frontmatter.description } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : frontmatter.icon ? { icon: frontmatter.icon } : {}),
    source: 'import',
    files: validatedFiles.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().createProjectSkill(input.projectId, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

// ============================================================================
// POO-331 S1 — chat-side install orchestration (inspect_project_skill /
// install_project_skill tool backing). Fresh and rename installs mirror the
// page import (`pskillImportFromLocal`); the overwrite resolution rides the
// extracted `publishOrSubmitSkillVersion`, i.e. the EXACT two paths of the
// page's "submit local copy" — direct editors publish, everyone else submits
// a pending proposal with a required change note (enterprise projects only).
// Never `pskillUpdate`.
// ============================================================================

export interface ProjectSkillChatInstallInput {
  workspaceId: string
  productSpaceId: string
  projectId: string
  /** Absolute local path to a `.zip` archive or a skill folder containing SKILL.md. */
  sourcePath: string
  /** Rename resolution: install under a slug derived from this display name. */
  newName?: string
  /** Overwrite resolution: publish/submit a new version onto this existing skill id. */
  overwriteSkillId?: string
  /** Required for the proposal path (a member without direct-edit rights). */
  note?: string
  /**
   * POO-331 S3 / D6: when the install rides a decision token, the token's
   * manifest hash is passed here and re-compared against the freshly loaded
   * package BEFORE anything is written — a changed source (R7) fails with the
   * structured `pskill_decision_changed` code instead of installing mutated
   * content.
   */
  expectedContentHash?: string
}

export type ProjectSkillChatInstallResult =
  | {
    status: 'installed'
    mode: 'created' | 'published' | 'proposed'
    skill: { id: string; slug: string; name: string; version: number }
    fileCount: number
  }
  | {
    /** Slug pre-check hit an existing skill — a pending decision, NOT an error. */
    status: 'conflict'
    slug: string
    /** Display name derived from the incoming package (SKILL.md frontmatter or slug). */
    incomingName: string
    fileCount: number
    existing: { skillId: string; slug: string; name: string; version: number; canDirectEdit: boolean }
    suggestedSlug: string
    /**
     * POO-331 S3 / D6: the staged set's content hash + path/size manifest —
     * the decision token's EXACT清单. Execution re-loads the package and
     * compares this hash before writing anything.
     */
    contentHash: string
    totalBytes: number
    files: Array<{ path: string; sizeBytes: number }>
  }

/**
 * Deterministic conflict-free slug suggestion: `-2`…`-50` suffixes on the
 * conflicting base (truncation-safe against the 64-char slug cap), then a
 * stable content digest suffix as the last resort.
 */
function suggestAlternativeProjectSkillSlug(takenSlugs: ReadonlySet<string>, baseSlug: string): string {
  for (let n = 2; n <= 50; n += 1) {
    const suffix = `-${n}`
    const base = baseSlug.slice(0, PROJECT_SKILL_SLUG_MAX_CHARS - suffix.length).replace(/-+$/g, '')
    const candidate = `${base}${suffix}`
    if (PROJECT_SKILL_SLUG_PATTERN.test(candidate) && !takenSlugs.has(candidate)) {
      return candidate
    }
  }
  const digest = createHash('sha256').update(baseSlug).digest('hex').slice(0, 6)
  const base = baseSlug.slice(0, PROJECT_SKILL_SLUG_MAX_CHARS - digest.length - 1).replace(/-+$/g, '')
  return `${base}-${digest}`
}

/**
 * POO-331 S3 / D13 #8: the rename pre-check's slug availability probe. Runs
 * the FULL skills scope gate (fresh trusted token, fence binding, requested
 * -space equality — the same gate execution will re-run) and returns the
 * project's current slug set, so an answer whose derived slug is ALREADY
 * taken is refused BEFORE the token is consumed and the question stays
 * pending in the form ("换个名字" re-ask).
 */
export async function listProjectSkillSlugSet(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: { workspaceId: string; productSpaceId: string; projectId: string },
): Promise<Set<string>> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  const list = await fetchFreshProjectSkillList(scope, input.projectId)
  assertScopeCurrent(scope)
  return new Set(list.skills.map(row => row.slug))
}

export async function installProjectSkillFromLocal(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillChatInstallInput,
): Promise<ProjectSkillChatInstallResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const loaded = await loadAndValidateLocalSkillPackage(input.sourcePath)
  assertScopeCurrent(scope)
  const frontmatter = parseFrontmatterMetadata(loaded.skillMdContent)

  // POO-331 S3 / D6: token-bound installs re-compare the freshly loaded set
  // against the decision token's manifest hash BEFORE anything is written —
  // a source that changed between ask and answer can never install (R7).
  if (input.expectedContentHash !== undefined) {
    const actualHash = computeProjectSkillFilesHash(loaded.files)
    if (actualHash !== input.expectedContentHash) {
      // POO-331 S3 / D6: the stable `pskill_decision_changed` code is what the
      // executor maps onto the fixed `manifest_changed` reason vocabulary.
      throw Object.assign(
        new Error('The local skill package changed since the user was asked; nothing was installed'),
        { code: 'pskill_decision_changed' },
      )
    }
  }

  const list = await fetchFreshProjectSkillList(scope, input.projectId)

  // Overwrite resolution: publish (direct editors) or propose (members) a new
  // version onto the EXISTING skill — never a create, never `pskillUpdate`.
  if (input.overwriteSkillId) {
    const skill = findSkillInList(list, input.overwriteSkillId)
    const result = await publishOrSubmitSkillVersion(deps, scope, input.projectId, skill, skill.version, loaded.files, input.note)
    if (result.mode === 'published') {
      return {
        status: 'installed',
        mode: 'published',
        skill: {
          id: result.response.skill.id,
          slug: result.response.skill.slug,
          name: result.response.skill.name,
          version: result.response.skill.version,
        },
        fileCount: loaded.files.length,
      }
    }
    return {
      status: 'installed',
      mode: 'proposed',
      skill: {
        id: result.proposal.skillId,
        slug: result.proposal.slug,
        name: result.proposal.skillName,
        version: result.proposal.baseVersion,
      },
      fileCount: loaded.files.length,
    }
  }

  // Fresh or rename install. An explicit new name derives its slug through the
  // shared `deriveProjectSkillSlug` (the same rule as the skills page rename);
  // otherwise the package itself drives the slug exactly like the page import.
  const newName = input.newName?.trim()
  const slug = newName
    ? deriveProjectSkillSlug(newName)
    : normalizeSlugCandidate(loaded.inferredSlug ?? frontmatter.name ?? '')
  if (!slug || !PROJECT_SKILL_SLUG_PATTERN.test(slug)) {
    throw pskillImportError('pskill_validation_error', 'Unable to determine a valid kebab-case skill slug; please provide one explicitly', { reason: 'slug_invalid' })
  }

  const displayName = newName ?? frontmatter.name

  const existing = list.skills.find(candidate => candidate.slug === slug)
  if (existing) {
    // POO-331: a same-slug skill is a pending decision, not a throw — the
    // tool layer surfaces it as a structured conflict result (the app-ask
    // hand-off lands in the next batch). POO-331 S3: the result now carries
    // the exact manifest (hash + path/sizes) the decision token binds.
    return {
      status: 'conflict',
      slug,
      incomingName: displayName ?? slug,
      fileCount: loaded.files.length,
      existing: {
        skillId: existing.id,
        slug: existing.slug,
        name: existing.name,
        version: existing.version,
        canDirectEdit: existing.canDirectEdit,
      },
      suggestedSlug: suggestAlternativeProjectSkillSlug(new Set(list.skills.map(row => row.slug)), slug),
      contentHash: computeProjectSkillFilesHash(loaded.files),
      totalBytes: loaded.files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
      files: loaded.files.map(file => ({ path: file.path, sizeBytes: file.bytes.byteLength })),
    }
  }

  const payload = parsePskillInput(CreateProjectSkillInputSchema, {
    slug,
    ...(displayName ? { name: displayName } : {}),
    ...(frontmatter.description ? { description: frontmatter.description } : {}),
    ...(frontmatter.icon ? { icon: frontmatter.icon } : {}),
    source: 'import',
    files: loaded.files.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().createProjectSkill(input.projectId, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return {
    status: 'installed',
    mode: 'created',
    skill: {
      id: response.skill.id,
      slug: response.skill.slug,
      name: response.skill.name,
      version: response.skill.version,
    },
    fileCount: loaded.files.length,
  }
}

/** One package file in the inspect summary — path + size, NEVER content. */
export interface ProjectSkillPackageFileSummary {
  path: string
  sizeBytes: number
}

export interface ProjectSkillPackageSummary {
  name: string
  description: string
  icon?: string
  files: ProjectSkillPackageFileSummary[]
  totalBytes: number
}

/**
 * POO-331 S2: read-only local package summary for the inspect tool — the
 * EXACT page-import load/validate gates, then metadata + a path/size manifest.
 * Performs no write and never returns file contents.
 */
export async function inspectLocalSkillPackageSummary(sourcePath: string): Promise<ProjectSkillPackageSummary> {
  const loaded = await loadAndValidateLocalSkillPackage(sourcePath)
  const meta = parseFrontmatterMetadata(loaded.skillMdContent)
  const files = loaded.files.map(file => ({ path: file.path, sizeBytes: file.bytes.byteLength }))
  return {
    name: meta.name ?? loaded.inferredSlug ?? 'skill',
    description: meta.description ?? '',
    ...(meta.icon ? { icon: meta.icon } : {}),
    files,
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
  }
}

// ============================================================================
// POO-331 S6 — draft staging for `propose_project_skill`. The tool hands over
// the package's LOCATION plus display fields; this half loads and validates
// the package with the exact page-import gates, registers the draft in the
// main-process registry (24h TTL), and returns the manifest the draft event
// carries: paths + sizes and one bounded SKILL.md preview — never bytes.
// ============================================================================

export interface StageProjectSkillDraftInput {
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  sourcePath: string
  /** Display name from the tool call (what the draft card shows). */
  name: string
  /** Description from the tool call (what the draft card shows). */
  description: string
  icon?: string
}

export interface StagedProjectSkillDraftSummary {
  draftId: string
  fileCount: number
  totalBytes: number
  /** SKILL.md text preview, capped at PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS. */
  skillMdPreview: string
  files: Array<{ path: string; sizeBytes: number }>
}

/**
 * Loads and validates the local package, registers the draft (main-process
 * memory, 24h), and returns the event-facing summary. NO disk or DB write —
 * the package bytes stay untouched at `sourcePath`; the save branch re-reads
 * them and compares hashes.
 */
export async function stageProjectSkillDraft(input: StageProjectSkillDraftInput): Promise<StagedProjectSkillDraftSummary> {
  const loaded = await loadAndValidateLocalSkillPackage(input.sourcePath)
  const files = loaded.files.map(file => ({ path: file.path, sizeBytes: file.bytes.byteLength }))
  const contentHash = computeProjectSkillFilesHash(loaded.files)
  const draftId = randomUUID()
  registerProjectSkillDraft({
    draftId,
    sessionId: input.sessionId,
    workspaceId: input.workspaceId,
    productSpaceId: input.productSpaceId,
    projectId: input.projectId,
    name: input.name,
    description: input.description,
    ...(input.icon ? { icon: input.icon } : {}),
    sourcePath: input.sourcePath,
    contentHash,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    skillMdPreview: loaded.skillMdContent.slice(0, PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS),
    files,
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + PROJECT_SKILL_DRAFT_TTL_MS,
  })
  return {
    draftId,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    skillMdPreview: loaded.skillMdContent.slice(0, PROJECT_SKILL_DRAFT_PREVIEW_MAX_CHARS),
    files,
  }
}

/**
 * Lists installed personal skills under `~/.agents/skills` (GLOBAL_AGENT_SKILLS_DIR)
 * so the user can explicitly pick one to copy into the project.
 * Strictly read-only picker — personal skills are NEVER loaded into enterprise
 * sessions or linked after import.
 */
export async function pskillListPersonalSkills(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillListPersonalSkillsIpcInput,
): Promise<ProjectSkillListPersonalSkillsResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  const root = personalSkillsRoot()
  let rootReal: string
  try {
    const rootStat = await stat(root)
    if (!rootStat.isDirectory()) return { skills: [] }
    rootReal = await realpath(root)
  } catch {
    return { skills: [] }
  }

  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(rootReal, { withFileTypes: true })
  } catch {
    return { skills: [] }
  }

  const policy = await resolveRuntimeProjectSkillPolicy()
  const summaries: ProjectSkillPersonalSkillSummary[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    const skillDir = path.join(rootReal, entry.name)
    try {
      const files = await readLocalSkillDirectory(skillDir, policy)
      const validated = validateProjectSkillFiles(files, policy)
      const frontmatter = parseFrontmatterMetadata(validated.skillMdContent)
      summaries.push({
        slug: entry.name,
        name: frontmatter.name ?? entry.name,
        description: frontmatter.description ?? '',
        ...(frontmatter.icon ? { icon: frontmatter.icon } : {}),
        fileCount: validated.files.length,
        totalBytes: validated.expandedBytes,
      })
    } catch {
      // Skip invalid or unreadable personal skill directories.
    }
  }

  summaries.sort((a, b) => a.slug.localeCompare(b.slug))
  assertScopeCurrent(scope)
  return { skills: summaries }
}

/**
 * One-time explicit copy of a chosen personal skill from `~/.agents/skills/<personalSlug>`
 * into the enterprise project via `createProjectSkill(source: 'import')`.
 * After import, the project skill is completely independent — edits or deletions
 * on either side never propagate to the other.
 */
export async function pskillImportFromPersonalSkills(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillImportFromPersonalIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  if (
    input.personalSlug.includes('/')
    || input.personalSlug.includes('\\')
    || input.personalSlug === '.'
    || input.personalSlug === '..'
    || input.personalSlug.includes('\0')
  ) {
    throw pskillError('pskill_validation_error', 'Invalid personal skill slug')
  }

  const root = personalSkillsRoot()
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch {
    throw pskillError('pskill_not_found', 'Personal skills directory is unavailable')
  }

  const candidateDir = path.resolve(rootReal, input.personalSlug)
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`
  if (!candidateDir.startsWith(rootWithSep)) {
    throw pskillError('pskill_validation_error', 'Personal skill path escaped personal skills root')
  }

  let candidateStat: Awaited<ReturnType<typeof lstat>>
  try {
    candidateStat = await lstat(candidateDir)
  } catch {
    throw pskillError('pskill_not_found', `Personal skill '${input.personalSlug}' was not found`)
  }
  if (!candidateStat.isDirectory() || candidateStat.isSymbolicLink()) {
    throw pskillError('pskill_invalid_package', `Personal skill '${input.personalSlug}' must be a regular directory`)
  }

  const policy = await resolveRuntimeProjectSkillPolicy()
  assertScopeCurrent(scope)
  const rawFiles = await readLocalSkillDirectory(candidateDir, policy)
  let validated: ReturnType<typeof validateProjectSkillFiles>
  try {
    validated = validateProjectSkillFiles(rawFiles, policy)
  } catch (error) {
    throw mapArchiveValidationFailure(error, policy)
  }

  const frontmatter = parseFrontmatterMetadata(validated.skillMdContent)
  const slug = input.targetSlug ?? normalizeSlugCandidate(input.personalSlug)
  if (!slug || !PROJECT_SKILL_SLUG_PATTERN.test(slug)) {
    throw pskillImportError('pskill_validation_error', 'Unable to derive a valid kebab-case slug; please specify targetSlug', { reason: 'slug_invalid' })
  }

  const payload = parsePskillInput(CreateProjectSkillInputSchema, {
    slug,
    ...(input.name ?? frontmatter.name ? { name: input.name ?? frontmatter.name } : {}),
    ...(input.description ?? frontmatter.description ? { description: input.description ?? frontmatter.description } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : frontmatter.icon ? { icon: frontmatter.icon } : {}),
    source: 'import',
    files: validated.files.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().createProjectSkill(input.projectId, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

/** Test-only cleanup helper for leftover temp directories if needed. */
export async function _cleanupExportTempForTests(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(() => {})
}

// ============================================================================
// POO-253 v2 — Collaborative editing service operations (local working copies,
// version history, change proposals, space-skill copy).
// ============================================================================

async function fetchFreshProjectSkillList(
  scope: ProjectSkillsScope,
  projectId: string,
): Promise<ListProjectSkillsResponse> {
  let response: ListProjectSkillsResponse | { notModified: true; revision: string | null }
  try {
    response = await theAdmin().listProjectSkills(projectId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  if ('notModified' in response) {
    throw pskillError('pskill_service_unavailable', 'Unexpected 304 response without conditional header')
  }
  return response
}

function findSkillInList(list: ListProjectSkillsResponse, skillId: string): ProjectSkillFromContract {
  const skill = list.skills.find(candidate => candidate.id === skillId)
  if (!skill) {
    throw pskillError('pskill_not_found', `Project skill '${skillId}' was not found`)
  }
  return skill
}

export async function pskillGetLocalState(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillListIpcInput,
): Promise<ProjectSkillGetLocalStateResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  const list = await fetchFreshProjectSkillList(scope, input.projectId)
  assertScopeCurrent(scope)

  invalidateProjectSkillProposalsReconciliationCache(input.projectId, scope.accountId)
  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, list, scope.accountId)
  const skills = await evaluateProjectSkillLocalStates({
    workspaceRootPath: scope.workspace.rootPath,
    projectId: input.projectId,
    skills: list.skills,
  })
  return { skills }
}

/**
 * POO-331 S1: the publish-or-submit half of "submit local copy", extracted
 * verbatim from `pskillSubmitLocalCopy` so the chat-side overwrite resolution
 * rides the SAME two paths as the skills page: a direct editor publishes a new
 * version (`publishProjectSkillVersion`), everyone else submits a pending
 * proposal that requires a change note (enterprise projects only). Never
 * `pskillUpdate`.
 */
async function publishOrSubmitSkillVersion(
  deps: HandlerDeps,
  scope: ProjectSkillsScope,
  projectId: string,
  skill: ProjectSkillFromContract,
  baseVersion: number,
  validatedFiles: Array<{ path: string; bytes: Uint8Array }>,
  note: string | undefined,
): Promise<ProjectSkillSubmitLocalCopyResult> {
  const submittedHash = computeProjectSkillFilesHash(validatedFiles)

  if (skill.canDirectEdit) {
    const payload = parsePskillInput(PublishProjectSkillVersionInputSchema, {
      baseVersion,
      ...(note !== undefined && note.trim().length > 0 ? { note } : {}),
      files: validatedFiles.map(file => ({
        path: file.path,
        content: Buffer.from(file.bytes).toString('base64'),
        encoding: 'base64' as const,
      })),
    })

    let response: ProjectSkillMutationResponse
    try {
      response = await theAdmin().publishProjectSkillVersion(projectId, skill.id, payload)
    } catch (error) {
      throw mapAdminFailure(error)
    }
    assertScopeCurrent(scope)

    // POO-253 v2 review fix: the server already accepted the publish — a
    // local record failure must be logged, not surfaced as a failed submit.
    try {
      await recordProjectSkillPublish({
        workspaceRootPath: scope.workspace.rootPath,
        projectId,
        skillId: skill.id,
        slug: skill.slug,
        version: response.skill.version,
        checksum: response.skill.checksum,
        cleanHash: submittedHash,
      })
    } catch (error) {
      deps.platform.logger?.warn(
        `[project-skills] failed to record publish state for skill ${skill.id}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
    await syncProjectionBestEffort(deps, scope.workspace.rootPath, projectId, undefined, scope.accountId)
    return { mode: 'published', response }
  }

  // POO-269 D7 (review fix): a personal project has no review flow, so a row
  // without `canDirectEdit` must NOT fall into the proposal path — refused
  // locally before any admin call, leaving no `local.pending` behind.
  assertEnterpriseSpaceForProposals(scope)

  const trimmedNote = note?.trim() ?? ''
  if (trimmedNote.length === 0) {
    throw pskillError('pskill_note_required', 'A change note is required when submitting a proposal')
  }
  const payload = parsePskillInput(SubmitProjectSkillProposalInputSchema, {
    baseVersion,
    note: trimmedNote,
    files: validatedFiles.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let submitted: Awaited<ReturnType<ProjectSkillsAdmin['submitProjectSkillProposal']>>
  try {
    submitted = await theAdmin().submitProjectSkillProposal(projectId, skill.id, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  // POO-253 v2 review fix: the server already accepted the proposal — a local
  // record failure must be logged, not surfaced as a failed submit.
  try {
    await recordProjectSkillProposalSubmission({
      workspaceRootPath: scope.workspace.rootPath,
      projectId,
      skillId: skill.id,
      slug: skill.slug,
      baseVersion,
      proposalId: submitted.proposal.id,
      note: submitted.proposal.note,
      submittedAt: submitted.proposal.submittedAt,
      submittedHash,
      submittedByAccountId: scope.accountId,
    })
  } catch (error) {
    deps.platform.logger?.warn(
      `[project-skills] failed to record proposal state for skill ${skill.id}:`,
      error instanceof Error ? error.message : String(error),
    )
  }
  invalidateProjectSkillProposalsReconciliationCache(projectId)
  await syncProjectionBestEffort(deps, scope.workspace.rootPath, projectId, undefined, scope.accountId)
  return { mode: 'proposed', proposal: submitted.proposal }
}

export async function pskillSubmitLocalCopy(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillSubmitLocalCopyIpcInput,
): Promise<ProjectSkillSubmitLocalCopyResult> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const list = await fetchFreshProjectSkillList(scope, input.projectId)
  const skill = findSkillInList(list, input.skillId)

  // Read + statically validate the machine-local working copy.
  const { realSkillDir } = await resolveSafeProjectedSkillDir(
    scope.workspace.rootPath,
    input.projectId,
    skill.slug,
  )
  const policy = await resolveRuntimeProjectSkillPolicy()
  assertScopeCurrent(scope)
  const rawFiles = await readLocalSkillDirectory(realSkillDir, policy)
  let validated: ReturnType<typeof validateProjectSkillFiles>
  try {
    validated = validateProjectSkillFiles(rawFiles, policy)
  } catch (error) {
    throw mapArchiveValidationFailure(error, policy)
  }

  // Revision precheck: the local copy must still be based on the current
  // server version — otherwise the member re-bases via "discard" first. A
  // copy whose local state cannot be evaluated (unknown base version,
  // unreadable content, missing SKILL.md, unfinished discard re-sync) is
  // refused outright so a stale copy can never bypass conflict protection.
  const [localState] = await evaluateProjectSkillLocalStates({
    workspaceRootPath: scope.workspace.rootPath,
    projectId: input.projectId,
    skills: [skill],
  })
  if (localState?.localError) {
    throw pskillError(
      'pskill_local_state_unknown',
      'The local copy state could not be verified; discard the local changes and try again',
    )
  }
  const baseVersion = localState?.baseVersion ?? skill.version
  if (localState?.serverHasNewerVersion || skill.version !== baseVersion) {
    throw pskillError(
      'pskill_revision_conflict',
      'The project skill has a newer version; discard your local changes and re-apply them on the latest version',
    )
  }
  assertScopeCurrent(scope)

  return publishOrSubmitSkillVersion(deps, scope, input.projectId, skill, baseVersion, validated.files, input.note)
}

export async function pskillDiscardLocalChanges(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillTargetIpcInput,
): Promise<ProjectSkillLocalState> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const list = await fetchFreshProjectSkillList(scope, input.projectId)
  const skill = findSkillInList(list, input.skillId)
  assertScopeCurrent(scope)

  await clearProjectSkillLocalState({
    workspaceRootPath: scope.workspace.rootPath,
    projectId: input.projectId,
    skillId: input.skillId,
    slug: skill.slug,
  })
  // Force a full re-download of the server version over the local directory.
  const syncResult = await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, list, scope.accountId)
  if (syncResult && syncResult.failed.some(f => f.skillId === input.skillId)) {
    // POO-253 v2 review fix: the discard could not restore the server copy —
    // the record deliberately keeps its version/cleanHash (forceResync), so
    // the caller must learn the copy is NOT back to a clean known state.
    throw pskillError(
      'pskill_service_unavailable',
      'The server copy could not be re-downloaded; your local changes were kept. Retry later.',
    )
  }

  const states = await evaluateProjectSkillLocalStates({
    workspaceRootPath: scope.workspace.rootPath,
    projectId: input.projectId,
    skills: [skill],
  })
  return states[0]!
}

export async function pskillListVersions(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillTargetIpcInput,
): Promise<ListProjectSkillVersionsResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  let response: ListProjectSkillVersionsResponse
  try {
    response = await theAdmin().listProjectSkillVersions(input.projectId, input.skillId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  return response
}

export async function pskillRollbackVersion(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillRollbackIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().rollbackProjectSkillVersion(input.projectId, input.skillId, input.version)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

export async function pskillListProposals(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillListIpcInput,
): Promise<ListProjectSkillProposalsResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertEnterpriseSpaceForProposals(scope)

  let response: ListProjectSkillProposalsResponse
  try {
    response = await theAdmin().listProjectSkillProposals(input.projectId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  invalidateProjectSkillProposalsReconciliationCache(input.projectId, scope.accountId)
  return response
}

export async function pskillGetProposalFiles(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillProposalTargetIpcInput,
): Promise<ProjectSkillProposalFilesResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertEnterpriseSpaceForProposals(scope)

  let response: ProjectSkillProposalFilesResponse
  try {
    response = await theAdmin().getProjectSkillProposalFiles(input.projectId, input.proposalId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  return response
}

export async function pskillDecideProposal(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillDecideProposalIpcInput,
): Promise<DecideProjectSkillProposalResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertEnterpriseSpaceForProposals(scope)
  assertWritable(scope)

  let response: DecideProjectSkillProposalResponse
  try {
    response = await theAdmin().decideProjectSkillProposal(input.projectId, input.proposalId, {
      decision: input.decision,
    })
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  // The next sync reconciles this machine's own pending-proposal record (the
  // reviewer and the submitter may be the same machine) before syncing. The
  // reconciliation cache must not serve a pre-decision snapshot.
  invalidateProjectSkillProposalsReconciliationCache(input.projectId)
  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}

export async function pskillCopySpaceSkillToProject(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillCopySpaceSkillIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  let spaceSkills: LoadedSkill[]
  try {
    spaceSkills = await loadInstalledSpaceSkills(scope.workspace.rootPath, scope)
  } catch (error) {
    // POO-253 v2 review fix: raw loader errors surface as a coded failure.
    throw pskillError(
      'pskill_service_unavailable',
      `Unable to load installed space skills: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const spaceSkill = spaceSkills.find(candidate => {
    if (!candidate.canonicalInstallation) return false
    return candidate.canonicalInstallation.slug === input.spaceSkillSlug
      || candidate.slug === input.spaceSkillSlug
  })
  if (!spaceSkill) {
    throw pskillError('pskill_not_found', `Installed space skill '${input.spaceSkillSlug}' was not found`)
  }

  const policy = await resolveRuntimeProjectSkillPolicy()
  assertScopeCurrent(scope)
  const rawFiles = await readLocalSkillDirectory(spaceSkill.path, policy)
  let validated: ReturnType<typeof validateProjectSkillFiles>
  try {
    validated = validateProjectSkillFiles(rawFiles, policy)
  } catch (error) {
    throw mapArchiveValidationFailure(error, policy)
  }

  const frontmatter = parseFrontmatterMetadata(validated.skillMdContent)
  const slug = input.targetSlug
    ?? normalizeSlugCandidate(spaceSkill.canonicalInstallation?.slug ?? spaceSkill.slug)
  if (!slug || !PROJECT_SKILL_SLUG_PATTERN.test(slug)) {
    throw pskillError('pskill_validation_error', 'Unable to derive a valid kebab-case slug; please specify targetSlug')
  }

  const payload = parsePskillInput(CreateProjectSkillInputSchema, {
    slug,
    ...(frontmatter.name ? { name: frontmatter.name } : {}),
    ...(frontmatter.description ? { description: frontmatter.description } : {}),
    ...(frontmatter.icon ? { icon: frontmatter.icon } : {}),
    source: 'import',
    files: validated.files.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let response: ProjectSkillMutationResponse
  try {
    response = await theAdmin().createProjectSkill(input.projectId, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return response
}
