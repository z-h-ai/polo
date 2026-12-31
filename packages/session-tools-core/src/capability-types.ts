/**
 * 能力直通（POO-667 C0）— capability 会话工具契约叶。
 *
 * 13 个能力会话工具（10 项目 + 3 飞书连接器）的工具名、入参 zod schema、
 * facade 契约与结果类型。schema 按 plan 补丁 31（项目族）与补丁 28
 * （资料库族，经 r2.1 修正 2 修正取值）——CLI（C2）、会话工具 handler
 * （本包 handlers/capabilities.ts）与执行器（C4，server-core）三处共用
 * 这一份，禁再抄副本。
 *
 * 本模块是 LEAF（先例 connector-tools-types.ts）：只依赖 zod，永不
 * import tool-defs.ts（模块环）也永不 import @polo-ai/shared（本包不依赖
 * 它；协议面在 protocol/types.ts 持有结构相同的镜像，相等性由
 * packages/shared 的 tsc 类型钉与测试钉住）。
 *
 * VISIBILITY（可见性）由 SessionToolFilterOptions.allowPoloCapabilities
 * 把守（默认 false，fail-closed）；每次调用仍经 facade 逐次复核——
 * ctx.getCapabilityTools 为 null 即拒绝（handlers/capabilities.ts）。
 */

import { z } from 'zod';

// ============================================================
// 工具名
// ============================================================

export const PROJECT_LIST_TOOL_NAME = 'project_list';
export const PROJECT_CREATE_TOOL_NAME = 'project_create';
export const PROJECT_UPDATE_TOOL_NAME = 'project_update';
export const PROJECT_ARCHIVE_TOOL_NAME = 'project_archive';
export const PROJECT_RESTORE_TOOL_NAME = 'project_restore';
export const PROJECT_MEMBER_LIST_TOOL_NAME = 'project_member_list';
export const PROJECT_COLLEAGUE_SEARCH_TOOL_NAME = 'project_colleague_search';
export const PROJECT_MEMBER_ADD_TOOL_NAME = 'project_member_add';
export const PROJECT_MEMBER_UPDATE_ROLE_TOOL_NAME = 'project_member_update_role';
export const PROJECT_MEMBER_REMOVE_TOOL_NAME = 'project_member_remove';
export const CONNECTOR_FEISHU_STATUS_TOOL_NAME = 'connector_feishu_status';
export const CONNECTOR_FEISHU_CONNECT_TOOL_NAME = 'connector_feishu_connect';
export const CONNECTOR_FEISHU_DISCONNECT_TOOL_NAME = 'connector_feishu_disconnect';

/**
 * 13 个能力会话工具名，manifest 的 exposed.sessionTool 侧一一对应
 * （scripts/check-capability-manifest.ts 双向解析）。镜像 by the Pi
 * dispatcher gate（pi-agent.ts）与 mode-manager 分类清单——两处都直接
 * import 本常量，不再各抄一份。
 */
export const CAPABILITY_TOOL_NAMES = [
  PROJECT_LIST_TOOL_NAME,
  PROJECT_CREATE_TOOL_NAME,
  PROJECT_UPDATE_TOOL_NAME,
  PROJECT_ARCHIVE_TOOL_NAME,
  PROJECT_RESTORE_TOOL_NAME,
  PROJECT_MEMBER_LIST_TOOL_NAME,
  PROJECT_COLLEAGUE_SEARCH_TOOL_NAME,
  PROJECT_MEMBER_ADD_TOOL_NAME,
  PROJECT_MEMBER_UPDATE_ROLE_TOOL_NAME,
  PROJECT_MEMBER_REMOVE_TOOL_NAME,
  CONNECTOR_FEISHU_STATUS_TOOL_NAME,
  CONNECTOR_FEISHU_CONNECT_TOOL_NAME,
  CONNECTOR_FEISHU_DISCONNECT_TOOL_NAME,
] as const;

export const CAPABILITY_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(CAPABILITY_TOOL_NAMES);

// ============================================================
// 结果与 facade（补丁 05）
// ============================================================

/**
 * 一个能力调用的结构化结果。`error` 是 string（EXT_ACCESS_* 16 码 |
 * 'validation_error' | 服务层码原样 pm_* / prj_* / pc_* 等）；`message`
 * 是服务层文案原样，含字段路径与允许值（POO-361）；`data` 是结构化补充，
 * 目前仅 library.upload 冲突场景使用（`{ conflicts: [{ name, assetId }] }`，
 * 补丁 27）。业务失败走 ok:false，不抛错。
 *
 * protocol/types.ts 持有结构相同的 wire 镜像——改这里必须同步那边
 * （类型钉 Equal 断言会红）。
 */
