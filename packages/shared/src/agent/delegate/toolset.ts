/**
 * POO-533 换脑底座 — 脑子工具白名单（结构性收窄，Plan §3.2）
 *
 * 白名单硬编码：主进程一处定义；worker 侧的代理工具只是转发通道，名单
 * 同源于此。清单外的工具对脑子**不存在**（无法调用，不是「调用后拒绝」）。
 *
 * POO-553 第二裁定（2026-12-26）：工具面不再硬编码只读——由父智能体按
 * 任务类型选档（DelegateToolInput.capability，缺省 'read'）：
 * - read：读文件、搜索、列目录（Pi 内建 read/grep/find/ls，**worker 侧**
 *   执行，包加固围栏：realpath 界 + 逐段 lstat 拒符号链接 + 拒空字节，
 *   违例 throw——见 delegate-run.ts 的 assertBrainReadPath）；
 * - write：read 全集 ＋ edit/write（同一围栏——校验后的绝对路径写回参数
 *   再执行，界外照拒）；
 * - bash：write 全集 ＋ bash（**不受文件围栏**——owner 裁决：围栏只约束
 *   文件工具；cwd 钉在工作区内，命令本身可联网、可触达界外，与主会话
 *   bash 同一姿态；非交互权限面：灾难命令判定命中即拒＋凭据清洗）。
 * 数据源的只读工具（**主进程代执行**，与档位无关）：project_context_*、
 * 各连接器的 search / fetch。
 *
 * 不在清单内（显式排除，M9：use_tool / load_tools 必须显式断言）：
 * - 换脑工具本身（delegate）、use_tool、load_tools（防嵌套/防递归，
 *   PM-06/PM-07）；
 * - spawn_session、send_agent_message、任务订阅四个、automations_*（FR-19）；
 * - request_user_input、render_ui、generate_app、update_app_data、
 *   edit_file_at、browser_tool、宿主工具（polo_image_*、polo_publish_airdrop）、
 *   call_llm。bash/edit/write 改随档位（capabilityBuiltinTools）；网络
 *   **工具**（web-search/web-fetch）v1 不随本裁定放开，任何档位都没有
 *   ——bash 档的联网走命令本身，不走这两个工具。
 *
 * H9（命名不撞车）：脑子代理工具名**不得与主会话登记的任何工具名重合**。
 * 主会话登记的是 `mcp__session__*`（会话域）与 `mcp__<source>__*`（池），
 * 拦截器按显式登记名单过滤请求头；脑子的数据源代理工具统一加
 * `delegate_proxy_` 前缀，结构上不与任何登记名重合，也永远不进主会话的
 * registered 列表。
 */

// Pi 内建只读工具（r5：worker 侧执行，带加固围栏；复判认裸名）。
export const DELEGATE_BUILTIN_READ_TOOLS = ['read', 'grep', 'find', 'ls'] as const;

// POO-553 第二裁定：write/bash 档的 worker 内建工具（照 read 同一纪律：
// worker 侧执行；edit/write 带同一文件围栏，bash 的 cwd 钉在工作区内、
// 与主会话 bash 同一姿态）。网络面（web search/fetch）v1 不放开。
export const DELEGATE_BUILTIN_WRITE_TOOLS = ['edit', 'write'] as const;
export const DELEGATE_BUILTIN_SHELL_TOOLS = ['bash'] as const;

// 数据源只读工具（主进程代执行）。
export const DELEGATE_PROJECT_CONTEXT_TOOLS = [
  'project_context_search',
  'project_context_read',
  'project_context_grep',
  'project_context_read_lines',
] as const;

export const DELEGATE_CONNECTOR_TOOLS = [
  'connector_feishu_search',
  'connector_feishu_fetch',
  'connector_dingtalk_search',
  'connector_dingtalk_fetch',
  'connector_wecom_search',
  'connector_wecom_fetch',
] as const;

/** 脑子代理工具名前缀（H9：不与主会话登记名重合）。 */
export const DELEGATE_PROXY_TOOL_PREFIX = 'delegate_proxy_';

