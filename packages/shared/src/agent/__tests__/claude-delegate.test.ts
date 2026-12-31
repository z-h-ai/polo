/**
 * POO-535 换脑·两通道一致 — Claude 通道的 delegate 底座（卡 5）。
 *
 * 五项断言（Plan §7 卡 5）：
 * 1. `disallowedTools` 含 `Task`、`Agent`（裁决 13：随旗标武装——武装回合
 *    关闭原生子智能体；未武装回合保留升级前工具面；旧会话回放的
 *    `PARENT_TASK_TOOLS` 两名字保留）；
 * 2. `runDelegate`（本通道 = sendDelegateRun 嵌套 query）的工具集只含
 *    白名单（读工具的 Claude 对应名＋delegate_proxy_ 前缀数据源工具）；
 * 3. 同步等待且可取消（协调器的 abort 传播到嵌套 query 的
 *    abortController；被取消的收场交 cancelled 并照常补用量记账）；
 * 4. 子活动事件经事件队列入队（B1 接缝 → chat 排水 → processEvent 落盘；
 *    中止与回合末都有出口）；
 * 5. 交回状态位与 Pi 通道同一词表（host-llm-contract 同源；判定优先级
 *    与 Pi worker 的 delegate-run 同形）。
 *
 * 复查修复覆盖：前导空白围栏＋verified 写回、多轮旁白收场（只取最后一条
 * assistant 文本）、逐条 usage 累加（含 cache 两类）、steer 落在 delegate
 * 上、脑子选项隔离断言（settingSources/strictMcpConfig/persistSession/
 * 私有头 env）、旗标两态 disallow、B1 回合末清空、FIFO 父 id、proxy 复判、
 * catch 失败码 402 分类。
 *
 * ClaudeAgent 用仓内既有的 `Object.create(ClaudeAgent.prototype)` 形态
 * （claude-agent-handoff.test.ts 先例）；SDK 的 query 经
 * `delegateBrainQuery` 接缝替换，不发真子进程。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ClaudeAgent,
  claudeDisallowedTools,
  claudeDelegateSteerDecision,
  claudeSteerInterceptReason,
} from '../claude-agent.ts';
import {
  DELEGATE_BRAIN_DISALLOWED_TOOLS,
  DELEGATE_BRAIN_SDK_READ_TOOLS,
  buildDelegateBrainProxyTools,
  delegateBrainDisallowedToolsFor,
  guardDelegateBrainReadPath,
  sdkBrainToolsForCapability,
  verifyBrainPathForm,
  visibleDelegateBrainDataSourceNames,
} from '../claude-delegate-brain.ts';
import {
  DELEGATE_FAILURE_CODES,
  DELEGATE_STATUSES,
  type DelegateResultMessage,
} from '../delegate/contract.ts';
import { classifyBrainFailure, decideBrainRunOutcomeStatus } from '../delegate/brain-status.ts';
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
  agent.pendingDelegateToolUseIds = [];
  agent.pendingDelegateSubactivity = [];
  agent.delegateBrainToolContext = null;
  agent.currentTurnSpawnCwd = '/tmp/delegate-brain-turn-cwd';
  agent.activeBrainAbortControllers = new Map();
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
    request: {
      prompt: 'p',
      systemPrompt: 's',
      tier: 'gatekeeper',
      modelId: 'test-model',
      batchId: 'batch-s-7',
    },
    parentToolUseId: 'tu-parent',
    canonicalTurnId: 'turn-1',
    onToolRequest: async () => ({ content: '', isError: false }),
    signal: new AbortController().signal,
    ...overrides,
  };
}

// ============================================================
// 1. 原生子智能体关闭（裁决 13：随旗标武装两态）
// ============================================================

describe('POO-535: Claude 原生子智能体关闭（随旗标武装，裁决 13）', () => {
  it('武装回合：disallowedTools 含 Task 与 Agent（delegate 是唯一脑子路径）', () => {
    const list = claudeDisallowedTools(true);
    expect(list).toContain('Task');
    expect(list).toContain('Agent');
  });

  it('未武装回合：Task/Agent 保留（回滚开关＝回到基线，两档没配与升级前一致）', () => {
    const list = claudeDisallowedTools(false);
    expect(list).not.toContain('Task');
    expect(list).not.toContain('Agent');
  });

  it('两态都保留 UI 型工具的基础排除（回归）', () => {
    for (const list of [claudeDisallowedTools(true), claudeDisallowedTools(false)]) {
      expect(list).toContain('EnterPlanMode');
      expect(list).toContain('AskUserQuestion');
    }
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
  it('读工具是 Pi 白名单内建读工具的对应名（0.2.123 无 LS 内建——ls 无对应物，不列幻影名）', () => {
    expect([...DELEGATE_BRAIN_SDK_READ_TOOLS].sort()).toEqual(['Glob', 'Grep', 'Read']);
    expect(DELEGATE_BRAIN_SDK_READ_TOOLS).not.toContain('LS');
  });

  it('显式排除名单钉住「不在清单内」的词表（M9：防嵌套/防递归；POO-553 第二裁定后 Edit/Write/Bash 随档位放开，网络面恒排除）', () => {
    for (const excluded of [
      'Task',
      'Agent',
      'WebFetch',
      'WebSearch',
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
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('use_tool')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('delegate')).toBe(true);
  });

  it('数据源工具全部带 H9 前缀且在共享白名单内；旗标全关时对脑子不存在', () => {
    const all = visibleDelegateBrainDataSourceNames({
      projectContext: true, feishu: true, dingtalk: true, wecom: true,
    });
    expect(all).toEqual([...DELEGATE_PROJECT_CONTEXT_TOOLS, ...DELEGATE_CONNECTOR_TOOLS]);
    for (const logical of all) expect(DELEGATE_TOOL_WHITELIST.has(logical)).toBe(true);
    expect(visibleDelegateBrainDataSourceNames({
      projectContext: false, feishu: false, dingtalk: false, wecom: false,
    })).toEqual([]);
  });

  it('POO-553：maxTurns 兜底已撤（模块不再导出 DELEGATE_BRAIN_MAX_TURNS）', async () => {
    // 脑子回合上限完全取消，终止只剩显式取消；query 选项不得再出现
    // maxTurns（由下方 runDelegateBrain 的选项断言钉）。
    const brainModule = await import('../claude-delegate-brain.ts') as Record<string, unknown>;
    expect('DELEGATE_BRAIN_MAX_TURNS' in brainModule).toBe(false);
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
    expect(tools[0]!.name).toBe(`${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`);
    const callResult = await tools[0]!.handler({ query: 'x' }, {});
    expect(routed).toEqual([{
      toolName: `${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`,
      args: { query: 'x' },
    }]);
    const typed = callResult as { content: Array<{ text: string }>; isError?: boolean };
    expect(typed.content[0]!.text).toBe('found');
    expect(typed.isError).toBeUndefined();
  });

  it('已取消的脑子：代理调用短路拒绝，不再向主进程发请求', async () => {
    const tools = buildDelegateBrainProxyTools(['project_context_search'], {
      delegateId: 'delegate-test-1',
      isCancelled: () => true,
      onToolRequest: async () => {
        throw new Error('must not route after cancellation');
      },
    });
    const callResult = await tools[0]!.handler({}, {});
    expect((callResult as { isError?: boolean }).isError).toBe(true);
  });
});

// ============================================================
// 3. sendDelegateRun：同步等待、可取消、隔离选项、私有头、收场口径
// ============================================================

describe('POO-535: sendDelegateRun（嵌套 query 的脑子执行）', () => {
  it('多轮旁白收场：文本只取最后一条 assistant 消息，自报 partial 不丢；用量逐条累加（含 cache 两类）', async () => {
    const agent = makeAgent();
    agent.allowProjectContext = true; // 让工具面里有一份代理工具
    let capturedOptions: Record<string, unknown> | null = null;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      capturedOptions = options;
      return (async function* () {
        // 旁白（中途 assistant 消息）——它的文本与用量都被后续覆盖/累加。
        yield {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Let me check the files first.' }],
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
            model: 'midstream-model',
          },
        };
        // 纯工具调用轮（无文本）——按 Pi 口径覆盖为空，最终文本来自最后一条。
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } };
        // 终答：自报 partial 的 JSON。
        yield {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: '{"status":"partial","progress":{"done":1,"total":3},"conclusion":"half done"}' }],
            usage: { input_tokens: 3, output_tokens: 2 },
            model: 'final-model',
          },
        };
        yield { type: 'result', subtype: 'success', model: 'result-model' };
      })();
    };
    const outcome: DelegateResultMessage['result'] = await agent.sendDelegateRun(runRequest());
    // 阻塞 3：只取最后一条 assistant 文本（旁白与空轮不残留在交回里）。
    expect(outcome.text).toBe('{"status":"partial","progress":{"done":1,"total":3},"conclusion":"half done"}');
    // 阻塞 3：自报 partial 不丢。
    expect(outcome.status).toBe('partial');
    // 阻塞 6：逐条累加（10+3 / 5+2 / 100 / 50）。型号取 SDK result 的归因
    // （result 消息在最后，覆盖中途 assistant 的 model——queryLlm 的 REAL
    // attribution 同源）。
    expect(outcome.usage).toEqual({
      inputTokens: 13,
      outputTokens: 7,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
      totalTokens: 170,
    });
    expect(outcome.model).toBe('result-model');

    // 阻塞 2：干净脑子的隔离选项（queryLlm 隔离路径同形）。
    expect(capturedOptions).toBeDefined();
    expect(capturedOptions!.settingSources).toEqual([]);
    expect(capturedOptions!.strictMcpConfig).toBe(true);
    expect(capturedOptions!.persistSession).toBe(false);
    // 审查建议 13d：脑子 cwd 取会话当前主 query 的 resolved cwd。
    expect(capturedOptions!.cwd).toBe('/tmp/delegate-brain-turn-cwd');
    // 阻塞 7：档位与批次私有头（RC-03 按轮汇总两通道覆盖）。
    const headers = String((capturedOptions!.env as Record<string, string>).ANTHROPIC_CUSTOM_HEADERS);
    expect(headers).toContain('X-Polo-Model-Tier: gatekeeper');
    expect(headers).toContain('X-Polo-Delegate-Batch: batch-s-7');

    // 白名单工具面（LS 幻影名已除名）＋显式排除名单；POO-553：无 maxTurns。
    const tools = capturedOptions!.tools as string[];
    expect(tools.filter((t) => (DELEGATE_BRAIN_SDK_READ_TOOLS as readonly string[]).includes(t))).toEqual([...DELEGATE_BRAIN_SDK_READ_TOOLS]);
    for (const tool of tools) {
      const isProxy = tool.startsWith(`mcp__delegate_brain__${DELEGATE_PROXY_TOOL_PREFIX}`);
      const isRead = (DELEGATE_BRAIN_SDK_READ_TOOLS as readonly string[]).includes(tool);
      expect(isProxy || isRead).toBe(true);
    }
    expect(tools).toContain(`mcp__delegate_brain__${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`);
    // POO-553：SDK query 不再传 maxTurns（单次寿命/回合上限撤除）。
    expect(capturedOptions!.maxTurns).toBeUndefined();
    const disallowed = capturedOptions!.disallowedTools as string[];
    expect(disallowed).toContain('Task');
    expect(disallowed).toContain('Agent');
    expect(disallowed).toContain('mcp__session__delegate');
  });

  it('结构化交回：structured_output 序列化为交回文本（json_schema 路径）', async () => {
    const agent = makeAgent();
    agent.delegateBrainQuery = (_prompt: string, _options: Record<string, unknown>) => {
      return (async function* () {
        yield { type: 'result', subtype: 'success', model: 'm1', structured_output: { status: 'completed', conclusion: 'c' } };
      })();
    };
    const outcome: DelegateResultMessage['result'] = await agent.sendDelegateRun(runRequest());
    expect(outcome.status).toBe('completed');
    expect(outcome.text).toContain('"conclusion"');
  });

  it('无数据源不建空 MCP 服务器（审查建议 13b）', async () => {
    const agent = makeAgent(); // 旗标全关
    let capturedOptions: Record<string, unknown> | null = null;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      capturedOptions = options;
      return (async function* () {
        yield { type: 'result', subtype: 'success' };
      })();
    };
    await agent.sendDelegateRun(runRequest());
    expect(capturedOptions!.mcpServers).toBeUndefined();
    expect((capturedOptions!.tools as string[]).filter((t) => t.startsWith('mcp__delegate_brain__'))).toEqual([]);
  });

  it('可取消（有用量）：abort 传播到嵌套 query 的 controller，cancelled 交回带用量并照常补迟到记账', async () => {
    const agent = makeAgent();
    const late: Array<[string, Record<string, unknown>]> = [];
    agent.onDelegateLateResult = (runId: string, result: Record<string, unknown>) => late.push([runId, result]);
    const external = new AbortController();
    let brainController: AbortController | undefined;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      brainController = options.abortController as AbortController;
      return (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'working...' }], usage: { input_tokens: 40, output_tokens: 6, cache_read_input_tokens: 4 } },
        };
        // 挂住，直到脑子自己的 abortController 被外部信号触发（模拟超时
        // SIGTERM：没有 result 消息）。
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
    // 阻塞 6：跑满时限才被取消的脑子用量照常计账。
    expect(outcome.usage).toEqual({
      inputTokens: 40,
      outputTokens: 6,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
      totalTokens: 50,
    });
    expect(late).toEqual([[
      'delegate-test-1',
      {
        usage: { inputTokens: 40, outputTokens: 6, cacheReadTokens: 4, cacheWriteTokens: 0, totalTokens: 50 },
      },
    ]]);
  });

  it('可取消（无用量）：不发空记账（审查建议 12——空 late_usage_recorded 是噪音）', async () => {
    const agent = makeAgent();
    const late: Array<[string, Record<string, unknown>]> = [];
    agent.onDelegateLateResult = (runId: string, result: Record<string, unknown>) => late.push([runId, result]);
    const external = new AbortController();
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      return (async function* () {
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
    external.abort('user stop');
    const outcome = await promise;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.usage).toBeUndefined();
    expect(late).toEqual([]);
  });

  it('脑子子进程崩溃（query 抛错）→ failed；402/额度类错误按 classifyBrainFailure 归类（审查建议 12）', async () => {
    const agent = makeAgent();
    agent.delegateBrainQuery = () => {
      throw new Error('brain subprocess died');
    };
    const outcome = await agent.sendDelegateRun(runRequest());
    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.code).toBe('model_error');
    expect(outcome.failure?.message).toContain('brain subprocess died');

    const credit = await makeAgentAndThrow(new Error('HTTP 402 insufficient credit for model'));
    expect(credit.status).toBe('failed');
    expect(credit.failure?.code).toBe('insufficient_credit');

    const policy = await makeAgentAndThrow(new Error('request rejected by content filter'));
    expect(policy.failure?.code).toBe('policy_blocked');

    async function makeAgentAndThrow(error: Error): Promise<DelegateResultMessage['result']> {
      const a = makeAgent();
      a.delegateBrainQuery = () => {
        throw error;
      };
      return a.sendDelegateRun(runRequest()) as Promise<DelegateResultMessage['result']>;
    }
  });
});

// ============================================================
// 3b. POO-553 第二裁定：工具面随 capability 装配（read/write/bash）
// ============================================================

describe('POO-553 第二裁定: 脑子工具面随 capability 装配', () => {
  it('sdkBrainToolsForCapability：read 只读；write +Edit/Write；bash 再 +Bash', () => {
    expect(sdkBrainToolsForCapability('read')).toEqual(['Read', 'Grep', 'Glob']);
    expect(sdkBrainToolsForCapability('write')).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write']);
    expect(sdkBrainToolsForCapability('bash')).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']);
  });

  it('delegateBrainDisallowedToolsFor：Task/Agent/网络面/会话域恒排除；Edit/Write/Bash 随档位让位', () => {
    for (const name of ['Task', 'Agent', 'WebFetch', 'WebSearch', 'mcp__session__delegate']) {
      expect(delegateBrainDisallowedToolsFor('read')).toContain(name);
      expect(delegateBrainDisallowedToolsFor('bash')).toContain(name);
    }
    expect(delegateBrainDisallowedToolsFor('read')).toContain('Edit');
    expect(delegateBrainDisallowedToolsFor('write')).not.toContain('Edit');
    expect(delegateBrainDisallowedToolsFor('write')).not.toContain('Write');
    expect(delegateBrainDisallowedToolsFor('write')).toContain('Bash');
    expect(delegateBrainDisallowedToolsFor('bash')).not.toContain('Bash');
    expect(delegateBrainDisallowedToolsFor('bash')).not.toContain('Edit');
    // 网络面 v1 不放开：任何档位都被排除。
    expect(delegateBrainDisallowedToolsFor('bash')).toContain('WebFetch');
    expect(delegateBrainDisallowedToolsFor('bash')).toContain('WebSearch');
  });

  it('缺省 read：query 的 tools 只有读工具；write/bash 装配对应写/命令工具', async () => {
    const runWithCapability = async (capability?: string): Promise<Record<string, unknown>> => {
      const agent = makeAgent();
      let captured: Record<string, unknown> | null = null;
      agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
        captured = options;
        return (async function* () {
          yield { type: 'result', subtype: 'success' };
        })();
      };
      await agent.sendDelegateRun(runRequest(capability ? { request: { capability } } : {}));
      return captured!;
    };

    // 缺省 read：无写/命令工具；排除名单仍含 Edit/Write/Bash。
    const readOptions = await runWithCapability();
    expect((readOptions.tools as string[]).sort()).toEqual(['Glob', 'Grep', 'Read']);
    expect(readOptions.disallowedTools).toContain('Edit');
    expect(readOptions.disallowedTools).toContain('Write');
    expect(readOptions.disallowedTools).toContain('Bash');

    // write：+Edit/Write；排除名单让位；Bash 仍排除。
    const writeOptions = await runWithCapability('write');
    expect((writeOptions.tools as string[]).sort()).toEqual(['Edit', 'Glob', 'Grep', 'Read', 'Write']);
    expect(writeOptions.disallowedTools).not.toContain('Edit');
    expect(writeOptions.disallowedTools).not.toContain('Write');
    expect(writeOptions.disallowedTools).toContain('Bash');

    // bash：+Edit/Write/Bash；排除名单三者都让位。
    const bashOptions = await runWithCapability('bash');
    expect((bashOptions.tools as string[]).sort()).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write']);
    expect(bashOptions.disallowedTools).not.toContain('Bash');
    expect(bashOptions.disallowedTools).not.toContain('Edit');
    expect(bashOptions.disallowedTools).not.toContain('Write');
  });

  it('围栏随档位扩展：Edit/Write 的 file_path 走同一界校验（write 档）；read 档不拦（工具不存在）', () => {
    const outside = { file_path: '/etc/passwd' } as Record<string, unknown>;
    // POO-609（审查 R5）：护栏范围由**已授予 SDK 名**派生（不再看档位）。
    // read 授予：Edit 不在护栏范围（该授予下工具结构性不存在，guard 直放
    // 行——真正的拦截由显式 tools 数组承担）。
    expect(guardDelegateBrainReadPath('Edit', outside, '/tmp', sdkBrainToolsForCapability('read')).deny).toBeUndefined();
    // write 授予：Edit/Write 界外照拒；界内写回校验后的绝对路径。
    const denied = guardDelegateBrainReadPath('Edit', outside, '/tmp', sdkBrainToolsForCapability('write'));
    expect(denied.deny).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
    const deniedWrite = guardDelegateBrainReadPath('Write', { file_path: '~/x' }, '/tmp', sdkBrainToolsForCapability('write'));
    expect(deniedWrite.deny).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    // Bash 不在护栏（命令不是路径参数；cwd 钉在 query 的 cwd）。
    expect(guardDelegateBrainReadPath('Bash', { command: 'ls' }, '/tmp', sdkBrainToolsForCapability('bash')).deny).toBeUndefined();
    // 缺省参数 = 只读三件（向后兼容）。
    expect(guardDelegateBrainReadPath('Read', { file_path: 'a.txt' }, '/tmp').deny).toBeUndefined();
  });

  it('PreToolUse matcher 随档联动（P1-4）：文件围栏含 Edit/Write、恒不含 Bash；bash 档另有 Bash 护栏 hook', async () => {
    const runWithCapability = async (capability?: string): Promise<Record<string, unknown>> => {
      const agent = makeAgent();
      let captured: Record<string, unknown> | null = null;
      agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
        captured = options;
        return (async function* () {
          yield { type: 'result', subtype: 'success' };
        })();
      };
      await agent.sendDelegateRun(runRequest(capability ? { request: { capability } } : {}));
      return captured!;
    };

    // read 档：文件围栏 matcher 只含读工具；无 Bash 护栏 hook（Bash 结构性
    // 不存在）。
    const readHooks = ((readOptions => (readOptions as Record<string, unknown>).hooks as { PreToolUse: Array<{ matcher: string }> })(await runWithCapability())).PreToolUse;
    expect(readHooks).toHaveLength(1);
    expect(readHooks[0]!.matcher).toBe('Read|Grep|Glob');

    // write 档：文件围栏 matcher 扩到 Edit/Write；仍无 Bash 护栏 hook。
    const writeHooks = ((writeOptions => (writeOptions as Record<string, unknown>).hooks as { PreToolUse: Array<{ matcher: string }> })(await runWithCapability('write')).PreToolUse);
    expect(writeHooks).toHaveLength(1);
    expect(writeHooks[0]!.matcher).toBe('Read|Grep|Glob|Edit|Write');

    // bash 档：文件围栏 matcher 仍不含 Bash（owner 裁决：围栏只约束文件
    // 工具）；另有 matcher 'Bash' 的非交互权限面 hook（灾难命令判定＋凭据
    // 清洗）。
    const bashOptions = await runWithCapability('bash');
    const bashHooks = (bashOptions as Record<string, unknown>).hooks as { PreToolUse: Array<{ matcher: string }> };
    expect(bashHooks.PreToolUse).toHaveLength(2);
    expect(bashHooks.PreToolUse[0]!.matcher).toBe('Read|Grep|Glob|Edit|Write');
    expect(bashHooks.PreToolUse[0]!.matcher).not.toContain('Bash');
    expect(bashHooks.PreToolUse[1]!.matcher).toBe('Bash');
  });

  it('脑内 bash 非交互权限面（P1-3）：灾难命令命中即拒；凭据清洗改写命令；普通命令放行', async () => {
    const { guardBrainBashCommand } = await import('../delegate/brain-bash-guard.ts');
    const cwd = '/tmp';
    // 灾难命令（rm -rf 主目录——POO-425 用户定案的确认级命令）：命中即拒，
    // 错误文本可辨识（脑子无 UI：需确认即拒，自行调整）。
    const denied = guardBrainBashCommand(`rm -rf ${homedir()}`, cwd, false);
    expect(denied.deny).toBeDefined();
    expect(denied.deny).toContain('DELEGATE_BASH_CATASTROPHIC_DENIED');
    // 普通命令放行、无清洗（credentialIsolation 关）。
    const plain = guardBrainBashCommand('ls -la', cwd, false);
    expect(plain.deny).toBeUndefined();
    expect(plain.scrubbedCommand).toBeUndefined();
    // 凭据清洗（credentialIsolation 开）：命令前缀注入 scrub marker。
    const scrubbed = guardBrainBashCommand('ls -la', cwd, true);
    expect(scrubbed.deny).toBeUndefined();
    expect(scrubbed.scrubbedCommand).toBeDefined();
    expect(scrubbed.scrubbedCommand).toContain('# polo: invocation credential isolation');
    expect(scrubbed.scrubbedCommand!.endsWith('ls -la')).toBe(true);
    // 灾难命令在清洗开启时仍拒（判定先于清洗，清洗不掩盖命中）。
    const deniedScrub = guardBrainBashCommand(`rm -rf ${homedir()}`, cwd, true);
    expect(deniedScrub.deny).toContain('DELEGATE_BASH_CATASTROPHIC_DENIED');
    expect(deniedScrub.scrubbedCommand).toBeUndefined();
  });
});

// ============================================================
// 4. executeDelegate：fail-closed、FIFO 父 id、协调器路由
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

  it('武装后走印在 agent 上的协调器；父 id 按批次的 FIFO 次序弹出（审查建议 9）', async () => {
    const agent = makeAgent();
    agent.allowDelegate = true;
    agent.pendingDelegateToolUseIds = ['tu-A', 'tu-B']; // PreToolUse 印花的次序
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
    const first = await agent.executeDelegate({ title: 'x', task: 'y', tier: 'runner' });
    const second = await agent.executeDelegate({ title: 'x', task: 'y', tier: 'runner' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const routedFirst = captured[0]! as { ctx: Record<string, unknown> };
    const routedSecond = captured[1]! as { ctx: Record<string, unknown> };
    expect(routedFirst.ctx.parentToolUseId).toBe('tu-A');
    expect(routedSecond.ctx.parentToolUseId).toBe('tu-B');
    expect(routedFirst.ctx.turnId).toBe('turn-7');
    expect(routedFirst.ctx.permissionMode).toBe('safe');
    expect(agent.pendingDelegateToolUseIds).toEqual([]); // 两个都弹出
  });

  it('executeDelegateProxyTool 未武装 → fail-closed 复判（审查建议 10）', async () => {
    const agent = makeAgent();
    agent.allowDelegate = false;
    agent.delegateBrainToolContext = { getProjectContext: () => null };
    const result = await agent.executeDelegateProxyTool('project_context_search', { query: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not available');
  });

  it('executeDelegateProxyTool 走 canonical handler 并折叠 ToolResult（fail closed → isError）', async () => {
    const agent = makeAgent();
    agent.allowDelegate = true;
    // 预置 context（跳过真实 context 构建——facade 为 null 时 handler 按
    // 契约 fail closed，正好验证路由与折叠）。
    agent.delegateBrainToolContext = { getProjectContext: () => null };
    const result = await agent.executeDelegateProxyTool('project_context_search', { query: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content.length).toBeGreaterThan(0);
  });
});

// ============================================================
// 5. B1：子活动经事件队列入队；中止与回合末有出口（审查阻塞 5）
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

  it('中止与回合末：残留条目原样保到回合末冲刷，冲刷后清空、二次冲刷为空（审查阻塞 5）', () => {
    const agent = makeAgent();
    // 中止路径：协调器取消期间入队的条目不被自动丢弃（FR-05 已完成的部分保留），
    // 一直保到回合末（chatImpl finally 的 flushDelegateSubactivityAtTurnEnd）。
    agent.pendingDelegateSubactivity.push(
      agent.mapDelegateSubactivityToAgentEvent({
        type: 'tool_start',
        sessionId: 's1',
        toolName: 'Read',
        toolUseId: 'tu-parent::delegate-test-1::q9',
        toolInput: { file_path: 'a.txt' },
        turnId: 'turn-1',
        parentToolUseId: 'tu-parent',
      }),
    );
    agent.pendingDelegateSubactivity.push(
      agent.mapDelegateSubactivityToAgentEvent({
        type: 'tool_result',
        sessionId: 's1',
        toolUseId: 'tu-parent::delegate-test-1::q9',
        toolName: 'Read',
        result: 'contents',
        turnId: 'turn-1',
        parentToolUseId: 'tu-parent',
        isError: false,
      }),
    );
    const flushed = [...agent.flushDelegateSubactivityAtTurnEnd()];
    expect(flushed.map((e: { type: string }) => e.type)).toEqual(['tool_start', 'tool_result']);
    // 回合结束清空残留：坏回合的队列绝不漏进下一回合。
    expect(agent.pendingDelegateSubactivity).toEqual([]);
    expect([...agent.flushDelegateSubactivityAtTurnEnd()]).toEqual([]);
  });

  it('cancelAllDelegates（审查建议 8）：agent 级取消在途脑子的全部 controller 并清表', () => {
    const agent = makeAgent();
    const c1 = new AbortController();
    const c2 = new AbortController();
    agent.activeBrainAbortControllers.set('run-1', c1);
    agent.activeBrainAbortControllers.set('run-2', c2);
    agent.cancelAllDelegates('force aborted: UserStop');
    expect(c1.signal.aborted).toBe(true);
    expect(c2.signal.aborted).toBe(true);
    expect(agent.activeBrainAbortControllers.size).toBe(0);
  });

  it('回合末 flush 先取走数组再 yield（审查三轮顺手 2）：消费方在暂停点 return() 清空已生效', () => {
    const agent = makeAgent();
    agent.pendingDelegateSubactivity = [
      agent.mapDelegateSubactivityToAgentEvent({
        type: 'tool_start', sessionId: 's1', toolName: 'Read', toolUseId: 'tu::r::q1',
        toolInput: { file_path: 'a.txt' }, turnId: 't1', parentToolUseId: 'tu',
      }),
      agent.mapDelegateSubactivityToAgentEvent({
        type: 'tool_result', sessionId: 's1', toolUseId: 'tu::r::q1', toolName: 'Read',
        result: 'c', turnId: 't1', parentToolUseId: 'tu', isError: false,
      }),
    ];
    const flush = agent.flushDelegateSubactivityAtTurnEnd();
    const first = flush.next(); // 生成器惰性——取走数组并清空发生在首次 next()
    expect((first.value as { type: string }).type).toBe('tool_start');
    expect(agent.pendingDelegateSubactivity).toEqual([]); // 取走即清（先于第一个 yield 完成）
    flush.return(); // 消费方在暂停点提前退场（complete 后 return 的边界）
    expect(agent.pendingDelegateSubactivity).toEqual([]); // 清空不受 return 影响
    expect([...agent.flushDelegateSubactivityAtTurnEnd()]).toEqual([]);
  });

  it('排水先于 complete（审查三轮顺手 3，真实 chatImpl 出口锚）：子条目先于终态事件落出，回合末清空', async () => {
    const agent = makeAgent();
    // 跳过首回合 pinning（空消息出口不触达 query 创建，纯生成器路径）。
    agent.pinnedPreferencesPrompt = '';
    agent.pinnedIncludeCoAuthoredBy = '';
    // 预排子条目——模拟「delegate 运行中入队、到达一个漏排水的出口」情形：
    // 即便走到终态，子条目也必须先于 complete 出现（processEvent 才会落盘）。
    agent.pendingDelegateSubactivity.push(
      agent.mapDelegateSubactivityToAgentEvent({
        type: 'tool_start', sessionId: 's1', toolName: 'project_context_search',
        toolUseId: 'tu-parent::delegate-test-1::q1', toolInput: { query: 'x' },
        turnId: 'turn-1', parentToolUseId: 'tu-parent',
      }),
    );
    agent.pendingDelegateSubactivity.push(
      agent.mapDelegateSubactivityToAgentEvent({
        type: 'tool_result', sessionId: 's1', toolUseId: 'tu-parent::delegate-test-1::q1',
        toolName: 'project_context_search', result: 'found', turnId: 'turn-1',
        parentToolUseId: 'tu-parent', isError: false,
      }),
    );
    const events: Array<{ type: string }> = [];
    for await (const event of (agent as any).chatImpl('', undefined)) {
      events.push(event as { type: string });
    }
    const types = events.map((e) => e.type);
    const start = types.indexOf('tool_start');
    const result = types.indexOf('tool_result');
    const complete = types.lastIndexOf('complete');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(result).toBe(start + 1); // 子条目保持成对次序
    expect(complete).toBe(types.length - 1); // 终态是最后一个事件
    expect(complete).toBeGreaterThan(result); // 排水先于 complete（本钉子的锚）
    expect(agent.pendingDelegateSubactivity).toEqual([]); // 回合末清空残留
  });
});

// ============================================================
// 6. steer 落在 delegate 调用点上（审查阻塞 4）
// ============================================================

describe('POO-535: steer 落在会话工具拦截点上（审查阻塞 4）', () => {
  it('delegate → 本次调用 block（先处理用户消息，不为被替代的活付脑子钱）', () => {
    expect(claudeDelegateSteerDecision(true, 'delegate_intercept')).toBe('blockDelegateForSteer');
    expect(claudeSteerInterceptReason('new user msg')).toContain('The user just sent a new message');
    expect(claudeSteerInterceptReason('new user msg')).toContain('new user msg');
    expect(claudeSteerInterceptReason('new user msg')).toContain('Do not delegate');
  });

  it('call_llm / spawn_session → 放行但注入 additionalContext（不再吞 steer）', () => {
    expect(claudeDelegateSteerDecision(true, 'call_llm_intercept')).toBe('allowWithSteerContext');
    expect(claudeDelegateSteerDecision(true, 'spawn_session_intercept')).toBe('allowWithSteerContext');
  });

  it('无 steer / 非拦截类型 → 一切照旧', () => {
    expect(claudeDelegateSteerDecision(false, 'delegate_intercept')).toBe('proceed');
    expect(claudeDelegateSteerDecision(false, 'call_llm_intercept')).toBe('proceed');
    expect(claudeDelegateSteerDecision(true, 'allow')).toBe('proceed');
    expect(claudeDelegateSteerDecision(true, 'block')).toBe('proceed');
  });
});

// ============================================================
// 7. 交回状态位：与 Pi 通道同一词表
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
    expect(decideBrainRunOutcomeStatus({ lastError: '', timedOut: false, resultText: 'done' }))
      .toEqual({ status: 'completed' });
    expect(decideBrainRunOutcomeStatus(
      { lastError: '', timedOut: false, resultText: '{"status":"partial","progress":{"done":1,"total":3}}' },
    ).status).toBe('partial');
    const noOutput = decideBrainRunOutcomeStatus({ lastError: '', timedOut: false, resultText: '   ' });
    expect(noOutput.status).toBe('no_output');
    expect(noOutput.failure?.code).toBe('no_progress');
    const failed = decideBrainRunOutcomeStatus({ lastError: 'HTTP 402 insufficient credit', timedOut: false, resultText: '看起来完成了' });
    expect(failed.status).toBe('failed');
    expect(failed.failure?.code).toBe('insufficient_credit');
    const policy = decideBrainRunOutcomeStatus({ lastError: 'request rejected by content filter', timedOut: false, resultText: '' });
    expect(policy.failure?.code).toBe('policy_blocked');
    const timedOut = decideBrainRunOutcomeStatus({ lastError: '', timedOut: true, resultText: '' });
    expect(timedOut.status).toBe('timed_out');
    expect(timedOut.failure?.code).toBe('run_timeout');
    const notCredit = decideBrainRunOutcomeStatus({ lastError: 'timed out after 4021ms', timedOut: false, resultText: '' });
    expect(notCredit.status).toBe('failed');
    expect(notCredit.failure?.code).toBe('model_error');
  });

  it('classifyBrainFailure 与 Pi 的 catch 分类同形（402 词边界）', () => {
    expect(classifyBrainFailure('HTTP 402 insufficient credit', false)).toBe('insufficient_credit');
    expect(classifyBrainFailure('timed out after 4021ms', false)).toBeUndefined();
    expect(classifyBrainFailure('anything', true)).toBe('run_timeout');
    for (const code of ['run_timeout', 'insufficient_credit', 'policy_blocked', 'no_progress', 'model_error'] as const) {
      expect(DELEGATE_FAILURE_CODES).toContain(code);
    }
  });
});

// ============================================================
// 8. 内建读工具的路径围栏（Pi 加固围栏的 Claude 对应物；阻塞 1）
// ============================================================

describe('POO-535: 内建读工具的路径围栏（trim 形式拒绝＋verified 写回）', () => {
  const insideDir = mkdtempSync(join(tmpdir(), 'delegate-brain-fence-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'delegate-brain-outside-'));
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(insideDir, 'a.txt'), 'x');
  symlinkSync(outsideDir, join(insideDir, 'link-out'));

  afterAll(() => {
    rmSync(insideDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it('界内放行（verified 写回绝对路径）；空字节 / ~ 展开 / 界外 / 符号链接逃逸全部拒绝', () => {
    // macOS 的 mkdtemp 给 /var/... 而 realpath 是 /private/var/...——verified
    // 写回的是真实界下的绝对路径（校验串＝执行串）。
    const realInside = realpathSync(insideDir);
    const inside = verifyBrainPathForm('a.txt', insideDir);
    expect(inside.kind).toBe('ok');
    if (inside.kind === 'ok') expect(inside.verified).toBe(join(realInside, 'a.txt'));
    expect(verifyBrainPathForm(join(insideDir, 'a.txt'), insideDir).kind).toBe('ok');
    const nullByte = verifyBrainPathForm('a\0b', insideDir);
    expect(nullByte.kind).toBe('deny');
    if (nullByte.kind === 'deny') expect(nullByte.reason).toContain('DELEGATE_PATH_INVALID');
    const tilde = verifyBrainPathForm('~/x', insideDir);
    expect(tilde.kind).toBe('deny');
    if (tilde.kind === 'deny') expect(tilde.reason).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    const homeForm = verifyBrainPathForm('${HOME}/x', insideDir);
    expect(homeForm.kind).toBe('deny');
    const outside = verifyBrainPathForm(join(outsideDir, 'z.txt'), insideDir);
    expect(outside.kind).toBe('deny');
    if (outside.kind === 'deny') expect(outside.reason).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
    const symlink = verifyBrainPathForm('link-out', insideDir);
    expect(symlink.kind).toBe('deny');
    if (symlink.kind === 'deny') expect(symlink.reason).toContain('DELEGATE_PATH_SYMLINK_FORBIDDEN');
    // cwd 本身在 macOS 的符号链接目录（/var → /private/var）下，界内绝对
    // 路径不被误拒（normalizeAgainstRoot 先例的两种形式）。
    expect(verifyBrainPathForm(insideDir, insideDir).kind).toBe('ok');
  });

  it('阻塞 1：前导/尾随空白（空格/tab/换行，含「空白＋~」绕过形）一律拒绝', () => {
    for (const raw of [' ~/x', '\t~/x', '\n~/x', '~/x ', ' a.txt', 'a.txt ', '\ta.txt', '\na.txt', '  /etc/passwd']) {
      const verdict = verifyBrainPathForm(raw, insideDir);
      expect(verdict.kind).toBe('deny');
      if (verdict.kind === 'deny') {
        expect(verdict.reason).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
        expect(verdict.reason).toContain('whitespace');
      }
    }
  });

  it('guard 产出 updatedInput 写回（校验串＝执行串）；拒绝时给 deny；只护栏读工具', () => {
    // 相对路径 → 写回真实界下的绝对路径（Pi「校验后写回」同语义）。
    const realInside = realpathSync(insideDir);
    const allow = guardDelegateBrainReadPath('Read', { file_path: 'a.txt' }, insideDir);
    expect(allow.deny).toBeUndefined();
    expect(allow.updatedInput).toEqual({ file_path: join(realInside, 'a.txt') });
    // 空白形式 → deny。
    const denied = guardDelegateBrainReadPath('Read', { file_path: ' ~/x' }, insideDir);
    expect(denied.deny).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    expect(denied.updatedInput).toBeUndefined();
    // 围栏只护栏内建读工具；Grep 的 path 键同样覆盖。
    expect(guardDelegateBrainReadPath('Bash', { command: 'ls' }, insideDir)).toEqual({});
    expect(guardDelegateBrainReadPath('Grep', { path: ' ~/x' }, insideDir).deny).toContain('DELEGATE_PATH_FORM_FORBIDDEN');
    expect(guardDelegateBrainReadPath('Glob', { path: 'a.txt' }, insideDir).updatedInput).toBeDefined();
    // 已是真实界下的规范绝对路径 → 无需写回（/var 形式的绝对路径会被规范
    // 化为 /private/var 真实界路径，写回正是要消灭这种差异）。
    expect(guardDelegateBrainReadPath('Read', { file_path: join(realInside, 'a.txt') }, insideDir).updatedInput).toBeUndefined();
    expect(guardDelegateBrainReadPath('Read', { file_path: join(insideDir, 'a.txt') }, insideDir).updatedInput).toBeDefined();
  });

  it('阻塞（三轮）：Glob 绝对 pattern 拒绝（SDK 会把它拆成界外搜索根，path 管不住）', () => {
    const probe = guardDelegateBrainReadPath('Glob', { pattern: '/Users/*/.ssh/*', path: insideDir }, insideDir);
    expect(probe.deny).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
    expect(probe.deny).toContain('absolute');
    // 界内绝对 pattern 同样拒（基目录即搜索根，规则不看它落不落在界内）。
    expect(guardDelegateBrainReadPath('Glob', { pattern: join(insideDir, '*.txt') }, insideDir).deny).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
  });

  it('阻塞（三轮）：Glob pattern 含 .. 段拒绝；正常相对 pattern 放行', () => {
    const dotDot = guardDelegateBrainReadPath('Glob', { pattern: 'src/../../etc/*' }, insideDir);
    expect(dotDot.deny).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
    expect(dotDot.deny).toContain('..');
    // 正常相对 pattern（含 glob 语法）放行，path 参数照常走路径校验/写回。
    const ok = guardDelegateBrainReadPath('Glob', { pattern: '**/*.txt', path: '.' }, insideDir);
    expect(ok.deny).toBeUndefined();
    expect(ok.updatedInput).toBeDefined(); // path '.' 规范化为真实界绝对路径
    const noPath = guardDelegateBrainReadPath('Glob', { pattern: '*.txt' }, insideDir);
    expect(noPath.deny).toBeUndefined();
    expect(noPath.updatedInput).toBeUndefined(); // 无路径参数则不写回
    // Grep 的 pattern 是正则不是路径——绝对样式的正则不触发此规则。
    expect(guardDelegateBrainReadPath('Grep', { pattern: '/abs/regex/', path: '.' }, insideDir).deny).toBeUndefined();
  });
});

