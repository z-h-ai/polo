/**
 * Pi Session Tool Proxy Definitions
 *
 * Thin wrapper around the canonical tool definitions in @polo-ai/session-tools-core.
 * Adds the `mcp__session__` prefix that the Pi SDK expects.
 */

import {
  getToolDefsAsJsonSchema,
  SESSION_TOOL_NAMES,
  type JsonSchemaToolDef,
  type SessionToolFilterOptions,
} from '@polo-ai/session-tools-core';
import { getGenUiComponentCatalog } from '../../../genui/component-catalog.ts';
import { FEATURE_FLAGS } from '../../../feature-flags.ts';

export type SessionToolProxyDef = JsonSchemaToolDef;

export { SESSION_TOOL_NAMES };

export function getSessionToolProxyDefs(options?: SessionToolFilterOptions): SessionToolProxyDef[] {
  return getToolDefsAsJsonSchema({
    prefix: 'mcp__session__',
    includeDeveloperFeedback: FEATURE_FLAGS.developerFeedback,
    allowRequestUserInput: options?.allowRequestUserInput,
    allowRenderUi: options?.allowRenderUi,
    allowGenerateApp: options?.allowGenerateApp,
    // POO-134: forward the goal_update visibility flag like every other
    // per-turn flag — omitting it defaulted the canonical filter to false,
    // so the Pi subprocess never registered goal_update (Claude passes the
    // same flag straight through).
    allowGoalUpdate: options?.allowGoalUpdate,
    allowProjectContext: options?.allowProjectContext,
    // POO-486 P1-4: the connector tools ride the per-turn PER-FAMILY
    // connected verdicts (default false, fail closed).
    allowFeishuConnectorTools: options?.allowFeishuConnectorTools,
    allowDingtalkConnectorTools: options?.allowDingtalkConnectorTools,
    allowWecomConnectorTools: options?.allowWecomConnectorTools,
    // POO-358: the project WRITE tools (upload_project_files /
    // project_context_suggest) ride their own per-turn gate (default true).
    projectFilesWritable: options?.projectFilesWritable,
    // POO-450 (U6): the file-editor tools (edit_file_at /
    // open_file_in_sidebar) ride their own per-turn gate — the session layer
    // folds the whole visibility matrix (permission mode × named-file
    // authorization × project write policy) into this one flag (default
    // false, fail closed).
    allowFileEditAt: options?.allowFileEditAt,
    // POO-286: main-assistant host tools (polo_image_generate /
    // polo_image_batch / polo_publish_airdrop) — pass-through of the
    // process-level visibility flag (default false, fail closed).
    allowHostTools: options?.allowHostTools,
    // POO-349 U2b: the load_tools on-demand loading entry — pass-through of
    // the per-turn context-on-demand flag (default false, fail closed; the
    // Claude adapter never passes it, so its toolset is unchanged).
    includeLoadTools: options?.includeLoadTools,
    // POO-356 Plan A Step 3a: the use_tool dispatcher entry — pass-through of
    // the same fail-closed flag (default false; the Claude adapter never
    // passes it, so its toolset is unchanged).
    includeUseTool: options?.includeUseTool,
    // POO-260 U-C6（批 3 真机修复 P1-①）：memory_search 的会话层旗标贯通——
    // pi-agent 传入的 allowMemoryTools 此前被丢弃（本函数从未转发），Pi
    // 链路上工具恒不注册（真机 MEM-12 红）。
    allowMemoryTools: options?.allowMemoryTools,
    // POO-503: the automations_* tools ride the delegation-facade fact
    // (default true — only a session without the host-stamped facade turns
    // it off, so its toolset omits the tools instead of advertising them).
    allowProjectAutomations: options?.allowProjectAutomations,
    // POO-533 换脑底座: the delegate tool rides its own per-turn gate
    // (default false, fail closed — with no deployed policy the toolset is
    // byte-for-byte unchanged).
    allowDelegate: options?.allowDelegate,
    // POO-552 (U6/D2): send_chat_file rides its own per-turn gate (default
    // false, fail closed — an unarmed turn's toolset is byte-for-byte
    // unchanged).
    allowChatFileSend: options?.allowChatFileSend,
    // POO-566 D4: request_plan_mode rides its own per-turn gate (default
    // false, fail closed — the Claude backend and every unattended entry
    // never see the tool).
    allowPlanModeRequest: options?.allowPlanModeRequest,
    // POO-667 C0: the 13 capability tools (project_* / connector_feishu_*)
    // ride their own per-turn gate (default false, fail closed — desktop
    // main-session turns bound to the current space, or PAIRED headless
    // turns, only). Pass-through only; the canonical filter owns the gate.
    allowPoloCapabilities: options?.allowPoloCapabilities,
    // POO-104 model-side component index: default to the host runtime
    // registry (builtin catalog until third-party installs exist); an explicit
    // renderUiCatalog option wins.
    renderUiCatalog: options?.renderUiCatalog ?? getGenUiComponentCatalog().descriptors(),
  });
}
