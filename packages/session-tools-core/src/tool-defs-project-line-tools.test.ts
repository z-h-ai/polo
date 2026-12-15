/**
 * POO-376 project file line tools tests (PFL-01..06)
 *
 * Covers: registration/visibility of project_context_grep and
 * project_context_read_lines (read-only, untouched by the POO-358 write-tool
 * flag — PFL-05), the handler contracts (PFL-01: 行号+片段+文件+版本; PFL-02:
 * exact offset/limit range; PFL-03: no conversion/cache/path details anywhere;
 * PFL-06: a 13k-line fixture against the output caps and truncation markers).
 *
 * The facade is stubbed per test exactly like tool-defs-project-context.test.ts
 * does — the handler-side contract is what lives in this package; the
 * conversion/cache behavior behind the facade is covered server-core side.
 *
 * Run per-file:
 * `bun test ./packages/session-tools-core/src/tool-defs-project-line-tools.test.ts`
 */

import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
  handleProjectContextGrep,
  handleProjectContextReadLines,
  ProjectContextGrepArgsSchema,
  ProjectContextReadLinesArgsSchema,
  PROJECT_CONTEXT_GREP_TOOL_NAME,
  PROJECT_CONTEXT_READ_LINES_TOOL_NAME,
  PROJECT_CONTEXT_READ_LINES_MAX_LINES,
  PC_REFS_V1_MARKER,
  type ProjectContextFacade,
  type SessionToolContext,
} from './index.ts';
import { TOOL_DESCRIPTIONS } from './tool-defs.ts';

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

/** A minimal facade carrying ONLY the line methods (optional facade members). */
function lineFacade(overrides: {
  grepLines?: ProjectContextFacade['grepLines'];
  readLines?: ProjectContextFacade['readLines'];
}): ProjectContextFacade {
  return {
    search: async () => ({ degraded: false, hits: [] }),
    suggest: async () => ({ ok: true as const }),
    read: async () => ({ ok: true, kind: 'text', version: 1, name: 'n', layer: 'material', content: '', nextOffset: null }),
    ...(overrides.grepLines ? { grepLines: overrides.grepLines } : {}),
    ...(overrides.readLines ? { readLines: overrides.readLines } : {}),
  } as ProjectContextFacade;
}

const FILE_MATERIAL = { assetId: 'asset-9', version: 3, name: '外科药学教材.docx', layer: 'material' as const };

