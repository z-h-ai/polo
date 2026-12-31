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
  capabilityBuiltinTools,
  type BrainToolKind,
  delegateProxyToolName,
} from './delegate/toolset.ts';

// ============================================================
// 白名单的 Claude 通道落点
// ============================================================

/**
 * Pi 白名单内建读工具（read/grep/find/ls）的 Claude SDK 对应名。映射是
 * 通道实现细节；白名单的能力集（读文件 / 搜索 / 列目录）与 Pi 一致。
 * 注：@anthropic-ai/claude-agent-sdk 0.2.123 没有内建 `LS` 工具（sdk-tools
 * 契约里只有 Read/Grep/Glob）——目录列举由 Glob 的模式匹配承担，Pi 的
 * `ls` 在本通道没有对应物，不列幻影名。
 */
export const DELEGATE_BRAIN_SDK_READ_TOOLS = ['Read', 'Grep', 'Glob'] as const;

/**
 * POO-553 第二裁定：write/bash 档的 Claude SDK 对应名。Edit/Write 是
 * SDK 原生文件写工具（file_path 参数，走 PreToolUse 文件围栏）；Bash 的
 * cwd 钉在 query 的 cwd（= 会话工作目录），与主会话 bash 同一姿态——
 * owner 裁决：文件围栏只约束文件工具，Bash 不进围栏 matcher，命令本身
 * 可联网，另有非交互灾难命令判定（PreToolUse 命中即拒）。网络**工具**
 * （WebFetch/WebSearch）v1 不随本裁定放开——bash 档的联网走命令，不走
 * 这两个工具。
 */
export const DELEGATE_BRAIN_SDK_WRITE_TOOLS = ['Edit', 'Write'] as const;
export const DELEGATE_BRAIN_SDK_SHELL_TOOLS = ['Bash'] as const;

/** 档位 → SDK 工具面（与 shared 的 capabilityBuiltinTools 同构）。POO-609（C2）起
 * 是清单版的薄包装（缺省 `tools` 的请求按档位展开——SA-C2-09 的通道兜底）。 */
export function sdkBrainToolsForCapability(capability: 'read' | 'write' | 'bash'): readonly string[] {
  return sdkBrainToolsForKinds(capabilityBuiltinTools(capability));
}

// ============================================================
// POO-609（C2）— 内建工具名（BrainToolKind）→ Claude SDK 工具名映射
// ============================================================

/**
 * 七种内建工具的 Claude SDK 对应名。通道常量（POO-553 起 0.2.123 的既成事
 * 实，本卡只把它写成因名映射）：
 * - `read→Read`、`grep→Grep`、`edit→Edit`、`write→Write`、`bash→Bash`；
 * - `find→Glob`：SDK 的文件查找工具是 Glob（模式匹配找文件）；
 * - `ls→undefined`：SDK 没有 `LS` 工具，目录列举由 Glob 承担——**静默剥
 *   掉、不列幻影名 `LS`**（派发方裁决：也不做声明句替换，声明句与通道无
 *   关；方案 §5.1/§8 口径「由找文件工具承担」）。
 */
export const DELEGATE_BRAIN_SDK_TOOL_BY_KIND: Record<BrainToolKind, string | undefined> = {
  read: 'Read',
  grep: 'Grep',
  find: 'Glob',
  ls: undefined,
  edit: 'Edit',
  write: 'Write',
  bash: 'Bash',
};

/** Claude SDK 工具面的规范序（去重后按此序输出——装配与围栏 matcher 同源）。 */
const DELEGATE_BRAIN_SDK_CANONICAL_ORDER: readonly string[] = [
  ...DELEGATE_BRAIN_SDK_READ_TOOLS,
  ...DELEGATE_BRAIN_SDK_WRITE_TOOLS,
  ...DELEGATE_BRAIN_SDK_SHELL_TOOLS,
];

/**
 * POO-609（C2）：内建清单 → Claude SDK 工具名清单（规范序、去重——
 * `find` 与 `ls` 共用 Glob 的通道常量在成对出现时只装一个）。未知名在
 * toolset 的 builtinToolKinds 已剔除，到不了这里。
 */
export function sdkBrainToolsForKinds(kinds: readonly BrainToolKind[]): string[] {
  const granted = new Set<string>();
  for (const kind of kinds) {
    const sdk = DELEGATE_BRAIN_SDK_TOOL_BY_KIND[kind];
    if (sdk) granted.add(sdk);
  }
  return DELEGATE_BRAIN_SDK_CANONICAL_ORDER.filter(name => granted.has(name));
}

/**
 * POO-609（C2）：按**已授予 SDK 名**收窄的排除名单——Edit/Write/Bash 在
 * 显式 tools 数组里之后，从 belt-and-braces 名单里让位（结构性收窄靠显式
 * tools 数组；本名单只兜底）。Task/Agent 嵌套、宿主会话域工具、网络工具
 * （WebFetch/WebSearch 工具面；bash 的联网走命令）在任何授予面都结构性
 * 排除。
 */
