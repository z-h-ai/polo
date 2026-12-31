/**
 * POO-260 U-C13 — 用户开关数据链：缓存读写与三个刷新时机挂接。
 *
 * - 成功 capabilities → 缓存按 productSpaceContextKey 写 {enabled, fetchedAt}；
 * - `pm_disabled` → 缓存写为关；`pm_unavailable` → 缓存不动；
 * - `pm_feature_disabled` → 清运营开关缓存（D7 视同未配置）；
 * - 运营未配置 → 跳过且零取数调用；
 * - 单飞：并发触发共享一次取数；
 * - runtime fence 变更（提交空间）触发刷新；
 * - 前台触发有节流。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configRoot = mkdtempSync(join(tmpdir(), 'poo260-memory-switch-'));
process.env.POLO_AI_CONFIG_DIR = configRoot;

import {
  installMemorySwitchScopeListener,
  noteMemoryAppForeground,
  refreshMemorySpaceSwitchCache,
  resetMemorySwitchCacheForTests,
  setMemoryCapabilitiesFetcher,
  setMemoryOperationsFlagReaderForTests,
  type MemoryCapabilitiesFetcher,
} from './switch-cache.ts';
import { CONFIG_DIR, getAdminPersonalMemory, getMemorySpaceSwitch, setAdminPersonalMemory, setMemorySpaceSwitch } from '@polo-ai/shared/config';
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces/context-key';
import {
  getRuntimeActiveProductSpaceScope,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions';
import { MemoryAdminClient, MemoryUnavailable } from '@polo-ai/shared/admin/memory-admin-client';

// updateStoredConfig 需要一份可读的 config.json（paths 在模块加载时已定目录）。
mkdirSync(CONFIG_DIR, { recursive: true });
if (!existsSync(join(CONFIG_DIR, 'config.json'))) {
  writeFileSync(join(CONFIG_DIR, 'config.json'), JSON.stringify({
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
  }), 'utf8');
}

const ACCOUNT = 'acc-switch';
const SPACE_ID = 'space-switch';
const CACHE_KEY = createProductSpaceContextKey(ACCOUNT as never, SPACE_ID as never);

function commitFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'personal');
  setRuntimeActiveProductSpaceAccount(ACCOUNT);
}

type FakeFetchResult =
  | { ok: true; capabilities: { featureEnabled: boolean; enabled: boolean; counts: { entries?: number; ongoing?: number; digests?: number } } }
  | { ok: false; reason: 'not_logged_in' | 'no_admin_url' | 'fetcher_error' };

function fetcherScripting(
  impl: (scope: { accountId: string; productSpaceId: string }) => Promise<FakeFetchResult>,
): MemoryCapabilitiesFetcher & { calls: Array<{ accountId: string; productSpaceId: string }> } {
  const calls: Array<{ accountId: string; productSpaceId: string }> = [];
  const wrapped = (async (scope: { accountId: string; productSpaceId: string }) => {
    calls.push(scope);
    return impl(scope);
  }) as MemoryCapabilitiesFetcher & { calls: Array<{ accountId: string; productSpaceId: string }> };
  wrapped.calls = calls;
  return wrapped;
}

describe('缓存读写（成功 / pm_disabled / 故障）', () => {
  it('成功 capabilities → 缓存写 {enabled, fetchedAt}；返回结构化 outcome', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    const fetcher = fetcherScripting(async () => ({
      ok: true,
      capabilities: { featureEnabled: true, enabled: true, counts: { entries: 3 } },
    }));
    setMemoryCapabilitiesFetcher(fetcher);
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('updated');
    expect(result.enabled).toBe(true);
    expect(fetcher.calls).toEqual([{ accountId: ACCOUNT, productSpaceId: SPACE_ID }]);
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(true);
    expect(typeof getMemorySpaceSwitch(CACHE_KEY)?.fetchedAt).toBe('number');
    // 内部记录落盘（kind 'switch'）。
    const { readMemoryLogEntries } = await import('./internal-log.ts');
    const switchLogs = readMemoryLogEntries().filter(e => e.kind === 'switch');
    expect(switchLogs.at(-1)?.outcome).toBe('updated');
  });

  it('enabled=false 的 capabilities → 缓存写关（服务端权威）', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    setMemoryCapabilitiesFetcher(fetcherScripting(async () => ({
      ok: true,
      capabilities: { featureEnabled: true, enabled: false, counts: {} },
    })));
    const result = await refreshMemorySpaceSwitchCache('space_commit');
    expect(result.outcome).toBe('updated');
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(false);
  });

  it('结构化失败（未登录/无 adminUrl）→ 缓存不动，outcome unavailable', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    setMemorySpaceSwitch(CACHE_KEY, { enabled: true, fetchedAt: 123 });
    setMemoryCapabilitiesFetcher(fetcherScripting(async () => ({ ok: false, reason: 'not_logged_in' })));
    const result = await refreshMemorySpaceSwitchCache('foreground');
    expect(result.outcome).toBe('unavailable');
    expect(getMemorySpaceSwitch(CACHE_KEY)).toEqual({ enabled: true, fetchedAt: 123 });
  });

  it('MemoryDisabledError（pm_disabled）→ 缓存写关', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    setMemoryCapabilitiesFetcher(fetcherScripting(async () => {
      throw new (await import('@polo-ai/shared/admin/memory-admin-client')).MemoryDisabledError('off');
    }));
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('disabled');
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(false);
  });

  it('MemoryUnavailable → 缓存不动', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    setMemorySpaceSwitch(CACHE_KEY, { enabled: true, fetchedAt: 456 });
    setMemoryCapabilitiesFetcher(fetcherScripting(async () => {
      throw new MemoryUnavailable('net down');
    }));
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('unavailable');
    expect(getMemorySpaceSwitch(CACHE_KEY)).toEqual({ enabled: true, fetchedAt: 456 });
  });

  it('MemoryFeatureDisabledError（pm_feature_disabled）→ 清运营开关缓存（D7 视同未配置）', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    setAdminPersonalMemory(true);
    setMemoryCapabilitiesFetcher(fetcherScripting(async () => {
      throw new (await import('@polo-ai/shared/admin/memory-admin-client')).MemoryFeatureDisabledError('not configured');
    }));
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('feature_disabled');
    expect(getAdminPersonalMemory()).toBe(false);
    setAdminPersonalMemory(true); // 还原，避免污染后续用例
  });

  it('生产取数器形状：MemoryAdminClient 收 403 pm_feature_disabled → D7 清运营缓存（review fix P1-1）', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    setAdminPersonalMemory(true);
    const client = new MemoryAdminClient({
      adminUrl: 'https://admin.test',
      accountId: ACCOUNT,
      productSpaceId: SPACE_ID,
      transport: { async request() { return { status: 403, json: { code: 'pm_feature_disabled' } }; } },
    });
    // admin.ts 生产取数器的形状：调 client.getCapabilities，类型化记忆错误
    // 原样 rethrow 交 runRefresh 裁决。裸 catch 会把它折成 fetcher_error →
    // 「unavailable」——D7 清运营缓存分支在生产不可达（审查 P1-1 证伪点）。
    setMemoryCapabilitiesFetcher(async scope => {
      const capabilities = await client.getCapabilities(scope.productSpaceId);
      return { ok: true as const, capabilities };
    });
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('feature_disabled');
    expect(getAdminPersonalMemory()).toBe(false);
    setAdminPersonalMemory(true); // 还原，避免污染后续用例
  });
});

describe('跳过面（零网络调用）与单飞', () => {
  it('运营未配置 → skipped_not_configured，fetcher 零调用', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => false);
    commitFence();
    const fetcher = fetcherScripting(async () => ({ ok: true, capabilities: { featureEnabled: true, enabled: true, counts: {} } }));
    setMemoryCapabilitiesFetcher(fetcher);
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('skipped_not_configured');
    expect(fetcher.calls.length).toBe(0);
  });

  it('无已提交空间 → skipped_no_space，fetcher 零调用', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    setRuntimeActiveProductSpace(null);
    const fetcher = fetcherScripting(async () => ({ ok: true, capabilities: { featureEnabled: true, enabled: true, counts: {} } }));
    setMemoryCapabilitiesFetcher(fetcher);
    const result = await refreshMemorySpaceSwitchCache('space_commit');
    expect(result.outcome).toBe('skipped_no_space');
    expect(fetcher.calls.length).toBe(0);
    expect(getRuntimeActiveProductSpaceScope()).toBeNull();
  });

  it('未注入 fetcher → skipped_no_fetcher', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    const result = await refreshMemorySpaceSwitchCache('sync_connections');
    expect(result.outcome).toBe('skipped_no_fetcher');
  });

  it('单飞：并发触发共享一次取数', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    const resolveRef: { current: (() => void) | null } = { current: null };
    const gate = new Promise<void>(resolve => { resolveRef.current = resolve; });
    const fetcher = fetcherScripting(async () => {
      await gate;
      return { ok: true, capabilities: { featureEnabled: true, enabled: true, counts: {} } };
    });
    setMemoryCapabilitiesFetcher(fetcher);
    // 先发起两个并发触发，再放行闸门——闸门放行前两者必须已并入同一在飞刷新。
    const p1 = refreshMemorySpaceSwitchCache('sync_connections');
    const p2 = refreshMemorySpaceSwitchCache('foreground');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(fetcher.calls.length).toBe(1); // 只发起了一次取数
    resolveRef.current?.();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual(b);
    expect(fetcher.calls.length).toBe(1);
  });
});

describe('刷新时机挂接', () => {
  it('installMemorySwitchScopeListener：runtime fence 变更（提交空间）触发刷新', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    const fetcher = fetcherScripting(async () => ({
      ok: true,
      capabilities: { featureEnabled: true, enabled: true, counts: {} },
    }));
    setMemoryCapabilitiesFetcher(fetcher);
    installMemorySwitchScopeListener();
    commitFence();
    // fence 变更同步分发 listener；刷新是异步单飞——等微任务排空。
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetcher.calls.length).toBeGreaterThanOrEqual(1);
    expect(getMemorySpaceSwitch(CACHE_KEY)?.enabled).toBe(true);
    setRuntimeActiveProductSpace(null);
  });

  it('noteMemoryAppForeground：30s 内第二次调用被节流（fetcher 仍只 1 次）', async () => {
    resetMemorySwitchCacheForTests();
    setMemoryOperationsFlagReaderForTests(() => true);
    commitFence();
    // commitFence 自己触发的 fence 刷新（此刻 fetcher 未注入 → skip）先落定，
    // 不占住单飞槽位。
    await new Promise(resolve => setTimeout(resolve, 20));
    const fetcher = fetcherScripting(async () => ({
      ok: true,
      capabilities: { featureEnabled: true, enabled: true, counts: {} },
    }));
    setMemoryCapabilitiesFetcher(fetcher);
    noteMemoryAppForeground();
    await new Promise(resolve => setTimeout(resolve, 20));
    const afterFirst = fetcher.calls.length;
    noteMemoryAppForeground();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetcher.calls.length).toBe(afterFirst); // 节流生效
    expect(afterFirst).toBeGreaterThanOrEqual(1);
  });
});
