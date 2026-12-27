/**
 * POO-560 脑库卡 E — 主进程接线（brain-library-service）测试
 *
 * 覆盖派发卡测试清单：
 * - scope fail-closed 写：缺 accountId / productSpaceId 不写（目录只含
 *   内置——resolver 返回空、目录 undefined）；开关关不写；项目会话写项目
 *   层、非项目写个人层（POLO_AI_CONFIG_DIR 临时目录 + 临时工作区根）。
 * - 往返同源：会话写入（workspaceId = managed.workspace.id 口径）后用同
 *   一 scope 三元组经 store / resolver 读到（卡 E 头号风险「scope 键两头
 *   不同源」的闭合测试）。
 * - 目录：沉淀后 buildSubAgentCatalogForTurn 带 <sub_agents> 且含沉淀名
 *   （可解析名——catalog 印名与协调器解析同名的跨卡契约由卡 D 测试钉）；
 *   无沉淀时 undefined（chatOptions 不带键，字节与改前相同）。
 * - resolver 活读的排序/去重面：项目层在前、个人层在后、按名去重。
 * - observeDelegateRun 幂等：同一 delegateId 喂两次只计一次（含迟到
 *   correction 关联行同 id 被挡）；不同 id 正常累计到触发。
 * - E 审查收口（P2-1）：projectId 非法形状视为无项目层（回落个人层）——
 *   回合 prep 不失败（目录 undefined）、结算照常沉淀个人层、不再每候选落
 *   save_failed diag；目录整体 try/catch（坏 workspaceRoot 形状 →
 *   undefined 不抛）。
 * - E 审查收口（P2-2/P3）+ F 审查收口（P3）：diag 脱路径（save_failed 的
 *   errorSummary 是固定机器词，message 一概不透传——store 写侧校验消息内
 *   嵌条目名；delete/observe 走 pathless，含路径 → '[omitted]'）、观察者
 *   自身异常落 observe_failed 一条（不抛进结算路径）。
 *
 * 「钩子位置与真实日志行投影」（SessionManager appendLog 钩子喂
 * observeDelegateSettlement、真实 completeRun(completed) 触发沉淀 → 下一次
 * dispatch 命中）在 delegate-coordinator-agent.test.ts 的端到端用例覆盖
 * （真协调器 + 夹具 appendLog 接钩子）。管理面 RPC 在卡 F。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import {
  disableDiagLog,
  enableDiagLog,
  onDiagEvent,
  resetDiagCoalesceStateForTests,
} from '@polo-ai/shared/diagnostics/diag-log';

/**
 * 环境闭包（同 brain-library-store.test.ts 纪律）：store 按**调用时**的
 * POLO_AI_CONFIG_DIR 解析个人层目录；泳道 sweep 以 --isolate 逐文件进程
 * 执行，模块顶部的 env 突变不跨文件串味。
 */
const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-brain-library-service-'));
const sandboxWorkspaceRoot = mkdtempSync(join(tmpdir(), 'polo-brain-library-service-ws-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;

const {
  buildSubAgentCatalogForTurn,
  createBrainLibraryAgentsResolver,
  deriveTrustedBrainLibraryScope,
  observeDelegateSettlement,
  resetBrainLibraryServiceForTests,
} = await import('../brain-library-service.ts');
const { listAgents, personalLibraryFilePath, projectLibraryFilePath } = await import('@polo-ai/shared/agent/delegate/library/store.ts');

const ACCOUNT = 'acc-e-1';
const SPACE = 'ps-e-1';
const PRJ_ID = 'prj_223e4567-e89b-12d3-a456-426614174000';

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  rmSync(sandboxConfigDir, { recursive: true, force: true });
  rmSync(sandboxWorkspaceRoot, { recursive: true, force: true });
});

beforeEach(() => {
  resetBrainLibraryServiceForTests();
});

/**
 * 每用例独立的 scope：沙箱目录在文件级只建一次，而 store 文件按 scope 三
 * 元组哈希落盘、跨用例持久（服务注册表 reset 不清盘上数据）——每用例拿
 * 新 workspaceId / projectId，读写互不串味。
 */
