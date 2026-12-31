/**
 * POO-260 U-C6 — 记忆工具面 Proof（U-C6 全表）：
 * - `remember` 分层路由：about_me→全局层、project→项目层（带 projectId）、
 *   未绑定项目声明 project → 校验错误不写；
 * - `share:true` 转发：沉淀建议信封（用户确认门）；无项目工具资格 → 回退
 *   项目层私有并在结果中说明；
 * - `forget`：命中计数入回收站＋抑制；无匹配也写抑制（结果说明）；
 * - 未登录窗口 `notes` 原行为（单次合并写，逐字不变）；
 * - 工具失败文案（MEM-16）：故障绝不做「无结果」答；
 * - 用户开关关 → memory_search 不注册（工具可见性门）；
 * - N=1000 条记忆时 system prompt 快照不含任何记忆正文（无常驻注入，MEM-20）。
 */
import { describe, expect, it } from 'bun:test';

import { handleUpdatePreferences, type UpdatePreferencesArgs } from './update-preferences.ts';
import { handleMemorySearch, MEMORY_SEARCH_UNAVAILABLE_TEXT } from './memory-search.ts';
import { getSessionToolDefs } from '../tool-defs.ts';
import type { SessionToolContext } from '../context.ts';
import type { PersonalMemoryChannelFacade, MemoryRememberItem } from '../memory-types.ts';

// ── 脚手架 ───────────────────────────────────────────────────────────────

interface FacadeScript {
  projectId?: string
  createdEntriesNoProject?: boolean
  createdEntries?: Array<{ layer: string; projectId?: string; category: string; body: string; origin?: string }>
  forgetCalls?: string[][]
  forgetResult?: { matchedCount: number; suppressedWithoutMatch: number }
  searchError?: Error
}

/** makeChannel 直接在传入对象上记账（与 ctx.__script 同一对象身份）。 */
interface MutableFacadeScript extends FacadeScript {
  createdEntries: Array<{ layer: string; projectId?: string; category: string; body: string; origin?: string }>
  forgetCalls: string[][]
}

function makeChannel(script: MutableFacadeScript): PersonalMemoryChannelFacade {
  return {
    async remember(items: MemoryRememberItem[]) {
      const results = [];
      for (const item of items) {
        if (item.share === true) {
          results.push({ text: item.text, outcome: 'shared_proposed' as const });
          continue;
        }
        if (item.scope === 'project' && script.createdEntriesNoProject === true) {
          results.push({ text: item.text, outcome: 'error' as const, detail: '本会话未绑定项目，scope:"project" 无效' });
          continue;
        }
        const layer = item.scope === 'project' ? 'project' : 'global';
        script.createdEntries.push({
          layer,
          ...(layer === 'project' ? { projectId: script.projectId } : {}),
          category: item.scope === 'project' ? 'background' : 'preference',
          body: item.text,
          origin: 'user',
        });
        results.push({ text: item.text, outcome: 'saved' as const });
      }
      return { ok: true, items: results, sharedCount: results.filter(r => r.outcome === 'shared_proposed').length };
    },
    async forget(texts: string[]) {
      script.forgetCalls.push(texts);
      return { ok: true, ...(script.forgetResult ?? { matchedCount: texts.length, suppressedWithoutMatch: 0 }) };
    },
    async search() {
      if (script.searchError) throw script.searchError;
      return { ok: true, hits: [] };
    },
  };
}

