/**
 * POO-260 U-C8 — 自动整理（D4，客户端低频后台例程）。
 *
 * admin 只提供「应用」端点（POST …/organize/apply，来源守卫在服务端）与记录
 * 存储（GET …/organize/runs）；本模块在客户端跑：回合终点触发、节流、有界
 * 样本、一次 mini 补全、严格解析、批量应用。M4 知情＝管理面整理记录区
 * （不弹窗、不进铃铛）——本模块不发任何用户面通知。
 *
 * 节流（D4，纯函数 `shouldRunOrganize` 承载，三条件全与）：
 * 1. 该空间 origin='system' 活动条目 <30 条 → 不跑；
 * 2. 距上次整理尝试 <24h → 不跑（每用户×空间 24h 内仅一次）；
 * 3. 触发臂：距上次 ≥20 条 system 新增，或距上次 ≥24h。
 * 节流状态落 `{CONFIG_DIR}/memory/organize-state.json`（按空间键），跨重启
 * 保持「24h 内仅一次」；状态在发起整理**之前**写入（尝试计数——失败等下一
 * 个 24h 窗口重试，绝不每回合热重试烧模型）。
 *
 * 样本有界（D4）：system 条目 ≤150（标题＋正文前 300 字）＋ user 条目 ≤100
 * （仅标题）。输出 merges/archives/reminders；merges 必须带非空
 * mergedTitle/mergedBody（admin schema min(1)），id 不在样本集内/非 UUID 的
 * 产出剔除（严格解析，绝不把幻觉 id 发给服务端——服务端来源守卫是第二道）。
 * 整理花费落内部记录（cost 或 costSource:'unavailable' 必居其一，D13）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from '@polo-ai/shared/config/paths';
import type { MemoryAdminClient, MemoryEntryDto } from '@polo-ai/shared/admin/memory-admin-client';
import {
  MEMORY_ORGANIZE_BODY_PREVIEW_CHARS,
  MEMORY_ORGANIZE_MIN_INTERVAL_MS,
  MEMORY_ORGANIZE_MIN_SYSTEM_ENTRIES,
  MEMORY_ORGANIZE_NEW_ENTRIES_TRIGGER,
  MEMORY_ORGANIZE_SAMPLE_SYSTEM_MAX,
  MEMORY_ORGANIZE_SAMPLE_USER_MAX,
} from '@polo-ai/shared/memory/limits';
import { withMemoryLogCost, type MemoryLogEntry, type MemoryLogSpaceKey } from './internal-log';

// ── 节流判定（纯函数，Proof 直接断言）────────────────────────────────────

/** 节流判定输入（调用方取数：条目计数＋上次尝试状态）。 */
export interface OrganizeScheduleInput {
  /** 该空间 origin='system' 且 status='active' 的条目数。 */
  systemActiveEntries: number
  /** 距上次整理尝试的毫秒数（无记录＝Infinity）。 */
  msSinceLastAttempt: number
  /** 距上次整理尝试新增的 system 条目数（无记录＝按新增无限大对待）。 */
  newSystemEntriesSinceLastAttempt: number
}

/**
 * D4 节流三条件（全与）：≥30 条；距上次 ≥24h（24h 内仅一次）；新增 ≥20 或
 * 距上次 ≥24h。24h 臂与节流顶同值——新增臂只能在过了 24h 顶之后生效。
 */
export function shouldRunOrganize(input: OrganizeScheduleInput): boolean {
  if (input.systemActiveEntries < MEMORY_ORGANIZE_MIN_SYSTEM_ENTRIES) return false;
  if (input.msSinceLastAttempt < MEMORY_ORGANIZE_MIN_INTERVAL_MS) return false;
  return input.newSystemEntriesSinceLastAttempt >= MEMORY_ORGANIZE_NEW_ENTRIES_TRIGGER
    || input.msSinceLastAttempt >= MEMORY_ORGANIZE_MIN_INTERVAL_MS;
}

// ── 严格解析（导出供 Proof）──────────────────────────────────────────────

export type MemoryOrganizeReminderKind = 'possible_duplicate' | 'possibly_stale';

export interface OrganizeOutput {
  merges: Array<{ keepId: string; mergeIds: string[]; mergedTitle: string; mergedBody: string }>
  archives: Array<{ id: string; reason?: string }>
  reminders: Array<{ entryIds: string[]; kind: MemoryOrganizeReminderKind; note: string }>
}

