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

/** admin.ts 装配处安装生产实现（每进程一次；后装覆盖）。 */
export function setMemoryAdminSessionFactory(next: MemoryAdminSessionFactory | null): void {
  factory = next;
}

/** 排水侧读取；null＝未装配（CLI/测试缺省）→ 提取跳过。 */
export function getMemoryAdminSessionFactory(): MemoryAdminSessionFactory | null {
  return factory;
}
