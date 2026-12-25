/**
 * POO-498 (PA-CHAT): the project automations session-tool facade — the
 * canonical, cycle-free interface between the `automations_*` tool handlers
 * and the host that owns the admin client + scheduler (SessionManager in
 * server-core).
 *
 * Data-only, like ProjectContextFacade / FileEditAtFacade: the wire shapes
 * mirror `@polo-ai/shared/admin/project-automations-contract`, but this module
 * stays dependency-free (session-tools-core does not depend on shared), so the
 * host re-validates against the real contract schemas behind the facade.
 */

/** Minimal definition summary the handlers surface to the model and the
 * renderer pill. Times stay structured (ISO instant) — the pill formats them
 * with its own localized helpers. */
export interface ProjectAutomationToolSummary {
  automationId: string
  name: string
  kind: 'scheduled' | 'triggered'
  enabled: boolean
  /** ISO-8601 instant of the NEXT scheduled occurrence, when computable
   * (scheduled kind only; null for triggered tasks and pauses). */
  nextRunAt: string | null
}

/** The first-run (runNow) outcome the create path reports back. */
export interface ProjectAutomationFirstRun {
  /** true = the scheduler accepted the run and the session exists (or is
   * being created); false = rejected with `reason`. */
  started: boolean
  sessionId?: string
  /** Human-language rejection reason (already localized server-side). */
  reason?: string
  /** POO-503: first attempt's outcome text (spec §3 step 3: the result lands
   * in the delegating conversation as a normal message, relayed by the
   * model). Present only when the run finished while the create call was
   * still waiting. */
  result?: string
  /** POO-503: the conversation stopped waiting while the first run was still
   * going — the outcome will show up in the task's run records. */
  pending?: boolean
  /** 给用户看的一句说明，用于「仍在进行」这类既非成功也非失败的结局。 */
  note?: string
}

export type ProjectAutomationsToolOutcome =
  | { ok: true; automation: ProjectAutomationToolSummary; firstRun?: ProjectAutomationFirstRun }
  | { ok: false; error: string }

/** The read-at-call-time facade. Null/absent = the tool fails closed (the
 * session is not a managed project conversation, or the host has no autom
 * bridge). */
export interface ProjectAutomationsFacade {
  /** Create the definition and — when enabled — immediately run the first
   * occurrence (spec §3 step 3: 第一跑当场发生). POO-503: the call waits for
   * that first attempt to finish before returning — the outcome rides back
   * as `firstRun.result` (finished) or `firstRun.reason` (rejected), with
   * `firstRun.pending` set when the wait timed out and the run is still
   * going (its outcome then lands in the task's run records). */
  create(args: { projectId: string; input: unknown }): Promise<ProjectAutomationsToolOutcome>
  /** Update name/kind/schedule/trigger/instruction (no first-run semantics). */
  update(args: { projectId: string; automationId: string; input: unknown }): Promise<ProjectAutomationsToolOutcome>
}
