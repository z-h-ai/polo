import { randomUUID } from 'node:crypto'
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
  PublishProjectSkillVersionInputSchema,
  SetProjectSkillEnablementInputSchema,
  SubmitProjectSkillProposalInputSchema,
  UpdateProjectSkillInputSchema,
  type DecideProjectSkillProposalResponse,
  type DeleteProjectSkillResponse,
  type ListProjectSkillProposalsResponse,
  type ListProjectSkillVersionsResponse,
  type ListProjectSkillsResponse,
  type ProjectSkillCopySpaceSkillIpcInput,
  type ProjectSkillCreateIpcInput,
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
} from '@polo-ai/shared/protocol'
import {
  CreatorSkillArchiveError,
  extractAndValidateProjectSkillArchive,
  isCreatorSkillPackagingNoise,
  parseSafeYamlFrontmatter,
  validateProjectSkillFiles,
} from '@polo-ai/shared/creator-skills'
import { GLOBAL_AGENT_SKILLS_DIR, type LoadedSkill } from '@polo-ai/shared/skills'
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
import { loadProductSpaceSkills } from '../runtime/canonical-skills'
import {
  ProjectSkillsAdminUnavailableError,
  projectSkillsErrorCodeOf,
  resolveProjectSkillsAdmin,
  type ProjectSkillsAdmin,
} from './admin-client'
import { computeProjectSkillFilesHash } from './local-copy'
import {
  clearProjectSkillLocalState,
  evaluateProjectSkillLocalStates,
  invalidateProjectSkillProposalsReconciliationCache,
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

function mapAdminFailure(error: unknown): Error {
  if (error instanceof ProjectSkillsAdminUnavailableError) {
    return pskillError(error.code === 'pskill_signed_out' ? 'pskill_signin_required' : 'pskill_service_unavailable')
  }
  const code = projectSkillsErrorCodeOf(error)
  if (code) return pskillError(code, error instanceof Error ? error.message : code)
  if ((error as { status?: unknown })?.status === 401) {
    return pskillError('pskill_signin_required')
  }
  return pskillError('pskill_service_unavailable', error instanceof Error ? error.message : undefined)
}

function mapArchiveValidationFailure(error: unknown): Error {
  if (error instanceof CreatorSkillArchiveError) {
    if (error.code === 'archive_policy_exceeded') {
      return pskillError('pskill_payload_too_large', error.message)
    }
    return pskillError('pskill_invalid_package', error.message)
  }
  return pskillError('pskill_invalid_package', error instanceof Error ? error.message : String(error))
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
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECT_SKILL_SLUG_MAX_CHARS)
    .replace(/-+$/g, '')
  return normalized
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
    return {}
  }
  const data = parsed.data
  const name = typeof data.name === 'string' && data.name.trim().length > 0
    ? data.name.trim().slice(0, PROJECT_SKILL_NAME_MAX_CHARS)
    : undefined
  const description = typeof data.description === 'string' && data.description.trim().length > 0
    ? data.description.trim().slice(0, PROJECT_SKILL_DESCRIPTION_MAX_CHARS)
    : undefined
  const icon = typeof data.icon === 'string' && data.icon.trim().length > 0
    ? data.icon.trim().slice(0, PROJECT_SKILL_ICON_MAX_CHARS)
    : undefined
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(icon ? { icon } : {}),
  }
}

