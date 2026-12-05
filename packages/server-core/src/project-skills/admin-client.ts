import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { getAdminUrl } from '@polo-ai/shared/config'
import { getCredentialManager, type CredentialManager } from '@polo-ai/shared/credentials'
import type {
  CreateProjectSkillInput,
  DecideProjectSkillProposalInput,
  DecideProjectSkillProposalResponse,
  DeleteProjectSkillResponse,
  ListProjectSkillProposalsResponse,
  ListProjectSkillVersionsResponse,
  ListProjectSkillsResponse,
  ProjectSkillLimitsResponse,
  ProjectSkillMutationResponse,
  ProjectSkillProposalFilesResponse,
  PublishProjectSkillVersionInput,
  SetProjectSkillEnablementInput,
  SetProjectSkillEnablementResponse,
  SubmitProjectSkillProposalInput,
  SubmitProjectSkillProposalResponse,
  UpdateProjectSkillInput,
} from '@polo-ai/shared/admin/project-skills-contract'

/**
 * POO-253 project-skills admin adapter.
 *
 * Mirrors `project-context/admin-client.ts`: resolves the signed-in member's
 * admin Bearer token via CredentialManager inside the main/server process,
 * rides the standard 401 → refresh → retry contract anchored to `accountId`,
 * and never exposes credentials to the renderer.
 */

const PSKILL_REQUEST_TIMEOUT_MS = 20_000
const PSKILL_TRANSFER_TIMEOUT_MS = 120_000
/** `GET /api/project-skills/limits` gates every import/picker call, so a slow
 * admin must not add a 20 s stall in front of each one; a short timeout lets
 * the caller fall back to its built-in policy instead. */
const PSKILL_LIMITS_TIMEOUT_MS = 3_000

export interface ProjectSkillsAdmin {
  getProjectSkillLimits?(): Promise<ProjectSkillLimitsResponse>
  listProjectSkills(
    projectId: string,
    options?: { revision?: string; etag?: string },
  ): Promise<ListProjectSkillsResponse | { notModified: true; revision: string | null }>
  createProjectSkill(
    projectId: string,
    input: CreateProjectSkillInput,
  ): Promise<ProjectSkillMutationResponse>
  updateProjectSkill(
    projectId: string,
    skillId: string,
    input: UpdateProjectSkillInput,
  ): Promise<ProjectSkillMutationResponse>
  deleteProjectSkill(
    projectId: string,
    skillId: string,
  ): Promise<DeleteProjectSkillResponse>
  setProjectSkillEnablement(
    projectId: string,
    input: SetProjectSkillEnablementInput,
  ): Promise<SetProjectSkillEnablementResponse>
  exportProjectSkill(
    projectId: string,
    skillId: string,
    options?: { etag?: string },
  ): Promise<
    | { bytes: Uint8Array; checksum: string | null; etag: string | null }
    | { notModified: true; checksum: string | null; etag: string | null }
  >
  exportAllProjectSkills(
    projectId: string,
    options?: { revision?: string; etag?: string },
  ): Promise<
    | { bytes: Uint8Array; revision: string | null; etag: string | null }
    | { notModified: true; revision: string | null; etag: string | null }
  >
  publishProjectSkillVersion(
    projectId: string,
    skillId: string,
    input: PublishProjectSkillVersionInput,
  ): Promise<ProjectSkillMutationResponse>
  listProjectSkillVersions(
    projectId: string,
    skillId: string,
  ): Promise<ListProjectSkillVersionsResponse>
  rollbackProjectSkillVersion(
    projectId: string,
    skillId: string,
    version: number,
  ): Promise<ProjectSkillMutationResponse>
  submitProjectSkillProposal(
    projectId: string,
    skillId: string,
    input: SubmitProjectSkillProposalInput,
  ): Promise<SubmitProjectSkillProposalResponse>
  listProjectSkillProposals(projectId: string): Promise<ListProjectSkillProposalsResponse>
  getProjectSkillProposalFiles(
    projectId: string,
    proposalId: string,
  ): Promise<ProjectSkillProposalFilesResponse>
  decideProjectSkillProposal(
    projectId: string,
    proposalId: string,
    input: DecideProjectSkillProposalInput,
  ): Promise<DecideProjectSkillProposalResponse>
}

export class ProjectSkillsAdminUnavailableError extends Error {
  readonly code: 'pskill_admin_unreachable' | 'pskill_signed_out'
  constructor(code: 'pskill_admin_unreachable' | 'pskill_signed_out', message: string) {
    super(message)
    this.name = 'ProjectSkillsAdminUnavailableError'
    this.code = code
  }
}

