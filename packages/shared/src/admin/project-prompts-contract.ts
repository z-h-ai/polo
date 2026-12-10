// GENERATED from polo-admin/src/lib/project-prompts/contract.ts
// Source SHA-256: f334f35d6308533e724d5d23a3287454168df7c96d875d4b547fc00328ac9101
// Run backend scripts/sync-project-prompts-contract.mjs --client <checkout>; do not edit.

import { z } from "zod";

// Backend authority. Generate the client derivative using
// scripts/sync-project-prompts-contract.mjs; never maintain another wire schema.
export const PROJECT_PROMPTS_CONTRACT_VERSION = 1 as const;

export const PROJECT_PROMPT_NAME_MAX_CHARS = 64;
export const PROJECT_PROMPT_DESCRIPTION_MAX_CHARS = 500;
export const PROJECT_PROMPT_BODY_MAX_BYTES = 100 * 1024;
export const PROJECT_PROMPT_COUNT_SOFT_LIMIT = 100;
/** POL-337 patch: the reviewer list answers at most this many pending
 * proposals — the most recent 100, `created_at` descending (newest first). */
export const PROJECT_PROMPT_PROPOSAL_LIST_LIMIT = 100;
/** Collides with the input-box built-in commands; the client keeps a
 * consistency test against the input box's own built-in command list. */
export const PROJECT_PROMPT_RESERVED_NAMES = ["safe", "ask", "allow-all", "compact", "goal", "goal-end"] as const;
export const PROJECT_PROMPT_PROPOSAL_STATUSES = ["pending", "adopted", "rejected"] as const;
export type ProjectPromptProposalStatus = (typeof PROJECT_PROMPT_PROPOSAL_STATUSES)[number];

export const PROJECT_PROMPT_ERROR_CODES = [
  "pprompt_validation_error", // 400 invalid name, description, or body; a different-content resubmission while the submitter's same-base-version pending proposal stands; the per-project prompt count limit reached (415 when the request media type is unsupported)
  "pprompt_name_conflict", // 409 same-project name collision (Latin case-insensitive)
  "pprompt_not_found", // 404 missing, or the caller may not know it exists
  "pprompt_forbidden", // 403 non-direct-editor edit, non-creator delete, non-reviewer list/decide
  "pprompt_version_conflict", // 409 base version is no longer the current version
  "pprompt_unavailable_in_personal", // 422 account-owned personal projects have no proposals
  // POL-337 patch: the client distinguishes "sign in again" from "try again
  // later" (same split as the project-skills v1 vocabulary).
  "pprompt_signin_required", // 401 not signed in, or the session expired
  "pprompt_service_unavailable", // 500 unexpected error or dependency failure
] as const;
export type ProjectPromptsErrorCode = (typeof PROJECT_PROMPT_ERROR_CODES)[number];

const uuid = z.string().uuid();
const isoTimestamp = z.string().datetime({ offset: true });
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

/** Length counted in Unicode CODE POINTS — the same unit as Postgres
 * `char_length` in the migration's CHECK constraints — not UTF-16 code
 * units: 33 extension-B characters are 33 characters but 66 UTF-16 units,
 * and must fit a 64-character bound. */
const codePointLength = (value: string): number => [...value].length;

/** Postgres TEXT columns cannot store the NUL byte (U+0000); without this
 * guard such input would pass the wire schema and surface as a raw 500. */
const withoutNul = (value: string): boolean => !value.includes("\u0000");

/** Input-side text: trimmed, non-blank, bounded by code points, no NUL. */
const boundedText = (schema: z.ZodString, max: number) =>
  schema
    .refine((value) => codePointLength(value) <= max, `Must be at most ${max} characters`)
    .refine(withoutNul, "Must not contain the NUL character");

const nonBlank = (max: number) => boundedText(z.string().trim().min(1), max);

/** Output-side counterpart of `nonBlank`: bounds by code points so a valid
 * 64-code-point extension-B name written by the server still parses. */
const codePointBounded = (max: number) => boundedText(z.string().min(1), max);

/** Names: Unicode letters and numbers (Chinese included), `-` and `_`; no
 * whitespace, no `/`; counted in characters; compared lowercased against the
 * reserved list. Uniqueness keys on the lowercased name (the
 * `normalized_name` unique index). The client pre-checks with the same rule;
 * the server is authoritative. */
export const PROJECT_PROMPT_NAME_PATTERN = /^[\p{L}\p{N}_-]+$/u;

export const ProjectPromptNameSchema = boundedText(
  z.string().trim().min(1).regex(PROJECT_PROMPT_NAME_PATTERN),
  PROJECT_PROMPT_NAME_MAX_CHARS,
).refine(
  (name) => !(PROJECT_PROMPT_RESERVED_NAMES as readonly string[]).includes(name.toLowerCase()),
  "This name is reserved",
);
export type ProjectPromptName = z.infer<typeof ProjectPromptNameSchema>;

/** Wire bodies are non-empty strings; the UTF-8 byte ceiling
 * (PROJECT_PROMPT_BODY_MAX_BYTES) is enforced by the service on every write
 * path so the limit counts real bytes, not JSON-escaped length. NUL is
 * rejected here because Postgres TEXT cannot store it. */
export const ProjectPromptBodySchema = z.string().min(1).refine(withoutNul, "Must not contain the NUL character");