export type CapabilityInvokeResult =
  | { ok: true; data: unknown; message: string }
  | { ok: false; error: string; message: string; data?: unknown };

/**
 * 逐次复核的能力调用 facade。null/absent = 本回合未获能力工具授权
 * （非桌面回合、非绑定会话、未配对 headless、host 未注入……）——handler
 * fail closed。读 at TOOL-CALL TIME：回合中途失去授权立即停止解析。
 */
export interface CapabilityToolsFacade {
  invoke(input: { capabilityId: string; args: unknown }): Promise<CapabilityInvokeResult>;
}

// ============================================================
// 项目族入参 schema（补丁 31；边界对齐 admin/project-contract 生成契约）
// ============================================================

const PROJECT_NAME_MAX_CHARS = 256; // PROJECT_NAME_MAX_CHARS（admin/project-contract.ts:69）
const PROJECT_PURPOSE_MAX_CHARS = 2000; // PROJECT_PURPOSE_MAX_CHARS（同上 :70）
const PROJECT_INSTRUCTIONS_MAX_CHARS = 8192; // PROJECT_INSTRUCTIONS_MAX_CHARS（同上 :71）
const COLLEAGUE_QUERY_MAX_CHARS = 128; // PmListOrganizationColleaguesInputSchema（protocol/project-members.ts:159）
const COLLEAGUE_PAGE_MAX_LIMIT = 50; // CLIENT_ENTERPRISE_PAGE_MAX_LIMIT（admin/client-enterprise-contract.ts:472）
const PAGE_CURSOR_MAX_CHARS = 256; // clientPageCursorSchema（admin/client-enterprise-contract.ts:475）
const MEMBER_ADD_MAX_ACCOUNTS = 20; // 补丁 31：accountIds 1..20（服务层上限 100 之内再收）

const nonBlank = (max: number) => z.string().trim().min(1).max(max);

export const ProjectListArgsSchema = z
  .object({
    includeArchived: z.boolean().optional(),
  })
  .strict();
export type ProjectListArgs = z.output<typeof ProjectListArgsSchema>;

export const ProjectCreateArgsSchema = z
  .object({
    name: nonBlank(PROJECT_NAME_MAX_CHARS),
    purpose: z.string().max(PROJECT_PURPOSE_MAX_CHARS).optional(),
    instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS).optional(),
  })
  .strict();
export type ProjectCreateArgs = z.output<typeof ProjectCreateArgsSchema>;

export const ProjectUpdateArgsSchema = z
  .object({
    projectId: z.string().min(1),
    name: nonBlank(PROJECT_NAME_MAX_CHARS).optional(),
    purpose: z.string().max(PROJECT_PURPOSE_MAX_CHARS).optional(),
    instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS).optional(),
    /** 仅企业空间合法；个人空间传该键在执行器解析前即拒（补丁 31 四修 1）。 */
    fileEditPolicy: z.enum(['everyone', 'managers']).optional(),
  })
  .strict();
export type ProjectUpdateArgs = z.output<typeof ProjectUpdateArgsSchema>;

export const ProjectArchiveArgsSchema = z
  .object({
    projectId: z.string().min(1),
  })
  .strict();
export type ProjectArchiveArgs = z.output<typeof ProjectArchiveArgsSchema>;

/** project_restore 与 project_archive 同形：一个 projectId。 */
export const ProjectRestoreArgsSchema = ProjectArchiveArgsSchema;
export type ProjectRestoreArgs = z.output<typeof ProjectRestoreArgsSchema>;

export const ProjectMemberListArgsSchema = z
  .object({
    projectId: z.string().min(1),
  })
  .strict();
export type ProjectMemberListArgs = z.output<typeof ProjectMemberListArgsSchema>;

export const ProjectColleagueSearchArgsSchema = z
  .object({
    projectId: z.string().min(1),
    q: z.string().max(COLLEAGUE_QUERY_MAX_CHARS).optional(),
    limit: z.number().int().min(1).max(COLLEAGUE_PAGE_MAX_LIMIT).default(20),
    cursor: z.string().max(PAGE_CURSOR_MAX_CHARS).optional(),
  })
  .strict();
export type ProjectColleagueSearchArgs = z.output<typeof ProjectColleagueSearchArgsSchema>;

export const ProjectMemberAddArgsSchema = z
  .object({
    projectId: z.string().min(1),
    accountIds: z.array(z.string().min(1)).min(1).max(MEMBER_ADD_MAX_ACCOUNTS),
    role: z.enum(['manager', 'member']),
  })
  .strict();
export type ProjectMemberAddArgs = z.output<typeof ProjectMemberAddArgsSchema>;

export const ProjectMemberUpdateRoleArgsSchema = z
  .object({
    projectId: z.string().min(1),
    targetAccountId: z.string().min(1),
    role: z.enum(['manager', 'member']),
  })
  .strict();