describe('project line tools registration (POO-376, read-only surface)', () => {
  it('registers ONLY with allowProjectContext and fails closed by default', () => {
    const off = getSessionToolNames();
    expect(off.has(PROJECT_CONTEXT_GREP_TOOL_NAME)).toBe(false);
    expect(off.has(PROJECT_CONTEXT_READ_LINES_TOOL_NAME)).toBe(false);
    expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === PROJECT_CONTEXT_GREP_TOOL_NAME)).toBe(false);
    expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === PROJECT_CONTEXT_READ_LINES_TOOL_NAME)).toBe(false);
  });

  it('registers both with allowProjectContext as read-only registry tools available in safe mode', () => {
    const defs = getSessionToolDefs({ allowProjectContext: true });
    for (const name of [PROJECT_CONTEXT_GREP_TOOL_NAME, PROJECT_CONTEXT_READ_LINES_TOOL_NAME]) {
      const def = defs.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def?.executionMode).toBe('registry');
      expect(def?.safeMode).toBe('allow');
      expect(def?.readOnly).toBe(true);
      expect(def?.handler).toBeDefined();
    }
    expect(SESSION_TOOL_DEFS.find(d => d.name === PROJECT_CONTEXT_GREP_TOOL_NAME)).toBeDefined();
    expect(SESSION_TOOL_DEFS.find(d => d.name === PROJECT_CONTEXT_READ_LINES_TOOL_NAME)).toBeDefined();
  });

  // PFL-05: read/search tools are independent of the project EDIT policy —
  // a restricted (managers-only write) turn keeps both line tools.
  it('projectFilesWritable:false keeps both line tools (PFL-05)', () => {
    const restricted = getSessionToolNames({ allowProjectContext: true, projectFilesWritable: false });
    expect(restricted.has(PROJECT_CONTEXT_GREP_TOOL_NAME)).toBe(true);
    expect(restricted.has(PROJECT_CONTEXT_READ_LINES_TOOL_NAME)).toBe(true);
    // The write pair is still exactly the two hidden tools — nothing else moved.
    const writable = getSessionToolNames({ allowProjectContext: true, projectFilesWritable: true });
    const removed = [...writable].filter(name => !restricted.has(name));
    expect(removed.sort()).toEqual(['project_context_suggest', 'upload_project_files']);
  });

  it('json schema conversion mirrors the same filter (proxy mirror)', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off).not.toContain('mcp__session__project_context_grep');
    expect(off).not.toContain('mcp__session__project_context_read_lines');
    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true }).map(d => d.name);
    expect(on).toContain('mcp__session__project_context_grep');
    expect(on).toContain('mcp__session__project_context_read_lines');
  });

  it('schemas bound every field and default sensibly', () => {
    expect(ProjectContextGrepArgsSchema.safeParse({ query: '' }).success).toBe(false);
    expect(ProjectContextGrepArgsSchema.safeParse({ query: 'x'.repeat(513) }).success).toBe(false);
    expect(ProjectContextGrepArgsSchema.safeParse({ query: 'ok', contextLines: 6 }).success).toBe(false);
    expect(ProjectContextGrepArgsSchema.safeParse({ query: 'ok', limit: 101 }).success).toBe(false);
    expect(ProjectContextGrepArgsSchema.safeParse({ query: 'ok', extra: 1 }).success).toBe(false);
    const grep = ProjectContextGrepArgsSchema.parse({ query: '围手术期' });
    expect(grep.contextLines).toBe(1);
    expect(grep.limit).toBe(20);

    expect(ProjectContextReadLinesArgsSchema.safeParse({ assetId: 'a', start: 0 }).success).toBe(false);
    expect(ProjectContextReadLinesArgsSchema.safeParse({ assetId: 'a', limit: PROJECT_CONTEXT_READ_LINES_MAX_LINES + 1 }).success).toBe(false);
    expect(ProjectContextReadLinesArgsSchema.safeParse({ extra: 1, assetId: 'a' }).success).toBe(false);
    const read = ProjectContextReadLinesArgsSchema.parse({ assetId: 'a' });
    expect(read.start).toBe(1);
    expect(read.limit).toBe(200);
  });
});