let scopeSeq = 0;
function freshWorkspaceId(): string {
  return `ws-e-${++scopeSeq}`;
}
function freshProjectId(): string {
  const hex = (++scopeSeq).toString(16).padStart(8, '0');
  return `prj_${hex}-e89b-12d3-a456-426614174000`;
}

/** 会话 scope 输入（个人层；项目会话补 projectId + workspaceRoot）。 */
function sessionInput(overrides: Record<string, unknown> = {}) {
  return {
    accountId: ACCOUNT,
    productSpaceId: SPACE,
    workspaceId: freshWorkspaceId(),
    workspaceRoot: sandboxWorkspaceRoot,
    ...overrides,
  };
}

const DEPOSIT_ON = () => true;
const DEPOSIT_OFF = () => false;

/** 一条可计数的 delegate 终态记录（completed、无 agent、带 turnId）。 */
function completedEntry(overrides: Record<string, unknown> = {}): DelegateLogEntry {
  return {
    v: 1,
    delegateId: 'd-1',
    sessionId: 'sess-e-1',
    turnId: 'turn-e-1',
    kind: 'delegate',
    title: '核对引用',
    taskSummary: 'check citations',
    tierRequested: 'runner',
    tierResolved: 'runner',
    upgrade: false,
    capability: 'read',
    status: 'completed',
    startedAt: 1_700_000_000_000,
    durationMs: 100,
    ...overrides,
  } as DelegateLogEntry;
}

/** batchMinCompleted=1：第一件 completed 即触发 batch 沉淀（其余门槛取默认）。 */
const TRIGGER_NOW = { batchMinCompleted: 1 };

describe('可信 scope 推导（fail-closed）', () => {
  it('缺 accountId / productSpaceId → null；缺 workspaceId → null', () => {
    expect(deriveTrustedBrainLibraryScope(sessionInput({ accountId: undefined }))).toBeNull();
    expect(deriveTrustedBrainLibraryScope(sessionInput({ accountId: '' }))).toBeNull();
    expect(deriveTrustedBrainLibraryScope(sessionInput({ productSpaceId: null }))).toBeNull();
    expect(deriveTrustedBrainLibraryScope(sessionInput({ workspaceId: '' }))).toBeNull();
    // 非项目会话 → 个人层戳（不带 projectId）。
    const input = sessionInput();
    const personal = deriveTrustedBrainLibraryScope(input);
    expect(personal?.layer).toBe('personal');
    expect(personal?.scope).toEqual({ accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId });
    // 项目会话 → 项目层戳（带 projectId）。
    const project = deriveTrustedBrainLibraryScope(sessionInput({ projectId: PRJ_ID }));
    expect(project?.layer).toBe('project');
    expect(project?.scope.projectId).toBe(PRJ_ID);
  });
});

