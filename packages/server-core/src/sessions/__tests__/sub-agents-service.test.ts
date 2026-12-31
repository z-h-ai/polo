/**
 * POO-610（C3）— 子智能体接线服务测试（brain-library-service 的 C3 新面）
 *
 * 覆盖（场景号按卡面：SA-C3-01/02、06 三态、07 undefined、08 只读、
 * 09 遮蔽、10 活读）：
 * - resolver = 生效官方在前（未配置→内置兜底两条；下发 N 条→N 条；下发全
 *   非法→兜底两条）＋未被遮蔽的启用自建在后；沉淀条目（source 'deposit'）
 *   不进（deposit=true 且有自动条目也不进）；停用自建不进（SA-C3-01/02）；
 * - 目录 buildSubAgentCatalogForTurn：只装启用的自建条目；官方清单三种状
 *   态下目录字节完全相同（官方不进目录——SA-C3-06 的目录半边）；无自建＋
 *   普通模式 → undefined（回合消息与改前逐字节相同——SA-C3-07）；计划/
 *   询问模式 → 尾块恰为信封＋只读行（SA-C3-08 只读尾块）；
 * - 同名遮蔽：官方条目遮自建同名（不进 resolver、也不进目录——R1 目录侧
 *   与 resolver 共用一把过滤）；官方清单撤掉后自建恢复；改名恢复同义
 *   （SA-C3-09）；
 * - 活读：会话中新增/停用自建，下一次解析即按新状态（SA-C3-10 服务半边；
 *   协调器半边与「不重建」静态守卫在 delegate-coordinator-agent.test.ts 与
 *   admin.test.ts）；
 * - 写侧保留名动态传参（C4 移交①，SA-C3-09 遮蔽的写入半边）：下发清单含
 *   「定方案」时，沉淀候选同名 → 拒入库（无条目、无 diag）；未下发时可入库；
 * - 目录意外降级：整体 try/catch（意外抛错 → undefined，不打断回合 prep；
 *   用例在 brain-library-service.test.ts）。
 *
 * 每个写用例结束断言自建存储路径在沙箱临时目录内（r2 ③ C3 测试写法）。
 * 环境闭包（同 brain-library-service.test.ts 纪律）：POLO_AI_CONFIG_DIR 在
 * 动态 import 之前指到一次性目录；泳道 sweep 以 --isolate 逐文件进程执行。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DelegateLogEntry } from '@polo-ai/shared/agent/delegate/log';
import {
  disableDiagLog,
  enableDiagLog,
  onDiagEvent,
  resetDiagCoalesceStateForTests,
} from '@polo-ai/shared/diagnostics/diag-log';

const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-sub-agents-service-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;

const { buildSubAgentCatalogForTurn, createBrainLibraryAgentsResolver, observeDelegateSettlement, resetBrainLibraryServiceForTests } = await import('../brain-library-service.ts');
const {
  deleteUserSubAgent,
  getUserSubAgentsStorePath,
  listUserSubAgents,
  resetUserSubAgentStoreForTests,
  saveUserSubAgent,
  setUserSubAgentEnabled,
} = await import('@polo-ai/shared/agent/delegate/library/user-store.ts');
type SaveUserSubAgentInput = import('@polo-ai/shared/agent/delegate/library/user-store.ts').SaveUserSubAgentInput;
const { getOfficialSubAgentsCachePath, resetOfficialSubAgentsCacheForTests, writeOfficialSubAgentsCache } = await import('@polo-ai/shared/admin/official-sub-agents-cache.ts');
const { listAgents, personalLibraryFilePath } = await import('@polo-ai/shared/agent/delegate/library/store.ts');
type OfficialSubAgentEntry = import('@polo-ai/shared/admin/official-sub-agents').OfficialSubAgentEntry;

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  resetUserSubAgentStoreForTests();
  resetOfficialSubAgentsCacheForTests();
  rmSync(sandboxConfigDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetBrainLibraryServiceForTests();
  resetUserSubAgentStoreForTests();
  resetOfficialSubAgentsCacheForTests();
  try {
    rmSync(getUserSubAgentsStorePath(), { force: true });
  } catch {}
  try {
    rmSync(getOfficialSubAgentsCachePath(), { force: true });
  } catch {}
});

/** 一份合法自建草稿（逐字段覆写）。 */
function userDraft(overrides: Partial<SaveUserSubAgentInput> = {}): SaveUserSubAgentInput {
  return {
    name: '合同核对员',
    description: '逐条核对合同条款的引用与数字',
    tier: 'gatekeeper',
    tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
    brief: 'Check every citation and figure in the contract.',
    enabled: true,
    expectedRevision: 0,
    ...overrides,
  };
}

