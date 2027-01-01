/**
 * 能力直通（POO-667 C0）— 能力清单 manifest。
 *
 * 一份清单：对话 AI（会话工具）与 polo CLI（polo cap）共用的能力事实表。
 * C0 只落契约——不做任何运行时逻辑（门禁/配对/审计/执行器归 C1+）。
 *
 * 子路径导出 `@polo-ai/shared/capabilities`（本文件带 zod，**只许**经该
 * 子路径引入；protocol/channels.ts、routing.ts、types.ts 禁止引入——
 * 它们在 preload 零 zod 图上，esbuild metafile 断言会红，
 * 见 protocol/__tests__/protocol-code-leaves.test.ts）。
 *
 * 字段（plan「能力清单 manifest」+ 补丁 28 + r2.1 修正 2）：
 * - `exits.sessionTool`：绑定的会话工具名（工具表单侧真相在
 *   session-tools-core 的 SESSION_TOOL_DEFS，capabilityId 反向指回本清单；
 *   双向解析由 scripts/check-capability-manifest.ts 钉住）。
 * - `exits.cli`：polo cap 是否可调（CLI 命令表覆盖恰等于 cli:true 的
 *   规则随 C2 合入自动启用，探针 capability-ids.ts）。
 * - `wait`（补丁 28）：成功后可轮询的完成态探针；有它即 supportsWait。
 *   第一批仅 connector.feishu.connect。
 * - `titleKey`：i18n 键 `capability.<id>.title` / `.summary`（17×2 七语
 *   齐且有序，scripts/check-capability-manifest.ts 校验；not_exposed/
 *   ui_action 占位也带键，随其批次落地时补文案）。
 * - `summarizeArgs`（合并后复审 P2-7 裁决）：返回结构化
 *   `{ summaryKey, params }`——i18n 键族 `capability.<id>.summary.*`（七语
 *   齐，规则 8b 把守）+ 插值参数；渲染侧 `t(summaryKey, params)`，中文
 *   回退由服务端渲染进 wire 的 `summary` 字段（AuditLine /
 *   CapabilityConfirmRequest 保留 summary 并另带可选 summaryKey /
 *   summaryParams）。
 *
 * 多词 id 一律小驼峰（先例 extAccess.setTier）：project.memberList 等。
 */

import { z } from 'zod'

// ============================================================
// 类型
// ============================================================

/** 能力域（plan manifest 接口）。 */
export type CapabilityDomain = 'project' | 'library' | 'connector' | 'system'

/** 呈现面：api = RPC/工具可调；ui = 纯界面动作。 */
export type CapabilitySurface = 'api' | 'ui'

/**
 * exposed = 对话与 CLI 双出口第一批已登记；not_exposed = 明确缺口
 * （占位，如实输出不宣称覆盖）；ui_action = 仅界面动作，不进两出口。
 */
export type CapabilityStatus = 'exposed' | 'not_exposed' | 'ui_action'

/** 风险级：high 一律经高危确认门（C1），standard 走常规门禁。 */
export type CapabilityRisk = 'standard' | 'high'

/**
 * 高危七类（plan「highRiskClass?: HighRiskClass // 七类之一」）。
 * 第一批只用前两类（飞书连接/断开）；其余五类为后续批次的收口粒度，
 * 不在本批产生实例。每类一种确认呈现与审计口径。
 */
export type HighRiskClass =
  /** 授予外部凭据/授权（连接连接器、OAuth 授权）。 */
  | 'credential_grant'
  /** 撤销/删除外部凭据（断开连接器、撤销授权）。 */
  | 'credential_revoke'
  /** 不可逆数据删除（删项目、删库）。 */
  | 'destructive_data'
  /** 向会话外发送内容（外部聊天/邮件）。 */
  | 'external_send'
  /** 支付/订单类动作。 */
  | 'payment'
  /** 授予账号内权限（角色提升、成员授权）。 */
  | 'permission_grant'
  /** 覆写安全/边界设置（门禁、代理、登录项）。 */
  | 'settings_override'

/** 执行器归属（C1 注册表的两个注册处）。 */
export type CapabilityExecutor = 'server-core' | 'electron-main' | null

