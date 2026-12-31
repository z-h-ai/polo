/**
 * POO-260 U-C6 — 个人记忆通道 facade（SessionManager 每调用装配；先例
 * createProjectContextToolFacade 的「server-core 拥有判断、shared 只见工厂」
 * 纪律）。
 *
 * remember 分层路由（D11）：模型声明意图、本 facade 做第一道校验（未绑定
 * 项目声明 project → error 不写）、服务端做第二道（空间/项目归属）。share:true
 * 不写记忆（handler 转发 project_context_suggest 流程；转发失败由 handler
 * 以 scope:'project' 私有写入回退）。forget 无匹配也写抑制（服务端语义，
 * 本 facade 只透传计数）。search 只读；故障折 outcome.error（MEM-16 文案在
 * handler），绝不折叠成空结果。
 *
 * 内部记录 kind 'search_tool'（D13）。
 */

import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';
import type { PersonalMemoryChannelFacade, MemoryRememberItem, MemoryRememberOutcome, MemoryRememberItemResult, MemoryForgetOutcome, MemorySearchToolOutcome, MemorySearchToolHit } from '@polo-ai/session-tools-core';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log';

/** 用户亲述条目的类目映射（自决备案：about_me→preference、project→background）。 */
function categoryForScope(item: MemoryRememberItem): 'preference' | 'background' {
  return item.scope === 'project' ? 'background' : 'preference';
}

export interface PersonalMemoryChannelFacadeInput {
  /** 会话绑定的空间三元组（含 projectId 时 project 层才合法）。 */
  spaceKey: MemoryLogSpaceKey
  /** 每调用自取新鉴权客户端；null＝未登录/不可用。 */
  resolveClient: () => Promise<MemoryAdminClient | null>
  /** 内部记录（kind 'search_tool'；其余由调用面写）。 */
  appendLog: (entry: MemoryLogEntry) => void
}

