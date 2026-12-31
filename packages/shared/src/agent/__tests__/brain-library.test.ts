/**
 * POO-556 脑库（POO-554 卡 A）— 归一化分桶键、沉淀 brief 固定模板与
 * 内置子智能体定义（LB-02 的类型面部分；协调器/存储/目录分别在卡 B/C/D）。
 */
import { describe, expect, it } from 'bun:test';
import {
  normalizeTitleKey,
  buildSubAgentBrief,
  sanitizeDepositName,
  cleanSubAgentDescription,
  deriveDelegateCapabilityFromTools,
  isReservedSubAgentName,
  isSubAgentVisible,
  resolveSubAgentToolKinds,
  stripDelegateWriteShellTools,
  validateSubAgentDraft,
} from '../delegate/library/normalize.ts';
import {
  BUILTIN_SUB_AGENTS,
  BUILTIN_SUB_AGENT_SCOUT,
  BUILTIN_SUB_AGENT_GENERAL,
  BUILTIN_SUB_AGENT_NAMES,
} from '../delegate/library/builtin-agents.ts';
import {
  SUB_AGENT_NAME_MAX_CHARS,
  SUB_AGENT_BRIEF_MAX_CHARS,
  SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX,
  type SubAgentToolSelection,
  type SubAgentDefinition,
  type SubAgentLibraryFile,
} from '../delegate/library/types.ts';
import { DELEGATE_AGENT_NAME_MAX_CHARS } from '../delegate/contract.ts';

describe('normalizeTitleKey — 分桶键归一（Plan §2.2）', () => {
  it('确定性：同形标题同键——数字与空白差异不改变键', () => {
    expect(normalizeTitleKey('核对第3章引用')).toBe(normalizeTitleKey('核对第 5 章 引用'));
    expect(normalizeTitleKey('核对第3章引用')).toBe('核对第章引用');
  });

  it('NFKC 折叠全角；小写折叠大小写', () => {
    expect(normalizeTitleKey('ＡＢＣ１２３')).toBe(normalizeTitleKey('abc'));
    expect(normalizeTitleKey('Check')).toBe(normalizeTitleKey('check'));
    expect(normalizeTitleKey('Check')).toBe('check');
  });

  it('标点 / 空白 / 各类括号全部清除', () => {
    expect(normalizeTitleKey('整理（笔记）!')).toBe(normalizeTitleKey('整理笔记'));
    expect(normalizeTitleKey('summarize [doc] — draft, v2.')).toBe('summarizedocdraftv');
  });

  it('退化输入归一为空串（全数字 / 全标点 / 空串）', () => {
    expect(normalizeTitleKey('123')).toBe('');
    expect(normalizeTitleKey('第3章')).toBe('第章');
    expect(normalizeTitleKey('3.5.7')).toBe('');
    expect(normalizeTitleKey('!!!')).toBe('');
    expect(normalizeTitleKey('')).toBe('');
  });
});

describe('buildSubAgentBrief — 沉淀 brief 固定模板（不存自由文本）', () => {
  it('模板嵌入清洗后的 name 与 capability/tier，恒 ≤600', () => {
    const brief = buildSubAgentBrief({ name: '核对第3章引用', capability: 'read', tier: 'runner' });
    expect(brief).toContain('核对第3章引用');
    expect(brief).toContain('read');
    expect(brief).toContain('runner');
    expect(brief.length).toBeLessThanOrEqual(SUB_AGENT_BRIEF_MAX_CHARS);
  });

  it('嵌入前清洗：换行折叠、引号与反斜杠剥除、超长截 60', () => {
    const hostile = buildSubAgentBrief({ name: '坏"名\\称\n第二行', capability: 'bash', tier: 'gatekeeper' });
    // 嵌入的 name 片段是清洗后的（无引号/反斜杠/换行；模板自身的结构性
    // 引号对不受影响）。
    expect(hostile).toContain('坏名称 第二行');
    expect(hostile).not.toContain('坏"名');
    expect(hostile).not.toContain('\n');
    const long = buildSubAgentBrief({ name: 'a'.repeat(200), capability: 'read', tier: 'runner' });
    expect(long.length).toBeLessThanOrEqual(SUB_AGENT_BRIEF_MAX_CHARS);
    expect(long).not.toContain('a'.repeat(61));
  });

  it('卡 B 审查补清洗：控制/格式字符剥除（U+001B ESC / U+202E RLO / U+200B 零宽空格）', () => {
    // ESC（Cc，非 \s）与 RLO/ZWSP（Cf）直接剥除；换行（\s 类）照旧折叠成空格。
    const stripped = buildSubAgentBrief({ name: 'a\u001Bb\u202Ec\u200Bd\ne', capability: 'read', tier: 'runner' });
    expect(stripped).not.toContain('\u001B');
    expect(stripped).not.toContain('\u202E');
    expect(stripped).not.toContain('\u200B');
    expect(stripped).toContain('abcd e');
    // DEL/软连字符同样剥除；普通文本原样保留。
    const more = buildSubAgentBrief({ name: 'x\u007Fy\u00ADz', capability: 'read', tier: 'runner' });
    expect(more).toContain('xyz');
  });

  it('同输入恒同输出（确定性）', () => {
    const a = buildSubAgentBrief({ name: '整理会议纪要', capability: 'write', tier: 'runner' });
    const b = buildSubAgentBrief({ name: '整理会议纪要', capability: 'write', tier: 'runner' });
    expect(a).toBe(b);
  });
});

