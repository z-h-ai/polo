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
 * 绝不返回空数组代替故障。2xx 也必须带约定形状：capabilities/settings 必须有
 * 布尔 `enabled`、列表/检索必须有数组字段，畸形体一律抛 `pm_unknown` 且不回写
 * 缓存（形状损坏是故障，不是「用户已关」或「空结果」）。成功回写开关缓存
 * （D8：缓存只用于界面显示与省掉无用调用，服务端是唯一权威，缓存绝不覆盖
 * 服务端裁决）只发生在「服务端裁决了开关」的响应上：capabilities/settings 带
 * 响应值；关闭态也允许的操作（读单条、入回收站、删历史提炼）在关闭态同样
 * 会成功——它们成功不得把缓存翻成开。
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
  /** 契约批 1 形状：counts = {entries, trashed, history}（只增字段）。 */
  counts: {
    entries?: number
    trashed?: number
    history?: number
  }
}

export interface MemorySpaceSettings {
  enabled: boolean
}

export type MemoryEntryCategory = 'preference' | 'ongoing' | 'lesson' | 'background';
export type MemoryEntryOrigin = 'system' | 'user' | 'migration';
export type MemoryEntryLayer = 'global' | 'project';
export type MemoryEntryStatus = 'active' | 'archived' | 'trashed';

/**
 * admin `toMemoryEntryDto` 实形（POL-430 契约 r1）：DTO 本体**无** searchable
 * （POST 响应在 DTO 之外另带 searchable/searchableAt）；时间戳 ISO 字符串；
 * 健康信号叫 `signals`（服务端计算，管理页列出不计 hitCount）。
 */
export interface MemoryEntryDto {
  id: string
  layer: MemoryEntryLayer
  projectId?: string | null
  category: MemoryEntryCategory
  origin: MemoryEntryOrigin
  title?: string | null
  body: string
  status: MemoryEntryStatus
  revision: number
  contentVersion?: number
  sourceKind?: 'none' | 'session' | 'user_message' | 'insight' | 'migration'
  sourceSessionId?: string | null
  sourceTurnId?: string | null
  sourceKey?: string | null
  hitCount?: number
  lastHitAt?: string | null
  searchableAt?: string
  createdAt?: string
  updatedAt: string
  signals?: {
    neverHit?: boolean
    possiblyStale?: boolean
  }
}

/** `GET …/entries` 信封：`{total, items[], nextCursor}`（nextCursor null＝末页）。 */
export interface MemoryEntryListResponse {
  total?: number
  items: MemoryEntryDto[]
  nextCursor?: string | null
}