/** 一个能力的出口：绑定的会话工具名（null = 无会话工具）与 CLI 出口。 */
export interface CapabilityExits {
  sessionTool: string | null
  cli: boolean
}

/** 该能力成功后可轮询的完成态探针；有它即 supportsWait（补丁 28）。 */
export interface CapabilityWait {
  /** 探针能力 id（读取其 data.state）。 */
  probe: string
  intervalMs: number
  timeoutMs: number
  /** data.state 命中即完成。 */
  done: string[]
  /** data.state 命中即失败。 */
  failed: string[]
}

/**
 * 结构化参数摘要（复审 P2-7 裁决）：summarizeArgs 的返回——i18n 键 +
 * 插值参数。渲染侧 `t(summaryKey, params)` 按当前语言出文案；中文回退
 * 仍由服务端渲染进 wire 的 `summary` 字段（协议侧 AuditLine /
 * CapabilityConfirmRequest 保留 summary 并另带可选 summaryKey /
 * summaryParams）。键族 `capability.<id>.summary.<leaf>` 七语齐
 * （check-capability-manifest.ts 规则 8b + locale parity 门禁把守）。
 */
export interface CapabilitySummary {
  /** i18n 叶键（`capability.<id>.summary.<leaf>` 形，七语齐）。 */
  summaryKey: string
  /** 插值参数；值仅 string|number，字符串参数已截平（≤120 字、压空白）。 */
  params?: Record<string, string | number>
}

/** 一个能力在清单里的一行。 */
export interface CapabilityDefinition {
  id: string
  domain: CapabilityDomain
  surface: CapabilitySurface
  status: CapabilityStatus
  /** not_exposed / ui_action 的原因（exposed 省略）。 */
  blockedReason?: string
  risk: CapabilityRisk
  /** risk:'high' 必带（CI 规则「high 必带类」）。 */
  highRiskClass?: HighRiskClass
  exits: CapabilityExits
  executor: CapabilityExecutor
  /** i18n 键族：capability.<id>.title / capability.<id>.summary。 */
  titleKey: string
  /** 审计/确认卡用的一行参数摘要（结构化键 + 参数；不落原始入参与凭据）。 */
  summarizeArgs: (args: unknown) => CapabilitySummary
  /** 完成态探针（第一批仅 connector.feishu.connect）。 */
  wait?: CapabilityWait
}

// ============================================================
// zod 加载校验（数据字段；summarizeArgs 用谓词校验函数性）
// ============================================================

const CAPABILITY_ID_PATTERN = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/

const CapabilityDefinitionSchema = z
  .object({
    id: z.string().regex(CAPABILITY_ID_PATTERN, 'id 须为「域.小驼峰」形如 project.create'),
    domain: z.enum(['project', 'library', 'connector', 'system']),
    surface: z.enum(['api', 'ui']),
    status: z.enum(['exposed', 'not_exposed', 'ui_action']),
    blockedReason: z.string().min(1).optional(),
    risk: z.enum(['standard', 'high']),
    highRiskClass: z
      .enum([
        'credential_grant',
        'credential_revoke',
        'destructive_data',
        'external_send',
        'payment',
        'permission_grant',
        'settings_override',
      ])
      .optional(),
    exits: z.object({ sessionTool: z.string().min(1).nullable(), cli: z.boolean() }),
    executor: z.enum(['server-core', 'electron-main']).nullable(),
    titleKey: z.string().min(1),
    summarizeArgs: z.custom<(args: unknown) => CapabilitySummary>((fn) => typeof fn === 'function'),
    wait: z
      .object({
        probe: z.string().min(1),
        intervalMs: z.number().int().positive(),
        timeoutMs: z.number().int().positive(),
        done: z.array(z.string().min(1)).min(1),
        failed: z.array(z.string().min(1)),
      })
      .optional(),
  })
  .strict()

const CAPABILITY_MANIFEST_SCHEMA = z.array(CapabilityDefinitionSchema)

// ============================================================
// 参数摘要（结构化：i18n 叶键 + 插值参数；不落原始入参与凭据；
// audit/确认卡共用口径。复审 P2-7 裁决：summarizeArgs 返回
// { summaryKey, params }，中文文案进七语键 capability.<id>.summary.*）
// ============================================================