describe('sanitizeDepositName — 沉淀名落盘清洗（D 复查收口：幂等）', () => {
  it('剥 \\p{C} 后再折叠 trim 一次：`a \\u200B b` 一次清洗即 `a b`（不再要两次）', () => {
    expect(sanitizeDepositName('a \u200B b')).toBe('a b');
    // 首尾空白 + 控制字符：剥除暴露的首尾空白由第二轮 trim 收掉。
    expect(sanitizeDepositName('  核对引用 \u200B ')).toBe('核对引用');
    expect(sanitizeDepositName('坏\n名\u001B称')).toBe('坏 名称');
  });

  it('幂等：清洗两次结果 === 清洗一次（落盘名恒是清洗的不动点）', () => {
    const samples = ['a \u200B b', '  核对引用 \u200B ', '坏\n名\u001B称 第二行', 'deploy-🚀 fast', 'a  b', '核对引用'];
    for (const sample of samples) {
      expect(sanitizeDepositName(sanitizeDepositName(sample))).toBe(sanitizeDepositName(sample));
    }
  });
});

describe('内置子智能体定义（Plan §2.4：不可删恒排前）', () => {
  it('探查 = read + runner；通用 = bash + runner；id 与层正确', () => {
    expect(BUILTIN_SUB_AGENT_SCOUT.name).toBe('探查');
    expect(BUILTIN_SUB_AGENT_SCOUT.capability).toBe('read');
    expect(BUILTIN_SUB_AGENT_SCOUT.tier).toBe('runner');
    expect(BUILTIN_SUB_AGENT_SCOUT.id).toBe('builtin:scout');
    expect(BUILTIN_SUB_AGENT_SCOUT.layer).toBe('builtin');
    expect(BUILTIN_SUB_AGENT_GENERAL.name).toBe('通用');
    expect(BUILTIN_SUB_AGENT_GENERAL.capability).toBe('bash');
    expect(BUILTIN_SUB_AGENT_GENERAL.tier).toBe('runner');
    expect(BUILTIN_SUB_AGENT_GENERAL.id).toBe('builtin:general');
    expect(BUILTIN_SUB_AGENT_GENERAL.layer).toBe('builtin');
  });

  it('定义形状满足 SubAgentDefinition 契约：name 1-60、brief ≤600 非空、createdAt=0', () => {
    for (const def of BUILTIN_SUB_AGENTS) {
      expect(def.name.length).toBeGreaterThanOrEqual(1);
      expect(def.name.length).toBeLessThanOrEqual(SUB_AGENT_NAME_MAX_CHARS);
      expect(def.brief.length).toBeGreaterThanOrEqual(1);
      expect(def.brief.length).toBeLessThanOrEqual(SUB_AGENT_BRIEF_MAX_CHARS);
      expect(def.createdAt).toBe(0);
      expect(def.evidence).toBeUndefined();
      expect(def.key).toBeUndefined();
    }
    // 内置数量钉死（Plan §8：内置数量被测试钉死）。
    expect(BUILTIN_SUB_AGENTS.length).toBe(2);
  });

  it('内置名保留：isReservedSubAgentName 按名字归一键比较，变形名撞内置保留名（R3 解环：兜底名单经参数传入，与卡 C 桶键划界）', () => {
    expect(BUILTIN_SUB_AGENT_NAMES).toEqual(['探查', '通用']);
    // isReservedSubAgentName 按名字归一键比较：变形名撞内置保留名，无关名不撞。
    expect(isReservedSubAgentName('探查', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName(' 探查 ', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName('探查!', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName('通用', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName('核对引用', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(false);
    expect(isReservedSubAgentName('', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(false);
  });

  it('POO-608：内置两条带 description、tools、source=builtin、enabled=true', () => {
    expect(BUILTIN_SUB_AGENT_SCOUT.description).toBe('找事实：东西在哪、有没有、原文是什么，带出处');
    expect(BUILTIN_SUB_AGENT_SCOUT.tools).toEqual({ mode: 'custom', names: ['read', 'grep', 'find', 'ls'] });
    expect(BUILTIN_SUB_AGENT_SCOUT.source).toBe('builtin');
    expect(BUILTIN_SUB_AGENT_SCOUT.enabled).toBe(true);
    expect(BUILTIN_SUB_AGENT_GENERAL.description).toBe('必须运行命令、脚本或测试才能完成的活');
    // 官方条目可用 mode:'all'（等价七件全选）。
    expect(BUILTIN_SUB_AGENT_GENERAL.tools).toEqual({ mode: 'all' });
    expect(BUILTIN_SUB_AGENT_GENERAL.source).toBe('builtin');
    expect(BUILTIN_SUB_AGENT_GENERAL.enabled).toBe(true);
    // 可见性：两条都可见（isSubAgentVisible）。
    for (const def of BUILTIN_SUB_AGENTS) expect(isSubAgentVisible(def)).toBe(true);
  });

  it('POO-608：isReservedSubAgentName 第二参 = 生效官方清单（未传回落兜底名单）', () => {
    // 生效清单里有「定方案」时它算保留名；清单外的不算。
    expect(isReservedSubAgentName('定方案', ['定方案', '核对纪要'], BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName('定方案! ', ['定方案', '核对纪要'], BUILTIN_SUB_AGENT_NAMES)).toBe(true); // 归一后相等
    expect(isReservedSubAgentName('核对引用', ['定方案', '核对纪要'], BUILTIN_SUB_AGENT_NAMES)).toBe(false);
    // 传入生效清单即以它为准（下发清单是生效事实）——内置两条不在清单内时
    // 不再保留。
    expect(isReservedSubAgentName('探查', ['定方案'], BUILTIN_SUB_AGENT_NAMES)).toBe(false);
    // 未传生效清单回落兜底名单（内置两条，R3 起经参数传入）。
    expect(isReservedSubAgentName('探查', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName('通用', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(true);
    expect(isReservedSubAgentName('定方案', undefined, BUILTIN_SUB_AGENT_NAMES)).toBe(false);
  });
});

describe('POO-608 — SA-C1-12 工具清单三派生（resolve / derive / strip）', () => {
  const FOUR: SubAgentToolSelection = { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] };
  const SEVEN_ORDER: SubAgentToolSelection = { mode: 'custom', names: ['bash', 'write', 'edit', 'ls', 'find', 'grep', 'read'] };

  it('resolveSubAgentToolKinds：all 与自定义七项全选拉出同一清单（SA-C1-12）', () => {
    expect(resolveSubAgentToolKinds({ mode: 'all' })).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
    expect(resolveSubAgentToolKinds(SEVEN_ORDER)).toEqual(resolveSubAgentToolKinds({ mode: 'all' })); // 乱序输入归一
  });

  it('resolveSubAgentToolKinds：custom 去重、排规范序、未知名剔除；空清单得空集', () => {
    expect(resolveSubAgentToolKinds({ mode: 'custom', names: ['read', 'bash', 'read', 'nope'] as unknown as typeof FOUR.names }))
      .toEqual(['read', 'bash']);
    expect(resolveSubAgentToolKinds({ mode: 'custom', names: [] })).toEqual([]);
  });

  it('deriveDelegateCapabilityFromTools：含 bash 为 bash、含 edit/write 为 write、否则 read', () => {
    expect(deriveDelegateCapabilityFromTools({ mode: 'all' })).toBe('bash');
    expect(deriveDelegateCapabilityFromTools({ mode: 'custom', names: ['read', 'bash'] })).toBe('bash');
    expect(deriveDelegateCapabilityFromTools({ mode: 'custom', names: ['read', 'edit', 'write'] })).toBe('write');
    expect(deriveDelegateCapabilityFromTools({ mode: 'custom', names: ['edit'] })).toBe('write');
    expect(deriveDelegateCapabilityFromTools(FOUR)).toBe('read');
    expect(deriveDelegateCapabilityFromTools({ mode: 'custom', names: [] })).toBe('read'); // 空清单退化只读
  });

  it('stripDelegateWriteShellTools：剥 edit/write/bash，其余不动，结果可以为空（只紧不松）', () => {
    expect(stripDelegateWriteShellTools({ mode: 'all' })).toEqual(['read', 'grep', 'find', 'ls']);
    expect(stripDelegateWriteShellTools({ mode: 'custom', names: ['read', 'bash'] })).toEqual(['read']);
    expect(stripDelegateWriteShellTools({ mode: 'custom', names: ['bash'] })).toEqual([]); // 只勾命令：剥空，不补读
    expect(stripDelegateWriteShellTools({ mode: 'custom', names: ['edit', 'write'] })).toEqual([]);
  });
});

describe('POO-608 — cleanSubAgentDescription / isSubAgentVisible / validateSubAgentDraft', () => {
  it('cleanSubAgentDescription 基本形：折空白、剥控制符、拒空与尖括号、码点截 120', () => {
    expect(cleanSubAgentDescription('找事实：东西在哪、有没有、原文是什么，带出处'))
      .toEqual({ ok: true, value: '找事实：东西在哪、有没有、原文是什么，带出处' });
    expect(cleanSubAgentDescription('a \u200B b')).toEqual({ ok: true, value: 'a b' }); // ZWSP 剥除
    expect(cleanSubAgentDescription('')).toEqual({ ok: false, reason: 'description_required' });
    expect(cleanSubAgentDescription('<script>')).toEqual({ ok: false, reason: 'description_forbidden_chars' });
    const cleaned = cleanSubAgentDescription('文'.repeat(121));
    expect(cleaned.ok).toBe(true);
    if (cleaned.ok) expect(Array.from(cleaned.value)).toHaveLength(120);
  });

  it('isSubAgentVisible：builtin/delivered 恒可见；user 看启用位；deposit 恒不可见', () => {
    const base = { name: 'x', capability: 'read', tier: 'runner', brief: 'b', layer: 'user', createdAt: 1, tools: { mode: 'all' } } as const;
    expect(isSubAgentVisible({ ...base, source: 'builtin' })).toBe(true);
    expect(isSubAgentVisible({ ...base, source: 'delivered' })).toBe(true);
    expect(isSubAgentVisible({ ...base, source: 'user', enabled: true })).toBe(true);
    expect(isSubAgentVisible({ ...base, source: 'user', enabled: undefined })).toBe(true); // 缺省＝启用
    expect(isSubAgentVisible({ ...base, source: 'user', enabled: false })).toBe(false);
    expect(isSubAgentVisible({ ...base, source: 'deposit', enabled: true })).toBe(false);
  });

  it('validateSubAgentDraft：闭合词表逐类断言（期望值独立手写）', () => {
    const valid = { name: '核对引用', description: '找事实：东西在哪、有没有、原文是什么，带出处', brief: 'Step by step, cite sources.', tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] } as const };
    expect(validateSubAgentDraft(valid)).toEqual([]);
    // name 三类。
    expect(validateSubAgentDraft({ ...valid, name: '   ' })).toEqual([{ field: 'name', reason: 'name_required' }]);
    expect(validateSubAgentDraft({ ...valid, name: 'a'.repeat(61) })).toEqual([{ field: 'name', reason: 'name_too_long' }]);
    expect(validateSubAgentDraft({ ...valid, name: '尖<括>号' })).toEqual([{ field: 'name', reason: 'name_unpublishable' }]);
    // description 两类（too_long 是清洗截断后的防御分支，正常路径只有两类）。
    expect(validateSubAgentDraft({ ...valid, description: '   ' })).toEqual([{ field: 'description', reason: 'description_required' }]);
    expect(validateSubAgentDraft({ ...valid, description: '含<尖括号' })).toEqual([{ field: 'description', reason: 'description_forbidden_chars' }]);
    // brief 两类（自由文本 ≤8000 码点）。
    expect(validateSubAgentDraft({ ...valid, brief: '  ' })).toEqual([{ field: 'brief', reason: 'brief_required' }]);
    expect(validateSubAgentDraft({ ...valid, brief: '文'.repeat(8001) })).toEqual([{ field: 'brief', reason: 'brief_too_long' }]);
    // tools：custom 空清单非法；未知名剔空同罪；all 合法。
    expect(validateSubAgentDraft({ ...valid, tools: { mode: 'custom', names: [] } })).toEqual([{ field: 'tools', reason: 'tools_empty' }]);
    // 未知名（运行期可出现，类型面闭集）剔空 → tools_empty。
    const hostileTools = { ...valid.tools, names: ['nope'] } as unknown as typeof valid.tools;
    expect(validateSubAgentDraft({ ...valid, tools: hostileTools })).toEqual([{ field: 'tools', reason: 'tools_empty' }]);
    expect(validateSubAgentDraft({ ...valid, tools: { mode: 'all' } })).toEqual([]);
    // reserved / duplicate 需要跨条目上下文。
    expect(validateSubAgentDraft({ ...valid, name: '定方案' }, { officialNames: ['定方案', '核对纪要'] }))
      .toEqual([{ field: 'name', reason: 'reserved_name' }]);
    // R3 复审回炉：fail-closed 缺省——不传 context，内置两条仍判保留。
    expect(validateSubAgentDraft({ ...valid, name: '探查' })).toEqual([{ field: 'name', reason: 'reserved_name' }]);
    expect(validateSubAgentDraft({ ...valid, name: '通用' })).toEqual([{ field: 'name', reason: 'reserved_name' }]);
    // 只传 takenNames 不传 fallbackNames：保留名缺省兜底仍生效（探查 ∉ takenNames，不掺 duplicate）。
    expect(validateSubAgentDraft({ ...valid, name: '探查' }, { takenNames: ['核对引用'] }))
      .toEqual([{ field: 'name', reason: 'reserved_name' }]);
    expect(validateSubAgentDraft(valid, { officialNames: ['定方案', '核对纪要'] }))
      .toEqual([]); // 名字不在官方面上：不误报
    expect(validateSubAgentDraft(valid, { takenNames: ['核对引用'] }))
      .toEqual([{ field: 'name', reason: 'duplicate_name' }]);
    // 多字段独立判定：一处不合规不掩盖另一处。
    expect(validateSubAgentDraft({ ...valid, name: '', description: '', brief: '' })).toEqual([
      { field: 'name', reason: 'name_required' },
      { field: 'description', reason: 'description_required' },
      { field: 'brief', reason: 'brief_required' },
    ]);
  });
});

describe('类型面（编译期形状；运行期抽样钉磁盘文件形状）', () => {
  it('卡 B 审查：SUB_AGENT_NAME_MAX_CHARS 引用契约层 agent 名上限（同一个 60，不漂移）', () => {
    expect(SUB_AGENT_NAME_MAX_CHARS).toBe(DELEGATE_AGENT_NAME_MAX_CHARS);
    expect(SUB_AGENT_NAME_MAX_CHARS).toBe(60);
  });

  it('SubAgentLibraryFile 磁盘形状字段在位（v=1 / layer / scope / revision / agents / dismissed）', () => {
    const file: SubAgentLibraryFile = {
      v: 1,
      layer: 'personal',
      scope: { accountId: 'a', productSpaceId: 's', workspaceId: 'w' },
      revision: 1,
      updatedAt: 1_000,
      agents: [] as SubAgentDefinition[],
      dismissed: [],
    };
    expect(file.v).toBe(1);
    expect(file.layer).toBe('personal');
    expect(file.scope.projectId).toBeUndefined();
    // 证据样例上限常量在位（≤3）。
    expect(SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX).toBe(3);
  });
});
