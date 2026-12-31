/**
 * POO-260 U-C2 — 记忆 API 类型化客户端（打桩）：
 * - `pm_unavailable` / 网络错误 → 抛 `MemoryUnavailable`，绝不映射为空结果；
 * - `pm_disabled` → 抛 `MemoryDisabledError` 且回写空间开关缓存为关；
 * - 成功响应回写缓存（capabilities 带 enabled；其余成功调用写开）；
 * - `pm_feature_disabled` / 404 / 409 带码失败 → 语义错误；
 * - 真实 fetch 传输把网络故障折为 `MemoryUnavailable`。
 *
 * isolated：本文件自管 POLO_AI_CONFIG_DIR（仓库根 bunfig preload 已隔离；
 * 显式再设一次以防非根目录起跑）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.POLO_AI_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), 'poo260-memory-client-'));

import {
  MemoryAdminClient,
  MemoryApiError,
  MemoryDisabledError,
  MemoryFeatureDisabledError,
  MemoryUnavailable,
  createFetchMemoryTransport,
  type MemoryTransport,
  type MemoryTransportRequest,
  type MemoryTransportResponse,
} from '../memory-admin-client.ts';
import { getMemorySpaceSwitch } from '../../config/storage.ts';
import { CONFIG_DIR } from '../../config/paths.ts';
import { createProductSpaceContextKey } from '../../product-spaces/context-key.ts';

// updateStoredConfig 需要一份可读的 config.json（隔离目录只预置 defaults）。
mkdirSync(CONFIG_DIR, { recursive: true });
if (!existsSync(join(CONFIG_DIR, 'config.json'))) {
  writeFileSync(join(CONFIG_DIR, 'config.json'), JSON.stringify({
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
  }), 'utf8');
}

const ACCOUNT = 'acc-mem-test';
const SPACE = 'space-mem-test';
const CACHE_KEY = createProductSpaceContextKey(ACCOUNT as never, SPACE as never);

/** 假传输：按脚本应答，记录收到的请求。 */
function stubTransport(
  handler: (request: MemoryTransportRequest) => MemoryTransportResponse,
): MemoryTransport & { calls: MemoryTransportRequest[] } {
  const calls: MemoryTransportRequest[] = [];
  return {
    calls,
    async request(request) {
      calls.push(request);
      return handler(request);
    },
  };
}

function makeClient(transport: MemoryTransport): MemoryAdminClient {
  return new MemoryAdminClient({ adminUrl: 'https://admin.test', accountId: ACCOUNT, productSpaceId: SPACE, transport });
}

describe('成功路径与缓存回写（D8：任何成功响应即回写）', () => {
  it('getCapabilities 解析 {featureEnabled, enabled, counts} 并回写缓存', async () => {
    const transport = stubTransport(req => {
      expect(req.method).toBe('GET');
      expect(req.path).toBe(`/api/memory/${SPACE}/capabilities`);
      return {
        status: 200,
        json: { featureEnabled: true, enabled: true, counts: { entries: 7, ongoing: 2, digests: 5 } },
      };
    });
    const capabilities = await makeClient(transport).getCapabilities(SPACE);
    expect(capabilities).toEqual({
      featureEnabled: true,
      enabled: true,
      counts: { entries: 7, ongoing: 2, digests: 5 },
    });
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(true);
    expect(typeof getMemorySpaceSwitch(CACHE_KEY)?.fetchedAt).toBe('number');
  });

  it('getSettings / updateSettings 以响应里的 enabled 回写缓存', async () => {
    const transport = stubTransport(req => {
      if (req.path === `/api/memory/${SPACE}/settings` && req.method === 'GET') {
        return { status: 200, json: { enabled: false } };
      }
      if (req.path === `/api/memory/${SPACE}/settings` && req.method === 'PATCH') {
        expect(req.body).toEqual({ enabled: true });
        return { status: 200, json: { enabled: true } };
      }
      return { status: 404, json: { code: 'pm_not_found' } };
    });
    const client = makeClient(transport);
    expect((await client.getSettings(SPACE)).enabled).toBe(false);
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(false);
    expect((await client.updateSettings(SPACE, true)).enabled).toBe(true);
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(true);
  });

  it('listEntries 透传查询参数并返回 entries；成功即写缓存 enabled=true', async () => {
    const transport = stubTransport(req => {
      expect(req.path).toBe(`/api/memory/${SPACE}/entries?category=ongoing&limit=50`);
      return { status: 200, json: { entries: [{ id: 'e1', body: '在办', status: 'active', revision: 3 }], cursor: 'c2', total: 1 } };
    });
    const list = await makeClient(transport).listEntries(SPACE, { category: 'ongoing', limit: 50 });
    expect(list.entries.map(e => e.id)).toEqual(['e1']);
    expect(list.cursor).toBe('c2');
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(true);
  });
});

