/**
 * POO-614 — delegate 静态描述金样（SA-C6-01/04 的静态半边）。
 *
 * 本卡把官方清单段交给 buildDelegateToolDescription 在两通道装配点追加
 * （shared 侧测试钉拼接与跨通道字节相等）；这里钉静态文本本身：
 * - 改写后的 capability 规则行与 agent 规则行逐字节金样（期望值独立手写，
 *   不从被测文本反推）；
 * - 不再出现「裁判无笔」「brain library」和任何写死的条目名（探查/通用
 *   只能经清单段出现，静态文本一个都不提）；
 * - 两处 describe 与静态描述同步（plan/ask 措辞、exact-name 措辞）。
 */

import { describe, expect, it } from 'bun:test';
import { DelegateSchema, TOOL_DESCRIPTIONS } from './tool-defs.ts';

const DESCRIPTION = TOOL_DESCRIPTIONS.delegate;

/** 改写后的 capability 规则行（金样，独立手写）。 */
const CAPABILITY_RULE_GOLD = "- 'capability' picks the sub-brain's tools BY TASK TYPE: 'read' (default) for verification/research items — read, search, list, connected data sources only; 'write' for organizing material or drafting documents — the read tools plus edit/write on files inside the working directory; 'bash' for items that must run commands — the write tools plus shell commands (cwd pinned to the working directory). The file fence binds the FILE tools: read/edit/write paths outside the working directory are denied and reported back. A 'bash' brain's commands themselves are NOT path-fenced — they run like the main session's own commands (full host reach, network included). A named sub-agent's tools and tier come from its definition, not from 'capability' — a judgment or review sub-agent may legitimately run read-only shell commands. In plan mode or ask mode every sub-brain is pinned to 'read' regardless of what you ask for.";

/** 改写后的 agent 规则行（金样，独立手写）。 */
const AGENT_RULE_GOLD = "- 'agent' names a sub-agent by EXACT name. Official sub-agents are listed in the 'Named sub-agents' section at the end of this description; sub-agents the user created are listed in the <sub_agents> block at the end of the user message when present. When you pass 'agent', omit 'tier' — the sub-agent's definition supplies tier and capability, and an explicitly conflicting 'tier'/'capability' is rejected rather than silently replaced. 'title' and 'task' remain required. Omitting 'agent' changes nothing: dispatch stays plain tier-based.";

describe('POO-614 delegate 静态描述金样', () => {
  it('capability 规则行逐字节等于金样（裁判句已换、plan/ask 措辞已换）', () => {
    const line = DESCRIPTION.split('\n').find(l => l.startsWith("- 'capability'"));
    expect(line).toBe(CAPABILITY_RULE_GOLD);
  });

  it('agent 规则行逐字节等于金样（官方清单指向本描述段、自建指向 <sub_agents> 块）', () => {
    const line = DESCRIPTION.split('\n').find(l => l.startsWith("- 'agent'"));
    expect(line).toBe(AGENT_RULE_GOLD);
  });

  it('不再出现 referee / brain library / 写死的条目名（SA-C6-04 静态半边）', () => {
    expect(DESCRIPTION).not.toContain('referee');
    expect(DESCRIPTION).not.toContain('brain library');
    // 条目名只能由清单段（生成函数）给出——静态文本一个名字都不提。
    expect(DESCRIPTION).not.toContain('探查');
    expect(DESCRIPTION).not.toContain('通用');
    expect(DESCRIPTION).not.toContain('定方案');
  });

  it('三处 describe 与静态描述同步（agent exact-name、capability plan/ask；tier 不涉旧口径）', () => {
    const agent = DelegateSchema.shape.agent.description;
    expect(agent).toContain('EXACT name');
    expect(agent).not.toContain('stored');
    const capability = DelegateSchema.shape.capability.description;
    expect(capability).toContain("In plan mode or ask mode the capability is pinned to 'read'");
    expect(capability).not.toContain('safe/ask');
    expect(DelegateSchema.shape.tier.description).toContain("Required unless 'agent' is given");
  });
});
