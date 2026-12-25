/**
 * POO-535 换脑·两通道一致 — Claude 通道的 delegate 底座（卡 5）。
 *
 * 五项断言（Plan §7 卡 5）：
 * 1. `disallowedTools` 含 `Task`、`Agent`（原生子智能体关闭；旧会话回放的
 *    `PARENT_TASK_TOOLS` 保留两名字）；
 * 2. `runDelegate`（本通道 = sendDelegateRun 嵌套 query）的工具集只含
 *    白名单（读工具的 Claude 对应名 ＋ delegate_proxy_ 前缀数据源工具）；
 * 3. 同步等待且可取消（协调器的 abort 传播到嵌套 query 的
 *    abortController；被取消的收场交 cancelled 并补迟到记账）；
 * 4. 子活动事件经事件队列入队（B1 接缝 → chat 排水 → processEvent 落盘）；
 * 5. 交回状态位与 Pi 通道同一词表（host-llm-contract 同源；判定优先级
 *    与 Pi worker 的 delegate-run 同形）。
 *
 * 另覆盖：executeDelegate 的 fail-closed 与协调器路由、内建读工具的
 * PreToolUse 路径围栏（Pi 加固围栏的 Claude 对应物）。
 *
 * ClaudeAgent 用仓内既有的 `Object.create(ClaudeAgent.prototype)` 形态
 * （claude-agent-handoff.test.ts 先例）；SDK 的 query 经
 * `delegateBrainQuery` 接缝替换，不发真子进程。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ClaudeAgent,
  claudeBaseDisallowedTools,
} from '../claude-agent.ts';
import {
  DELEGATE_BRAIN_DISALLOWED_TOOLS,
  DELEGATE_BRAIN_MAX_TURNS,
  DELEGATE_BRAIN_SDK_READ_TOOLS,
  buildDelegateBrainProxyTools,
  denyBrainPathForm,
  guardDelegateBrainReadPath,
  visibleDelegateBrainDataSourceNames,
} from '../claude-delegate-brain.ts';
import {
  DELEGATE_FAILURE_CODES,
  DELEGATE_STATUSES,
  type DelegateResultMessage,
} from '../delegate/contract.ts';
import { decideBrainRunOutcomeStatus } from '../delegate/brain-status.ts';
import {
  DELEGATE_BUILTIN_READ_TOOLS,
  DELEGATE_CONNECTOR_TOOLS,
  DELEGATE_EXPLICITLY_EXCLUDED_TOOLS,
  DELEGATE_PROJECT_CONTEXT_TOOLS,
  DELEGATE_PROXY_TOOL_PREFIX,
  DELEGATE_TOOL_WHITELIST,
} from '../delegate/toolset.ts';
import { PARENT_TASK_TOOLS } from '../../utils/toolNames.ts';

/** 仓内既有形态：不跑构造器，直接在原型上盖字段（handoff 测试先例）。 */
function makeAgent(): any {
  const agent = Object.create(ClaudeAgent.prototype) as any;
  agent.debug = () => {};
  agent.config = { workspace: { rootPath: '/tmp' } };
  agent.onDelegateLateResult = null;
  // 实例字段构造器不跑，手工置默认（与类字段初值一致）。
  agent.currentDelegateToolUseId = null;
  agent.pendingDelegateSubactivity = [];
  agent.delegateBrainToolContext = null;
  // 脑子可见的数据源旗标（默认全关 = fail closed）。
  agent.allowProjectContext = false;
  agent.allowFeishuConnectorTools = false;
  agent.allowFolderConnectorTools = false;
  agent.allowDingtalkConnectorTools = false;
  agent.allowWecomConnectorTools = false;
  return agent;
}

/** sendDelegateRun 的最小请求形状。 */
function runRequest(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    runId: 'delegate-test-1',
    request: { prompt: 'p', systemPrompt: 's', tier: 'runner', modelId: 'test-model', maxRunMs: 600_000 },
    parentToolUseId: 'tu-parent',
    canonicalTurnId: 'turn-1',
    onToolRequest: async () => ({ content: '', isError: false }),
    signal: new AbortController().signal,
    ...overrides,
  };
}

// ============================================================
// 1. 原生子智能体关闭
// ============================================================

