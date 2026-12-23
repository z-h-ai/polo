/**
 * POO-486 U2 — the Feishu connector tools: registration gating, safe-mode
 * classification and the fail-closed handler behavior.
 */

import { describe, it, expect } from 'bun:test';
import {
  CONNECTOR_TOOL_NAMES,
  CONNECTOR_TOOL_NAME_SET,
  CONNECTOR_FEISHU_SEARCH_TOOL_NAME,
  CONNECTOR_FEISHU_FETCH_TOOL_NAME,
  CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME,
} from './connector-tools-types.ts';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
} from './tool-defs.ts';
import type { SessionToolContext } from './context.ts';
import {
  handleConnectorFeishuSearch,
  handleConnectorFeishuFetch,
  handleConnectorPutToLibrary,
} from './handlers/connector-tools.ts';

const CONNECTOR_SEARCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_FEISHU_SEARCH_TOOL_NAME);
const CONNECTOR_FETCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_FEISHU_FETCH_TOOL_NAME);
const CONNECTOR_PUT_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME);

describe('connector session tools (POO-486 U2)', () => {
  it('registers the three tools in the canonical registry', () => {
    expect(CONNECTOR_SEARCH_DEF).toBeDefined();
    expect(CONNECTOR_FETCH_DEF).toBeDefined();
    expect(CONNECTOR_PUT_DEF).toBeDefined();
    expect(CONNECTOR_TOOL_NAMES).toHaveLength(3);
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(CONNECTOR_TOOL_NAME_SET.has(name)).toBe(true);
    }
  });

  it('hides the tools by default (fail closed, like allowProjectContext)', () => {
    const names = getSessionToolNames();
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(names.has(name)).toBe(false);
    }
  });

  it('shows the tools only when allowConnectorTools is set', () => {
    const names = getSessionToolNames({ allowConnectorTools: true });
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(names.has(name)).toBe(true);
    }
    const off = getSessionToolNames({ allowConnectorTools: false });
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(off.has(name)).toBe(false);
    }
  });

  it('the json-schema (Pi proxy) surface respects the same gate', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(def => def.name);
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(off.includes(`mcp__session__${name}`)).toBe(false);
    }
    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowConnectorTools: true }).map(def => def.name);
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(on.includes(`mcp__session__${name}`)).toBe(true);
    }
  });

  it('classifies search/fetch as safe-mode allowed and the put tool as blocked', () => {
    expect(CONNECTOR_SEARCH_DEF?.safeMode).toBe('allow');
    expect(CONNECTOR_SEARCH_DEF?.readOnly).toBe(true);
    expect(CONNECTOR_FETCH_DEF?.safeMode).toBe('allow');
    expect(CONNECTOR_FETCH_DEF?.readOnly).toBe(true);
    expect(CONNECTOR_PUT_DEF?.safeMode).toBe('block');
    expect(CONNECTOR_PUT_DEF?.readOnly).toBe(false);
  });

  it('the descriptions carry the connection gate in model-visible text', () => {
    for (const def of [CONNECTOR_SEARCH_DEF, CONNECTOR_FETCH_DEF, CONNECTOR_PUT_DEF]) {
      expect(def?.description).toContain('仅当飞书已连接时可用');
    }
  });
});

// ---------------------------------------------------------------------------
// Handler fail-closed behavior
// ---------------------------------------------------------------------------

const EMPTY_CTX: SessionToolContext = {
  sessionId: 'test-session',
  workspacePath: '/tmp/test-workspace',
  callbacks: { onPlanSubmitted: () => {} },
  fs: {
    exists: () => false,
    readFile: () => '',
    readFileBuffer: () => Buffer.alloc(0),
    writeFile: () => {},
    isDirectory: () => false,
    readdir: () => [],
    stat: () => ({ size: 0, isDirectory: () => false }),
  },
  get sourcesPath() { return '/tmp/test-workspace/sources'; },
  get skillsPath() { return '/tmp/test-workspace/skills'; },
  plansFolderPath: '/tmp/test-workspace/plans',
} as unknown as SessionToolContext;

describe('connector tool handlers', () => {
  it('fail closed with the connect hint when no facade resolves', async () => {
    const search = await handleConnectorFeishuSearch(EMPTY_CTX, { query: '方案' });
    expect(search.isError).toBe(true);
    expect(search.content[0]).toMatchObject({});

    const fetch = await handleConnectorFeishuFetch(EMPTY_CTX, { url_or_token: 'https://x' });
    expect(fetch.isError).toBe(true);

    const put = await handleConnectorPutToLibrary(EMPTY_CTX, { name: '方案', kind: 'document', source_ref: 'https://x' });
    expect(put.isError).toBe(true);
    const text = (fetch.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(text).toContain('还没有连接飞书');
  });

  it('forward to the facade and format results (search hits)', async () => {
    const calls: string[] = [];
    const ctx = {
      ...EMPTY_CTX,
      getConnectorTools: () => ({
        feishuSearch: async (query: string) => {
          calls.push(`search:${query}`);
          return { ok: true, hits: [{ title: '产品方案', url: 'https://feishu.example/1', snippet: '第一段' }] };
        },
        feishuFetch: async () => ({ ok: true, title: '产品方案', url: 'https://feishu.example/1', markdown: '# 正文' }),
        putToLibrary: async () => ({ ok: true, message: '已放进资料库' }),
      }),
    } as unknown as SessionToolContext;

    const search = await handleConnectorFeishuSearch(ctx, { query: '方案' });
    expect(search.isError).toBe(false);
    expect(calls).toEqual(['search:方案']);
    const text = (search.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(text).toContain('产品方案');
    expect(text).toContain('connector_feishu_fetch');
  });

  it('surface the facade error verbatim when the fetch is refused', async () => {
    const ctx = {
      ...EMPTY_CTX,
      getConnectorTools: () => ({
        feishuSearch: async () => ({ ok: true, hits: [] }),
        feishuFetch: async () => ({ ok: false, error: '没能读取这份飞书文档的内容，请确认链接后重试。' }),
        putToLibrary: async () => ({ ok: false, message: '现在无法放进资料库：当前会话不在项目里。' }),
      }),
    } as unknown as SessionToolContext;

    const fetch = await handleConnectorFeishuFetch(ctx, { url_or_token: 'https://x' });
    expect(fetch.isError).toBe(true);
    const text = (fetch.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(text).toContain('没能读取这份飞书文档的内容');

    const put = await handleConnectorPutToLibrary(ctx, { name: 'n', kind: 'sheet', source_ref: 'https://x' });
    expect(put.isError).toBe(true);
    const putText = (put.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(putText).toContain('不在项目里');
  });
});