/** 字符串参数的截断上限：让渲染行（本地化文案 + 参数）保持一行短摘要；
 * 消费端渲染后仍可按自己的 200 字上限兜底 clip。 */
const SUMMARY_PARAM_MAX_CHARS = 120

function readString(args: unknown, key: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

function readBoolean(args: unknown, key: string): boolean | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'boolean' ? value : undefined
}

function readArrayLength(args: unknown, key: string): number | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, unknown>)[key]
  return Array.isArray(value) ? value.length : undefined
}

/** 压空白并截断——摘要只露「做了什么」，不露凭据内容、不破一行渲染。 */
function clipParam(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= SUMMARY_PARAM_MAX_CHARS ? flat : `${flat.slice(0, SUMMARY_PARAM_MAX_CHARS - 1)}…`
}

/** 路径只留 basename——完整本地路径不进审计与确认卡（复审 P3）。 */
function baseName(path: string): string {
  const segments = path.replace(/\\/g, '/').split('/').filter((segment) => segment.length > 0)
  return segments.at(-1) ?? path
}

function summary(summaryKey: string, params?: Record<string, string | number>): CapabilitySummary {
  return params === undefined ? { summaryKey } : { summaryKey, params }
}

function summarizeNamed(summaryKey: string, args: unknown): CapabilitySummary {
  return summary(summaryKey, { name: clipParam(readString(args, 'name') ?? '') })
}

function summarizeProjectId(summaryKey: string, args: unknown): CapabilitySummary {
  return summary(summaryKey, { projectId: clipParam(readString(args, 'projectId') ?? '') })
}

function summarizeAssetId(summaryKey: string, args: unknown): CapabilitySummary {
  return summary(summaryKey, { assetId: clipParam(readString(args, 'assetId') ?? '') })
}

// ============================================================
// 清单本体
// ============================================================

/**
 * 第一批登记（plan「能力清单 manifest」+ 补丁 04 计数 17 exposed）：
 * 13 个会话工具绑定（10 项目 + 3 飞书）+ 4 个 library（CLI 直出，无会话
 * 工具）；另有 not_exposed / ui_action 占位与缺口域占位（cap list --all
 * 如实输出，不宣称覆盖）。
 */