export function delegateBrainDisallowedToolsForGranted(grantedSdkTools: readonly string[]): readonly string[] {
  const granted: ReadonlySet<string> = new Set(grantedSdkTools);
  return DELEGATE_BRAIN_DISALLOWED_TOOLS.filter((name) => !granted.has(name));
}

/**
 * POO-553（2026-12-26 用户裁定）：DELEGATE_BRAIN_MAX_TURNS=40 已撤——SDK
 * query 调用不再传 maxTurns（脑子单次寿命与回合上限类限制完全取消）。
 * 「模型无限工具循环」的风险由该裁定明示接受；真正的截止只剩显式取消
 * （abortController，用户停止 / worker 终止）。
 */

/**
 * 脑子嵌套 query 的显式排除名单（belt-and-braces 的 read 基线；结构性收
 * 窄靠 `tools: [...档位工具, ...代理工具]` 的显式数组，这里把 Plan §3.2
 * 的「不在清单内」逐名钉住）：原生子智能体（Task/Agent——POO-535 关闭的
 * 两条路）、写/shell（POO-553 第二裁定后随档位放开，见
 * {@link delegateBrainDisallowedToolsFor}）、网络面（WebFetch/WebSearch
 * ——v1 不随裁定放开，任何档位都排除）、宿主工具、一次性模型调用，以及
 * 主会话的会话域工具名（脑子只挂 delegate_brain 服务器，这些名字在它的
 * 子进程里本就不存在；显式列出是 M9 的防回归断言）。
 */
