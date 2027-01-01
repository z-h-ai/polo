/**
 * POO-260 review P1-6 — tool-facade 直接测试：真实 facade＋真实
 * handleUpdatePreferences（不经任何 mock handler 层），admin 客户端用契约
 * r1 实响形状的假传输（P0-4 的「路由实响→客户端解析」钉在客户端 isolated
 * 里，本文件钉 facade→handler 全链）。
 *
 * - P0-3 回归：remember 结果**按下标**——[A, B(share), C] 三态各归其位；
 * - P1-5：scope=project 默认绑定会话项目；会话未绑定才报错；
 * - 裁决②：category 声明透传、缺省推断（about_me→preference、project→background）；
 * - forget：契约响应 {items[{matchedEntryIds}], trashedCount} → 计数；
 * - share:true 转发（信封）＋无项目工具回退项目层私有。
 */
import { describe, expect, it } from 'bun:test';

import { createPersonalMemoryChannelFacade } from './tool-facade.ts';
import { handleUpdatePreferences } from '@polo-ai/session-tools-core';
import type { SessionToolContext } from '@polo-ai/session-tools-core';
import type { PersonalMemoryChannelFacade } from '@polo-ai/session-tools-core';
import type { MemoryTransport, MemoryTransportRequest, MemoryTransportResponse } from '@polo-ai/shared/admin/memory-admin-client';
import { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';

const SPACE_KEY = { accountId: 'acc-1', productSpaceId: 'space-1' };

/** admin 契约 r1 实响形状的最小假传输（逐路由钉请求/响应）。 */
function contractTransport(script: {
  created?: Array<Record<string, unknown>>
  forget?: { items: Array<{ displayText: string; suppressionId: string; matchedEntryIds: string[] }>; trashedCount: number }
  seenPaths?: string[]
  seenBodies?: Array<unknown>
}): MemoryTransport {
  const seenPaths = script.seenPaths ?? [];
  const seenBodies = script.seenBodies ?? [];
  return {
    async request(request: MemoryTransportRequest): Promise<MemoryTransportResponse> {
      seenPaths.push(request.path);
      seenBodies.push(request.body);
      if (request.path.endsWith('/entries') && request.method === 'POST') {
        return {
          status: 201,
          json: {
            id: `e-${seenPaths.length}`,
            layer: 'global',
            projectId: null,
            category: 'preference',
            origin: 'user',
            title: 't',
            body: 'b',
            status: 'active',
            revision: 1,
            contentVersion: 1,
            hitCount: 0,
            lastHitAt: null,
            searchableAt: '2026-12-31T00:00:00.000Z',
            createdAt: '2026-12-31T00:00:00.000Z',
            updatedAt: '2026-12-31T00:00:00.000Z',
            signals: { neverHit: true, possiblyStale: false },
            // POST 响应在 DTO 之外另带可检索标志（契约批 2 行）。
            searchable: true,
          },
        };
      }
      if (request.path.endsWith('/forget') && request.method === 'POST') {
        return { status: 200, json: script.forget ?? { items: [], trashedCount: 0 } };
      }
      return { status: 200, json: {} };
    },
  };
}

function makeFacade(script: Parameters<typeof contractTransport>[0]): {
  facade: PersonalMemoryChannelFacade
  seenPaths: string[]
  seenBodies: Array<unknown>
} {
  const seenPaths: string[] = [];
  const seenBodies: Array<unknown> = [];
  const client = new MemoryAdminClient({
    adminUrl: 'https://admin.test',
    accountId: SPACE_KEY.accountId,
    productSpaceId: SPACE_KEY.productSpaceId,
    transport: contractTransport({ ...script, seenPaths, seenBodies }),
  });
  const facade = createPersonalMemoryChannelFacade({
    spaceKey: SPACE_KEY,
    resolveClient: async () => client,
    appendLog: () => {},
  });
  return { facade, seenPaths, seenBodies };
}

function makeCtx(facade: PersonalMemoryChannelFacade | null, projectSuggest?: () => { ok: boolean }): SessionToolContext {
  return {
    updatePreferences: () => {},
    ...(facade ? { getPersonalMemoryChannel: () => facade } : {}),
    ...(projectSuggest ? { getProjectContext: () => ({ suggest: projectSuggest }) } : {}),
  } as unknown as SessionToolContext;
}

async function textOf(promise: Promise<{ content?: Array<{ text?: string }>; isError?: boolean }>): Promise<{ ok: boolean; text: string }> {
  const result = await promise;
  return { ok: result.isError !== true, text: (result.content ?? []).map(part => part.text ?? '').join('') };
}

/** 修-A 回归：POST /entries 请求体的 title 必为非空字符串且 ≤200（契约 strict min(1)/max(200)）。 */
function expectContractTitle(body: unknown): string {
  const title = (body as { title?: unknown }).title;
  expect(typeof title).toBe('string');
  expect((title as string).length).toBeGreaterThan(0);
  expect((title as string).length).toBeLessThanOrEqual(200);
  return title as string;
}

describe('P1-6 tool-facade × handler 全链（契约实响形状）', () => {
  it('P0-3 回归：[A, B(share), C] 三结果各归其位，不错位不丢弃', async () => {
    const { facade, seenBodies } = makeFacade({});
    const ctx = makeCtx(facade, () => ({ ok: true }));
    const result = await textOf(handleUpdatePreferences(ctx, {
      remember: [
        { text: '全局偏好甲' },
        { text: '团队约定乙', share: true },
        { text: '全局偏好丙' },
      ],
    }));
    expect(result.ok).toBe(true);
    // 三条都出现在结果里：A/C 已记住、B 进入确认流程。
    expect(result.text).toContain('已记住：全局偏好甲');
    expect(result.text).toContain('已记住：全局偏好丙');
    expect(result.text).toContain('确认流程');
    expect(result.text).toContain('PC_DISTILL_SUGGESTIONS_V1');
    // 只写了 A/C 两条（B 走确认流程不写）。
    const createBodies = seenBodies.filter(body => typeof body === 'object' && body !== null && 'category' in (body as object));
    expect(createBodies).toHaveLength(2);
    expect((createBodies[0] as Record<string, unknown>).body).toBe('全局偏好甲');
    expect((createBodies[1] as Record<string, unknown>).body).toBe('全局偏好丙');
    // 修-A 回归：每个 POST /entries 请求体的 title 都必发且合规（去掉
    // tool-facade 的 title 生成，本断言必红）。
    expectContractTitle(createBodies[0]);
    expectContractTitle(createBodies[1]);
  });

  it('P0-3 回归：[A, B(project 无锚)] —— 校验错误上报（不再被下标错位吞掉）', async () => {
    // 会话未绑定项目（spaceKey 无 projectId）。
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: contractTransport({}),
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: { accountId: SPACE_KEY.accountId, productSpaceId: SPACE_KEY.productSpaceId },
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const ctx = makeCtx(facade);
    const result = await textOf(handleUpdatePreferences(ctx, {
      remember: [
        { text: '全局甲' },
        { text: '项目层乙', scope: 'project' },
      ],
    }));
    expect(result.ok).toBe(true);
    expect(result.text).toContain('已记住：全局甲');
    expect(result.text).toContain('未绑定项目');
    expect(result.text).toContain('未写入');
  });

  it('P1-5：scope=project 默认绑定会话项目（project 请求体带 projectId）', async () => {
    const seenBodies: Array<unknown> = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          if (request.path.endsWith('/entries') && request.method === 'POST') {
            seenBodies.push(request.body);
            return {
              status: 201,
              json: { id: 'e1', body: 'b', status: 'active', revision: 1, updatedAt: '2026-12-31T00:00:00.000Z', category: 'background', layer: 'project', origin: 'user', signals: {} },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: { accountId: SPACE_KEY.accountId, productSpaceId: SPACE_KEY.productSpaceId, projectId: 'proj-7' },
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const ctx = makeCtx(facade);
    const result = await textOf(handleUpdatePreferences(ctx, {
      remember: [{ text: '项目层条目', scope: 'project' }],
    }));
    expect(result.ok).toBe(true);
    expect(result.text).toContain('已记住');
    expect(seenBodies[0]).toMatchObject({ layer: 'project', projectId: 'proj-7', origin: 'user' });
  });

  it('裁决②：category 声明透传；缺省推断 about_me→preference', async () => {
    const seenBodies: Array<unknown> = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          if (request.path.endsWith('/entries') && request.method === 'POST') {
            seenBodies.push(request.body);
            return {
              status: 201,
              json: { id: 'e1', body: 'b', status: 'active', revision: 1, updatedAt: '2026-12-31T00:00:00.000Z', category: 'lesson', layer: 'global', origin: 'user', signals: {} },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: SPACE_KEY,
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const ctx = makeCtx(facade);
    await handleUpdatePreferences(ctx, {
      remember: [
        { text: '声明为教训', category: 'lesson' },
        { text: '缺省推断' },
      ],
    });
    expect(seenBodies[0]).toMatchObject({ category: 'lesson' });
    expect(seenBodies[1]).toMatchObject({ category: 'preference' });
  });

  it('forget：契约响应计数（matchedEntryIds 求和／无匹配计数）', async () => {
    const { facade } = makeFacade({
      forget: {
        items: [
          { displayText: '旧地址', suppressionId: 's1', matchedEntryIds: ['e1', 'e2'] },
          { displayText: '不存在的事', suppressionId: 's2', matchedEntryIds: [] },
        ],
        trashedCount: 2,
      },
    });
    const ctx = makeCtx(facade);
    const result = await textOf(handleUpdatePreferences(ctx, { forget: ['旧地址', '不存在的事'] }));
    expect(result.ok).toBe(true);
    expect(result.text).toContain('已忘掉 2 条匹配记忆');
    expect(result.text).toContain('1 条无匹配');
    expect(result.text).toContain('抑制');
  });

  it('顺带④：forget 预校验（真 facade）——归一化 <4 逐条剔除不拖垮整批', async () => {
    const seenBodies: Array<unknown> = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          if (request.path.endsWith('/forget') && request.method === 'POST') {
            seenBodies.push(request.body);
            return {
              status: 200,
              json: { items: [{ displayText: '忘掉排期表', suppressionId: 's1', matchedEntryIds: ['e1'] }], trashedCount: 1 },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: SPACE_KEY,
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const outcome = await facade.forget(['忘掉排期表', 'abc']);
    // 契约：归一化 ≥4 才能建抑制——'abc'（3 字符）被预校验剔除，未发给服务端。
    expect(outcome.ok).toBe(true);
    expect(outcome.matchedCount).toBe(1);
    expect(outcome.dropped).toBe(1);
    expect((seenBodies[0] as { items: string[] }).items).toEqual(['忘掉排期表']);
  });

  it('share:true 无项目工具 → 回退项目层私有写入并在结果中说明', async () => {
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          if (request.path.endsWith('/entries') && request.method === 'POST') {
            return {
              status: 201,
              json: { id: 'e1', body: 'b', status: 'active', revision: 1, updatedAt: '2026-12-31T00:00:00.000Z', category: 'background', layer: 'project', origin: 'user', projectId: 'proj-7', signals: {} },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: { accountId: SPACE_KEY.accountId, productSpaceId: SPACE_KEY.productSpaceId, projectId: 'proj-7' },
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const ctx = makeCtx(facade); // 无 getProjectContext → 回退
    const result = await textOf(handleUpdatePreferences(ctx, {
      remember: [{ text: '团队约定：周五发布', share: true }],
    }));
    expect(result.ok).toBe(true);
    expect(result.text).not.toContain('PC_DISTILL_SUGGESTIONS_V1');
    expect(result.text).toContain('项目层私有');
  });

  it('修-A 回归：多行长正文（含以空行开头）——title 非空、≤200、无内嵌换行', async () => {
    const seenBodies: Array<unknown> = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          if (request.path.endsWith('/entries') && request.method === 'POST') {
            seenBodies.push(request.body);
            return {
              status: 201,
              json: { id: 'e1', body: 'b', status: 'active', revision: 1, updatedAt: '2026-12-31T00:00:00.000Z', category: 'preference', layer: 'global', origin: 'user', signals: {} },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: SPACE_KEY,
      resolveClient: async () => client,
      appendLog: () => {},
    });
    // 以空行开头的多行长正文：旧内联实现会回退到含换行的全文，生成内嵌换行
    // title（如 "- 偏好甲\n- 偏好乙"）——修后必须只取首个非空行。
    const longBody = [
      '',
      '',
      '- 偏好甲：回复排版相关的第一条偏好描述',
      '- 偏好乙：第二条偏好描述',
      '',
      ...Array.from({ length: 30 }, (_, i) => `- 补充偏好${i}：这一行让正文远超 200 字符，验证 title 只取首行`),
    ].join('\n');
    const outcome = await facade.remember([{ text: longBody }]);
    expect(outcome.items[0]!.outcome).toBe('saved');
    expect(seenBodies).toHaveLength(1);
    expect((seenBodies[0] as Record<string, unknown>).body).toBe(longBody);
    const title = expectContractTitle(seenBodies[0]);
    expect(title.includes('\n')).toBe(false);
    expect(title.startsWith('- 偏好甲')).toBe(true);
  });

  it('修-A 回归：首行超 200 的输入——title 句界截断 ≤200', async () => {
    const seenBodies: Array<unknown> = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          if (request.path.endsWith('/entries') && request.method === 'POST') {
            seenBodies.push(request.body);
            return {
              status: 201,
              json: { id: 'e1', body: 'b', status: 'active', revision: 1, updatedAt: '2026-12-31T00:00:00.000Z', category: 'preference', layer: 'global', origin: 'user', signals: {} },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: SPACE_KEY,
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const firstLine = '这是一句测试用偏好描述。'.repeat(25); // 300 字符
    const outcome = await facade.remember([{ text: `${firstLine}\n第二行内容` }]);
    expect(outcome.items[0]!.outcome).toBe('saved');
    expect(seenBodies).toHaveLength(1);
    const title = expectContractTitle(seenBodies[0]);
    expect(title.length).toBeLessThanOrEqual(200);
    // 句界截断：在句号处收尾（且不早于一半），不是对 200 硬切。
    expect(title.endsWith('。')).toBe(true);
    expect(firstLine.startsWith(title)).toBe(true);
  });

  it('P2 复查：纯空白正文被显式拒绝，不发空 title/空 body（零请求）', async () => {
    const { facade, seenPaths } = makeFacade({});
    const outcome = await facade.remember([{ text: '   \n\t ' }]);
    expect(outcome.ok).toBe(true);
    expect(outcome.items[0]!.outcome).toBe('error');
    expect(outcome.items[0]!.detail).toContain('为空');
    expect(seenPaths).toHaveLength(0);
  });

  it('顺带④门槛形态："a b c" 归一化后 <4 被剔除，原文出现在结果说明中', async () => {
    const { facade } = makeFacade({
      forget: {
        items: [{ displayText: '忘掉排期表', suppressionId: 's1', matchedEntryIds: ['e1'] }],
        trashedCount: 1,
      },
    });
    const ctx = makeCtx(facade);
    const result = await textOf(handleUpdatePreferences(ctx, { forget: ['忘掉排期表', 'a b c'] }));
    expect(result.ok).toBe(true);
    expect(result.text).toContain('已忘掉 1 条匹配记忆');
    expect(result.text).toContain('1 条未提交');
    // 剔除条目的原文出现在结果说明里（模型看得见哪条没提交、为什么）。
    expect(result.text).toContain('a b c');
  });

  it('修-D：query 模式 limit=100 → POST /search 请求体 limit 钳到 50', async () => {
    const seen: Array<{ path: string; body: unknown }> = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          seen.push({ path: request.path, body: request.body });
          if (request.path.endsWith('/search') && request.method === 'POST') {
            return { status: 200, json: { items: [{ id: 'h1', kind: 'entry', body: '命中正文', matchScore: 2 }] } };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: SPACE_KEY,
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const outcome = await facade.search({ query: '偏好', limit: 100 });
    expect(outcome.ok).toBe(true);
    expect(outcome.hits).toHaveLength(1);
    const search = seen.find(item => item.path.endsWith('/search') && typeof item.body === 'object' && item.body !== null);
    expect(search).toBeDefined();
    expect((search!.body as { limit?: number }).limit).toBe(50);
    expect((search!.body as { query?: string }).query).toBe('偏好');
  });

  it('修-D：list 模式 limit=200 → listEntries 请求 limit 钳到 100（URL query）', async () => {
    const seenPaths: string[] = [];
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: SPACE_KEY.accountId,
      productSpaceId: SPACE_KEY.productSpaceId,
      transport: {
        async request(request) {
          seenPaths.push(request.path);
          // listEntries 的路径带 URL query（…/entries?status=active&limit=…）。
          if (request.path.includes('/entries?') && request.method === 'GET') {
            return {
              status: 200,
              json: { items: [{ id: 'e1', category: 'preference', title: 't', body: '正文', updatedAt: '2026-12-31T00:00:00.000Z', status: 'active', revision: 1 }], total: 1, nextCursor: null },
            };
          }
          return { status: 200, json: {} };
        },
      },
    });
    const facade = createPersonalMemoryChannelFacade({
      spaceKey: SPACE_KEY,
      resolveClient: async () => client,
      appendLog: () => {},
    });
    const outcome = await facade.search({ list: true, limit: 200 });
    expect(outcome.ok).toBe(true);
    expect(outcome.hits).toHaveLength(1);
    const listPath = seenPaths.find(path => path.includes('/entries?'));
    expect(listPath).toBeDefined();
    expect(listPath).toContain('limit=100');
    expect(listPath).not.toContain('limit=200');
  });
});