describe('scope fail-closed 写', () => {
  it('缺 accountId 不写（个人层与项目层文件都不存在）', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    observeDelegateSettlement({
      ...input,
      accountId: undefined,
      projectId: PRJ_ID,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(existsSync(personalLibraryFilePath(personalScope))).toBe(false);
    expect(listAgents('personal', personalScope)).toEqual([]);
    expect(existsSync(projectLibraryFilePath(sandboxWorkspaceRoot, PRJ_ID))).toBe(false);
  });

  it('缺 productSpaceId 不写', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    observeDelegateSettlement({
      ...input,
      productSpaceId: '',
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(existsSync(personalLibraryFilePath(personalScope))).toBe(false);
  });

  it('开关关不写（deposit !== true：静默，连引擎都不喂）', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_OFF,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(existsSync(personalLibraryFilePath(personalScope))).toBe(false);
    expect(existsSync(projectLibraryFilePath(sandboxWorkspaceRoot, freshProjectId()))).toBe(false);
  });

  it('项目会话（projectId）写项目层文件', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    const projectId = freshProjectId();
    observeDelegateSettlement({
      ...input,
      projectId,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(existsSync(projectLibraryFilePath(sandboxWorkspaceRoot, projectId))).toBe(true);
    // 非项目会话的个人层文件不因项目会话而创建。
    expect(existsSync(personalLibraryFilePath(personalScope))).toBe(false);
    const raw = JSON.parse(readFileSync(projectLibraryFilePath(sandboxWorkspaceRoot, projectId), 'utf8')) as { layer: string; scope: Record<string, unknown> };
    expect(raw.layer).toBe('project');
    expect(raw.scope.projectId).toBe(projectId);
  });

  it('非项目会话写个人层文件（戳不带 projectId）', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    const projectId = freshProjectId();
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(existsSync(personalLibraryFilePath(personalScope))).toBe(true);
    expect(existsSync(projectLibraryFilePath(sandboxWorkspaceRoot, projectId))).toBe(false);
    const raw = JSON.parse(readFileSync(personalLibraryFilePath(personalScope), 'utf8')) as { layer: string; scope: Record<string, unknown> };
    expect(raw.layer).toBe('personal');
    expect(raw.scope.projectId).toBeUndefined();
  });
});

describe('往返同源（会话写 → 同 scopeKey 读）', () => {
  it('observe 写入后 store/resolver 用同一三元组读到同一沉淀条目', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    // store 侧：同一 (accountId, productSpaceId, workspaceId) 读到。
    const stored = listAgents('personal', personalScope);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.name).toBe('核对引用');
    expect(stored[0]!.capability).toBe('read');
    expect(stored[0]!.tier).toBe('runner');
    expect(stored[0]!.layer).toBe('personal');
    // resolver 侧（活的读闭包，同会话 scope）读到同一条。
    const resolver = createBrainLibraryAgentsResolver({ ...input, depositEnabled: DEPOSIT_ON });
    const listed = resolver();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(stored[0]!.id);
  });

  it('resolver 排序与去重：项目层在前、个人层在后、同名只留首个', () => {
    const projectId = freshProjectId();
    const projectInput = sessionInput({ projectId });
    const personalWs = freshWorkspaceId();
    const personalInput = sessionInput({ workspaceId: personalWs });
    // 项目层与非项目会话各沉淀一条同名条目（分属两层文件）。
    observeDelegateSettlement({
      ...projectInput,
      entry: completedEntry({ title: '整理纪要' }),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    observeDelegateSettlement({
      ...personalInput,
      entry: completedEntry({ title: '整理纪要', delegateId: 'd-2', turnId: 'turn-e-2', sessionId: 'sess-e-2' }),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    const resolver = createBrainLibraryAgentsResolver({ ...projectInput, depositEnabled: DEPOSIT_ON });
    const listed = resolver();
    expect(listed).toHaveLength(1); // 同名去重：项目层遮个人层
    expect(listed[0]!.layer).toBe('project');
    // 个人层条目仍在自己的文件里（去重只影响 resolver 视图，不删数据）。
    expect(listAgents('personal', { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: personalWs })).toHaveLength(1);
  });
});

describe('每回合目录（ChatOptions.subAgentCatalog）', () => {
  it('沉淀后目录带 <sub_agents> 且含沉淀名与能力徽标', () => {
    const input = sessionInput();
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    const catalog = buildSubAgentCatalogForTurn({ ...input, depositEnabled: DEPOSIT_ON });
    expect(catalog).toBeDefined();
    expect(catalog!).toContain('<sub_agents>');
    expect(catalog!).toContain('</sub_agents>');
    expect(catalog!).toContain('核对引用');
    expect(catalog!).toContain('read-only');
  });

  it('无沉淀时目录 undefined（chatOptions 不带键，字节与改前相同）', () => {
    const input = sessionInput();
    expect(buildSubAgentCatalogForTurn({ ...input, depositEnabled: DEPOSIT_ON })).toBeUndefined();
  });

  it('开关关 / 无可信 scope：目录 undefined（resolver 空数组）', () => {
    const input = sessionInput();
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(buildSubAgentCatalogForTurn({ ...input, depositEnabled: DEPOSIT_OFF })).toBeUndefined();
    expect(buildSubAgentCatalogForTurn({ ...input, accountId: undefined, depositEnabled: DEPOSIT_ON })).toBeUndefined();
    expect(createBrainLibraryAgentsResolver({ ...input, accountId: undefined, depositEnabled: DEPOSIT_ON })()).toEqual([]);
    expect(createBrainLibraryAgentsResolver({ ...input, depositEnabled: DEPOSIT_OFF })()).toEqual([]);
  });
});

describe('observeDelegateRun 幂等（结算观察喂引擎）', () => {
  it('同一 delegateId 喂两次只计一次：不到门槛不沉淀；第二个不同 id 达到门槛', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    const base = { ...input, depositEnabled: DEPOSIT_ON, engineParamsOverrides: { batchMinCompleted: 2 } };
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'dup-1' }) });
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'dup-1' }) }); // 同 id 重喂
    expect(listAgents('personal', personalScope)).toHaveLength(0);
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'dup-2' }) });
    const stored = listAgents('personal', personalScope);
    expect(stored).toHaveLength(1); // 只沉淀一条
    const evidence = stored[0]!.evidence!;
    expect(evidence.trigger).toBe('batch');
    expect(evidence.completedCount).toBe(2); // dup-1 只计一次
    expect(evidence.sampleDelegateIds).toEqual(['dup-2', 'dup-1']);
  });

  it('迟到 correction 关联行（同 id）不计数也不重喂', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    const base = { ...input, depositEnabled: DEPOSIT_ON, engineParamsOverrides: TRIGGER_NOW };
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'corr-1' }) });
    const before = listAgents('personal', personalScope);
    expect(before).toHaveLength(1);
    // 同 id 的 correction 行（终审 4 的迟到用量修正记录）——Set 挡住，不重喂。
    observeDelegateSettlement({
      ...base,
      entry: completedEntry({ delegateId: 'corr-1', correction: true, usage: { totalTokens: 99 } }),
    });
    const after = listAgents('personal', personalScope);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before[0]!.id);
  });

  it('不可计数态不沉淀不落盘：kind 非 delegate / status 非 completed / 带 agent 引用', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    const base = { ...input, depositEnabled: DEPOSIT_ON, engineParamsOverrides: TRIGGER_NOW };
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'nc-1', kind: 'pre_deliver_check' }) });
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'nc-2', status: 'failed' }) });
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'nc-3', status: 'cancelled' }) });
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'nc-4', agent: '探查' }) }); // 引用 run 不计
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'nc-5', title: '12345' }) }); // 全数字不可分桶
    expect(listAgents('personal', personalScope)).toHaveLength(0);
  });

  it('跨会话触发：不同 sessionId 的 completed 累计（同键状态跨会话共享）', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    observeDelegateSettlement({
      ...input,
      entry: completedEntry({ delegateId: 'r-1', turnId: undefined, sessionId: 'sess-a' }),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: { batchMinCompleted: 99, repeatMinSessions: 2, repeatMinCompleted: 2, windowDays: 30 },
    });
    expect(listAgents('personal', personalScope)).toHaveLength(0);
    // 第二个会话（同 scope 三元组）的第二件 completed → repeat 触发。
    observeDelegateSettlement({
      ...input,
      entry: completedEntry({ delegateId: 'r-2', turnId: undefined, sessionId: 'sess-b' }),
      depositEnabled: DEPOSIT_ON,
    }); // 状态已存在：overrides 只在首次创建生效——沿用上面的收紧参数
    const stored = listAgents('personal', personalScope);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.evidence!.trigger).toBe('repeat');
    expect(stored[0]!.evidence!.sessionCount).toBe(2);
  });
});

