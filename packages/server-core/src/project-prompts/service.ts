import {
  CreateProjectPromptInputSchema,
  DecideProjectPromptProposalInputSchema,
  PROJECT_PROMPT_BODY_MAX_BYTES,
  PROJECT_PROMPT_PROJECT_ID_PATTERN,
  SubmitProjectPromptProposalInputSchema,
  UpdateProjectPromptInputSchema,
  type DeleteProjectPromptResponse,
  type DecideProjectPromptProposalResponse,
  type ListProjectPromptProposalsResponse,
  type ListProjectPromptsResponse,
  type ProjectPromptCreateIpcInput,
  type ProjectPromptDecideProposalIpcInput,
  type ProjectPromptDeleteIpcInput,
  type ProjectPromptListIpcInput,
  type ProjectPromptSubmitProposalIpcInput,
  type ProjectPromptMutationResponse,
  type ProjectPromptUpdateIpcInput,
  type SubmitProjectPromptProposalResponse,
} from '@polo-ai/shared/protocol'
import { getProductSpaceContextStorage } from '@polo-ai/shared/config'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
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
  isRuntimeFenceBoundToAccount,
  isRuntimeOfflineReadOnly,
  isRuntimeProductSpaceRestricted,
} from '../runtime/product-space-executions'
import {
  ProjectPromptsAdminUnavailableError,
  projectPromptsErrorCodeOf,
  resolveProjectPromptsAdmin,
  type ProjectPromptsAdmin,
} from './admin-client'

/**
 * POO-305 project-prompts service layer.
 *
 * Mirrors `project-skills/service.ts` minus the local projection: a prompt is
 * pure text in the backend database, so there is no machine-local working
 * copy to sync. Every entry derives authorization from the committed
 * ProductSpace fence (enterprise OR personal) + bound workspace + post-await
 * CAS. The three proposal channels stay enterprise-only, refused locally
 * (a personal project has no review flow) — same split as the skills block.
 */

export const PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED = 'PRODUCT_SPACE_CONTEXT_REQUIRED'

export function ppromptError(code: string, message?: string): Error {
  return Object.assign(new Error(message ?? code), { code })
}