const CAPABILITY_MANIFEST_RAW: CapabilityDefinition[] = [
  // ---------- 域 A：项目生命周期（会话工具 + CLI，executor server-core） ----------
  {
    id: 'project.list',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_list', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.list.title',
    summarizeArgs: (args) =>
      summary(
        readBoolean(args, 'includeArchived')
          ? 'capability.project.list.summary.withArchived'
          : 'capability.project.list.summary.default',
      ),
  },
  {
    id: 'project.create',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_create', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.create.title',
    summarizeArgs: (args) => summarizeNamed('capability.project.create.summary.default', args),
  },
  {
    id: 'project.update',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_update', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.update.title',
    summarizeArgs: (args) => summarizeProjectId('capability.project.update.summary.default', args),
  },
  {
    id: 'project.archive',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_archive', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.archive.title',
    summarizeArgs: (args) => summarizeProjectId('capability.project.archive.summary.default', args),
  },
  {
    id: 'project.restore',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_restore', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.restore.title',
    summarizeArgs: (args) => summarizeProjectId('capability.project.restore.summary.default', args),
  },
  {
    id: 'project.memberList',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_member_list', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.memberList.title',
    summarizeArgs: (args) => summarizeProjectId('capability.project.memberList.summary.default', args),
  },
  {
    id: 'project.colleagueSearch',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_colleague_search', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.colleagueSearch.title',
    summarizeArgs: (args) => summary('capability.project.colleagueSearch.summary.default', { q: clipParam(readString(args, 'q') ?? '') }),
  },
  {
    id: 'project.memberAdd',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_member_add', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.memberAdd.title',
    // 复审 P3（审计完整性）：member 三摘要补目标账号数与角色——审计要能
    // 回答「把几名成员设成了什么角色」。
    summarizeArgs: (args) =>
      summary('capability.project.memberAdd.summary.default', {
        members: readArrayLength(args, 'accountIds') ?? 0,
        role: readString(args, 'role') ?? '',
        projectId: clipParam(readString(args, 'projectId') ?? ''),
      }),
  },
  {
    id: 'project.memberUpdateRole',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_member_update_role', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.memberUpdateRole.title',
    summarizeArgs: (args) =>
      summary('capability.project.memberUpdateRole.summary.default', {
        members: 1,
        role: readString(args, 'role') ?? '',
        projectId: clipParam(readString(args, 'projectId') ?? ''),
      }),
  },
  {
    id: 'project.memberRemove',
    domain: 'project',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'project_member_remove', cli: true },
    executor: 'server-core',
    titleKey: 'capability.project.memberRemove.title',
    summarizeArgs: (args) =>
      summary('capability.project.memberRemove.summary.default', {
        members: 1,
        projectId: clipParam(readString(args, 'projectId') ?? ''),
      }),
  },

  // ---------- 域 C：飞书薄层（会话工具 + CLI，executor electron-main） ----------
  {
    id: 'connector.feishu.status',
    domain: 'connector',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: 'connector_feishu_status', cli: true },
    executor: 'electron-main',
    titleKey: 'capability.connector.feishu.status.title',
    summarizeArgs: () => summary('capability.connector.feishu.status.summary.default'),
  },
  {
    id: 'connector.feishu.connect',
    domain: 'connector',
    surface: 'api',
    status: 'exposed',
    risk: 'high',
    highRiskClass: 'credential_grant',
    exits: { sessionTool: 'connector_feishu_connect', cli: true },
    executor: 'electron-main',
    titleKey: 'capability.connector.feishu.connect.title',
    summarizeArgs: () => summary('capability.connector.feishu.connect.summary.default'),
    wait: {
      probe: 'connector.feishu.status',
      intervalMs: 2000,
      timeoutMs: 180_000,
      done: ['connected'],
      failed: ['failed'],
    },
  },
  {
    id: 'connector.feishu.disconnect',
    domain: 'connector',
    surface: 'api',
    status: 'exposed',
    risk: 'high',
    highRiskClass: 'credential_revoke',
    exits: { sessionTool: 'connector_feishu_disconnect', cli: true },
    executor: 'electron-main',
    titleKey: 'capability.connector.feishu.disconnect.title',
    summarizeArgs: () => summary('capability.connector.feishu.disconnect.summary.default'),
  },

  // ---------- 域 B：资料库（CLI 直出，无会话工具，executor server-core） ----------
  {
    id: 'library.search',
    domain: 'library',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: null, cli: true },
    executor: 'server-core',
    titleKey: 'capability.library.search.title',
    summarizeArgs: (args) => summary('capability.library.search.summary.default', { q: clipParam(readString(args, 'q') ?? '') }),
  },
  {
    id: 'library.read',
    domain: 'library',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: null, cli: true },
    executor: 'server-core',
    titleKey: 'capability.library.read.title',
    summarizeArgs: (args) => summarizeAssetId('capability.library.read.summary.default', args),
  },
  {
    id: 'library.list',
    domain: 'library',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: null, cli: true },
    executor: 'server-core',
    titleKey: 'capability.library.list.title',
    summarizeArgs: (args) => summarizeProjectId('capability.library.list.summary.default', args),
  },
  {
    id: 'library.upload',
    domain: 'library',
    surface: 'api',
    status: 'exposed',
    risk: 'standard',
    exits: { sessionTool: null, cli: true },
    executor: 'server-core',
    titleKey: 'capability.library.upload.title',
    // 复审 P3（审计完整性）：无 name 时只留 filePath 的 basename——完整
    // 本地路径不进审计与确认卡。
    summarizeArgs: (args) =>
      summary('capability.library.upload.summary.default', {
        name: clipParam(readString(args, 'name') ?? baseName(readString(args, 'filePath') ?? '')),
      }),
  },

  // ---------- 明确缺口（not_exposed / ui_action 占位） ----------
  {
    id: 'project.delete',
    domain: 'project',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: 'polo-admin 后台无删除 API；第一批按「归档即下线、恢复可逆」交付（裁决 2），删除作为跨仓缺口另行登记。',
    risk: 'high',
    highRiskClass: 'destructive_data',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.project.delete.title',
    summarizeArgs: (args) => summarizeProjectId('capability.project.delete.summary.default', args),
  },
  {
    id: 'project.open',
    domain: 'project',
    surface: 'ui',
    status: 'ui_action',
    blockedReason: '打开项目是界面动作（导航），无服务端执行器，不进两出口。',
    risk: 'standard',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.project.open.title',
    summarizeArgs: (args) => summarizeProjectId('capability.project.open.summary.default', args),
  },
  {
    id: 'library.delete',
    domain: 'library',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '资料库删除属写操作，第一批 CLI 直出只有 search/read/list/upload 四项（补丁 28），删除随资料库缺陷修补批次评估。',
    risk: 'high',
    highRiskClass: 'destructive_data',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.library.delete.title',
    summarizeArgs: (args) => summarizeAssetId('capability.library.delete.summary.default', args),
  },
  {
    id: 'connector.feishu.configure',
    domain: 'connector',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '内置飞书无「改配置」面（构建级配置；手工凭据路径已移除 POO-578 U6），无可执行配置动作。',
    risk: 'high',
    highRiskClass: 'settings_override',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.connector.feishu.configure.title',
    summarizeArgs: () => summary('capability.connector.feishu.configure.summary.default'),
  },
  {
    id: 'extAccess.setTier',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '外部访问档位控制为预留占位，本批次不暴露。',
    risk: 'high',
    highRiskClass: 'settings_override',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.extAccess.setTier.title',
    summarizeArgs: () => summary('capability.extAccess.setTier.summary.default'),
  },

  // ---------- 缺口域 8 行（第一批未覆盖的产品域，not_exposed 占位） ----------
  {
    id: 'sources.manage',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '源（MCP/API/本地源）的增删改与凭据第一批未覆盖（占位）。',
    risk: 'high',
    highRiskClass: 'credential_grant',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.sources.manage.title',
    summarizeArgs: (args) => summarizeNamed('capability.sources.manage.summary.default', args),
  },
  {
    id: 'skills.manage',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '技能安装/启停第一批未覆盖（占位；存量 install_project_skill 属高危类另立小卡承接，裁决 3）。',
    risk: 'standard',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.skills.manage.title',
    summarizeArgs: (args) => summarizeNamed('capability.skills.manage.summary.default', args),
  },
  {
    id: 'automations.run',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '自动任务创建/运行第一批未覆盖（占位）。',
    risk: 'standard',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.automations.run.title',
    summarizeArgs: (args) => summarizeNamed('capability.automations.run.summary.default', args),
  },
  {
    id: 'messaging.connect',
    domain: 'connector',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '消息通道（Telegram/WhatsApp/微信/钉钉等）连接第一批未覆盖（占位，仅飞书走 connector.feishu.*）。',
    risk: 'high',
    highRiskClass: 'credential_grant',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.messaging.connect.title',
    summarizeArgs: (args) => summarizeNamed('capability.messaging.connect.summary.default', args),
  },
  {
    id: 'browser.use',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '托管浏览器自动化第一批未覆盖（占位）。',
    risk: 'standard',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.browser.use.title',
    summarizeArgs: () => summary('capability.browser.use.summary.default'),
  },
  {
    id: 'llmConnection.configure',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '模型连接配置第一批未覆盖（占位；LLM_Connection:save 冻结在 CLI 清单内，裁决 4）。',
    risk: 'high',
    highRiskClass: 'settings_override',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.llmConnection.configure.title',
    summarizeArgs: (args) => summarizeNamed('capability.llmConnection.configure.summary.default', args),
  },
  {
    id: 'session.manage',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '会话生命周期管理（删除/导出等）第一批未覆盖（占位；CLI session delete 属存量高危另立小卡，裁决 3）。',
    risk: 'high',
    highRiskClass: 'destructive_data',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.session.manage.title',
    summarizeArgs: (args) => summary('capability.session.manage.summary.default', { sessionId: clipParam(readString(args, 'sessionId') ?? '') }),
  },
  {
    id: 'workspace.manage',
    domain: 'system',
    surface: 'api',
    status: 'not_exposed',
    blockedReason: '工作区创建/删除第一批未覆盖（占位；workspaces:create/delete 冻结在 CLI 清单内，裁决 4）。',
    risk: 'high',
    highRiskClass: 'destructive_data',
    exits: { sessionTool: null, cli: false },
    executor: null,
    titleKey: 'capability.workspace.manage.title',
    summarizeArgs: (args) => summarizeNamed('capability.workspace.manage.summary.default', args),
  },
]

