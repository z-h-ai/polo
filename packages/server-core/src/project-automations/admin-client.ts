import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { getAdminUrl } from '@polo-ai/shared/config'
import { getCredentialManager, type CredentialManager } from '@polo-ai/shared/credentials'
import type {
  AppendAutomationRunRecordInput,
  AppendAutomationRunRecordResponse,
  ClaimAutomationRunInput,
  ClaimAutomationRunResponse,
  CreateProjectAutomationInput,
  DeleteProjectAutomationResponse,
  GetProjectAutomationResponse,
  ListAutomationRunRecordsQuery,
  ListAutomationRunRecordsResponse,
  ListProjectAutomationsResponse,
  ProjectAutomationMutationResponse,
  UpdateProjectAutomationInput,
} from '@polo-ai/shared/admin/project-automations-contract'

/**
 * POO-496 project-automations admin adapter.
 *
 * Mirrors `project-skills/admin-client.ts`: resolves the signed-in member's
 * admin Bearer token via CredentialManager inside the main/server process,
 * rides the standard 401 → refresh → retry contract anchored to `accountId`,
 * and never exposes credentials to the renderer.
 */

const PAUTO_REQUEST_TIMEOUT_MS = 20_000
/** Run-record writeback and claim are executor-side writes: a stalled admin
 * must not hold the automation tick hostage, but they also ride the same
 * single-hop bound as every other call. */
const PAUTO_TRANSFER_TIMEOUT_MS = 30_000

export interface ProjectAutomationsAdmin {
  listProjectAutomations(projectId: string): Promise<ListProjectAutomationsResponse>
  getProjectAutomation(projectId: string, automationId: string): Promise<GetProjectAutomationResponse>
  createProjectAutomation(
    projectId: string,
    input: CreateProjectAutomationInput,
  ): Promise<ProjectAutomationMutationResponse>
  updateProjectAutomation(
    projectId: string,
    automationId: string,
    input: UpdateProjectAutomationInput,
  ): Promise<ProjectAutomationMutationResponse>
  deleteProjectAutomation(projectId: string, automationId: string): Promise<DeleteProjectAutomationResponse>
  appendProjectAutomationRecord(
    projectId: string,
    automationId: string,
    input: AppendAutomationRunRecordInput,
  ): Promise<AppendAutomationRunRecordResponse>
  claimProjectAutomationRun(
    projectId: string,
    automationId: string,
    input: ClaimAutomationRunInput,
  ): Promise<ClaimAutomationRunResponse>
  listProjectAutomationRecords(
    projectId: string,
    automationId: string,
    query?: ListAutomationRunRecordsQuery,
  ): Promise<ListAutomationRunRecordsResponse>
}

export class ProjectAutomationsAdminUnavailableError extends Error {
  readonly code: 'pauto_admin_unreachable' | 'pauto_signed_out'
  constructor(code: 'pauto_admin_unreachable' | 'pauto_signed_out', message: string) {
    super(message)
    this.name = 'ProjectAutomationsAdminUnavailableError'
    this.code = code
  }
}

/** Extracts the stable `pauto_*` wire code from an AdminError, if present. */
export function projectAutomationsErrorCodeOf(error: unknown): string | null {
  if (error instanceof AdminError) {
    const code = (error as unknown as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && code.startsWith('pauto_')) return code
  }
  return null
}

/**
 * Runs one admin request on a fresh `AdminClient`. `requestTimeoutMs` is a
 * SINGLE-HOP bound (see `project-skills/admin-client.ts`): it caps each
 * individual HTTP attempt — the original call, a `/api/auth/refresh` after
 * 401, and the post-refresh retry each get one — so the 401 → refresh →
 * retry path stays bounded end-to-end.
 */
async function withAdmin<T>(
  run: (client: AdminClient, accessToken: string) => Promise<T>,
  requestTimeoutMs = PAUTO_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new ProjectAutomationsAdminUnavailableError('pauto_admin_unreachable', 'No admin server is configured')
  }
  let session: Awaited<ReturnType<CredentialManager['getAdminTokens']>> = null
  try {
    session = await getCredentialManager().getAdminTokens()
  } catch {
    session = null
  }
  if (!session) {
    throw new ProjectAutomationsAdminUnavailableError('pauto_signed_out', 'No signed-in admin session is available')
  }
  const accountId = session.userId
  const client = new AdminClient(adminUrl, {
    requestTimeoutMs,
    tokenStore: {
      async getRefreshToken() {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) return null
        return current.refreshToken
      },
      async onTokensRefreshed(refreshed) {
        const current = await getCredentialManager().getAdminTokens()
        if (!current || current.userId !== accountId) {
          throw new Error('Admin session changed during project-automations token refresh')
        }
        await getCredentialManager().setAdminTokens({
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresAt: Date.now() + refreshed.expiresIn * 1000,
          userId: current.userId,
          username: current.username,
          displayName: current.displayName,
          role: current.role,
          groupIds: current.groupIds,
        })
      },
    },
  })
  return run(client, session.accessToken)
}

export function getProjectAutomationsAdmin(): ProjectAutomationsAdmin {
  return {
    listProjectAutomations: (projectId) =>
      withAdmin((client, token) => client.listProjectAutomations(token, projectId)),
    getProjectAutomation: (projectId, automationId) =>
      withAdmin((client, token) => client.getProjectAutomation(token, projectId, automationId)),
    createProjectAutomation: (projectId, input) =>
      withAdmin((client, token) => client.createProjectAutomation(token, projectId, input), PAUTO_TRANSFER_TIMEOUT_MS),
    updateProjectAutomation: (projectId, automationId, input) =>
      withAdmin(
        (client, token) => client.updateProjectAutomation(token, projectId, automationId, input),
        PAUTO_TRANSFER_TIMEOUT_MS,
      ),
    deleteProjectAutomation: (projectId, automationId) =>
      withAdmin((client, token) => client.deleteProjectAutomation(token, projectId, automationId)),
    appendProjectAutomationRecord: (projectId, automationId, input) =>
      withAdmin(
        (client, token) => client.appendProjectAutomationRecord(token, projectId, automationId, input),
        PAUTO_TRANSFER_TIMEOUT_MS,
      ),
    claimProjectAutomationRun: (projectId, automationId, input) =>
      withAdmin((client, token) => client.claimProjectAutomationRun(token, projectId, automationId, input)),
    listProjectAutomationRecords: (projectId, automationId, query) =>
      withAdmin((client, token) => client.listProjectAutomationRecords(token, projectId, automationId, query)),
  }
}

let adminOverride: ProjectAutomationsAdmin | null = null

/** Test seam: replace the live admin adapter for isolated unit tests. */
export function setProjectAutomationsAdminForTests(admin: ProjectAutomationsAdmin | null): void {
  adminOverride = admin
}

export function resetProjectAutomationsAdminForTests(): void {
  adminOverride = null
}

export function resolveProjectAutomationsAdmin(): ProjectAutomationsAdmin {
  return adminOverride ?? getProjectAutomationsAdmin()
}
