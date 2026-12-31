/**
 * POO-533 换脑底座 — 契约（工具 schema、交回与错误码类型、worker 协议类型）
 *
 * 本模块是「换脑」客户端底座的唯一契约来源：
 * - `parseDelegateToolInput`：`delegate` 工具的输入校验器（shared 不依赖
 *   zod；SDK 注册用的 zod schema 在 session-tools-core 的 DelegateSchema，
 *   两形状由 delegate-registration.test 钉住）。
 * - 交回状态位沿用 `host-llm-contract.ts` 的词表（completed / partial /
 *   no_output / timed_out / failed / cancelled）。
 * - worker 协议五条消息：入站 `delegate_run` / `delegate_cancel` /
 *   `delegate_tool_response`，出站 `delegate_tool_request` / `delegate_result`。
 *
 * 设计约束（Plan §3.1/§3.2）：
 * - 交回是一次结构化返回（不是流式多次回）；状态位与错误码词表与
 *   host-llm-contract 同源。
 * - 给主 agent 的交回**不含**实际型号、花费、token 数（RC-04/RC-05）；
 *   那些只进内部记录（delegate-log.jsonl）。
 * - 拒绝（脑子没启动）与跑过（其余全部）是两种形态。
 * - 本模块不得反向依赖 pi-agent-server / server-core。
 */

// 注意：shared 对 zod 只有 peerDependency（运行时不保证可解析），本模块
// 用手写校验器承载工具输入契约；注册到 SDK 的 zod schema 在
// session-tools-core 的 tool-defs.ts 里（那里 zod 是 dependencies），
// 两处必须保持一致（delegate-registration.test 钉住）。

// POO-609（C2）：工具调用计数的键词表复用七种内建工具名（toolset 是叶子
// 模块零依赖，type-only 引用不成环）；'proxy' 是全部数据源代理工具调用的
// 聚合桶（不按逻辑名分桶——附件与日志只发次数，不发名字）。
import type { BrainToolKind } from './toolset.ts';

/**
 * POO-609（C2）：一次运行按工具种类的调用次数（按**尝试**计数——在执行或
 * 拒绝之前就加一，所以被拒的 `sed -i` 也留痕）。`proxy` 桶聚合全部数据源
 * 代理工具（delegate_proxy_*）的调用。局限照实：`bash` 的次数说明不了那
 * 条命令有没有写东西。
 */
export type DelegateToolCallCounts = Partial<Record<BrainToolKind | 'proxy', number>>;

// ============================================================
// 工具输入 schema
// ============================================================

/** 档位：跑腿档读、把关档判（Q11）。 */
export const DELEGATE_TIERS = ['runner', 'gatekeeper'] as const;
export type DelegateTier = (typeof DELEGATE_TIERS)[number];

/**
 * 脑子的工具面档位（POO-553 第二裁定，2026-12-26）：父智能体按任务类型
 * 选——查证/检索/判断类 → 'read'（只读）；整理产出/写文档类 → 'write'
 * （可改工作区内文件）；要跑命令的 → 'bash'（写＋命令）。缺省 'read'。
 * 系统驱动的核对脑子（出场②）强制 'read'（裁判无笔），不接受调用方覆盖。
 *
 * 围栏姿态（POO-553 审查修复口径）：文件围栏只约束**文件工具**（read/
 * grep/find/ls/edit/write 的路径参数界内校验，三档一致）；bash 档的 cwd
 * 钉在工作区内，但命令本身不受文件围栏——与主会话 bash 同一姿态：可联
 * 网、可触达工作区外的路径。灾难命令判定（POO-425）在脑内以非交互形态
 * 保留：命中即拒（脑子无 UI，需确认即拒）。受限权限模式（safe/ask）下
 * capability 一律钉为 'read'（{@link pinDelegateCapabilityToMode}）。
 * WebFetch/WebSearch 工具本身 v1 不随本裁定放开（任何档位都没有——bash
 * 档的联网走命令，不走这两个工具）。
 */
export const DELEGATE_CAPABILITIES = ['read', 'write', 'bash'] as const;
export type DelegateCapability = (typeof DELEGATE_CAPABILITIES)[number];