// ============================================================
// POO-609（C2）— 工具面按清单装配（request.tools 驱动）
// ============================================================

/**
 * 三档匿名派发的整份 systemPrompt 金样（改前录制——与 server-core 的
 * delegate-coordinator-brain-prompt-golden.test.ts 同源的独立手抄；本通道
 * 只透传 request.systemPrompt，不替换声明句——派发方裁决：声明句与通道
 * 无关）。
 */
const GOLDEN_READ_PROMPT = [
  'You are a one-shot research sub-brain working on a single delegated item.',
  'You may ONLY use the read-only tools you were given (read files, search, list directories, read connected data sources).',
  'You cannot create sessions, automations, subscriptions, or ask the user questions.',
].join('\n');
const GOLDEN_WRITE_PROMPT = [
  'You are a one-shot research sub-brain working on a single delegated item.',
  'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, and edit/write files). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.',
  'You cannot create sessions, automations, subscriptions, or ask the user questions.',
].join('\n');
const GOLDEN_BASH_PROMPT = [
  'You are a one-shot research sub-brain working on a single delegated item.',
  'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, edit/write files, and shell commands). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network.',
  'You cannot create sessions, automations, subscriptions, or ask the user questions.',
].join('\n');

/** delegate_brain SDK MCP 服务器上的已注册代理工具（接缝：复核修订第 9 条）。 */
interface DelegateBrainServer {
  instance?: { _registeredTools?: Record<string, { handler?: (args: unknown, extra: unknown) => Promise<unknown> }> };
}