describe('POO-535: Claude 原生子智能体关闭', () => {
  it('disallowedTools 含 Task 与 Agent', () => {
    const list = claudeBaseDisallowedTools();
    expect(list).toContain('Task');
    expect(list).toContain('Agent');
  });

  it('PARENT_TASK_TOOLS 保留 Task/Agent（旧会话回放仍需分组，不随之删除）', () => {
    expect(PARENT_TASK_TOOLS.has('Task')).toBe(true);
    expect(PARENT_TASK_TOOLS.has('Agent')).toBe(true);
    expect(PARENT_TASK_TOOLS.has('delegate')).toBe(true);
  });
});

// ============================================================
// 2. 脑子工具集：结构性收窄（只含白名单）
// ============================================================

describe('POO-535: 脑子工具集只含白名单', () => {
  it('读工具是 Pi 白名单内建读工具的同数对应（read/grep/find/ls → Read/Grep/Glob/LS）', () => {
    expect([...DELEGATE_BRAIN_SDK_READ_TOOLS].sort()).toEqual(['Glob', 'Grep', 'LS', 'Read']);
    expect(DELEGATE_BRAIN_SDK_READ_TOOLS.length).toBe(DELEGATE_BUILTIN_READ_TOOLS.length);
  });

  it('显式排除名单钉住「不在清单内」的词表（M9：防嵌套/防递归/防写）', () => {
    for (const excluded of [
      'Task',
      'Agent',
      'Bash',
      'Write',
      'Edit',
      'mcp__session__delegate',
      'mcp__session__call_llm',
      'mcp__session__spawn_session',
      'mcp__session__use_tool',
      'mcp__session__load_tools',
      'mcp__session__send_agent_message',
      'mcp__session__request_user_input',
      'polo_image_generate',
    ]) {
      expect(DELEGATE_BRAIN_DISALLOWED_TOOLS).toContain(excluded);
    }
    // 与底座的显式排除集合同源不冲突：共享集合里的裸名（Pi 拼写）在
    // Claude 名单里有对应拒绝（或该名字在 Claude 通道不存在）。
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('use_tool')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('delegate')).toBe(true);
  });

  it('数据源工具全部带 H9 前缀且在共享白名单内；旗标全关时对脑子不存在', () => {
    const all = visibleDelegateBrainDataSourceNames({
      projectContext: true, feishu: true, folder: true, dingtalk: true, wecom: true,
    });
    expect(all).toEqual([...DELEGATE_PROJECT_CONTEXT_TOOLS, ...DELEGATE_CONNECTOR_TOOLS]);
    for (const logical of all) expect(DELEGATE_TOOL_WHITELIST.has(logical)).toBe(true);
    expect(visibleDelegateBrainDataSourceNames({
      projectContext: false, feishu: false, folder: false, dingtalk: false, wecom: false,
    })).toEqual([]);
  });

  it('maxTurns 兜底存在（真正的截止是协调器的 maxRunMs）', () => {
    expect(DELEGATE_BRAIN_MAX_TURNS).toBeGreaterThan(1);
    expect(DELEGATE_BRAIN_MAX_TURNS).toBeLessThan(1000);
  });

  it('代理工具的调用经 wiring 转发主进程，工具名带 H9 前缀', async () => {
    const routed: Array<{ toolName: string; args: Record<string, unknown> }> = [];
    const tools = buildDelegateBrainProxyTools(['project_context_search'], {
      delegateId: 'delegate-test-1',
      isCancelled: () => false,
      onToolRequest: async (req) => {
        routed.push({ toolName: req.toolName, args: req.args });
        return { content: 'found', isError: false };
      },
    });
    expect(tools.length).toBe(1);
    expect(tools[0].name).toBe(`${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`);
    const callResult = await tools[0].handler({ query: 'x' }, {});
    expect(routed).toEqual([{
      toolName: `${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`,
      args: { query: 'x' },
    }]);
    const callContent = (callResult as { content: Array<{ text: string }>; isError?: boolean }).content[0]!;
    expect(callContent.text).toBe('found');
    expect((callResult as { isError?: boolean }).isError).toBeUndefined();
  });

  it('已取消的脑子：代理调用短路拒绝，不再向主进程发请求', async () => {
    const tools = buildDelegateBrainProxyTools(['project_context_search'], {
      delegateId: 'delegate-test-1',
      isCancelled: () => true,
      onToolRequest: async () => {
        throw new Error('must not route after cancellation');
      },
    });
    const callResult = await tools[0].handler({}, {});
    expect((callResult as { isError?: boolean }).isError).toBe(true);
  });
});

// ============================================================
// 3. sendDelegateRun：同步等待、可取消、白名单 query 选项
// ============================================================

