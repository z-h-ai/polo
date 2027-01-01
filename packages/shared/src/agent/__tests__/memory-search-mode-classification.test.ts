/**
 * POO-260 批 3 真机修复（P1-① 终轮必修）— memory_search 的模式分类：
 *
 * memory_search 是 safeMode 'allow'＋readOnly 的只读检索，与 call_llm 同一
 * 权限面：所有模式（Explore 只读 / ask / allow-all / 计划叠加层开）都应放行。
 * 修前 mode-manager 的只读分类允许集（:2237 起）漏声明 allowMemoryTools →
 * memory_search 被当会话「写」分类：ask 模式每次检索弹确认卡（PROMPT
 * mcp_mutation）、计划叠加层开着直接 BLOCK「Session configuration changes
 * are blocked in Plan mode」——P1-① 注册面修完真机立刻撞上（POO-214 教训：
 * 漏声明＝只读检索被当写入拦）。
 *
 * 红绿：漏声明形态（本测试去 allowMemoryTools 的对照查找）memory_search 不在
 * 只读集 → ask 返回 PROMPT；修复后 ask/plan/allow-all 全放行。
 */
import { describe, it, expect } from 'bun:test';
import { shouldAllowToolInMode, READ_ONLY_PROBE, type PermissionMode } from '../../agent/mode-manager.ts';
import { getSessionSafeAllowedToolNames } from '@polo-ai/session-tools-core';

const TOOL = 'mcp__session__memory_search';
const INPUT = { query: '排期', scope: 'global' };

/** mode-manager :2237 只读分类调用的精确复刻（修复后形态）。 */
function safeAllowedWithMemory(): Set<string> {
  return getSessionSafeAllowedToolNames({
    prefix: 'mcp__session__',
    allowRequestUserInput: true,
    allowRenderUi: true,
    allowGenerateApp: true,
    allowProjectContext: true,
    allowFeishuConnectorTools: true,
    allowDingtalkConnectorTools: true,
    allowWecomConnectorTools: true,
    includeLoadTools: true,
    allowProjectAutomations: true,
    allowDelegate: true,
    allowPlanModeRequest: true,
    allowPoloCapabilities: true,
    allowMemoryTools: true,
  });
}

/** 修前形态（漏 allowMemoryTools）——红绿对照的变异面。 */
function safeAllowedWithoutMemory(): Set<string> {
  return getSessionSafeAllowedToolNames({
    prefix: 'mcp__session__',
    allowRequestUserInput: true,
    allowRenderUi: true,
    allowGenerateApp: true,
    allowProjectContext: true,
    allowFeishuConnectorTools: true,
    allowDingtalkConnectorTools: true,
    allowWecomConnectorTools: true,
    includeLoadTools: true,
    allowProjectAutomations: true,
    allowDelegate: true,
    allowPlanModeRequest: true,
    allowPoloCapabilities: true,
  });
}

describe('POO-260 批 3 真机修复 — memory_search 模式分类（只读集声明）', () => {
  it('修复后形态：memory_search 在只读分类允许集内', () => {
    expect(safeAllowedWithMemory().has(TOOL)).toBe(true);
  });

  it('红对照：漏声明的修前形态不在允许集内（证明声明承重）', () => {
    expect(safeAllowedWithoutMemory().has(TOOL)).toBe(false);
  });

  it('ask 模式放行且不弹确认卡（修前：PROMPT mcp_mutation）', () => {
    const result = shouldAllowToolInMode(TOOL, INPUT, 'ask');
    expect(result.allowed).toBe(true);
    if (result.allowed) {
      expect(result.requiresPermission).toBeFalsy();
    }
  });

  it('计划叠加层开 → 不 BLOCK（修前：Session configuration changes are blocked）', () => {
    const result = shouldAllowToolInMode(TOOL, INPUT, READ_ONLY_PROBE);
    expect(result.allowed).toBe(true);
  });

  it('allow-all（Execute）模式放行', () => {
    const result = shouldAllowToolInMode(TOOL, INPUT, 'allow-all');
    expect(result.allowed).toBe(true);
  });

  it('use_tool 派发内层同判（host 重分类走同一分类集）', () => {
    const unwrappedInput = { name: 'memory_search', args: INPUT };
    const viaDispatcher = shouldAllowToolInMode('mcp__session__use_tool', unwrappedInput, 'ask');
    expect(viaDispatcher.allowed).toBe(true);
  });
});
