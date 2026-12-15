/**
 * POO-196 project context tool tests
 *
 * Covers the fail-closed registry gating (allowProjectContext defaults to
 * false), the proxy (JSON Schema) mirror, and the handler contract: a
 * null/absent facade fails closed with the explicit message; the C6 output
 * formats (layer-marked one-line hits, the 40000-char budget, the offset
 * continuation hint, the automatic original fallback, entry reads) and the
 * trailing PC_REFS_V1 reference line.
 */

import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
  handleProjectContextSearch,
  handleProjectContextRead,
  handleProjectContextSuggest,
  ProjectContextSearchArgsSchema,
  ProjectContextReadArgsSchema,
  ProjectContextReadArgsRefinedSchema,
  ProjectContextSuggestArgsSchema,
  PC_DISTILL_RESULT_MARKER,
  PC_REFS_V1_MARKER,
  buildProjectRefsLine,
  type ProjectContextFacade,
  type SessionToolContext,
} from './index.ts';

function makeCtx(getProjectContext?: () => ProjectContextFacade | null): SessionToolContext {
  return {
    sessionId: 'test-session',
    workspacePath: '/tmp/test-workspace',
    get sourcesPath() { return '/tmp/test-workspace/sources'; },
    get skillsPath() { return '/tmp/test-workspace/skills'; },
    plansFolderPath: '/tmp/test-workspace/plans',
    fs: {
      exists: () => false,
      readFile: () => '',
      readFileBuffer: () => Buffer.alloc(0),
      writeFile: () => {},
      isDirectory: () => false,
      readdir: () => [],
      stat: () => ({ size: 0, isDirectory: () => false }),
    },
    loadSourceConfig: () => null,
    callbacks: {
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
    },
    ...(getProjectContext ? { getProjectContext } : {}),
  } as SessionToolContext;
}

function textOf(result: { content: Array<{ text?: string }> }): string {
  return (result.content[0] as { text: string }).text;
}