/** Extracts the stable `pskill_*` wire code from an AdminError, if present. */
export function projectSkillsErrorCodeOf(error: unknown): string | null {
  if (error instanceof AdminError) {
    const code = (error as unknown as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && code.startsWith('pskill_')) return code
  }
  return null
}

/**
 * Runs one admin request on a fresh `AdminClient`. `requestTimeoutMs` is a
 * SINGLE-HOP bound: it caps each individual HTTP attempt — the original call,
 * a `/api/auth/refresh` after 401, and the post-refresh retry each get one —
 * so the 401 → refresh → retry path stays bounded end-to-end at roughly
 * 6–9 s worst case for the 3 s limits timeout below.
 */
async function withAdmin<T>(
  run: (client: AdminClient, accessToken: string) => Promise<T>,
  requestTimeoutMs = PSKILL_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new ProjectSkillsAdminUnavailableError('pskill_admin_unreachable', 'No admin server is configured')
  }
  let session: Awaited<ReturnType<CredentialManager['getAdminTokens']>> = null
  try {
    session = await getCredentialManager().getAdminTokens()
  } catch {
    session = null
  }
  if (!session) {
    throw new ProjectSkillsAdminUnavailableError('pskill_signed_out', 'No signed-in admin session is available')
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
          throw new Error('Admin session changed during project-skills token refresh')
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

// The 3 s timeout is per-hop (see `withAdmin`): even the 401 refresh + retry
// path stays bounded at ~6–9 s end-to-end before the caller falls back to
// its built-in policy.
const fetchLiveProjectSkillLimits = () =>
  withAdmin((client, token) => client.getProjectSkillLimits(token), PSKILL_LIMITS_TIMEOUT_MS)

export function getProjectSkillsAdmin(): ProjectSkillsAdmin {
  return {
    getProjectSkillLimits: fetchLiveProjectSkillLimits,
    listProjectSkills: (projectId, options) =>
      withAdmin((client, token) => client.listProjectSkills(token, projectId, options)),
    createProjectSkill: (projectId, input) =>
      withAdmin((client, token) => client.createProjectSkill(token, projectId, input), PSKILL_TRANSFER_TIMEOUT_MS),
    updateProjectSkill: (projectId, skillId, input) =>
      withAdmin((client, token) => client.updateProjectSkill(token, projectId, skillId, input), PSKILL_TRANSFER_TIMEOUT_MS),
    deleteProjectSkill: (projectId, skillId) =>
      withAdmin((client, token) => client.deleteProjectSkill(token, projectId, skillId)),
    setProjectSkillEnablement: (projectId, input) =>
      withAdmin((client, token) => client.setProjectSkillEnablement(token, projectId, input)),
    exportProjectSkill: (projectId, skillId, options) =>
      withAdmin((client, token) => client.exportProjectSkill(token, projectId, skillId, options), PSKILL_TRANSFER_TIMEOUT_MS),
    exportAllProjectSkills: (projectId, options) =>
      withAdmin((client, token) => client.exportAllProjectSkills(token, projectId, options), PSKILL_TRANSFER_TIMEOUT_MS),
    publishProjectSkillVersion: (projectId, skillId, input) =>
      withAdmin((client, token) => client.publishProjectSkillVersion(token, projectId, skillId, input), PSKILL_TRANSFER_TIMEOUT_MS),
    listProjectSkillVersions: (projectId, skillId) =>
      withAdmin((client, token) => client.listProjectSkillVersions(token, projectId, skillId)),
    rollbackProjectSkillVersion: (projectId, skillId, version) =>
      withAdmin((client, token) => client.rollbackProjectSkillVersion(token, projectId, skillId, version)),
    submitProjectSkillProposal: (projectId, skillId, input) =>
      withAdmin((client, token) => client.submitProjectSkillProposal(token, projectId, skillId, input), PSKILL_TRANSFER_TIMEOUT_MS),
    listProjectSkillProposals: (projectId) =>
      withAdmin((client, token) => client.listProjectSkillProposals(token, projectId)),
    getProjectSkillProposalFiles: (projectId, proposalId) =>
      withAdmin((client, token) => client.getProjectSkillProposalFiles(token, projectId, proposalId)),
    decideProjectSkillProposal: (projectId, proposalId, input) =>
      withAdmin((client, token) => client.decideProjectSkillProposal(token, projectId, proposalId, input)),
  }
}

let adminOverride: ProjectSkillsAdmin | null = null

/** Test seam: replace the live admin adapter for isolated unit tests. */
export function setProjectSkillsAdminForTests(admin: ProjectSkillsAdmin | null): void {
  adminOverride = admin
}

export function resetProjectSkillsAdminForTests(): void {
  adminOverride = null
}

export function resolveProjectSkillsAdmin(): ProjectSkillsAdmin {
  return adminOverride ?? getProjectSkillsAdmin()
}