/** 保存一条自建（夹具：revision 自动续，失败抛错）。 */
function saveFixture(overrides: Partial<SaveUserSubAgentInput> = {}): { id: string; revision: number } {
  const result = saveUserSubAgent(userDraft({ expectedRevision: listUserSubAgents().revision, ...overrides }));
  if (!result.ok) throw new Error(`fixture save failed: ${JSON.stringify(result.issues)}`);
  return { id: result.agent.id, revision: result.revision };
}

/** 一条合法官方下发条目。 */
function delivered(name: string, overrides: Partial<OfficialSubAgentEntry> = {}): OfficialSubAgentEntry {
  return {
    id: `ag-${Math.random().toString(16).slice(2, 12).padEnd(10, '0')}`,
    name,
    description: '官方下发条目',
    tier: 'gatekeeper',
    tools: { mode: 'custom', names: ['read'] },
    brief: 'Delivered official entry.',
    ...overrides,
  };
}

/** 一条可计数的 delegate 终态记录（completed、无 agent）。 */
function completedEntry(title: string, overrides: Record<string, unknown> = {}): DelegateLogEntry {
  return {
    v: 1,
    delegateId: `svc-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: 'sess-svc',
    turnId: 'turn-svc',
    kind: 'delegate',
    title,
    taskSummary: 'svc',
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

/** batchMinCompleted=1：第一件 completed 即触发 batch 沉淀。 */
const TRIGGER_NOW = { batchMinCompleted: 1 };

/**
 * 每用例独立 scope：两层库文件按 scope 三元组哈希落盘、跨用例持久（本文件
 * 的 beforeEach 只清自建存储与官方缓存，不清沉淀档）——沉淀观察的用例各拿
 * 新 workspaceId，读写互不串味。
 */
let scopeSeq = 0;
function freshScope(): { accountId: string; productSpaceId: string; workspaceId: string } {
  return { accountId: 'acc-svc', productSpaceId: 'ps-svc', workspaceId: `ws-svc-${++scopeSeq}` };
}

describe('resolver（SA-C3-01/02：来源解耦）', () => {
  it('deposit=true 且有自动条目：沉淀不进 resolver，按名引用面只官方＋自建', () => {
    observeDelegateSettlement({
      ...freshScope(),
      entry: completedEntry('核对引用'),
      depositEnabled: () => true,
      engineParamsOverrides: TRIGGER_NOW,
    });
    // 沉淀照常落盘（文件保留给二期），但不进 resolver。
    expect(listUserSubAgents().agents).toHaveLength(0);
    const resolver = createBrainLibraryAgentsResolver();
    expect(resolver().map(def => def.source)).toEqual(['builtin', 'builtin']);
    expect(resolver().some(def => def.name === '核对引用')).toBe(false);
  });

  it('deposit 开关任意取值：启用自建进、停用自建不进（不再被开关带走）', () => {
    const saved = saveFixture({ name: '启用的自建' });
    setUserSubAgentEnabled({ id: saved.id, enabled: false, expectedRevision: saved.revision });
    saveFixture({ name: '后来启用', description: '另一条自建' });  // revision 2
    // 断言口径（r2 ③ C3 验收 2）：deposit 开关任意取值都不影响自建可见性
    // ——开关已退出 resolver 签名（无参），编译期即证「不再被开关带走」。
    const names = createBrainLibraryAgentsResolver()().map(def => def.name);
    expect(names).toEqual(['探查', '通用', '后来启用']); // 停用的「启用的自建」不进
  });
});

describe('resolver（SA-C3-06：官方清单三态，自建恒随后）', () => {
  it('未配置 → 兜底两条＋自建；下发 N 条 → N 条＋自建；下发全非法 → 兜底两条＋自建', () => {
    saveFixture({ name: '自建甲' });
    const resolver = createBrainLibraryAgentsResolver();
    expect(resolver().map(def => def.name)).toEqual(['探查', '通用', '自建甲']);
    // 下发 1 条生效。
    writeOfficialSubAgentsCache([delivered('定方案')]);
    expect(resolver().map(def => def.name)).toEqual(['定方案', '自建甲']);
    // 下发但全部非法（坏 id/空名）→ 读作空 → 兜底两条。
    writeOfficialSubAgentsCache([{ id: 'BAD', name: '' } as unknown as OfficialSubAgentEntry]);
    expect(resolver().map(def => def.name)).toEqual(['探查', '通用', '自建甲']);
  });
});

describe('目录（SA-C3-06/07/08：只装自建；官方不进目录；只读尾块）', () => {
  it('官方清单三种状态下目录字节完全相同（自建同一条）——官方不进目录', () => {
    saveFixture({ name: '合同核对员' });
    const catalogFor = () => buildSubAgentCatalogForTurn();
    // 未配置。
    const baseline = catalogFor();
    expect(baseline).toBeDefined();
    expect(baseline).toContain('<sub_agents>');
    expect(baseline).toContain('- 合同核对员 — strong model · read-only — 逐条核对合同条款的引用与数字');
    expect(baseline!.includes('探查') || baseline!.includes('通用')).toBe(false); // 官方两条不进目录
    // 下发 N 条：目录字节不变。
    writeOfficialSubAgentsCache([delivered('定方案'), delivered('跑腿', { tier: 'runner' })]);
    expect(catalogFor()).toBe(baseline);
    // 下发全部非法（回落兜底）：目录字节仍不变。
    writeOfficialSubAgentsCache([{ id: 'BAD', name: '' } as unknown as OfficialSubAgentEntry]);
    expect(catalogFor()).toBe(baseline);
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });

  it('无自建＋普通模式：undefined（chatOptions 不带键，字节与改前相同）', () => {
    expect(listUserSubAgents().agents).toHaveLength(0);
    expect(buildSubAgentCatalogForTurn()).toBeUndefined();
    // 沉淀条目也不产生目录（SA-C3-01 的目录半边）。
    observeDelegateSettlement({
      ...freshScope(),
      entry: completedEntry('核对引用'),
      depositEnabled: () => true,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(buildSubAgentCatalogForTurn()).toBeUndefined();
  });

  it('计划/询问模式（readOnlyNote）：零条目时尾块恰为信封＋只读行；有自建时条目行＋只读行', () => {
    // 零条目：信封内只有只读行（无条目声明行）。
    const readOnlyOnly = buildSubAgentCatalogForTurn({ readOnlyNote: true });
    expect(readOnlyOnly).toBe('<sub_agents>\nCurrent mode: every sub-agent runs read-only — file-editing and shell tools are removed, whatever its line or the tool description says. Pass the material itself (for example the diff or the file contents) instead of asking a sub-agent to run commands.\n</sub_agents>');
    // 一条自建：声明行＋条目行＋只读行（只读行在条目行之后、信封尾之前）。
    saveFixture();
    const withNote = buildSubAgentCatalogForTurn({ readOnlyNote: true });
    expect(withNote).toContain('User-defined sub-agents for the delegate tool');
    expect(withNote).toContain('- 合同核对员 — strong model · read-only — 逐条核对合同条款的引用与数字');
    const note = 'Current mode: every sub-agent runs read-only';
    expect(withNote!.indexOf(note)).toBeGreaterThan(withNote!.indexOf('- 合同核对员'));
    // 只读行恒在信封尾之前（整行以固定句收尾）。
    expect(withNote!.endsWith('instead of asking a sub-agent to run commands.\n</sub_agents>')).toBe(true);
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });

  it('停用条目不进目录（目录整体 try/catch 的降级语义在 brain-library-service.test.ts 钉）', () => {
    const saved = saveFixture({ name: '停用条目' });
    saveFixture({ name: '启用条目', description: '另一条' });
    setUserSubAgentEnabled({ id: saved.id, enabled: false, expectedRevision: listUserSubAgents().revision });
    const catalog = buildSubAgentCatalogForTurn();
    expect(catalog).toContain('启用条目');
    expect(catalog).not.toContain('停用条目');
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });
});

describe('同名遮蔽（SA-C3-09）', () => {
  it('官方下发同名条目遮自建（不进 resolver、也不进目录）；官方清单撤掉后自建恢复', () => {
    saveFixture({ name: '撞名条目' });
    // 未下发：自建可引用、目录印自建行。
    expect(createBrainLibraryAgentsResolver()().map(def => def.name)).toEqual(['探查', '通用', '撞名条目']);
    const catalogBefore = buildSubAgentCatalogForTurn();
    expect(catalogBefore).toContain('- 撞名条目 — strong model · read-only — 逐条核对合同条款的引用与数字');
    // 下发同名：自建被遮蔽（解析面剔除——取首个命中即官方）；R1 目录侧同
    // 一把尺：目录不再印自建行（官方条目本就不进目录——整行名字都不出现，
    // 模型不会按自建行选人、派发却拿到官方定义）。唯一自建被剔除后零条目
    // → undefined（零字节，比「有块但没这行」更彻底）。
    writeOfficialSubAgentsCache([delivered('撞名条目')]);
    expect(createBrainLibraryAgentsResolver()().map(def => def.name)).toEqual(['撞名条目']);
    expect(buildSubAgentCatalogForTurn()).toBeUndefined();
    // 官方清单撤掉（整体覆盖空数组=回落兜底态）：自建恢复（解析与目录同拍）。
    writeOfficialSubAgentsCache([]);
    expect(createBrainLibraryAgentsResolver()().map(def => def.name)).toEqual(['探查', '通用', '撞名条目']);
    expect(buildSubAgentCatalogForTurn()).toBe(catalogBefore);
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });

  it('被遮蔽的自建改名后恢复（新名不撞官方；目录同拍恢复印行）', () => {
    const saved = saveFixture({ name: '撞名条目' });
    writeOfficialSubAgentsCache([delivered('撞名条目')]);
    expect(createBrainLibraryAgentsResolver()().some(def => def.name === '撞名条目' && def.source === 'user')).toBe(false);
    expect(buildSubAgentCatalogForTurn()).toBeUndefined(); // 遮蔽期目录不印（R1 目录侧；零条目降级）
    // 改名（撞官方名的保存会被 reserved_name 拒——用不撞的新名）。
    const renamed = saveUserSubAgent(userDraft({
      id: saved.id,
      name: '撞名条目（改）',
      expectedRevision: saved.revision,
      officialNames: ['撞名条目'],
    }));
    expect(renamed.ok).toBe(true);
    expect(createBrainLibraryAgentsResolver()().map(def => def.name)).toEqual(['撞名条目', '撞名条目（改）']);
    // 目录同拍：新名条目行出现（官方下发条目仍不进目录）。
    const catalog = buildSubAgentCatalogForTurn();
    expect(catalog).toContain('撞名条目（改）');
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });
});

describe('活读（SA-C3-10 服务半边）', () => {
  it('会话中新增/停用自建，下一次解析即按新状态（同一 resolver 闭包）', () => {
    const resolver = createBrainLibraryAgentsResolver();
    expect(resolver().map(def => def.name)).toEqual(['探查', '通用']);
    // 新增。
    saveFixture({ name: '中途新增' });
    expect(resolver().map(def => def.name)).toEqual(['探查', '通用', '中途新增']);
    // 停用。
    const saved = listUserSubAgents().agents[0]!;
    setUserSubAgentEnabled({ id: saved.id, enabled: false, expectedRevision: listUserSubAgents().revision });
    expect(resolver().map(def => def.name)).toEqual(['探查', '通用']);
    // 启用恢复。
    setUserSubAgentEnabled({ id: saved.id, enabled: true, expectedRevision: listUserSubAgents().revision });
    expect(resolver().map(def => def.name)).toEqual(['探查', '通用', '中途新增']);
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });
});

describe('写侧保留名动态传参（C4 移交①，SA-C3-09）', () => {
  let diagRecords: Array<Record<string, unknown>>;
  let offDiag: (() => void) | undefined;

  beforeAll(() => {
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

  afterEach(() => {
    offDiag?.();
  });

  function brainWrites(): Array<Record<string, unknown>> {
    return diagRecords.filter(record => record.event === 'brain_library_write');
  }

  it('下发清单含「定方案」时沉淀候选同名 → 拒入库（无条目、无 diag）；未下发时可入库', () => {
    // 未下发：候选名「定方案」不撞内置两条比对面 → 照常入库（存量同名场景
    // 的来源）。
    const scope = freshScope();
    observeDelegateSettlement({
      ...scope,
      entry: completedEntry('定方案'),
      depositEnabled: () => true,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(listUserSubAgents().agents).toHaveLength(0); // 沉淀进两层库不进自建存储
    const personalScope = { accountId: scope.accountId, productSpaceId: scope.productSpaceId, workspaceId: scope.workspaceId };
    expect(listAgents('personal', personalScope)).toHaveLength(1);
    expect(listAgents('personal', personalScope)[0]!.name).toBe('定方案');
    expect(brainWrites()).toEqual([]);
    // 下发清单生效（含「定方案」）：同名候选被保留名判定拒入库。
    writeOfficialSubAgentsCache([delivered('定方案')]);
    observeDelegateSettlement({
      ...scope,
      entry: completedEntry('定方案', { delegateId: 'svc-reserved-2', turnId: 'turn-2' }),
      depositEnabled: () => true,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(listAgents('personal', personalScope)).toHaveLength(1); // 拒入库：条目数不变
    expect(brainWrites()).toEqual([]); // 数据态静默：不落 save_failed
    // 普通名候选照常入库（保留名面只挡官方名）。
    observeDelegateSettlement({
      ...scope,
      entry: completedEntry('整理纪要', { delegateId: 'svc-reserved-3', turnId: 'turn-3' }),
      depositEnabled: () => true,
      engineParamsOverrides: TRIGGER_NOW,
    });
    expect(listAgents('personal', personalScope).map(def => def.name)).toEqual(['定方案', '整理纪要']);
    expect(existsSync(personalLibraryFilePath(personalScope))).toBe(true);
    expect(getUserSubAgentsStorePath().startsWith(sandboxConfigDir)).toBe(true);
  });
});

// ============================================================
// SA-C3-05 静态半边：SessionManager 不再喂引擎——生产源码里
// observeDelegateSettlement 的**调用出现**为零（注释提及不算；本卡保留
// 该导出供旧 RPC 与测试，R1 退役时一并删）。「引擎状态空」的运行时半边
// 由验收（真机）覆盖。
// ============================================================

describe('静态守卫：结算不喂引擎（SA-C3-05 静态半边）', () => {
  it('SessionManager.ts 无 observeDelegateSettlement 调用出现（注释提及不算）', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'SessionManager.ts'), 'utf8');
    const calls = source.split('\n').filter(line => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return false;
      return /(?<![\w$.])observeDelegateSettlement\s*\(/.test(line);
    });
    expect(calls).toEqual([]);
    // 喂入的旧挂点（appendLog 内）只落日志与反馈环，不再有脑库调用。
    expect(source).toContain('recordDelegateLogEntryForFeedback(entry)');
  });

  it('目录接线：readOnlyNote 两输入与派发处同源；chatOptions 按需携带 subAgentCatalog（T1）', () => {
    // SA-C3-06/07/08 的接线半边（T1 审查）：目录的两输入必须与派发处同源
    // （isDelegateReadOnlyGate(getPermissionMode() + getPlanMode(managed.id))
    // ——与 delegate 派发处同一个谓词、同一对输入），且 subAgentCatalog 只
    // 在目录非 undefined 时按需展开进 chatOptions（undefined＝不带键，回合
    // 消息与从前逐字节相同）。静态守卫（SessionManager 无该层的单测挂点，
    // 同上方「不喂引擎」守卫的形态）：剥注释后按空白折叠的源码做形状断言。
    const source = readFileSync(join(import.meta.dir, '..', 'SessionManager.ts'), 'utf8');
    const code = source
      .split('\n')
      .filter(line => {
        const trimmed = line.trim();
        return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
      })
      .join('\n')
      .replace(/\s+/g, ' ');
    // 目录调用存在，readOnlyNote 走 isDelegateReadOnlyGate 且两输入同源。
    expect(code).toMatch(/turnSubAgentCatalog\s*=\s*buildSubAgentCatalogForTurn\(\{/);
    expect(code).toMatch(/readOnlyNote:\s*isDelegateReadOnlyGate\(\{/);
    expect(code).toMatch(/permissionMode:\s*agent\.getPermissionMode\(\)/);
    expect(code).toMatch(/planMode:\s*getPlanMode\(managed\.id\)/);
    // chatOptions 只按需携带：唯一的 subAgentCatalog 出现是条件展开
    // （...(turnSubAgentCatalog ? { subAgentCatalog: ... } : {})）——无
    // 目录的回合不带键。
    expect(code).toContain('...(turnSubAgentCatalog ? { subAgentCatalog: turnSubAgentCatalog } : {})');
    expect(code.match(/subAgentCatalog:/g)).toHaveLength(1);
  });
});
