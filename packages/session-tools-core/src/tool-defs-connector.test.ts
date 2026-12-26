/**
 * POO-486 U2 + U3 — the connector tools: registration gating, safe-mode
 * classification and the fail-closed handler behavior (Feishu trio + the U3
 * DingTalk/WeCom read pairs, ONE visibility group).
 */

import { describe, it, expect } from 'bun:test';
import {
  CONNECTOR_TOOL_NAMES,
  CONNECTOR_TOOL_NAME_SET,
  CONNECTOR_FEISHU_SEARCH_TOOL_NAME,
  CONNECTOR_FEISHU_FETCH_TOOL_NAME,
  CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME,
  CONNECTOR_DINGTALK_SEARCH_TOOL_NAME,
  CONNECTOR_DINGTALK_FETCH_TOOL_NAME,
  CONNECTOR_WECOM_SEARCH_TOOL_NAME,
  CONNECTOR_WECOM_FETCH_TOOL_NAME,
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
  handleConnectorDingtalkSearch,
  handleConnectorDingtalkFetch,
  handleConnectorWecomSearch,
  handleConnectorWecomFetch,
} from './handlers/connector-tools.ts';

const CONNECTOR_SEARCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_FEISHU_SEARCH_TOOL_NAME);
const CONNECTOR_FETCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_FEISHU_FETCH_TOOL_NAME);
const CONNECTOR_PUT_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME);
const DINGTALK_SEARCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_DINGTALK_SEARCH_TOOL_NAME);
const DINGTALK_FETCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_DINGTALK_FETCH_TOOL_NAME);
const WECOM_SEARCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_WECOM_SEARCH_TOOL_NAME);
const WECOM_FETCH_DEF = SESSION_TOOL_DEFS.find(def => def.name === CONNECTOR_WECOM_FETCH_TOOL_NAME);