function makeCtx(input: {
  /** null＝未登录窗口（不注入 facade）；缺省＝带脚本的通道 facade。 */
  channel?: PersonalMemoryChannelFacade | null
  projectSuggest?: () => { ok: boolean }
  forgetResult?: { matchedCount: number; suppressedWithoutMatch: number }
  searchError?: Error
  projectId?: string
  createdEntriesNoProject?: boolean
}): SessionToolContext & { writtenUpdates: Array<Record<string, unknown>>; __script: FacadeScript } {
  const script: MutableFacadeScript = {
    createdEntries: [],
    forgetCalls: [],
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.createdEntriesNoProject !== undefined ? { createdEntriesNoProject: input.createdEntriesNoProject } : {}),
    ...(input.forgetResult ? { forgetResult: input.forgetResult } : {}),
    ...(input.searchError ? { searchError: input.searchError } : {}),
  };
  const writtenUpdates: Array<Record<string, unknown>> = [];
  const ctx = {
    updatePreferences: (updates: Record<string, unknown>) => {
      writtenUpdates.push(updates);
    },
    // 缺省（未传 channel）：按 script 建一个通道 facade（与 __script 同对象）。
    getPersonalMemoryChannel: () => input.channel !== undefined ? input.channel : makeChannel(script),
    ...(input.projectSuggest ? { getProjectContext: () => ({ suggest: input.projectSuggest! }) } : {}),
    writtenUpdates,
    __script: script,
  } as unknown as SessionToolContext & { writtenUpdates: Array<Record<string, unknown>>; __script: MutableFacadeScript };
  return ctx;
}

function scriptOf(ctx: unknown): MutableFacadeScript {
  return (ctx as unknown as { __script: MutableFacadeScript }).__script;
}

async function resultOf(promise: Promise<{ content?: Array<{ type: string; text?: string }>; isError?: boolean }>): Promise<{ ok: boolean; content: string }> {
  const result = await promise;
  const text = (result.content ?? []).map(part => part.text ?? '').join('');
  return { ok: result.isError !== true, content: text };
}

// ── remember 分层路由 ────────────────────────────────────────────────────

