/**
 * POO-260 U-C13 — 用户开关数据链（缓存服务）。
 *
 * D8：`memory_space_settings` 服务端是唯一权威；客户端缓存（config.json 内按
 * `productSpaceContextKey` 存 `{enabled, fetchedAt}`）只用于界面显示与省掉
 * 无用调用，**绝不覆盖服务端裁决**。回写时机（D8）：
 * - 收到 `pm_disabled` → 缓存写为关；
 * - 任何成功响应 → 缓存写为响应里的开关值（capabilities/settings）；
 * - `pm_unavailable` / 网络错误 → 缓存不动（故障不是裁决）。
 * 另：`pm_feature_disabled` 视同未配置（D7）——清运营开关缓存、静默跳过。
 *
 * 刷新时机（D8）：提交空间（runtime fence 变更）、SYNC_CONNECTIONS、应用回
 * 前台。三个触发都汇入 `refreshMemorySpaceSwitchCache`：单飞（并发触发共享
 * 同一次在飞刷新）、运营未配即跳过（无调用、无日志）、失败静默（记忆故障
 * 不得影响连接同步或回合收尾）。
 *
 * 真实取数由 `setMemoryCapabilitiesFetcher` 注入（先例
 * setTrustedProductSpaceListFetcher / setAssistantBillingTransport——在
 * registerAdminHandlers 里闭包住 adminUrl + 会话令牌）。批 1 期间 admin 批 1
 * 未部署时，真实调用 404 → 记录 outcome 后缓存不动；运营未配置期间完全不发。
 */

import {
  MemoryDisabledError,
  MemoryFeatureDisabledError,
  MemoryUnavailable,
  type MemoryCapabilities,
} from '@polo-ai/shared/admin/memory-admin-client';
import { getAdminPersonalMemory, setAdminPersonalMemory, setMemorySpaceSwitch } from '@polo-ai/shared/config';
import { createProductSpaceContextKey } from '@polo-ai/shared/product-spaces/context-key';
import { getRuntimeActiveProductSpaceScope, onRuntimeScopeChanged } from '../runtime/product-space-executions';
import { appendMemoryLog } from './internal-log';

/** 注入的取数器：对给定空间取 capabilities，或结构化「这轮没法取」。 */
export type MemoryCapabilitiesFetcher = (
  scope: { accountId: string; productSpaceId: string },
) => Promise<
  { ok: true; capabilities: MemoryCapabilities }
  | { ok: false; reason: 'not_logged_in' | 'no_admin_url' | 'fetcher_error' }
>;

export type MemorySwitchRefreshTrigger = 'sync_connections' | 'space_commit' | 'foreground';

export type MemorySwitchRefreshOutcome =
  | 'updated'
  | 'disabled'
  | 'feature_disabled'
  | 'unavailable'
  | 'error'
  | 'skipped_not_configured'
  | 'skipped_no_space'
  | 'skipped_no_fetcher';

export interface MemorySwitchRefreshResult {
  outcome: MemorySwitchRefreshOutcome
  enabled?: boolean
  elapsedMs?: number
}

let capabilitiesFetcher: MemoryCapabilitiesFetcher | null = null;

export function setMemoryCapabilitiesFetcher(fetcher: MemoryCapabilitiesFetcher | null): void {
  capabilitiesFetcher = fetcher;
}

export function resetMemorySwitchCacheForTests(): void {
  capabilitiesFetcher = null;
  inFlight = null;
  lastForegroundAttemptMs = 0;
}

/** 应用回前台触发的最小间隔——前台聚焦可能高频，节流到 30s。 */
const FOREGROUND_REFRESH_MIN_INTERVAL_MS = 30_000;

let inFlight: Promise<MemorySwitchRefreshResult> | null = null;
let lastForegroundAttemptMs = 0;

function logSwitchOutcome(outcome: MemorySwitchRefreshOutcome, elapsedMs: number): void {
  const scope = getRuntimeActiveProductSpaceScope();
  appendMemoryLog({
    v: 1,
    ts: Date.now(),
    kind: 'switch',
    spaceKey: scope
      ? { accountId: scope.accountId, productSpaceId: scope.productSpaceId }
      : undefined,
    outcome,
    elapsedMs,
  });
}

