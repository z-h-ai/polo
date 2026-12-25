/**
 * POO-533 换脑底座 — 脑子工具白名单（结构性收窄，Plan §3.2）
 *
 * 白名单硬编码：主进程一处定义；worker 侧的代理工具只是转发通道，名单
 * 同源于此。清单外的工具对脑子**不存在**（无法调用，不是「调用后拒绝」）。
 *
 * 在清单内（全部只读；r5 修订——内建读工具 worker 侧执行）：
 * - 读文件、搜索、列目录（Pi 内建 read / grep / find / ls，**worker 侧**
 *   执行，包加固围栏：realpath 界 + 逐段 lstat 拒符号链接 + 拒空字节，
 *   违例 throw——见 delegate-run.ts 的 assertBrainReadPath）；
 * - 数据源的只读工具（**主进程代执行**）：project_context_{search,read,
 *   grep,read_lines}、各连接器的 search / fetch。
 *
 * 不在清单内（显式排除，M9：use_tool / load_tools 必须显式断言）：
 * - 换脑工具本身（delegate）、use_tool、load_tools（防嵌套/防递归，
 *   PM-06/PM-07）；
 * - spawn_session、send_agent_message、任务订阅四个、automations_*（FR-19）；
 * - request_user_input、render_ui、generate_app、update_app_data、
 *   edit_file_at、browser_tool、宿主工具（polo_image_*、polo_publish_airdrop）、
 *   call_llm、bash / edit / write 等一切写工具。
 *
 * H9（命名不撞车）：脑子代理工具名**不得与主会话登记的任何工具名重合**。
 * 主会话登记的是 `mcp__session__*`（会话域）与 `mcp__<source>__*`（池），
 * 拦截器按显式登记名单过滤请求头；脑子的数据源代理工具统一加
 * `delegate_proxy_` 前缀，结构上不与任何登记名重合，也永远不进主会话的
 * registered 列表。
 */

// Pi 内建只读工具（r5：worker 侧执行，带加固围栏；复判认裸名）。
export const DELEGATE_BUILTIN_READ_TOOLS = ['read', 'grep', 'find', 'ls'] as const;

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
  'connector_folder_read',
  'connector_folder_search',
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
  // 一次性模型调用与一切写工具
  'call_llm',
  'bash',
  'edit',
  'write',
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
 * 复判一次。Pi 内建的 read/grep/find/ls 走裸名转发（worker 代理层定义的
 * 同名工具在 H9 意义上是安全的——它们不在主会话的 registered 列表）；
 * 数据源工具走 `delegate_proxy_` 前缀。复判不接受任何显式排除名单里的
 * 名字（含 `mcp__session__delegate` 等一切拼装形式）。
 */
export function judgeDelegateToolRequest(toolName: string): { allowed: true; logicalName: string } | { allowed: false; reason: string } {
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
  // 裸内建名（read/grep/find/ls）。
  if (DELEGATE_BUILTIN_READ_TOOLS.includes(toolName as (typeof DELEGATE_BUILTIN_READ_TOOLS)[number])) {
    return { allowed: true, logicalName: toolName };
  }
  return { allowed: false, reason: `tool ${toolName} is not in the delegate whitelist` };
}