export type ProjectMemberUpdateRoleArgs = z.output<typeof ProjectMemberUpdateRoleArgsSchema>;

export const ProjectMemberRemoveArgsSchema = z
  .object({
    projectId: z.string().min(1),
    targetAccountId: z.string().min(1),
  })
  .strict();
export type ProjectMemberRemoveArgs = z.output<typeof ProjectMemberRemoveArgsSchema>;

// ============================================================
// 飞书连接器族入参 schema（三个工具均无模型入参）
// ============================================================

export const ConnectorFeishuStatusArgsSchema = z.object({}).strict();
export type ConnectorFeishuStatusArgs = z.output<typeof ConnectorFeishuStatusArgsSchema>;

export const ConnectorFeishuConnectArgsSchema = z.object({}).strict();
export type ConnectorFeishuConnectArgs = z.output<typeof ConnectorFeishuConnectArgsSchema>;

export const ConnectorFeishuDisconnectArgsSchema = z.object({}).strict();
export type ConnectorFeishuDisconnectArgs = z.output<typeof ConnectorFeishuDisconnectArgsSchema>;

// ============================================================
// 资料库族入参 schema（补丁 28，经 r2.1 修正 2 修正取值）
// CLI 直出（exits.sessionTool=null），无会话工具；schema 仍共用一份
// （C2 CLI 与 C4 执行器从这里 import）。
// ============================================================

const LIBRARY_QUERY_MAX_CHARS = 512;
const LIBRARY_TAG_MAX_CHARS = 64; // PC_TAG_MAX_CHARS（admin/project-context-contract.ts:184）
const LIBRARY_LIST_CURSOR_MAX_CHARS = 256; // protocol/project-context.ts:118（r2.1 修正 2）
const LIBRARY_TAGS_MAX_ITEMS = 8;
const FILE_PATH_MAX_CHARS = 4096;

/** 绝对路径的轻校验（POSIX / Windows 盘符 / UNC）；真实边界由执行器
 * realpath+O_NOFOLLOW 复核，这里只挡明显相对路径。 */
const absolutePath = z
  .string()
  .min(1)
  .max(FILE_PATH_MAX_CHARS)
  .refine((value) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(value), 'filePath must be an absolute path');

export const LibrarySearchArgsSchema = z
  .object({
    projectId: z.string().min(1),
    q: z.string().min(1).max(LIBRARY_QUERY_MAX_CHARS),
    /** tag ≤64（PC_TAG_MAX_CHARS）。scope 存在时 tag 分支不生效（契约既有语义）。 */
    tag: z.string().max(LIBRARY_TAG_MAX_CHARS).optional(),
    /** 'files'|'facts'（r2.1 修正 2：原 'asset'|'entry' 是把响应 kind 误当入参）。 */
    scope: z.enum(['files', 'facts']).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();
export type LibrarySearchArgs = z.output<typeof LibrarySearchArgsSchema>;

export const LibraryReadArgsSchema = z
  .object({
    projectId: z.string().min(1),
    assetId: z.string().min(1),
    version: z.number().int().min(1).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict();
export type LibraryReadArgs = z.output<typeof LibraryReadArgsSchema>;

export const LibraryListArgsSchema = z
  .object({
    projectId: z.string().min(1),
    q: z.string().max(LIBRARY_QUERY_MAX_CHARS).optional(),
    tag: z.string().max(LIBRARY_TAG_MAX_CHARS).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().max(LIBRARY_LIST_CURSOR_MAX_CHARS).optional(),
  })
  .strict();
export type LibraryListArgs = z.output<typeof LibraryListArgsSchema>;

export const LIBRARY_UPLOAD_ON_CONFLICTS = ['error', 'replace', 'keep_both'] as const;

export const LibraryUploadArgsSchema = z
  .object({
    projectId: z.string().min(1),
    filePath: absolutePath,
    name: z.string().trim().min(1).max(200).optional(),
    mime: z.string().min(1).max(255).optional(),
    tags: z.array(z.string().trim().min(1).max(LIBRARY_TAG_MAX_CHARS)).max(LIBRARY_TAGS_MAX_ITEMS).optional(),
    /** 同名冲突策略，默认 'error'（补丁 27；冲突报错 data.conflicts 带冲突名与 assetId）。 */
    onConflict: z.enum(LIBRARY_UPLOAD_ON_CONFLICTS).default('error'),
  })
  .strict();
export type LibraryUploadArgs = z.output<typeof LibraryUploadArgsSchema>;

// library.upload 的 assetSourceKind 由执行器固定传 'file'（r2.1 修正 2：
// 不传默认落 'session' 会把来源标成「来自对话」），不是模型入参——
// schema 故意不含该键。