describe('connector session tools (POO-486 U2 + U3)', () => {
  it('registers the seven tools in the canonical registry', () => {
    expect(CONNECTOR_SEARCH_DEF).toBeDefined();
    expect(CONNECTOR_FETCH_DEF).toBeDefined();
    expect(CONNECTOR_PUT_DEF).toBeDefined();
    expect(DINGTALK_SEARCH_DEF).toBeDefined();
    expect(DINGTALK_FETCH_DEF).toBeDefined();
    expect(WECOM_SEARCH_DEF).toBeDefined();
    expect(WECOM_FETCH_DEF).toBeDefined();
    expect(CONNECTOR_TOOL_NAMES).toHaveLength(7);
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

  it('shows each family only when ITS flag is set (POO-486 P1-4 per-family visibility)', () => {
    const all = getSessionToolNames({
      allowFeishuConnectorTools: true,
      allowDingtalkConnectorTools: true,
      allowWecomConnectorTools: true,
    });
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(all.has(name)).toBe(true);
    }
    const off = getSessionToolNames({
      allowFeishuConnectorTools: false,
      allowDingtalkConnectorTools: false,
      allowWecomConnectorTools: false,
    });
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(off.has(name)).toBe(false);
    }
  });

  it('a family flag arms ONLY its own tools (P1-4: the one-flag leak is gone)', () => {
    // Only Feishu connected: the Feishu trio shows, the DingTalk/WeCom pairs
    // stay hidden (the old ONE-flag form exposed them).
    const feishuOnly = getSessionToolNames({ allowFeishuConnectorTools: true });
    expect(feishuOnly.has(CONNECTOR_FEISHU_SEARCH_TOOL_NAME)).toBe(true);
    expect(feishuOnly.has(CONNECTOR_FEISHU_FETCH_TOOL_NAME)).toBe(true);
    expect(feishuOnly.has(CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME)).toBe(true);
    expect(feishuOnly.has(CONNECTOR_DINGTALK_SEARCH_TOOL_NAME)).toBe(false);
    expect(feishuOnly.has(CONNECTOR_DINGTALK_FETCH_TOOL_NAME)).toBe(false);
    expect(feishuOnly.has(CONNECTOR_WECOM_SEARCH_TOOL_NAME)).toBe(false);
    expect(feishuOnly.has(CONNECTOR_WECOM_FETCH_TOOL_NAME)).toBe(false);

    const dingtalkOnly = getSessionToolNames({ allowDingtalkConnectorTools: true });
    expect(dingtalkOnly.has(CONNECTOR_DINGTALK_SEARCH_TOOL_NAME)).toBe(true);
    expect(dingtalkOnly.has(CONNECTOR_DINGTALK_FETCH_TOOL_NAME)).toBe(true);
    expect(dingtalkOnly.has(CONNECTOR_FEISHU_SEARCH_TOOL_NAME)).toBe(false);

    const wecomOnly = getSessionToolNames({ allowWecomConnectorTools: true });
    expect(wecomOnly.has(CONNECTOR_WECOM_SEARCH_TOOL_NAME)).toBe(true);
    expect(wecomOnly.has(CONNECTOR_WECOM_FETCH_TOOL_NAME)).toBe(true);
    expect(wecomOnly.has(CONNECTOR_FEISHU_SEARCH_TOOL_NAME)).toBe(false);
  });

  it('the json-schema (Pi proxy) surface respects the same per-family gates', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(def => def.name);
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(off.includes(`mcp__session__${name}`)).toBe(false);
    }
    const on = getToolDefsAsJsonSchema({
      prefix: 'mcp__session__',
      allowFeishuConnectorTools: true,
      allowDingtalkConnectorTools: true,
      allowWecomConnectorTools: true,
    }).map(def => def.name);
    for (const name of CONNECTOR_TOOL_NAMES) {
      expect(on.includes(`mcp__session__${name}`)).toBe(true);
    }
  });

  it('classifies search/fetch as safe-mode allowed and the two put tools as blocked', () => {
    expect(CONNECTOR_SEARCH_DEF?.safeMode).toBe('allow');
    expect(CONNECTOR_SEARCH_DEF?.readOnly).toBe(true);
    expect(CONNECTOR_FETCH_DEF?.safeMode).toBe('allow');
    expect(CONNECTOR_FETCH_DEF?.readOnly).toBe(true);
    expect(CONNECTOR_PUT_DEF?.safeMode).toBe('block');
    expect(CONNECTOR_PUT_DEF?.readOnly).toBe(false);
    // POO-486 U3: the DingTalk/WeCom read pairs are read-only lookups.
    expect(DINGTALK_SEARCH_DEF?.safeMode).toBe('allow');
    expect(DINGTALK_SEARCH_DEF?.readOnly).toBe(true);
    expect(DINGTALK_FETCH_DEF?.safeMode).toBe('allow');
    expect(DINGTALK_FETCH_DEF?.readOnly).toBe(true);
    expect(WECOM_SEARCH_DEF?.safeMode).toBe('allow');
    expect(WECOM_SEARCH_DEF?.readOnly).toBe(true);
    expect(WECOM_FETCH_DEF?.safeMode).toBe('allow');
    expect(WECOM_FETCH_DEF?.readOnly).toBe(true);
  });

  it('the descriptions carry the connection gate in model-visible text', () => {
    for (const def of [CONNECTOR_SEARCH_DEF, CONNECTOR_FETCH_DEF, CONNECTOR_PUT_DEF]) {
      expect(def?.description).toContain('仅当飞书已连接时可用');
    }
    for (const def of [DINGTALK_SEARCH_DEF, DINGTALK_FETCH_DEF]) {
      expect(def?.description).toContain('仅当钉钉已连接时可用');
    }
    for (const def of [WECOM_SEARCH_DEF, WECOM_FETCH_DEF]) {
      expect(def?.description).toContain('仅当企业微信已连接时可用');
    }
  });

  it('the U3 descriptions state the read identity and the WeCom boundary', () => {
    // DingTalk reads run as the CONNECTED USER (--as user semantics).
    expect(DINGTALK_SEARCH_DEF?.description).toContain('--as user');
    expect(DINGTALK_FETCH_DEF?.description).toContain('--as user');
    // WeCom states the known read boundary in model-visible text.
    expect(WECOM_SEARCH_DEF?.description).toContain('KNOWN BOUNDARY');
    expect(WECOM_FETCH_DEF?.description).toContain('admin-configured app');
    expect(WECOM_FETCH_DEF?.description).toContain('7 days');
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

// ---------------------------------------------------------------------------
// POO-486 U3: the DingTalk/WeCom read pairs — same fail-closed + forwarding
// ---------------------------------------------------------------------------

describe('dingtalk/wecom tool handlers (POO-486 U3)', () => {
  it('fail closed with the connect hint when no facade resolves', async () => {
    const dingtalkSearch = await handleConnectorDingtalkSearch(EMPTY_CTX, { query: '方案' });
    expect(dingtalkSearch.isError).toBe(true);
    const dingtalkFetch = await handleConnectorDingtalkFetch(EMPTY_CTX, { url_or_token: 'https://x' });
    expect(dingtalkFetch.isError).toBe(true);
    const wecomSearch = await handleConnectorWecomSearch(EMPTY_CTX, { query: '方案' });
    expect(wecomSearch.isError).toBe(true);
    const wecomFetch = await handleConnectorWecomFetch(EMPTY_CTX, { url_or_token: 'https://x' });
    expect(wecomFetch.isError).toBe(true);
    const dingtalkText = (dingtalkSearch.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(dingtalkText).toContain('还没有连接钉钉');
    const wecomText = (wecomSearch.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(wecomText).toContain('还没有连接企业微信');
  });

  it('forward to the facade (dingtalk search/fetch hit the facade verbatim)', async () => {
    const calls: string[] = [];
    const ctx = {
      ...EMPTY_CTX,
      getConnectorTools: () => ({
        dingtalkSearch: async (query: string) => {
          calls.push(`dingtalk-search:${query}`);
          return { ok: true, hits: [{ title: '产品方案', url: 'https://alidocs.example/1', snippet: '第一段' }] };
        },
        dingtalkFetch: async (urlOrToken: string) => {
          calls.push(`dingtalk-fetch:${urlOrToken}`);
          return { ok: true, title: '产品方案', url: 'https://alidocs.example/1', markdown: '# 正文' };
        },
        wecomSearch: async () => ({ ok: true, hits: [] }),
        wecomFetch: async () => ({ ok: true, markdown: '' }),
      }),
    } as unknown as SessionToolContext;

    const search = await handleConnectorDingtalkSearch(ctx, { query: '方案' });
    expect(search.isError).toBe(false);
    const searchText = (search.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(searchText).toContain('产品方案');
    expect(searchText).toContain('connector_dingtalk_fetch');
    const fetch = await handleConnectorDingtalkFetch(ctx, { url_or_token: 'https://alidocs.example/1' });
    expect(fetch.isError).toBe(false);
    const fetchText = (fetch.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(fetchText).toContain('# 正文');
    expect(calls).toEqual([
      'dingtalk-search:方案',
      'dingtalk-fetch:https://alidocs.example/1',
    ]);
  });

  it('surface the WeCom boundary sentence verbatim (search + refused fetch)', async () => {
    const ctx = {
      ...EMPTY_CTX,
      getConnectorTools: () => ({
        dingtalkSearch: async () => ({ ok: true, hits: [] }),
        dingtalkFetch: async () => ({ ok: true, markdown: '' }),
        wecomSearch: async () => ({ ok: false, hits: [], error: '企业微信机器人通道暂时没有搜索公司文档的接口：机器人只能读写它自己被授权的文档。' }),
        wecomFetch: async () => ({ ok: false, error: '没能读到这份文档的内容：机器人通道只能读取它自己被授权（创建）的文档；公司已有文档需要管理员在管理后台配置后才能读取。' }),
      }),
    } as unknown as SessionToolContext;

    const search = await handleConnectorWecomSearch(ctx, { query: '周报' });
    expect(search.isError).toBe(true);
    const searchText = (search.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(searchText).toContain('没有搜索公司文档的接口');

    const fetch = await handleConnectorWecomFetch(ctx, { url_or_token: 'https://x' });
    expect(fetch.isError).toBe(true);
    const fetchText = (fetch.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(fetchText).toContain('管理员在管理后台配置');
  });

  it('reject malformed arguments (unknown keys / empty query)', async () => {
    const ctx = {
      ...EMPTY_CTX,
      getConnectorTools: () => null,
    } as unknown as SessionToolContext;
    const badSearch = await handleConnectorDingtalkSearch(ctx, { query: '', rogue: true });
    expect(badSearch.isError).toBe(true);
    const badFetch = await handleConnectorWecomFetch(ctx, { url_or_token: 123 });
    expect(badFetch.isError).toBe(true);
  });
});