export const DEFAULT_DELEGATE_CAPABILITY: DelegateCapability = 'read';

/** 脑子工具面档位的归一化：非法/缺省值一律回落 'read'（contract 层归一）。 */
export function normalizeDelegateCapability(value: unknown): DelegateCapability {
  if (typeof value === 'string' && (DELEGATE_CAPABILITIES as readonly string[]).includes(value)) {
    return value as DelegateCapability;
  }
  return DEFAULT_DELEGATE_CAPABILITY;
}

/**
 * POO-553 审查修复（owner 裁决）：受限权限模式钉档——协调器按会话权限门
 * （POO-565: 基础档 + 计划叠加开关）钉 capability：planMode 开或 ask →
 * 'read'、allow-all（与缺省 gate）→ 照请求。只紧不松：write/bash 请求在
 * 受限模式下降为 read，read 请求不受影响。delegate 工具注册面的
 * readOnly:true / safeMode:'allow' 旗标保持不动——受限模式的语义由本钉档
 * 承担。（POO-565 审查 P2-2：旧的裸档位字符串兼容分支已删——唯一生产调用
 * 方（delegate-coordinator）传完整 PermissionGate 对象，无调用方传字符串。）
 */
export function pinDelegateCapabilityToMode(
  capability: DelegateCapability,
  gate: import('../mode-types.ts').PermissionGate | undefined,
): DelegateCapability {
  if (gate === undefined) return capability;
  if (isDelegateReadOnlyGate(gate)) return 'read';
  return capability;
}

/**
 * POO-608：只读门谓词（钉档判定的判定式抽出，钉档谓词本身不动）：计划
 * 模式开或权限模式为 ask → 只读门生效。目录尾块的只读小尾块
 * （formatSubAgentCatalog 的 readOnlyNote）与协调器共用这一个谓词，保证
 * 「提示词钉档」与「目录说明」读到同一个门。
 */
export function isDelegateReadOnlyGate(gate: import('../mode-types.ts').PermissionGate | undefined): boolean {
  if (gate === undefined) return false;
  return gate.planMode === true || gate.permissionMode === 'ask';
}

/** 短标签（条目名），专供步骤行显示；界面不截长描述。 */
export const DELEGATE_TITLE_MAX_CHARS = 60;

/** 具名引用的子智能体名（POO-556 脑库）：trim 后非空，上限与 title 同 60。 */
export const DELEGATE_AGENT_NAME_MAX_CHARS = 60;

/** 批次标识：出场① 的数量核对靠它。 */
export interface DelegateItem {
  batchId: string;
  index: number;
  total: number;
  label?: string;
}

/** `delegate` 工具输入（校验后的形状）。 */
export interface DelegateToolInput {
  title: string;
  task: string;
  /**
   * 模型档位（POO-556 脑库起可选）：不带 `agent` 时必填；带 `agent` 时
   * 可省——tier/capability 由该子智能体的定义装配（卡 B，Plan §2.3）。
   */
  tier?: DelegateTier;
  /** 工具面档位（POO-553 第二裁定）：解析层归一化，缺省 'read'。 */
  capability: DelegateCapability;
  /** 具名引用的子智能体（POO-556 脑库）：内置「探查」「通用」+ 沉淀条目。 */
  agent?: string;
  item?: DelegateItem;
  model?: string;
  reason?: string;
  outputSchema?: Record<string, unknown>;
}

export interface DelegateInputIssue {
  path: string;
  message: string;
}

export type DelegateToolInputParse =
  | { ok: true; input: DelegateToolInput }
  | { ok: false; issues: DelegateInputIssue[] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseItem(raw: unknown): { ok: true; item: DelegateItem } | { ok: false; issue: DelegateInputIssue } {
  if (!isPlainObject(raw)) return { ok: false, issue: { path: 'item', message: 'expected an object' } };
  const batchId = raw.batchId;
  const index = raw.index;
  const total = raw.total;
  if (typeof batchId !== 'string' || !batchId) return { ok: false, issue: { path: 'item.batchId', message: 'expected a non-empty string' } };
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 1) return { ok: false, issue: { path: 'item.index', message: 'expected a positive integer' } };
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 1) return { ok: false, issue: { path: 'item.total', message: 'expected a positive integer' } };
  if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.length > 200)) return { ok: false, issue: { path: 'item.label', message: 'expected a string of at most 200 chars' } };
  return {
    ok: true,
    item: { batchId, index, total, ...(raw.label !== undefined ? { label: raw.label as string } : {}) },
  };
}