// ============================================================
// F 审查收口（P2-5）：引擎状态闲置淘汰线 31 天（大于 30 天观察窗）——
// 旧值 24h 会把「隔天用一次」用户的 repeat 触发器掐灭（每次喂入间隔
// ~24h，状态刚攒下跨会话累计就在下次喂入前被淘汰清零）。
// ============================================================

describe('引擎状态闲置淘汰（F 审查收口 P2-5）', () => {
  /**
   * 行为观测（不摸内部 Map）：feed1 用 overrides { batchMinCompleted: 2 }
   * 建状态（计 1 件、不到门槛、不沉淀）；跳时钟后 feed2 **不带** overrides
   * ——状态还在 → 沿用门槛 2，第 2 件即 batch 沉淀；状态被淘汰 → 按默认
   * 参数（batchMinCompleted=5）新建，2 < 5 不沉淀。沉淀与否即淘汰与否的
   * 判据。同一用例体只换跳钟幅度，结果相反。
   */
  function feedTwiceAcrossIdleGap(idleGapMs: number): number {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    observeDelegateSettlement({
      ...input,
      entry: completedEntry({ delegateId: `ev-${idleGapMs}-1` }),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: { batchMinCompleted: 2 },
    });
    expect(listAgents('personal', personalScope)).toHaveLength(0);
    const realNow = Date.now();
    try {
      setSystemTime(realNow + idleGapMs);
      observeDelegateSettlement({
        ...input,
        entry: completedEntry({ delegateId: `ev-${idleGapMs}-2` }),
        depositEnabled: DEPOSIT_ON, // 不带 overrides：沿用已存在的状态参数
      });
      return listAgents('personal', personalScope).length;
    } finally {
      setSystemTime(); // 恢复真实时钟，不串味同进程的其他用例
    }
  }

  it('闲置 25h 不淘汰（< 31 天淘汰线）：状态沿用，batch 门槛 2 照常命中', () => {
    // 修复前（24h 线）：25h 闲置即淘汰 → feed2 按默认门槛 5 新建 → 0 条，
    // 本用例红。
    expect(feedTwiceAcrossIdleGap(25 * 60 * 60 * 1000)).toBe(1);
  });

  it('闲置 32 天淘汰（≥ 31 天淘汰线）：默认参数新建，不到门槛不沉淀', () => {
    // 32 天 > 30 天观察窗：淘汰只丢窗口内已全部出窗的陈旧累计（内存保护
    // 且不丢窗口内证据）。
    expect(feedTwiceAcrossIdleGap(32 * 24 * 60 * 60 * 1000)).toBe(0);
  });
});