describe('project_context tool gating (fail closed)', () => {
  it('does not register either tool by default', () => {
    const names = getSessionToolNames();
    expect(names.has('project_context_search')).toBe(false);
    expect(names.has('project_context_read')).toBe(false);
  });

  it('does not register the tools when allowProjectContext is false', () => {
    const names = getSessionToolDefs({ allowProjectContext: false, allowGoalUpdate: true })
      .map(d => d.name);
    expect(names.includes('project_context_search')).toBe(false);
    expect(names.includes('project_context_read')).toBe(false);
  });

  it('registers both tools only when allowProjectContext is true', () => {
    const defs = getSessionToolDefs({ allowProjectContext: true });
    for (const name of ['project_context_search', 'project_context_read']) {
      const def = defs.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def?.executionMode).toBe('registry');
      expect(def?.safeMode).toBe('allow');
      expect(def?.readOnly).toBe(true);
      expect(def?.handler).toBeDefined();
    }
  });

  // POO-358 (POL-379 rule 17): the project WRITE tools (upload_project_files
  // / project_context_suggest) hide on a restricted turn; search/read stay;
  // the default (flag absent) keeps every consumer's tool set unchanged.
  it('projectFilesWritable:false hides ONLY upload_project_files and project_context_suggest', () => {
    const writable = getSessionToolNames({ allowProjectContext: true });
    const restricted = getSessionToolNames({ allowProjectContext: true, projectFilesWritable: false });
    expect(restricted.has('upload_project_files')).toBe(false);
    expect(restricted.has('project_context_suggest')).toBe(false);
    // Reading tools (and the rest of the project surface) stay.
    expect(restricted.has('project_context_search')).toBe(true);
    expect(restricted.has('project_context_read')).toBe(true);
    expect(restricted.has('inspect_project_skill')).toBe(true);
    // Out of scope by adjudication: the skill/prompt proposals are NOT
    // gated by the write flag this round.
    expect(restricted.has('propose_project_skill')).toBe(true);
    expect(restricted.has('propose_project_prompt')).toBe(true);
    expect(restricted.has('install_project_skill')).toBe(true);
    // Exactly the two write tools left.
    const removed = [...writable].filter(name => !restricted.has(name));
    expect(removed.sort()).toEqual(['project_context_suggest', 'upload_project_files']);
  });

  it('projectFilesWritable defaults to true (absent flag keeps the previous tool set)', () => {
    const withFlag = getSessionToolNames({ allowProjectContext: true, projectFilesWritable: true });
    const withoutFlag = getSessionToolNames({ allowProjectContext: true });
    expect(withFlag.has('upload_project_files')).toBe(true);
    expect(withoutFlag.has('upload_project_files')).toBe(true);
    expect([...withFlag].sort()).toEqual([...withoutFlag].sort());
  });

  it('the write gate never resurrects tools on a non-project turn', () => {
    const restricted = getSessionToolNames({ allowProjectContext: false, projectFilesWritable: false });
    expect(restricted.has('upload_project_files')).toBe(false);
    expect(restricted.has('project_context_suggest')).toBe(false);
    expect(restricted.has('project_context_search')).toBe(false);
  });

  it('json schema conversion respects the projectFilesWritable filter (proxy mirror)', () => {
    const defs = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true, projectFilesWritable: false });
    const names = defs.map(def => def.name);
    expect(names).not.toContain('mcp__session__upload_project_files');
    expect(names).not.toContain('mcp__session__project_context_suggest');
    expect(names).toContain('mcp__session__project_context_search');
  });

  it('both tools exist in the canonical registry with metadata', () => {
    for (const name of ['project_context_search', 'project_context_read']) {
      const def = SESSION_TOOL_DEFS.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def?.executionMode).toBe('registry');
      expect(def?.safeMode).toBe('allow');
      expect(def?.readOnly).toBe(true);
    }
  });

  it('json schema conversion respects the allowProjectContext filter (proxy mirror)', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes('mcp__session__project_context_search')).toBe(false);
    expect(off.includes('mcp__session__project_context_read')).toBe(false);

    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true }).map(d => d.name);
    expect(on.includes('mcp__session__project_context_search')).toBe(true);
    expect(on.includes('mcp__session__project_context_read')).toBe(true);
  });

  it('search schema bounds the query and limit; scope is REQUIRED and tags are GONE (POO-261)', () => {
    expect(ProjectContextSearchArgsSchema.safeParse({ query: '' }).success).toBe(false);
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'x'.repeat(2049), scope: 'files' }).success).toBe(false);
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'ok', scope: 'files', limit: 21 }).success).toBe(false);
    // scope is required (C6): omitting it fails…
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'ok' }).success).toBe(false);
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'ok', scope: 'elsewhere' }).success).toBe(false);
    // …and the deleted tag vocabulary is an unknown key again (红线⑤).
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'ok', scope: 'files', tag: 'legacy' }).success).toBe(false);
    // Strict: unknown keys are rejected, not stripped.
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'ok', scope: 'files', extra: 1 }).success).toBe(false);
    // limit defaults to 10 when absent.
    const parsed = ProjectContextSearchArgsSchema.parse({ query: 'ok', scope: 'facts' });
    expect(parsed.limit).toBe(10);
    expect(ProjectContextSearchArgsSchema.safeParse({ query: 'ok', scope: 'facts', limit: 5 }).success).toBe(true);
  });

  it('read schema enforces exactly-one-of assetId/entryId and bounds every field (POO-261 C6)', () => {
    // The plain registry object keeps its per-field bounds (the toolset
    // builder needs .shape)…
    expect(ProjectContextReadArgsSchema.safeParse({}).success).toBe(true);
    expect(ProjectContextReadArgsSchema.safeParse({ assetId: '' }).success).toBe(false);
    expect(ProjectContextReadArgsSchema.safeParse({ assetId: 'a'.repeat(129) }).success).toBe(false);
    expect(ProjectContextReadArgsSchema.safeParse({ assetId: 'asset-1', version: 0 }).success).toBe(false);
    expect(ProjectContextReadArgsSchema.safeParse({ assetId: 'asset-1', offset: -1 }).success).toBe(false);
    expect(ProjectContextReadArgsSchema.safeParse({ assetId: 'asset-1', original: 'yes' }).success).toBe(false);
    // …while the refined schema the HANDLER parses through enforces 二选一.
    expect(ProjectContextReadArgsRefinedSchema.safeParse({}).success).toBe(false);
    expect(ProjectContextReadArgsRefinedSchema.safeParse({ assetId: 'a', entryId: 'e' }).success).toBe(false);
    expect(ProjectContextReadArgsRefinedSchema.safeParse({ assetId: 'asset-1' }).success).toBe(true);
    expect(ProjectContextReadArgsRefinedSchema.safeParse({ entryId: 'entry-1' }).success).toBe(true);
    // Full new-argument surface accepted.
    expect(ProjectContextReadArgsRefinedSchema.safeParse({ assetId: 'a', version: 2, offset: 300, original: true }).success).toBe(true);
    // Strict: unknown keys rejected.
    expect(ProjectContextReadArgsRefinedSchema.safeParse({ assetId: 'a', extra: 1 }).success).toBe(false);
  });
});

