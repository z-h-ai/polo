/**
 * POO-611 — 生效官方清单（delegate/library/official.ts）测试。
 *
 * 覆盖（SA-C4-01、06、09）：
 * - 回落兜底：无缓存 / 空缓存 / 损坏缓存 → listEffectiveOfficialSubAgents()
 *   返回 BUILTIN_SUB_AGENTS 两条（source builtin、名字 探查/通用）；
 * - 下发生效：缓存有合法条目 → 按下发顺序转定义形状——source:'delivered'、
 *   enabled:true、id 用下发 id、capability 由 tools 派生、description 透传；
 * - P2-8 活读（会话进行中改写缓存文件）：下一次调用即返回新清单——这正是
 *   「清单不进 config.json」所依赖的性质（协调器不重建由 admin.test.ts 的
 *   静态守卫钉住：setAdminDelegatePolicy 生产调用点只有 admin.ts 一处）；
 * - officialSubAgentNameKeys：生效清单的名字面（未配置=内置两条，与旧保留
 *   名口径一致；下发=官方名）；
 * - officialSubAgentsSignature：16 位 hex、同清单恒同值、(id,name,tier,
 *   tools,description) 任一变化即换值、source/enabled/layer/createdAt 不参与。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-official-sub-agents-roster-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;

const { writeOfficialSubAgentsCache, getOfficialSubAgentsCachePath } = await import('../../admin/official-sub-agents-cache.ts');
type OfficialSubAgentEntry = import('../../admin/official-sub-agents.ts').OfficialSubAgentEntry;
type SubAgentDefinition = import('../delegate/library/types.ts').SubAgentDefinition;
const {
  listEffectiveOfficialSubAgents,
  officialSubAgentNameKeys,
  officialSubAgentsSignature,
} = await import('../delegate/library/official.ts');
const { BUILTIN_SUB_AGENTS } = await import('../delegate/library/builtin-agents.ts');

function deliveredEntries(): OfficialSubAgentEntry[] {
  return [
    {
      id: 'ag-raaaaaaaaa1',
      name: '定方案',
      description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
      tier: 'gatekeeper',
      tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
      brief: 'Compare approaches and settle on one.',
    },
    {
      id: 'ag-rbbbbbbbbb2',
      name: '跑腿',
      description: '找事实：东西在哪、有没有、原文是什么，带出处',
      tier: 'runner',
      tools: { mode: 'custom', names: ['read'] },
      brief: 'Locate and verify facts.',
    },
  ];
}

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
});

// POO-610（C4 移交⑤ 测试卫生）：每用例起点断言缓存路径在沙箱内——env 若
// 被外部改动/恢复早于断言，缓存读写会落到真实 ~/.polo-ai（本文件直接改写
// 缓存文件，必须先拦住）。
beforeEach(() => {
  expect(getOfficialSubAgentsCachePath().startsWith(sandboxConfigDir)).toBe(true);
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  rmSync(sandboxConfigDir, { recursive: true, force: true });
});

/** 每用例起点：清盘上缓存文件，回到「未配置」态。 */
function resetCacheFile(): void {
  try {
    rmSync(getOfficialSubAgentsCachePath(), { force: true });
  } catch {}
}

describe('listEffectiveOfficialSubAgents — 回落兜底（SA-C4-02、06）', () => {
  it('未配置（无缓存文件）→ 内置两条兜底', () => {
    resetCacheFile();
    const roster = listEffectiveOfficialSubAgents();
    expect(roster.map(def => def.name)).toEqual(BUILTIN_SUB_AGENTS.map(def => def.name));
    expect(roster.map(def => def.source)).toEqual(['builtin', 'builtin']);
  });

  it('缓存空（同步写空数组）→ 内置两条兜底', () => {
    writeOfficialSubAgentsCache([]);
    expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['探查', '通用']);
  });

  it('缓存损坏（外部写坏文件）→ 读作空、不抛、内置兜底（SA-C4-06）', () => {
    writeOfficialSubAgentsCache(deliveredEntries());
    writeFileSync(getOfficialSubAgentsCachePath(), ']]corrupt{{', 'utf8');
    expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['探查', '通用']);
  });
});

describe('listEffectiveOfficialSubAgents — 下发生效（SA-C4-01）', () => {
  it('缓存有合法条目 → 按下发顺序转定义形状：delivered/恒启用/下发 id/派生 capability', () => {
    writeOfficialSubAgentsCache(deliveredEntries());
    const roster = listEffectiveOfficialSubAgents();
    expect(roster).toHaveLength(2);
    expect(roster.map(def => def.id)).toEqual(['ag-raaaaaaaaa1', 'ag-rbbbbbbbbb2']); // id 用下发 id
    expect(roster.map(def => def.name)).toEqual(['定方案', '跑腿']); // 顺序同下发
    expect(roster.map(def => def.source)).toEqual(['delivered', 'delivered']);
    expect(roster.map(def => def.enabled)).toEqual([true, true]);
    expect(roster[0]!.capability).toBe('bash'); // read+grep+find+ls+bash → 含 bash
    expect(roster[1]!.capability).toBe('read'); // 只 read
    expect(roster[0]!.description).toBe(deliveredEntries()[0]!.description);
    expect(roster[0]!.tier).toBe('gatekeeper');
    expect(roster[0]!.brief).toBe(deliveredEntries()[0]!.brief);
    expect(roster[0]!.tools).toEqual({ mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] });
  });
});