/** 白名单全集（裸逻辑名，不含代理前缀）。 */
export const DELEGATE_TOOL_WHITELIST: ReadonlySet<string> = new Set<string>([
  ...DELEGATE_BUILTIN_READ_TOOLS,
  ...DELEGATE_PROJECT_CONTEXT_TOOLS,
  ...DELEGATE_CONNECTOR_TOOLS,
]);

/**
 * POO-553 第二裁定：按档位给出的 worker 内建工具集。
 * - read（缺省）：read/grep/find/ls（全部带文件围栏）；
 * - write：read 全集 ＋ edit/write（同一围栏——校验后的绝对路径写回参数
 *   再执行，界外照拒）；
 * - bash：write 全集 ＋ bash（cwd 钉在工作区内；命令不受文件围栏——围栏
 *   只约束文件工具，owner 裁决——可联网）。
 * 数据源代理工具（delegate_proxy_*）与档位无关，三个档位一致。
 *
 * POO-608：返回值恒为 {@link SUB_AGENT_TOOL_NAMES} 的子集（ BrainToolKind）。
 */
export function capabilityBuiltinTools(capability: 'read' | 'write' | 'bash'): readonly BrainToolKind[] {
  switch (capability) {
    case 'write':
      return [...DELEGATE_BUILTIN_READ_TOOLS, ...DELEGATE_BUILTIN_WRITE_TOOLS];
    case 'bash':
      return [...DELEGATE_BUILTIN_READ_TOOLS, ...DELEGATE_BUILTIN_WRITE_TOOLS, ...DELEGATE_BUILTIN_SHELL_TOOLS];
    case 'read':
    default:
      return [...DELEGATE_BUILTIN_READ_TOOLS];
  }
}

// ============================================================
// POO-608：七种内建工具名单（定义面 tools 与声明句枚举的单一来源）
// ============================================================

/**
 * 七种内建工具（read/grep/find/ls/edit/write/bash），由上面三个既有数组按
 * 规范序拼出（读、写、命令三族，族内既有顺序）。library/types.ts 再导出
 * 本名单与 {@link BrainToolKind}（渲染层只能走 exports 的
 * `./agent/delegate/library/*`）；数据源工具照旧恒有，不在此列。
 */
export const SUB_AGENT_TOOL_NAMES: readonly BrainToolKind[] = [
  ...DELEGATE_BUILTIN_READ_TOOLS,
  ...DELEGATE_BUILTIN_WRITE_TOOLS,
  ...DELEGATE_BUILTIN_SHELL_TOOLS,
];

/** 七种内建工具的裸逻辑名（BrainToolKind）。 */
export type BrainToolKind =
  | (typeof DELEGATE_BUILTIN_READ_TOOLS)[number]
  | (typeof DELEGATE_BUILTIN_WRITE_TOOLS)[number]
  | (typeof DELEGATE_BUILTIN_SHELL_TOOLS)[number];

/** 七种内建名的集合视图（成员判定用，避免每次现建）。 */
export const SUB_AGENT_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(SUB_AGENT_TOOL_NAMES);

/**
 * POO-608：worker 运行请求 → 生效内建清单（按 {@link SUB_AGENT_TOOL_NAMES}
 * 规范序）。`tools` 在列的取值才生效（未知名剔除——fail-closed，协议外名
 * 绝不因出现在 request.tools 就变成脑子工具）；缺省按
 * {@link capabilityBuiltinTools} 展开——旧主进程配新 worker 照旧。
 * 参数用结构类型（DelegateRunRequest 的最小投影），保持本模块零依赖。
 */
export function builtinToolKinds(request: {
  capability: 'read' | 'write' | 'bash';
  tools?: readonly string[];
}): BrainToolKind[] {
  const requested = request.tools ?? capabilityBuiltinTools(request.capability);
  return SUB_AGENT_TOOL_NAMES.filter(kind => requested.includes(kind));
}