describe('project_context handlers (facade null fails closed)', () => {
  it('search fails closed when the facade is absent', async () => {
    const result = await handleProjectContextSearch(makeCtx(), { query: 'roadmap', scope: 'files' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('当前会话不在项目文件库范围内');
  });

  it('read fails closed when the facade is absent', async () => {
    const result = await handleProjectContextRead(makeCtx(), { assetId: 'asset-1' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('当前会话不在项目文件库范围内');
  });

  it('search fails closed when the factory returns null', async () => {
    const result = await handleProjectContextSearch(makeCtx(() => null), { query: 'roadmap', scope: 'files' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('当前会话不在项目文件库范围内');
  });

  it('rejects invalid arguments before invoking the facade — with a readable reason naming the field (POO-361)', async () => {
    let searchCalls = 0;
    const facade: ProjectContextFacade = {
      search: async () => {
        searchCalls += 1;
        return { degraded: false, hits: [] };
      },
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: '', scope: 'files' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Invalid project_context_search arguments');
    // Rule 04: the rejection names the failing field, never a bare `invalid arguments`.
    expect(textOf(result)).toContain('query');
    expect(searchCalls).toBe(0);
  });

  it('read rejects both/neither assetId-entryId before invoking the facade', async () => {
    let readCalls = 0;
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => {
        readCalls += 1;
        return { ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null };
      },
    };
    const both = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'a', entryId: 'e' });
    expect(both.isError).toBe(true);
    expect(textOf(both)).toContain('Invalid project_context_read arguments');
    const neither = await handleProjectContextRead(makeCtx(() => facade), { offset: 5 });
    expect(neither.isError).toBe(true);
    expect(readCalls).toBe(0);
  });
});

describe('project_context handlers tolerate plain metadata keys (POO-361)', () => {
  const ENTRY = { title: '部署 SOP', body: '1. 构建' };

  it('search succeeds with plain-spelling metadata keys; the facade receives ONLY business args', async () => {
    const searchInputs: Array<Record<string, unknown>> = [];
    const facade: ProjectContextFacade = {
      search: async (input) => {
        searchInputs.push(input as Record<string, unknown>);
        return { degraded: false, hits: [] };
      },
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSearch(makeCtx(() => facade), {
      query: '定稿', scope: 'facts', displayName: '搜索项目文件', intent: '找一下定稿',
    });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toContain('没有匹配的事实');
    // Spy: exactly one facade call, carrying the business args only.
    expect(searchInputs).toHaveLength(1);
    expect(searchInputs[0]).toMatchObject({ query: '定稿', scope: 'facts', limit: 10 });
    expect('intent' in searchInputs[0]!).toBe(false);
    expect('displayName' in searchInputs[0]!).toBe(false);
    expect('_intent' in searchInputs[0]!).toBe(false);
    expect('_displayName' in searchInputs[0]!).toBe(false);
  });

  it('read succeeds with plain-spelling metadata keys; the facade receives ONLY business args', async () => {
    const readInputs: Array<Record<string, unknown>> = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async (input) => {
        readInputs.push(input as Record<string, unknown>);
        return { ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '正文', nextOffset: null };
      },
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), {
      assetId: 'asset-9', intent: '读取文件', _displayName: '读文件',
    });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toContain('正文');
    expect(readInputs).toHaveLength(1);
    expect(readInputs[0]).toMatchObject({ assetId: 'asset-9' });
    expect('intent' in readInputs[0]!).toBe(false);
    expect('_intent' in readInputs[0]!).toBe(false);
    expect('_displayName' in readInputs[0]!).toBe(false);
  });

  it('suggest succeeds with plain-spelling metadata keys (envelope still emitted)', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSuggest(makeCtx(() => facade), {
      entries: [ENTRY], displayName: '沉淀建议', _intent: '建议沉淀',
    });
    expect(result.isError).toBe(false);
    const envelope = JSON.parse(textOf(result)) as { marker: string; accepted: number };
    expect(envelope.accepted).toBe(1);
  });

  it('rule 08 keeps priority: metadata keys do NOT bypass the missing-facade fail-closed reply', async () => {
    const metadataArgs = { displayName: '示例', intent: '示例', _displayName: '示例', _intent: '示例' };
    // INVALID business args on purpose: if the facade check ever moved after
    // the argument parse, this case would return the readable `Invalid …`
    // reply instead of the fail-closed one — the negative assertion below
    // makes the ORDER observable (review finding, 2026-12-14).
    const search = await handleProjectContextSearch(makeCtx(), { query: 'q', ...metadataArgs });
    expect(search.isError).toBe(true);
    expect(textOf(search)).toContain('当前会话不在项目文件库范围内');
    expect(textOf(search)).not.toContain('Invalid project_context_search arguments');

    const read = await handleProjectContextRead(makeCtx(), { ...metadataArgs });
    expect(read.isError).toBe(true);
    expect(textOf(read)).toContain('当前会话不在项目文件库范围内');
    expect(textOf(read)).not.toContain('Invalid project_context_read arguments');

    const suggest = await handleProjectContextSuggest(makeCtx(), { ...metadataArgs });
    expect(suggest.isError).toBe(true);
    expect(textOf(suggest)).toContain('当前会话不在项目文件库范围内');
    expect(textOf(suggest)).not.toContain('Invalid project_context_suggest arguments');
  });
});

describe('project_context_search output (POO-261 C6 layer lines + budget + refs)', () => {
  it('renders layer-marked one-line hits: entries, fact files and material files', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({
        degraded: false,
        hits: [
          { kind: 'entry', id: 'entry-1', version: 4, name: '部署结论', layer: 'fact', text: '采用 B 计划', score: 0.91 },
          { kind: 'asset', id: 'asset-42', version: 3, name: '产品定稿.md', layer: 'fact', text: '最终方案：采用 B 计划', score: 0.87 },
          { kind: 'asset', id: 'asset-7', version: 1, name: '会议记录.docx', layer: 'material', text: null, score: null },
        ],
      }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: '定稿', scope: 'facts' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // POO-304 (D7): every hit NAME is now the ready-to-use polo-file link.
    expect(text).toContain('［事实｜条目］[部署结论](polo-file://entry/entry-1?v=4) ｜ 采用 B 计划');
    expect(text).toContain('［事实｜文件 v3］[产品定稿.md](polo-file://project/asset-42?v=3) ｜ 最终方案：采用 B 计划');
    expect(text).toContain('［资料｜文件 v1］[会议记录.docx](polo-file://project/asset-7?v=1) ｜ -');
    // The trailing machine-readable reference line (D12).
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    expect(lastLine.startsWith(PC_REFS_V1_MARKER)).toBe(true);
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: Array<{ kind: string; id: string; version: number; name: string; layer: string; via: string }> };
    expect(payload.items).toEqual([
      { kind: 'entry', id: 'entry-1', version: 4, name: '部署结论', layer: 'fact', via: 'search' },
      { kind: 'asset', id: 'asset-42', version: 3, name: '产品定稿.md', layer: 'fact', via: 'search' },
      { kind: 'asset', id: 'asset-7', version: 1, name: '会议记录.docx', layer: 'material', via: 'search' },
    ]);
    expect(text).not.toContain('索引暂不可达');
    // The deleted tag vocabulary never renders again.
    expect(text).not.toContain('assetId=');
  });

  it('prefixes the degraded notice and answers the empty face with the scope-aware noun', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: true, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: false, error: 'pc_service_unavailable' }),
    };
    const facts = await handleProjectContextSearch(makeCtx(() => facade), { query: 'anything', scope: 'facts' });
    expect(facts.isError).toBe(false);
    expect(textOf(facts)).toContain('索引暂不可达，以下按名称匹配，结果可能不全');
    expect(textOf(facts)).toContain('没有匹配的事实');

    const files = await handleProjectContextSearch(makeCtx(() => facade), { query: 'anything', scope: 'files' });
    expect(textOf(files)).toContain('没有匹配的项目文件');
  });

  it('an oversized entry body degrades to title + first 200 chars + the read pointer (40000 budget)', async () => {
    const longBody = `${'正'.repeat(50_000)}`;
    const facade: ProjectContextFacade = {
      search: async () => ({
        degraded: false,
        hits: [{ kind: 'entry', id: 'entry-big', version: 2, name: '长文条目', layer: 'fact', text: longBody, score: 0.5 }],
      }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: '长文', scope: 'facts' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // Whole output stays under the budget.
    expect(text.length).toBeLessThanOrEqual(40_000);
    // The full body never rides; the entry id pointer does.
    expect(text).not.toContain('正'.repeat(300));
    expect(text).toContain('entryId="entry-big"');
    expect(text).toContain('project_context_read');
  });

  it('deduplicates refs by kind+id within one call', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({
        degraded: false,
        hits: [
          { kind: 'asset', id: 'asset-9', version: 1, name: '同名', layer: 'material', text: 'x', score: null },
          { kind: 'asset', id: 'asset-9', version: 1, name: '同名', layer: 'material', text: 'x', score: null },
        ],
      }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: '同名', scope: 'files' });
    const lastLine = textOf(result).trimEnd().split('\n').at(-1) as string;
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: unknown[] };
    expect(payload.items).toHaveLength(1);
  });

  it('the 40000 budget is a HARD cap including the refs line; exhausted hits degrade to title-only and hidden ones are counted', async () => {
    // Far more (and far larger) hits than the output budget can carry: the
    // handler must keep the WHOLE output under 40000 chars.
    const hits = Array.from({ length: 1000 }, (_, index) => ({
      kind: 'asset' as const,
      id: `asset-${index}`,
      version: 1,
      name: `项目文件第${index}号`,
      layer: 'material' as const,
      text: `${'正文内容'.repeat(15)}片段${index}`,
      score: null,
    }));
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: '批量', scope: 'files' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // Hard cap: output INCLUDING the trailing reference line.
    expect(text.length).toBeLessThan(40_000);
    // The reference line exists, was kept under the parser's tail window by
    // the producer, and still parses.
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    expect(lastLine.startsWith(PC_REFS_V1_MARKER)).toBe(true);
    expect(lastLine.length).toBeLessThan(4_000);
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: unknown[] };
    expect(payload.items.length).toBeGreaterThan(0);
    expect(payload.items.length).toBeLessThan(1000);
    // Budget-exhausted hits degrade to TITLE-ONLY lines (no ｜ body tail)…
    // POO-304 (D7): the title itself is the polo-file link now.
    expect(text).toMatch(/［资料｜文件 v1］\[项目文件第\d+号\]\(polo-file:\/\/project\/asset-\d+\?v=1\)\n/);
    // …and the hits that did not even fit as titles are counted in a notice.
    expect(text).toContain('条结果未展示，可用更具体的查询');
  });

  it('an overlong refs line is cut by the PRODUCER (items dropped) to stay under the 4000-char tail window', () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      kind: 'asset' as const,
      id: `asset-${index}`,
      version: 12,
      name: `很长的项目文件名称-用足够多的字符把它撑出去-${index}-${'名'.repeat(60)}`,
      layer: 'material' as const,
      via: 'search' as const,
    }));
    const line = buildProjectRefsLine(items);
    expect(line).not.toBeNull();
    expect((line as string).length).toBeLessThan(4_000);
    const payload = JSON.parse((line as string).slice(PC_REFS_V1_MARKER.length + 1)) as { items: unknown[] };
    expect(payload.items.length).toBeGreaterThan(0);
    expect(payload.items.length).toBeLessThan(100);
  });
});