/**
 * 加载校验（zod，模块加载即跑）：形状/枚举/id 形状一次把住；
 * id 唯一与「high 必带类」「status↔字段一致性」在 parse 之后追加——
 * 两者都是跨行规则，zod 逐行 schema 不表达。
 */
export const CAPABILITY_MANIFEST: readonly CapabilityDefinition[] = (() => {
  const parsed = CAPABILITY_MANIFEST_SCHEMA.parse(CAPABILITY_MANIFEST_RAW) as CapabilityDefinition[]

  const seenIds = new Set<string>()
  for (const entry of parsed) {
    if (seenIds.has(entry.id)) {
      throw new Error(`capability manifest: duplicate id "${entry.id}"`)
    }
    seenIds.add(entry.id)
    if (entry.risk === 'high' && !entry.highRiskClass) {
      throw new Error(`capability manifest: high-risk capability "${entry.id}" must declare highRiskClass`)
    }
    if (entry.status === 'exposed' && entry.blockedReason) {
      throw new Error(`capability manifest: exposed capability "${entry.id}" must not carry blockedReason`)
    }
    if (entry.status !== 'exposed' && !entry.blockedReason) {
      throw new Error(`capability manifest: non-exposed capability "${entry.id}" must explain blockedReason`)
    }
    if (entry.status !== 'exposed' && (entry.exits.sessionTool || entry.exits.cli || entry.executor)) {
      throw new Error(`capability manifest: non-exposed capability "${entry.id}" must not declare exits/executor`)
    }
    if (entry.status === 'ui_action' && entry.surface !== 'ui') {
      throw new Error(`capability manifest: ui_action capability "${entry.id}" must have surface 'ui'`)
    }
    // wait.probe 的真实性由下方 :603 的「probe 必须是清单能力」检查把守
    // （复审 P3：原先额外硬编码 probe === 'connector.feishu.status'，与
    // 存在性检查重复且过约束——以后任何能力配别的探针，模块加载即抛）。
  }
  const ids = new Set(parsed.map((entry) => entry.id))
  for (const entry of parsed) {
    if (entry.wait && !ids.has(entry.wait.probe)) {
      throw new Error(`capability manifest: wait probe "${entry.wait.probe}" of "${entry.id}" is not a manifest capability`)
    }
  }
  return parsed
})()

