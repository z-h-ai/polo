/**
 * POO-535 换脑·两通道一致 — Claude 通道的脑子（嵌套 query）工具层
 *
 * 与 Pi 通道的 delegate-run.ts 同一套结构性收窄（Plan §3.2）：白名单之外
 * 的工具对脑子**不存在**。通道差异只有实现落点：
 * - 内建只读工具：Pi 是 worker 侧的 read/grep/find/ls（带加固围栏）；
 *   Claude 是 SDK 内建的 Read/Grep/Glob/LS（脑子自己子进程的原生工具，
 *   等于主会话同款读面），围栏用 PreToolUse 拒绝式路径界
 *   （{@link guardDelegateBrainReadPath}，纪律照 assertBrainReadPath：
 *   拒空字节、拒 ~/$HOME 展开形式、界外拒绝、逐段拒符号链接）。
 * - 数据源只读工具：两通道同为**主进程代执行**——脑子的
 *   `delegate_proxy_*` 工具（H9 前缀，不与主会话登记名重合）经
 *   coordinator 的 handleToolRequest 复判白名单、发子活动事件（B1）、
 *   非交互执行（PM-02）。
 *
 * 本模块不含脑子运行循环（在 claude-agent.ts 的 sendDelegateRun）；代理
 * 工具的 schema 与描述直接取自 session-tools-core 的 canonical 注册表
 * （与主会话同一份定义）。
 */

import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { SESSION_TOOL_REGISTRY } from '@polo-ai/session-tools-core';
import {
  DELEGATE_CONNECTOR_TOOLS,
  DELEGATE_PROJECT_CONTEXT_TOOLS,
  delegateProxyToolName,
} from './delegate/toolset.ts';

// ============================================================
// 白名单的 Claude 通道落点
// ============================================================

/**
 * Pi 白名单内建读工具（read/grep/find/ls）的 Claude SDK 对应名。映射是
 * 通道实现细节；白名单的能力集（读文件 / 搜索 / 列目录）与 Pi 一致。
 */
export const DELEGATE_BRAIN_SDK_READ_TOOLS = ['Read', 'Grep', 'Glob', 'LS'] as const;

/**
 * maxTurns 兜底（Plan §3.2：Claude 通道 runDelegate 用 maxTurns 与
 * abortController 兜底）。真正的截止是协调器的 maxRunMs（默认 600s）；
 * 这个上限只防「模型无限工具循环」——一次正常的读搜 + 交回远用不到。
 */
export const DELEGATE_BRAIN_MAX_TURNS = 40;

/**
 * 脑子嵌套 query 的显式排除名单（belt-and-braces；结构性收窄靠
 * `tools: [...读工具, ...代理工具]` 的显式数组，这里把 Plan §3.2 的
 * 「不在清单内」逐名钉住）：原生子智能体（Task/Agent——本卡关闭的两条
 * 路）、bash/写工具、宿主工具、一次性模型调用，以及主会话的会话域工具
 * 名（脑子只挂 delegate_brain 服务器，这些名字在它的子进程里本就
 * 不存在；显式列出是 M9 的防回归断言）。
 */
export const DELEGATE_BRAIN_DISALLOWED_TOOLS: readonly string[] = [
  // Claude-native subagent paths — closed by POO-535.
  'Task',
  'Agent',
  // writes / shell / web / interactive UI
  'Bash',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
  'Skill',
  'KillShell',
  'SlashCommand',
  // session-domain tools of the MAIN session (never mounted on a brain;
  // explicit for M9)
  'mcp__session__delegate',
  'mcp__session__call_llm',
  'mcp__session__spawn_session',
  'mcp__session__use_tool',
  'mcp__session__load_tools',
  'mcp__session__send_agent_message',
  'mcp__session__request_user_input',
  'mcp__session__render_ui',
  'mcp__session__generate_app',
  'mcp__session__edit_file_at',
  'mcp__session__browser_tool',
  'mcp__session__automations_create',
  'mcp__session__automations_update',
  'mcp__session__automations_set_enabled',
  'polo_image_generate',
  'polo_image_batch',
  'polo_publish_airdrop',
];

