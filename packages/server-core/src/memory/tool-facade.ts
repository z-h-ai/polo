/**
 * POO-260 U-C6 — 个人记忆通道 facade（SessionManager 每调用装配；先例
 * createProjectContextToolFacade 的「server-core 拥有判断、shared 只见工厂」
 * 纪律）。
 *
 * P0-3（review）：remember 结果**严格按输入下标**写——share/校验错误/写失败
 * 都落回原位，绝不 push/赋值混用错位。
 *
 * 分层路由（D11＋裁决②③）：模型声明意图（scope/category 均为声明）、本
 * facade 做第一道校验（未绑定项目声明 project → error 不写）、服务端做第二
 * 道。share:true 不写记忆（handler 转发确认流程；转发失败由 handler 以
 * scope:'project' 私有写入回退）。forget 无匹配也写抑制（服务端语义，本
 * facade 只透传计数）。search 只读；故障折 outcome.error（MEM-16 文案在
 * handler），绝不折叠成空结果。类目缺省由 facade 推断（裁决②）。
 *
 * 响应形状对齐 admin 契约 r1（POL-430）：listEntries `{total, items[],
 * nextCursor}`、search `{items[]}`（条目命中带 matchScore；历史命中带
 * sourceSessionId/body）、forget `{items[{matchedEntryIds}], trashedCount}`、
 * createEntry 201＝DTO＋searchable/searchableAt。
 *
 * 内部记录 kind 'search_tool'（D13）。
 */

import { MEMORY_SUPPRESSION_MIN_CHARS, normalizeSuppressionStripped } from '@polo-ai/shared/memory/matcher';
import { MEMORY_ENTRY_TITLE_MAX_CHARS, MEMORY_FORGET_ITEM_MAX_CHARS } from '@polo-ai/shared/memory/limits';
import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';
import type { PersonalMemoryChannelFacade, MemoryRememberItem, MemoryRememberOutcome, MemoryRememberItemResult, MemoryForgetOutcome, MemorySearchToolOutcome, MemorySearchToolHit } from '@polo-ai/session-tools-core';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log';
import { truncateAtSentence } from './extractor';

/** 工具可声明的类目（裁决②：remember 项可选 category，缺省 facade 推断）。 */
const REMEMBER_CATEGORIES: ReadonlySet<string> = new Set(['preference', 'ongoing', 'lesson', 'background']);

// 批 3 顺带 A3（单一来源）：forget 单条长度上限收进 shared limits（契约
// MEMORY_FORGET_ITEM_MAX_CHARS）；归一化最短长度直接引用匹配器导出的
// MEMORY_SUPPRESSION_MIN_CHARS（不再各存一份字面量）。

/**
 * 修-A：createSchema strict `title: min(1)`——不发 title 每次必 400。生成
 * 规则与 extractor 兜底同法（单一实现：truncateAtSentence）：先 trim 再取
 * 首行——以空行开头的正文不再回退到含换行的全文（title 无内嵌换行），
 * 首行超 200 句界截断 ≤MEMORY_ENTRY_TITLE_MAX_CHARS。
 */
function buildEntryTitle(body: string): string {
  const trimmed = body.trim();
  const firstLine = trimmed.split('\n')[0] ?? trimmed;
  return truncateAtSentence(firstLine, MEMORY_ENTRY_TITLE_MAX_CHARS).text;
}

/**
 * forget 预校验（顺带④）：归一化 ≥4 且原文 ≤500 才入批；否则剔除并说明。
 * 归一化单一来源＝共享匹配器的去空白形态（带空格短文本如 "a b c" 归一化
 * 后只有 3 字符，照拒——不再用本地内联副本漏过）。
 */
function isValidForgetText(text: string): boolean {
  if (text.length > MEMORY_FORGET_ITEM_MAX_CHARS) return false;
  return normalizeSuppressionStripped(text).length >= MEMORY_SUPPRESSION_MIN_CHARS;
}

/**
 * 裁决②缺省推断（确定性，单点可切）：about_me→preference（用户亲述的
 * 偏好/事实进首轮保底段）；project→background（项目层事实）。
 */