// ============================================================
// E 审查收口（P2-1 / P2-2 / P3）：projectId 形状校验、目录兜异常、
// diag 脱路径与 observe_failed、Set 只记可计数行
// ============================================================

describe('E 审查收口：projectId 形状校验与 diag 姿态', () => {
  let diagRecords: Array<Record<string, unknown>>;
  let offDiag: (() => void) | undefined;

  beforeAll(() => {
    // diag 写入器默认 inert；这里在沙箱目录开启并用 onDiagEvent 捕获
    // （afterAll 关掉，同进程的其他文件回到默认关态）。
    enableDiagLog({ filePath: join(sandboxConfigDir, 'logs', 'diag.log') });
  });

  afterAll(() => {
    disableDiagLog();
  });

  beforeEach(() => {
    resetDiagCoalesceStateForTests();
    diagRecords = [];
    offDiag = onDiagEvent(record => diagRecords.push(record as unknown as Record<string, unknown>));
  });

  function brainWrites(): Array<Record<string, unknown>> {
    return diagRecords.filter(record => record.event === 'brain_library_write');
  }

  afterEach(() => {
    offDiag?.();
  });

  it('P2-1：projectId 非法形状视为无项目层（回落个人层）——prep 不失败、结算不落 save_failed', () => {
    const badProjectId = '../../etc/passwd';
    const input = sessionInput({ projectId: badProjectId });
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    // 可信 scope：项目层不成立，回落个人层（戳不带 projectId）。
    const trusted = deriveTrustedBrainLibraryScope(input);
    expect(trusted?.layer).toBe('personal');
    expect(trusted?.scope).toEqual({ accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId });
    // 回合 prep 不失败（无沉淀 → undefined，不抛 store 的路径守卫错）。
    expect(buildSubAgentCatalogForTurn({ ...input, depositEnabled: DEPOSIT_ON })).toBeUndefined();
    // 结算照常沉淀个人层；项目层文件不存在；diag 无 save_failed（修复前
    // store 路径守卫会对每个候选抛错 → 每候选一条 save_failed）。
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(listAgents('personal', personalScope)).toHaveLength(1);
    // 沉淀后回合 prep 照常经个人层出目录（非法 projectId 不挡读路径）。
    expect(buildSubAgentCatalogForTurn({ ...input, depositEnabled: DEPOSIT_ON })).toContain('核对引用');
    expect(brainWrites()).toEqual([]);
  });

  it('P2-1：目录整体 try/catch——坏 workspaceRoot 形状降级 undefined，不抛进回合 prep', () => {
    const projectId = freshProjectId();
    const input = sessionInput({ projectId });
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    // 合法 root：目录正常产出。
    const catalog = buildSubAgentCatalogForTurn({ ...input, depositEnabled: DEPOSIT_ON });
    expect(catalog).toContain('<sub_agents>');
    // 坏形状 root：项目层读在 store 抛错 → 目录降级 undefined（不抛）。
    expect(buildSubAgentCatalogForTurn({
      ...input,
      workspaceRoot: 123 as unknown as string,
      depositEnabled: DEPOSIT_ON,
    })).toBeUndefined();
    expect(brainWrites()).toEqual([]); // 展示面降级不是写失败
  });

  it('P2-2/P3：diag 脱路径——save_failed 的 errorSummary 是固定机器词，message（含路径与条目名）一概不透传', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    // 预置一个不可用档（v=2）：saveDeposit 锁内抛错，message 带完整文件
    // 路径（个人层是哈希名，项目层会带用户自取的文件夹名——都不得上传）。
    const filePath = personalLibraryFilePath(personalScope);
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, JSON.stringify({
      v: 2, layer: 'personal', scope: personalScope, revision: 0, updatedAt: 0, agents: [], dismissed: [],
    }));
    observeDelegateSettlement({
      ...input,
      entry: completedEntry(),
      depositEnabled: DEPOSIT_ON,
      engineParamsOverrides: TRIGGER_NOW,
    });
    const failures = brainWrites().filter(record => record.outcome === 'save_failed');
    expect(failures).toHaveLength(1);
    // F 审查收口（P3）：save_failed 的 message 一概不透传（旧值 '[omitted]'
    // 只挡含路径分隔符的 message——store 写侧校验消息内嵌条目名，无分隔符
    // 时会被原样放过），改用固定机器词 + errno/syscall（普通 Error 无
    // errno/syscall → 纯机器词）。
    expect(failures[0]!.errorSummary).toBe('save_failed');
  });

  it('P3：观察者自身异常落 observe_failed 一条 diag，不抛进结算路径', () => {
    const input = sessionInput();
    expect(() => observeDelegateSettlement({
      ...input,
      entry: null as unknown as DelegateLogEntry,
      depositEnabled: DEPOSIT_ON,
    })).not.toThrow();
    const observeFailures = brainWrites().filter(record => record.outcome === 'observe_failed');
    expect(observeFailures).toHaveLength(1);
    // 没到写路径：无 save_failed。
    expect(brainWrites().some(record => record.outcome === 'save_failed')).toBe(false);
  });

  it('P3：不计数行不占 Set——同 id 的后续可计数行照常喂引擎', () => {
    const input = sessionInput();
    const personalScope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: input.workspaceId };
    const base = { ...input, depositEnabled: DEPOSIT_ON, engineParamsOverrides: TRIGGER_NOW };
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'p3-set-1', status: 'failed' }) });
    expect(listAgents('personal', personalScope)).toHaveLength(0);
    // 同 id 的 completed 行照常计数沉淀（failed 行本来计不进证据，不该占
    // Set——内存保护：Set 只随可计数行增长）。
    observeDelegateSettlement({ ...base, entry: completedEntry({ delegateId: 'p3-set-1' }) });
    expect(listAgents('personal', personalScope)).toHaveLength(1);
  });
});