describe('project_context_read output (POO-261 C6 text/entry/original + refs)', () => {
  it('renders the parsed text page with the continuation hint when a page remains', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 7, name: '规格.md', layer: 'fact', content: '第一页内容', nextOffset: 1024 }),
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'asset-9' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text).toContain('规格.md（v7）');
    expect(text).toContain('第一页内容');
    expect(text).toContain('offset=1024');
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    expect(lastLine.startsWith(PC_REFS_V1_MARKER)).toBe(true);
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: Array<{ kind: string; id: string; via: string; layer: string }> };
    expect(payload.items[0]).toMatchObject({ kind: 'asset', id: 'asset-9', version: 7, name: '规格.md', layer: 'fact', via: 'read' });
  });

  it('no continuation hint once the text is exhausted', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: '短.md', layer: 'material', content: '完', nextOffset: null }),
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'asset-1', offset: 0 });
    expect(textOf(result)).not.toContain('offset=');
    expect(textOf(result)).not.toContain('未读完');
  });

  it('renders an entry read with title, version, source and body', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({
        ok: true,
        kind: 'entry',
        version: 3,
        title: '部署 SOP',
        body: '1. 构建\n2. 发布',
        source: { kind: 'session', title: '发布会准备' },
      }),
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { entryId: 'entry-5' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text).toContain('［事实条目］部署 SOP（v3）');
    expect(text).toContain('来源：来自对话《发布会准备》');
    expect(text).toContain('2. 发布');
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: Array<{ kind: string; id: string; name: string; layer: string }> };
    expect(payload.items[0]).toMatchObject({ kind: 'entry', id: 'entry-5', version: 3, name: '部署 SOP', layer: 'fact', via: 'read' });
  });

  it('an entry with an asset source names the source file and version; a manual entry says 手动写入', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async (input) => {
        if ((input as { entryId?: string }).entryId === 'entry-a') {
          return { ok: true, kind: 'entry', version: 2, title: 'T', body: 'b', source: { kind: 'asset', assetId: 'asset-3', version: 5 } };
        }
        return { ok: true, kind: 'entry', version: 1, title: '手动', body: 'b', source: null };
      },
    };
    const fromAsset = await handleProjectContextRead(makeCtx(() => facade), { entryId: 'entry-a' });
    expect(textOf(fromAsset)).toContain('来源：来自文件 asset-3（v5）');
    const manual = await handleProjectContextRead(makeCtx(() => facade), { entryId: 'entry-m' });
    expect(textOf(manual)).toContain('来源：无（手动写入）');
  });

  it('original:true returns the saved path with the reuse note and the read ref', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async (input) => {
        expect((input as { original?: boolean }).original).toBe(true);
        return { ok: true, kind: 'original', version: 4, name: '报表.xlsx', layer: 'material', path: '/home/u/Polo/项目文件/空间/项目/报表.xlsx', reused: true };
      },
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'asset-2', original: true });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text).toContain('/home/u/Polo/项目文件/空间/项目/报表.xlsx');
    expect(text).toContain('直接复用');
    expect(text).not.toContain('暂时无法读取');
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: Array<{ kind: string; id: string; via: string }> };
    expect(payload.items[0]).toMatchObject({ kind: 'asset', id: 'asset-2', version: 4, via: 'read' });
  });

  it('the automatic fallback names the saved path AND explains the text was unreadable', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: true, kind: 'original', version: 1, name: '扫描.pdf', layer: 'material', path: '/tmp/x/扫描.pdf', reused: false, textUnavailable: true }),
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'asset-8' });
    const text = textOf(result);
    expect(text).toContain('文字内容暂时无法读取');
    expect(text).toContain('/tmp/x/扫描.pdf');
  });

  it('relays the stable pc_* error verbatim and never invents content', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'missing' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pc_not_found');
    expect(textOf(result)).not.toContain('PC_REFS_V1');
  });

  it('entry reads carry lifecycle state: active normal, archived marked, trashed refused', async () => {
    const makeFacade = (status: 'active' | 'archived' | 'trashed' | undefined): ProjectContextFacade => ({
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({
        ok: true,
        kind: 'entry',
        version: 3,
        title: '部署 SOP',
        body: '1. 构建',
        source: { kind: 'session', title: null },
        ...(status ? { status } : {}),
      }),
    });
    // Active (and a facade that does not know the field) read normally.
    const active = await handleProjectContextRead(makeCtx(() => makeFacade('active')), { entryId: 'entry-a' });
    expect(active.isError).toBe(false);
    expect(textOf(active)).toContain('［事实条目］部署 SOP（v3）');
    expect(textOf(active)).not.toContain('已归档');
    const statusless = await handleProjectContextRead(makeCtx(() => makeFacade(undefined)), { entryId: 'entry-x' });
    expect(textOf(statusless)).toContain('［事实条目］部署 SOP（v3）');
    // Archived stays readable but is clearly marked.
    const archived = await handleProjectContextRead(makeCtx(() => makeFacade('archived')), { entryId: 'entry-b' });
    expect(archived.isError).toBe(false);
    expect(textOf(archived)).toContain('［事实条目］部署 SOP（v3）（已归档，仅供查阅）');
    expect(textOf(archived)).toContain('1. 构建');
    // Trashed is refused outright.
    const trashed = await handleProjectContextRead(makeCtx(() => makeFacade('trashed')), { entryId: 'entry-c' });
    expect(trashed.isError).toBe(true);
    expect(textOf(trashed)).toContain('该条目在回收站中');
  });

  it('the local-file failure code rides verbatim too (original fetch failed)', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      suggest: async () => ({ ok: true as const }),
      read: async () => ({ ok: false, error: 'pc_local_file_failed' }),
    };
    const result = await handleProjectContextRead(makeCtx(() => facade), { assetId: 'asset-1', original: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pc_local_file_failed');
  });
});