export const DELEGATE_BRAIN_DISALLOWED_TOOLS: readonly string[] = [
  // Claude-native subagent paths — closed by POO-535.
  'Task',
  'Agent',
  // writes / shell — POO-553 第二裁定后随档位放开（read 档保持排除；
  // delegateBrainDisallowedToolsFor 按 capability 让位）。
  'Bash',
  'Edit',
  'Write',
  // network TOOLS — not granted at ANY tier (v1); a bash-tier brain still
  // reaches the network through Bash commands (owner ruling), not through
  // these.
  'WebFetch',
  'WebSearch',
  // other writes the explicit tools array never grants (belt-and-braces)
  'MultiEdit',
  'NotebookEdit',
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

/**
 * POO-553 第二裁定：按档位收窄的排除名单（POO-609 C2 起是
 * {@link delegateBrainDisallowedToolsForGranted} 的档位薄包装——缺省
 * `tools` 的请求按档位展开）。
 */
export function delegateBrainDisallowedToolsFor(capability: 'read' | 'write' | 'bash'): readonly string[] {
  return delegateBrainDisallowedToolsForGranted([...sdkBrainToolsForCapability(capability)]);
}

/** 脑子可见的数据源工具族开关（与主会话当回合的旗标同源，缺省=不可见）。 */
export interface DelegateBrainDataSources {
  projectContext: boolean;
  feishu: boolean;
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
  if (sources.dingtalk) names.push('connector_dingtalk_search', 'connector_dingtalk_fetch');
  if (sources.wecom) names.push('connector_wecom_search', 'connector_wecom_fetch');
  return names;
}

// ============================================================
// 内建读工具的路径围栏（PreToolUse 拒绝式）
// ============================================================

const EXPANDING_PATH_PREFIX = /^(~|\$\{HOME\}|\$HOME)(\/|$)/;

/** 围栏判定结果：拒绝（带理由）或放行（可带写回后的参数）。 */
export interface DelegateBrainReadVerdict {
  /** 非空＝拒绝（PreToolUse block 的 reason）。 */
  deny?: string;
  /** 放行且路径被规范化时：写回参数的 updatedInput（校验串＝执行串）。 */
  updatedInput?: Record<string, unknown>;
}

/**
 * 内建读工具调用前的路径界校验（Claude 通道的 r5 围栏对应物）。拒绝时
 * 返回 `deny` 理由（PreToolUse block）；放行且路径需要规范化时返回
 * `updatedInput`（把**校验后的绝对路径写回**——SDK 先 trim 再展开 `~`，
 * 所以除拒绝「前后空白」形式外，还必须让围栏校验的字符串等于工具执行
 * 的字符串，与 Pi 的「校验后写回」同语义；0.2.123 二进制已确认尊重
 * updatedInput）。纪律与 Pi 的 assertBrainReadPath 一致：拒空字节、拒
 * ~/$HOME 展开形式、界外拒绝、逐段 lstat 拒符号链接。POO-609（C2 审查
 * R5）：护栏范围由**已授予 SDK 名**派生（不再看 request.capability——
 * 档位与清单可能不一致，授予清单才是真相）：已授予的文件工具（读三件与
 * Edit/Write）在栏内，Bash 不拦（命令不是路径参数），未授予的工具对脑子
 * 结构性不存在、无须护栏。缺省参数＝只读三件（无清单的既有直调形状）。
 */
export function guardDelegateBrainReadPath(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  grantedSdkTools: readonly string[] = DELEGATE_BRAIN_SDK_READ_TOOLS,
): DelegateBrainReadVerdict {
  // 护栏范围 = 已授予 SDK 名里的文件工具（读三件 + Edit/Write）。代理工
  // 具（delegate_proxy_*）与 Bash（命令不是路径参数；cwd 钉在 query 的
  // cwd，与主会话 bash 同一姿态）不在此列。
  const granted: ReadonlySet<string> = new Set(grantedSdkTools);
  const guarded = new Set<string>([
    ...DELEGATE_BRAIN_SDK_READ_TOOLS,
    ...DELEGATE_BRAIN_SDK_WRITE_TOOLS,
  ].filter((name) => granted.has(name)));
  if (!guarded.has(toolName)) return {};
  const pathArgKeys = ['file_path', 'path', 'file', 'cwd', 'dir', 'directory'];
  let updatedInput: Record<string, unknown> | undefined;
  for (const key of pathArgKeys) {
    const raw = input?.[key];
    if (typeof raw !== 'string' || raw === '') continue;
    const verdict = verifyBrainPathForm(raw, cwd);
    if (verdict.kind === 'deny') return { deny: verdict.reason };
    if (verdict.verified !== undefined && verdict.verified !== raw) {
      updatedInput = { ...input, [key]: verdict.verified };
    }
  }
  // 审查三轮阻塞：SDK Glob 遇到**绝对 pattern** 会拆成「基目录＋相对模
  // 式」并以该基目录为搜索根——`path` 参数管不住，绝对 pattern 等于把搜
  // 索根改到界外。拒绝绝对 pattern，顺带拒含 `..` 段的（同一逃逸类）；
  // 正常 cwd 相对 pattern 不受影响。Grep 的 pattern 是正则不是路径，不在此列。
  if (toolName === 'Glob') {
    const pattern = input?.pattern;
    if (typeof pattern === 'string' && pattern !== '') {
      if (isAbsolute(pattern)) {
        return {
          deny: `DELEGATE_PATH_OUTSIDE_BOUNDARY: Glob pattern "${pattern}" is absolute — the runtime turns it into its own search root, outside the brain's verified boundary. Use a cwd-relative pattern (with the path parameter) instead.`,
        };
      }
      if (pattern.split(/[\\/]+/).includes('..')) {
        return {
          deny: `DELEGATE_PATH_OUTSIDE_BOUNDARY: Glob pattern "${pattern}" traverses parent segments (..) — the search root cannot be verified. Use a cwd-relative pattern instead.`,
        };
      }
    }
  }
  return updatedInput ? { updatedInput } : {};
}

/** 单个路径参数的校验（guardDelegateBrainReadPath 的判定核心；导出供测试）。 */
export function verifyBrainPathForm(
  raw: string,
  cwd: string,
): { kind: 'deny'; reason: string } | { kind: 'ok'; verified?: string } {
  // 审查阻塞 1：SDK 对路径参数先 trim 再展开 `~`——「前导/尾随空白＋~」
  // 这类形式在未 trim 的原串上界内、trim 后展开成界外落点。围栏直接拒绝
  // 一切前后空白形式（工具对空白路径本来也无意义）。
  if (raw !== raw.trim()) {
    return { kind: 'deny', reason: `DELEGATE_PATH_FORM_FORBIDDEN: "${raw}" carries leading/trailing whitespace — the runtime trims it before use, so the delegate brain cannot verify what will actually be read. Pass a clean absolute or working-directory-relative path.` };
  }
  if (raw.includes('\0')) {
    return { kind: 'deny', reason: 'DELEGATE_PATH_INVALID: Null byte in path is forbidden' };
  }
  if (EXPANDING_PATH_PREFIX.test(raw)) {
    return { kind: 'deny', reason: `DELEGATE_PATH_FORM_FORBIDDEN: "${raw}" uses a path form (~ / $HOME) the delegate brain cannot verify — pass an absolute or working-directory-relative path instead.` };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(cwd);
  } catch {
    return { kind: 'deny', reason: `DELEGATE_PATH_BOUNDARY_UNAVAILABLE: working directory "${cwd}" is not readable` };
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
    return { kind: 'deny', reason: `DELEGATE_PATH_OUTSIDE_BOUNDARY: "${raw}" is outside the delegate brain's working directory (${realRoot}). The brain cannot read it without authorization — report this boundary to the caller instead of retrying.` };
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
        return { kind: 'deny', reason: `DELEGATE_PATH_CHECK_FAILED: ${(error as Error).message}` };
      }
      if (stats.isSymbolicLink()) {
        return { kind: 'deny', reason: `DELEGATE_PATH_SYMLINK_FORBIDDEN: "${raw}" traverses a symbolic link` };
      }
    }
  }
  // 界内相对路径写回校验后的绝对路径（Pi「校验后写回」同语义）。
  return { kind: 'ok', verified };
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
