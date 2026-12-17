/**
 * Contract tests for the browser fast decider (POO-113 P1).
 *
 * Covers the five hard constraints from the accepted plan:
 *  1. verb menu generated from BROWSER_TOOL_ACTION_MENU (single source)
 *  2. substep is required by the prompt contract
 *  3. fuse normalization + isExecutable validation
 *  4. per-path timeout / failure degrades, never throws
 *  5. suggestions only — decideFastAction returns text, executes nothing
 * Plus dangerous-action detection and the agreement gate.
 */

import { describe, it, expect } from 'bun:test';
import {
  BROWSER_TOOL_ACTION_MENU,
} from '../browser-tool-runtime.ts';
import {
  DEFAULT_DANGEROUS_PATTERN,
  fuseCommand,
  parseFastCommand,
  isExecutableCommand,
  isDangerousCommand,
  FAST_DECIDER_VERBS,
  buildFastDeciderSystemPrompt,
  buildFastDeciderUserPrompt,
  decideFastAction,
  type FastDeciderEndpoint,
  type FastDeciderInput,
} from '../browser-fast-decider.ts';
import {
  ACT_AUTO_EXECUTE_VERBS,
  NEVER_AUTO_VERBS,
  DEFAULT_DANGEROUS_PATTERN as POLICY_DANGEROUS_PATTERN,
  agreementBlock,
} from '../browser-agreement-policy.ts';

const SNAP = [
  'URL: https://app.example.com/settings',
  'Title: Settings',
  'Elements (3):',
  '  @e1 [textbox] "Email"',
  '  @e4 [button] "Save changes"',
  '  @e5 [link] "Cancel"',
].join('\n');

const INPUT: FastDeciderInput = { snapshotText: SNAP, substep: '点击「Save changes」按钮' };

function endpoint(name: 'A' | 'B', model = 'deepseek-flash'): FastDeciderEndpoint {
  return { name, baseUrl: 'https://api.example.com', model, apiKey: 'k' };
}

function fetchReplying(contentPerModel: Record<string, string>): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    const content = contentPerModel[body.model] ?? 'click @e5';
    return new Response(JSON.stringify({
      choices: [{ message: { content } }],
    }), { status: 200 });
  }) as unknown as typeof fetch;
}

// ============================================================================
// Constraint 1 — menu single source
// ============================================================================