describe('MemoryUnavailable 语义（永不把故障答成空结果）', () => {
  it('503 pm_unavailable → MemoryUnavailable（列表与检索方法同样抛错，不返回空数组）', async () => {
    const transport = stubTransport(() => ({ status: 503, json: { code: 'pm_unavailable', message: 'db down' } }));
    const client = makeClient(transport);
    await expect(client.listEntries(SPACE)).rejects.toBeInstanceOf(MemoryUnavailable);
    await expect(client.searchMemory(SPACE, { query: '周报' })).rejects.toBeInstanceOf(MemoryUnavailable);
    await expect(client.listSuppressions(SPACE)).rejects.toBeInstanceOf(MemoryUnavailable);
    await expect(client.getCapabilities(SPACE)).rejects.toBeInstanceOf(MemoryUnavailable);
  });

  it('传输层抛错（网络故障）→ 折为 MemoryUnavailable', async () => {
    const transport: MemoryTransport = {
      async request() {
        throw new Error('ECONNRESET');
      },
    };
    await expect(makeClient(transport).listEntries(SPACE)).rejects.toBeInstanceOf(MemoryUnavailable);
  });

  it('故障时缓存不动（缓存绝不覆盖服务端裁决，也不是故障裁决）', async () => {
    const before = getMemorySpaceSwitch(CACHE_KEY);
    const transport = stubTransport(() => ({ status: 503, json: { code: 'pm_unavailable' } }));
    await makeClient(transport).listEntries(SPACE).catch(() => undefined);
    expect(getMemorySpaceSwitch(CACHE_KEY)).toEqual(before);
  });
});

describe('pm_disabled / pm_feature_disabled（D7/D8）', () => {
  it('403 pm_disabled → MemoryDisabledError 且缓存回写为关', async () => {
    const transport = stubTransport(() => ({ status: 403, json: { code: 'pm_disabled', message: 'user off' } }));
    await expect(makeClient(transport).createEntry(SPACE, {
      layer: 'global', category: 'preference', body: '正文',
    })).rejects.toBeInstanceOf(MemoryDisabledError);
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(false);
  });

  it('403 pm_feature_disabled → MemoryFeatureDisabledError（不动空间缓存）', async () => {
    const before = getMemorySpaceSwitch(CACHE_KEY);
    const transport = stubTransport(() => ({ status: 403, json: { code: 'pm_feature_disabled' } }));
    await expect(makeClient(transport).getCapabilities(SPACE)).rejects.toBeInstanceOf(MemoryFeatureDisabledError);
    expect(getMemorySpaceSwitch(CACHE_KEY)).toEqual(before);
  });
});

describe('带码失败（§4 错误码）', () => {
  it('404（越权/未知空间，一律不可枚举的 pm_not_found）→ MemoryApiError', async () => {
    const transport = stubTransport(() => ({ status: 404, json: {} }));
    const error = await makeClient(transport).getEntry(SPACE, 'e-x').catch(e => e);
    expect(error).toBeInstanceOf(MemoryApiError);
    expect((error as MemoryApiError).code).toBe('pm_not_found');
    expect((error as MemoryApiError).status).toBe(404);
  });

  it('409 pm_revision_conflict / 422 pm_body_too_long 原样带码抛出', async () => {
    const transport = stubTransport(req => {
      if (req.method === 'PATCH') return { status: 409, json: { code: 'pm_revision_conflict', message: 'stale revision' } };
      return { status: 422, json: { code: 'pm_body_too_long', message: 'body > 2000' } };
    });
    const client = makeClient(transport);
    const conflict = await client.updateEntry(SPACE, 'e1', { expectedRevision: 1 }).catch(e => e);
    expect((conflict as MemoryApiError).code).toBe('pm_revision_conflict');
    const tooLong = await client.createEntry(SPACE, {
      layer: 'global', category: 'background', body: 'x'.repeat(2001),
    }).catch(e => e);
    expect((tooLong as MemoryApiError).code).toBe('pm_body_too_long');
  });

  it('未知码/无码 5xx → pm_unknown MemoryApiError；POST 形状按 §4（batch/search/forget）', async () => {
    const transport = stubTransport(req => {
      if (req.path === `/api/memory/${SPACE}/entries/batch`) {
        expect((req.body as Record<string, unknown>).sourceKeyPrefix).toBe('S:g5:1');
        return { status: 200, json: { appliedIds: ['n1'], unchangedIds: ['n2'], searchable: true, searchableAt: 123 } };
      }
      if (req.path === `/api/memory/${SPACE}/forget`) {
        expect(req.body).toEqual({ items: ['旧地址'] });
        return { status: 200, json: { matched: 0, suppressed: true } };
      }
      return { status: 500, json: { message: 'boom' } };
    });
    const client = makeClient(transport);
    const batch = await client.batchApplyEntries(SPACE, { items: [], sourceKeyPrefix: 'S:g5:1' });
    expect(batch.appliedIds).toEqual(['n1']);
    expect(batch.unchangedIds).toEqual(['n2']);
    await client.forget(SPACE, ['旧地址']);
    const error = await client.listHistory(SPACE).catch(e => e);
    expect((error as MemoryApiError).code).toBe('pm_unknown');
  });
});