/**
 * `delegate` 工具输入校验。`title`/`task` 必填；`tier` 在不带 `agent` 时
 * 必填、带合法 `agent` 时可省（POO-556 脑库，跨字段规则沿用 reason_required
 * 的先例只在解析层表达——本手写校验器（协调器用的唯一运行时校验路径）
 * 拒绝无 agent 无 tier 的输入，zod 注册面只表达 optional）；`model` 存在时
 * `reason` 必填（reason_required 的判定在解析层做，校验器不跨字段表达）。
 */
export function parseDelegateToolInput(raw: unknown): DelegateToolInputParse {
  const issues: DelegateInputIssue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '', message: 'expected an object' }] };
  }
  const title = raw.title;
  if (typeof title !== 'string' || !title.trim()) issues.push({ path: 'title', message: 'expected a non-empty string' });
  else if (title.length > DELEGATE_TITLE_MAX_CHARS) issues.push({ path: 'title', message: `expected at most ${DELEGATE_TITLE_MAX_CHARS} chars` });
  const task = raw.task;
  if (typeof task !== 'string' || !task.trim()) issues.push({ path: 'task', message: 'expected a non-empty string' });
  let agent: string | undefined;
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !raw.agent.trim()) issues.push({ path: 'agent', message: 'expected a non-empty string' });
    else if (raw.agent.length > DELEGATE_AGENT_NAME_MAX_CHARS) issues.push({ path: 'agent', message: `expected at most ${DELEGATE_AGENT_NAME_MAX_CHARS} chars` });
    else agent = raw.agent;
  }
  const tier = raw.tier;
  if (tier !== undefined) {
    if (typeof tier !== 'string' || !(DELEGATE_TIERS as readonly string[]).includes(tier)) {
      issues.push({ path: 'tier', message: `expected one of ${DELEGATE_TIERS.join(' | ')}` });
    }
  } else if (agent === undefined) {
    // POO-556：无 agent 引用时 tier 必填（有合法 agent 时由定义装配，可省）。
    issues.push({ path: 'tier', message: `expected one of ${DELEGATE_TIERS.join(' | ')} (required unless agent is provided)` });
  }
  // POO-553 第二裁定：capability 可选，缺省归一化为 'read'；显式传值时
  // 必须在枚举内（错值在解析层报 issue，而不是静默回落）。
  if (raw.capability !== undefined
    && (typeof raw.capability !== 'string' || !(DELEGATE_CAPABILITIES as readonly string[]).includes(raw.capability))) {
    issues.push({ path: 'capability', message: `expected one of ${DELEGATE_CAPABILITIES.join(' | ')}` });
  }
  const capability = normalizeDelegateCapability(raw.capability);
  let item: DelegateItem | undefined;
  if (raw.item !== undefined) {
    const parsedItem = parseItem(raw.item);
    if (!parsedItem.ok) issues.push(parsedItem.issue);
    else item = parsedItem.item;
  }
  let model: string | undefined;
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || !raw.model.trim()) issues.push({ path: 'model', message: 'expected a non-empty string' });
    else model = raw.model;
  }
  let reason: string | undefined;
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string') issues.push({ path: 'reason', message: 'expected a string' });
    else if (raw.reason.length > 500) issues.push({ path: 'reason', message: 'expected at most 500 chars' });
    else reason = raw.reason;
  }
  let outputSchema: Record<string, unknown> | undefined;
  if (raw.outputSchema !== undefined) {
    if (!isPlainObject(raw.outputSchema)) issues.push({ path: 'outputSchema', message: 'expected an object' });
    else outputSchema = raw.outputSchema;
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    input: {
      title: title as string,
      task: task as string,
      ...(tier !== undefined ? { tier: tier as DelegateTier } : {}),
      capability,
      ...(agent !== undefined ? { agent } : {}),
      ...(item ? { item } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
    },
  };
}

