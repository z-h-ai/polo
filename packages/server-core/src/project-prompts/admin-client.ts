import { AdminClient, AdminError } from '@polo-ai/shared/admin'
import { getAdminUrl } from '@polo-ai/shared/config'
import { getCredentialManager, type CredentialManager } from '@polo-ai/shared/credentials'
import type {
  CreateProjectPromptInput,
  DecideProjectPromptProposalInput,
  DecideProjectPromptProposalResponse,
  DeleteProjectPromptResponse,
  ListProjectPromptProposalsResponse,
  ListProjectPromptsResponse,
  ProjectPromptMutationResponse,
  SubmitProjectPromptProposalInput,
  SubmitProjectPromptProposalResponse,
  UpdateProjectPromptInput,
} from '@polo-ai/shared/admin/project-prompts-contract'

/**
 * POO-305 project-prompts admin adapter.
 *
 * Mirrors `project-skills/admin-client.ts`: resolves the signed-in member's
 * admin Bearer token via CredentialManager inside the main/server process,
 * rides the standard 401 → refresh → retry contract anchored to `accountId`,
 * and never exposes credentials to the renderer.
 */

const PPROMPT_REQUEST_TIMEOUT_MS = 20_000
/** Prompt bodies are plain text (≤100 KB) — no archive transfer hop, so one
 * bound covers every call. */
const PPROMPT_TRANSFER_TIMEOUT_MS = 30_000

export interface ProjectPromptsAdmin {
  listProjectPrompts(
    projectId: string,
    options?: { revision?: string; etag?: string },
  ): Promise<ListProjectPromptsResponse | { notModified: true; revision: string | null }>
  createProjectPrompt(
    projectId: string,
    input: CreateProjectPromptInput,
  ): Promise<ProjectPromptMutationResponse>
  updateProjectPrompt(
    projectId: string,
    promptId: string,
    input: UpdateProjectPromptInput,
  ): Promise<ProjectPromptMutationResponse>
  deleteProjectPrompt(
    projectId: string,
    promptId: string,
  ): Promise<DeleteProjectPromptResponse>
  submitProjectPromptProposal(
    projectId: string,
    promptId: string,
    input: SubmitProjectPromptProposalInput,
  ): Promise<SubmitProjectPromptProposalResponse>
  listProjectPromptProposals(projectId: string): Promise<ListProjectPromptProposalsResponse>
  decideProjectPromptProposal(
    projectId: string,
    proposalId: string,
    input: DecideProjectPromptProposalInput,
  ): Promise<DecideProjectPromptProposalResponse>
}

export class ProjectPromptsAdminUnavailableError extends Error {
  readonly code: 'pprompt_admin_unreachable' | 'pprompt_signed_out'
  constructor(code: 'pprompt_admin_unreachable' | 'pprompt_signed_out', message: string) {
    super(message)
    this.name = 'ProjectPromptsAdminUnavailableError'
    this.code = code
  }
}

/** Extracts the stable `pprompt_*` wire code from an AdminError, if present. */
export function projectPromptsErrorCodeOf(error: unknown): string | null {
  if (error instanceof AdminError) {
    const code = (error as unknown as { errorCode?: unknown }).errorCode
    if (typeof code === 'string' && code.startsWith('pprompt_')) return code
  }
  return null
}

/**
 * Runs one admin request on a fresh `AdminClient`. `requestTimeoutMs` is a
 * SINGLE-HOP bound (see project-skills/admin-client.ts for the full contract).
 */
async function withAdmin<T>(
  run: (client: AdminClient, accessToken: string) => Promise<T>,
  requestTimeoutMs = PPROMPT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const adminUrl = getAdminUrl()
  if (!adminUrl) {
    throw new ProjectPromptsAdminUnavailableError('pprompt_admin_unreachable', 'No admin server is configured')
  }
  let session: Awaited<ReturnType<CredentialManager['getAdminTokens']>> = null
  try {
    session = await getCredentialManager().getAdminTokens()
  } catch {
    session = null
  }
  if (!session) {
    throw new ProjectPromptsAdminUnavailableError('pprompt_signed_out', 'No signed-in admin session is available')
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
          throw new Error('Admin session changed during project-prompts token refresh')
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

export function getProjectPromptsAdmin(): ProjectPromptsAdmin {
  return {
    listProjectPrompts: (projectId, options) =>
      withAdmin((client, token) => client.listProjectPrompts(token, projectId, options)),
    createProjectPrompt: (projectId, input) =>
      withAdmin((client, token) => client.createProjectPrompt(token, projectId, input), PPROMPT_TRANSFER_TIMEOUT_MS),
    updateProjectPrompt: (projectId, promptId, input) =>
      withAdmin((client, token) => client.updateProjectPrompt(token, projectId, promptId, input), PPROMPT_TRANSFER_TIMEOUT_MS),
    deleteProjectPrompt: (projectId, promptId) =>
      withAdmin((client, token) => client.deleteProjectPrompt(token, projectId, promptId)),
    submitProjectPromptProposal: (projectId, promptId, input) =>
      withAdmin((client, token) => client.submitProjectPromptProposal(token, projectId, promptId, input), PPROMPT_TRANSFER_TIMEOUT_MS),
    listProjectPromptProposals: (projectId) =>
      withAdmin((client, token) => client.listProjectPromptProposals(token, projectId)),
    decideProjectPromptProposal: (projectId, proposalId, input) =>
      withAdmin((client, token) => client.decideProjectPromptProposal(token, projectId, proposalId, input)),
  }
}

let adminOverride: ProjectPromptsAdmin | null = null

/** Test seam: replace the live admin adapter for isolated unit tests. */
export function setProjectPromptsAdminForTests(admin: ProjectPromptsAdmin | null): void {
  adminOverride = admin
}

export function resetProjectPromptsAdminForTests(): void {
  adminOverride = null
}

export function resolveProjectPromptsAdmin(): ProjectPromptsAdmin {
  return adminOverride ?? getProjectPromptsAdmin()
}