export interface StrictOrganizeParseResult {
  output: OrganizeOutput
  /** 被剔除的产出条数（幻觉 id / 非法类目 / 空标题正文 / 空提醒备注）。 */
  rejected: number
  parseOk: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REMINDER_KINDS: ReadonlySet<string> = new Set(['possible_duplicate', 'possibly_stale']);
/** 提醒备注缺省文案（模型省略 note 时按 kind 合成——admin schema note min(1)）。 */
const REMINDER_DEFAULT_NOTES: Record<MemoryOrganizeReminderKind, string> = {
  possible_duplicate: '疑似重复条目，请确认是否合并',
  possibly_stale: '疑似过时条目，请确认是否仍然准确',
};

/** 样本集内且形如 UUID 的 id 才可能被服务端接受（守卫不外泄形状细节）。 */
function isSampledUuid(id: unknown, sampled: ReadonlySet<string>): id is string {
  return typeof id === 'string' && UUID_PATTERN.test(id) && sampled.has(id);
}

/**
 * 严格解析整理产出（U-C8 Proof）：形状不对＝parseOk:false（本轮放弃）；
 * 产出里引用不在样本集内的 id、非 UUID、merges 缺标题/正文、reminders 空
 * 备注的条目剔除（备注缺省按 kind 合成，不丢「只提醒」通道）。
 * 批 3 复查 P1-8：reminders 的合法 id 集＝system ∪ user 样本——「亲述只
 * 提醒不改」的提醒正是指向亲述条目的通道（此前只认 system 样本，指向亲述
 * 条目的提醒全被剔除，M4/MEM-15 不可达）；merges/archives 仍限 system。
 */
export function parseOrganizeOutput(
  raw: string,
  sampledSystemIds: ReadonlySet<string>,
  sampledUserIds: ReadonlySet<string> = new Set(),
): StrictOrganizeParseResult {
  const empty: StrictOrganizeParseResult = {
    output: { merges: [], archives: [], reminders: [] },
    rejected: 0,
    parseOk: false,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
  } catch {
    return empty;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  const record = parsed as { merges?: unknown; archives?: unknown; reminders?: unknown };
  const output: OrganizeOutput = { merges: [], archives: [], reminders: [] };
  let rejected = 0;
  for (const merge of Array.isArray(record.merges) ? record.merges : []) {
    const item = merge as { keepId?: unknown; mergeIds?: unknown; mergedTitle?: unknown; mergedBody?: unknown };
    const mergeIds = Array.isArray(item.mergeIds) ? item.mergeIds.filter(id => isSampledUuid(id, sampledSystemIds)) : [];
    if (!isSampledUuid(item.keepId, sampledSystemIds)
      || mergeIds.length === 0
      || typeof item.mergedTitle !== 'string' || item.mergedTitle.trim().length === 0
      || typeof item.mergedBody !== 'string' || item.mergedBody.trim().length === 0) {
      rejected++;
      continue;
    }
    output.merges.push({ keepId: item.keepId, mergeIds, mergedTitle: item.mergedTitle.trim(), mergedBody: item.mergedBody.trim() });
  }
  for (const archive of Array.isArray(record.archives) ? record.archives : []) {
    const item = archive as { id?: unknown; reason?: unknown };
    if (!isSampledUuid(item.id, sampledSystemIds)) {
      rejected++;
      continue;
    }
    output.archives.push({
      id: item.id,
      ...(typeof item.reason === 'string' && item.reason.trim().length > 0 ? { reason: item.reason.trim().slice(0, 500) } : {}),
    });
  }
  for (const reminder of Array.isArray(record.reminders) ? record.reminders : []) {
    const item = reminder as { entryIds?: unknown; kind?: unknown; note?: unknown };
    const entryIds = Array.isArray(item.entryIds)
      ? item.entryIds.filter(id => isSampledUuid(id, sampledSystemIds) || isSampledUuid(id, sampledUserIds))
      : [];
    if (entryIds.length === 0 || typeof item.kind !== 'string' || !REMINDER_KINDS.has(item.kind)) {
      rejected++;
      continue;
    }
    const kind = item.kind as MemoryOrganizeReminderKind;
    const note = typeof item.note === 'string' && item.note.trim().length > 0
      ? item.note.trim().slice(0, 500)
      : REMINDER_DEFAULT_NOTES[kind];
    output.reminders.push({ entryIds, kind, note });
  }
  return { output, rejected, parseOk: true };
}

// ── 提示词（M4 边界写死：user 亲述只提醒不擅改）──────────────────────────

export interface OrganizeSampleEntry {
  id: string
  origin: string
  category?: string
  title?: string | null
  body: string
}

function buildOrganizePrompt(input: { system: OrganizeSampleEntry[]; user: OrganizeSampleEntry[] }): string {
  const systemLines = input.system.map(entry =>
    `- id=${entry.id} [${entry.category ?? 'entry'}] ${entry.title ?? ''}：${entry.body.slice(0, MEMORY_ORGANIZE_BODY_PREVIEW_CHARS)}`,
  );
  const userLines = input.user.map(entry =>
    `- id=${entry.id} ${entry.title ?? ''}`,
  );
  return [
    '你是 Polo 的记忆整理器。下面是 Polo 自己沉淀的记忆条目样本，请提出整理方案。',
    '',
    '【最高优先级约束】只对 origin=system 的条目提出 merges/archives；用户亲口让记的内容（【用户亲述条目】）只提醒、绝不合并或归档——那不是你擅改的对象。',
    'merges：把重复/高度相似的几条合并成一条（keepId 保留谁，mergeIds 并入谁），必须给出合并后的 mergedTitle 与 mergedBody。',
    'archives：归档过时的条目（可从归档恢复），给出 reason。',
    'reminders：拿不准的只登记提醒（kind=possible_duplicate 疑似重复 / possibly_stale 疑似过时），尤其用于用户亲述的条目。',
    '没有值得整理的就输出空数组，不要为了整理而整理。',
    '',
    '只输出一个 JSON 对象，不要用代码块包裹。形状：',
    '{"merges":[{"keepId":"…","mergeIds":["…"],"mergedTitle":"≤200字","mergedBody":"≤2000字"}],"archives":[{"id":"…","reason":"≤500字"}],"reminders":[{"entryIds":["…"],"kind":"possible_duplicate|possibly_stale","note":"≤500字"}]}',
    '',
    `【Polo 沉淀的条目（可整理对象，${input.system.length} 条）】`,
    ...systemLines,
    ...(input.user.length > 0
      ? ['', `【用户亲述条目（只提醒，不合并不归档，${input.user.length} 条）】`, ...userLines]
      : []),
  ].join('\n');
}

// ── 节流状态（{CONFIG_DIR}/memory/organize-state.json；测试可注入）───────

export interface OrganizeStateRecord {
  /** 上次整理尝试的时刻（ms）。 */
  lastAttemptAtMs: number
  /** 尝试时看到的 system 活动条目数（新增臂的分母）。 */
  lastAttemptSystemCount: number
}

export interface OrganizeStateMap {
  [spaceKey: string]: OrganizeStateRecord
}

const STATE_VERSION = 1;

function organizeStatePath(dir?: string): string {
  return join(dir ?? join(CONFIG_DIR, 'memory'), 'organize-state.json');
}

function stateKeyOf(spaceKey: MemoryLogSpaceKey): string {
  // 批 3 复查 P2-d：节流键＝每用户×空间（样本全空间；带 projectId 会让
  // N 个项目会话每 24h 各跑一次）。
  return [spaceKey.accountId, spaceKey.productSpaceId].join(':');
}

function readOrganizeState(dir?: string): OrganizeStateMap {
  const path = organizeStatePath(dir);
  try {
    if (!existsSync(path)) return {};
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { v?: number; spaces?: OrganizeStateMap };
    if (raw.v !== STATE_VERSION || !raw.spaces || typeof raw.spaces !== 'object') return {};
    return raw.spaces;
  } catch {
    return {};
  }
}

function writeOrganizeState(spaces: OrganizeStateMap, dir?: string): void {
  const dirPath = dir ?? join(CONFIG_DIR, 'memory');
  const path = organizeStatePath(dir);
  try {
    mkdirSync(dirPath, { recursive: true });
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ v: STATE_VERSION, spaces }, null, 2)}\n`, 'utf8');
    renameSync(temp, path);
  } catch {
    // 状态写失败＝节流退化（重启后可能提前一个窗口重试），不阻塞整理。
  }
}

/** 测试用：清空状态文件（隔离测试每用例前重置）。 */
export function resetOrganizeStateForTests(dir?: string): void {
  try {
    writeOrganizeState({}, dir);
  } catch {
    // 忽略。
  }
}

// ── Host 接缝（SessionManager 装配；测试注入假实现）──────────────────────

export interface MemoryOrganizerHost {
  now(): number
  /** 每次自取新鉴权客户端；null＝未登录/不可用（静默跳过）。 */
  resolveClient(spaceKey: MemoryLogSpaceKey): Promise<MemoryAdminClient | null>
  /** 单次 mini 补全（purpose 'memory-organize'；usage/cost 由调用方捕获）。 */
  runCompletion(input: {
    prompt: string
    billingScope?: { accountId: string; productSpaceId: string }
  }): Promise<{ text: string; cost?: number; usage?: Record<string, number>; model?: string; pricingEstimated?: boolean }>
  appendLog(entry: MemoryLogEntry): void
  /** 状态目录（测试注入；缺省 {CONFIG_DIR}/memory）。 */
  stateDir?: string
}

export class MemoryOrganizer {
  private readonly host: MemoryOrganizerHost;
  private readonly inFlightSpaces = new Set<string>();

  constructor(host: MemoryOrganizerHost) {
    this.host = host;
  }

  /** 测试观察面。 */
  get inFlightCount(): number {
    return this.inFlightSpaces.size;
  }

  /**
   * 回合终点触发（fire-and-forget；同一空间同时最多一个在飞）。静默：任何
   * 失败只落内部记录，绝不反噬回合收尾、绝不发用户面通知（M4）。
   */
  noteTurn(spaceKey: MemoryLogSpaceKey): void {
    const key = stateKeyOf(spaceKey);
    if (this.inFlightSpaces.has(key)) return;
    this.inFlightSpaces.add(key);
    void this.maybeRun(spaceKey, key).catch(() => {
      // 静默：maybeRun 内部已记日志；这里兜住任何意外。
    }).finally(() => {
      this.inFlightSpaces.delete(key);
    });
  }

  private async maybeRun(spaceKey: MemoryLogSpaceKey, key: string): Promise<void> {
    const startedAt = this.host.now();
    let client: MemoryAdminClient | null;
    try {
      client = await this.host.resolveClient(spaceKey);
    } catch {
      client = null;
    }
    if (!client) return;
    try {
      await this.runScheduled(spaceKey, key, client, startedAt);
    } catch (error) {
      this.host.appendLog({
        v: 1,
        ts: this.host.now(),
        kind: 'organize',
        spaceKey,
        outcome: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runScheduled(
    spaceKey: MemoryLogSpaceKey,
    key: string,
    client: MemoryAdminClient,
    startedAt: number,
  ): Promise<void> {
    // 批 3 复查 P2-c：先读状态文件做时间判定——冷却窗内（<24h）直接返回，
    // 零 admin 请求（此前每回合先拉 1-2 页×100 列表才判定）。无状态记录
    // （首次）才需要取数。
    const state = readOrganizeState(this.host.stateDir);
    const previous = state[key];
    if (previous && this.host.now() - previous.lastAttemptAtMs < MEMORY_ORGANIZE_MIN_INTERVAL_MS) {
      return;
    }
    // 计数：system 活动条目数（分页取到 ≥下限即停）＋全量 id 集（样本与判定共用）。
    const systemEntries = await this.collectEntries(client, spaceKey, 'system', MEMORY_ORGANIZE_SAMPLE_SYSTEM_MAX + MEMORY_ORGANIZE_MIN_SYSTEM_ENTRIES);
    const systemCount = systemEntries.length;
    const msSinceLastAttempt = previous ? Math.max(0, this.host.now() - previous.lastAttemptAtMs) : Number.POSITIVE_INFINITY;
    const newEntries = previous ? Math.max(0, systemCount - previous.lastAttemptSystemCount) : Number.POSITIVE_INFINITY;
    if (!shouldRunOrganize({
      systemActiveEntries: systemCount,
      msSinceLastAttempt,
      newSystemEntriesSinceLastAttempt: newEntries,
    })) return;

    // 节流状态先写（尝试计数：失败等下一窗口，绝不热重试）。
    state[key] = { lastAttemptAtMs: this.host.now(), lastAttemptSystemCount: systemCount };
    writeOrganizeState(state, this.host.stateDir);

    // 有界样本：system ≤150（标题＋正文前 300 字）、user ≤100（仅标题）。
    const userEntries = await this.collectEntries(client, spaceKey, 'user', MEMORY_ORGANIZE_SAMPLE_USER_MAX);
    const system = systemEntries.slice(0, MEMORY_ORGANIZE_SAMPLE_SYSTEM_MAX).map(entry => ({
      id: entry.id,
      origin: entry.origin,
      ...(entry.category ? { category: entry.category } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      body: entry.body,
    }));
    const user = userEntries.slice(0, MEMORY_ORGANIZE_SAMPLE_USER_MAX).map(entry => ({
      id: entry.id,
      origin: entry.origin,
      ...(entry.title ? { title: entry.title } : {}),
      body: '',
    }));

    // 一次 mini 补全 → 严格解析 → 应用。
    const completion = await this.host.runCompletion({
      prompt: buildOrganizePrompt({ system, user }),
      billingScope: { accountId: spaceKey.accountId, productSpaceId: spaceKey.productSpaceId },
    });
    const sampledIds = new Set(system.map(entry => entry.id));
    // P1-8：user 样本 id 集单独传（reminders 合法集＝system ∪ user）。
    const sampledUserIds = new Set(user.map(entry => entry.id));
    const parsed = parseOrganizeOutput(completion.text, sampledIds, sampledUserIds);
    for (let i = 0; i < parsed.rejected; i++) {
      this.host.appendLog({
        v: 1,
        ts: this.host.now(),
        kind: 'organize',
        spaceKey,
        outcome: 'rejected',
      });
    }
    const { output } = parsed;
    if (!parsed.parseOk) {
      this.host.appendLog({
        v: 1,
        ts: this.host.now(),
        kind: 'organize',
        spaceKey,
        outcome: 'error',
        error: 'organize parse failed',
      });
      return;
    }
    if (output.merges.length === 0 && output.archives.length === 0 && output.reminders.length === 0) {
      this.host.appendLog(withMemoryLogCost({
        v: 1,
        ts: this.host.now(),
        kind: 'organize',
        spaceKey,
        outcome: 'no_actions',
        elapsedMs: this.host.now() - startedAt,
        ...(completion.usage ? { usage: completion.usage } : {}),
        ...(completion.cost !== undefined ? { cost: completion.cost, pricingEstimated: completion.pricingEstimated ?? true } : {}),
      }));
      return;
    }
    await client.applyOrganize(spaceKey.productSpaceId, {
      merges: output.merges,
      archives: output.archives,
      ...(output.reminders.length > 0 ? { reminders: output.reminders } : {}),
      // D13 花费不变量：cost 信封恒带（costSource 必填——有有限 cost 即
      // computed，否则显式 unavailable，绝不缺字段）。
      cost: {
        ...(completion.model ? { model: completion.model } : {}),
        ...(completion.usage ? { usage: completion.usage } : {}),
        ...(typeof completion.cost === 'number' && Number.isFinite(completion.cost)
          ? { cost: completion.cost, pricingEstimated: completion.pricingEstimated ?? true }
          : { cost: null }),
        costSource: typeof completion.cost === 'number' && Number.isFinite(completion.cost) ? 'computed' as const : 'unavailable' as const,
      },
    });
    this.host.appendLog(withMemoryLogCost({
      v: 1,
      ts: this.host.now(),
      kind: 'organize',
      spaceKey,
      outcome: 'ok',
      elapsedMs: this.host.now() - startedAt,
      ids: [
        ...output.merges.map(merge => merge.keepId),
        ...output.archives.map(archive => archive.id),
      ],
      ...(completion.usage ? { usage: completion.usage } : {}),
      ...(completion.cost !== undefined ? { cost: completion.cost, pricingEstimated: completion.pricingEstimated ?? true } : {}),
    }));
  }

  /** 分页收集某 origin 的活动条目（listEntries 上限 100/页；取到目标数或末页）。 */
  private async collectEntries(
    client: MemoryAdminClient,
    spaceKey: MemoryLogSpaceKey,
    origin: 'system' | 'user',
    target: number,
  ): Promise<MemoryEntryDto[]> {
    const collected: MemoryEntryDto[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10 && collected.length < target; page++) {
      const list = await client.listEntries(spaceKey.productSpaceId, {
        status: 'active',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      for (const entry of list.items) {
        if (entry.origin === origin) collected.push(entry);
        if (collected.length >= target) break;
      }
      if (!list.nextCursor) break;
      cursor = list.nextCursor;
    }
    return collected;
  }
}
