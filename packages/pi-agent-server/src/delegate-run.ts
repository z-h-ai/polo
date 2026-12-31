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
  builtinToolKinds,
  delegateProxyToolName,
  type BrainToolKind,
} from '../../shared/src/agent/delegate/toolset.ts';
import { amendBrainSystemPromptForGrantedSurface } from '../../shared/src/agent/delegate/brain-prompt.ts';
import { guardBrainBashCommand } from '../../shared/src/agent/delegate/brain-bash-guard.ts';
import type { DelegateToolCallCounts } from '../../shared/src/agent/delegate/contract.ts';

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
  /**
   * POO-553 审查修复（P1-3）：脑内 bash 的凭据清洗开关（非交互过滤——
   * 与主会话 wrapSingleTool 的 sanitizeShellToolInput 同一开关源：
   * credentialIsolation）。未接线时不开。
   */
  sanitizeBrainBash?: () => boolean;
  /**
   * POO-553 审查修复（P2-8）：写档脑子的产出接回合观测——脑子 edit/write
   * 成功后，把路径与内容字节喂进 worker 的回合记账（turn-output 口径），
   * 使「全部由写档脑子产出的交付物」也能触发出场② 够分量门槛。未接线时
   * 不观测（老测试形状）。
   */
  onBrainWriteObservation?: (toolName: 'Write' | 'Edit', args: Record<string, unknown>) => void;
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

/**
 * POO-609（C2）：实际授予清单 = `request.tools`（缺省按
 * capabilityBuiltinTools(capability) 展开——旧主进程配新 worker、新主进程
 * 配旧 worker 都照旧）经两道策略门收敛。两道门语义原样保留：文件工具族
 * （read/grep/find/ls/edit/write）受文件工具门（includeBuiltins）约束；
 * bash **同时**受文件工具门与 bash 门约束（既有行为，本卡不顺手改）。
 * 返回值按 {@link SUB_AGENT_TOOL_NAMES} 规范序、未知名已在
 * builtinToolKinds 剔除（fail-closed）。
 */
function grantedBrainToolKinds(
  request: DelegateRunMessage['request'],
  includeBuiltins: boolean,
  includeBashTools: boolean,
): BrainToolKind[] {
  return builtinToolKinds(request).filter((kind) =>
    kind === 'bash' ? includeBuiltins && includeBashTools : includeBuiltins,
  );
}