// ============================================================
// 派生视图（CI 脚本与 C1 注册表共用）
// ============================================================

/** 清单里的全部能力 id。 */
export const CAPABILITY_IDS: readonly string[] = CAPABILITY_MANIFEST.map((entry) => entry.id)

/** exposed 子集（17 条）。 */
export const EXPOSED_CAPABILITIES: readonly CapabilityDefinition[] = CAPABILITY_MANIFEST.filter(
  (entry) => entry.status === 'exposed',
)

/** id → 定义 O(1) 查找。 */
export const CAPABILITY_BY_ID: ReadonlyMap<string, CapabilityDefinition> = new Map(
  CAPABILITY_MANIFEST.map((entry) => [entry.id, entry]),
)

/** 会话工具名 → 能力 id（exposed 且绑了工具的 13 条；CI 双向解析用）。 */
export const SESSION_TOOL_TO_CAPABILITY: ReadonlyMap<string, string> = new Map(
  EXPOSED_CAPABILITIES.filter((entry) => entry.exits.sessionTool).map((entry) => [
    entry.exits.sessionTool as string,
    entry.id,
  ]),
)

/** cli:true 的能力 id 集合（C2 命令表覆盖规则的对表）。 */
export const CLI_CAPABILITY_IDS: ReadonlySet<string> = new Set(
  EXPOSED_CAPABILITIES.filter((entry) => entry.exits.cli).map((entry) => entry.id),
)
