/**
 * POO-260 U-C2 — 记忆 API 类型化客户端（`/api/memory/[productSpaceId]/…`）。
 *
 * 批 1 打桩：方法齐全、请求形状按锁定 Plan §4 接口约定表；网络层
 * （`MemoryTransport`）可注入假传输用于测试。服务端路由本体是 admin 姊妹卡
 * （POL 批 1～2）的范围——本客户端只依契约说话。
 *
 * 失败三分（§4 通用语义，永不折叠）：
 * - 基础设施故障（503 `pm_unavailable` / 网络错误 / 超时）→ `MemoryUnavailable`；
 * - 用户已关（403 `pm_disabled`）→ `MemoryDisabledError`，并把空间开关缓存
 *   回写为关（D8）；
 * - 功能未配置（403 `pm_feature_disabled`）→ `MemoryFeatureDisabledError`；
 * - 其余带码失败（404 `pm_not_found`、409 `pm_revision_conflict`、422
 *   `pm_body_too_long` / `pm_validation_error` …）→ `MemoryApiError`。
 *
 * 铁律：任何 catch 都不得把故障映射为空结果——列表/检索方法遇故障一律抛错，
 * 绝不返回空数组代替故障。任何成功响应也回写开关缓存（D8：缓存只用于界面
 * 显示与省掉无用调用，服务端是唯一权威，缓存绝不覆盖服务端裁决）。
 */

import { createProductSpaceContextKey } from '../product-spaces/context-key.ts';
import { getMemorySpaceSwitch, setMemorySpaceSwitch } from '../config/storage.ts';
import { MEMORY_TOOL_TIMEOUT_MS } from '../memory/limits.ts';

/** §4 错误码前缀 `pm_`。只增不改；未知码落 `pm_unknown` 并带 status。 */
export const MEMORY_API_ERROR_CODES = [
  'pm_not_found',
  'pm_feature_disabled',
  'pm_disabled',
  'pm_unavailable',
  'pm_validation_error',
  'pm_revision_conflict',
  'pm_body_too_long',
] as const;

export type MemoryApiErrorCode = (typeof MEMORY_API_ERROR_CODES)[number];

/** 其余带码失败（未知 `pm_*` 码、无码的 4xx/5xx、响应形状损坏）。 */
export class MemoryApiError extends Error {
  readonly code: MemoryApiErrorCode | 'pm_unknown';
  readonly status: number;

  constructor(message: string, code: MemoryApiErrorCode | 'pm_unknown', status: number) {
    super(message);
    this.name = 'MemoryApiError';
    this.code = code;
    this.status = status;
  }
}

/** 基础设施故障（503 `pm_unavailable` / 网络错误 / 超时）。绝不映射为「无结果」。 */
export class MemoryUnavailable extends Error {
  constructor(message = 'memory API unavailable') {
    super(message);
    this.name = 'MemoryUnavailable';
  }
}

/** 用户已关（403 `pm_disabled`）。不是故障——空间开关缓存随之一并回写为关。 */
export class MemoryDisabledError extends Error {
  constructor(message = 'memory switch is off for this space') {
    super(message);
    this.name = 'MemoryDisabledError';
  }
}

/** 功能未配置（403 `pm_feature_disabled`）。视同未配置：清运营缓存、静默跳过。 */
export class MemoryFeatureDisabledError extends Error {
  constructor(message = 'personal memory is not configured by operations') {
    super(message);
    this.name = 'MemoryFeatureDisabledError';
  }
}

// ── 传输层（可注入假传输）────────────────────────────────────────────────

export interface MemoryTransportRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** 以 `/` 开头的路径，已含 `/api/memory/{productSpaceId}` 前缀。 */
  path: string
  body?: unknown
  /** 本次请求的软时限（ms）；传输层自己决定如何执行。 */
  timeoutMs?: number
}

export interface MemoryTransportResponse {
  status: number
  /** 已解析的 JSON 体；无体时 undefined。传输层不校验形状。 */
  json?: unknown
}

/** 网络层：实现方负责真实 HTTP（或测试假传输）。网络错误/超时请抛 `MemoryUnavailable`。 */
export interface MemoryTransport {
  request(request: MemoryTransportRequest): Promise<MemoryTransportResponse>
}