/** 计数桶是否为空（五个 delegate_result 发送点只在非空时带 toolCalls）。 */
function hasToolCallCounts(toolCalls: DelegateToolCallCounts): boolean {
  return Object.keys(toolCalls).length > 0;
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
    // POO-609（C2）：本 run 的工具调用计数（按尝试计数——执行或拒绝前加一，
    // 被拒的 `sed -i` 也留痕）。五个 delegate_result 发送点都带出；无任何
    // 尝试时缺省（协议可选字段）。声明在 try 外——catch 路径同样带出。
    const toolCalls: DelegateToolCallCounts = {};
    const countToolCall = (kind: BrainToolKind | 'proxy'): void => {
      toolCalls[kind] = (toolCalls[kind] ?? 0) + 1;
    };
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
        onBrainWriteObservation: deps.onBrainWriteObservation,
        sanitizeBrainBash: deps.sanitizeBrainBash?.() ?? false,
        countToolCall,
      });
      // POO-553 审查修复（P2-9）：策略门把授予面降掉时，脑子的系统提示词
      // 按实际授予面改写（工具面声明句替换＋降级说明）——降级不再静默，
      // 脑子提示词不得宣称它实际没有的 shell/文件工具。POO-609（C2）：改
      // 传**生效清单本身**（request.tools 经两道策略门算出）——C1 的过渡
      // 桥（三类开关 → 精确清单）已删；只读档请求在非沙箱策略下授予清单
      // 就是四读，声明句一致、提示词不再被改写（C1 审查移交项）。
      const grantedKinds = grantedBrainToolKinds(
        msg.request,
        deps.includeBuiltinReadTools(),
        deps.includeBuiltinBashTools?.() ?? false,
      );
      const amendedPrompt = amendBrainSystemPromptForGrantedSurface(msg.request.systemPrompt, grantedKinds);
      if (amendedPrompt.degraded) {
        deps.debug(`[delegate-run] brain ${msg.id} tool surface degraded by policy — system prompt amended (granted=[${grantedKinds.join(',')}])`);
      }
      const { session, getModelActual, captureUsage } = await deps.createBrainSession(
        amendedPrompt.degraded ? { ...msg.request, systemPrompt: amendedPrompt.prompt } : msg.request,
        tools,
      );
      if (cancelled) {
        // P2-5（审查）：取消总是回一条 cancelled 结果——不再依赖取消落在
        // 会话创建前/后的顺序（本路径是「cancel 先于会话创建完成」的分支）。
        try { session.dispose(); } catch { /* noop */ }
        deps.send({
          type: 'delegate_result',
          id: msg.id,
          result: {
            status: 'cancelled',
            text: '',
            // POO-609（C2）：取消前已发生的工具尝试照常带出。
            ...(hasToolCallCounts(toolCalls) ? { toolCalls: { ...toolCalls } } : {}),
          },
        });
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
        // 中 6（Plan r7 修订）＋P2-5（审查）：被取消的脑子**总是**回一条
        // 只带用量、不带结论的 delegate_result（有用量带用量，没有也回）——
        // 消除对「取消 vs 脑子终态谁先到」的顺序依赖。协调器已本地结算
        // cancelled，这条经 agent 的迟到路径进 recordLateResult 补记账
        // （取消结算先 abort 的用量不丢）。
        try { session.dispose(); } catch { /* noop */ }
        deps.send({
          type: 'delegate_result',
          id: msg.id,
          result: {
            status: 'cancelled',
            text: '',
            ...(sawAnyUsage ? { usage: { ...usageTotals } } : {}),
            // POO-609（C2）：取消前已发生的工具尝试照常带出。
            ...(hasToolCallCounts(toolCalls) ? { toolCalls: { ...toolCalls } } : {}),
          },
        });
        return;
      }

      const usage = sawAnyUsage ? { ...usageTotals } : undefined;
      const model = modelActual ?? getModelActual?.();

      // 状态判定（阻塞 5）：错误优先；额度/策略/在途上限错误单独映射
      // （FR-10/FR-12、P2-6）；文本只是最后的成功证据，绝不能盖过错误。
      // POO-553：本侧不再产生 run_timeout（无墙钟定时器）——worker 侧的
      // timed_out 死分支已删；timed_out/queue_timeout 只保留在结算枚举里
      // （主进程编排层经 cancel(code 'run_timeout') 显式驱动）。
      const failureCode = classifyBrainFailure(lastError, false);
      const selfReported = lastError ? undefined : brainSelfReportedStatus(resultText);
      const status: DelegateResultMessage['result']['status'] = failureCode !== undefined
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
        // POO-609（C2）：本 run 的工具调用次数（按尝试计数）随交回带出，
        // 协调器经 settleRun 落进 delegate-log 的 toolCalls。
        ...(hasToolCallCounts(toolCalls) ? { toolCalls: { ...toolCalls } } : {}),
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
      // H7：任何异常都只经 delegate_result（不发通用 error）。P2-5：已取消
      // 的脑子同样回一条 cancelled（不再静默——终态回包与取消顺序解耦）。
      const message = error instanceof Error ? error.message : String(error);
      deps.debug(`[delegate-run] brain ${msg.id} failed: ${message}`);
      if (cancelled) {
        deps.send({
          type: 'delegate_result',
          id: msg.id,
          result: {
            status: 'cancelled',
            text: '',
            // POO-609（C2）：异常路径同样带出已计数的工具尝试。
            ...(hasToolCallCounts(toolCalls) ? { toolCalls: { ...toolCalls } } : {}),
          },
        });
      } else {
        deps.send({
          type: 'delegate_result',
          id: msg.id,
          result: {
            status: 'failed',
            text: '',
            ...(hasToolCallCounts(toolCalls) ? { toolCalls: { ...toolCalls } } : {}),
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
 * 额度耗尽（402 / POLO_INSUFFICIENT_CREDIT，FR-10/L4）、安全策略拦截
 * （FR-12）与网关在途上限的 409 in_flight_limit（POO-239；P2-6——交回
 * 可辨识，主人指引「不要立即重派」）单独映射。
 */
function classifyBrainFailure(lastError: string, timedOut: boolean): 'run_timeout' | 'insufficient_credit' | 'policy_blocked' | 'in_flight_limit' | undefined {
  if (timedOut) return 'run_timeout';
  if (!lastError) return undefined;
  const text = lastError.toLowerCase();
  // 低项（审查）：402 用词边界精确匹配——`4021ms` 这类子串不得误判。
  if (/(^|\D)402($|\D)/.test(text) || text.includes('insufficient_credit') || text.includes('insufficient credit')) return 'insufficient_credit';
  // P2-6：在途上限的确定性 409（POO-239 的 in_flight_limit wire 码）。
  // 先于 policy 兜底匹配（错误文本里的 'limit' 一词不落 policy 类）。
  if (/(^|\D)in_flight_limit($|\D)/.test(text) || /in-flight limit/.test(text)) return 'in_flight_limit';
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
  /**
   * POO-609（C2）：工具调用计数（按尝试计数——执行或拒绝前加一）。三个
   * 计数点：guardBuiltinTool（文件工具族）、guardBrainBashTool（bash）、
   * buildProxyBrainTool（proxy 聚合桶）。
   */
  countToolCall?: (kind: BrainToolKind | 'proxy') => void;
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
function guardBuiltinTool(def: ToolDefinition<any>, cwd: string, debug: (m: string) => void, kind: BrainToolKind, countToolCall: ((kind: BrainToolKind | 'proxy') => void) | undefined): ToolDefinition<any> {
  const pathArgKeys = ['path', 'file', 'cwd', 'dir', 'directory'];
  const wrappedExecute = async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown): Promise<AgentToolResult<unknown>> => {
    // POO-609（C2）：按尝试计数——在围栏校验（可能拒绝）之前加一，被拒的
    // 调用也留痕。
    countToolCall?.(kind);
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
      // POO-609（C2）：按尝试计数——'proxy' 聚合桶（不分逻辑名），在取消
      // 短路与代执行之前加一。
      wiring.countToolCall?.('proxy');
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
 * 内建工具名 → 定义工厂的查表（P2-7 审查：替换 if/else 工厂链——清单外
 * 的名字抛错，绝不静默落 bash）。泛型全 any：SDK 各工厂的具体泛型形与
 * ToolDefinition<any> 之间协变不合（与 session-scoped-tools.ts 的
 * registryTool 同款松化）。
 */
const BRAIN_BUILTIN_TOOL_FACTORIES: Record<string, (cwd: string) => ToolDefinition<any, any, any>> = {
  read: createReadToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  bash: createBashToolDefinition,
};

/**
 * 脑内 bash 的非交互权限面（P1-3，owner 裁决：POO-425 的灾难命令确认在
 * 脑内以非交互形态保留）。判定与清洗的单一实现是 shared 的
 * guardBrainBashCommand（Claude 通道同源）；本包装把 verdict 落到 Pi 工
 * 具契约：deny → throw（SDK 把失败标成 isError 结果，脑子据此调整）；
 * 清洗 → 清洗后的命令写回参数再执行。
 */
function guardBrainBashTool(def: ToolDefinition<any>, wiring: BrainToolWiring & { cwd: string; sanitizeBrainBash: boolean }): ToolDefinition<any> {
  const wrappedExecute = async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown): Promise<AgentToolResult<unknown>> => {
    // POO-609（C2）：按尝试计数——在灾难命令判定（可能拒绝）之前加一，
    // 被拒的 `sed -i` 也留痕。
    wiring.countToolCall?.('bash');
    const command = typeof params?.command === 'string' ? params.command : '';
    const verdict = guardBrainBashCommand(command, wiring.cwd, wiring.sanitizeBrainBash);
    if (verdict.deny) {
      // 脑内非交互拒绝：清晰错误文本让脑子自行调整（不弹卡、不确认）。
      throw new Error(verdict.deny);
    }
    const prepared = verdict.scrubbedCommand !== undefined
      ? { ...(params ?? {}), command: verdict.scrubbedCommand }
      : params;
    return def.execute(toolCallId, prepared as never, signal, onUpdate as never, undefined as never);
  };
  return {
    ...def,
    execute: wrappedExecute as ToolDefinition<any>['execute'],
  };
}

/** 脑子 edit/write 成功后的回合观测回调（P2-8；归一成 turn-output 的大写名）。 */
function noteBrainWriteForTurnTracking(
  onBrainWriteObservation: ((toolName: 'Write' | 'Edit', args: Record<string, unknown>) => void) | undefined,
  name: string,
  params: Record<string, unknown>,
  result: AgentToolResult<unknown>,
): void {
  if (!onBrainWriteObservation) return;
  if (name !== 'edit' && name !== 'write') return;
  const details = result.details as { isError?: unknown } | null | undefined;
  if (details?.isError === true) return; // 失败的写入不计（turn-output 口径）
  onBrainWriteObservation(name === 'write' ? 'Write' : 'Edit', params ?? {});
}

/**
 * 脑子的完整工具层。内建工具在 worker 侧执行，数据源工具转发主进程。
 * POO-609（C2）：内建工具面随 **`msg.request.tools` 清单**装配——
 * `builtinToolKinds(request)` 给出规范序清单（`tools` 缺省时按
 * capabilityBuiltinTools(capability) 展开——旧主进程配新 worker 照旧，
 * SA-C2-09），再经两道策略门收敛（`includeBuiltins` 是文件工具族的门，
 * app-sandbox 关文件工具时 read/edit/write 一并消失；bash **同时**受
 * 文件工具门与 `includeBashTools` 门约束——两道门语义原样保留）：
 * - read/grep/find/ls：guardBuiltinTool 围栏；
 * - edit/write：同一围栏——校验后的绝对路径写回参数再执行，界外照拒；
 *   新建文件的路径段不存在时围栏按 ENOENT 放行；
 * - bash：**不受文件围栏**——owner 裁决：围栏只约束文件工具；cwd 钉在
 *   定义的 cwd＝会话工作目录，命令可联网，与主会话 bash 同一姿态；复用
 *   其超时与树杀实现。非交互权限面：灾难命令判定命中即拒＋凭据清洗，
 *   见 guardBrainBashTool。
 * app-sandbox 姿态下主会话本就没有 bash，脑子同样不给——fail closed 降
 * 级：清单被门剥掉后按实际授予面改写系统提示词（见 startDelegateBrain
 * 的 amendBrainSystemPromptForGrantedSurface）。
 */
export function buildBrainTools(msg: DelegateRunMessage, proxySpecs: readonly DelegateProxyToolSpec[], wiring: BrainToolWiring & { cwd: string; includeBuiltins: boolean; includeBashTools?: boolean; onBrainWriteObservation?: (toolName: 'Write' | 'Edit', args: Record<string, unknown>) => void; sanitizeBrainBash: boolean }): ToolDefinition<any>[] {
  const builtins: ToolDefinition<any>[] = [];
  const cwd = wiring.cwd;
  // POO-609（C2）：按清单装配（规范序遍历）；bash 同时过两道门。
  const grantedKinds = grantedBrainToolKinds(msg.request, wiring.includeBuiltins, wiring.includeBashTools ?? false);
  for (const name of grantedKinds) {
    const factory = BRAIN_BUILTIN_TOOL_FACTORIES[name];
    if (!factory) {
      // P2-7（审查）：未知名字抛错——绝不静默落 bash（防御性不变量：
      // builtinToolKinds 只产七种内建名，到不了这里就是装配表漂了）。
      throw new Error(`unknown delegate builtin tool "${name}"`);
    }
    const def = factory(cwd) as ToolDefinition<any>;
    // 文件工具（read/edit/write + grep/find/ls 的路径参数）走同一围栏；
    // bash 走非交互权限面（灾难命令判定＋凭据清洗；命令不是路径参数，
    // 不进文件围栏——owner 裁决）。
    const wrapped = name === 'bash'
      ? guardBrainBashTool(def, wiring)
      : guardBuiltinTool(def, cwd, wiring.debug, name, wiring.countToolCall);
    if (name === 'edit' || name === 'write') {
      // P2-8：edit/write 的成功产出喂回合观测（围栏照常先跑）。
      builtins.push(withBrainWriteObservation(wrapped, name, wiring.onBrainWriteObservation));
    } else {
      builtins.push(wrapped);
    }
  }
  const proxies = proxySpecs.map(spec => buildProxyBrainTool(spec, msg.id, wiring));
  return [...builtins, ...proxies];
}

/** edit/write 外层再包一层成功观测（P2-8；不改变结果形状）。 */
function withBrainWriteObservation(
  def: ToolDefinition<any>,
  name: 'edit' | 'write',
  onBrainWriteObservation: ((toolName: 'Write' | 'Edit', args: Record<string, unknown>) => void) | undefined,
): ToolDefinition<any> {
  if (!onBrainWriteObservation) return def;
  const wrappedExecute = async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown): Promise<AgentToolResult<unknown>> => {
    const result = await def.execute(toolCallId, params as never, signal, onUpdate as never, undefined as never);
    noteBrainWriteForTurnTracking(onBrainWriteObservation, name, params, result);
    return result;
  };
  return {
    ...def,
    execute: wrappedExecute as ToolDefinition<any>['execute'],
  };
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
