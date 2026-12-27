/**
 * POO-556 脑库（POO-554 卡 A）— 归一化分桶键、沉淀 brief 固定模板与
 * 内置子智能体定义（LB-02 的类型面部分；协调器/存储/目录分别在卡 B/C/D）。
 */
import { describe, expect, it } from 'bun:test';
import { normalizeTitleKey, buildSubAgentBrief, sanitizeDepositName } from '../delegate/library/normalize.ts';
import {
  BUILTIN_SUB_AGENTS,
  BUILTIN_SUB_AGENT_SCOUT,
  BUILTIN_SUB_AGENT_GENERAL,
  BUILTIN_SUB_AGENT_NAME_KEYS,
  BUILTIN_SUB_AGENT_NAMES,
  isReservedSubAgentName,
} from '../delegate/library/builtin-agents.ts';
import {
  SUB_AGENT_NAME_MAX_CHARS,
  SUB_AGENT_BRIEF_MAX_CHARS,
  SUB_AGENT_EVIDENCE_SAMPLE_TITLES_MAX,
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

  it('保留键集合 = 内置名的归一键；内置名在集合内（卡 B 审查：改名为 NAME_KEYS，与卡 C 桶键划界）', () => {
    expect(BUILTIN_SUB_AGENT_NAMES).toEqual(['探查', '通用']);
    expect(BUILTIN_SUB_AGENT_NAME_KEYS).toEqual([normalizeTitleKey('探查'), normalizeTitleKey('通用')]);
    expect(BUILTIN_SUB_AGENT_NAME_KEYS).toContain('探查');
    for (const name of BUILTIN_SUB_AGENT_NAMES) {
      expect(BUILTIN_SUB_AGENT_NAME_KEYS).toContain(normalizeTitleKey(name));
    }
    // isReservedSubAgentName 按名字归一键比较：变形名撞内置保留名，无关名不撞。
    expect(isReservedSubAgentName('探查')).toBe(true);
    expect(isReservedSubAgentName(' 探查 ')).toBe(true);
    expect(isReservedSubAgentName('探查!')).toBe(true);
    expect(isReservedSubAgentName('通用')).toBe(true);
    expect(isReservedSubAgentName('核对引用')).toBe(false);
    expect(isReservedSubAgentName('')).toBe(false);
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