/** 脑子可见的数据源工具族开关（与主会话当回合的旗标同源，缺省=不可见）。 */
export interface DelegateBrainDataSources {
  projectContext: boolean;
  feishu: boolean;
  folder: boolean;
  dingtalk: boolean;
  wecom: boolean;
}

/**
 * 本回合脑子可见的数据源逻辑名（fail-closed：主会话当回合看不见的工具
 * 对脑子也不存在——与 Pi 通道 delegateProxySpecs 的纪律一致）。
 */
export function visibleDelegateBrainDataSourceNames(
  sources: DelegateBrainDataSources,
): string[] {
  const names: string[] = [];
  if (sources.projectContext) names.push(...DELEGATE_PROJECT_CONTEXT_TOOLS);
  if (sources.feishu) names.push('connector_feishu_search', 'connector_feishu_fetch');
  if (sources.folder) names.push('connector_folder_read', 'connector_folder_search');
  if (sources.dingtalk) names.push('connector_dingtalk_search', 'connector_dingtalk_fetch');
  if (sources.wecom) names.push('connector_wecom_search', 'connector_wecom_fetch');
  return names;
}

// ============================================================
// 内建读工具的路径围栏（PreToolUse 拒绝式）
// ============================================================

const EXPANDING_PATH_PREFIX = /^(~|\$\{HOME\}|\$HOME)(\/|$)/;

/**
 * 内建读工具调用前的路径界校验（Claude 通道的 r5 围栏对应物）。返回
 * 拒绝理由（block）或 null（放行）。纪律与 Pi 的 assertBrainReadPath
 * 一致：拒空字节、拒 ~/$HOME 展开形式（工具会把它展开成界外落点）、
 * 界外拒绝、逐段 lstat 拒符号链接。差异只在执行形态：Pi 是包装工具
 * throw，Claude 是 PreToolUse 拒绝（SDK 契约下同样不会执行工具）。
 */
export function guardDelegateBrainReadPath(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): string | null {
  // 只护栏内建读工具；代理工具（delegate_proxy_*）不在此列。
  if (!(DELEGATE_BRAIN_SDK_READ_TOOLS as readonly string[]).includes(toolName)) return null;
  const pathArgKeys = ['file_path', 'path', 'file', 'cwd', 'dir', 'directory'];
  for (const key of pathArgKeys) {
    const raw = input?.[key];
    if (typeof raw !== 'string' || raw === '') continue;
    const denial = denyBrainPathForm(raw, cwd);
    if (denial) return denial;
  }
  return null;
}

/** 单个路径参数的校验（guardDelegateBrainReadPath 的判定核心；导出供测试）。 */
export function denyBrainPathForm(raw: string, cwd: string): string | null {
  if (raw.includes('\0')) {
    return 'DELEGATE_PATH_INVALID: Null byte in path is forbidden';
  }
  if (EXPANDING_PATH_PREFIX.test(raw)) {
    return `DELEGATE_PATH_FORM_FORBIDDEN: "${raw}" uses a path form (~ / $HOME) the delegate brain cannot verify — pass an absolute or working-directory-relative path instead.`;
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(cwd);
  } catch {
    return `DELEGATE_PATH_BOUNDARY_UNAVAILABLE: working directory "${cwd}" is not readable`;
  }
  const rawRoot = resolve(cwd);
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const under = (target: string, root: string): boolean =>
    target === root || target.startsWith(root + sep);
  let verified: string | null = null;
  if (under(candidate, realRoot)) verified = candidate;
  else if (under(candidate, rawRoot)) {
    const relToRaw = relative(rawRoot, candidate);
    verified = relToRaw ? join(realRoot, relToRaw) : realRoot;
  }
  if (!verified) {
    return `DELEGATE_PATH_OUTSIDE_BOUNDARY: "${raw}" is outside the delegate brain's working directory (${realRoot}). The brain cannot read it without authorization — report this boundary to the caller instead of retrying.`;
  }
  // 逐段拒绝符号链接（一律按真实界走；ENOENT 之后的段还不存在，不可能有链接）。
  const rel = relative(realRoot, verified);
  if (rel && rel !== '.') {
    const segments = rel.split(sep).filter(Boolean);
    let current = realRoot;
    for (const segment of segments) {
      current = join(current, segment);
      let stats;
      try {
        stats = lstatSync(current);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 'ENOENT') break;
        return `DELEGATE_PATH_CHECK_FAILED: ${(error as Error).message}`;
      }
      if (stats.isSymbolicLink()) {
        return `DELEGATE_PATH_SYMLINK_FORBIDDEN: "${raw}" traverses a symbolic link`;
      }
    }
  }
  return null;
}