describe('POO-535: sendDelegateRun（嵌套 query 的脑子执行）', () => {
  it('同步等待：脑子跑完才交回结构化结果（completed ＋ 用量 ＋ 实际型号）', async () => {
    const agent = makeAgent();
    agent.allowProjectContext = true; // 让工具面里有一份代理工具
    let capturedOptions: Record<string, unknown> | null = null;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      capturedOptions = options;
      return (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: '{"status":"completed","progress":{"done":1,"total":1},"conclusion":"done"}' }] },
        };
        yield { type: 'result', subtype: 'success', model: 'test-model', usage: { input_tokens: 11, output_tokens: 7 } };
      })();
    };
    const outcome: DelegateResultMessage['result'] = await agent.sendDelegateRun(runRequest());
    expect(outcome.status).toBe('completed');
    expect(outcome.text).toContain('"conclusion"');
    expect(outcome.model).toBe('test-model');
    expect(outcome.usage).toEqual({ inputTokens: 11, outputTokens: 7 });

    // query 选项：白名单工具面 ＋ maxTurns 兜底 ＋ 路径围栏钩子。
    expect(capturedOptions).toBeDefined();
    const tools = capturedOptions!.tools as string[];
    expect(tools.filter((t) => DELEGATE_BRAIN_SDK_READ_TOOLS.includes(t as never))).toEqual([...DELEGATE_BRAIN_SDK_READ_TOOLS]);
    for (const tool of tools) {
      const isProxy = tool.startsWith(`mcp__delegate_brain__${DELEGATE_PROXY_TOOL_PREFIX}`);
      const isRead = (DELEGATE_BRAIN_SDK_READ_TOOLS as readonly string[]).includes(tool);
      expect(isProxy || isRead).toBe(true);
    }
    expect(tools).toContain(`mcp__delegate_brain__${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`);
    expect(capturedOptions!.maxTurns).toBe(DELEGATE_BRAIN_MAX_TURNS);
    const disallowed = capturedOptions!.disallowedTools as string[];
    expect(disallowed).toContain('Task');
    expect(disallowed).toContain('Agent');
    expect(disallowed).toContain('mcp__session__delegate');
  });

  it('可取消：协调器的 abort 传播到嵌套 query 的 abortController，收场交 cancelled ＋ 迟到记账', async () => {
    const agent = makeAgent();
    const late: Array<[string, unknown]> = [];
    agent.onDelegateLateResult = (runId: string, result: unknown) => late.push([runId, result]);
    const external = new AbortController();
    let brainController: AbortController | undefined;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      brainController = options.abortController as AbortController;
      return (async function* () {
        // 挂住，直到脑子自己的 abortController 被外部信号触发。
        await new Promise((_resolve, reject) => {
          (options.abortController as AbortController).signal.addEventListener(
            'abort',
            () => reject(new Error('This operation was aborted')),
            { once: true },
          );
        });
        yield { type: 'result', subtype: 'success' }; // 不可达
      })();
    };
    const promise: Promise<DelegateResultMessage['result']> = agent.sendDelegateRun(runRequest({ signal: external.signal }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(brainController).toBeDefined();
    external.abort('user stop');
    expect(brainController!.signal.aborted).toBe(true);
    const outcome = await promise;
    expect(outcome.status).toBe('cancelled');
    expect(late).toEqual([['delegate-test-1', {}]]);
  });

  it('脑子子进程崩溃（query 抛错）→ failed / model_error，不发通用 error（H7 形态）', async () => {
    const agent = makeAgent();
    agent.delegateBrainQuery = () => {
      throw new Error('brain subprocess died');
    };
    const outcome = await agent.sendDelegateRun(runRequest());
    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.code).toBe('model_error');
    expect(outcome.failure?.message).toContain('brain subprocess died');
  });
});

// ============================================================
// 4. executeDelegate：fail-closed 与协调器路由
// ============================================================

