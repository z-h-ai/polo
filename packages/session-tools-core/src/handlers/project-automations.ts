/**
 * POO-498 (PA-CHAT) — the project automations session-tool handlers
 * (automations_create / automations_update / automations_set_enabled).
 *
 * The handlers are thin: they resolve the per-call facade
 * (`ctx.getProjectAutomations`, host-stamped by SessionManager) and relay the
 * validated args. The REAL contract validation runs server-side behind the
 * facade against `CreateProjectAutomationInputSchema` /
 * `UpdateProjectAutomationInputSchema` — this module stays dependency-free
 * (session-tools-core does not import @polo-ai/shared).
 *
 * Backend-executed tools (`executionMode: 'backend'`): both the Claude adapter
 * and the Pi host call these handlers directly with a context that carries the
 * facade getter (see session-scoped-tools.ts / pi-agent.ts).
 *
 * POO-503: the create facade waits for the first attempt; its outcome (result
 * text / rejection reason / still-pending) rides back in the success payload
 * (`firstRunResult` / `firstRunNote`+`firstRunReason` / `firstRunPending`) so
 * the model relays it and the renderer pill shows the same story. The host's
 * `note` (an ending that is neither success nor failure — e.g. still
 * running) also relays through `firstRunNote`; when the attempt finished ok
 * but left no text at all, a neutral RESULT sentence stands in for the empty
 * result (A7/N1 — the note field stays 「没做成的原因」-only).
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';
import type { ProjectAutomationsFacade, ProjectAutomationsToolOutcome } from '../project-automations-types.ts';

export const AUTOMATIONS_CREATE_TOOL_NAME = 'automations_create';
export const AUTOMATIONS_UPDATE_TOOL_NAME = 'automations_update';
export const AUTOMATIONS_SET_ENABLED_TOOL_NAME = 'automations_set_enabled';

/** Bare/prefixed membership check — the Pi wire carries `mcp__session__` names. */
export const PROJECT_AUTOMATIONS_TOOL_NAME_SET: ReadonlySet<string> = new Set([
  AUTOMATIONS_CREATE_TOOL_NAME,
  AUTOMATIONS_UPDATE_TOOL_NAME,
  AUTOMATIONS_SET_ENABLED_TOOL_NAME,
]);

export function isProjectAutomationsToolName(toolName: string | undefined): boolean {
  if (!toolName) return false
  if (PROJECT_AUTOMATIONS_TOOL_NAME_SET.has(toolName)) return true
  return toolName.startsWith('mcp__session__')
    && PROJECT_AUTOMATIONS_TOOL_NAME_SET.has(toolName.slice('mcp__session__'.length))
}

/** Resolves the facade AT TOOL-CALL TIME; null fails closed with plain words. */
function resolveFacade(ctx: SessionToolContext): ProjectAutomationsFacade | null {
  return ctx.getProjectAutomations?.() ?? null
}

/**
 * Runs one facade call and formats the outcome for the model.
 *
 * The success payload is a single JSON object so the renderer pill can parse
 * the SAME text the model sees: { ok, automationId, name, kind, enabled,
 * nextRunAt, firstRunStarted?, sessionId?, firstRunNote?, firstRunResult?,
 * firstRunReason?, firstRunPending? }. POO-503: when the create call waited
 * for the first attempt, its outcome rides back too — `firstRunResult` (the
 * finished attempt's text, relayed to the user by the model), `firstRunNote`
 * / `firstRunReason` (why the attempt was rejected or did not finish;
 * `firstRunNote` also carries the host's `note` for endings that are
 * neither success nor failure — e.g. still running) and `firstRunPending`
 * (the conversation stopped waiting while the run was still going; the
 * outcome then lands in the task's run records). When the attempt finished
 * ok with no text at all, a neutral sentence fills `firstRunResult` (A7/N1 —
 * the note field stays 「没做成的原因」-only).
 */