// ============================================================
// 交回状态位与错误码（与 host-llm-contract 词表同源）
// ============================================================

/** 交回状态位：六个出口。 */
export const DELEGATE_STATUSES = [
  'completed',
  'partial',
  'no_output',
  'timed_out',
  'failed',
  'cancelled',
] as const;
export type DelegateStatus = (typeof DELEGATE_STATUSES)[number];

/** 脑子跑过之后失败/超时/被停的机器可读原因。 */
export const DELEGATE_FAILURE_CODES = [
  'queue_timeout',
  'run_timeout',
  'cancelled_by_user',
  'insufficient_credit',
  'model_error',
  'policy_blocked',
  'no_progress',
  // POO-553 审查修复（P2-6）：网关在途上限的 409 拒绝（POO-239 的
  // in_flight_limit）单独成码——交回可辨识，主人指引「不要立即重派」。
  'in_flight_limit',
] as const;
export type DelegateFailureCode = (typeof DELEGATE_FAILURE_CODES)[number];

/** 派发被拒（脑子没启动）的错误码。 */
export const DELEGATE_REJECT_CODES = [
  'model_not_allowed',
  'tier_mismatch',
  'tier_unavailable',
  'reason_required',
  'budget_exceeded',
  'unavailable',
  'invalid_request',
] as const;
export type DelegateRejectCode = (typeof DELEGATE_REJECT_CODES)[number];

// ============================================================
// 交回形状
// ============================================================

/** 已完成到哪。 */
export interface DelegateProgress {
  done: number;
  total: number;
  lastItem?: string;
}

/** 出处。 */
export interface DelegateEvidenceItem {
  source: string;
  quote?: string;
  locator?: string;
}

/** 仅出场②：两类问题（没做到用户要求的 / 与原始材料不符的）。 */
export interface DelegateIssue {
  kind: 'not_done' | 'mismatch';
  detail: string;
  evidence: DelegateEvidenceItem[];
}

/** 脑子跑过：一次结构化交回（不含型号、花费、token 数）。 */
export interface DelegateRunResult {
  status: DelegateStatus;
  progress: DelegateProgress;
  conclusion: string;
  evidence: DelegateEvidenceItem[];
  uncertain: string[];
  issues?: DelegateIssue[];
  /** 越界回报（BD-05、PM-02）：脑子遇到需确认动作时不弹窗，回报主人。 */
  notes?: string;
  /** 非 completed 时的机器可读原因。 */
  failure?: { code: DelegateFailureCode; message: string };
}

/** 派发被拒：可选项回给主 agent（Q14）。 */
export interface DelegateRejectOptions {
  tiers: string[];
  models: string[];
}

/** 工具结果的两形态。 */
export type DelegateToolResult =
  | { ok: false; error: { code: DelegateRejectCode; message: string; options?: DelegateRejectOptions } }
  | { ok: true; result: DelegateRunResult };

// ============================================================
// worker 协议（主进程 ↔ Pi worker 子进程）
// ============================================================

/** 脑子的运行请求（入站 `delegate_run`）。 */
export interface DelegateRunRequest {
  prompt: string;
  systemPrompt: string;
  /** 解析后的档位（用于网关私有头 X-Polo-Model-Tier）。 */
  tier: DelegateTier;
  /** 工具面档位（POO-553 第二裁定）：协调器按输入装配（核对脑子强制 read）。
   * POO-608：保留继续用于日志与兜底——生效面优先看 {@link tools}。 */
  capability: DelegateCapability;
  /**
   * POO-608（契约③-C）：生效内建工具清单（取值为七个内建工具名 read/
   * grep/find/ls/edit/write/bash）。缺省时 worker 按
   * capabilityBuiltinTools(capability) 装配——旧主进程配新 worker、新主进
   * 程配旧 worker 都照旧。本卡只加形状与 builtinToolKinds 归一；装配接线
   * 在 C2。
   */
  tools?: readonly string[];
  /** 解析后的具体型号（严格使用，不回退）。 */
  modelId: string;
  outputSchema?: Record<string, unknown>;
  /** 客户端为每轮生成的批次标识（网关私有头 X-Polo-Delegate-Batch）。 */
  batchId?: string;
  // POO-553：原 maxRunMs（单脑墙钟上限）随四类硬限制撤销一并移除——worker
  // 侧不再有墙钟定时器，交回状态枚举（timed_out/queue_timeout 等）保留。
}

