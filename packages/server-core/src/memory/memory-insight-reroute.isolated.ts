/**
 * POO-260 U-C9（sink 侧）— 首识产出经批量应用入库：
 * - 批量条目 origin='system'、sourceKind='insight'、幂等键
 *   `insight:<productSpaceId>:<指纹>`；title 取首行句界截断；
 * - 指纹抑制命中（exact_fingerprint 臂）不入库——如实计数返回；
 * - text 臂命中同样不入库；全命中 → 不发批量调用；
 * - unchanged（幂等重放）计入 applied；花费不变量 cost 信封恒带
 *   （无用量显式 unavailable）。
 */
import { describe, expect, it } from 'bun:test';
import { applyInsightEntriesToMemory, insightEntrySourceKey } from './insight-reroute.ts';
import { noteFingerprint } from '../../../../apps/electron/src/main/connectors/first-insight-engine.ts';
import type { MemoryAdminClient, MemoryBatchApplyResponse } from '@polo-ai/shared/admin/memory-admin-client';
import type { MemoryLogSpaceKey } from './internal-log.ts';

const SPACE: MemoryLogSpaceKey = { accountId: 'acc', productSpaceId: 'space-1' };
const FINGERPRINT = 'ins-0123456789abcdef01';

function makeClient(script?: {
  suppressions?: Array<{ id: string; matchKind: 'text' | 'exact_fingerprint'; fingerprint: string; displayText: string; released?: boolean }>
  batchResponse?: Partial<MemoryBatchApplyResponse>
}): { client: MemoryAdminClient; batchCalls: Array<Record<string, unknown>> } {
  const batchCalls: Array<Record<string, unknown>> = [];
  const client = {
    listSuppressions: async () => script?.suppressions ?? [],
    batchApplyEntries: async (_spaceId: string, input: Record<string, unknown>) => {
      batchCalls.push(input);
      return {
        created: [{ id: 'e1' }],
        updated: [],
        unchanged: [],
        suppressed: [],
        digest: null,
        ...(script?.batchResponse ?? {}),
      };
    },
  } as unknown as MemoryAdminClient;
  return { client, batchCalls };
}

describe('U-C9 首识产出经批量应用入库（sink）', () => {
  it('入库且 sourceKind=insight：origin system、sourceKey 带空间前缀＋指纹、title 首行截断', async () => {
    const { client, batchCalls } = makeClient();
    const outcome = await applyInsightEntriesToMemory({
      client,
      spaceKey: SPACE,
      entries: [{ id: FINGERPRINT, text: '回复保持简短直接。\n第二行不该出现在 title' }],
    });
    expect(outcome).toEqual({ applied: 1, suppressed: 0 });
    expect(batchCalls).toHaveLength(1);
    const items = batchCalls[0]!.items as Array<Record<string, unknown>>;
    expect(items[0]!.origin).toBe('system');
    expect(items[0]!.sourceKind).toBe('insight');
    expect(items[0]!.sourceKey).toBe(insightEntrySourceKey('space-1', FINGERPRINT));
    expect(items[0]!.layer).toBe('global');
    expect(items[0]!.body).toContain('第二行');
    expect(items[0]!.title).toBe('回复保持简短直接。');
    // 花费不变量：首识 completion 不回传用量 → 显式 unavailable。
    expect(batchCalls[0]!.cost).toEqual({ cost: null, costSource: 'unavailable' });
  });

  it('指纹抑制命中不入库（exact_fingerprint 臂）——计数如实返回', async () => {
    const { client, batchCalls } = makeClient({
      suppressions: [{ id: 's1', matchKind: 'exact_fingerprint', fingerprint: FINGERPRINT, displayText: '回复保持简短直接' }],
    });
    const outcome = await applyInsightEntriesToMemory({
      client,
      spaceKey: SPACE,
      entries: [
        { id: FINGERPRINT, text: '回复保持简短直接' },
        { id: noteFingerprint('别的条目'), text: '别的条目' },
      ],
    });
    expect(outcome).toEqual({ applied: 1, suppressed: 1 });
    const items = batchCalls[0]!.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]!.body).toBe('别的条目');
  });

  it('text 臂命中不入库；全命中 → 不发批量调用', async () => {
    const { client, batchCalls } = makeClient({
      suppressions: [{ id: 's1', matchKind: 'text', fingerprint: '每周三开周会', displayText: '每周三开周会' }],
    });
    const only = await applyInsightEntriesToMemory({
      client,
      spaceKey: SPACE,
      entries: [{ id: noteFingerprint('每周三开周会的安排'), text: '每周三开周会的安排' }],
    });
    expect(only).toEqual({ applied: 0, suppressed: 1 });
    expect(batchCalls).toHaveLength(0);
  });

  it('unchanged（幂等重放）计入 applied；released 账本不再抑制', async () => {
    const { client, batchCalls } = makeClient({
      suppressions: [{ id: 's1', matchKind: 'exact_fingerprint', fingerprint: FINGERPRINT, displayText: '旧', released: true }],
      batchResponse: { created: [], unchanged: [{ entryId: 'e0', reason: 'source_key_exists' }] },
    });
    const outcome = await applyInsightEntriesToMemory({
      client,
      spaceKey: SPACE,
      entries: [{ id: FINGERPRINT, text: '回复保持简短直接' }],
    });
    expect(outcome).toEqual({ applied: 1, suppressed: 0 });
    expect(batchCalls).toHaveLength(1);
  });

  it('空产出 → 无调用直接返回', async () => {
    const { client, batchCalls } = makeClient();
    const outcome = await applyInsightEntriesToMemory({ client, spaceKey: SPACE, entries: [] });
    expect(outcome).toEqual({ applied: 0, suppressed: 0 });
    expect(batchCalls).toHaveLength(0);
  });
});