/** `POST …/entries` 201：条目 DTO 之外另带可检索标志（契约批 2 行）。 */
export interface MemoryEntryCreateResponse extends MemoryEntryDto {
  searchable?: boolean
  searchableAt?: string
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

/**
 * `POST …/search` 命中项（契约批 2 行，POL-430 P1-5① 命名）：条目命中带
 * `matchScore`/`finalScore`/`source`/`searchable`；历史命中带
 * `sourceSessionId`/`body`（非存储列名）。时间为 ISO 字符串。
 */
export interface MemorySearchHit {
  id: string
  kind: 'entry' | 'digest'
  category?: MemoryEntryCategory
  title?: string | null
  body: string
  updatedAt?: string
  occurredAt?: string
  sourceSessionId?: string
  turnId?: string
  sessionTitle?: string
  projectId?: string | null
  layer?: MemoryEntryLayer
  source?: MemoryEntryOrigin
  searchable?: boolean
  matchScore?: number
  finalScore?: number
}

/** `POST …/search` 顶层信封＝`{items[]}`（空结果＝确定性空列表，非故障）。 */
export interface MemorySearchResponse {
  items: MemorySearchHit[]
}

/** `GET …/suppressions` 条目（含 `released`/`originEntryId`，契约批 2 行）。 */
export interface MemorySuppressionDto {
  id: string
  matchKind: 'text' | 'exact_fingerprint'
  fingerprint: string
  displayText: string
  originEntryId?: string | null
  createdAt?: string
  releasedAt?: string | null
  released?: boolean
}

/** `POST …/entries/batch` 响应信封（契约 §1.1，复核修-3）。 */
export interface MemoryBatchApplyResponse {
  created: Array<{ id: string; sourceKey?: string; revision?: number }>
  updated: Array<{ id: string; revision?: number; contentVersion?: number }>
  unchanged: Array<{ entryId: string; sourceKey?: string; reason?: 'source_key_exists' | 'duplicate_text' }>
  /** admin 实响形状（POL-430 P2-4/MEM-23）：系统来源条目被抑制匹配跳过。 */
  suppressed: Array<{ sourceKey: string | null; reason: 'suppression_match' }>
  digest: { id: string; unchanged?: boolean } | null
  searchable?: boolean
  searchableAt?: string
}

/** batch 请求的 cost 信封（strict，`costSource` 必填——D13 花费不变量）。 */
export interface MemoryCostEnvelope {
  model?: string
  usage?: Record<string, number>
  cost?: number | null
  pricingEstimated?: boolean
  costSource: 'computed' | 'estimated' | 'unavailable'
}

/** batch 请求的提炼内容（strict；`occurredAt` 须在 [2000-01-01, now+24h]）。 */
export interface MemoryDigestInput {
  sourceKey: string
  sessionId?: string
  sessionTitle?: string
  turnId?: string
  content: string
  /** ISO 字符串或纪元毫秒（`z.coerce.date`）。 */
  occurredAt: string | number
  projectId?: string
}

/** `POST …/forget` 响应（复核修-3）：命中条目 id 列表＋回收站计数。 */
export interface MemoryForgetResponse {
  items: Array<{ displayText: string; suppressionId: string; releasedNow?: boolean; matchedEntryIds: string[] }>
  trashedCount: number
}

export interface MemoryOrganizeRunDto {
  id: string
  status: string
  startedAt?: number
  finishedAt?: number
  stats?: Record<string, unknown>
  reminders?: Array<{ id: string; kind: 'possible_duplicate' | 'possibly_stale'; entryIds: string[]; note?: string; status?: 'open' | 'dismissed' }>
}

// ── 2xx 形状校验（§4；畸形体一律 pm_unknown 且不回写缓存）─────────────────

/** 2xx 体必须是对象（无体/数组/标量＝形状损坏）。 */
function requireObjectBody(json: unknown, status: number): Record<string, unknown> {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new MemoryApiError('memory API response shape invalid', 'pm_unknown', status);
  }
  return json as Record<string, unknown>;
}

/** 2xx 体必须带布尔字段（缺失/非布尔＝形状损坏，绝不折叠成 false/请求值）。 */
function requireBooleanField(record: Record<string, unknown>, key: string, status: number): boolean {
  if (typeof record[key] !== 'boolean') {
    throw new MemoryApiError('memory API response shape invalid', 'pm_unknown', status);
  }
  return record[key] as boolean;
}

