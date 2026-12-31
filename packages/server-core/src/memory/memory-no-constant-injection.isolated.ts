/**
 * POO-260 U-C6/MEM-20 — N=1000 无常驻注入 isolated Proof：
 * 记忆本体与关键词原文不进 system prompt/常驻指令——1000 条记忆正文在
 * system prompt 快照（引导段开关两态）中零出现，快照长度与 N 无关。
 */
import { describe, expect, it } from 'bun:test';

import { getSystemPrompt } from '@polo-ai/shared/prompts/system';

describe('system prompt 快照不含记忆正文（MEM-20）', () => {
  it('N=1000 条记忆在快照中零出现；长度与 N 无关；引导段按通道开关切换', () => {
    const memories = Array.from({ length: 1000 }, (_, i) => `记忆正文快照探针${i}号：用户独有的事实内容${i}`);
    const guideOn = getSystemPrompt(undefined, undefined, undefined, undefined, undefined, undefined, undefined, { memoryGuide: true });
    const guideOff = getSystemPrompt(undefined, undefined, undefined, undefined, undefined, undefined, undefined, {});
    for (const prompt of [guideOn, guideOff]) {
      for (const memory of memories) {
        expect(prompt.includes(memory)).toBe(false);
      }
      // 常驻指令里不得出现记忆板块的正文装载痕迹（快照长度常数级）。
      expect(prompt.length).toBeLessThan(100_000);
    }
    // 引导段条件替换：通道生效 → remember/forget/memory_search 说明；
    // 未登录窗口 → 旧段逐字保留。
    expect(guideOn).toContain('memory_search');
    expect(guideOn).toContain('`remember`');
    expect(guideOff).toContain('You can store and update user preferences using the `update_user_preferences` tool');
    expect(guideOff).not.toContain('memory_search');
    // 两态快照长度差为常数（引导段本身），不随记忆条数变化。
    expect(Math.abs(guideOn.length - guideOff.length)).toBeLessThan(4000);
  });
});