// ============================================================
// 数据源代理工具（H9 前缀；主进程代执行的转发通道）
// ============================================================

/** 脑子代理工具的回调面（sendDelegateRun 装配；与 Pi 的 BrainToolWiring 同形）。 */
export interface DelegateBrainProxyWiring {
  /** 运行标识（delegateId；协调器的在途表键）。 */
  delegateId: string;
  /** 取消/中止后的代执行请求一律短路拒绝。 */
  isCancelled: () => boolean;
  /** 主进程代执行（coordinator.handleToolRequest 的本 run 路由）。 */
  onToolRequest: (req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>;
}

/**
 * 脑子的数据源代理 SDK 工具。schema 与描述取 canonical 注册表（与主会话
 * 同一份定义）；调用经 wiring 转发主进程——白名单复判、子活动事件、
 * 非交互执行都发生在那一侧。
 */
export function buildDelegateBrainProxyTools(
  visibleLogicalNames: readonly string[],
  wiring: DelegateBrainProxyWiring,
  // SDK tool defs flow back as loosely-typed definitions; same looseness as
  // registryTool in session-scoped-tools.ts.
): any[] {
  return visibleLogicalNames
    .map((logicalName) => {
      const def = SESSION_TOOL_REGISTRY.get(logicalName);
      if (!def) return null;
      const proxyName = delegateProxyToolName(logicalName); // H9 前缀
      // The `as any` on schema bridges the same Zod generic-variance issue as
      // registryTool in session-scoped-tools.ts (.shape types flow into
      // Record<string, ZodType<unknown>>).
      return tool(
        proxyName,
        def.description,
        // (the rule doesn't flag `.shape as any` — no directive needed, same
        // as the registryTool twin)
        def.inputSchema.shape as any,
        async (args: Record<string, unknown>) => {
          if (wiring.isCancelled()) {
            return {
              content: [{ type: 'text' as const, text: 'Delegate cancelled.' }],
              isError: true,
            };
          }
          const requestId = `dtl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const result = await wiring.onToolRequest({
            delegateId: wiring.delegateId,
            requestId,
            toolName: proxyName,
            args: args ?? {},
          });
          return {
            content: [{ type: 'text' as const, text: result.content }],
            ...(result.isError ? { isError: true } : {}),
          };
        },
        def.readOnly ? { annotations: { readOnlyHint: true } } : undefined,
      );
    })
    .filter((t): t is NonNullable<typeof t> => t !== null);
}

/**
 * 脑子专用的 SDK MCP 服务器（独立实例，绝不复用主会话的 'session'
 * 服务器——那上面有 delegate/call_llm/spawn_session 等一切清单外工具）。
 * 服务器名不带 'session'，产物工具名是 `mcp__delegate_brain__delegate_proxy_*`，
 * 与主会话登记名结构上不重合（H9）。
 */
export function createDelegateBrainProxyServer(
  visibleLogicalNames: readonly string[],
  wiring: DelegateBrainProxyWiring,
) {
  return createSdkMcpServer({
    name: 'delegate_brain',
    version: '1.0.0',
    tools: buildDelegateBrainProxyTools(visibleLogicalNames, wiring),
  });
}