/** 2xx 体必须带数组字段（缺失/非数组＝形状损坏，绝不折叠成空数组）。 */
function requireArrayField(record: Record<string, unknown>, key: string, status: number): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new MemoryApiError('memory API response shape invalid', 'pm_unknown', status);
  }
  return value;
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
   * `MemoryUnavailable`。绝不把故障折叠成空结果。传入 `shape` 时，2xx 体先过
   * 形状校验（畸形体 → `pm_unknown`，见 require* 帮手）。
   */
  private async request<T>(
    request: Omit<MemoryTransportRequest, 'path'> & { path: string },
    shape?: (json: unknown, status: number) => T,
  ): Promise<T> {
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
      return shape ? shape(response.json, response.status) : response.json as T;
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

  /** GET …/capabilities — 页头与入口判定。 */
  async getCapabilities(productSpaceId: string): Promise<MemoryCapabilities> {
    const record = await this.request<Record<string, unknown>>(
      { method: 'GET', path: `${this.prefix(productSpaceId)}/capabilities` },
      (json, status) => {
        const body = requireObjectBody(json, status);
        // enabled 必须是显式布尔：缺体/缺键绝不折叠成「用户已关」。
        requireBooleanField(body, 'enabled', status);
        return body;
      },
    );
    const counts = (record.counts ?? {}) as MemoryCapabilities['counts'];
    const enabled = record.enabled === true;
    // 形状有效的成功响应回写缓存（D8）。
    this.writeSwitchCache(enabled);
    return {
      featureEnabled: record.featureEnabled === true,
      enabled,
      counts: {
        entries: typeof counts.entries === 'number' ? counts.entries : undefined,
        trashed: typeof counts.trashed === 'number' ? counts.trashed : undefined,
        history: typeof counts.history === 'number' ? counts.history : undefined,
      },
    };
  }

  /** GET …/settings — 服务端权威开关。 */
  async getSettings(productSpaceId: string): Promise<MemorySpaceSettings> {
    const enabled = await this.request<boolean>(
      { method: 'GET', path: `${this.prefix(productSpaceId)}/settings` },
      (json, status) => requireBooleanField(requireObjectBody(json, status), 'enabled', status),
    );
    this.writeSwitchCache(enabled);
    return { enabled };
  }

  /** PATCH …/settings — 写开关（服务端为准；响应体即裁决，缺布尔＝形状损坏）。 */
  async updateSettings(productSpaceId: string, enabled: boolean): Promise<MemorySpaceSettings> {
    const applied = await this.request<boolean>(
      {
        method: 'PATCH',
        path: `${this.prefix(productSpaceId)}/settings`,
        body: { enabled },
      },
      (json, status) => requireBooleanField(requireObjectBody(json, status), 'enabled', status),
    );
    this.writeSwitchCache(applied);
    return { enabled: applied };
  }

  /** GET …/entries — 列表 `{total, items[], nextCursor}`（keyset 分页，带 signals）。 */
  async listEntries(productSpaceId: string, params?: MemoryListEntriesParams): Promise<MemoryEntryListResponse> {
    return await this.request<MemoryEntryListResponse>({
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
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      // 列表必须有 items 数组字段：畸形体绝不折叠成空列表。
      const items = requireArrayField(body, 'items', status);
      return {
        items: items as MemoryEntryDto[],
        total: typeof body.total === 'number' ? body.total : undefined,
        nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null,
      };
    });
  }

  /** POST …/entries — 新建（用户/迁移来源）。201＝DTO＋`searchable/searchableAt`。 */
  async createEntry(productSpaceId: string, input: {
    layer: MemoryEntryLayer
    projectId?: string
    category: MemoryEntryCategory
    /** 契约 createSchema strict：title 必带（1..200）——调用方生成，缺省即 400。 */
    title: string
    body: string
    origin?: 'user' | 'migration'
  }): Promise<MemoryEntryCreateResponse> {
    const created = await this.request<MemoryEntryDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries`,
      body: input,
    });
    this.writeSwitchCache(true);
    return created;
  }

  /**
   * GET …/entries/{id}。关闭态允许的操作（管理面「可看」）：关闭态同样会
   * 成功——成功不得把缓存翻成开（缓存绝不覆盖服务端裁决），故不回写缓存。
   */
  async getEntry(productSpaceId: string, entryId: string): Promise<MemoryEntryDto> {
    return await this.request<MemoryEntryDto>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}`,
    });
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

  /**
   * DELETE …/entries/{id} — 入回收站（关闭态允许的动作：读、删）。契约批 2：
   * `expectedRevision` 必带（状态迁移无版本行）。成功不得把缓存翻成开
   * （缓存绝不覆盖服务端裁决），故不回写缓存。
   */
  async trashEntry(productSpaceId: string, entryId: string, expectedRevision: number): Promise<void> {
    await this.request<unknown>({
      method: 'DELETE',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}`,
      body: { expectedRevision },
    });
  }

  /** POST …/entries/{id}/restore — 从回收站恢复（`expectedRevision` 必带）。 */
  async restoreEntry(productSpaceId: string, entryId: string, expectedRevision: number): Promise<MemoryEntryDto> {
    const restored = await this.request<MemoryEntryDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/restore`,
      body: { expectedRevision },
    });
    this.writeSwitchCache(true);
    return restored;
  }

  /** GET …/entries/{id}/versions — `{contentVersion, items[]}`（新→旧）。 */
  async listEntryVersions(productSpaceId: string, entryId: string): Promise<{ contentVersion?: number; items: Array<Record<string, unknown>> }> {
    return await this.request<{ contentVersion?: number; items: Array<Record<string, unknown>> }>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/versions`,
      timeoutMs: this.manageTimeout(),
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      return {
        items: requireArrayField(body, 'items', status) as Array<Record<string, unknown>>,
        contentVersion: typeof body.contentVersion === 'number' ? body.contentVersion : undefined,
      };
    });
  }

  /** GET …/entries/{id}/versions/{v}（关闭态允许版本读取）。 */
  async getEntryVersion(productSpaceId: string, entryId: string, version: number): Promise<Record<string, unknown>> {
    return await this.request<Record<string, unknown>>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/versions/${version}`,
    });
  }

  /** POST …/entries/{id}/restore-version（`version`＋`expectedRevision` 均必带）。 */
  async restoreEntryVersion(productSpaceId: string, entryId: string, version: number, expectedRevision: number): Promise<MemoryEntryDto> {
    const restored = await this.request<MemoryEntryDto>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/restore-version`,
      body: { version, expectedRevision },
    });
    this.writeSwitchCache(true);
    return restored;
  }

  /** GET …/entries/{id}/related — `{items[]}` 相关 ≤10（不计 hitCount）。 */
  async listRelatedEntries(productSpaceId: string, entryId: string): Promise<MemoryEntryDto[]> {
    return await this.request<{ items: MemoryEntryDto[] }>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/entries/${encodeURIComponent(entryId)}/related`,
      timeoutMs: this.manageTimeout(),
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      return { items: requireArrayField(body, 'items', status) as MemoryEntryDto[] };
    }).then(body => body.items);
  }

  /**
   * POST …/entries/batch — 提取结果批量应用（幂等键；响应含 `searchableAt`、
   * 已存摘要与 `unchanged[]`）。关闭态拒绝（`pm_disabled`）。
   */
  async batchApplyEntries(productSpaceId: string, input: {
    items: Array<Record<string, unknown>>
    digest?: MemoryDigestInput
    sourceKeyPrefix: string
    cost?: MemoryCostEnvelope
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
   * `keywords`（POO-260 U0 契约增补，新字段全可选）：客户端已抽取的关键词
   * 数组——服务端只做字符集校验、不再抽取（防分隔字被二次切碎）；给定时
   * 优先于 `query`。故障抛错（`MemoryUnavailable` 等），绝不返回空 hits
   * 代替故障。
   */
  async searchMemory(productSpaceId: string, input: {
    /** 工具模式：服务端跑同一抽取引擎并计 hitCount。 */
    query?: string
    /** 预召回模式：客户端已抽取的关键词（服务端只做字符集校验）。 */
    keywords?: string[]
    layer?: MemoryEntryLayer
    scope?: 'global' | 'project' | 'history'
    projectId?: string
    sinceDays?: number
    limit?: number
    /**
     * P1-2：健康信号只对注入结果计——预召回（keywords 模式）恒传 false。
     * 契约当前 schema 无此键（strict 会剥/拒）——admin 加键前字段被剥，
     * 加键后即生效（契约「新字段全可选」；列为待 admin 一行）。
     */
    countHits?: boolean
    /** 本请求软时限（覆盖默认）；预召回用它把 800ms 截止压进传输层。 */
    timeoutMs?: number
  }): Promise<MemorySearchResponse> {
    // P1-2：契约 search schema 是 .strict()——countHits/timeoutMs 是客户端侧
    // 控制位，绝不能进请求体（未知键 → 400）。admin 加 countHits 键后由
    // 调用方显式携带（本客户端不代发，避免静默改变服务端行为）。
    const { countHits: _countHits, timeoutMs: _timeoutMs, ...wireBody } = input;
    void _countHits;
    const items = await this.request<MemorySearchHit[]>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/search`,
      body: wireBody,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    }, (json, status) => {
      const envelope = requireObjectBody(json, status);
      // 检索必须有 items 数组字段：畸形体绝不折叠成空列表（更不得先写缓存）。
      return requireArrayField(envelope, 'items', status) as MemorySearchHit[];
    });
    // 形状有效的成功响应才回写缓存（D8）。
    this.writeSwitchCache(true);
    return { items };
  }

  /** GET …/history — 提炼内容检索。 */
  async listHistory(productSpaceId: string, params?: MemoryListHistoryParams): Promise<MemoryHistoryListResponse> {
    const record = await this.request<{ body: Record<string, unknown>; digests: MemoryHistoryDigestDto[] }>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/history${encodeQuery({
        q: params?.q,
        sinceDays: params?.sinceDays,
        projectId: params?.projectId,
        cursor: params?.cursor,
        limit: params?.limit,
      })}`,
      timeoutMs: this.manageTimeout(),
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      // 列表必须有数组字段：畸形体绝不折叠成空列表。
      const digests = requireArrayField(body, 'digests', status);
      return { body, digests: digests as MemoryHistoryDigestDto[] };
    });
    return {
      digests: record.digests,
      cursor: typeof record.body.cursor === 'string' ? record.body.cursor : undefined,
      total: typeof record.body.total === 'number' ? record.body.total : undefined,
    };
  }

  /**
   * DELETE …/history/{id} — 移出检索范围（不可编辑；删允许）。关闭态允许的
   * 操作：关闭态同样会成功——成功不得把缓存翻成开（缓存绝不覆盖服务端裁决），
   * 故不回写缓存。
   */
  async trashHistoryItem(productSpaceId: string, digestId: string): Promise<void> {
    await this.request<unknown>({
      method: 'DELETE',
      path: `${this.prefix(productSpaceId)}/history/${encodeURIComponent(digestId)}`,
    });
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

  /** GET …/suppressions — `{items[]}`；`released=false` 列仍生效账本。 */
  async listSuppressions(productSpaceId: string, released?: boolean): Promise<MemorySuppressionDto[]> {
    return await this.request<{ items: MemorySuppressionDto[] }>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/suppressions${released !== undefined ? `?released=${released}` : ''}`,
      timeoutMs: this.manageTimeout(),
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      return { items: requireArrayField(body, 'items', status) as MemorySuppressionDto[] };
    }).then(body => body.items);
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

  /** POST …/forget — `{items}`；无匹配也写抑制。响应 `{items[], trashedCount}`。 */
  async forget(productSpaceId: string, items: string[]): Promise<MemoryForgetResponse> {
    return await this.request<MemoryForgetResponse>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/forget`,
      body: { items },
    });
  }

  /** POST …/organize/apply — 整理应用（来源守卫在服务端；cost 信封 costSource 必填）。 */
  async applyOrganize(productSpaceId: string, input: {
    merges: Array<{ keepId: string; mergeIds: string[]; mergedTitle?: string; mergedBody?: string }>
    archives: Array<{ id: string; reason?: string }>
    reminders?: Array<{ entryIds: string[]; kind: 'possible_duplicate' | 'possibly_stale'; note?: string }>
    /** D13 花费信封（复核收-3：调用方恒带 costSource）。 */
    cost?: MemoryCostEnvelope
  }): Promise<Record<string, unknown>> {
    const applied = await this.request<Record<string, unknown>>({
      method: 'POST',
      path: `${this.prefix(productSpaceId)}/organize/apply`,
      body: input,
    });
    this.writeSwitchCache(true);
    return applied;
  }

  /** GET …/organize/runs — `{items[]}`（run＋reminders，open 优先）。 */
  async listOrganizeRuns(productSpaceId: string): Promise<MemoryOrganizeRunDto[]> {
    return await this.request<{ items: MemoryOrganizeRunDto[] }>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/organize/runs`,
      timeoutMs: this.manageTimeout(),
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      return { items: requireArrayField(body, 'items', status) as MemoryOrganizeRunDto[] };
    }).then(body => body.items);
  }

  /** GET …/trash — 回收站。 */
  async listTrash(productSpaceId: string): Promise<MemoryEntryDto[]> {
    return await this.request<MemoryEntryDto[]>({
      method: 'GET',
      path: `${this.prefix(productSpaceId)}/trash`,
      timeoutMs: this.manageTimeout(),
    }, (json, status) => {
      const body = requireObjectBody(json, status);
      return requireArrayField(body, 'entries', status) as MemoryEntryDto[];
    });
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