async function runFacadeOutcome(
  outcome: ProjectAutomationsToolOutcome,
): Promise<ToolResult> {
  if (!outcome.ok) {
    return errorResponse(outcome.error)
  }
  const payload: Record<string, unknown> = {
    ok: true,
    automationId: outcome.automation.automationId,
    name: outcome.automation.name,
    kind: outcome.automation.kind,
    enabled: outcome.automation.enabled,
    nextRunAt: outcome.automation.nextRunAt,
  }
  if (outcome.firstRun) {
    payload.firstRunStarted = outcome.firstRun.started
    if (outcome.firstRun.sessionId) payload.sessionId = outcome.firstRun.sessionId
    // POO-503: firstRunNote doubles as the human-facing line for endings
    // that are neither success nor failure (the host passes `note`, e.g.
    // "still running" — the pill renders it in neutral colors); a
    // rejection's `reason` stays the fallback.
    const firstRunNote = outcome.firstRun.note ?? outcome.firstRun.reason
    if (firstRunNote) payload.firstRunNote = firstRunNote
    // POO-503: the first attempt's endings — finished (result text),
    // rejected (reason), still going (pending + the host's note above).
    if (outcome.firstRun.result) payload.firstRunResult = outcome.firstRun.result
    if (outcome.firstRun.reason) payload.firstRunReason = outcome.firstRun.reason
    if (outcome.firstRun.pending) payload.firstRunPending = outcome.firstRun.pending
    // POO-503 (审查 A7/N1): the attempt finished OK but left NO text behind
    // (no result, no reason, not pending, no note) — the model gets a
    // neutral sentence in the RESULT field, not the note (the note field is
    // documented as 「没做成的原因」, so a finished run must not speak
    // through it). 没做成一定告诉我 is untouched: a real failure always
    // carries firstRunReason.
    if (
      outcome.firstRun.started
      && !outcome.firstRun.result
      && !outcome.firstRun.reason
      && !outcome.firstRun.pending
      && !outcome.firstRun.note
    ) {
      payload.firstRunResult = '第一次跑完了，这次没有留下文字结果，具体内容在任务的运行记录里看'
    }
  }
  return successResponse(JSON.stringify(payload, null, 2))
}

export interface AutomationsCreateArgs {
  projectId: string
  name: string
  kind: 'scheduled' | 'triggered'
  schedule?: Record<string, unknown>
  trigger?: Record<string, unknown>
  instruction: string
}

export async function handleAutomationsCreate(ctx: SessionToolContext, args: AutomationsCreateArgs): Promise<ToolResult> {
  const facade = resolveFacade(ctx)
  if (!facade) {
    return errorResponse('当前对话不能创建自动任务：要么不在项目对话里，要么这是一次自动任务的运行会话（运行会话只做任务本身，不能再交办新任务）。需要修改任务请在「自动任务」列表操作，或由用户在项目对话里交办。')
  }
  try {
    const outcome = await facade.create({
      projectId: args.projectId,
      input: {
        name: args.name,
        kind: args.kind,
        ...(args.schedule !== undefined ? { schedule: args.schedule } : {}),
        ...(args.trigger !== undefined ? { trigger: args.trigger } : {}),
        instruction: args.instruction,
      },
    })
    return await runFacadeOutcome(outcome)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return errorResponse(`任务没有建成：${message}`)
  }
}

export interface AutomationsUpdateArgs {
  projectId: string
  automationId: string
  input: Record<string, unknown>
}

export async function handleAutomationsUpdate(ctx: SessionToolContext, args: AutomationsUpdateArgs): Promise<ToolResult> {
  const facade = resolveFacade(ctx)
  if (!facade) {
    return errorResponse('当前对话不能修改自动任务：要么不在项目对话里，要么这是一次自动任务的运行会话。需要修改任务请在「自动任务」列表操作。')
  }
  try {
    const outcome = await facade.update({
      projectId: args.projectId,
      automationId: args.automationId,
      input: args.input,
    })
    return await runFacadeOutcome(outcome)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return errorResponse(`任务没有改成功：${message}`)
  }
}

export interface AutomationsSetEnabledArgs {
  projectId: string
  automationId: string
  enabled: boolean
}

/** Pause/resume rides the update path with `{ enabled }` (the contract's
 * enabled toggle: false → 暂停, true → 恢复). */
export async function handleAutomationsSetEnabled(ctx: SessionToolContext, args: AutomationsSetEnabledArgs): Promise<ToolResult> {
  const facade = resolveFacade(ctx)
  if (!facade) {
    return errorResponse('当前对话不能修改自动任务：要么不在项目对话里，要么这是一次自动任务的运行会话。需要修改任务请在「自动任务」列表操作。')
  }
  try {
    const outcome = await facade.update({
      projectId: args.projectId,
      automationId: args.automationId,
      input: { enabled: args.enabled },
    })
    return await runFacadeOutcome(outcome)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return errorResponse(`任务没有改成功：${message}`)
  }
}