/** 入站：主进程让 worker 起一个脑子。 */
export interface DelegateRunMessage {
  type: 'delegate_run';
  id: string;
  parentToolUseId: string;
  canonicalTurnId: string;
  request: DelegateRunRequest;
}

/** 入站：取消一个在途脑子（被停的脑子不发 delegate_result，worker 直接终止会话）。 */
export interface DelegateCancelMessage {
  type: 'delegate_cancel';
  id: string;
}

/** 入站：主进程代执行脑子工具的回包。 */
export interface DelegateToolResponseMessage {
  type: 'delegate_tool_response';
  requestId: string;
  result: { content: string; isError: boolean };
}

/** 出站：脑子请求主进程代执行一个工具。 */
export interface DelegateToolRequestMessage {
  type: 'delegate_tool_request';
  delegateId: string;
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
}

/** 脑子的用量（只进内部记录，不进交回）。 */
export interface DelegateUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

/** 出站：脑子的结构化交回。被取消的脑子不发这条消息。 */
export interface DelegateResultMessage {
  type: 'delegate_result';
  id: string;
  result: {
    // r7 修订：词表含 cancelled——被取消/超时的脑子回一条**只带用量、不带
    // 结论**的结果（审查中项 6），协调器经迟到路径补记账。
    status: DelegateStatus;
    /** 脑子自己的最终文本（结论 + 出处序列化之前的原始产物）。 */
    text: string;
    usage?: DelegateUsage;
    /** 实际服务的型号（BD-17：与请求的型号可能不同，如实记录）。 */
    model?: string;
    /**
     * POO-609（C2）：本 run 按工具种类的调用次数（{@link DelegateToolCallCounts}
     * ——按尝试计数，被拒的调用也留痕）。无任何工具调用时缺省（协议增量
     * 可选字段，旧 worker 不带照旧）。
     */
    toolCalls?: DelegateToolCallCounts;
    failure?: { code: DelegateFailureCode; message: string };
  };
}

// ============================================================
// 子活动事件（B1 接缝的载荷；与 SessionEvent 的 tool_start/tool_result 同形）
// ============================================================

/**
 * 脑子的子活动事件。协调器发、BaseAgent 的接缝
 * （emitDelegateSubactivity）进 agent 事件队列、processEvent 落盘并推
 * renderer。`parentToolUseId` 指向 delegate 父条目；`toolUseId` 已由协调器
 * 规范化为 `${parentToolUseId}::${delegateId}::${rawToolCallId}`。
 */
export type DelegateSubactivityEvent =
  | {
      type: 'tool_start';
      sessionId: string;
      toolName: string;
      toolUseId: string;
      toolInput: Record<string, unknown>;
      turnId?: string;
      parentToolUseId: string;
      timestamp?: number;
    }
  | {
      type: 'tool_result';
      sessionId: string;
      toolUseId: string;
      toolName: string;
      result: string;
      turnId?: string;
      parentToolUseId: string;
      isError?: boolean;
      timestamp?: number;
    };

// ============================================================
// llm_query 信封新字段（请求体 LLMQueryRequest 不变）
// ============================================================

/**
 * `call_llm` 并入底座：至少一档已配置时主进程先做档位解析把具体型号填进
 * `request.model`，并带 `strictModel: true`（worker 不回退，直接失败并报错）；
 * 思考档位按信封解析而不是钉死 off。两个都是可选信封字段，缺省 = 旧行为。
 */
export interface LlmQueryEnvelopeExtras {
  thinkingLevel?: string;
  strictModel?: boolean;
}
