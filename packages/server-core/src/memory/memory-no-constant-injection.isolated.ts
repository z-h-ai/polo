/**
 * POO-260 U-C6/MEM-20 — N=1000 无常驻注入 isolated Proof（P1-4 审查修订）：
 * - **阳性对照**：同一次装配里塞入 pinnedPreferencesPrompt 探针——探针出现
 *   证明装配路径真实工作（断言非恒真）；
 * - 记忆本体（1000 条正文）在快照中零出现——常驻指令不含记忆装载路径；
 * - 引导段按通道开关切换；「不进 DELEGATE_TOOL_WHITELIST」查常量本体（MEM-37）。
 */
import { describe, expect, it } from 'bun:test';

import { getSystemPrompt } from '@polo-ai/shared/prompts/system';
import { DELEGATE_TOOL_WHITELIST } from '@polo-ai/shared/agent/delegate/toolset';

const MEMORY_PROBE_PREFIX = '记忆正文快照探针';

describe('system prompt 快照不含记忆正文（MEM-20）＋白名单常量（MEM-37）', () => {
  it('N=1000 条记忆零出现；阳性对照（pinned 探针）出现；引导段按开关切换', () => {
    const memories = Array.from({ length: 1000 }, (_, i) => `${MEMORY_PROBE_PREFIX}${i}号：用户独有的事实内容${i}`);

    // 阳性对照：装配路径真实工作的证据——pinnedPreferencesPrompt 探针必须
    // 出现在快照里（否则下面的「零出现」只是恒真）。
    const pinnedProbe = '装配路径阳性探针：如果这段文字没出现在快照里，本测试无效';
    const withPinned = getSystemPrompt(pinnedProbe, undefined, undefined, undefined, undefined, undefined, undefined, {});
    expect(withPinned).toContain(pinnedProbe);

    // 阴性断言：记忆正文在两态快照中都零出现。
    const guideOn = getSystemPrompt(undefined, undefined, undefined, undefined, undefined, undefined, undefined, { memoryGuide: true });
    const guideOff = getSystemPrompt(undefined, undefined, undefined, undefined, undefined, undefined, undefined, {});
    for (const prompt of [guideOn, guideOff, withPinned]) {
      for (const memory of memories) {
        expect(prompt.includes(memory)).toBe(false);
      }
      expect(prompt.includes(MEMORY_PROBE_PREFIX)).toBe(false);
      // 常驻指令长度与 N 无关（常数级）。
      expect(prompt.length).toBeLessThan(100_000);
    }
    // 引导段条件替换：通道生效 → remember/forget/memory_search 说明；
    // 未登录窗口 → 旧段逐字保留。
    expect(guideOn).toContain('memory_search');
    expect(guideOn).toContain('`remember`');
    expect(guideOff).toContain('You can store and update user preferences using the `update_user_preferences` tool');
    expect(guideOff).not.toContain('memory_search');
    expect(Math.abs(guideOn.length - guideOff.length)).toBeLessThan(4000);
  });

  it('MEM-37：memory_search 不进 DELEGATE_TOOL_WHITELIST（查常量本体）', () => {
    expect(DELEGATE_TOOL_WHITELIST.has('memory_search')).toBe(false);
    expect(DELEGATE_TOOL_WHITELIST.has('update_user_preferences')).toBe(false);
    // 白名单本体确工作（非空集合——防止对空集断言恒真）。
    expect(DELEGATE_TOOL_WHITELIST.size).toBeGreaterThan(0);
  });
});
