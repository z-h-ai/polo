/**
 * POO-608 — delegate 工具描述的官方清单段生成（SA-C1-11）
 *
 * buildDelegateToolDescription(base, roster)：兜底两条时输出＝静态描述 +
 * 段头 + 两行 + 段尾的拼接，两行与 formatSubAgentLine 逐字节相等；清单为
 * 空时输出防御句。期望值（段头/段尾/防御句/两行）独立手写，不从被测函数
 * 反推。
 */
import { describe, expect, it } from 'bun:test';
import { buildDelegateToolDescription } from '../delegate/delegate-tool-description.ts';
import { formatSubAgentLine } from '../delegate/library/catalog.ts';
import { BUILTIN_SUB_AGENT_GENERAL, BUILTIN_SUB_AGENT_SCOUT } from '../delegate/library/builtin-agents.ts';
import type { SubAgentDefinition } from '../delegate/library/types.ts';

const BASE = 'Dispatch a one-shot sub-brain. (static part — passed through byte for byte)';

describe('buildDelegateToolDescription — 兜底两条（SA-C1-11）', () => {
  it('输出 = 静态描述 + 段头 + 两行 + 段尾的拼接（期望值独立手写）', () => {
    const expected = [
      BASE,
      'Named sub-agents (official; pass one as \'agent\'):',
      '- 探查 — fast model · read-only — 找事实：东西在哪、有没有、原文是什么，带出处',
      '- 通用 — fast model · file-write plus shell — 必须运行命令、脚本或测试才能完成的活',
      'Each line: name — model class (strong|fast) · tools — when to use it. A sub-agent can use ONLY the tools its line lists. A line that says "read-only plus shell" can inspect with commands (for example read-only git commands) but has no file-editing tools: when a change is needed, hand over the material itself and never ask it to modify files.',
    ].join('\n');
    expect(buildDelegateToolDescription(BASE, [BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL])).toBe(expected);
  });

  it('两行与 formatSubAgentLine 逐字节相等（目录行共用同一渲染函数）', () => {
    const description = buildDelegateToolDescription(BASE, [BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL]);
    const lines = description.split('\n');
    expect(lines[2]).toBe(formatSubAgentLine(BUILTIN_SUB_AGENT_SCOUT));
    expect(lines[3]).toBe(formatSubAgentLine(BUILTIN_SUB_AGENT_GENERAL));
    // base 原样前置：本函数不改写静态描述一个字节。
    expect(lines[0]).toBe(BASE);
  });

  it('清单为空：输出防御句 Named sub-agents: none available — dispatch by tier.', () => {
    expect(buildDelegateToolDescription(BASE, [])).toBe(`${BASE}\nNamed sub-agents: none available — dispatch by tier.`);
    expect(buildDelegateToolDescription(BASE, [])).not.toContain('Named sub-agents (official');
  });
});

describe('buildDelegateToolDescription — 下发清单形状（C4/C6 的尺子）', () => {
  it('N 条下发：顺序同 roster，行内容与 formatSubAgentLine 逐字节相等', () => {
    const delivered: SubAgentDefinition[] = [
      {
        id: 'ag-1', name: '定方案', description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
        capability: 'read', tier: 'gatekeeper', tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
        brief: 'b', source: 'delivered', enabled: true, layer: 'user', createdAt: 0,
      },
      BUILTIN_SUB_AGENT_SCOUT,
    ];
    const description = buildDelegateToolDescription(BASE, delivered);
    const lines = description.split('\n');
    expect(lines).toHaveLength(2 + delivered.length + 1);
    expect(lines[2]).toBe('- 定方案 — strong model · read-only plus shell — 需求清楚后比较做法、拿定主意，给出别人照着做的结论');
    expect(lines[3]).toBe(formatSubAgentLine(BUILTIN_SUB_AGENT_SCOUT));
  });

  it('确定性：同输入恒同输出（清单签名进缓存键的前提）', () => {
    const a = buildDelegateToolDescription(BASE, [BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL]);
    const b = buildDelegateToolDescription(BASE, [BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL]);
    expect(a).toBe(b);
  });
});