describe('打桩传输请求形状（§4 路由族）', () => {
  it('版本族/恢复族/整理族/trash 的方法与路径', async () => {
    const transport = stubTransport(req => {
      if (req.path === `/api/memory/${SPACE}/entries/e1/versions`) return { status: 200, json: { versions: [{ version: 1 }] } };
      if (req.path === `/api/memory/${SPACE}/entries/e1/versions/2`) return { status: 200, json: { version: 2 } };
      if (req.path === `/api/memory/${SPACE}/entries/e1/restore-version`) {
        expect(req.body).toEqual({ version: 2 });
        return { status: 200, json: { id: 'e1', body: '旧值', status: 'active', revision: 9 } };
      }
      if (req.path === `/api/memory/${SPACE}/entries/e1/related`) return { status: 200, json: { related: [{ id: 'r1', body: '相关' }] } };
      if (req.path === `/api/memory/${SPACE}/organize/apply`) {
        return { status: 200, json: { ok: true } };
      }
      if (req.path === `/api/memory/${SPACE}/organize/runs`) return { status: 200, json: { runs: [{ id: 'run1', status: 'done' }] } };
      if (req.path === `/api/memory/${SPACE}/trash`) return { status: 200, json: { entries: [{ id: 't1', body: '已回收' }] } };
      return { status: 200, json: {} };
    });
    const client = makeClient(transport);
    expect((await client.listEntryVersions(SPACE, 'e1')).length).toBe(1);
    expect(await client.getEntryVersion(SPACE, 'e1', 2)).toEqual({ version: 2 });
    expect((await client.restoreEntryVersion(SPACE, 'e1', 2)).revision).toBe(9);
    expect((await client.listRelatedEntries(SPACE, 'e1')).map(e => e.id)).toEqual(['r1']);
    await client.applyOrganize(SPACE, { merges: [], archives: [] });
    expect((await client.listOrganizeRuns(SPACE)).map(r => r.id)).toEqual(['run1']);
    expect((await client.listTrash(SPACE)).map(e => e.id)).toEqual(['t1']);
  });

  it('history 检索与抑制释放', async () => {
    const transport = stubTransport(req => {
      if (req.path === `/api/memory/${SPACE}/history?q=%E5%91%A8%E6%8A%A5&sinceDays=30`) {
        return { status: 200, json: { digests: [{ id: 'd1', content: '上周周报', occurredAt: 1 }] } };
      }
      if (req.path === `/api/memory/${SPACE}/suppressions/s9` && req.method === 'DELETE') {
        return { status: 200, json: {} };
      }
      return { status: 200, json: { suppressions: [{ id: 's9', matchKind: 'text', fingerprint: 'fp', displayText: '旧号码' }] } };
    });
    const client = makeClient(transport);
    const history = await client.listHistory(SPACE, { sinceDays: 30, q: '周报' });
    expect(history.digests.map(d => d.id)).toEqual(['d1']);
    expect((await client.listSuppressions(SPACE)).map(s => s.id)).toEqual(['s9']);
    await client.releaseSuppression(SPACE, 's9');
  });
});

describe('createFetchMemoryTransport — 网络故障折为 MemoryUnavailable', () => {
  it('不可达端点（连接拒绝）→ MemoryUnavailable 而非裸 fetch 错', async () => {
    const transport = createFetchMemoryTransport({
      adminUrl: 'http://127.0.0.1:9',
      accessToken: 'token-x',
      timeoutMs: 2_000,
    });
    const error = await transport.request({ method: 'GET', path: '/api/memory/s/capabilities' }).catch(e => e);
    expect(error).toBeInstanceOf(MemoryUnavailable);
  });
});