describe('project_context_suggest (POO-215 U1 distillation hand-off)', () => {
  const ENTRY = {
    title: '部署 SOP',
    body: '# 部署 SOP\n\n1. 构建\n2. 发布',
  };

  it('registers only with allowProjectContext and is a gated (non-safe, non-readOnly) tool', () => {
    const off = getSessionToolDefs({ allowProjectContext: false }).map(d => d.name);
    expect(off.includes('project_context_suggest')).toBe(false);

    const def = getSessionToolDefs({ allowProjectContext: true }).find(d => d.name === 'project_context_suggest');
    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('block');
    expect(def?.readOnly).toBe(false);
    expect(def?.handler).toBeDefined();
    expect(getSessionToolNames().has('project_context_suggest')).toBe(false);
    expect(SESSION_TOOL_DEFS.find(d => d.name === 'project_context_suggest')).toBeDefined();
  });

  it('json schema conversion mirrors the same filter under the session prefix', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes('mcp__session__project_context_suggest')).toBe(false);
    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true }).map(d => d.name);
    expect(on.includes('mcp__session__project_context_suggest')).toBe(true);
  });

  it('suggest schema bounds entries and title/body length (no tags since POO-261)', () => {
    expect(ProjectContextSuggestArgsSchema.safeParse({ entries: [] }).success).toBe(false);
    expect(ProjectContextSuggestArgsSchema.safeParse({
      entries: Array.from({ length: 6 }, () => ENTRY),
    }).success).toBe(false);
    expect(ProjectContextSuggestArgsSchema.safeParse({
      entries: [{ ...ENTRY, title: 'x'.repeat(201) }],
    }).success).toBe(false);
    expect(ProjectContextSuggestArgsSchema.safeParse({
      entries: [{ ...ENTRY, body: 'x'.repeat(10_001) }],
    }).success).toBe(false);
    // The exact fact-entry contract bounds accept at their limits.
    expect(ProjectContextSuggestArgsSchema.safeParse({
      entries: [{ title: 'x'.repeat(200), body: 'y'.repeat(10_000) }],
    }).success).toBe(true);
    // Tags are gone (POO-261): the field itself is an unknown key now.
    expect(ProjectContextSuggestArgsSchema.safeParse({
      entries: [{ ...ENTRY, suggestedTags: ['tech'] }],
    }).success).toBe(false);
    // Strict: unknown keys are rejected, not stripped.
    expect(ProjectContextSuggestArgsSchema.safeParse({ entries: [ENTRY], extra: 1 }).success).toBe(false);
    expect(ProjectContextSuggestArgsSchema.safeParse({ entries: [ENTRY] }).success).toBe(true);
  });

  it('fails closed when the facade is absent', async () => {
    const result = await handleProjectContextSuggest(makeCtx(), { entries: [ENTRY] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('当前会话不在项目文件库范围内');
  });

  it('rejects invalid arguments before invoking the facade', async () => {
    let suggestCalls = 0;
    const facade: ProjectContextFacade = {
      suggest: async () => {
        suggestCalls += 1;
        return { ok: true as const };
      },
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSuggest(makeCtx(() => facade), { entries: [] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Invalid project_context_suggest arguments');
    expect(suggestCalls).toBe(0);
  });

  it('relays a not-authorized gate as the explicit suggestion refusal', async () => {
    const facade: ProjectContextFacade = {
      suggest: async () => ({ ok: false as const, error: 'not_authorized' }),
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSuggest(makeCtx(() => facade), { entries: [ENTRY] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('无法发起沉淀建议');
  });

  it('emits the marker-tagged JSON envelope with numbered suggestions and the user-disposition receipt', async () => {
    const facade: ProjectContextFacade = {
      suggest: async () => ({ ok: true as const }),
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSuggest(makeCtx(() => facade), {
      entries: [ENTRY, { title: '结论记录', body: '## 结论\n采用 B 计划' }],
    });
    expect(result.isError).toBe(false);
    const envelope = JSON.parse(textOf(result)) as {
      marker: string
      accepted: number
      message: string
      suggestions: Array<{ id: string; title: string; body: string }>
    };
    expect(envelope.marker).toBe(PC_DISTILL_RESULT_MARKER);
    expect(envelope.accepted).toBe(2);
    expect(envelope.message).toContain('2 条沉淀建议');
    expect(envelope.message).toContain('等待用户勾选确认');
    expect(envelope.suggestions.map(s => s.id)).toEqual(['s1', 's2']);
    expect(envelope.suggestions[0]).toEqual({ id: 's1', ...ENTRY });
    expect(envelope.suggestions[1]).toEqual({ id: 's2', title: '结论记录', body: '## 结论\n采用 B 计划' });
  });

  it('reports a facade rejection without fabricating an envelope', async () => {
    const facade: ProjectContextFacade = {
      suggest: async () => {
        throw new Error('facade exploded');
      },
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    };
    const result = await handleProjectContextSuggest(makeCtx(() => facade), { entries: [ENTRY] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('project_context_suggest failed');
    expect(textOf(result)).not.toContain(PC_DISTILL_RESULT_MARKER);
  });
});

describe('project_context_search unindexed notice (POO-384 U6b)', () => {
  const emptyFacade = (searchResult: { degraded: boolean; hits: never[]; unindexedCount?: number }): ProjectContextFacade => ({
    search: async () => searchResult,
    suggest: async () => ({ ok: true as const }),
    read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
  });

  it('appends the 未纳入内容检索 line with the count after the degraded line', async () => {
    const facade = emptyFacade({ degraded: true, hits: [], unindexedCount: 3 });
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: 'x', scope: 'files' });
    expect(result.isError).toBe(false);
    const lines = textOf(result).split('\n');
    expect(lines[0]).toBe('索引暂不可达，以下按名称匹配，结果可能不全');
    expect(lines[1]).toBe('有 3 个文件未纳入内容检索（格式暂不支持或仍在处理），只能按文件名匹配');
  });

  it('renders the line without the degraded notice when the index is healthy', async () => {
    const facade = emptyFacade({ degraded: false, hits: [], unindexedCount: 12 });
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: 'x', scope: 'files' });
    expect(result.isError).toBe(false);
    const lines = textOf(result).split('\n');
    expect(lines[0]).toBe('有 12 个文件未纳入内容检索（格式暂不支持或仍在处理），只能按文件名匹配');
    expect(textOf(result)).not.toContain('索引暂不可达');
  });

  it('collapses >500 to the 「500+」 label (the facade sentinel)', async () => {
    const facade = emptyFacade({ degraded: false, hits: [], unindexedCount: 501 });
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: 'x', scope: 'files' });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toContain('有 500+ 个文件未纳入内容检索（格式暂不支持或仍在处理），只能按文件名匹配');
  });

  it('omits the line entirely when the count is absent (best-effort failure)', async () => {
    const facade = emptyFacade({ degraded: false, hits: [] });
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: 'x', scope: 'files' });
    expect(result.isError).toBe(false);
    expect(textOf(result)).not.toContain('未纳入内容检索');
    expect(textOf(result)).toContain('没有匹配的项目文件');
  });

  it('omits the line when the count is zero (everything is indexed)', async () => {
    const facade = emptyFacade({ degraded: false, hits: [], unindexedCount: 0 });
    const result = await handleProjectContextSearch(makeCtx(() => facade), { query: 'x', scope: 'files' });
    expect(result.isError).toBe(false);
    expect(textOf(result)).not.toContain('未纳入内容检索');
  });
});
