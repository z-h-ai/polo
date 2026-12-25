// GENERATED from polo-admin/src/lib/project-automations/contract.ts
// Source SHA-256: f76f47b745bd3465a17ebf6934cf8c3f1b6a921442fb173f7ed392d56a1a8f0e
// Run backend scripts/sync-project-automations-contract.mjs --client <checkout>; do not edit.

import { z } from "zod";

// Backend authority. Generate the client derivative using
// scripts/sync-project-automations-contract.mjs; never maintain another wire schema.
export const PROJECT_AUTOMATIONS_CONTRACT_VERSION = 1 as const;

/**
 * POL-416 project automations ("自动任务") wire vocabulary. Times on the wire
 * are ISO-8601 instants (UTC-backed timestamptz); wall-clock schedule fields
 * (`schedule.time`) are Asia/Shanghai per the product decision — no
 * multi-timezone UI in the first release.
 */
export const PROJECT_AUTOMATIONS_ERROR_CODES = [
  "pauto_signin_required", // 401 not signed in, or the session expired
  "pauto_not_member", // 403 authenticated caller is not a (personal-)project member — never leaks project existence
  "pauto_forbidden", // 403 write on an automation the caller neither created nor manages (creator/project-manager rule)
  "pauto_not_found", // 404 missing project or automation
  "pauto_validation_error", // 400 body does not match the contract (415 when the request media type is unsupported; 413 on oversized bodies)
  "pauto_service_unavailable", // 500 unexpected error or dependency failure
] as const;
export type ProjectAutomationsErrorCode = (typeof PROJECT_AUTOMATIONS_ERROR_CODES)[number];

export const PROJECT_AUTOMATION_KINDS = ["scheduled", "triggered"] as const;
export type ProjectAutomationKind = (typeof PROJECT_AUTOMATION_KINDS)[number];

export const PROJECT_AUTOMATION_SCHEDULE_FREQS = ["daily", "weekly", "monthly"] as const;
export type ProjectAutomationScheduleFreq = (typeof PROJECT_AUTOMATION_SCHEDULE_FREQS)[number];

export const PROJECT_AUTOMATION_TRIGGER_EVENTS = ["labelAdd", "sessionStatus"] as const;
export type ProjectAutomationTriggerEvent = (typeof PROJECT_AUTOMATION_TRIGGER_EVENTS)[number];

export const PROJECT_AUTOMATION_PAUSED_REASONS = ["consecutiveFailures", "projectArchived", "user"] as const;
export type ProjectAutomationPausedReason = (typeof PROJECT_AUTOMATION_PAUSED_REASONS)[number];

export const PROJECT_AUTOMATION_RECORD_STATUSES = ["ok", "failed", "skipped", "waiting", "running"] as const;
export type ProjectAutomationRecordStatus = (typeof PROJECT_AUTOMATION_RECORD_STATUSES)[number];

export const PROJECT_AUTOMATION_NAME_MAX_CHARS = 256;
export const PROJECT_AUTOMATION_INSTRUCTION_MAX_CHARS = 2_000;
export const PROJECT_AUTOMATION_RESULT_MAX_CHARS = 1_000;
export const PROJECT_AUTOMATION_REASON_MAX_CHARS = 1_000;
export const PROJECT_AUTOMATION_DEVICE_MAX_CHARS = 128;
export const PROJECT_AUTOMATION_SESSION_ID_MAX_CHARS = 128;
export const PROJECT_AUTOMATION_TRIGGER_LABEL_ID_MAX_CHARS = 128;
export const PROJECT_AUTOMATION_TRIGGER_STATUS_MAX_CHARS = 64;
/** Per-project definition soft limit — keeps every list response schema-valid
 * (same posture as PROJECT_PROMPT_COUNT_SOFT_LIMIT). */
export const PROJECT_AUTOMATION_COUNT_SOFT_LIMIT = 200;
/** Run-record summaries embedded in the list/detail responses (newest first,
 * "最近几次" for the list two-line card and the detail pane). */
export const PROJECT_AUTOMATION_RECORD_SUMMARY_LIMIT = 5;
/** W5-a full run-record view: default page size and the hard cap for
 * GET /automations/:automationId/records (cursor = beforeTs, newest first). */
