/**
 * POO-611 — officialSubAgents 下发字段的宽松逐条解析（SA-C4-02…05、07、08）
 *
 * 覆盖：
 * - 钉值（SA-C4-08）：sha256(JSON.stringify(向量)) 恒等于
 *   ADMIN_SUB_AGENT_CONTRACT_VECTORS_SHA256（＝C1 同一枚钉 c26c6bb9…，
 *   向量本体不复制——本模块就是引 C1 的 contract-vectors.ts）；
 * - 同尺差分：16 条清洗向量逐条过 parser——valid 的条目被接受且说明存清洗
 *   值、invalid 的条目被丢弃（证明 parser 用的是 C1 的 cleanSubAgentDescription，
 *   没有另起一套尺）；
 * - 未配置：字段缺失 / 非对象 / agents 非数组 → undefined（不落诊断的形态）；
 * - version≠1（含缺 version）→ unsupported_version、清单作空；
 * - 逐条校验：8 条 1 坏 → 7 留 + dropped_invalid count=1；8 条全坏 →
 *   fallback_all_invalid count=8；enabled:false 直接丢弃；
 * - 形状细节：id 正则、名字可发布、tier 枚举、tools 二选一（custom 1–7
 *   已知名去重规范序）、brief 1–8000 码点、id/名字跨条唯一、条数 20 封顶。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import {
  ADMIN_SUB_AGENT_CONTRACT_VECTORS_SHA256,
  parseOfficialSubAgentEntry,
  parseOfficialSubAgents,
  type OfficialSubAgentEntry,
} from '../official-sub-agents.ts';
import { SUB_AGENT_CONTRACT_VECTORS } from '../../agent/delegate/library/contract-vectors.ts';

/** 规范文件（2026-12-29）钉的 sha256——C1（POO-608）与 polo-admin A1 一致。 */
const CANONICAL_SHA256 = 'c26c6bb9f12c8c1166a4419a2326f50d316d1f5262185bcbeae578fc4b20c464';

/** 合法条目夹具（逐字段覆盖处按需覆写）。 */
function validEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ag-3f2a9c1b7d',
    name: '定方案',
    description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
    tier: 'gatekeeper',
    tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
    brief: 'Compare approaches once the requirement is clear and settle on one.',
    ...overrides,
  };
}

describe('钉值与同尺（SA-C4-08）', () => {
  it('向量模块就是 C1 的 16 条；sha256 与规范钉值相等（本模块不复制向量）', () => {
    expect(SUB_AGENT_CONTRACT_VECTORS).toHaveLength(16);
    expect(ADMIN_SUB_AGENT_CONTRACT_VECTORS_SHA256).toBe(CANONICAL_SHA256);
    const sha = createHash('sha256').update(JSON.stringify(SUB_AGENT_CONTRACT_VECTORS), 'utf8').digest('hex');
    expect(sha).toBe(ADMIN_SUB_AGENT_CONTRACT_VECTORS_SHA256);
  });

  it('同尺差分：16 条向量逐条过 parser——valid 接受且说明存清洗值，invalid 整条丢弃', () => {
    let validSeen = 0;
    for (const vector of SUB_AGENT_CONTRACT_VECTORS) {
      const parsed = parseOfficialSubAgentEntry(validEntry({ description: vector.input }));
      if (vector.valid) {
        validSeen += 1;
        expect(parsed).not.toBeNull();
        expect(parsed!.description).toBe(vector.expected);
      } else {
        expect(parsed).toBeNull();
      }
    }
    expect(validSeen).toBe(11); // 16 条向量中 11 条 valid（5 条拒收类）
  });
});

describe('parseOfficialSubAgents — 未配置与版本（SA-C4-02、05）', () => {
  it('字段缺失 / 非对象 / agents 非数组 → undefined（未配置，不落诊断的形态）', () => {
    expect(parseOfficialSubAgents(undefined)).toBeUndefined();
    expect(parseOfficialSubAgents(null)).toBeUndefined();
    expect(parseOfficialSubAgents(42)).toBeUndefined();
    expect(parseOfficialSubAgents('nope')).toBeUndefined();
    expect(parseOfficialSubAgents([])).toBeUndefined();
    expect(parseOfficialSubAgents({ version: 1 })).toBeUndefined(); // agents 缺
    expect(parseOfficialSubAgents({ version: 1, agents: 'nope' })).toBeUndefined();
    expect(parseOfficialSubAgents({ version: 1, agents: {} })).toBeUndefined();
  });

  it('version:2 → 清单作空、unsupported_version、count=0（回落兜底，诊断由调用方落）', () => {
    expect(parseOfficialSubAgents({ version: 2, agents: [validEntry()] })).toEqual({
      agents: [],
      outcome: 'unsupported_version',
      count: 0,
    });
  });

  it('缺 version 的对象 → unsupported_version（wrong-versioned payload）', () => {
    expect(parseOfficialSubAgents({ agents: [validEntry()] })?.outcome).toBe('unsupported_version');
  });
});

