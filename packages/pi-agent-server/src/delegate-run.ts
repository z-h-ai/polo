/**
 * POO-533 换脑底座 — worker 侧：一次性脑子的运行器（Pi 通道「有手的脑子」）
 *
 * 形态（Plan §3.1.2）：复用 ephemeral 会话的创建形态（PiSessionManager
 * .inMemory()、隔离 agentDir），差别有三点：只给自建的代理工具层；思考档位
 * 按信封解析而不是 HELPER_THINKING_LEVEL；可取消（POO-553：无墙钟超时）。
 *
 * 硬约束落实：
 * - H5：**自建工具层**，绝不复用 buildProxyTools()（它带主回合的截断闸、
 *   权限握手与 promptTurns.capture()——delegate_run 从 stdin 进来不在回合
 *   上下文里，capture() 直接抛）。用显式的 canonicalTurnId 与**独立的在途
 *   表**（本模块的 pendingToolResponses，不与主回合的 pendingToolExecutions
 *   共享）。
 * - H6：只走本地 subscribe，**不挂主事件转发器**；脑子的 agent_end 不会被
 *   主进程当成回合结束。
 * - H7：失败只经 `delegate_result` 上报，**不发通用 error**。
 * - H8：`terminateAll()` 供 worker 的中止、关闭、重初始化三处兜底调用。
 * - H9：代理工具名不与主会话登记的任何工具名重合——数据源工具统一
 *   `delegate_proxy_` 前缀（shared 的 toolset.ts 同源）；内建只读工具
 *   （read/grep/find/ls）是 SDK 内建名，不在主会话的 registered 列表里，
 *   也不会被请求头过滤器碰。
 *
 * 只读围栏（只紧不松）：内建读工具在 worker 侧包一层工作目录范围检查——
 * 越界读取不弹任何框，返回 isError 结果让脑子回报主人（BD-05、PM-04）。
 */