export const PROJECT_AUTOMATION_RECORD_LIST_DEFAULT_LIMIT = 20;
export const PROJECT_AUTOMATION_RECORD_LIST_MAX_LIMIT = 100;
/** plan D3: a claim older than this TTL is stale and may be taken over by
 * another device; a live claim answers `claimed: false` with its holder. */
export const PROJECT_AUTOMATION_CLAIM_TTL_MS = 30 * 60 * 1000;
/** `schedule.time` — "HH:mm", 24-hour wall clock (Asia/Shanghai). */
export const PROJECT_AUTOMATION_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
/** ISO weekday numbers: 1 = Monday … 7 = Sunday. */
export const PROJECT_AUTOMATION_WEEKDAY_MIN = 1;
export const PROJECT_AUTOMATION_WEEKDAY_MAX = 7;
export const PROJECT_AUTOMATION_MONTH_DAY_MIN = 1;
export const PROJECT_AUTOMATION_MONTH_DAY_MAX = 31;
/** plan D6: N consecutive failed runs auto-pause the automation with
 * `pausedReason: 'consecutiveFailures'` (server-side recomputation). */
export const PROJECT_AUTOMATION_CONSECUTIVE_FAILURE_PAUSE_THRESHOLD = 3;

const uuid = z.string().uuid();
const isoTimestamp = z.string().datetime({ offset: true });
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

/** Length counted in Unicode CODE POINTS — the same unit as Postgres
 * `char_length` in the migration's CHECK constraints — not UTF-16 code
 * units. */
const codePointLength = (value: string): number => [...value].length;

/** Postgres VARCHAR cannot store the NUL byte (U+0000); without this guard
 * such input would pass the wire schema and surface as a raw 500. */
const withoutNul = (value: string): boolean => !value.includes("\u0000");

/** Input-side text: trimmed, non-blank, bounded by code points, no NUL. */
const nonBlank = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((value) => codePointLength(value) <= max, `Must be at most ${max} characters`)
    .refine(withoutNul, "Must not contain the NUL character");

/** Output-side counterpart of `nonBlank`: bounds by code points so a value
 * written by the server still parses. */
const codePointBounded = (max: number) =>
  z
    .string()
    .min(1)
    .refine((value) => codePointLength(value) <= max, `Must be at most ${max} characters`)
    .refine(withoutNul, "Must not contain the NUL character");

/** Optional one-line text (records' result/reason): absent key or a blank
 * string normalizes to undefined; present values are non-blank and bounded
 * by code points. */
const optionalLine = (max: number) =>
  z
    .string()
    .refine((value) => codePointLength(value.trim()) <= max, `Must be at most ${max} characters`)
    .refine(withoutNul, "Must not contain the NUL character")
    .transform((value) => value.trim())
    .transform((value) => (value.length === 0 ? undefined : value))
    .optional();

export const ProjectAutomationScheduleSchema = z
  .object({
    freq: z.enum(PROJECT_AUTOMATION_SCHEDULE_FREQS),
    /** "HH:mm" Asia/Shanghai wall clock. */
    time: z.string().regex(PROJECT_AUTOMATION_TIME_PATTERN, "Must be HH:mm (24-hour)"),
    /** weekly only: which ISO weekdays (1 = Monday … 7 = Sunday), unique. */
    weekdays: z.array(z.number().int().min(PROJECT_AUTOMATION_WEEKDAY_MIN).max(PROJECT_AUTOMATION_WEEKDAY_MAX)).min(1).max(7).optional(),
    /** monthly only: day of month (1-31; months without it skip). */
    monthDay: z.number().int().min(PROJECT_AUTOMATION_MONTH_DAY_MIN).max(PROJECT_AUTOMATION_MONTH_DAY_MAX).optional(),
    /** 仅工作日 (spec §5 secondary option). */
    workdayOnly: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.freq === "weekly") {
      if (value.weekdays === undefined) {
        ctx.addIssue({ code: "custom", message: "weekdays is required for weekly schedules", path: ["weekdays"] });
      }
      if (value.monthDay !== undefined) {
        ctx.addIssue({ code: "custom", message: "monthDay is only valid for monthly schedules", path: ["monthDay"] });
      }
    } else if (value.freq === "monthly") {
      if (value.monthDay === undefined) {
        ctx.addIssue({ code: "custom", message: "monthDay is required for monthly schedules", path: ["monthDay"] });
      }
      if (value.weekdays !== undefined) {
        ctx.addIssue({ code: "custom", message: "weekdays is only valid for weekly schedules", path: ["weekdays"] });
      }
    } else {
      if (value.weekdays !== undefined) {
        ctx.addIssue({ code: "custom", message: "weekdays is only valid for weekly schedules", path: ["weekdays"] });
      }
      if (value.monthDay !== undefined) {
        ctx.addIssue({ code: "custom", message: "monthDay is only valid for monthly schedules", path: ["monthDay"] });
      }
    }
    if (value.weekdays !== undefined && new Set(value.weekdays).size !== value.weekdays.length) {
      ctx.addIssue({ code: "custom", message: "weekdays must not repeat", path: ["weekdays"] });
    }
  });