describe('parseOfficialSubAgents — 逐条宽松校验（SA-C4-03、04、07）', () => {
  it('合法清单 N 条：保序返回、outcome ok、说明存清洗后的值', () => {
    const parsed = parseOfficialSubAgents({
      version: 1,
      agents: [
        validEntry({ id: 'ag-aaaaaaaaaa1', name: '定方案' }),
        validEntry({ id: 'ag-bbbbbbbbbb2', name: '跑腿', description: '  多   空格 \n折叠 ' }),
      ],
    });
    expect(parsed?.outcome).toBe('ok');
    expect(parsed?.count).toBe(0);
    expect(parsed?.agents).toHaveLength(2);
    expect(parsed?.agents.map(entry => entry.name)).toEqual(['定方案', '跑腿']);
    expect(parsed?.agents[1]!.description).toBe('多 空格 折叠');
  });

  it('空清单 agents:[] 是合法配置：ok、零条目（生效清单由读取侧回落兜底）', () => {
    expect(parseOfficialSubAgents({ version: 1, agents: [] })).toEqual({ agents: [], outcome: 'ok', count: 0 });
  });

  it('8 条里 1 条非法：其余 7 条生效，dropped_invalid count=1（SA-C4-03）', () => {
    // 名字用字母区分（归一键会剥数字——数字编号的名字会同键互撞，见唯一性用例）。
    const agents = Array.from({ length: 8 }, (_, i) =>
      validEntry({ id: `ag-entry${i}${'a'.repeat(2)}`, name: `条目${'abcdefgh'[i]}` }));
    agents[3] = validEntry({ id: 'BAD-ID', name: '坏名' }); // 非法条目
    const parsed = parseOfficialSubAgents({ version: 1, agents });
    expect(parsed?.outcome).toBe('dropped_invalid');
    expect(parsed?.count).toBe(1);
    expect(parsed?.agents).toHaveLength(7);
    expect(parsed?.agents.map(entry => entry.name)).not.toContain('坏名');
  });

  it('8 条全部非法：空清单、fallback_all_invalid count=8（SA-C4-04）', () => {
    const agents = Array.from({ length: 8 }, () => validEntry({ id: 'BAD' }));
    const parsed = parseOfficialSubAgents({ version: 1, agents });
    expect(parsed?.outcome).toBe('fallback_all_invalid');
    expect(parsed?.count).toBe(8);
    expect(parsed?.agents).toEqual([]);
  });

  it('enabled:false 条目直接丢弃（双保险）；全部停用也按 fallback 计（SA-C4-07）', () => {
    const parsed = parseOfficialSubAgents({
      version: 1,
      agents: [validEntry({ id: 'ag-aaaaaaaaaa1', name: '甲' }), validEntry({ id: 'ag-bbbbbbbbbb2', name: '乙', enabled: false })],
    });
    expect(parsed?.outcome).toBe('dropped_invalid');
    expect(parsed?.count).toBe(1);
    expect(parsed?.agents.map(entry => entry.name)).toEqual(['甲']);

    const allOff = parseOfficialSubAgents({
      version: 1,
      agents: [validEntry({ enabled: false }), validEntry({ id: 'ag-bbbbbbbbbb2', enabled: false })],
    });
    expect(allOff?.outcome).toBe('fallback_all_invalid');
    expect(allOff?.count).toBe(2);
    // enabled:true 不影响接受（下发路径本应剥掉该字段）
    expect(parseOfficialSubAgents({ version: 1, agents: [validEntry({ enabled: true })] })?.outcome).toBe('ok');
  });
});

