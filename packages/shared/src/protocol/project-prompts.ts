import { z } from 'zod'
import {
  CreateProjectPromptInputSchema,
  DecideProjectPromptProposalInputSchema,
  SubmitProjectPromptProposalInputSchema,
  UpdateProjectPromptInputSchema,
  type DecideProjectPromptProposalResponse,
  type DeleteProjectPromptResponse,
  type ListProjectPromptProposalsResponse,
  type ListProjectPromptsResponse,
  type ProjectPromptMutationResponse,
  type SubmitProjectPromptProposalResponse,
} from '../admin/project-prompts-contract'

/**
 * Enterprise Project Prompts (POO-305) wire contracts — the client side.
 *
 * Re-exports the generated admin contract (`../admin/project-prompts-contract.ts`)
 * and adds only what the LOCAL_ONLY Electron/RPC boundary needs:
 * - workspace + productSpace + project scoped IPC payload schemas;
 * - local boundary `pprompt_*` error codes for the transport whitelist;
 * - structured `ProjectPromptDraftProposedEvent` emitted by `propose_project_prompt`
 *   (no DB write, no disk write — renderer consumes it for confirmation UI).
 */
export * from '../admin/project-prompts-contract'

export const PROJECT_PROMPTS_LOCAL_ERROR_CODES = [
  'pprompt_signin_required',
  'pprompt_service_unavailable',
  'pprompt_unavailable_in_personal',
  'pprompt_read_only',
] as const
export type ProjectPromptsLocalErrorCode = (typeof PROJECT_PROMPTS_LOCAL_ERROR_CODES)[number]

export const PROJECT_PROMPT_PROJECT_ID_PATTERN =
  /^prj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const nonBlank = (maxLength: number) => z.string()
  .max(maxLength)
  .refine(value => value.trim().length > 0, 'Must be a non-blank string')

export const ProjectPromptsScopeSchema = z.object({
  workspaceId: nonBlank(512),
  productSpaceId: nonBlank(512),
  projectId: z.string().regex(PROJECT_PROMPT_PROJECT_ID_PATTERN, 'Invalid projectId format'),
}).strict()
export type ProjectPromptsScopeInput = z.output<typeof ProjectPromptsScopeSchema>

// P2-4 (fix2): the optional cached `revision` rides the conditional list
// request — the service (`ppromptList`) forwards it and answers a 304 as
// `{ notModified: true; revision }`, so the atom keeps its last-good list.
// Same schema also parses LIST_PROPOSALS (an unknown strict key would fail
// the atom's payload with `pprompt_validation_error`).
export const ProjectPromptListIpcInputSchema = ProjectPromptsScopeSchema.extend({
  revision: z.string().nullable().optional(),
})
export type ProjectPromptListIpcInput = z.output<typeof ProjectPromptListIpcInputSchema>

export const ProjectPromptCreateIpcInputSchema = ProjectPromptsScopeSchema.extend({
  input: CreateProjectPromptInputSchema,
}).strict()
export type ProjectPromptCreateIpcInput = z.output<typeof ProjectPromptCreateIpcInputSchema>

export const ProjectPromptUpdateIpcInputSchema = ProjectPromptsScopeSchema.extend({
  promptId: nonBlank(128),
  input: UpdateProjectPromptInputSchema,
}).strict()
export type ProjectPromptUpdateIpcInput = z.output<typeof ProjectPromptUpdateIpcInputSchema>

export const ProjectPromptDeleteIpcInputSchema = ProjectPromptsScopeSchema.extend({
  promptId: nonBlank(128),
}).strict()
export type ProjectPromptDeleteIpcInput = z.output<typeof ProjectPromptDeleteIpcInputSchema>

export const ProjectPromptTargetIpcInputSchema = ProjectPromptsScopeSchema.extend({
  promptId: nonBlank(128),
}).strict()
export type ProjectPromptTargetIpcInput = z.output<typeof ProjectPromptTargetIpcInputSchema>

export const ProjectPromptSubmitProposalIpcInputSchema = ProjectPromptTargetIpcInputSchema.extend({
  input: SubmitProjectPromptProposalInputSchema,
}).strict()
export type ProjectPromptSubmitProposalIpcInput = z.output<typeof ProjectPromptSubmitProposalIpcInputSchema>

export const ProjectPromptProposalTargetIpcInputSchema = ProjectPromptsScopeSchema.extend({
  proposalId: nonBlank(128),
}).strict()
export type ProjectPromptProposalTargetIpcInput = z.output<typeof ProjectPromptProposalTargetIpcInputSchema>

export const ProjectPromptDecideProposalIpcInputSchema = ProjectPromptProposalTargetIpcInputSchema.extend({
  decision: z.enum(['adopt', 'reject']),
}).strict()
export type ProjectPromptDecideProposalIpcInput = z.output<typeof ProjectPromptDecideProposalIpcInputSchema>

export interface ProjectPromptDraftProposedEvent {
  draftId: string
  sessionId: string
  workspaceId: string
  productSpaceId: string
  projectId: string
  name: string
  description: string
  body: string
  createdAt: string
}