export type ProjectAutomationSchedule = z.infer<typeof ProjectAutomationScheduleSchema>;

export const ProjectAutomationTriggerSchema = z
  .object({
    event: z.enum(PROJECT_AUTOMATION_TRIGGER_EVENTS),
    /** labelAdd only: the project label whose attachment fires the run. */
    labelId: nonBlank(PROJECT_AUTOMATION_TRIGGER_LABEL_ID_MAX_CHARS).optional(),
    /** sessionStatus only: the session status whose transition fires the run. */
    status: nonBlank(PROJECT_AUTOMATION_TRIGGER_STATUS_MAX_CHARS).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.event === "labelAdd") {
      if (value.labelId === undefined) {
        ctx.addIssue({ code: "custom", message: "labelId is required for labelAdd triggers", path: ["labelId"] });
      }
      if (value.status !== undefined) {
        ctx.addIssue({ code: "custom", message: "status is only valid for sessionStatus triggers", path: ["status"] });
      }
    } else {
      if (value.status === undefined) {
        ctx.addIssue({ code: "custom", message: "status is required for sessionStatus triggers", path: ["status"] });
      }
      if (value.labelId !== undefined) {
        ctx.addIssue({ code: "custom", message: "labelId is only valid for labelAdd triggers", path: ["labelId"] });
      }
    }
  });
export type ProjectAutomationTrigger = z.infer<typeof ProjectAutomationTriggerSchema>;

export const ProjectAutomationSchema = z
  .object({
    id: uuid,
    projectId: z.string().min(1).max(40),
    name: codePointBounded(PROJECT_AUTOMATION_NAME_MAX_CHARS),
    kind: z.enum(PROJECT_AUTOMATION_KINDS),
    schedule: ProjectAutomationScheduleSchema.nullable(), // non-null iff kind = 'scheduled'
    trigger: ProjectAutomationTriggerSchema.nullable(), // non-null iff kind = 'triggered'
    instruction: codePointBounded(PROJECT_AUTOMATION_INSTRUCTION_MAX_CHARS),
    enabled: z.boolean(),
    pausedReason: z.enum(PROJECT_AUTOMATION_PAUSED_REASONS).nullable(),
    consecutiveFailures: z.number().int().min(0),
    createdByAccountId: uuid,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
  })
  .strict();
export type ProjectAutomation = z.infer<typeof ProjectAutomationSchema>;

export const ProjectAutomationRunRecordSchema = z
  .object({
    id: uuid,
    automationId: uuid,
    /** The claimed occurrence instant (scheduled time / event time); a
     * catch-up run carries the earlier missed occurrence in makeupOf. */
    ts: isoTimestamp,
    status: z.enum(PROJECT_AUTOMATION_RECORD_STATUSES),
    result: codePointBounded(PROJECT_AUTOMATION_RESULT_MAX_CHARS).nullable(),
    reason: codePointBounded(PROJECT_AUTOMATION_REASON_MAX_CHARS).nullable(),
    credits: z.number().int().min(0).nullable(),
    sessionId: codePointBounded(PROJECT_AUTOMATION_SESSION_ID_MAX_CHARS).nullable(),
    makeupOf: isoTimestamp.nullable(),
    device: codePointBounded(PROJECT_AUTOMATION_DEVICE_MAX_CHARS).nullable(),
    createdAt: isoTimestamp,
  })
  .strict();
export type ProjectAutomationRunRecord = z.infer<typeof ProjectAutomationRunRecordSchema>;

/** One list/detail entry: the definition plus its most recent run records
 * (newest first, capped at PROJECT_AUTOMATION_RECORD_SUMMARY_LIMIT). */