function inferCategory(item: MemoryRememberItem): 'preference' | 'ongoing' | 'lesson' | 'background' {
  if (item.category && REMEMBER_CATEGORIES.has(item.category)) return item.category;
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
    // P0-3：结果数组预按输入长度占位，全部按下标写——share/校验/失败各归
    // 其位，绝不错位（回归：[A, B(share)] 曾把 B 静默丢弃）。
    const results: MemoryRememberItemResult[] = items.map(item => ({
      text: item.text,
      outcome: 'error',
      detail: 'internal: not processed',
    }));
    const writable: Array<{ item: MemoryRememberItem; index: number }> = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      // share:true 不在本 facade 写（handler 负责转发确认流程与回退）。
      if (item.share === true) {
        results[index] = { text: item.text, outcome: 'shared_proposed' };
        continue;
      }
      // P1-5：scope=project 默认绑定会话项目；会话未绑定项目才报错不写
      // （服务端还会再校验一次空间/项目归属）。
      if (item.scope === 'project' && !spaceKey.projectId) {
        results[index] = {
          text: item.text,
          outcome: 'error',
          detail: '本会话未绑定项目，scope:"project" 无效；请去掉 scope 或先绑定项目',
        };
        continue;
      }
      // P2 复查（修-3 同源）：createSchema strict `body: min(1)`——纯空白
      // 正文显式报错不写，绝不发空 title/空 body 给服务端（真 admin 必 400）。
      if (item.text.trim().length === 0) {
        results[index] = {
          text: item.text,
          outcome: 'error',
          detail: '记忆内容为空（纯空白），未写入',
        };
        continue;
      }
      writable.push({ item, index });
    }
    if (writable.length === 0) {
      return {
        ok: true,
        items: results,
        sharedCount: results.filter(result => result.outcome === 'shared_proposed').length,
      };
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
          category: inferCategory(item),
          // 修-A：title 必发（契约 strict min(1)；首行＋句界截断 ≤200）。
          title: buildEntryTitle(item.text),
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
    // 顺带④：逐条预校验——归一化 <4 或原文 >500 的条目剔除并在结果说明
    // （droppedTexts 逐条带回原文，结果里可见），绝不让单条坏文本拖垮整批
    // （契约 forget items 1..20、每条 ≤500）。
    const validTexts: string[] = [];
    const droppedTexts: string[] = [];
    for (const text of texts) {
      if (isValidForgetText(text)) validTexts.push(text);
      else droppedTexts.push(text);
    }
    if (validTexts.length === 0) {
      return {
        ok: true,
        matchedCount: 0,
        suppressedWithoutMatch: 0,
        ...(droppedTexts.length > 0
          ? { dropped: droppedTexts.length, droppedTexts, error: `${droppedTexts.length} 条未提交：每条需归一化后 ≥4 字符且 ≤500 字符` }
          : {}),
      };
    }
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
      // 契约复核修-3：{items[{displayText, suppressionId, releasedNow,
      // matchedEntryIds}], trashedCount}。只发预校验通过的条目（顺带④）。
      const response = await client.forget(spaceKey.productSpaceId, validTexts);
      const matchedCount = response.items.reduce((sum, item) => sum + (Array.isArray(item.matchedEntryIds) ? item.matchedEntryIds.length : 0), 0);
      const suppressedWithoutMatch = response.items.filter(item => !Array.isArray(item.matchedEntryIds) || item.matchedEntryIds.length === 0).length;
      return {
        ok: true,
        matchedCount,
        suppressedWithoutMatch,
        ...(droppedTexts.length > 0 ? { dropped: droppedTexts.length, droppedTexts } : {}),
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
      const scope = args.scope ?? 'global';
      // P1-3 契约：scope=project 必须带 projectId——会话未绑定项目时该层
      // 没有锚，按校验错误答（不静默降级）。
      if (scope === 'project' && !(args.projectId ?? spaceKey.projectId)) {
        return finish('failed', [], '本会话未绑定项目，scope:"project" 无效');
      }
      const projectId = args.projectId ?? spaceKey.projectId;
      // list:true：无 query 的列表检索（走 listEntries；history 列表路由批 3
      // 交付——当下答暂不可用，绝不折叠成空结果）。
      if (args.list === true && !(args.query && args.query.length > 0)) {
        if (scope === 'history') {
          return finish('failed', [], '历史记忆列表路由尚未交付（批 3）；可用 query 检索历史');
        }
        // 修-D：admin listQuerySchema limit `.max(100)`——list 模式在本分支
        // 钳到 100（模型要 101+ 会整次 400）。
        const limit = Math.min(Math.max(args.limit ?? 10, 1), 100);
        const list = await client.listEntries(spaceKey.productSpaceId, {
          status: 'active',
          limit,
          ...(scope === 'project' ? { layer: 'project' as const } : {}),
          ...(projectId ? { projectId } : {}),
        });
        const hits: MemorySearchToolHit[] = list.items.map(entry => ({
          id: entry.id,
          kind: 'entry',
          category: entry.category,
          ...(entry.title ? { title: entry.title } : {}),
          body: entry.body,
          updatedAt: entry.updatedAt,
        }));
        return finish('ok', hits);
      }
      // 检索：query 模式（工具）；history 走提炼检索（契约批 2 已交付）。
      // 修-D：admin searchSchema limit `.max(50)`——query 模式在本分支钳到
      // 50（模型要 51+ 会整次 400）；list 模式上限 100 只在上面的 listEntries
      // 分支（两分支各自钳制，不再共用单点 50）。
      const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);
      const response = await client.searchMemory(spaceKey.productSpaceId, {
        query: args.query ?? '',
        scope,
        ...(projectId ? { projectId } : {}),
        ...(args.sinceDays !== undefined ? { sinceDays: args.sinceDays } : {}),
        limit,
      });
      const hits: MemorySearchToolHit[] = response.items.map(hit => ({
        id: hit.id,
        kind: hit.kind,
        ...(hit.category !== undefined ? { category: hit.category } : {}),
        ...(hit.title ? { title: hit.title } : {}),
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
