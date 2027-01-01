/**
 * POO-260 U-C4/C5 — SessionManager ↔ admin 鉴权链的接缝注册表。
 *
 * 提取排水要带 bearer 调 admin 记忆 API；`ensureValidTokens` 及其 deps
 * 活在 RPC admin 装配处（先例：`setMemoryCapabilitiesFetcher`、
 * `setTrustedProductSpaceListFetcher` 都在 admin.ts 安装生产实现）。本模块
 * 提供同一形状的进程级注册表：
 * - admin.ts 装配时安装生产工厂（登录态解析＋MemoryAdminClient 构造）；
 * - SessionManager 排水时按 (accountId, productSpaceId) 取客户端；
 * - 未安装（CLI 等无 admin 装配）→ 工厂为 null → 提取静默跳过。
 *
 * SessionManager 不直接 import admin.ts（会拖进整条 RPC 装配链）。
 */

import { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';

/** 取一个已鉴权的记忆客户端；null＝未登录/不可用（本次排水放弃，静默）。 */
export type MemoryAdminSessionFactory = (scope: {
  accountId: string
  productSpaceId: string
}) => Promise<MemoryAdminClient | null>;

let factory: MemoryAdminSessionFactory | null = null;
// 终轮 P2-b：代际号——换装递增，旧工厂的在飞 promise 落定时按代际号拒绝
// 写回（不换装清两表不够：清表后旧 promise 才落定仍会把旧工厂的客户端
// 写进新工厂的缓存面）。
let factoryGeneration = 0;

/** admin.ts 装配处安装生产实现（每进程一次；后装覆盖）。 */
export function setMemoryAdminSessionFactory(next: MemoryAdminSessionFactory | null): void {
  factoryGeneration += 1;
  factory = next;
  // 工厂换装（重装配/测试）→ 丢掉旧的单飞与缓存面；在飞 promise 由代际号
  // 守卫拒绝写回。
  inflightByScope.clear();
  resolvedByScope.clear();
}

/**
 * 排水侧读取。批 3 真机修复（P1-②）：返回的工厂经统一单飞＋成功 TTL 缓存
 * 解析——remember/forget/search facade、提取排水、迁移、开关刷新的全部
 * 调用方在同轮共享同一鉴权裁决（此前各自独立跑 ensureValidTokens，会话
 * 快照轮中过渡时判定分裂：remember「未登录」而同轮 forget/提取成功）。
 * null＝未装配（CLI/测试缺省）→ 提取跳过。
 */
export function getMemoryAdminSessionFactory(): MemoryAdminSessionFactory | null {
  if (!factory) return null;
  return scope => resolveMemoryAdminClient(scope);
}

// ── 批 3 真机修复（P1-②）——同轮三处判定同源 ─────────────────────────────
//
// 真机缺陷：remember 报「未登录，个人记忆通道不可用」而同轮 forget 成功、
// 后台提取同轮成功——三条路径各自独立跑 `ensureValidTokens`（admin 会话
// 快照 capture/isCurrent 是异步两步），会话快照在轮中过渡时一个调用方拿到
// tokens:null（factory null → facade 报「未登录」），紧随的另一个调用方看到
// 已落定的会话而成功＝同轮判定分裂。
//
// 统一同源：所有记忆调用方（remember/forget/search facade、提取排水、
// 迁移、开关刷新）都经 `getMemoryAdminSessionFactory()` 取客户端——在此处
// 加**每 (accountId, productSpaceId) 单飞＋短 TTL 成功缓存**：
// - 单飞：并发的同 scope 调用共享同一次鉴权解析（同轮一致）；
// - TTL 内缓存**成功**解析（null/异常绝不缓存——故障下一调用立即可重试，
//   绝不把一次瞬态失败放大成整轮失败）；TTL 过后重新解析（bearer 刷新仍
//   按既有节奏发生）。
// TTL 取 10s：覆盖同轮的 remember/forget/提取时间邻域，远短于 token 有效期。

const RESOLVER_TTL_MS_DEFAULT = 10_000;
let resolverTtlMs = RESOLVER_TTL_MS_DEFAULT;

const inflightByScope = new Map<string, Promise<MemoryAdminClient | null>>();
const resolvedByScope = new Map<string, { client: MemoryAdminClient; resolvedAt: number }>();

/** 测试用：改 TTL（null 恢复缺省）。TTL 0＝每次调用都重新解析。 */
export function setMemoryClientResolverTtlForTests(ms: number | null): void {
  resolverTtlMs = ms ?? RESOLVER_TTL_MS_DEFAULT;
}

function scopeKeyOf(scope: { accountId: string; productSpaceId: string }): string {
  return `${scope.accountId}\u0000${scope.productSpaceId}`;
}

/** 测试用：清空单飞与缓存面。 */
export function resetMemoryAdminClientResolverForTests(): void {
  inflightByScope.clear();
  resolvedByScope.clear();
}

/**
 * 统一解析入口（工厂已装配时）：单飞＋成功 TTL 缓存。工厂未装配 → null
 * （CLI/测试缺省语义不变）。
 */
export async function resolveMemoryAdminClient(scope: {
  accountId: string
  productSpaceId: string
}): Promise<MemoryAdminClient | null> {
  if (!factory) return null;
  const key = scopeKeyOf(scope);

  const cached = resolvedByScope.get(key);
  if (cached && Date.now() - cached.resolvedAt < resolverTtlMs) {
    return cached.client;
  }

  const inflight = inflightByScope.get(key);
  if (inflight) return inflight;

  const generation = factoryGeneration;
  const promise = (async () => {
    try {
      // 终轮 P2-a：null 立即重试一次（仍不缓存）——真机症状顺序正是
      // 「先 null 后成功」：update-preferences 先 remember 撞会话快照过渡态
      // 拿 null（报未登录），forget 紧接着重新解析成功。同一次解析内的
      // 立即重试把过渡窗口收窄到毫秒级，remember/forget 同轮判定一致。
      let client = await factory!(scope);
      if (!client) {
        client = await factory!(scope);
      }
      // 终轮 P2-b：代际守卫——解析期间工厂换装 → 本 promise 的客户端来自
      // 旧工厂，绝不写回新工厂的缓存面（旧客户端的 bearer 可能已失效）。
      if (generation !== factoryGeneration) return client;
      if (client) {
        // 只缓存成功解析（重试后仍 null＝真实未登录/过渡期——下一次调用
        // 立即可重试，绝不缓存）。
        resolvedByScope.set(key, { client, resolvedAt: Date.now() });
      }
      return client;
    } finally {
      inflightByScope.delete(key);
    }
  })();
  inflightByScope.set(key, promise);
  return promise;
}