export const ProjectAutomationWithRecordsSchema = ProjectAutomationSchema.extend({
  recentRecords: z.array(ProjectAutomationRunRecordSchema).max(PROJECT_AUTOMATION_RECORD_SUMMARY_LIMIT),
}).strict();
export type ProjectAutomationWithRecords = z.infer<typeof ProjectAutomationWithRecordsSchema>;

export const ListProjectAutomationsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    revision: sha256Hex, // unchanged lists may answer "not modified"
    automations: z.array(ProjectAutomationWithRecordsSchema).max(PROJECT_AUTOMATION_COUNT_SOFT_LIMIT),
  })
  .strict();
export type ListProjectAutomationsResponse = z.infer<typeof ListProjectAutomationsResponseSchema>;

export const CreateProjectAutomationInputSchema = z
  .object({
    name: nonBlank(PROJECT_AUTOMATION_NAME_MAX_CHARS),
    kind: z.enum(PROJECT_AUTOMATION_KINDS),
    /** required iff kind = 'scheduled' */
    schedule: ProjectAutomationScheduleSchema.optional(),
    /** required iff kind = 'triggered' */
    trigger: ProjectAutomationTriggerSchema.optional(),
    instruction: nonBlank(PROJECT_AUTOMATION_INSTRUCTION_MAX_CHARS),
    /** omitted → true (spec: 全员可建, 默认开启) */
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === "scheduled") {
      if (value.schedule === undefined) {
        ctx.addIssue({ code: "custom", message: "schedule is required for scheduled automations", path: ["schedule"] });
      }
      if (value.trigger !== undefined) {
        ctx.addIssue({ code: "custom", message: "trigger is only valid for triggered automations", path: ["trigger"] });
      }
    } else {
      if (value.trigger === undefined) {
        ctx.addIssue({ code: "custom", message: "trigger is required for triggered automations", path: ["trigger"] });
      }
      if (value.schedule !== undefined) {
        ctx.addIssue({ code: "custom", message: "schedule is only valid for scheduled automations", path: ["schedule"] });
      }
    }
  });
export type CreateProjectAutomationInput = z.infer<typeof CreateProjectAutomationInputSchema>;

export const UpdateProjectAutomationInputSchema = z
  .object({
    name: nonBlank(PROJECT_AUTOMATION_NAME_MAX_CHARS).optional(),
    /** Switching kind requires the matching payload in the SAME update; the
     * service validates the merged definition. */
    kind: z.enum(PROJECT_AUTOMATION_KINDS).optional(),
    schedule: ProjectAutomationScheduleSchema.nullable().optional(),
    trigger: ProjectAutomationTriggerSchema.nullable().optional(),
    instruction: nonBlank(PROJECT_AUTOMATION_INSTRUCTION_MAX_CHARS).optional(),
    /** false → paused with pausedReason 'user'; true → resumed (pausedReason
     * cleared, consecutiveFailures reset). */
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.name === undefined
      && value.kind === undefined
      && value.schedule === undefined
      && value.trigger === undefined
      && value.instruction === undefined
      && value.enabled === undefined
    ) {
      ctx.addIssue({ code: "custom", message: "At least one field must be provided for update", path: [] });
    }
    if (value.schedule !== null && value.trigger !== null && value.schedule !== undefined && value.trigger !== undefined) {
      ctx.addIssue({ code: "custom", message: "Provide only one of schedule or trigger", path: ["schedule"] });
    }
  });
export type UpdateProjectAutomationInput = z.infer<typeof UpdateProjectAutomationInputSchema>;

export const ProjectAutomationMutationResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    automation: ProjectAutomationSchema,
  })
  .strict();
export type ProjectAutomationMutationResponse = z.infer<typeof ProjectAutomationMutationResponseSchema>;

export const GetProjectAutomationResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    automation: ProjectAutomationWithRecordsSchema,
  })
  .strict();
export type GetProjectAutomationResponse = z.infer<typeof GetProjectAutomationResponseSchema>;

export const DeleteProjectAutomationResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    projectId: z.string().min(1).max(40),
    automationId: uuid,
    deleted: z.literal(true),
  })
  .strict();
export type DeleteProjectAutomationResponse = z.infer<typeof DeleteProjectAutomationResponseSchema>;

/** Executor writeback (追加语义): one row per run attempt. `ts` is the
 * claimed occurrence; failed/skipped rows must carry a human-language
 * `reason` (spec W5-a: 没做成行＝人话原因). */
