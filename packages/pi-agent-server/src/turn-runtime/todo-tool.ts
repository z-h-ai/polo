/**
 * POO-481 unit U2 — the worker's built-in `todo` tool (plan §1).
 *
 * Pi name `todo`, canonical name `TodoWrite` (PI_TOOL_NAME_MAP — the
 * renderer's existing TodoWrite pipeline and mode-manager's
 * ALWAYS_ALLOWED_TOOLS apply unchanged, plan Q1 decision A). The schema is a
 * FULL snapshot: `todos` 1..50 items, every call replaces the list. The
 * execute path is a thin shell around the pure plan state (plan-state.ts /
 * plan-store.ts): accepted snapshots return the plan §1 text, rejected ones
 * return the rejection text with the list unchanged.
 *
 * Registration is flag-gated at session assembly: full and app-sandbox
 * policies get the tool, managed-file-only never does (session-server.ts).
 */
import { Type } from '@sinclair/typebox';
import type { AgentToolResult } from '@mariozechner/pi-agent-core';
import type { ToolDefinition } from '@mariozechner/pi-coding-agent';
import { PLAN_LIMITS } from './params.ts';
import { PLAN_TOOL_DESCRIPTION } from './plan-state.ts';

/** The store bridge: pure entries in, model-facing text out (plan-store.applySnapshot). */
export type TodoToolApply = (entries: readonly unknown[]) => { ok: boolean; text: string };

export function createTodoToolDefinition(apply: TodoToolApply): ToolDefinition {
  const parameters = Type.Object({
    todos: Type.Array(
      Type.Object({
        id: Type.Optional(
          Type.String({
            description: 'Id of an existing step. Pass it to rename, reorder or update that step instead of creating a new one.',
            maxLength: 64,
          }),
        ),
        content: Type.String({
          description: 'The step, in the user\'s language.',
          minLength: 1,
          maxLength: 200,
        }),
        status: Type.Union(
          [
            Type.Literal('pending'),
            Type.Literal('in_progress'),
            Type.Literal('completed'),
            Type.Literal('awaiting_confirmation'),
          ],
          {
            description:
              'awaiting_confirmation ONLY when the step needs the user\'s decision, approval or answer — then ask and stop there.',
          },
        ),
        activeForm: Type.Optional(
          Type.String({
            description: 'Present-progressive label shown to the user while this step is in_progress, in the user\'s language, ending with ….',
            maxLength: 80,
          }),
        ),
      }),
      { description: 'The COMPLETE step list — every call replaces the previous list. Existing steps cannot be removed.', minItems: 1, maxItems: PLAN_LIMITS.maxItems },
    ),
  });

  return {
    name: 'todo',
    label: 'Todo',
    description: PLAN_TOOL_DESCRIPTION,
    parameters,
    executionMode: 'sequential',
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<AgentToolResult<null>> {
      // Rejections do NOT throw: the plan §1 semantics are「状态不变，返回
      // 错误文本给模型」— the text (starting with "Rejected —") is the
      // model's error signal, the list itself is untouched.
      const todos = Array.isArray(params.todos) ? params.todos : [];
      const result = apply(todos);
      return {
        content: [{ type: 'text', text: result.text }],
        details: null,
      };
    },
  };
}