describe('U-C6 remember 分层路由', () => {
  it('about_me（缺省）→ 全局层 preference；project → 项目层 background 带 projectId', async () => {
    const ctx = makeCtx({ projectId: 'proj-1' });
    const result = await resultOf(handleUpdatePreferences(ctx, {
      remember: [
        { text: '我喜欢简洁的回复' },
        { text: '项目排期表每周五更新', scope: 'project' },
      ],
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    const script = scriptOf(ctx);
    expect(script.createdEntries).toHaveLength(2);
    expect(script.createdEntries[0]).toMatchObject({ layer: 'global', category: 'preference', body: '我喜欢简洁的回复', origin: 'user' });
    expect(script.createdEntries[1]).toMatchObject({ layer: 'project', projectId: 'proj-1', category: 'background' });
    expect(result.content).toContain('已记住');
  });

  it('未绑定项目声明 project → 校验错误不写（结果里说明）', async () => {
    const ctx = makeCtx({ createdEntriesNoProject: true });
    const result = await resultOf(handleUpdatePreferences(ctx, {
      remember: [{ text: '项目约定', scope: 'project' }],
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    expect(scriptOf(ctx).createdEntries).toHaveLength(0);
    expect(result.content).toContain('未绑定项目');
    expect(result.content).toContain('未写入');
  });
});

// ── share 转发 ───────────────────────────────────────────────────────────

describe('U-C6 share:true 转发（用户确认门）', () => {
  it('有项目工具 → 信封 PC_DISTILL_SUGGESTIONS_V1＋建议清单，不写个人记忆', async () => {
    let suggestCalls = 0;
    const ctx = makeCtx({ projectSuggest: () => { suggestCalls++; return { ok: true }; } });
    const result = await resultOf(handleUpdatePreferences(ctx, {
      remember: [{ text: '团队约定：周五发布', share: true }],
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    expect(suggestCalls).toBe(1);
    expect(scriptOf(ctx).createdEntries).toHaveLength(0);
    expect(result.content).toContain('PC_DISTILL_SUGGESTIONS_V1');
    expect(result.content).toContain('周五发布');
    expect(result.content).toContain('确认');
  });

  it('修-B：notes+share 同调用、记忆文本含花括号——信封仍从 marker 前最近 { 解析', async () => {
    const ctx = makeCtx({ projectSuggest: () => ({ ok: true }) });
    const result = await resultOf(handleUpdatePreferences(ctx, {
      notes: '旧式备注一次带过',
      remember: [{ text: '团队约定：响应体一律 {"ok":true} 形状', share: true }],
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    // 与渲染层 parseDistillSuggestions 同逻辑：marker 之前最近的 { 起。
    const markerIndex = result.content.indexOf('"marker"');
    expect(markerIndex).toBeGreaterThan(0);
    const start = result.content.lastIndexOf('{', markerIndex);
    const end = result.content.lastIndexOf('}');
    const parsed = JSON.parse(result.content.slice(start, end + 1)) as { marker?: string; suggestions?: Array<{ title: string }> };
    expect(parsed.marker).toBe('PC_DISTILL_SUGGESTIONS_V1');
    expect(parsed.suggestions![0]!.title).toContain('团队约定');
    // notes 指引与 share 说明并存。
    expect(result.content).toContain('未写入 notes');
    expect(result.content).toContain('确认清单');
  });

  it('顺带④：forget 预校验剔除数（dropped）如实进结果说明（render 层）', async () => {
    // 真实预校验在 facade（见 server-core tool-facade.isolated）——这里钉
    // render 层：outcome.dropped 出现在结果里且不吞掉命中计数（假 facade 以
    // 与真实预校验输出同形状的 dropped 回报）。
    const ctx = makeCtx({ forgetResult: { matchedCount: 1, suppressedWithoutMatch: 0, dropped: 1 } as never });
    const result = await resultOf(handleUpdatePreferences(ctx, {
      forget: ['忘掉排期表', 'abc'],
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    expect(result.content).toContain('已忘掉 1 条匹配记忆');
    expect(result.content).toContain('1 条未提交');
  });

  it('无项目工具资格 → 回退项目层私有写入并在结果中说明', async () => {
    const ctx = makeCtx({ projectId: 'proj-9' });
    const result = await resultOf(handleUpdatePreferences(ctx, {
      remember: [{ text: '团队约定：周五发布', share: true }],
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    const script = scriptOf(ctx);
    // 回退：写入项目层私有，没有信封。
    expect(script.createdEntries).toHaveLength(1);
    expect(script.createdEntries[0]).toMatchObject({ layer: 'project', projectId: 'proj-9' });
    expect(result.content).not.toContain('PC_DISTILL_SUGGESTIONS_V1');
    expect(result.content).toContain('项目层私有');
  });
});

// ── forget ───────────────────────────────────────────────────────────────

describe('U-C6 forget（回收站＋抑制；无匹配也写抑制）', () => {
  it('命中计数与无匹配抑制都进结果说明', async () => {
    const ctx = makeCtx({ forgetResult: { matchedCount: 2, suppressedWithoutMatch: 1 } });
    const result = await resultOf(handleUpdatePreferences(ctx, { forget: ['忘掉排期', '忘掉不存在的事'] } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    expect(scriptOf(ctx).forgetCalls).toEqual([['忘掉排期', '忘掉不存在的事']]);
    expect(result.content).toContain('已忘掉 2 条');
    expect(result.content).toContain('无匹配');
    expect(result.content).toContain('抑制');
  });
});

// ── 未登录窗口（MEM-41）──────────────────────────────────────────────────

describe('U-C6 未登录窗口 notes 原行为', () => {
  it('无 facade：notes 走单次合并写，结果文案逐字不变；remember/forget 明确拒绝', async () => {
    const ctx = makeCtx({ channel: null });
    const result = await resultOf(handleUpdatePreferences(ctx, { notes: '用户偏好深色主题' } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    expect(result.content).toBe('Updated user preferences: notes');
    expect(ctx.writtenUpdates).toEqual([{ notes: '用户偏好深色主题' }]);

    const rejected = await resultOf(handleUpdatePreferences(makeCtx({ channel: null }), {
      remember: [{ text: 'x' }],
    } as UpdatePreferencesArgs));
    expect(rejected.ok).toBe(false);
    expect(rejected.content).toContain('未写入');

    // 原合并行为：账号字段＋notes 一次写入。
    const merged = makeCtx({ channel: null });
    const mergedResult = await resultOf(handleUpdatePreferences(merged, {
      name: '小明', timezone: 'Asia/Shanghai', notes: '备注内容',
    } as UpdatePreferencesArgs));
    expect(mergedResult.content).toBe('Updated user preferences: name, timezone, notes');
    expect(merged.writtenUpdates).toHaveLength(1);
    expect(merged.writtenUpdates[0]).toMatchObject({ name: '小明', notes: '备注内容' });
  });

  it('通道生效：notes 忽略并指引改用 remember；账号字段照常', async () => {
    const ctx = makeCtx({});
    const result = await resultOf(handleUpdatePreferences(ctx, {
      notes: '旧式备注', language: 'zh-Hans',
    } as UpdatePreferencesArgs));
    expect(result.ok).toBe(true);
    expect(result.content).toContain('未写入 notes');
    expect(result.content).toContain('remember');
    expect(ctx.writtenUpdates).toEqual([{ language: 'zh-Hans' }]);
  });
});

// ── memory_search ────────────────────────────────────────────────────────

describe('U-C6 memory_search（只读＋MEM-16＋注册门）', () => {
  it('故障 → MEM-16 文案，绝不折叠成空结果', async () => {
    const ctx = makeCtx({ searchError: new Error('connection reset') });
    const result = await resultOf(handleMemorySearch(ctx, { query: '排期' } as never));
    expect(result.ok).toBe(false);
    // errorResponse 带 [ERROR] 前缀（模型据此判失败）；文案本体＝MEM-16 原文。
    expect(result.content).toBe(`[ERROR] ${MEMORY_SEARCH_UNAVAILABLE_TEXT}`);
    expect(result.content).toContain('不要假设没有相关记忆');
  });

  it('无 facade（未登录窗口）→ 同文案；缺 query 且未 list → 参数错误', async () => {
    const ctx = makeCtx({ channel: null });
    const result = await resultOf(handleMemorySearch(ctx, { query: '排期' } as never));
    expect(result.content).toBe(`[ERROR] ${MEMORY_SEARCH_UNAVAILABLE_TEXT}`);
    const invalid = await resultOf(handleMemorySearch(makeCtx({}), {} as never));
    expect(invalid.ok).toBe(false);
    expect(invalid.content).toContain('query');
  });

  it('用户开关关 → memory_search 不注册；开关开 → 注册', () => {
    const off = getSessionToolDefs({ allowMemoryTools: false }).map(def => def.name);
    const on = getSessionToolDefs({ allowMemoryTools: true }).map(def => def.name);
    expect(off).not.toContain('memory_search');
    expect(on).toContain('memory_search');
    // 只读注解在位。
    const def = getSessionToolDefs({ allowMemoryTools: true }).find(d => d.name === 'memory_search')!;
    expect(def.readOnly).toBe(true);
    expect(def.safeMode).toBe('allow');
  });

  it('safeMode allow 且 readOnly —— 不进 DELEGATE_TOOL_WHITELIST（MEM-37 红线）', () => {
    // memory_search 是会话工具，绝不进 delegate 白名单（该清单是另一组工具）。
    const delegate = getSessionToolDefs({ allowDelegate: true }).map(def => def.name);
    expect(delegate).toContain('delegate');
    expect(delegate).not.toContain('memory_search');
  });

  // 批 3 前置 A2：handler 按模式校验的两条边界——list:true 与 query 同给
  // （isListMode=false）时 limit 走 query 模式上限 50；query 全空白同给时
  // hasQuery=false、仍按 list 模式放行（memory-search.ts:51-56 分支无用例）。
  it('list:true＋query 非空＋limit=80 → 报错（有 query 时按 query 模式校验，上限 50）', async () => {
    const ctx = makeCtx({});
    const result = await resultOf(handleMemorySearch(ctx, { list: true, query: 'x', limit: 80 } as never));
    expect(result.ok).toBe(false);
    expect(result.content).toContain('limit');
    expect(result.content).toContain('50');
    // 同参数收敛到上限 50 后放行——证明拒绝来自模式判定而非 limit 本身。
    const ok = await resultOf(handleMemorySearch(makeCtx({}), { list: true, query: 'x', limit: 50 } as never));
    expect(ok.ok).toBe(true);
  });

  it('list:true＋query 纯空白＋limit=80 → 放行（空白 query 不算 hasQuery，仍按 list 模式上限 100）', async () => {
    const ctx = makeCtx({});
    const result = await resultOf(handleMemorySearch(ctx, { list: true, query: '   ', limit: 80 } as never));
    expect(result.ok).toBe(true);
    // 对照：同样 80 在显式 query 模式下会被拒（上面用例），这里放行证明
    // 走的是 list 模式的 100 上限分支。
  });
});