describe('PFL-03 — descriptions and results carry no implementation details', () => {
  it('tool descriptions never mention the conversion, its cache, worker, or any path', () => {
    const forbidden = /cache|cach[ée]|convert|conversion|transcode|worker|markdown|markitdown|临时|缓存|转档|workspace|\/tmp|dir|path/i;
    for (const name of [PROJECT_CONTEXT_GREP_TOOL_NAME, PROJECT_CONTEXT_READ_LINES_TOOL_NAME]) {
      const description = TOOL_DESCRIPTIONS[name];
      expect(description).toBeDefined();
      expect(forbidden.test(description)).toBe(false);
    }
  });

  it('a successful grep never leaks the local file path or cache words (PFL-03)', async () => {
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [{ line: 12, snippet: '术前用药的选择', file: FILE_MATERIAL }],
        totalMatches: 1,
        returned: 1,
        filesSearched: 1,
        filesSkipped: 0,
        filesTotal: 1,
        filesTotalCapped: false,
        hasMore: false,
        filesTooLarge: 0,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '术前用药', assetId: 'asset-9' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // No cache/conversion vocabulary, no filesystem path anywhere.
    expect(text).not.toMatch(/cache|缓存|转档|convert|\.part|\/tmp\/|\/Users\/|\/home\//i);
    // Only the DESIGNED slashes may appear: the polo-file link and the honest
    // coverage ratio (已检索 X / 共 Y, review P1-1). Strip both, then a slash
    // anywhere else would be a filesystem path leak.
    const designed = text
      .replace(/polo-file:\/\/project\/[^)\s]+/g, '')
      .replace(/已检索 \d+ \/ 共 \d+ 个文件/g, '');
    expect(designed).not.toContain('/');
  });

  it('an old facade build without the line methods fails closed with an explicit message', async () => {
    const grep = await handleProjectContextGrep(makeCtx(() => lineFacade({})), { query: 'x' });
    expect(grep.isError).toBe(true);
    expect(textOf(grep)).toContain('当前会话不支持项目文件行级检索');
    const read = await handleProjectContextReadLines(makeCtx(() => lineFacade({})), { assetId: 'a' });
    // (review 顺手) was a always-true `isError || length > 0` — now the real
    // contract: the missing method is the explicit unsupported error.
    expect(read.isError).toBe(true);
    expect(textOf(read)).toContain('当前会话不支持项目文件行级读取');
  });

  it('absent facade fails closed', async () => {
    const grep = await handleProjectContextGrep(makeCtx(), { query: 'x' });
    expect(grep.isError).toBe(true);
    expect(textOf(grep)).toContain('当前会话不支持项目文件行级检索');
    const read = await handleProjectContextReadLines(makeCtx(), { assetId: 'a' });
    expect(read.isError).toBe(true);
    expect(textOf(read)).toContain('当前会话不支持项目文件行级读取');
  });

  it('relays the stable pc_* error verbatim', async () => {
    const facade = lineFacade({
      readLines: async () => ({ ok: false, error: 'pc_content_not_indexed' }),
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pc_content_not_indexed');
  });
});

describe('PFL-01 — grep answers 行号+片段+文件+版本', () => {
  it('renders the hit line with number, snippet, file name and version', async () => {
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [
          {
            line: 12,
            snippet: '术前用药需要评估\n抗胆碱药慎用于前列腺增生患者\n术后应随访用药依从性',
            file: FILE_MATERIAL,
          },
        ],
        totalMatches: 1,
        returned: 1,
        filesSearched: 1,
        filesSkipped: 0,
        filesTotal: 1,
        filesTotalCapped: false,
        hasMore: false,
        filesTooLarge: 0,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '抗胆碱药', assetId: 'asset-9', contextLines: 1 });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // PFL-01: line number + snippet + file + version, one hit block.
    expect(text).toContain('［资料｜文件 v3］[外科药学教材.docx](polo-file://project/asset-9?v=3) 行 11-13：');
    expect(text).toContain('行11｜术前用药需要评估');
    expect(text).toContain('行12｜抗胆碱药慎用于前列腺增生患者');
    expect(text).toContain('行13｜术后应随访用药依从性');
    // The machine-readable reference line rides too (via 'search' provenance —
    // a grep surfaced the file by SEARCHING, review P1-2).
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    expect(lastLine.startsWith(PC_REFS_V1_MARKER)).toBe(true);
    const payload = JSON.parse(lastLine.slice(PC_REFS_V1_MARKER.length + 1)) as { items: Array<{ kind: string; id: string; version: number; via: string }> };
    expect(payload.items[0]).toMatchObject({ kind: 'asset', id: 'asset-9', version: 3, via: 'search' });
  });

  it('the matched line renders as a window CENTERED on the match (review P1-4)', async () => {
    // 600-char line, the match at ~char 300: the whole line does not render —
    // a ~320-char window around the match does, with both edge ellipses.
    const longLine = '前'.repeat(300) + '目标词' + '后'.repeat(297);
    expect(longLine.length).toBe(600);
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [{ line: 5, snippet: longLine, file: FILE_MATERIAL }],
        totalMatches: 1,
        returned: 1,
        filesSearched: 1,
        filesSkipped: 0,
        filesTotal: 1,
        filesTotalCapped: false,
        hasMore: false,
        filesTooLarge: 0,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '目标词', assetId: 'asset-9', contextLines: 0 });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // The window keeps the MATCH visible, centered, inside ~320 chars of body.
    const matchedLine = text.split('\n').find(l => l.startsWith('行5｜')) as string;
    expect(matchedLine).toBeDefined();
    expect(matchedLine).toContain('目标词');
    expect(matchedLine.startsWith('行5｜……')).toBe(true);
    expect(matchedLine.endsWith('……')).toBe(true);
    const body = matchedLine.slice('行5｜'.length);
    expect(body.length).toBeLessThanOrEqual(322 + 4); // window + edge ellipses
    expect(body).not.toContain('前'.repeat(320)); // not the line head
    expect(body).not.toContain('后'.repeat(320)); // not the line tail
  });

  it('zero hits answer the coverage honestly; skips split by cause (review P1-1 + 附加)', async () => {
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [],
        totalMatches: 0,
        returned: 0,
        filesSearched: 18,
        filesSkipped: 2,
        filesTotal: 57,
        filesTotalCapped: false,
        hasMore: true,
        filesTooLarge: 1,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '不存在的词' });
    const text = textOf(result);
    expect(result.isError).toBe(false);
    expect(text).toContain('没有找到「不存在的词」（已检索 18 / 共 57 个文件）');
    expect(text).toContain('1 个文件过大，待用户在文件页确认下载后才能检索');
    expect(text).toContain('1 个文件的文字内容暂时无法读取，已跳过');
    expect(text).toContain('另有 37 个文件本次未检索');
    expect(text).not.toContain('PC_REFS_V1');
  });

  it('non-zero hits carry the coverage line too (review P1-1)', async () => {
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [{ line: 3, snippet: '命中内容', file: FILE_MATERIAL }],
        totalMatches: 1,
        returned: 1,
        filesSearched: 20,
        filesSkipped: 0,
        filesTotal: 57,
        filesTotalCapped: false,
        hasMore: true,
        filesTooLarge: 0,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '命中' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text).toContain('（已检索 20 / 共 57 个文件，另有 37 个文件本次未检索；可先用 project_context_search 定位，再传 assetId 精确检索）');
  });

  it('a floored count renders「N+」and says the inventory is incomplete (review P2 r2)', async () => {
    const capped = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [{ line: 3, snippet: '命中内容', file: FILE_MATERIAL }],
        totalMatches: 1,
        returned: 1,
        filesSearched: 20,
        filesSkipped: 0,
        filesTotal: 2000,
        filesTotalCapped: true,
        hasMore: true,
        filesTooLarge: 0,
      }),
    });
    const text = textOf(await handleProjectContextGrep(makeCtx(() => capped), { query: '命中' }));
    expect(text).toContain('已检索 20 / 共 2000+ 个文件');
    expect(text).toContain('文件清点未完成');
    // The exact remainder number must NOT print when the count is a floor.
    expect(text).not.toContain('另有 1980 个文件');

    const zeroCapped = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits: [],
        totalMatches: 0,
        returned: 0,
        filesSearched: 18,
        filesSkipped: 0,
        filesTotal: 2000,
        filesTotalCapped: true,
        hasMore: true,
        filesTooLarge: 0,
      }),
    });
    const zeroText = textOf(await handleProjectContextGrep(makeCtx(() => zeroCapped), { query: '没有的词' }));
    expect(zeroText).toContain('没有找到「没有的词」（已检索 18 / 共 2000+ 个文件）');
    expect(zeroText).toContain('文件清点未完成，结果可能不全');
    expect(zeroText).not.toContain('另有 1982 个文件');
  });

  it('facade rejections and thrown errors fail closed without inventing hits', async () => {
    const failing = lineFacade({
      grepLines: async () => ({ ok: false, error: 'pc_service_unavailable' }),
    });
    const relayed = await handleProjectContextGrep(makeCtx(() => failing), { query: 'x' });
    expect(relayed.isError).toBe(true);
    expect(textOf(relayed)).toContain('pc_service_unavailable');

    const throwing = lineFacade({
      grepLines: async () => { throw new Error('facade exploded'); },
    });
    const thrown = await handleProjectContextGrep(makeCtx(() => throwing), { query: 'x' });
    expect(thrown.isError).toBe(true);
    expect(textOf(thrown)).toContain('project_context_grep failed: facade exploded');
  });

  it('forwards business args only (metadata keys stripped before the strict schema)', async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const facade = lineFacade({
      grepLines: async (input) => {
        inputs.push(input as Record<string, unknown>);
        return { ok: true, hits: [], totalMatches: 0, returned: 0, filesSearched: 1, filesSkipped: 0, filesTotal: 1, filesTotalCapped: false, hasMore: false, filesTooLarge: 0 };
      },
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: 'q', intent: '找', _displayName: '行检索' });
    expect(result.isError).toBe(false);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ query: 'q' });
    expect('intent' in inputs[0]!).toBe(false);
    expect('_displayName' in inputs[0]!).toBe(false);
  });
});