describe('browser fast decider contract', () => {
  it('action menu covers the verbs the runtime help documents (upload lesson)', () => {
    const menu = BROWSER_TOOL_ACTION_MENU.join(' ');
    for (const verb of ['click', 'fill', 'select', 'upload', 'scroll', 'key', 'navigate', 'done', 'fail']) {
      expect(menu).toContain(verb);
    }
  });

  it('FAST_DECIDER_VERBS derives from the action menu', () => {
    expect(FAST_DECIDER_VERBS).toContain('click');
    expect(FAST_DECIDER_VERBS).toContain('upload');
    expect(FAST_DECIDER_VERBS).not.toContain('drag'); // menu-only verbs, not full runtime surface
  });

  it('system prompt embeds the generated menu (constraint 1)', () => {
    const prompt = buildFastDeciderSystemPrompt();
    for (const entry of BROWSER_TOOL_ACTION_MENU) {
      expect(prompt).toContain(entry);
    }
  });

  // ==========================================================================
  // Constraint 2 — substep required
  // ==========================================================================

  it('user prompt carries the substep, never plans alone (constraint 2)', () => {
    const prompt = buildFastDeciderUserPrompt(INPUT);
    expect(prompt).toContain(INPUT.substep);
    expect(prompt).toContain('主模型规划的当前子步骤');
  });

  // ==========================================================================
  // Constraint 3 — fuse + isExecutable
  // ==========================================================================

  it('fuses Chinese verbs measured from GLM-family outputs', () => {
    expect(fuseCommand('点击 @e4')).toBe('click @e4');
    expect(fuseCommand('上传 @e3 /tmp/a.pdf')).toBe('upload @e3 /tmp/a.pdf');
    expect(fuseCommand('已完成')).toBe('done');
    expect(fuseCommand('按 Enter 键')).toBe('key Enter');
    expect(fuseCommand('`click @e4`')).toBe('click @e4');
  });

  it('rejects multi-line and empty output', () => {
    expect(fuseCommand('fill @e2 报告\n设置 file-input @e3')).toBeNull();
    expect(fuseCommand('   ')).toBeNull();
    expect(fuseCommand(null)).toBeNull();
  });

  it('isExecutable requires a menu verb and a ref present in the snapshot', () => {
    expect(isExecutableCommand('click @e4', SNAP)).toBeTrue();
    expect(isExecutableCommand('click @e99', SNAP)).toBeFalse(); // ref not in snapshot
    expect(isExecutableCommand('hover @e4', SNAP)).toBeFalse();  // verb not in menu
    expect(isExecutableCommand('done', SNAP)).toBeTrue();
  });

  it('parseFastCommand extracts verb and ref', () => {
    expect(parseFastCommand('fill @e1 test@example.com')).toEqual({ verb: 'fill', ref: '@e1' });
    expect(parseFastCommand('done')).toEqual({ verb: 'done', ref: null });
  });

  it('flags dangerous click targets by element name (default blacklist)', () => {
    expect(isDangerousCommand('click @e4', SNAP)).toBeTrue();   // "Save changes"
    expect(isDangerousCommand('click @e5', SNAP)).toBeFalse();  // "Cancel"
    expect(isDangerousCommand('fill @e1 x', SNAP)).toBeFalse(); // non-click
    expect(isDangerousCommand('navigate https://x.com', SNAP)).toBeTrue();
  });

  // ==========================================================================
  // Constraints 4+5 — decideFastAction: agreement gate, degradation, no execution
  // ==========================================================================

  it('both paths agree → suggestedCommand with agreement=both', async () => {
    const result = await decideFastAction(INPUT,
      [endpoint('A'), { ...endpoint('B'), model: 'glm-5.3-flashx' }],
      { timeoutMs: 2000, fetchImpl: fetchReplying({ 'deepseek-flash': 'click @e4', 'glm-5.3-flashx': '点击 @e4' }) });
    expect(result.suggestedCommand).toBe('click @e4');
    expect(result.agreement).toBe('both');
    expect(result.paths).toHaveLength(2);
    expect(result.paths.every((p) => p.error === undefined)).toBeTrue();
  });

  it('paths disagree → no reliable suggestion', async () => {
    const result = await decideFastAction(INPUT,
      [endpoint('A'), { ...endpoint('B'), model: 'glm-5.3-flashx' }],
      { timeoutMs: 2000, fetchImpl: fetchReplying({ 'deepseek-flash': 'click @e4', 'glm-5.3-flashx': 'click @e5' }) });
    expect(result.agreement).toBe('none');
    expect(result.suggestedCommand).toBeNull();
  });

  it('invalid ref from one path counts as that path failing (constraint 3 in the gate)', async () => {
    const result = await decideFastAction(INPUT,
      [endpoint('A'), { ...endpoint('B'), model: 'glm-5.3-flashx' }],
      { timeoutMs: 2000, fetchImpl: fetchReplying({ 'deepseek-flash': 'click @e4', 'glm-5.3-flashx': 'click @e77' }) });
    expect(result.agreement).toBe('single-A');
    expect(result.suggestedCommand).toBe('click @e4');
  });

  it('path failure (http error) degrades instead of throwing (constraint 4)', async () => {
    const failing: typeof fetch = (async () =>
      new Response('{"error":"boom"}', { status: 500 })) as unknown as typeof fetch;
    const result = await decideFastAction(INPUT,
      [endpoint('A'), endpoint('B')],
      { timeoutMs: 2000, fetchImpl: failing });
    expect(result.suggestedCommand).toBeNull();
    expect(result.agreement).toBe('none');
    expect(result.paths.every((p) => p.error)).toBeTrue();
  });

  it('rate-limited path retries once then succeeds', async () => {
    let calls = 0;
    const flaky: typeof fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response('rate', { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'click @e4' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await decideFastAction(INPUT, [endpoint('A')], { timeoutMs: 2000, fetchImpl: flaky });
    expect(result.suggestedCommand).toBe('click @e4');
    expect(calls).toBe(2);
  });

  it('dangerous agreed suggestion is flagged (informational in P1)', async () => {
    const result = await decideFastAction(INPUT,
      [endpoint('A'), { ...endpoint('B'), model: 'glm-5.3-flashx' }],
      { timeoutMs: 2000, fetchImpl: fetchReplying({ 'deepseek-flash': 'click @e4', 'glm-5.3-flashx': 'click @e4' }) });
    expect(result.suggestedCommand).toBe('click @e4');
    expect(result.dangerous).toBeTrue();
  });

  it('preserves value bytes and rejects different scroll/key/value arguments as agreement', async () => {
    expect(fuseCommand('fill @e1 Ab  Cd')).toBe('fill @e1 Ab  Cd');
    for (const [a, b] of [
      ['scroll down 500', 'scroll up 500'], ['key Enter', 'key Escape'],
      ['fill @e1 Secret', 'fill @e1 secret'], ['fill @e1 a  b', 'fill @e1 a b'],
    ]) {
      const result = await decideFastAction(INPUT, [endpoint('A', 'a'), endpoint('B', 'b')],
        { timeoutMs: 1000, fetchImpl: fetchReplying({ a: a!, b: b! }) });
      expect(result.agreement).toBe('none');
      expect(result.suggestedCommand).toBeNull();
    }
  });

  it('rejects missing command arguments rather than returning executable advice', () => {
    for (const cmd of ['click', 'fill @e1', 'upload', 'select @e1', 'key', 'scroll down', 'click @e4 garbage']) {
      expect(isExecutableCommand(cmd, SNAP)).toBeFalse();
    }
  });

  it('aborts the HTTP request when the path deadline expires', async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl = ((_: unknown, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise<Response>(() => {});
    }) as typeof fetch;
    const result = await decideFastAction(INPUT, [endpoint('A')], { timeoutMs: 30, fetchImpl });
    expect(signal?.aborted).toBeTrue();
    expect(result.paths[0]?.error).toContain('timeout');
  });
});

// ============================================================================
// POO-400 — the zero-dependency agreement policy shared with the
// authorization core's second gate
// ============================================================================

describe('browser agreement policy (POO-400)', () => {
  it('re-exports the identical default dangerous pattern from the policy module', () => {
    expect(DEFAULT_DANGEROUS_PATTERN).toBe(POLICY_DANGEROUS_PATTERN);
    for (const word of ['保存', '删除', '移除', '提交', '确认', '支付', '付款', '结算', '购买', '下单', '预订', '退出登录', '发送', '转账', '注销']) {
      expect(POLICY_DANGEROUS_PATTERN.test(word)).toBeTrue();
    }
    for (const word of ['save', 'delete', 'remove', 'submit', 'confirm', 'pay', 'checkout', 'sign out', 'transfer']) {
      expect(POLICY_DANGEROUS_PATTERN.test(word)).toBeTrue();
    }
    expect(POLICY_DANGEROUS_PATTERN.test('收起产品面板')).toBeFalse();
  });

  it('agreementBlock short-circuits: never_automatic, navigation, dangerous_word, null', () => {
    for (const verb of NEVER_AUTO_VERBS) expect(agreementBlock(verb, 'x', '', [])).toBe('never_automatic');
    // navigation is off the auto whitelist, so it short-circuits as never_automatic
    expect(agreementBlock('navigate', '', 'https://x.test', [])).toBe('never_automatic');
    expect(agreementBlock('click-at', 'x', '', [])).toBe('never_automatic');
    expect(agreementBlock('done', '', '', [])).toBe('never_automatic');
    // dangerous target / argument / admin word
    expect(agreementBlock('click', '保存', '', [])).toBe('dangerous_word');
    expect(agreementBlock('fill', '备注', '请支付订单', [])).toBe('dangerous_word');
    expect(agreementBlock('key', '', 'Delete', [])).toBe('dangerous_word');
    expect(agreementBlock('click', '发布按钮', '', ['发布'])).toBe('dangerous_word');
    // clean verdicts
    expect(agreementBlock('click', '收起产品面板', '', [])).toBeNull();
    expect(agreementBlock('scroll', '', '', [])).toBeNull();
    expect(agreementBlock('key', '', 'Escape', [])).toBeNull();
    expect(agreementBlock('fill', '搜索框', 'hello world', [])).toBeNull();
  });

  it('the auto whitelist and the never-auto set are disjoint', () => {
    expect([...ACT_AUTO_EXECUTE_VERBS].sort()).toEqual(['click', 'fill', 'key', 'scroll', 'select']);
    expect([...NEVER_AUTO_VERBS].sort()).toEqual(['drag', 'evaluate', 'upload']);
    for (const verb of NEVER_AUTO_VERBS) expect(ACT_AUTO_EXECUTE_VERBS).not.toContain(verb);
  });
});