describe('POO-535: executeDelegate（delegateFn 的 fail-closed 包装）', () => {
  it('旗标未武装 → 拒绝形态（unavailable），不触达任何执行路径', async () => {
    const agent = makeAgent();
    agent.allowDelegate = false;
    const result = await agent.executeDelegate({ title: 'x', task: 'y', tier: 'runner' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.message).toContain('delegate is not available');
    }
  });

  it('旗标武装但协调器缺失（runDelegate 为 null）→ 同样拒绝', async () => {
    const agent = makeAgent();
    agent.allowDelegate = true;
    agent.runDelegate = null;
    const result = await agent.executeDelegate({ title: 'x', task: 'y', tier: 'runner' });
    expect(result.ok).toBe(false);
  });

  it('武装后走印在 agent 上的协调器，ctx 带父 id / 回合 / 权限模式', async () => {
    const agent = makeAgent();
    agent.allowDelegate = true;
    agent.currentDelegateToolUseId = 'tu-9';
    agent.getCanonicalTurnId = () => 'turn-7';
    agent.permissionManager = { getPermissionMode: () => 'safe' };
    const captured: Array<Record<string, unknown>> = [];
    agent.runDelegate = async (input: Record<string, unknown>, ctx: Record<string, unknown>) => {
      captured.push({ input, ctx });
      return {
        ok: true,
        result: { status: 'completed', progress: { done: 1, total: 1 }, conclusion: 'c', evidence: [], uncertain: [] },
      };
    };
    const result = await agent.executeDelegate({ title: 'x', task: 'y', tier: 'runner' });
    expect(result.ok).toBe(true);
    const routed = captured[0]! as { ctx: Record<string, unknown> };
    expect(routed.ctx.parentToolUseId).toBe('tu-9');
    expect(routed.ctx.turnId).toBe('turn-7');
    expect(routed.ctx.permissionMode).toBe('safe');
  });

  it('executeDelegateProxyTool 走 canonical handler 并折叠 ToolResult（fail closed → isError）', async () => {
    const agent = makeAgent();
    // 预置 context（跳过真实 context 构建——facade 为 null 时 handler 按
    // 契约 fail closed，正好验证路由与折叠）。
    agent.delegateBrainToolContext = { getProjectContext: () => null };
    const result = await agent.executeDelegateProxyTool('project_context_search', { query: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content.length).toBeGreaterThan(0);
  });
});

// ============================================================
// 5. B1：子活动事件经事件队列入队
// ============================================================

describe('POO-535 (B1): 子活动经 emitDelegateSubactivity 入队、chat 排水', () => {
  it('接缝入队并映射为 AgentEvent（带 parentToolUseId / 规范化 toolUseId）', () => {
    const agent = makeAgent();
    // 构造器把接缝印到实例上（BaseAgent 属性契约）；本测试绕过构造器，
    // 这里按构造器内的同一条语句装回（映射本体在原型方法里，下方断言）。
    agent.emitDelegateSubactivity = (event: unknown): void => {
      agent.pendingDelegateSubactivity.push(agent.mapDelegateSubactivityToAgentEvent(event));
    };
    agent.emitDelegateSubactivity({
      type: 'tool_start',
      sessionId: 's1',
      toolName: 'project_context_search',
      toolUseId: 'tu-parent::delegate-test-1::q1',
      toolInput: { query: 'x' },
      turnId: 'turn-1',
      parentToolUseId: 'tu-parent',
      timestamp: 1,
    });
    agent.emitDelegateSubactivity({
      type: 'tool_result',
      sessionId: 's1',
      toolUseId: 'tu-parent::delegate-test-1::q1',
      toolName: 'project_context_search',
      result: 'found',
      turnId: 'turn-1',
      parentToolUseId: 'tu-parent',
      isError: false,
      timestamp: 2,
    });
    expect(agent.pendingDelegateSubactivity.length).toBe(2);
    const drained = [...agent.drainDelegateSubactivity()];
    expect(drained.length).toBe(2);
    expect(drained[0]).toMatchObject({
      type: 'tool_start',
      toolName: 'project_context_search',
      toolUseId: 'tu-parent::delegate-test-1::q1',
      input: { query: 'x' },
      turnId: 'turn-1',
      parentToolUseId: 'tu-parent',
    });
    expect(drained[1]).toMatchObject({
      type: 'tool_result',
      toolUseId: 'tu-parent::delegate-test-1::q1',
      result: 'found',
      isError: false,
      parentToolUseId: 'tu-parent',
    });
    expect(agent.pendingDelegateSubactivity.length).toBe(0);
  });
});

// ============================================================
// 6. 交回状态位：与 Pi 通道同一词表
// ============================================================

describe('POO-535: 交回状态位与 Pi 同词表（host-llm-contract 同源）', () => {
  it('词表逐字一致（completed/partial/no_output/timed_out/failed/cancelled）', () => {
    expect([...DELEGATE_STATUSES]).toEqual([
      'completed',
      'partial',
      'no_output',
      'timed_out',
      'failed',
      'cancelled',
    ]);
  });

  it('判定优先级与 Pi worker 同形：错误优先、显式超时次之、文本只是成功证据', () => {
    // completed
    expect(decideBrainRunOutcomeStatus({ lastError: '', timedOut: false, resultText: 'done' }, 600_000))
      .toEqual({ status: 'completed' });
    // 自报 partial（FR-16）
    expect(decideBrainRunOutcomeStatus(
      { lastError: '', timedOut: false, resultText: '{"status":"partial","progress":{"done":1,"total":3}}' },
      600_000,
    ).status).toBe('partial');
    // 空产出 → no_output / no_progress
    const noOutput = decideBrainRunOutcomeStatus({ lastError: '', timedOut: false, resultText: '   ' }, 600_000);
    expect(noOutput.status).toBe('no_output');
    expect(noOutput.failure?.code).toBe('no_progress');
    // 错误盖过文本（阻塞 5：有过文本也不报 completed）
    const failed = decideBrainRunOutcomeStatus({ lastError: 'HTTP 402 insufficient credit', timedOut: false, resultText: '看起来完成了' }, 600_000);
    expect(failed.status).toBe('failed');
    expect(failed.failure?.code).toBe('insufficient_credit');
    // 策略拦截（FR-12）
    const policy = decideBrainRunOutcomeStatus({ lastError: 'request rejected by content filter', timedOut: false, resultText: '' }, 600_000);
    expect(policy.failure?.code).toBe('policy_blocked');
    // 显式超时（FR-24）
    const timedOut = decideBrainRunOutcomeStatus({ lastError: '', timedOut: true, resultText: '' }, 600_000);
    expect(timedOut.status).toBe('timed_out');
    expect(timedOut.failure?.code).toBe('run_timeout');
    // 402 词边界不误判（`4021ms` 是普通错误）
    const notCredit = decideBrainRunOutcomeStatus({ lastError: 'timed out after 4021ms', timedOut: false, resultText: '' }, 600_000);
    expect(notCredit.status).toBe('failed');
    expect(notCredit.failure?.code).toBe('model_error');
  });

  it('所有映射出的失败码都在共享词表内', () => {
    for (const code of ['run_timeout', 'insufficient_credit', 'policy_blocked', 'no_progress', 'model_error'] as const) {
      expect(DELEGATE_FAILURE_CODES).toContain(code);
    }
  });
});

// ============================================================
// 7. 内建读工具的路径围栏（Pi 加固围栏的 Claude 对应物）
// ============================================================

describe('POO-535: 内建读工具的路径围栏（PreToolUse 拒绝式）', () => {
  const insideDir = mkdtempSync(join(tmpdir(), 'delegate-brain-fence-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'delegate-brain-outside-'));
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(insideDir, 'a.txt'), 'x');
  symlinkSync(outsideDir, join(insideDir, 'link-out'));

  afterAll(() => {
    rmSync(insideDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it('界内放行；空字节 / ~ 展开形式 / 界外 / 符号链接逃逸全部拒绝', () => {
    expect(denyBrainPathForm('a.txt', insideDir)).toBeNull();
    expect(denyBrainPathForm(join(insideDir, 'a.txt'), insideDir)).toBeNull();
    expect(denyBrainPathForm('a\0b', insideDir)).toContain('DELEGATE_PATH_INVALID');
    expect(denyBrainPathForm('~/x', insideDir)).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    expect(denyBrainPathForm('${HOME}/x', insideDir)).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    expect(denyBrainPathForm(join(outsideDir, 'z.txt'), insideDir)).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
    expect(denyBrainPathForm('link-out', insideDir)).toContain('DELEGATE_PATH_SYMLINK_FORBIDDEN');
    // cwd 本身在 macOS 的符号链接目录（/var → /private/var）下，界内绝对
    // 路径不被误拒（normalizeAgainstRoot 先例的两种形式）。
    expect(denyBrainPathForm(insideDir, insideDir)).toBeNull();
  });

  it('围栏只护栏内建读工具；参数键覆盖 file_path 与 path', () => {
    expect(guardDelegateBrainReadPath('Bash', { command: 'ls' }, insideDir)).toBeNull();
    expect(guardDelegateBrainReadPath('Read', { file_path: '~/x' }, insideDir)).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    expect(guardDelegateBrainReadPath('Grep', { path: '~/x' }, insideDir)).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    expect(guardDelegateBrainReadPath('Read', { file_path: 'a.txt' }, insideDir)).toBeNull();
  });
});