export interface ProjectPromptsScope {
  workspace: { id: string; rootPath: string; name: string; remoteServer?: unknown }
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

export function setProjectPromptsActiveProductSpaceReaderForTests(reader: ActiveProductSpaceReader | null): void {
  activeProductSpaceReader = reader ?? defaultActiveProductSpaceReader
}

export function resetProjectPromptsActiveProductSpaceReaderForTests(): void {
  activeProductSpaceReader = defaultActiveProductSpaceReader
}

function theAdmin(): ProjectPromptsAdmin {
  return resolveProjectPromptsAdmin()
}

function mapAdminFailure(error: unknown): Error {
  if (error instanceof ProjectPromptsAdminUnavailableError) {
    return ppromptError(error.code === 'pprompt_signed_out' ? 'pprompt_signin_required' : 'pprompt_service_unavailable')
  }
  const code = projectPromptsErrorCodeOf(error)
  if (code) return ppromptError(code, error instanceof Error ? error.message : code)
  if ((error as { status?: unknown })?.status === 401) {
    return ppromptError('pprompt_signin_required')
  }
  return ppromptError('pprompt_service_unavailable', error instanceof Error ? error.message : undefined)
}

async function requireProjectPromptsScope(
  ctx: RequestContext,
  workspaceId: string,
  deps: HandlerDeps,
): Promise<ProjectPromptsScope> {
  const callerWorkspaceId = currentWorkspaceId(ctx, deps)
  const token = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
  if (!token) throw ppromptError(PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted caller scope is available')
  const trustedAccountId = await resolveTrustedProductSpaceAccountId()
  if (!isTrustedSessionScopeTokenCurrent(token)) {
    throw ppromptError(PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The trusted scope changed during the operation')
  }
  if (!trustedAccountId) {
    throw ppromptError(PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No trusted Admin session is available')
  }
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(trustedAccountId)) {
    throw ppromptError(PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED, 'No committed ProductSpace is active for this account')
  }
  const space = activeProductSpaceReader(trustedAccountId, activeProductSpaceId)
  if (!space || space.id !== activeProductSpaceId) {
    throw ppromptError(PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The active ProductSpace is not resolvable for this account')
  }
  const workspace = getBoundWorkspace(ctx, workspaceId, deps)
  if (!workspace) throw ppromptError('workspace_context_mismatch', 'Workspace context mismatch')
  return {
    workspace: workspace as ProjectPromptsScope['workspace'],
    space: space as ProjectPromptsScope['space'],
    accountId: trustedAccountId,
    token,
  }
}

function assertScopeCurrent(scope: ProjectPromptsScope): void {
  if (!isTrustedSessionScopeTokenCurrent(scope.token)) {
    throw ppromptError(PPROMPT_PRODUCT_SPACE_CONTEXT_REQUIRED, 'The trusted scope changed during the operation')
  }
}

function assertRequestedSpace(scope: ProjectPromptsScope, productSpaceId: string): void {
  if (productSpaceId !== scope.space.id) {
    throw ppromptError('pprompt_forbidden', 'The requested project is not in the active ProductSpace')
  }
}

/** A personal project has no review flow — the three proposal channels keep
 * their LOCAL personal-space refusal (same rule as the skills block). */
function assertEnterpriseSpaceForProposals(scope: ProjectPromptsScope): void {
  if (scope.space.kind !== 'enterprise') {
    throw ppromptError('pprompt_unavailable_in_personal', 'Prompt change proposals are only available in an enterprise project')
  }
}

function assertRequestedProject(projectId: string): void {
  if (typeof projectId !== 'string' || !PROJECT_PROMPT_PROJECT_ID_PATTERN.test(projectId)) {
    throw ppromptError('pprompt_validation_error', 'A valid projectId (prj_<uuid>) is required for project prompts')
  }
}

function assertWritable(scope: ProjectPromptsScope): void {
  if (isRuntimeOfflineReadOnly()) {
    throw ppromptError('OFFLINE_READ_ONLY', 'The offline read-only view cannot modify project prompts')
  }
  if (scope.space.accessMode !== 'active' || isRuntimeProductSpaceRestricted(scope.space.id)) {
    throw ppromptError('pprompt_read_only', 'This project is read-only right now')
  }
}

export function parsePpromptInput<T>(
  schema: { safeParse(input: unknown): { success: boolean; data?: T } },
  raw: unknown,
): T {
  const result = schema.safeParse(raw)
  if (!result.success || result.data === undefined) {
    throw ppromptError('pprompt_validation_error', 'Invalid project prompts request payload')
  }
  return result.data
}

/** The contract bounds inputs by CODE POINTS; the UTF-8 byte ceiling on the
 * body is enforced here so the limit counts real bytes, not JSON-escaped
 * length (contract doc on PROJECT_PROMPT_BODY_MAX_BYTES). */
function assertBodyByteCeiling(body: string): void {
  if (new TextEncoder().encode(body).byteLength > PROJECT_PROMPT_BODY_MAX_BYTES) {
    throw ppromptError('pprompt_validation_error', `The prompt body exceeds ${PROJECT_PROMPT_BODY_MAX_BYTES} bytes`)
  }
}

// ============================================================================
// Public Service Operations (called by RPC handlers)
// ============================================================================

/**
 * P2-4: the list accepts the renderer's cached `revision` and rides it as the
 * conditional request — an unchanged directory answers 304 (`notModified`),
 * which passes through so the ATOM keeps its last-good list. The wire schema
 * (`ProjectPromptListIpcInputSchema`) does not carry the optional field yet,
 * so today's callers omit it; the parameter is the receiving half of that
 * contract and is exercised through the admin test double.
 */
export async function ppromptList(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptListIpcInput & { revision?: string | null },
): Promise<ListProjectPromptsResponse | { notModified: true; revision: string | null }> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)

  const revision = typeof input.revision === 'string' && input.revision.length > 0
    ? input.revision
    : undefined
  let response: ListProjectPromptsResponse | { notModified: true; revision: string | null }
  try {
    response = await theAdmin().listProjectPrompts(input.projectId, revision ? { revision } : undefined)
  } catch (error) {
    throw mapAdminFailure(error)
  }
  assertScopeCurrent(scope)
  return response
}

export async function ppromptCreate(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptCreateIpcInput,
): Promise<ProjectPromptMutationResponse> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const parsedPayload = parsePpromptInput(CreateProjectPromptInputSchema, input.input)
  assertBodyByteCeiling(parsedPayload.body)
  assertScopeCurrent(scope)

  try {
    return await theAdmin().createProjectPrompt(input.projectId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function ppromptUpdate(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptUpdateIpcInput,
): Promise<ProjectPromptMutationResponse> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)

  const parsedPayload = parsePpromptInput(UpdateProjectPromptInputSchema, input.input)
  if (parsedPayload.body !== undefined) assertBodyByteCeiling(parsedPayload.body)
  assertScopeCurrent(scope)

  try {
    return await theAdmin().updateProjectPrompt(input.projectId, input.promptId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function ppromptDelete(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptDeleteIpcInput,
): Promise<DeleteProjectPromptResponse> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)
  assertScopeCurrent(scope)

  try {
    return await theAdmin().deleteProjectPrompt(input.projectId, input.promptId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function ppromptSubmitProposal(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptSubmitProposalIpcInput,
): Promise<SubmitProjectPromptProposalResponse> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertWritable(scope)
  assertEnterpriseSpaceForProposals(scope)

  const parsedPayload = parsePpromptInput(SubmitProjectPromptProposalInputSchema, input.input)
  assertBodyByteCeiling(parsedPayload.body)
  assertScopeCurrent(scope)

  try {
    return await theAdmin().submitProjectPromptProposal(input.projectId, input.promptId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function ppromptListProposals(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptListIpcInput,
): Promise<ListProjectPromptProposalsResponse> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertEnterpriseSpaceForProposals(scope)

  try {
    return await theAdmin().listProjectPromptProposals(input.projectId)
  } catch (error) {
    throw mapAdminFailure(error)
  }
}

export async function ppromptDecideProposal(
  deps: HandlerDeps,
  ctx: RequestContext,
  input: ProjectPromptDecideProposalIpcInput,
): Promise<DecideProjectPromptProposalResponse> {
  void deps
  assertRequestedProject(input.projectId)
  const scope = await requireProjectPromptsScope(ctx, input.workspaceId, deps)
  assertRequestedSpace(scope, input.productSpaceId)
  assertEnterpriseSpaceForProposals(scope)
  assertWritable(scope)

  const parsedPayload = parsePpromptInput(DecideProjectPromptProposalInputSchema, { decision: input.decision })
  assertScopeCurrent(scope)

  try {
    return await theAdmin().decideProjectPromptProposal(input.projectId, input.proposalId, parsedPayload)
  } catch (error) {
    throw mapAdminFailure(error)
  }
}