async function readLocalSkillDirectory(dirPath: string): Promise<Array<{ path: string; bytes: Uint8Array }>> {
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
      if (fileCount > PROJECT_SKILL_MAX_FILES) {
        throw pskillError('pskill_payload_too_large', `Skill exceeds maximum of ${PROJECT_SKILL_MAX_FILES} files`)
      }
      if (entryStat.size > PROJECT_SKILL_MAX_FILE_BYTES) {
        throw pskillError('pskill_payload_too_large', `File '${relPath}' exceeds maximum of ${PROJECT_SKILL_MAX_FILE_BYTES} bytes`)
      }
      totalBytes += entryStat.size
      if (totalBytes > PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES) {
        throw pskillError('pskill_payload_too_large', `Skill exceeds maximum uncompressed size of ${PROJECT_SKILL_MAX_UNCOMPRESSED_BYTES} bytes`)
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

function validateInlineFilesOrArchive(input: {
  files?: Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }>
  archiveBase64?: string
}): void {
  if (input.files) {
    const rawFiles = input.files.map(file => {
      const bytes = file.encoding === 'base64'
        ? Uint8Array.from(Buffer.from(file.content, 'base64'))
        : new TextEncoder().encode(file.content)
      return { path: file.path, bytes }
    })
    try {
      validateProjectSkillFiles(rawFiles)
    } catch (error) {
      throw mapArchiveValidationFailure(error)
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

  const collected = await readLocalSkillDirectory(realSkillDir)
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
  input: ProjectSkillCreateIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const parsedPayload = parsePskillInput(CreateProjectSkillInputSchema, input.input)
  validateInlineFilesOrArchive(parsedPayload)
  if (parsedPayload.archiveBase64) {
    const archiveBytes = Uint8Array.from(Buffer.from(parsedPayload.archiveBase64, 'base64'))
    try {
      await extractAndValidateProjectSkillArchive({ archiveBytes, slug: parsedPayload.slug })
    } catch (error) {
      throw mapArchiveValidationFailure(error)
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
  validateInlineFilesOrArchive(parsedPayload)
  if (parsedPayload.archiveBase64) {
    const archiveBytes = Uint8Array.from(Buffer.from(parsedPayload.archiveBase64, 'base64'))
    try {
      await extractAndValidateProjectSkillArchive({ archiveBytes })
    } catch (error) {
      throw mapArchiveValidationFailure(error)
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

export async function pskillImportFromLocal(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectSkillImportFromLocalIpcInput,
): Promise<ProjectSkillMutationResponse> {
  assertRequestedProject(input.projectId)
  const scope = await requireProjectSkillsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  let sourceStat: Awaited<ReturnType<typeof lstat>>
  try {
    sourceStat = await lstat(input.sourcePath)
  } catch {
    throw pskillError('pskill_import_read_failed', `Unable to read local skill source: ${input.sourcePath}`)
  }
  if (sourceStat.isSymbolicLink()) {
    throw pskillError('pskill_invalid_package', 'Symbolic links cannot be imported as project skills')
  }

  let validatedFiles: Array<{ path: string; bytes: Uint8Array }>
  let skillMdContent: string
  let inferredSlug: string | undefined

  if (sourceStat.isFile()) {
    if (!input.sourcePath.toLowerCase().endsWith('.zip')) {
      throw pskillError('pskill_invalid_package', 'Local skill file import requires a .zip archive or a skill folder')
    }
    if (sourceStat.size === 0 || sourceStat.size > PROJECT_SKILL_MAX_ARCHIVE_BYTES) {
      throw pskillError(
        'pskill_payload_too_large',
        `ZIP archive must be between 1 and ${PROJECT_SKILL_MAX_ARCHIVE_BYTES} bytes`,
      )
    }
    let archiveBytes: Uint8Array
    try {
      const buf = await readFile(input.sourcePath)
      archiveBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    } catch {
      throw pskillError('pskill_import_read_failed', `Failed to read ZIP file: ${input.sourcePath}`)
    }
    try {
      const extracted = await extractAndValidateProjectSkillArchive({ archiveBytes })
      validatedFiles = extracted.files
      skillMdContent = extracted.skillMdContent
      inferredSlug = extracted.inferredSlug ?? path.basename(input.sourcePath, path.extname(input.sourcePath))
    } catch (error) {
      throw mapArchiveValidationFailure(error)
    }
  } else if (sourceStat.isDirectory()) {
    const rawFiles = await readLocalSkillDirectory(input.sourcePath)
    try {
      const validated = validateProjectSkillFiles(rawFiles)
      validatedFiles = validated.files
      skillMdContent = validated.skillMdContent
      inferredSlug = path.basename(input.sourcePath)
    } catch (error) {
      throw mapArchiveValidationFailure(error)
    }
  } else {
    throw pskillError('pskill_invalid_package', 'Import source must be a .zip file or a directory')
  }

  const frontmatter = parseFrontmatterMetadata(skillMdContent)
  const slug = input.slug ?? normalizeSlugCandidate(inferredSlug ?? frontmatter.name ?? '')
  if (!slug || !PROJECT_SKILL_SLUG_PATTERN.test(slug)) {
    throw pskillError('pskill_validation_error', 'Unable to determine a valid kebab-case skill slug; please provide one explicitly')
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

  const summaries: ProjectSkillPersonalSkillSummary[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    const skillDir = path.join(rootReal, entry.name)
    try {
      const files = await readLocalSkillDirectory(skillDir)
      const validated = validateProjectSkillFiles(files)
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

  const rawFiles = await readLocalSkillDirectory(candidateDir)
  let validated: ReturnType<typeof validateProjectSkillFiles>
  try {
    validated = validateProjectSkillFiles(rawFiles)
  } catch (error) {
    throw mapArchiveValidationFailure(error)
  }

  const frontmatter = parseFrontmatterMetadata(validated.skillMdContent)
  const slug = input.targetSlug ?? normalizeSlugCandidate(input.personalSlug)
  if (!slug || !PROJECT_SKILL_SLUG_PATTERN.test(slug)) {
    throw pskillError('pskill_validation_error', 'Unable to derive a valid kebab-case slug; please specify targetSlug')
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
  const rawFiles = await readLocalSkillDirectory(realSkillDir)
  let validated: ReturnType<typeof validateProjectSkillFiles>
  try {
    validated = validateProjectSkillFiles(rawFiles)
  } catch (error) {
    throw mapArchiveValidationFailure(error)
  }
  const submittedHash = computeProjectSkillFilesHash(validated.files)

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

  if (skill.canDirectEdit) {
    const payload = parsePskillInput(PublishProjectSkillVersionInputSchema, {
      baseVersion,
      ...(input.note !== undefined && input.note.trim().length > 0 ? { note: input.note } : {}),
      files: validated.files.map(file => ({
        path: file.path,
        content: Buffer.from(file.bytes).toString('base64'),
        encoding: 'base64' as const,
      })),
    })

    let response: ProjectSkillMutationResponse
    try {
      response = await theAdmin().publishProjectSkillVersion(input.projectId, input.skillId, payload)
    } catch (error) {
      throw mapAdminFailure(error)
    }
    assertScopeCurrent(scope)

    // POO-253 v2 review fix: the server already accepted the publish — a
    // local record failure must be logged, not surfaced as a failed submit.
    try {
      await recordProjectSkillPublish({
        workspaceRootPath: scope.workspace.rootPath,
        projectId: input.projectId,
        skillId: input.skillId,
        slug: skill.slug,
        version: response.skill.version,
        checksum: response.skill.checksum,
        cleanHash: submittedHash,
      })
    } catch (error) {
      deps.platform.logger?.warn(
        `[project-skills] failed to record publish state for skill ${input.skillId}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
    await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
    return { mode: 'published', response }
  }

  // POO-269 D7 (review fix): a personal project has no review flow, so a row
  // without `canDirectEdit` must NOT fall into the proposal path — refused
  // locally before any admin call, leaving no `local.pending` behind.
  assertEnterpriseSpaceForProposals(scope)

  const note = input.note?.trim() ?? ''
  if (note.length === 0) {
    throw pskillError('pskill_note_required', 'A change note is required when submitting a proposal')
  }
  const payload = parsePskillInput(SubmitProjectSkillProposalInputSchema, {
    baseVersion,
    note,
    files: validated.files.map(file => ({
      path: file.path,
      content: Buffer.from(file.bytes).toString('base64'),
      encoding: 'base64' as const,
    })),
  })

  let submitted: Awaited<ReturnType<ProjectSkillsAdmin['submitProjectSkillProposal']>>
  try {
    submitted = await theAdmin().submitProjectSkillProposal(input.projectId, input.skillId, payload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)

  // POO-253 v2 review fix: the server already accepted the proposal — a local
  // record failure must be logged, not surfaced as a failed submit.
  try {
    await recordProjectSkillProposalSubmission({
      workspaceRootPath: scope.workspace.rootPath,
      projectId: input.projectId,
      skillId: input.skillId,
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
      `[project-skills] failed to record proposal state for skill ${input.skillId}:`,
      error instanceof Error ? error.message : String(error),
    )
  }
  invalidateProjectSkillProposalsReconciliationCache(input.projectId)
  await syncProjectionBestEffort(deps, scope.workspace.rootPath, input.projectId, undefined, scope.accountId)
  return { mode: 'proposed', proposal: submitted.proposal }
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

  const rawFiles = await readLocalSkillDirectory(spaceSkill.path)
  let validated: ReturnType<typeof validateProjectSkillFiles>
  try {
    validated = validateProjectSkillFiles(rawFiles)
  } catch (error) {
    throw mapArchiveValidationFailure(error)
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