/**
 * 刷新当前已提交空间的用户开关缓存。单飞：并发触发共享同一次在飞刷新。
 * 运营未配置 / 无已提交空间 / 无注入取数器 → 结构化跳过（无调用、无日志）。
 */
export function refreshMemorySpaceSwitchCache(
  trigger: MemorySwitchRefreshTrigger,
): Promise<MemorySwitchRefreshResult> {
  if (inFlight) return inFlight;
  inFlight = runRefresh(trigger).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runRefresh(trigger: MemorySwitchRefreshTrigger): Promise<MemorySwitchRefreshResult> {
  const startedAt = Date.now();
  if (!isPersonalMemoryConfiguredForRefresh()) {
    return { outcome: 'skipped_not_configured' };
  }
  const scope = getRuntimeActiveProductSpaceScope();
  if (!scope) return { outcome: 'skipped_no_space' };
  if (!capabilitiesFetcher) return { outcome: 'skipped_no_fetcher' };

  try {
    const fetched = await capabilitiesFetcher(scope);
    const elapsedMs = Date.now() - startedAt;
    if (!fetched.ok) {
      // 结构化失败：没有响应可作裁决——缓存不动。
      logSwitchOutcome('unavailable', elapsedMs);
      return { outcome: 'unavailable', elapsedMs };
    }
    const enabled = fetched.capabilities.enabled === true;
    setMemorySpaceSwitch(
      createProductSpaceContextKey(
        scope.accountId as import('@polo-ai/shared/product-spaces/ids').AccountId,
        scope.productSpaceId as import('@polo-ai/shared/product-spaces/ids').ProductSpaceId,
      ),
      { enabled, fetchedAt: Date.now() },
    );
    logSwitchOutcome('updated', elapsedMs);
    return { outcome: 'updated', enabled, elapsedMs };
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    if (error instanceof MemoryDisabledError) {
      // D8：用户已关——缓存写为关。
      setMemorySpaceSwitch(
        createProductSpaceContextKey(
          scope.accountId as import('@polo-ai/shared/product-spaces/ids').AccountId,
          scope.productSpaceId as import('@polo-ai/shared/product-spaces/ids').ProductSpaceId,
        ),
        { enabled: false, fetchedAt: Date.now() },
      );
      logSwitchOutcome('disabled', elapsedMs);
      return { outcome: 'disabled', enabled: false, elapsedMs };
    }
    if (error instanceof MemoryFeatureDisabledError) {
      // D7：视同未配置——清运营开关缓存、隐入口、静默跳过。
      try {
        setAdminPersonalMemory(false);
      } catch {
        // 清缓存失败不反噬。
      }
      logSwitchOutcome('feature_disabled', elapsedMs);
      return { outcome: 'feature_disabled', elapsedMs };
    }
    if (error instanceof MemoryUnavailable) {
      logSwitchOutcome('unavailable', elapsedMs);
      return { outcome: 'unavailable', elapsedMs };
    }
    logSwitchOutcome('error', elapsedMs);
    return { outcome: 'error', elapsedMs };
  }
}

/** 运营闸读取（测试可替换；产品路径读 config.json 的 adminPersonalMemory）。 */
let operationsFlagReader: () => boolean = () => getAdminPersonalMemory();

export function setMemoryOperationsFlagReaderForTests(reader: () => boolean): void {
  operationsFlagReader = reader;
}

function isPersonalMemoryConfiguredForRefresh(): boolean {
  try {
    return operationsFlagReader() === true;
  } catch {
    return false;
  }
}

/** 提交空间/撤销提交（runtime fence 任意变更）后的刷新——每进程一次。 */
let scopeListenerInstalled = false;
export function installMemorySwitchScopeListener(): void {
  if (scopeListenerInstalled) return;
  scopeListenerInstalled = true;
  onRuntimeScopeChanged(() => {
    void refreshMemorySpaceSwitchCache('space_commit').catch(() => {
      // 刷新永不抛出；兜底吞掉保证 fence 路径零影响。
    });
  });
}

/** 应用回前台：节流 + 单飞 + 静默。 */
export function noteMemoryAppForeground(): void {
  const now = Date.now();
  if (now - lastForegroundAttemptMs < FOREGROUND_REFRESH_MIN_INTERVAL_MS) return;
  lastForegroundAttemptMs = now;
  void refreshMemorySpaceSwitchCache('foreground').catch(() => {
    // 静默。
  });
}