describe('parseOfficialSubAgentEntry — 逐字段独立校验', () => {
  it('id：正则 ^[a-z0-9][a-z0-9_-]{0,39}$（大写/坏字符/超长/非字符串拒）', () => {
    expect(parseOfficialSubAgentEntry(validEntry({ id: 'ag-3f2a9c1b7d' }))?.id).toBe('ag-3f2a9c1b7d');
    expect(parseOfficialSubAgentEntry(validEntry({ id: 'a' }))?.id).toBe('a');
    for (const badId of ['AG-UPPER', '-leading-dash', 'has space', 'x'.repeat(41), '', 'ag-中文', 42, null, undefined]) {
      expect(parseOfficialSubAgentEntry(validEntry({ id: badId }))).toBeNull();
    }
  });

  it('名字：空 / 超长（61 码元）/ 不可发布（含 <、清洗改写）拒；60 码元过', () => {
    expect(parseOfficialSubAgentEntry(validEntry({ name: 'x'.repeat(60) }))?.name).toBe('x'.repeat(60));
    for (const badName of ['', 'x'.repeat(61), '名字<注入', '名 — 徽标', ' 前导空格', '尾随空格 ', '双  空格']) {
      expect(parseOfficialSubAgentEntry(validEntry({ name: badName }))).toBeNull();
    }
  });

  it('说明：非字符串 / 清洗后为空 / 含 <> 拒（同尺差分已钉清洗规则）', () => {
    for (const badDescription of [undefined, null, 42, '   ', '\n\t', '含<的说明', '含>的说明']) {
      expect(parseOfficialSubAgentEntry(validEntry({ description: badDescription }))).toBeNull();
    }
  });

  it('tier：只收 gatekeeper/runner 枚举', () => {
    expect(parseOfficialSubAgentEntry(validEntry({ tier: 'runner' }))?.tier).toBe('runner');
    for (const badTier of ['fast', 'strong', '', 42, undefined]) {
      expect(parseOfficialSubAgentEntry(validEntry({ tier: badTier }))).toBeNull();
    }
  });

  it('tools：all 或 custom（1–7 已知名、去重、规范序归一）；未知名/重复/空/形状不符拒', () => {
    // all 恒合法。
    expect(parseOfficialSubAgentEntry(validEntry({ tools: { mode: 'all' } }))?.tools).toEqual({ mode: 'all' });
    // custom：乱序下发按规范序归一（读侧生效清单对序不敏感）。
    expect(parseOfficialSubAgentEntry(validEntry({ tools: { mode: 'custom', names: ['bash', 'read'] } }))?.tools)
      .toEqual({ mode: 'custom', names: ['read', 'bash'] });
    for (const badTools of [
      undefined, null, 42, {},
      { mode: 'custom' }, // names 缺
      { mode: 'custom', names: [] }, // 空
      { mode: 'custom', names: ['read', 'read'] }, // 重复
      { mode: 'custom', names: ['read', 'rm-rf'] }, // 未知名
      { mode: 'custom', names: 'read' }, // 非数组
      { mode: 'everything' }, // 未知 mode
    ]) {
      expect(parseOfficialSubAgentEntry(validEntry({ tools: badTools }))).toBeNull();
    }
  });

  it('brief：非字符串 / 纯空白 / 超 8000 码点拒；8000 码点过', () => {
    expect(parseOfficialSubAgentEntry(validEntry({ brief: '好'.repeat(8000) }))?.brief).toHaveLength(8000);
    for (const badBrief of [undefined, null, 42, '   ', '好'.repeat(8001)]) {
      expect(parseOfficialSubAgentEntry(validEntry({ brief: badBrief }))).toBeNull();
    }
  });

  it('条目本体：null / 数组 / 原始值拒', () => {
    for (const badEntry of [null, undefined, 42, 'x', [], true]) {
      expect(parseOfficialSubAgentEntry(badEntry)).toBeNull();
    }
  });
});

describe('parseOfficialSubAgents — 跨条唯一与条数封顶', () => {
  it('id 重复保首个；名字归一键重复（不同 id）也保首个', () => {
    const parsed = parseOfficialSubAgents({
      version: 1,
      agents: [
        validEntry({ id: 'ag-aaaaaaaaaa1', name: '定方案' }),
        validEntry({ id: 'ag-aaaaaaaaaa1', name: '另一个' }), // id 撞
        validEntry({ id: 'ag-bbbbbbbbbb2', name: '定 方 案' }), // 名字归一键撞（NFKC 折叠后同键）
      ],
    });
    expect(parsed?.outcome).toBe('dropped_invalid');
    expect(parsed?.count).toBe(2);
    expect(parsed?.agents).toHaveLength(1);
    expect(parsed?.agents[0]!.name).toBe('定方案');
  });

  it('条数封顶 20（SUB_AGENT_LIST_MAX_ENTRIES）：25 条合法只留前 20，超出按丢弃计', () => {
    const agents = Array.from({ length: 25 }, (_, i) =>
      validEntry({ id: `ag-id-${String(i).padStart(2, '0')}-xxxx`, name: `条目${'abcdefghijklmnopqrstuvwxyz'[i]}` }));
    const parsed = parseOfficialSubAgents({ version: 1, agents });
    expect(parsed?.outcome).toBe('dropped_invalid');
    expect(parsed?.count).toBe(5);
    expect(parsed?.agents).toHaveLength(20);
    expect(parsed?.agents[0]!.name).toBe('条目a');
    expect(parsed?.agents[19]!.name).toBe('条目t');
  });

  it('解析结果形状：合法条目恰好是线上六字段（enabled 不进缓存形状）', () => {
    const parsed = parseOfficialSubAgents({ version: 1, agents: [validEntry({ enabled: true })] });
    expect(parsed?.agents).toHaveLength(1);
    const entry = parsed?.agents[0] as OfficialSubAgentEntry;
    expect(Object.keys(entry).sort()).toEqual(['brief', 'description', 'id', 'name', 'tier', 'tools']);
  });
});