/**
 * 基于 fetch 的默认传输。网络错误与超时一律折为 `MemoryUnavailable`（§4）。
 * 生产装配（admin.ts）传入 adminUrl 与当次会话的 access token。
 */
export function createFetchMemoryTransport(input: {
  adminUrl: string
  accessToken: string
  timeoutMs?: number
}): MemoryTransport {
  const base = input.adminUrl.trim().replace(/\/+$/, '');
  const timeoutMs = input.timeoutMs ?? MEMORY_TOOL_TIMEOUT_MS;
  return {
    async request(request: MemoryTransportRequest): Promise<MemoryTransportResponse> {
      let response: Response;
      try {
        response = await fetch(`${base}${request.path}`, {
          method: request.method,
          headers: {
            authorization: `Bearer ${input.accessToken}`,
            ...(request.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
          signal: AbortSignal.timeout(request.timeoutMs ?? timeoutMs),
          redirect: 'error',
        });
      } catch (error) {
        throw new MemoryUnavailable(
          `memory transport failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        json = undefined;
      }
      return { status: response.status, json };
    },
  };
}

// ── 线形状（§4；新字段全可选，宽松读取）──────────────────────────────────

export interface MemoryCapabilities {
  /** 运营总闸（服务端纵深防御；false ＝ `pm_feature_disabled` 语义）。 */
  featureEnabled: boolean
  /** 该空间用户开关（服务端权威；无行＝开）。 */
  enabled: boolean
  counts: {
    entries?: number
    ongoing?: number
    digests?: number
  }
}

export interface MemorySpaceSettings {
  enabled: boolean
}

export type MemoryEntryCategory = 'preference' | 'ongoing' | 'lesson' | 'background';
export type MemoryEntryOrigin = 'system' | 'user' | 'migration';
export type MemoryEntryLayer = 'global' | 'project';
export type MemoryEntryStatus = 'active' | 'archived' | 'trashed';

export interface MemoryEntryDto {
  id: string
  layer: MemoryEntryLayer
  projectId?: string
  category: MemoryEntryCategory
  origin: MemoryEntryOrigin
  title?: string
  body: string
  status: MemoryEntryStatus
  revision: number
  updatedAt: number
  createdAt?: number
  sourceKind?: 'none' | 'session' | 'user_message' | 'insight' | 'migration'
  sourceSessionId?: string
  hitCount?: number
  lastHitAt?: number
  /** §4：写入响应即带；false 时界面显示「已保存、待可检索」（MEM-28）。 */
  searchable?: boolean
  searchableAt?: number
  health?: {
    neverHit?: boolean
    possiblyStale?: boolean
  }
}

export interface MemoryEntryListResponse {
  entries: MemoryEntryDto[]
  cursor?: string
  total?: number
}

export interface MemoryHistoryDigestDto {
  id: string
  content: string
  occurredAt: number
  sourceSessionId?: string
  turnId?: string
  sessionTitle?: string
  projectId?: string
  status: 'active' | 'trashed'
  searchable?: boolean
  searchableAt?: number
}

export interface MemoryHistoryListResponse {
  digests: MemoryHistoryDigestDto[]
  cursor?: string
  total?: number
}

export interface MemorySearchHit {
  id: string
  kind: 'entry' | 'digest'
  category?: MemoryEntryCategory
  title?: string
  body: string
  updatedAt?: number
  occurredAt?: number
  sourceSessionId?: string
  turnId?: string
  sessionTitle?: string
  projectId?: string
  layer?: MemoryEntryLayer
  source?: MemoryEntryOrigin
  searchable?: boolean
  score?: number
}

export interface MemorySearchResponse {
  hits: MemorySearchHit[]
}

export interface MemorySuppressionDto {
  id: string
  matchKind: 'text' | 'exact_fingerprint'
  fingerprint: string
  displayText: string
  createdAt?: number
  releasedAt?: number
}

export interface MemoryBatchApplyResponse {
  appliedIds?: string[]
  unchangedIds?: string[]
  /** 提炼内容随同一次提取产出（D3/D5）。 */
  digestId?: string
  searchable?: boolean
  searchableAt?: number
}

export interface MemoryOrganizeRunDto {
  id: string
  status: string
  startedAt?: number
  finishedAt?: number
  stats?: Record<string, unknown>
  reminders?: Array<{ id: string; kind: 'possible_duplicate' | 'possibly_stale'; entryIds: string[]; note?: string; status?: 'open' | 'dismissed' }>
}

// ── 客户端 ───────────────────────────────────────────────────────────────

export interface MemoryAdminClientOptions {
  adminUrl: string
  /** 记忆数据的主人（缓存回写按 (accountId, productSpaceId) 定键）。 */
  accountId: string
  productSpaceId: string
  /** 注入假传输用于测试；缺省用 `createFetchMemoryTransport`。 */
  transport?: MemoryTransport
  accessToken?: string
  timeoutMs?: number
}

export interface MemoryListEntriesParams {
  q?: string
  category?: MemoryEntryCategory
  layer?: MemoryEntryLayer
  projectId?: string
  status?: MemoryEntryStatus
  cursor?: string
  /** §4 上限 100。 */
  limit?: number
}

export interface MemoryListHistoryParams {
  q?: string
  sinceDays?: number
  projectId?: string
  cursor?: string
  limit?: number
}

export class MemoryAdminClient {
  private readonly transport: MemoryTransport;
  private readonly defaultTimeoutMs: number;
  private readonly cacheKey: string;

  constructor(options: MemoryAdminClientOptions) {
    if (!options.transport) {
      if (!options.accessToken) {
        throw new MemoryApiError('memory client requires a transport or an access token', 'pm_unknown', 0);
      }
      this.transport = createFetchMemoryTransport({
        adminUrl: options.adminUrl,
        accessToken: options.accessToken,
        timeoutMs: options.timeoutMs,
      });
    } else {
      this.transport = options.transport;
    }
    this.defaultTimeoutMs = options.timeoutMs ?? MEMORY_TOOL_TIMEOUT_MS;
    this.cacheKey = createProductSpaceContextKey(
      options.accountId as import('../product-spaces/ids.ts').AccountId,
      options.productSpaceId as import('../product-spaces/ids.ts').ProductSpaceId,
    );
  }

  /** 该空间的开关缓存（界面显示用；undefined＝未知，不等于关）。 */
  getCachedSpaceSwitch(): { enabled: boolean; fetchedAt: number } | undefined {
    return getMemorySpaceSwitch(this.cacheKey);
  }

  private prefix(productSpaceId: string): string {
    return `/api/memory/${encodeURIComponent(productSpaceId)}`;
  }

  private writeSwitchCache(enabled: boolean): void {
    try {
      setMemorySpaceSwitch(this.cacheKey, { enabled, fetchedAt: Date.now() });
    } catch {
      // 缓存回写失败不影响调用方（display-only）。
    }
  }

  /**
   * 唯一的故障路由：非 2xx → 按体码分类抛错；网络/超时已由传输层折为
   * `MemoryUnavailable`。绝不把故障折叠成空结果。
   */
  private async request<T>(request: Omit<MemoryTransportRequest, 'path'> & { path: string }): Promise<T> {
    let response: MemoryTransportResponse;
    try {
      response = await this.transport.request({
        ...request,
        timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs,
      });
    } catch (error) {
      if (error instanceof MemoryUnavailable) throw error;
      throw new MemoryUnavailable(
        `memory transport failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status >= 200 && response.status < 300) {
      return response.json as T;
    }
    const body = (response.json ?? {}) as { code?: unknown; message?: unknown };
    const code = typeof body.code === 'string' ? body.code : undefined;
    const message = typeof body.message === 'string' ? body.message : `memory API ${response.status}`;
    if (code === 'pm_unavailable' || response.status === 503) throw new MemoryUnavailable(message);
    if (code === 'pm_disabled') {
      // D8：用户已关——回写开关缓存为关后抛语义错误。
      this.writeSwitchCache(false);
      throw new MemoryDisabledError(message);
    }
    if (code === 'pm_feature_disabled') throw new MemoryFeatureDisabledError(message);
    const typed = MEMORY_API_ERROR_CODES.includes(code as MemoryApiErrorCode)
      ? code as MemoryApiErrorCode
      : (response.status === 404 ? 'pm_not_found' : 'pm_unknown');
    throw new MemoryApiError(message, typed, response.status);
  }

  private readEnabled(value: unknown): boolean {
    return (value as { enabled?: unknown } | undefined)?.enabled === true;
  }

  /** GET …/capabilities — 页头与入口判定。 */
  async getCapabilities(productSpaceId: string): Promise<MemoryCapabilities> {
    const raw = await this.request<unknown>({ method: 'GET', path: `${this.prefix(productSpaceId)}/capabilities` });
    const record = (raw ?? {}) as Record<string, unknown>;
    const counts = (record.counts ?? {}) as MemoryCapabilities['counts'];
    const enabled = record.enabled === true;
    // 成功响应回写缓存（D8）。
    this.writeSwitchCache(enabled);
    return {
      featureEnabled: record.featureEnabled === true,
      enabled,
      counts: {
        entries: typeof counts.entries === 'number' ? counts.entries : undefined,
        ongoing: typeof counts.ongoing === 'number' ? counts.ongoing : undefined,
        digests: typeof counts.digests === 'number' ? counts.digests : undefined,
      },
    };
  }

  /** GET …/settings — 服务端权威开关。 */
  async getSettings(productSpaceId: string): Promise<MemorySpaceSettings> {
    const raw = await this.request<unknown>({ method: 'GET', path: `${this.prefix(productSpaceId)}/settings` });
    const enabled = this.readEnabled(raw);
    this.writeSwitchCache(enabled);
    return { enabled };
  }

  /** PATCH …/settings — 写开关（服务端为准）。 */
  async updateSettings(productSpaceId: string, enabled: boolean): Promise<MemorySpaceSettings> {
    const raw = await this.request<unknown>({
      method: 'PATCH',
      path: `${this.prefix(productSpaceId)}/settings`,
      body: { enabled },
    });
    const applied = raw === undefined || raw === null ? enabled : this.readEnabled(raw);
    this.writeSwitchCache(applied);
    return { enabled: applied };
  }

  /** GET …/entries — 管理面列表（游标分页，total＝筛选后总数，带健康信号）。 */
  async listEntries(productSpaceId: string, params?: MemoryListEntriesParams): Promise<MemoryEntryListResponse> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries${encodeQuery({
        q: params?.q,
        category: params?.category,
        layer: params?.layer,
        projectId: params?.projectId,
        status: params?.status,
        cursor: params?.cursor,
        limit: params?.limit,
      })}`,
      timeoutMs: this.manageTimeout(),
    });
    const record = (raw ?? {}) as Record<string, unknown>;
    const entries = Array.isArray(record.entries) ? record.entries as MemoryEntryDto[] : [];
    return {
      entries,
      cursor: typeof record.cursor === 'string' ? record.cursor : undefined,
      total: typeof record.total === 'number' ? record.total : undefined,
    };
  }

  /** POST …/entries — 新建（用户/迁移来源）。超限 422 `pm_body_too_long` 抛错。 */
  async createEntry(productSpaceId: string, input: {
    layer: MemoryEntryLayer
    projectId?: string
    category: MemoryEntryCategory
    title?: string
    body: string
    origin?: 'user' | 'migration'
  }): Promise<MemoryEntryDto> {
    const created = await this.request<MemoryEntryDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries`,
      body: input,
    });
    this.writeSwitchCache(true);
    return created;
  }

  /** GET …/entries/{id}。 */
  async getEntry(productSpaceId: string, entryId: string): Promise<MemoryEntryDto> {
    const entry = await this.request<MemoryEntryDto>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}`,
    });
    this.writeSwitchCache(true);
    return entry;
  }

  /** PATCH …/entries/{id} — `expectedRevision` 不符 → 409 `pm_revision_conflict`。 */
  async updateEntry(productSpaceId: string, entryId: string, input: {
    title?: string
    body?: string
    expectedRevision: number
  }): Promise<MemoryEntryDto> {
    const updated = await this.request<MemoryEntryDto>({
      method: 'PATCH',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}`,
      body: input,
    });
    this.writeSwitchCache(true);
    return updated;
  }

  /** DELETE …/entries/{id} — 入回收站（关闭态允许的动作：读、删）。 */
  async trashEntry(productSpaceId: string, entryId: string): Promise<void> {
    await this.request<unknown>({
      method: 'DELETE',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}`,
    });
    this.writeSwitchCache(true);
  }

  /** POST …/entries/{id}/restore — 从回收站恢复。 */
  async restoreEntry(productSpaceId: string, entryId: string): Promise<MemoryEntryDto> {
    const restored = await this.request<MemoryEntryDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/restore`,
    });
    this.writeSwitchCache(true);
    return restored;
  }

  /** GET …/entries/{id}/versions。 */
  async listEntryVersions(productSpaceId: string, entryId: string): Promise<Array<Record<string, unknown>>> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/versions`,
      timeoutMs: this.manageTimeout(),
    });
    const versions = (raw as { versions?: unknown } | undefined)?.versions;
    return Array.isArray(versions) ? versions as Array<Record<string, unknown>> : [];
  }

  /** GET …/entries/{id}/versions/{v}（关闭态允许版本读取）。 */
  async getEntryVersion(productSpaceId: string, entryId: string, version: number): Promise<Record<string, unknown>> {
    return await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/versions/${version}`,
    });
  }

  /** POST …/entries/{id}/restore-version。 */
  async restoreEntryVersion(productSpaceId: string, entryId: string, version: number): Promise<MemoryEntryDto> {
    const restored = await this.request<MemoryEntryDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/restore-version`,
      body: { version },
    });
    this.writeSwitchCache(true);
    return restored;
  }

  /** GET …/entries/{id}/related — 相关 ≤10。 */
  async listRelatedEntries(productSpaceId: string, entryId: string): Promise<MemoryEntryDto[]> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/related`,
      timeoutMs: this.manageTimeout(),
    });
    const related = (raw as { related?: unknown } | undefined)?.related;
    return Array.isArray(related) ? related as MemoryEntryDto[] : [];
  }

  /**
   * POST …/entries/batch — 提取结果批量应用（幂等键；响应含 `searchableAt`、
   * 已存摘要与 `unchanged[]`）。关闭态拒绝（`pm_disabled`）。
   */
  async batchApplyEntries(productSpaceId: string, input: {
    items: Array<Record<string, unknown>>
    digest?: Record<string, unknown>
    sourceKeyPrefix: string
  }): Promise<MemoryBatchApplyResponse> {
    const applied = await this.request<MemoryBatchApplyResponse>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries/batch`,
      body: input,
    });
    this.writeSwitchCache(true);
    return applied;
  }

  /**
   * POST …/search — 预召回与工具共用；供 Agent 时另带 `scope/sinceDays`。
   * 故障抛错（`MemoryUnavailable` 等），绝不返回空 hits 代替故障。
   */
  async searchMemory(productSpaceId: string, input: {
    query: string
    layer?: MemoryEntryLayer
    projectId?: string
    limit?: number
    scope?: 'global' | 'project' | 'history'
    sinceDays?: number
  }): Promise<MemorySearchResponse> {
    const raw = await this.request<unknown>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/search`,
      body: input,
    });
    this.writeSwitchCache(true);
    const record = (raw ?? {}) as Record<string, unknown>;
    const hits = Array.isArray(record.hits) ? record.hits as MemorySearchHit[] : [];
    return { hits };
  }

  /** GET …/history — 提炼内容检索。 */
  async listHistory(productSpaceId: string, params?: MemoryListHistoryParams): Promise<MemoryHistoryListResponse> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/history${encodeQuery({
        q: params?.q,
        sinceDays: params?.sinceDays,
        projectId: params?.projectId,
        cursor: params?.cursor,
        limit: params?.limit,
      })}`,
      timeoutMs: this.manageTimeout(),
    });
    const record = (raw ?? {}) as Record<string, unknown>;
    const digests = Array.isArray(record.digests) ? record.digests as MemoryHistoryDigestDto[] : [];
    return {
      digests,
      cursor: typeof record.cursor === 'string' ? record.cursor : undefined,
      total: typeof record.total === 'number' ? record.total : undefined,
    };
  }

  /** DELETE …/history/{id} — 移出检索范围（不可编辑；删允许）。 */
  async trashHistoryItem(productSpaceId: string, digestId: string): Promise<void> {
    await this.request<unknown>({
      method: 'DELETE',
      path: `${this.prefix(productSpaceId)}/history/${encodeURIComponent(digestId)}`,
    });
    this.writeSwitchCache(true);
  }

  /** POST …/history/{id}/restore。 */
  async restoreHistoryItem(productSpaceId: string, digestId: string): Promise<MemoryHistoryDigestDto> {
    const restored = await this.request<MemoryHistoryDigestDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/history/${encodeURIComponent(digestId)}/restore`,
    });
    this.writeSwitchCache(true);
    return restored;
  }

  /** GET …/suppressions — 抑制清单查询。 */
  async listSuppressions(productSpaceId: string): Promise<MemorySuppressionDto[]> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/suppressions`,
      timeoutMs: this.manageTimeout(),
    });
    const suppressions = (raw as { suppressions?: unknown } | undefined)?.suppressions;
    return Array.isArray(suppressions) ? suppressions as MemorySuppressionDto[] : [];
  }

  /** POST …/suppressions — 手工登记抑制。 */
  async addSuppression(productSpaceId: string, input: {
    matchKind: 'text' | 'exact_fingerprint'
    fingerprint: string
    displayText: string
  }): Promise<MemorySuppressionDto> {
    const added = await this.request<MemorySuppressionDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/suppressions`,
      body: input,
    });
    this.writeSwitchCache(true);
    return added;
  }

  /** DELETE …/suppressions/{id} — 显式释放＝解除抑制。 */
  async releaseSuppression(productSpaceId: string, suppressionId: string): Promise<void> {
    await this.request<unknown>({
      method: 'DELETE',
      path: `${this.prefix(productSpaceId)}/suppressions/${encodeURIComponent(suppressionId)}`,
    });
    this.writeSwitchCache(true);
  }

  /** POST …/forget — `{items}`；无匹配也写抑制（服务端）。 */
  async forget(productSpaceId: string, items: string[]): Promise<Record<string, unknown>> {
    const result = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/forget`,
      body: { items },
    });
    this.writeSwitchCache(true);
    return result;
  }

  /** POST …/organize/apply — 整理应用（来源守卫在服务端）。 */
  async applyOrganize(productSpaceId: string, input: {
    merges: Array<{ keepId: string; mergeIds: string[]; mergedTitle?: string; mergedBody?: string }>
    archives: Array<{ id: string; reason?: string }>
    reminders?: Array<{ entryIds: string[]; kind: 'possible_duplicate' | 'possibly_stale'; note?: string }>
  }): Promise<Record<string, unknown>> {
    const applied = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/organize/apply`,
      body: input,
    });
    this.writeSwitchCache(true);
    return applied;
  }

  /** GET …/organize/runs — 整理记录与提醒。 */
  async listOrganizeRuns(productSpaceId: string): Promise<MemoryOrganizeRunDto[]> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/organize/runs`,
      timeoutMs: this.manageTimeout(),
    });
    const runs = (raw as { runs?: unknown } | undefined)?.runs;
    return Array.isArray(runs) ? runs as MemoryOrganizeRunDto[] : [];
  }

  /** GET …/trash — 回收站。 */
  async listTrash(productSpaceId: string): Promise<MemoryEntryDto[]> {
    const raw = await this.request<unknown>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/trash`,
      timeoutMs: this.manageTimeout(),
    });
    const entries = (raw as { entries?: unknown } | undefined)?.entries;
    return Array.isArray(entries) ? entries as MemoryEntryDto[] : [];
  }

  /** 管理面列表时限（§4：10000ms）。 */
  private manageTimeout(): number {
    return Math.max(this.defaultTimeoutMs, 10_000);
  }
}

function encodeQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}