export const AppendAutomationRunRecordInputSchema = z
  .object({
    ts: isoTimestamp,
    status: z.enum(PROJECT_AUTOMATION_RECORD_STATUSES),
    result: optionalLine(PROJECT_AUTOMATION_RESULT_MAX_CHARS),
    reason: optionalLine(PROJECT_AUTOMATION_REASON_MAX_CHARS),
    credits: z.number().int().min(0).optional(),
    sessionId: nonBlank(PROJECT_AUTOMATION_SESSION_ID_MAX_CHARS).optional(),
    makeupOf: isoTimestamp.optional(),
    device: nonBlank(PROJECT_AUTOMATION_DEVICE_MAX_CHARS).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.status === "failed" || value.status === "skipped") && (value.reason === undefined || value.reason.length === 0)) {
      ctx.addIssue({
        code: "custom",
        message: "reason is required for failed or skipped records",
        path: ["reason"],
      });
    }
    if (value.status === "ok" && value.reason !== undefined) {
      ctx.addIssue({ code: "custom", message: "reason is only valid for failed or skipped records", path: ["reason"] });
    }
  });
export type AppendAutomationRunRecordInput = z.infer<typeof AppendAutomationRunRecordInputSchema>;

export const AppendAutomationRunRecordResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    automationId: uuid,
    record: ProjectAutomationRunRecordSchema,
    /** Post-append definition state — the executor learns about a
     * consecutive-failure auto-pause from this field. */
    automation: ProjectAutomationSchema,
  })
  .strict();
export type AppendAutomationRunRecordResponse = z.infer<typeof AppendAutomationRunRecordResponseSchema>;

/** W5-a full run-record view query (GET /automations/:automationId/records).
 * `limit` caps the page (default PROJECT_AUTOMATION_RECORD_LIST_DEFAULT_LIMIT,
 * hard cap PROJECT_AUTOMATION_RECORD_LIST_MAX_LIMIT); `beforeTs` pages the
 * keyset cursor (strictly older than the instant, newest first). The cursor
 * is a plain timestamp: runs sharing one exact instant tie-break by row id
 * for ordering, so a page boundary landing inside such a tie relies on the
 * next page's `beforeTs` being the last row's ts. */
export const ListAutomationRunRecordsQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(PROJECT_AUTOMATION_RECORD_LIST_MAX_LIMIT)
      .optional(),
    beforeTs: isoTimestamp.optional(),
  })
  .strict();
export type ListAutomationRunRecordsQuery = z.infer<typeof ListAutomationRunRecordsQuerySchema>;

export const ListAutomationRunRecordsResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    automationId: uuid,
    records: z.array(ProjectAutomationRunRecordSchema).max(PROJECT_AUTOMATION_RECORD_LIST_MAX_LIMIT),
    hasMore: z.boolean(),
  })
  .strict();
export type ListAutomationRunRecordsResponse = z.infer<typeof ListAutomationRunRecordsResponseSchema>;

/** plan D3 run lock. `claimed: false` carries `holder` (the holding device,
 * or the completed run's device); `claimed: true` carries `expiresAt`. */
export const ClaimAutomationRunInputSchema = z
  .object({
    scheduledTs: isoTimestamp,
    device: nonBlank(PROJECT_AUTOMATION_DEVICE_MAX_CHARS),
  })
  .strict();
export type ClaimAutomationRunInput = z.infer<typeof ClaimAutomationRunInputSchema>;

export const ClaimAutomationRunResponseSchema = z
  .object({
    contractVersion: z.literal(PROJECT_AUTOMATIONS_CONTRACT_VERSION),
    automationId: uuid,
    scheduledTs: isoTimestamp,
    claimed: z.boolean(),
    holder: codePointBounded(PROJECT_AUTOMATION_DEVICE_MAX_CHARS).optional(),
    expiresAt: isoTimestamp.optional(),
  })
  .strict();
export type ClaimAutomationRunResponse = z.infer<typeof ClaimAutomationRunResponseSchema>;

export const ProjectAutomationsErrorEnvelopeSchema = z
  .object({
    error: z.enum(PROJECT_AUTOMATIONS_ERROR_CODES),
    message: z.string().max(512),
    requestId: z.string().optional(),
  })
  .strict();
export type ProjectAutomationsErrorEnvelope = z.infer<typeof ProjectAutomationsErrorEnvelopeSchema>;