/** 显式排除名单（M9：防回归的断言用，也是主进程复判的deny清单）。 */
export const DELEGATE_EXPLICITLY_EXCLUDED_TOOLS: ReadonlySet<string> = new Set<string>([
  // 换脑工具本身 + 按需加载（防嵌套与递归，PM-06、M9）
  'delegate',
  'mcp__session__delegate',
  'use_tool',
  'mcp__session__use_tool',
  'load_tools',
  'mcp__session__load_tools',
  // 建会话 / 消息 / 任务订阅四个（FR-19）
  'spawn_session',
  'mcp__session__spawn_session',
  'send_agent_message',
  'mcp__session__send_agent_message',
  'subscribe_task',
  'unsubscribe_task',
  'list_task_subscriptions',
  'emit_task_event',
  // 自动化
  'automations_create',
  'automations_update',
  'automations_set_enabled',
  // 提问 / 界面 / 应用 / 文件编辑 / 浏览器（PM-07 等）
  'request_user_input',
  'mcp__session__request_user_input',
  'render_ui',
  'generate_app',
  'update_app_data',
  'edit_file_at',
  'open_file_in_sidebar',
  'browser_tool',
  // 宿主工具
  'polo_image_generate',
  'polo_image_batch',
  'polo_publish_airdrop',
  // 一次性模型调用
  'call_llm',
  // POO-553 第二裁定：bash/edit/write 不再在此一刀切排除——它们随档位
  // （capability 'write'/'bash'）进入 worker 内建工具面，由
  // capabilityBuiltinTools / judgeDelegateToolRequest 的档位判定管。
  // 网络面（WebFetch/WebSearch 的 Pi 对应物 web-search/web-fetch）v1 仍不
  // 放开：它们本来就不在任何档位的内建集里。
]);

/** 裸逻辑名是否在白名单内。 */
export function isDelegateToolAllowed(logicalName: string): boolean {
  return DELEGATE_TOOL_WHITELIST.has(logicalName);
}

/** 脑子代理工具名（H9 前缀）。 */
export function delegateProxyToolName(logicalName: string): string {
  return `${DELEGATE_PROXY_TOOL_PREFIX}${logicalName}`;
}

/** 从代理工具名还原裸逻辑名；非本前缀的名字返回 undefined。 */
export function delegateLogicalToolName(proxyName: string): string | undefined {
  if (!proxyName.startsWith(DELEGATE_PROXY_TOOL_PREFIX)) return undefined;
  return proxyName.slice(DELEGATE_PROXY_TOOL_PREFIX.length);
}

/**
 * 主进程复判（防御纵深）：收到 `delegate_tool_request` 时按同一白名单
 * 复判一次。Pi 内建名（read/grep/find/ls + 生效清单里的 edit/write/bash）
 * 走裸名转发（worker 代理层定义的同名工具在 H9 意义上是安全的——
 * 它们不在主会话的 registered 列表）；数据源工具走 `delegate_proxy_`
 * 前缀。复判不接受任何显式排除名单里的名字（含 `mcp__session__delegate`
 * 等一切拼装形式）。
 *
 * POO-608：第二参改为**本 run 允许的内建名集合**（清单驱动，C2 传生效清
 * 单；缺省＝只读四件，与旧 'read' 档缺省语义一致）。集合外的裸内建名一律
 * 拒——复判不再感知档位枚举，只认清单。
 */
export function judgeDelegateToolRequest(
  toolName: string,
  allowedBuiltins: ReadonlySet<string> | readonly string[] = DELEGATE_BUILTIN_READ_TOOLS,
): { allowed: true; logicalName: string } | { allowed: false; reason: string } {
  if (DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has(toolName)) {
    return { allowed: false, reason: `tool ${toolName} is not available to a delegate brain` };
  }
  const fromProxy = delegateLogicalToolName(toolName);
  if (fromProxy !== undefined) {
    if (!DELEGATE_TOOL_WHITELIST.has(fromProxy)) {
      return { allowed: false, reason: `tool ${fromProxy} is not in the delegate whitelist` };
    }
    return { allowed: true, logicalName: fromProxy };
  }
  // 裸内建名（按本 run 生效清单）——统一拷成 Set（≤7 项，代价可忽略；
  // ReadonlySet 与数组都可迭代）。
  const allowedSet = new Set<string>(allowedBuiltins);
  if (allowedSet.has(toolName)) {
    return { allowed: true, logicalName: toolName };
  }
  return { allowed: false, reason: `tool ${toolName} is not in the allowed delegate tool set for this run` };
}
