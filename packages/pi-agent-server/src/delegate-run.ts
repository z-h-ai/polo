/**
 * POO-533 换脑底座 — worker 侧：一次性脑子的运行器（Pi 通道「有手的脑子」）
 *
 * 形态（Plan §3.1.2）：复用 ephemeral 会话的创建形态（PiSessionManager
 * .inMemory()、隔离 agentDir），差别有三点：只给自建的代理工具层；思考档位
 * 按信封解析而不是 HELPER_THINKING_LEVEL；可取消、有独立超时。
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

import { join, isAbsolute, resolve, sep } from 'node:path';
import {
  createReadToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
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
  delegateProxyToolName,
} from '../../shared/src/agent/delegate/toolset.ts';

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

type ToolResponseResolver = (result: { content: string; isError: boolean }) => void;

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
 * subscribe、独立超时与取消。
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
      resolver(result);
      return true;
    },
    cancel: () => {
      cancelled = true;
      // 独立在途表清空（迟到的回包找不到对应项即忽略）。
      for (const [, pending] of pendingToolResponses) {
        pending({ content: 'Delegate cancelled', isError: true });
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
        registerPending: (requestId: string, resolver: ToolResponseResolver) => { pendingToolResponses.set(requestId, resolver); },
        isCancelled: () => cancelled,
      };
      const tools = buildBrainTools(msg, proxySpecs, wiring);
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
      // 主回合事件。
      let resultText = '';
      let lastError = '';
      let completionResolve: () => void;
      const completionPromise = new Promise<void>((resolve) => { completionResolve = resolve; });
      const unsub = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === 'message_end') {
          const m = event.message as { role?: string; content?: string | Array<{ type: string; text?: string }>; stopReason?: string; errorMessage?: string };
          if (m?.role !== 'assistant') return;
          if (m.stopReason === 'error' && m.errorMessage) lastError = m.errorMessage;
          if (typeof m.content === 'string') resultText = m.content;
          else if (Array.isArray(m.content)) {
            resultText = m.content.filter(c => c.type === 'text' && c.text).map(c => c.text!).join('');
          }
        }
        if (event.type === 'agent_end') completionResolve();
      });

      // 独立超时（maxRunMs）：超时按 timed_out 交回。
      const timeoutTimer = setTimeout(() => {
        if (cancelled) return;
        try { void session.abort(); } catch { /* noop */ }
      }, msg.request.maxRunMs);

      try {
        await session.prompt(msg.request.prompt);
        await completionPromise;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      } finally {
        clearTimeout(timeoutTimer);
        unsub();
      }
      if (cancelled) {
        try { session.dispose(); } catch { /* noop */ }
        return; // 被取消的脑子不发 delegate_result
      }

      // H7：失败只经 delegate_result。
      const timedOut = !!lastError && /abort/i.test(lastError);
      const status: DelegateResultMessage['result']['status'] = resultText.trim()
        ? 'completed'
        : timedOut ? 'timed_out' : lastError ? 'failed' : 'no_output';
      const result: DelegateResultMessage['result'] = {
        status,
        text: resultText,
        ...(captureUsage() ? { usage: captureUsage() } : {}),
        ...(getModelActual() ? { model: getModelActual() } : {}),
        ...(status !== 'completed'
          ? {
              failure: {
                code: timedOut ? 'run_timeout' : status === 'no_output' ? 'no_progress' : 'model_error',
                message: lastError || `delegate produced no output`,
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
            failure: { code: 'model_error', message },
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
// 自建工具层（H5：不复用 buildProxyTools；H9：名字不撞登记名）
// ============================================================

interface BrainToolWiring {
  debug: (message: string) => void;
  sendToolRequest: (requestId: string, toolName: string, args: Record<string, unknown>) => void;
  registerPending: (requestId: string, resolver: ToolResponseResolver) => void;
  isCancelled: () => boolean;
}

/** 会话工作目录的只读范围检查（只紧不松；越界不弹窗，回报主人）。 */
function makePathGuard(cwd: string): (rawPath: unknown) => { ok: true } | { ok: false; message: string } {
  const root = resolve(cwd);
  return (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return { ok: true };
    const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
    if (candidate === root || candidate.startsWith(root + sep)) return { ok: true };
    return {
      ok: false,
      message: `Path "${rawPath}" is outside this session's working directory (${root}). The delegate brain cannot read it without authorization — report this boundary to the caller instead of retrying.`,
    };
  };
}

/**
 * 内建只读工具带 cwd 范围检查的包装。参数名（path / cwd / pattern 等）
 * 以 pi-coding-agent 的内建定义为准——包装只拦截结果，不重新实现工具。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function guardBuiltinTool(def: ToolDefinition<any>, cwd: string, debug: (m: string) => void): ToolDefinition<any> {
  const guard = makePathGuard(cwd);
  const pathArgKeys = ['path', 'file', 'cwd', 'dir', 'directory'];
  const wrappedExecute = async (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown): Promise<AgentToolResult<unknown>> => {
    const record = (params ?? {}) as Record<string, unknown>;
    for (const key of pathArgKeys) {
      if (record[key] !== undefined) {
        const verdict = guard(record[key]);
        if (!verdict.ok) {
          debug(`[delegate-run] path guard blocked ${def.name}.${key}`);
          return {
            content: [{ type: 'text', text: verdict.message }],
            details: { isError: true },
          };
        }
      }
    }
    return def.execute(toolCallId, params as never, signal, onUpdate as never, undefined as never);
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
    execute: async (toolCallId: string, params: Record<string, unknown>): Promise<AgentToolResult<unknown>> => {
      if (wiring.isCancelled()) {
        return { content: [{ type: 'text', text: 'Delegate cancelled' }], details: { isError: true } };
      }
      const requestId = `dtl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await new Promise<{ content: string; isError: boolean }>((resolveTool) => {
        wiring.registerPending(requestId, resolveTool);
        wiring.sendToolRequest(requestId, spec.logicalName, params ?? {});
      });
      return {
        content: [{ type: 'text', text: result.content }],
        details: result.isError ? { isError: true } : undefined,
      };
    },
  };
}

/**
 * 脑子的完整工具层。内建只读工具在 worker 侧执行（带 cwd 范围检查），
 * 数据源工具转发主进程。
 */
export function buildBrainTools(msg: DelegateRunMessage, proxySpecs: readonly DelegateProxyToolSpec[], wiring: BrainToolWiring & { cwd: string }): ToolDefinition<any>[] {
  const builtins: ToolDefinition<any>[] = [];
  const cwd = wiring.cwd;
  for (const name of DELEGATE_BUILTIN_READ_TOOLS) {
    const def = (name === 'read' ? createReadToolDefinition(cwd)
      : name === 'grep' ? createGrepToolDefinition(cwd)
        : name === 'find' ? createFindToolDefinition(cwd)
          : createLsToolDefinition(cwd)) as ToolDefinition<any>;
    builtins.push(guardBuiltinTool(def, cwd, wiring.debug));
  }
  const proxies = proxySpecs.map(spec => buildProxyBrainTool(spec, msg.id, wiring));
  return [...builtins, ...proxies];
}

/** 白名单对应的内建与代理工具名清单（接线方校验用）。 */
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