import { join, relative, isAbsolute, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import {
  createReadToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  createBashToolDefinition,
  type ToolDefinition,
} from '@mariozechner/pi-coding-agent';
import type { AgentSession, AgentSessionEvent, AgentToolResult } from '@mariozechner/pi-coding-agent';
import type {
  DelegateCancelMessage,
  DelegateResultMessage,
  DelegateRunMessage,
  DelegateToolRequestMessage,
  DelegateToolResponseMessage,
} from '../../shared/src/agent/delegate/contract.ts';
import {
  DELEGATE_BUILTIN_READ_TOOLS,
  DELEGATE_PROJECT_CONTEXT_TOOLS,
  DELEGATE_CONNECTOR_TOOLS,
  capabilityBuiltinTools,
  delegateProxyToolName,
} from '../../shared/src/agent/delegate/toolset.ts';
import { normalizeDelegateCapability } from '../../shared/src/agent/delegate/contract.ts';

/** 主进程代执行的数据源工具（JSON Schema 由主会话的 proxy defs 同源下发）。 */
export interface DelegateProxyToolSpec {
  /** 裸逻辑名（project_context_search 等）。 */
  logicalName: string;
  description: string;
  /** JSON Schema（与主会话 proxy defs 同一份）。 */
  inputSchema: Record<string, unknown>;
}

export interface DelegateRunnerDeps {
  /** 主进程的 stdout 通道（session-server 的 send）。 */
  send: (message: DelegateToolRequestMessage | DelegateResultMessage) => void;
  debug: (message: string) => void;
  /** 脑子会话的工作目录（session-server 的 resolvedCwd()）。 */
  cwd: () => string;
  /** 主进程代执行的数据源工具规格（描述与 JSON Schema 同源 proxy defs）。 */
  proxySpecs: readonly DelegateProxyToolSpec[];
  /**
   * 阻塞 2（后半）：内建读工具按主会话的 toolExecutionPolicy 收敛——
   * app-sandbox 且 enableFileSandboxTools === false 时脑子拿不到
   * read/grep/find/ls（对齐主会话 session-server.ts:876-880 的形态）。
   * POO-553 第二裁定：同一门收敛 write 档的 edit/write（文件工具族同门）。
   */
  includeBuiltinReadTools: () => boolean;
  /**
   * POO-553 第二裁定：bash 的策略门（app-sandbox 姿态下主会话没有 bash，
   * 脑子同样不给——bash 档 fail closed 降级为 write 工具面）。缺省实现
   * （未接线时）恒 false——bash 只在显式放行的宿主里存在。
   */
  includeBuiltinBashTools?: () => boolean;
  /** 起临时会话（session-server 的 createBrainSession 接线）；工具层在
   * 创建时挂上（Pi 的 customTools 只能建会话时给）。 */
  createBrainSession: (request: DelegateRunMessage['request'], tools: ToolDefinition<any>[]) => Promise<{
    session: AgentSession;
    /** 上游实际服务的型号（BD-17；未知则 undefined）。 */
    getModelActual: () => string | undefined;
    /** 会话结束后的用量捕获。 */
    captureUsage: () => DelegateResultMessage['result']['usage'] | undefined;
  }>;
}

interface ToolResponseResolver {
  resolve: (result: { content: string; isError: boolean }) => void;
  reject: (reason: Error) => void;
  /** 中止信号接入：信号触发时等待立即落定（审查低项）。 */
  signal?: AbortSignal;
}

export interface DelegateBrainHandle {
  id: string;
  cancel: () => void;
  /** 处理一条 delegate_tool_response；本脑子持有该 requestId 时返回 true。 */
  resolveToolResponse: (requestId: string, result: { content: string; isError: boolean }) => boolean;
  /** resolve 于 worker 发出 delegate_result 之后（cancel 时也 resolve——
   * 被取消的脑子不发 delegate_result）。 */
  done: Promise<void>;
}

/**
 * 一个脑子 = 一次 delegate_run。自包含：自建工具层、独立在途表、本地
 * subscribe、独立取消。
 */
export function startDelegateBrain(msg: DelegateRunMessage, deps: DelegateRunnerDeps, proxySpecs: readonly DelegateProxyToolSpec[]): DelegateBrainHandle {
  const pendingToolResponses = new Map<string, ToolResponseResolver>();
  let cancelled = false;
  let abortSession: (() => void) | null = null;
  let settle: () => void = () => {};
  const done = new Promise<void>((resolve) => { settle = resolve; });

  const handle: DelegateBrainHandle = {
    id: msg.id,
    resolveToolResponse: (requestId, result) => {
      const resolver = pendingToolResponses.get(requestId);
      if (!resolver) return false;
      pendingToolResponses.delete(requestId);
      resolver.resolve(result);
      return true;
    },
    cancel: () => {
      cancelled = true;
      // 独立在途表清空（迟到的回包找不到对应项即忽略）；等待中的工具请求
      // 以 THROW 落定（SDK 契约：失败即 throw）。
      for (const [, pending] of pendingToolResponses) {
        try { pending.reject(new Error('Delegate cancelled')); } catch { /* settled */ }
      }
      pendingToolResponses.clear();
      try { abortSession?.(); } catch { /* already disposed */ }
      settle();
    },
    done,
  };

  void (async () => {
    try {
      // 自建工具层（H5/H9）：内建只读工具（带 cwd 范围检查）+ 数据源代理
      // 工具（delegate_proxy_ 前缀，转发主进程）。工具在会话创建时挂上。
      const wiring = {
        debug: deps.debug,
        cwd: deps.cwd(),
        sendToolRequest: (requestId: string, toolName: string, args: Record<string, unknown>) => {
          deps.send({
            type: 'delegate_tool_request',
            delegateId: msg.id,
            requestId,
            toolName,
            args,
          });
        },
        registerPending: (requestId: string, resolver: ToolResponseResolver) => {
          pendingToolResponses.set(requestId, resolver);
          if (resolver.signal) {
            const onAbort = () => {
              if (pendingToolResponses.delete(requestId)) {
                try { resolver.reject(new Error('Delegate cancelled')); } catch { /* settled */ }
              }
            };
            if (resolver.signal.aborted) onAbort();
            else resolver.signal.addEventListener('abort', onAbort, { once: true });
          }
        },
        isCancelled: () => cancelled,
      };
      const tools = buildBrainTools(msg, proxySpecs, {
        ...wiring,
        includeBuiltins: deps.includeBuiltinReadTools(),
        includeBashTools: deps.includeBuiltinBashTools?.() ?? false,
      });
      const { session, getModelActual, captureUsage } = await deps.createBrainSession(msg.request, tools);
      if (cancelled) {
        try { session.dispose(); } catch { /* noop */ }
        return;
      }
      abortSession = () => {
        try { void session.abort(); } catch (error) {
          deps.debug(`[delegate-run] abort failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      // H6：本地 subscribe——只用来收割最终文本与 agent_end，绝不转发为
      // 主回合事件。用量按请求**逐条累加**（阻塞 8：不能只留最后一条
      // assistant 消息的 usage）。
      let resultText = '';
      let lastError = '';
      let lastStatusFromBrain = '';
      let completionResolve: () => void;
      const completionPromise = new Promise<void>((resolve) => { completionResolve = resolve; });
      const usageTotals: Required<Pick<import('../../shared/src/agent/delegate/contract.ts').DelegateUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'totalTokens'>> = {
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
      };
      let sawAnyUsage = false;
      let modelActual: string | undefined;
      const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      const unsub = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === 'message_end') {
          const m = event.message as {
            role?: string;
            content?: string | Array<{ type: string; text?: string }>;
            stopReason?: string;
            errorMessage?: string;
            usage?: Record<string, unknown>;
            provider?: string;
            model?: string;
          };
          if (m?.role !== 'assistant') return;
          // 错误优先收集（阻塞 5：出错脑子只要有过文本就报 completed 是错的
          // ——状态判定以 lastError 优先）。
          if (m.stopReason === 'error' && m.errorMessage) lastError = m.errorMessage;
          if (typeof m.content === 'string') resultText = m.content;
          else if (Array.isArray(m.content)) {
            resultText = m.content.filter(c => c.type === 'text' && c.text).map(c => c.text!).join('');
          }
          // 逐请求累加四类 token（BD-17/RC-01：内部记录的计量数据源）。
          const u = m.usage as Record<string, unknown> | undefined;
          if (u) {
            const input = num(u.input) ?? 0;
            const output = num(u.output) ?? 0;
            const cacheRead = num(u.cacheRead) ?? 0;
            const cacheWrite = num(u.cacheWrite) ?? 0;
            usageTotals.inputTokens += input;
            usageTotals.outputTokens += output;
            usageTotals.cacheReadTokens += cacheRead;
            usageTotals.cacheWriteTokens += cacheWrite;
            usageTotals.totalTokens += input + output + cacheRead + cacheWrite;
            sawAnyUsage = true;
          }
          // BD-17：实际服务的型号（上游响应的 reportedModel）。
          if (typeof m.model === 'string' && m.model) modelActual = m.model;
        }
        if (event.type === 'agent_end') completionResolve();
      });

      // POO-553：worker 侧不再有墙钟超时定时器（原 maxRunMs timer）——
      // 脑子跑到自然收场（交回 / 出错 / 取消 / worker 终止）。run_timeout
      // 状态枚举保留：主进程编排层（核对脑子的 deadline）经 delegate_cancel
      // 显式取消时，由主进程本地结算 timed_out。
      try {
        await session.prompt(msg.request.prompt);
        await completionPromise;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      } finally {
        unsub();
      }
      if (cancelled) {
        // 中 6（Plan r7 修订）：被取消的脑子回一条**只带用量、不带结论**的
        // delegate_result——协调器已本地结算 cancelled，这条经 agent 的迟到
        // 路径进 recordLateResult 补记账（取消结算先 abort 的用量不丢）。
        try { session.dispose(); } catch { /* noop */ }
        if (sawAnyUsage) {
          deps.send({
            type: 'delegate_result',
            id: msg.id,
            result: {
              status: 'cancelled',
              text: '',
              usage: { ...usageTotals },
            },
          });
        }
        return;
      }

      const usage = sawAnyUsage ? { ...usageTotals } : undefined;
      const model = modelActual ?? getModelActual?.();

      // 状态判定（阻塞 5）：错误优先；额度/策略错误单独映射（FR-10/FR-12）；
      // 文本只是最后的成功证据，绝不能盖过错误。POO-553：本侧不再产生
      // run_timeout（无墙钟定时器）。
      const failureCode = classifyBrainFailure(lastError, false);
      const selfReported = lastError ? undefined : brainSelfReportedStatus(resultText);
      const status: DelegateResultMessage['result']['status'] = failureCode === 'run_timeout'
        ? 'timed_out'
        : failureCode !== undefined
          ? 'failed'
          : lastError
            ? 'failed'
            : selfReported === 'partial' || selfReported === 'no_output'
              ? selfReported
              : resultText.trim()
                ? 'completed'
                : 'no_output';
      const result: DelegateResultMessage['result'] = {
        status,
        text: resultText,
        ...(usage ? { usage } : {}),
        ...(model ? { model } : {}),
        ...(status !== 'completed'
          ? {
              failure: {
                code: failureCode ?? (status === 'no_output' ? 'no_progress' : status === 'partial' ? 'no_progress' : 'model_error'),
                message: lastError || `delegate produced no usable output`,
              },
            }
          : {}),
      };
      deps.send({
        type: 'delegate_result',
        id: msg.id,
        result,
      });
      try { session.dispose(); } catch { /* noop */ }
    } catch (error) {
      // H7：任何异常都只经 delegate_result（不发通用 error）。
      const message = error instanceof Error ? error.message : String(error);
      deps.debug(`[delegate-run] brain ${msg.id} failed: ${message}`);
      if (!cancelled) {
        deps.send({
          type: 'delegate_result',
          id: msg.id,
          result: {
            status: 'failed',
            text: '',
            failure: { code: classifyBrainFailure(message, false) ?? 'model_error', message },
          },
        });
      }
    } finally {
      settle();
    }
  })();

  return handle;
}

// ============================================================
// 状态判定辅助（阻塞 5）
// ============================================================

/**
 * 错误文本 → 机器可读失败码。显式超时标志优先（不用 /abort/i 猜）；
 * 额度耗尽（402 / POLO_INSUFFICIENT_CREDIT，FR-10/L4）与安全策略拦截
 * （FR-12）单独映射。
 */
function classifyBrainFailure(lastError: string, timedOut: boolean): 'run_timeout' | 'insufficient_credit' | 'policy_blocked' | undefined {
  if (timedOut) return 'run_timeout';
  if (!lastError) return undefined;
  const text = lastError.toLowerCase();
  // 低项（审查）：402 用词边界精确匹配——`4021ms` 这类子串不得误判。
  if (/(^|\D)402($|\D)/.test(text) || text.includes('insufficient_credit') || text.includes('insufficient credit')) return 'insufficient_credit';
  if (/(^|\D)(policy_blocked|content_filter)($|\D)/.test(text) || text.includes('policy') || text.includes('safety') || text.includes('content filter')) return 'policy_blocked';
  return undefined;
}

/**
 * 脑子自报的结构化状态（阻塞 4：partial 可达——FR-16）。只认 JSON 里
 * 顶层的 status 字段；解析失败按没有自报处理。
 */
function brainSelfReportedStatus(text: string): 'completed' | 'partial' | 'no_output' | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { status?: unknown };
    if (parsed.status === 'partial') return 'partial';
    if (parsed.status === 'no_output') return 'no_output';
    if (parsed.status === 'completed') return 'completed';
    return undefined;
  } catch {
    return undefined;
  }
}

// ============================================================
// 自建工具层（H5：不复用 buildProxyTools；H9：名字不撞登记名）
// ============================================================

interface BrainToolWiring {
  debug: (message: string) => void;
  sendToolRequest: (requestId: string, toolName: string, args: Record<string, unknown>) => void;
  registerPending: (requestId: string, resolver: ToolResponseResolver) => void;
  isCancelled: () => boolean;
}

/**
 * SDK 内建工具对路径参数自带的展开（`expandPath`，utils/paths.ts）：`~/x`
 * → `$HOME/x`、`${HOME}`/`$HOME` 同理、`@/abs` 的 `@` 由调用方剥掉。这些
 * 形式的实际落点与围栏算式不同（`resolve(root, '~/x')` 落在界内一个
 * **不存在**的路径上，随后工具执行的是展开后的界外路径）——直接拒绝，
 * 绝不放行原始形式（审查阻塞 1）。
 */
const EXPANDING_PATH_PREFIX = /^(~|\$\{HOME\}|\$HOME)(\/|$)/;

/**
 * 会话工作目录的只读围栏（POO-533 r5 修订：worker 侧执行内建读工具，围栏
 * 必须加固）。照 `session-server.ts` 的 `assertAppSandboxPath` 纪律：
 * - 界的判定认**两种形式**（照 `normalizeAgainstRoot` 先例；cwd 本身是
 *   符号链接——macOS 的 `/tmp`、`/var`——时原始解析界内的绝对路径不被
 *   误拒），随后的逐段校验一律按真实界走；
 * - 逐段 `lstat` 拒绝符号链接（cwd 内建链接指向目录外必须被拒）；
 * - 拒绝空字节；
 * - **违例即 throw**（SDK 契约：失败返回结果＝模型与 UI 看来是 SUCCESS，
 *   仓库在 session-server.ts:1281-1284 记过这一课）；
 * - **返回校验后的绝对路径，调用方写回参数再执行**（审查阻塞 1：校验的
 *   字符串必须等于工具执行的字符串）。
 */
function assertBrainReadPath(rawPath: unknown, cwd: string): string {
  const rawRoot = resolve(cwd);
  const realRoot = realpathSync(cwd);
  const raw = typeof rawPath === 'string' && rawPath.length > 0 ? rawPath : '.';
  if (raw.includes('\0')) {
    throw new Error('DELEGATE_PATH_INVALID: Null byte in path is forbidden');
  }
  // 展开形式直接拒（工具会把它展开成围栏算式之外的落点）。
  if (EXPANDING_PATH_PREFIX.test(raw)) {
    throw new Error(
      `DELEGATE_PATH_FORM_FORBIDDEN: "${raw}" uses a path form (~ / $HOME) the delegate brain cannot verify — pass an absolute or cwd-relative path instead.`,
    );
  }
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const under = (target: string, root: string): boolean => target === root || target.startsWith(root + sep);
  let verified: string | null = null;
  if (under(candidate, realRoot)) {
    verified = candidate;
  } else if (under(candidate, rawRoot)) {
    const relToRaw = relative(rawRoot, candidate);
    verified = relToRaw ? join(realRoot, relToRaw) : realRoot;
  }
  if (!verified) {
    throw new Error(
      `DELEGATE_PATH_OUTSIDE_BOUNDARY: "${raw}" is outside the delegate brain's working directory (${realRoot}). The brain cannot read it without authorization — report this boundary to the caller instead of retrying.`,
    );
  }
  // 逐段拒绝符号链接（一律按真实界走；ENOENT 之后的段还不存在，不可能有
  // 链接）。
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
        if (code === 'ENOENT') break; // 后续段不存在，链接无从谈起
        throw error;
      }
      if (stats.isSymbolicLink()) {
        throw new Error(`DELEGATE_PATH_SYMLINK_FORBIDDEN: "${raw}" traverses a symbolic link`);
      }
    }
  }
  return verified;
}

/**
 * 内建只读工具带 cwd 围栏的包装。参数名（path / cwd / pattern 等）以
 * pi-coding-agent 的内建定义为准——包装只拦截越界，不重新实现工具。
 * 违例 THROW（见 assertBrainReadPath）；**校验后的绝对路径写回参数再执行**
 * （审查阻塞 1：校验的字符串必须等于工具执行的字符串，照
 * wrapAppSandboxFileTool 先例）。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function guardBuiltinTool(def: ToolDefinition<any>, cwd: string, debug: (m: string) => void): ToolDefinition<any> {
  const pathArgKeys = ['path', 'file', 'cwd', 'dir', 'directory'];
  const wrappedExecute = async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown): Promise<AgentToolResult<unknown>> => {
    const record = { ...(params ?? {}) } as Record<string, unknown>;
    for (const key of pathArgKeys) {
      if (record[key] !== undefined && typeof record[key] === 'string' && record[key] !== '') {
        record[key] = assertBrainReadPath(record[key], cwd);
      }
    }
    void debug;
    return def.execute(toolCallId, record as never, signal, onUpdate as never, undefined as never);
  };
  return {
    ...def,
    execute: wrappedExecute as ToolDefinition<any>['execute'],
  };
}

/** 数据源代理工具（主进程代执行）。 */
function buildProxyBrainTool(spec: DelegateProxyToolSpec, delegateId: string, wiring: BrainToolWiring): ToolDefinition<any> {
  const proxyName = delegateProxyToolName(spec.logicalName); // H9 前缀
  return {
    name: proxyName,
    label: spec.logicalName,
    description: spec.description,
    promptSnippet: spec.description.length > 200 ? `${spec.description.slice(0, 197)}...` : spec.description,
    parameters: spec.inputSchema as never,
    execute: async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<AgentToolResult<unknown>> => {
      // 中止信号接入（审查低项）：信号已触发或脑子已取消时不再向主进程
      // 发请求；等待中的请求被取消路径清理。
      if (wiring.isCancelled() || signal?.aborted) {
        throw new Error('Delegate cancelled');
      }
      const requestId = `dtl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await new Promise<{ content: string; isError: boolean }>((resolveTool, rejectTool) => {
        wiring.registerPending(requestId, { resolve: resolveTool, reject: rejectTool, signal });
        wiring.sendToolRequest(requestId, delegateProxyToolName(spec.logicalName), params ?? {});
      });
      return {
        content: [{ type: 'text', text: result.content }],
        details: result.isError ? { isError: true } : undefined,
      };
    },
  };
}

/**
 * 脑子的完整工具层。内建工具在 worker 侧执行，数据源工具转发主进程。
 * POO-553 第二裁定：内建工具面随 `msg.request.capability` 装配——
 * - read（缺省）：read/grep/find/ls（guardBuiltinTool 围栏）；
 * - write：+ edit/write（同一围栏——校验后的绝对路径写回参数再执行，
 *   界外照拒；新建文件的路径段不存在时围栏按 ENOENT 放行）；
 * - bash：+ bash（**不包围栏**：命令不是路径参数；cwd 钉在定义的 cwd
 *   ＝会话工作目录，与主会话 bash 同一姿态，复用其超时与树杀实现）。
 * `includeBuiltins` 是文件工具族的策略门（app-sandbox 关文件工具时
 * read/edit/write 一并消失）；`includeBashTools` 是 bash 的策略门
 * （app-sandbox 姿态下主会话本就没有 bash，脑子同样不给——fail closed
 * 降级：bash 档退化为 write 工具面）。
 */
export function buildBrainTools(msg: DelegateRunMessage, proxySpecs: readonly DelegateProxyToolSpec[], wiring: BrainToolWiring & { cwd: string; includeBuiltins: boolean; includeBashTools?: boolean }): ToolDefinition<any>[] {
  const builtins: ToolDefinition<any>[] = [];
  const cwd = wiring.cwd;
  const capability = normalizeDelegateCapability(msg.request.capability);
  const granted = new Set<string>(wiring.includeBuiltins ? capabilityBuiltinTools(capability) : []);
  if (!wiring.includeBashTools) granted.delete('bash');
  for (const name of granted) {
    const def = (name === 'read' ? createReadToolDefinition(cwd)
      : name === 'grep' ? createGrepToolDefinition(cwd)
        : name === 'find' ? createFindToolDefinition(cwd)
          : name === 'ls' ? createLsToolDefinition(cwd)
            : name === 'edit' ? createEditToolDefinition(cwd)
              : name === 'write' ? createWriteToolDefinition(cwd)
                : createBashToolDefinition(cwd)) as ToolDefinition<any>;
    // 文件工具（read/edit/write + grep/find/ls 的路径参数）走同一围栏；
    // bash 不拦（命令不是路径参数，姿态与主会话一致）。
    builtins.push(name === 'bash' ? def : guardBuiltinTool(def, cwd, wiring.debug));
  }
  const proxies = proxySpecs.map(spec => buildProxyBrainTool(spec, msg.id, wiring));
  return [...builtins, ...proxies];
}

/** 白名单对应的内建与代理工具名清单（接线方校验用；read 基线）。 */
export const DELEGATE_BRAIN_TOOL_NAMES: readonly string[] = [
  ...DELEGATE_BUILTIN_READ_TOOLS,
  ...DELEGATE_PROJECT_CONTEXT_TOOLS.map(delegateProxyToolName),
  ...DELEGATE_CONNECTOR_TOOLS.map(delegateProxyToolName),
];

// ============================================================
// 在途脑子表（独立于主回合的 pendingToolExecutions / llmQueryCancellers）
// ============================================================

/**
 * worker 侧的在途脑子管理器。职责：
 * - `delegate_run` / `delegate_cancel` / `delegate_tool_response` 三条入站
 *   消息的处置；
 * - H8 纵深防御：`terminateAll()` 供中止、关闭、重初始化三处兜底调用——
 *   主进程漏发 delegate_cancel 时不留下在计费的孤儿。
 * - 迟到的 delegate_tool_response 找不到对应项即忽略（中止清表后）。
 */
export class DelegateRunner {
  private readonly brains = new Map<string, DelegateBrainHandle>();

  constructor(private readonly deps: DelegateRunnerDeps) {}

  inFlightCount(): number {
    return this.brains.size;
  }

  handleDelegateRun(msg: DelegateRunMessage): void {
    if (this.brains.has(msg.id)) {
      this.deps.debug(`[delegate] duplicate delegate_run id ${msg.id} — ignored`);
      return;
    }
    const handle = startDelegateBrain(msg, this.deps, this.deps.proxySpecs);
    this.brains.set(msg.id, handle);
    void handle.done.finally(() => {
      this.brains.delete(msg.id);
    });
  }

  handleDelegateCancel(msg: DelegateCancelMessage): void {
    const handle = this.brains.get(msg.id);
    if (!handle) {
      this.deps.debug(`[delegate] delegate_cancel for unknown id ${msg.id} — ignored`);
      return;
    }
    this.deps.debug(`[delegate] cancelling brain ${msg.id}`);
    handle.cancel();
  }

  handleDelegateToolResponse(msg: DelegateToolResponseMessage): void {
    for (const [, handle] of this.brains) {
      if (handle.resolveToolResponse(msg.requestId, msg.result)) return;
    }
    // 迟到的回包（中止清表后）找不到对应项即忽略。
    this.deps.debug(`[delegate] no pending tool response for ${msg.requestId} — dropped`);
  }

  /** H8：worker 的中止、关闭、重初始化三处都调用——终止全部在途脑子。 */
  terminateAll(reason: string): void {
    if (this.brains.size === 0) return;
    this.deps.debug(`[delegate] terminating ${this.brains.size} in-flight brain(s): ${reason}`);
    for (const [, handle] of this.brains) {
      try { handle.cancel(); } catch { /* already dead */ }
    }
    this.brains.clear();
  }
}