/** PreToolUse 钩子注册形状（测试取钩子入口用）。 */
interface CapturedPreToolUseHooks {
  PreToolUse: Array<{ matcher: string; hooks: Array<(i: unknown) => Promise<unknown> | unknown> }>;
}

describe('POO-609 C2: 授予面按 request.tools 清单装配', () => {
  const runWithTools = async (tools: readonly string[] | undefined, capability?: string): Promise<Record<string, unknown>> => {
    const agent = makeAgent();
    let captured: Record<string, unknown> | null = null;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      captured = options;
      return (async function* () {
        yield { type: 'result', subtype: 'success' };
      })();
    };
    await agent.sendDelegateRun(runRequest({
      request: {
        ...(capability !== undefined ? { capability } : {}),
        ...(tools !== undefined ? { tools } : {}),
      },
    }));
    return captured!;
  };

  it('SA-C2-04：具名「只读加命令」→ 恰 Read,Grep,Glob,Bash；无幻影名 LS；排除名单让位 Bash、仍拒 Edit/Write；围栏 matcher 恰为已授予减 Bash', async () => {
    const options = await runWithTools(['read', 'grep', 'find', 'ls', 'bash']);
    expect(options.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash']);
    expect((options.tools as string[])).not.toContain('LS');
    const disallowed = options.disallowedTools as string[];
    expect(disallowed).not.toContain('Bash');
    expect(disallowed).toContain('Edit');
    expect(disallowed).toContain('Write');
    expect(disallowed).toContain('Task');
    // bash 已授予 → 文件围栏钩子（已授予减 Bash）＋ Bash 权限面钩子两个都在。
    const hooks = (options.hooks as { PreToolUse: Array<{ matcher: string }> }).PreToolUse;
    expect(hooks).toHaveLength(2);
    expect(hooks[0]!.matcher).toBe('Read|Grep|Glob');
    expect(hooks[1]!.matcher).toBe('Bash');
  });

  it('SA-C2-02：[bash] → 恰 Bash；无文件围栏钩子（空 matcher 不注册）；Bash 权限面钩子在', async () => {
    const options = await runWithTools(['bash']);
    expect(options.tools).toEqual(['Bash']);
    const hooks = (options.hooks as { PreToolUse: Array<{ matcher: string }> }).PreToolUse;
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.matcher).toBe('Bash');
    // 排除名单：Edit/Write 与网络面仍拒（读工具本不在排除名单——结构性
    // 排除靠显式 tools 数组），Bash 让位。
    const disallowed = options.disallowedTools as string[];
    expect(disallowed).toContain('Edit');
    expect(disallowed).toContain('Write');
    expect(disallowed).not.toContain('Bash');
    expect(disallowed).toContain('WebFetch');
  });

  it('SA-C2-02：[edit] → 恰 Edit；围栏 matcher 恰为 Edit；无 Bash 权限面钩子；界外 Edit 照拒（护栏判定按授予清单）', async () => {
    const agent = makeAgent();
    agent.currentTurnSpawnCwd = tmpdir(); // 围栏界 = 真实存在的临时目录
    let captured: Record<string, unknown> | null = null;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      captured = options;
      return (async function* () {
        const hook = ((options.hooks as CapturedPreToolUseHooks).PreToolUse[0]!.hooks[0]!) as (i: unknown) => Promise<unknown>;
        // 界外路径：Edit 在授予清单里 → 护栏拒（审查 R5——判定不看档位，
        // 缺省 capability 归一为 read 也照样拦）。
        const deny = await hook({
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: { file_path: '/etc/passwd' },
        }) as Record<string, unknown>;
        expect(JSON.stringify(deny)).toContain('DELEGATE_PATH_OUTSIDE_BOUNDARY');
        // 界内相对路径：放行并写回校验后的绝对路径（校验串＝执行串）。
        const allow = await hook({
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: { file_path: 'a.txt' },
        }) as Record<string, unknown>;
        const output = allow.hookSpecificOutput as { updatedInput?: { file_path?: string } } | undefined;
        expect(output?.updatedInput?.file_path).toBe(join(realpathSync(tmpdir()), 'a.txt'));
        // 未授予的 Read（不在 matcher，也不在护栏集合）：即使伪造调用也放行
        // （工具结构性不存在）。
        const notGranted = await hook({
          hook_event_name: 'PreToolUse',
          tool_name: 'Read',
          tool_input: { file_path: '/etc/passwd' },
        }) as Record<string, unknown>;
        expect(notGranted).toEqual({ continue: true });
        yield { type: 'result', subtype: 'success' };
      })();
    };
    await agent.sendDelegateRun(runRequest({ request: { tools: ['edit'] } }));
    expect(captured!.tools).toEqual(['Edit']);
    const hooks = (captured!.hooks as { PreToolUse: Array<{ matcher: string }> }).PreToolUse;
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.matcher).toBe('Edit');
  });

  it('SA-C2-06：被剥空的清单（受限模式 [bash]→[]）→ tools 空数组且整个省略 hooks', async () => {
    const options = await runWithTools([]);
    expect(options.tools).toEqual([]);
    expect(options.hooks).toBeUndefined();
    // 排除名单回到全量基线（无让位）。
    expect(options.disallowedTools).toEqual([...DELEGATE_BRAIN_DISALLOWED_TOOLS]);
  });

  it('SA-C2-09：缺省 tools 按档位展开（旧主进程配新通道照旧）', async () => {
    const readOptions = await runWithTools(undefined, 'read');
    expect(readOptions.tools).toEqual(['Read', 'Grep', 'Glob']);
    const bashOptions = await runWithTools(undefined, 'bash');
    expect((bashOptions.tools as string[]).sort()).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write']);
  });

  it('SA-C2-08：两个 PreToolUse 钩子入口按尝试计数（Bash 灾难拒绝也计一）', async () => {
    const agent = makeAgent();
    // 计数发生在 run 返回之前——钩子必须在 query 生成器内调用（钩子注册
    // 表随 options 生成，返回后调用不再改变已构造的交回对象）。
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      return (async function* () {
        const hook = ((options.hooks as CapturedPreToolUseHooks).PreToolUse[0]!.hooks[0]!) as (i: unknown) => Promise<unknown>;
        const mkInput = (command: string) => ({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command },
        });
        await hook(mkInput(`rm -rf ${homedir()}`)); // 灾难拒绝（计一）
        await hook(mkInput('echo delegated-ok'));   // 放行（计二）
        yield { type: 'result', subtype: 'success' };
      })();
    };
    const outcome = await agent.sendDelegateRun(runRequest({ request: { capability: 'bash', tools: ['bash'] } }));
    expect(outcome.toolCalls).toEqual({ bash: 2 });
  });

  it('SA-C2-08：proxy 在代执行入口计数（经 delegate_brain 服务器的真实 handler）', async () => {
    const agent = makeAgent();
    agent.allowProjectContext = true;
    agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
      return (async function* () {
        // 取 delegate_brain 服务器上真实注册的代理工具 handler（复核修订
        // 第 9 条的接缝：server.instance._registeredTools[name]），在 run
        // 返回前调用一次——代执行入口的计数包装生效。
        const servers = options.mcpServers as Record<string, DelegateBrainServer>;
        const registered = servers.delegate_brain!.instance!._registeredTools!;
        const proxyEntry = registered[`${DELEGATE_PROXY_TOOL_PREFIX}project_context_search`];
        expect(proxyEntry).toBeDefined();
        await proxyEntry!.handler!({ query: 'x' }, {});
        yield { type: 'result', subtype: 'success' };
      })();
    };
    const outcome = await agent.sendDelegateRun(runRequest({ request: { capability: 'read', tools: ['read', 'grep', 'find', 'ls'] } }));
    expect(outcome.toolCalls).toEqual({ proxy: 1 });
  });

  it('SA-C2-03：匿名三档的 systemPrompt 与改前逐字节相等（通道只透传，不替换声明句）', async () => {
    const runWithPrompt = async (systemPrompt: string, capability: string): Promise<Record<string, unknown>> => {
      const agent = makeAgent();
      let captured: Record<string, unknown> | null = null;
      agent.delegateBrainQuery = (_prompt: string, options: Record<string, unknown>) => {
        captured = options;
        return (async function* () {
          yield { type: 'result', subtype: 'success' };
        })();
      };
      await agent.sendDelegateRun(runRequest({ request: { systemPrompt, capability } }));
      return captured!;
    };
    const read = await runWithPrompt(GOLDEN_READ_PROMPT, 'read');
    expect(read.systemPrompt).toBe(GOLDEN_READ_PROMPT);
    const write = await runWithPrompt(GOLDEN_WRITE_PROMPT, 'write');
    expect(write.systemPrompt).toBe(GOLDEN_WRITE_PROMPT);
    const bash = await runWithPrompt(GOLDEN_BASH_PROMPT, 'bash');
    expect(bash.systemPrompt).toBe(GOLDEN_BASH_PROMPT);
  });
});