describe('PFL-02 — read_lines answers the exact requested range', () => {
  const BOOK_LINES = Array.from({ length: 300 }, (_, index) => `第${index + 1}行 内容`);

  it('renders exactly start..start+limit-1 with numbering and the continuation hint', async () => {
    const facade = lineFacade({
      readLines: async () => ({
        ok: true,
        file: FILE_MATERIAL,
        startLine: 100,
        lines: BOOK_LINES.slice(99, 119),
        totalLines: BOOK_LINES.length,
        truncated: true,
        bodyTruncated: false,
      }),
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9', start: 100, limit: 20 });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text).toContain('［资料｜文件 v3］[外科药学教材.docx](polo-file://project/asset-9?v=3) 行 100-119（共 300 行）');
    expect(text).toContain('行100｜第100行 内容');
    expect(text).toContain('行119｜第119行 内容');
    expect(text).not.toContain('行120｜');
    expect(text).toContain('（行未读完：传 start=120 继续读取）');
    expect(text).not.toContain('文件过长');
  });

  it('a body-level truncation floats up as its own notice (review P2-2)', async () => {
    const facade = lineFacade({
      readLines: async () => ({
        ok: true,
        file: FILE_MATERIAL,
        startLine: 100,
        lines: BOOK_LINES.slice(99, 119),
        totalLines: BOOK_LINES.length,
        truncated: true,
        bodyTruncated: true,
      }),
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9', start: 100, limit: 20 });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text).toContain('（文件过长，行视图只覆盖前 300 行）');
    expect(text).toContain('（行未读完：传 start=120 继续读取）');
  });

  it('no continuation hint once EOF is reached; start beyond EOF answers the total honestly', async () => {
    const exhausted = lineFacade({
      readLines: async () => ({
        ok: true,
        file: FILE_MATERIAL,
        startLine: 290,
        lines: BOOK_LINES.slice(289, 300),
        totalLines: BOOK_LINES.length,
        truncated: false,
        bodyTruncated: false,
      }),
    });
    const done = await handleProjectContextReadLines(makeCtx(() => exhausted), { assetId: 'asset-9', start: 290, limit: 2000 });
    const doneText = textOf(done);
    expect(doneText).toContain('行 290-300（共 300 行）');
    expect(doneText).not.toContain('行未读完');

    const beyond = lineFacade({
      readLines: async () => ({ ok: true, file: FILE_MATERIAL, startLine: 300, lines: [], totalLines: BOOK_LINES.length, truncated: false, bodyTruncated: false }),
    });
    const past = await handleProjectContextReadLines(makeCtx(() => beyond), { assetId: 'asset-9', start: 9999 });
    expect(past.isError).toBe(false);
    expect(textOf(past)).toContain('行 9999 超出范围（共 300 行）');
  });

  it('a single line over 2000 characters is cut with its true length marked at the end (review P1-4)', async () => {
    const longLine = '长'.repeat(2600);
    const facade = lineFacade({
      readLines: async () => ({
        ok: true,
        file: FILE_MATERIAL,
        startLine: 1,
        lines: [longLine],
        totalLines: 1,
        truncated: false,
        bodyTruncated: false,
      }),
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    const rendered = text.split('\n').find(l => l.startsWith('行1｜')) as string;
    expect(rendered).toContain('已截断');
    expect(rendered).toContain('本行共 2600 字符');
    const body = rendered.slice('行1｜'.length);
    expect(body.startsWith('长'.repeat(2000))).toBe(true);
    expect(body.length).toBeLessThan(2100);
  });

  it('an oversized file answers explicit guidance, not a bare code (review 附加)', async () => {
    const facade = lineFacade({
      readLines: async () => ({ ok: false, error: 'pc_file_too_large' }),
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9' });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('文件过大');
    expect(text).toContain('文件页下载');
    expect(text).toContain('project_context_search');
  });

  it('forwards business args only (metadata keys stripped)', async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const facade = lineFacade({
      readLines: async (input) => {
        inputs.push(input as Record<string, unknown>);
        return { ok: true, file: FILE_MATERIAL, startLine: 1, lines: ['a'], totalLines: 1, truncated: false, bodyTruncated: false };
      },
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9', intent: '读行', displayName: '读' });
    expect(result.isError).toBe(false);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ assetId: 'asset-9', start: 1, limit: 200 });
    expect('intent' in inputs[0]!).toBe(false);
    expect('displayName' in inputs[0]!).toBe(false);
  });
});

describe('PFL-06 — a 13k-line book against the caps and truncation markers', () => {
  // The benchmark load: a 13,000-line document with long body lines (a
  // converted docx paragraph per line — well past the 320-char match window,
  // review P1-4, so every matched line renders as a centered window).
  const BOOK_LINES = Array.from({ length: 13_000 }, (_, index) => `行${index + 1}：${'外科药学围手术期用药管理。'.repeat(40)}`);

  it('grep stays under the hard output cap; excess hits are counted, not dropped silently', async () => {
    const matching = BOOK_LINES.map((line, index) => ({ index, line })).filter((_, i) => i % 100 === 0);
    const hits = matching.slice(0, 20).map(({ index, line }) => ({
      line: index + 1,
      snippet: line,
      file: FILE_MATERIAL,
    }));
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits,
        totalMatches: matching.length,
        returned: hits.length,
        filesSearched: 1,
        filesSkipped: 0,
        filesTotal: 1,
        filesTotalCapped: false,
        hasMore: false,
        filesTooLarge: 0,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '围手术期', assetId: 'asset-9', contextLines: 0, limit: 20 });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    expect(text.length).toBeLessThanOrEqual(40_000);
    // PFL-01 fields ride on the windowed lines — each ~530-char line renders
    // as at most a ~320-char window plus the edge ellipsis.
    expect(text).toMatch(/行1｜/);
    expect(text).toMatch(/……/);
    // The honest counters, not silent drops.
    expect(text).toContain('共 130 处命中，已展示前 20 处');
    const lastLine = text.trimEnd().split('\n').at(-1) as string;
    expect(lastLine.startsWith(PC_REFS_V1_MARKER)).toBe(true);
  });

  it('the 40k budget downgrade REALLY fires: long lines + many hits degrade to one-liners, then hide (测试缺口 1)', async () => {
    // 120 hits; the 320-char window bounds each rendered block at ~420 chars,
    // so ~95 blocks fill the ~39.5k budget — the tail degrades to one-liners
    // and finally hides, with the honest counts printed.
    const hits = Array.from({ length: 120 }, (_, index) => ({
      line: index + 1,
      snippet: `行${index + 1}：${`药理学第${index + 1}章。${'外科药学围手术期用药管理规范细则。'.repeat(40)}`}`,
      file: FILE_MATERIAL,
    }));
    const facade = lineFacade({
      grepLines: async () => ({
        ok: true,
        hits,
        totalMatches: 120,
        returned: 120,
        filesSearched: 1,
        filesSkipped: 0,
        filesTotal: 1,
        filesTotalCapped: false,
        hasMore: false,
        filesTooLarge: 0,
      }),
    });
    const result = await handleProjectContextGrep(makeCtx(() => facade), { query: '外科药学', assetId: 'asset-9', contextLines: 0, limit: 100 });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // Hard cap holds.
    expect(text.length).toBeLessThanOrEqual(40_000);
    // The downgrade REALLY fired: some hits hidden.
    const hiddenMatch = text.match(/另有 (\d+) 处命中未展示/);
    expect(hiddenMatch).not.toBeNull();
    const hidden = Number(hiddenMatch![1]);
    expect(hidden).toBeGreaterThan(0);
    // The shown count is the REAL rendered number (review P3-1), and
    // shown + hidden accounts for every hit the facade returned.
    const shownMatch = text.match(/已展示前 (\d+) 处/);
    expect(shownMatch).not.toBeNull();
    const shown = Number(shownMatch![1]);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(120);
    expect(shown + hidden).toBe(120);
    expect(text).toContain('共 120 处命中，已展示前');
    // Degraded one-liners keep the 行号 usable.
    expect(text).toMatch(/行 \d+：/);
  });

  it('read_lines clips at the character budget with an exact continuation line', async () => {
    const facade = lineFacade({
      readLines: async () => ({
        ok: true,
        file: FILE_MATERIAL,
        startLine: 1,
        lines: BOOK_LINES.slice(0, PROJECT_CONTEXT_READ_LINES_MAX_LINES),
        totalLines: BOOK_LINES.length,
        truncated: true,
        bodyTruncated: false,
      }),
    });
    const result = await handleProjectContextReadLines(makeCtx(() => facade), { assetId: 'asset-9', start: 1, limit: PROJECT_CONTEXT_READ_LINES_MAX_LINES });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    // Hard cap holds, and the answer names its own truncation.
    expect(text.length).toBeLessThanOrEqual(40_000);
    expect(text).toContain('已按输出上限截断');
    const continueMatch = text.match(/传 start=(\d+) 继续读取/);
    expect(continueMatch).not.toBeNull();
    const nextStart = Number(continueMatch![1]);
    expect(nextStart).toBeGreaterThan(1);
    expect(nextStart).toBeLessThanOrEqual(13_000);
    // The last rendered line is exactly nextStart-1 and numbers stay consecutive.
    expect(text).toContain(`行${nextStart - 1}｜`);
    expect(text).not.toContain(`行${nextStart}｜`);
  });
});