export const ProjectPromptSchema = z
  .object({
    id: uuid,
    projectId: z.string().min(1).max(40),
    name: codePointBounded(PROJECT_PROMPT_NAME_MAX_CHARS),
    description: codePointBounded(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS),
    body: z.string().min(1), // UTF-8 bytes never exceed PROJECT_PROMPT_BODY_MAX_BYTES
    checksum: sha256Hex, // sha256 of the UTF-8 body bytes
    version: z.number().int().min(1),
    createdByAccountId: uuid,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
    canDirectEdit: z.boolean(), // caller is the creator or a project owner/manager
    canDelete: z.boolean(), // caller is the creator or a project owner/manager
    pendingProposalCount: z.number().int().min(0), // real count for reviewers only; always 0 for others
  })
  .strict();
export type ProjectPrompt = z.infer<typeof ProjectPromptSchema>;

export const ListProjectPromptsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_PROMPTS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    revision: sha256Hex, // unchanged lists may answer "not modified"
    canReview: z.boolean(), // caller is a project owner/manager
    prompts: z.array(ProjectPromptSchema).max(PROJECT_PROMPT_COUNT_SOFT_LIMIT),
  })
  .strict();
export type ListProjectPromptsResponse = z.infer<typeof ListProjectPromptsResponseSchema>;

export const CreateProjectPromptInputSchema = z
  .object({
    name: ProjectPromptNameSchema,
    description: nonBlank(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS),
    body: ProjectPromptBodySchema,
  })
  .strict();
export type CreateProjectPromptInput = z.infer<typeof CreateProjectPromptInputSchema>;

export const UpdateProjectPromptInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1), // mismatch answers pprompt_version_conflict
    name: ProjectPromptNameSchema.optional(), // omitted fields keep their current value
    description: nonBlank(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS).optional(),
    body: ProjectPromptBodySchema.optional(),
  })
  .strict();
export type UpdateProjectPromptInput = z.infer<typeof UpdateProjectPromptInputSchema>;

export const ProjectPromptMutationResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_PROMPTS_CONTRACT_VERSION),
    prompt: ProjectPromptSchema,
  })
  .strict();
export type ProjectPromptMutationResponse = z.infer<typeof ProjectPromptMutationResponseSchema>;

export const DeleteProjectPromptResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_PROMPTS_CONTRACT_VERSION),
    deleted: z.literal(true),
  })
  .strict();
export type DeleteProjectPromptResponse = z.infer<typeof DeleteProjectPromptResponseSchema>;

export const ProjectPromptProposalSchema = z
  .object({
    id: uuid,
    projectId: z.string().min(1).max(40),
    promptId: uuid,
    promptName: z.string(), // the prompt's current name (display only)
    baseVersion: z.number().int().min(1),
    name: codePointBounded(PROJECT_PROMPT_NAME_MAX_CHARS), // full replacement content
    description: codePointBounded(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS),
    body: z.string().min(1),
    status: z.enum(PROJECT_PROMPT_PROPOSAL_STATUSES),
    createdByAccountId: uuid,
    createdAt: isoTimestamp,
    decidedByAccountId: uuid.nullable(),
    decidedAt: isoTimestamp.nullable(),
  })
  .strict();
export type ProjectPromptProposal = z.infer<typeof ProjectPromptProposalSchema>;

export const SubmitProjectPromptProposalInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1), // mismatch answers pprompt_version_conflict
    name: ProjectPromptNameSchema,
    description: nonBlank(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS),
    body: ProjectPromptBodySchema,
  })
  .strict();
export type SubmitProjectPromptProposalInput = z.infer<typeof SubmitProjectPromptProposalInputSchema>;

export const SubmitProjectPromptProposalResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_PROMPTS_CONTRACT_VERSION),
    proposal: ProjectPromptProposalSchema,
  })
  .strict();
export type SubmitProjectPromptProposalResponse = z.infer<typeof SubmitProjectPromptProposalResponseSchema>;

export const ListProjectPromptProposalsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_PROMPTS_CONTRACT_VERSION),
    // Pending proposals only, newest first, capped at the most recent
    // PROJECT_PROMPT_PROPOSAL_LIST_LIMIT (100) by created_at descending.
    proposals: z.array(ProjectPromptProposalSchema).max(PROJECT_PROMPT_PROPOSAL_LIST_LIMIT),
  })
  .strict();
export type ListProjectPromptProposalsResponse = z.infer<typeof ListProjectPromptProposalsResponseSchema>;

export const DecideProjectPromptProposalInputSchema = z
  .object({ decision: z.enum(["adopt", "reject"]) })
  .strict();
export type DecideProjectPromptProposalInput = z.infer<typeof DecideProjectPromptProposalInputSchema>;

export const DecideProjectPromptProposalResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_PROMPTS_CONTRACT_VERSION),
    proposal: ProjectPromptProposalSchema,
    prompt: ProjectPromptSchema.optional(), // replaced prompt after adopt; unchanged prompt after reject
  })
  .strict();
export type DecideProjectPromptProposalResponse = z.infer<typeof DecideProjectPromptProposalResponseSchema>;

export const ProjectPromptsErrorEnvelopeSchema = z
  .object({
    error: z.enum(PROJECT_PROMPT_ERROR_CODES),
    message: z.string().max(512),
    requestId: z.string().optional(),
  })
  .strict();
export type ProjectPromptsErrorEnvelope = z.infer<typeof ProjectPromptsErrorEnvelopeSchema>;