export function createPersonalMemoryChannelFacade(input: PersonalMemoryChannelFacadeInput): PersonalMemoryChannelFacade {
  const { spaceKey, resolveClient, appendLog } = input;

  const remember = async (items: MemoryRememberItem[]): Promise<MemoryRememberOutcome> => {
    const results: MemoryRememberItemResult[] = [];
    const writable: Array<{ item: MemoryRememberItem; index: number }> = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      // share:true 不在本 facade 写（handler 负责转发确认流程与回退）。
      if (item.share === true) {
        results.push({ text: item.text, outcome: 'shared_proposed' });
        continue;
      }
      // 未绑定项目声明 project：校验错误、不写（服务端还会再校验一次）。
      if (item.scope === 'project' && !spaceKey.projectId) {
        results.push({ text: item.text, outcome: 'error', detail: '本会话未绑定项目，scope:"project" 无效；请去掉 scope 或先绑定项目' });
        continue;
      }
      writable.push({ item, index });
    }
    if (writable.length === 0) {
      return { ok: true, items: results, sharedCount: results.filter(item => item.outcome === 'shared_proposed').length };
    }
    let client: MemoryAdminClient | null;
    try {
      client = await resolveClient();
    } catch (error) {
      return { ok: false, items: results, sharedCount: 0, error: error instanceof Error ? error.message : String(error) };
    }
    if (!client) {
      return { ok: false, items: results, sharedCount: 0, error: '未登录，个人记忆通道不可用' };
    }
    for (const { item, index } of writable) {
      const layer: 'global' | 'project' = item.scope === 'project' ? 'project' : 'global';
      try {
        const created = await client.createEntry(spaceKey.productSpaceId, {
          layer,
          ...(layer === 'project' && spaceKey.projectId ? { projectId: spaceKey.projectId } : {}),
          category: categoryForScope(item),
          body: item.text,
          origin: 'user',
        });
        results[index] = created.searchable === false
          ? { text: item.text, outcome: 'saved', detail: '已保存、待可检索' }
          : { text: item.text, outcome: 'saved' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 超限（pm_body_too_long）等带码错误原样带给模型提示拆分。
        results[index] = { text: item.text, outcome: 'error', detail: message };
      }
    }
    // 通道本身可用＝ok:true；逐条错误在 items 里（部分成功不算整体失败）。
    return {
      ok: true,
      items: results,
      sharedCount: results.filter(result => result.outcome === 'shared_proposed').length,
    };
  };

  const forget = async (texts: string[]): Promise<MemoryForgetOutcome> => {
    let client: MemoryAdminClient | null;
    try {
      client = await resolveClient();
    } catch (error) {
      return { ok: false, matchedCount: 0, suppressedWithoutMatch: 0, error: error instanceof Error ? error.message : String(error) };
    }
    if (!client) {
      return { ok: false, matchedCount: 0, suppressedWithoutMatch: 0, error: '未登录，个人记忆通道不可用' };
    }
    try {
      const response = await client.forget(spaceKey.productSpaceId, texts) as { matchedCount?: unknown; suppressedWithoutMatch?: unknown };
      return {
        ok: true,
        matchedCount: typeof response.matchedCount === 'number' ? response.matchedCount : 0,
        suppressedWithoutMatch: typeof response.suppressedWithoutMatch === 'number' ? response.suppressedWithoutMatch : 0,
      };
    } catch (error) {
      return { ok: false, matchedCount: 0, suppressedWithoutMatch: 0, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const search = async (args: {
    query?: string
    list?: boolean
    scope?: 'global' | 'project' | 'history'
    projectId?: string
    sinceDays?: number
    limit?: number
  }): Promise<MemorySearchToolOutcome> => {
    const startedAt = Date.now();
    let client: MemoryAdminClient | null;
    try {
      client = await resolveClient();
    } catch (error) {
      return { ok: false, hits: [], error: error instanceof Error ? error.message : String(error) };
    }
    if (!client) {
      return { ok: false, hits: [], error: '未登录，个人记忆通道不可用' };
    }
    const finish = (outcome: 'ok' | 'failed', hits: MemorySearchToolHit[] = [], error?: string): MemorySearchToolOutcome => {
      appendLog({
        v: 1,
        ts: Date.now(),
        kind: 'search_tool',
        spaceKey,
        outcome,
        elapsedMs: Date.now() - startedAt,
        ids: hits.slice(0, 10).map(hit => hit.id),
        ...(error ? { error } : {}),
      });
      return { ok: outcome === 'ok', hits, ...(error ? { error } : {}) };
    };
    try {
      const limit = Math.min(Math.max(args.limit ?? 10, 1), 100);
      // list:true：无 query 的列表检索（history 走提炼列表，其余走条目列表）。
      if (args.list === true && !(args.query && args.query.length > 0)) {
        if (args.scope === 'history') {
          const history = await client.listHistory(spaceKey.productSpaceId, {
            limit,
            ...(args.sinceDays !== undefined ? { sinceDays: args.sinceDays } : {}),
            ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          });
          const hits: MemorySearchToolHit[] = history.digests.map(digest => ({
            id: digest.id,
            kind: 'digest',
            body: digest.content,
            occurredAt: digest.occurredAt,
            ...(digest.sourceSessionId !== undefined ? { sourceSessionId: digest.sourceSessionId } : {}),
            ...(digest.turnId !== undefined ? { turnId: digest.turnId } : {}),
            ...(digest.sessionTitle !== undefined ? { sessionTitle: digest.sessionTitle } : {}),
          }));
          return finish('ok', hits);
        }
        const list = await client.listEntries(spaceKey.productSpaceId, {
          status: 'active',
          limit,
          ...(args.scope === 'project' ? { layer: 'project' as const } : {}),
          ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        });
        const hits: MemorySearchToolHit[] = list.entries.map(entry => ({
          id: entry.id,
          kind: 'entry',
          category: entry.category,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          body: entry.body,
          updatedAt: entry.updatedAt,
        }));
        return finish('ok', hits);
      }
      const response = await client.searchMemory(spaceKey.productSpaceId, {
        query: args.query ?? '',
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        ...(args.sinceDays !== undefined ? { sinceDays: args.sinceDays } : {}),
        limit,
      });
      const hits: MemorySearchToolHit[] = response.hits.map(hit => ({
        id: hit.id,
        kind: hit.kind,
        ...(hit.category !== undefined ? { category: hit.category } : {}),
        ...(hit.title !== undefined ? { title: hit.title } : {}),
        body: hit.body,
        ...(hit.updatedAt !== undefined ? { updatedAt: hit.updatedAt } : {}),
        ...(hit.occurredAt !== undefined ? { occurredAt: hit.occurredAt } : {}),
        ...(hit.sourceSessionId !== undefined ? { sourceSessionId: hit.sourceSessionId } : {}),
        ...(hit.turnId !== undefined ? { turnId: hit.turnId } : {}),
        ...(hit.sessionTitle !== undefined ? { sessionTitle: hit.sessionTitle } : {}),
      }));
      return finish('ok', hits);
    } catch (error) {
      return finish('failed', [], error instanceof Error ? error.message : String(error));
    }
  };

  return { remember, forget, search };
}