describe('P2-8 活读：会话进行中改写缓存文件（SA-C4-09）', () => {
  it('下发清单中途变化，下一次 listEffectiveOfficialSubAgents() 即返回新清单', () => {
    resetCacheFile();
    // 起点：内置兜底。
    expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['探查', '通用']);
    // 会话进行中第一次同步落盘（清单 A）→ 立即生效。
    writeOfficialSubAgentsCache(deliveredEntries());
    expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['定方案', '跑腿']);
    // 会话进行中第二次同步整体覆盖（清单 B，长度不同必然换 stat 戳）→ 下一调用即新清单。
    const rosterB: OfficialSubAgentEntry[] = [{
      id: 'ag-rccccccccc3',
      name: '新守门',
      description: '替代的官方守门条目',
      tier: 'gatekeeper',
      tools: { mode: 'all' },
      brief: 'The replacement gatekeeper.',
    }];
    writeOfficialSubAgentsCache(rosterB);
    const next = listEffectiveOfficialSubAgents();
    expect(next.map(def => def.name)).toEqual(['新守门']);
    expect(next[0]!.capability).toBe('bash');
    expect(next[0]!.source).toBe('delivered');
    // 再改回空（后台撤清单）→ 立即回落兜底。
    writeOfficialSubAgentsCache([]);
    expect(listEffectiveOfficialSubAgents().map(def => def.name)).toEqual(['探查', '通用']);
  });
});

describe('officialSubAgentNameKeys — 保留名比对面', () => {
  it('未配置 → 内置两条名（与旧 BUILTIN_SUB_AGENT_NAMES 口径逐字节一致）', () => {
    resetCacheFile();
    expect(officialSubAgentNameKeys()).toEqual(['探查', '通用']);
    expect(!existsSync(getOfficialSubAgentsCachePath())).toBe(true); // 纯读不落盘
  });

  it('下发生效 → 官方名（下发条目的保留名面）', () => {
    writeOfficialSubAgentsCache(deliveredEntries());
    expect(officialSubAgentNameKeys()).toEqual(['定方案', '跑腿']);
  });
});

describe('officialSubAgentsSignature — 清单签名（C6 消费）', () => {
  it('16 位小写 hex；同清单恒同值', () => {
    const roster = listEffectiveOfficialSubAgents();
    const sig = officialSubAgentsSignature(roster);
    expect(sig).toMatch(/^[0-9a-f]{16}$/);
    expect(officialSubAgentsSignature([...roster])).toBe(sig);
    expect(officialSubAgentsSignature([])).toMatch(/^[0-9a-f]{16}$/);
    expect(officialSubAgentsSignature([])).not.toBe(sig);
  });

  it('(id, name, tier, tools, description) 任一变化即换签名', () => {
    // 直接构造定义形状（不经缓存），便于逐字段微调。
    const baseDef: SubAgentDefinition = {
      id: 'ag-raaaaaaaaa1',
      name: '定方案',
      description: '原说明',
      tier: 'gatekeeper',
      tools: { mode: 'custom', names: ['read', 'bash'] },
      brief: 'b',
      capability: 'bash',
      source: 'delivered',
      enabled: true,
      layer: 'builtin',
      createdAt: 0,
    };
    const baseSig = officialSubAgentsSignature([baseDef]);
    expect(officialSubAgentsSignature([{ ...baseDef, id: 'ag-xxxxxxxxxx9' }])).not.toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, name: '改名' }])).not.toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, tier: 'runner' }])).not.toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, tools: { mode: 'custom', names: ['bash', 'read'] } }])).not.toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, description: '换说明' }])).not.toBe(baseSig);
    // 顺序变化也换签名（下发顺序即展示顺序，描述段须重建）。
    expect(officialSubAgentsSignature([baseDef, { ...baseDef, id: 'ag-bbbbbbbbbb2', name: '乙' }]))
      .not.toBe(officialSubAgentsSignature([{ ...baseDef, id: 'ag-bbbbbbbbbb2', name: '乙' }, baseDef]));
  });

  it('不随时间变：source/enabled/layer/createdAt 差异不进哈希', () => {
    const baseDef: SubAgentDefinition = {
      id: 'ag-raaaaaaaaa1',
      name: '定方案',
      description: '原说明',
      tier: 'gatekeeper',
      tools: { mode: 'all' },
      brief: 'b',
      capability: 'bash',
      source: 'delivered',
      enabled: true,
      layer: 'builtin',
      createdAt: 0,
    };
    const baseSig = officialSubAgentsSignature([baseDef]);
    expect(officialSubAgentsSignature([{ ...baseDef, source: 'user' }])).toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, enabled: false }])).toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, layer: 'personal' }])).toBe(baseSig);
    expect(officialSubAgentsSignature([{ ...baseDef, createdAt: 1730000000000 }])).toBe(baseSig);
    expect(officialSubAgentsSignature([{
      ...baseDef,
      evidence: { trigger: 'batch', at: 1, completedCount: 1, windowDays: 0, sampleTitles: [] },
    }])).toBe(baseSig);
  });
});
