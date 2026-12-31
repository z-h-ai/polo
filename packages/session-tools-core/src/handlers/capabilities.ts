/**
 * 13 个能力会话工具的 handler（POO-667 C0）。
 *
 * executionMode 一律 'registry'；handler 统一走一条 fail-closed 链：
 * 1. ctx.getCapabilityTools?.() 为 null/absent → 失败文案（本回合没有
 *    能力授权：非桌面回合 / 非绑定会话 / 未配对 headless / host 未注入）。
 *    两处 parity 守卫（pi-agent.ts / session-scoped-tools.ts）因此不会
 *    throw（补丁 05）。
 * 2. 入参过共享 zod schema（capability-types.ts——CLI/handler/执行器三处
 *    共用一份），拒绝带字段路径与允许值（POO-361）。
 * 3. facade.invoke({ capabilityId, args }) 逐次复核后执行（C1 choke
 *    point；C0 只落契约，facade 生产注入归 C1）。
 *
 * 契约技能（错误码三件套）：ok:false 的 message 原样透传服务层文案
 * （含字段路径），并带 error 码——模型可自纠；ok:true 输出「一句话+JSON」。
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';
import { parseSessionToolArgs, type SessionToolArgsSchema } from '../arg-parse.ts';
// 只 import 叶子模块——绝不 import tool-defs.ts（handler ↔ tool-defs 模块环）。
import type { CapabilityToolsFacade } from '../capability-types.ts';
import {
  ConnectorFeishuConnectArgsSchema,
  ConnectorFeishuDisconnectArgsSchema,
  ConnectorFeishuStatusArgsSchema,
  ProjectArchiveArgsSchema,
  ProjectColleagueSearchArgsSchema,
  ProjectCreateArgsSchema,
  ProjectListArgsSchema,
  ProjectMemberAddArgsSchema,
  ProjectMemberListArgsSchema,
  ProjectMemberRemoveArgsSchema,
  ProjectMemberUpdateRoleArgsSchema,
  ProjectRestoreArgsSchema,
  ProjectUpdateArgsSchema,
} from '../capability-types.ts';

/** facade 不在场时的统一失败文案（fail closed，指路修复动作）。 */
const CAPABILITY_TOOLS_UNAVAILABLE =
  '这个回合没有开启 Polo 能力工具。能力工具只在绑定当前空间、非隐藏、非迷你（或配对后的 headless）回合可用；请回到主会话再试，或直接在 Polo 界面完成该操作。';

/** Clone of the project-context parse helper (same POO-361 discipline). */
function parseToolArgs<T>(ctx: SessionToolContext, toolName: string, schema: SessionToolArgsSchema<T>, args: unknown): { ok: true; data: T } | { ok: false; response: ToolResult } {
  const parsed = parseSessionToolArgs<T>(schema, args);
  if (parsed.ok) return parsed;
  try {
    ctx.onArgsRejected?.({
      toolName,
      kind: parsed.kind,
      unknownKeys: parsed.unknownKeys,
      issues: parsed.issues,
      strippedMetadataKeys: parsed.strippedMetadataKeys,
    });
  } catch {
    // Observability must never break the tool result.
  }
  return { ok: false, response: errorResponse(`Invalid ${toolName} arguments: ${parsed.message}`) };
}

/** ok:true → 一句话 + JSON（plan 域A 返回约定）。 */
function formatInvokeSuccess(message: string, data: unknown): ToolResult {
  const dataText = data === undefined ? '' : `\n\n${JSON.stringify(data, null, 2)}`;
  return successResponse(`${message}${dataText}`);
}

/** ok:false → 可自纠的拒绝（error 码 + message 原样 + data 补充）。 */
function formatInvokeFailure(toolName: string, result: { error: string; message: string; data?: unknown }): ToolResult {
  const dataText = result.data === undefined ? '' : ` 补充数据：${JSON.stringify(result.data)}`;
  return errorResponse(`${toolName} 失败（${result.error}）：${result.message}${dataText}`);
}

/**
 * 13 个工具共用的 handler 工厂：读 facade → 过 schema → invoke → 归一。
 * 每个工具导出一个具名 handler（tool-defs.ts 注册处直接引用）。
 */
function createCapabilityToolHandler<T>(toolName: string, capabilityId: string, schema: SessionToolArgsSchema<T>) {
  return async (ctx: SessionToolContext, args: unknown): Promise<ToolResult> => {
    const facade: CapabilityToolsFacade | null | undefined = ctx.getCapabilityTools?.();
    if (!facade) {
      return errorResponse(CAPABILITY_TOOLS_UNAVAILABLE);
    }

    const parsed = parseToolArgs(ctx, toolName, schema, args);
    if (!parsed.ok) return parsed.response;

    let result;
    try {
      result = await facade.invoke({ capabilityId, args: parsed.data });
    } catch (error) {
      // facade 契约是「不抛」——意外 rejection 也按 fail-closed 处理，
      // 不发明成功结果。
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(`${toolName} failed: ${message}`);
    }

    if (!result.ok) {
      return formatInvokeFailure(toolName, result);
    }
    return formatInvokeSuccess(result.message, result.data);
  };
}

// ---------- 域 A：项目生命周期（10 个） ----------

export const handleProjectList = createCapabilityToolHandler('project_list', 'project.list', ProjectListArgsSchema);
export const handleProjectCreate = createCapabilityToolHandler('project_create', 'project.create', ProjectCreateArgsSchema);
export const handleProjectUpdate = createCapabilityToolHandler('project_update', 'project.update', ProjectUpdateArgsSchema);
export const handleProjectArchive = createCapabilityToolHandler('project_archive', 'project.archive', ProjectArchiveArgsSchema);
export const handleProjectRestore = createCapabilityToolHandler('project_restore', 'project.restore', ProjectRestoreArgsSchema);
export const handleProjectMemberList = createCapabilityToolHandler('project_member_list', 'project.memberList', ProjectMemberListArgsSchema);
export const handleProjectColleagueSearch = createCapabilityToolHandler('project_colleague_search', 'project.colleagueSearch', ProjectColleagueSearchArgsSchema);
export const handleProjectMemberAdd = createCapabilityToolHandler('project_member_add', 'project.memberAdd', ProjectMemberAddArgsSchema);
export const handleProjectMemberUpdateRole = createCapabilityToolHandler('project_member_update_role', 'project.memberUpdateRole', ProjectMemberUpdateRoleArgsSchema);
export const handleProjectMemberRemove = createCapabilityToolHandler('project_member_remove', 'project.memberRemove', ProjectMemberRemoveArgsSchema);

// ---------- 域 C：飞书连接器（3 个） ----------

export const handleConnectorFeishuStatus = createCapabilityToolHandler('connector_feishu_status', 'connector.feishu.status', ConnectorFeishuStatusArgsSchema);
export const handleConnectorFeishuConnect = createCapabilityToolHandler('connector_feishu_connect', 'connector.feishu.connect', ConnectorFeishuConnectArgsSchema);
export const handleConnectorFeishuDisconnect = createCapabilityToolHandler('connector_feishu_disconnect', 'connector.feishu.disconnect', ConnectorFeishuDisconnectArgsSchema);
