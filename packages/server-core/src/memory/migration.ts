/**
 * POO-260 U-C10 — 旧偏好迁移三步（D10，执行者＝客户端后台任务）。
 *
 * 时机：升级后该账号在本设备「首次记事流程」的起始步——接在提取排水前
 * （SessionManager 的提取 host.getClient 先 await 本模块，再建提取客户端；
 * 先迁移后提取，与首条「已记住」行同回合）。每步幂等（sourceKey 唯一约束
 * ＋服务端 unchanged 幂等 / 抑制重登记幂等），失败可重试（下一触发点重来，
 * 未完成的步骤如实重跑），全部写内部记录 kind 'migration'。
 *
 * 三步（D10 表；顺序仅为审计可读，互不依赖）：
 * 1. notesByContext[当前 context] → 本空间全局层（origin/sourceKind=
 *    'migration'，幂等键 migration:note:<原 id>；分类 preference——备注本质
 *    是「对 Polo 交代自己」）。成功后**清空该 context**（MEM-38；仅当前账号
 *    context——其他账号的原样不动，待其自己登录时迁）。
 * 2. 设备级 prefs.notes → **个人空间**全局层（幂等键 migration:notes:<行序>；
 *    按空行/行边界切分，每段 ≤2000，单段超限按句界**切分不截断**用户手写
 *    内容）。本机字段**保留冻结**（停读停写在 preferences 注入面——未登录
 *    窗口照旧，MEM-41）。个人空间不可得（快照缺失）→ 本步等待下次触发。
 * 3. insightDismissed[当前 context] → 抑制账本（exact_fingerprint，指纹＝
 *    原 id；displayText 固定占位——首识条目 id 即内容指纹，沉淀候选重算同
 *    一指纹命中即丢弃，「删掉不补」语义保留）。本机保留冻结。
 *
 * 红线：迁移源数据在本机（原文不出本机的反面同样成立——迁移只把**备注
 * 本体**送云端，不含会话原文）。时间戳约束：batch wire 契约（strict）不带
 * createdAt/updatedAt——原 updatedAt 无法随行落库，落内部记录（ids＋ts）
 * 供追溯（Plan D10「保留原 updatedAt」的 wire 不可达点，已备案）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from '@polo-ai/shared/config/paths';
import { getDismissedInsightIds, getUserNoteEntries, loadPreferences, updatePreferences } from '@polo-ai/shared/config';
import type { MemoryAdminClient } from '@polo-ai/shared/admin/memory-admin-client';
import { MEMORY_BATCH_MAX_ITEMS, MEMORY_ENTRY_BODY_MAX_CHARS } from '@polo-ai/shared/memory/limits';
import { truncateAtSentence } from './extractor';
import type { MemoryLogEntry, MemoryLogSpaceKey } from './internal-log';

export interface MemoryMigrationHost {
  now(): number
  /** 每次自取新鉴权客户端；null＝未登录（迁移整体等待，不动本机数据）。 */
  resolveClient(scope: { accountId: string; productSpaceId: string }): Promise<MemoryAdminClient | null>
  /** 个人空间 id（verified 快照的 personalProductSpaceId；null＝本步等待）。 */
  resolvePersonalSpaceId(accountId: string): string | null
  appendLog(entry: MemoryLogEntry): void
  /** 状态目录（测试注入；缺省 {CONFIG_DIR}/memory）。 */
  stateDir?: string
}

export interface MemoryMigrationSources {
  /** 当前账号的 contextKey（createProductSpaceContextKey 产物）。 */
  contextKey: string
  /** 该 context 的按空间备注（仅当前账号 context 由装配处保证；updatedAt＝
   * 原时间戳——batch wire 契约不带时间戳，入内部记录供追溯）。 */
  listContextNotes(): Array<{ id: string; text: string; updatedAt?: number }>
  /** 清空该 context 的 notesByContext（MEM-38：管理面成为唯一查看处）。 */
  clearContextNotes(): void
  /** 设备级自由文本备注（prefs.notes）。 */
  readDeviceNotes(): string | undefined
  /** 该 context 的首识删账本 id（内容指纹）。 */
  listDismissedIds(): string[]
}

/**
 * 生产源适配器（shared preferences 本机存储；isolated 测试注入假源，不走此）。
 * 仅迁当前账号 context——装配处传的是当前 trusted scope 的 contextKey。
 */
export function buildMemoryMigrationSources(contextKey: string): MemoryMigrationSources {
  return {
    contextKey,
    listContextNotes: () => getUserNoteEntries(contextKey).map(note => ({ id: note.id, text: note.text, updatedAt: note.updatedAt })),
    clearContextNotes: () => {
      updatePreferences({ notesByContext: { [contextKey]: [] } });
    },
    readDeviceNotes: () => loadPreferences().notes,
    listDismissedIds: () => getDismissedInsightIds(contextKey),
  };
}

export interface MemoryMigrationOutcome {
  ran: boolean
  /** 三步各自处理条数（重试时只跑未完成步；已完成步返回 0）。 */
  migratedNotes?: number
  migratedDeviceNoteSegments?: number
  migratedSuppressions?: number
  completed?: boolean
}

// ── 状态（{CONFIG_DIR}/memory/migration-state.json；幂等由 sourceKey 兜底）──

interface MigrationStateRecord {
  contextNotesDone: boolean
  deviceNotesDone: boolean
  dismissedDone: boolean
}

interface MigrationStateMap {
  [contextKey: string]: MigrationStateRecord
}

const STATE_VERSION = 1;

function migrationStatePath(dir?: string): string {
  return join(dir ?? join(CONFIG_DIR, 'memory'), 'migration-state.json');
}

function readMigrationState(dir?: string): MigrationStateMap {
  try {
    const path = migrationStatePath(dir);
    if (!existsSync(path)) return {};
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { v?: number; contexts?: MigrationStateMap };
    if (raw.v !== STATE_VERSION || !raw.contexts) return {};
    return raw.contexts;
  } catch {
    return {};
  }
}

function writeMigrationState(contexts: MigrationStateMap, dir?: string): void {
  try {
    const dirPath = dir ?? join(CONFIG_DIR, 'memory');
    mkdirSync(dirPath, { recursive: true });
    const path = migrationStatePath(dir);
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ v: STATE_VERSION, contexts }, null, 2)}\n`, 'utf8');
    renameSync(temp, path);
  } catch {
    // 状态写失败＝下次重跑全部步骤（幂等由 sourceKey 兜底），不阻塞迁移。
  }
}

/** 测试用：清空状态文件。 */
export function resetMigrationStateForTests(dir?: string): void {
  try {
    writeMigrationState({}, dir);
  } catch {
    // 忽略。
  }
}

// ── 切分（不截断用户手写内容）────────────────────────────────────────────

/** 迁移备注单段上限（正文上限；超限句界切分为多条，不截断）。 */
const MIGRATION_SEGMENT_MAX_CHARS = MEMORY_ENTRY_BODY_MAX_CHARS;

/**
 * 设备级备注切分：按空行/行边界切分（任意换行都是边界），非空行各成一段；
 * 单段超 2000 按句界切分为多条（不截断——用户手写内容一字不少地上云）。
 * 切分对同一输入确定性（幂等键 migration:notes:<序号> 依赖此性质）。
 */
export function splitDeviceNotesForMigration(text: string): string[] {
  const segments: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let remaining = line;
    while (remaining.length > 0) {
      if (remaining.length <= MIGRATION_SEGMENT_MAX_CHARS) {
        segments.push(remaining);
        break;
      }
      const { text: head } = truncateAtSentence(remaining, MIGRATION_SEGMENT_MAX_CHARS);
      // 无句读/句界太靠前 → 硬切兜底（truncateAtSentence 的 max 处）；
      // 进度守卫：head 空串（极端）时按上限硬切，绝不死循环。
      const take = head.length > 0 ? head.length : MIGRATION_SEGMENT_MAX_CHARS;
      segments.push(remaining.slice(0, take).trimEnd());
      remaining = remaining.slice(take).trimStart();
    }
  }
  return segments;
}

// ── 批量块（契约 MEMORY_BATCH_MAX_ITEMS）────────────────────────────────

function chunkForBatch<T>(items: T[], size = MEMORY_BATCH_MAX_ITEMS): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** 批量应用（幂等键驱动的写入；失败原样抛——调用方记日志等重试）。 */
async function batchApplyMigrationItems(
  client: MemoryAdminClient,
  productSpaceId: string,
  items: Array<Record<string, unknown>>,
): Promise<number> {
  let applied = 0;
  for (const chunk of chunkForBatch(items)) {
    const response = await client.batchApplyEntries(productSpaceId, {
      items: chunk,
      sourceKeyPrefix: 'migration',
      cost: { cost: null, costSource: 'unavailable' },
    });
    applied += response.created.length + response.updated.length + response.unchanged.length;
  }
  return applied;
}

// ── 主流程 ───────────────────────────────────────────────────────────────

/**
 * 跑未完成的迁移步骤（幂等；已完成步骤跳过）。未登录（resolveClient null）
 * → 整体等待（ran:false，本机数据不动，MEM-41）。
 */
export async function runMigrationIfNeeded(input: {
  host: MemoryMigrationHost
  sources: MemoryMigrationSources
  /** 当前空间（步 1 的目标空间＝当前空间全局层）。 */
  spaceKey: MemoryLogSpaceKey
}): Promise<MemoryMigrationOutcome> {
  const { host, sources, spaceKey } = input;
  const accountId = spaceKey.accountId;
  const state = readMigrationState(host.stateDir);
  const record = state[sources.contextKey] ?? { contextNotesDone: false, deviceNotesDone: false, dismissedDone: false };
  // 批 3 终轮 P2-j：本地扫描前置——步 1 无事（notes 空）且步 2/3 已 done 时，
  // 不 resolveClient（每排水轮省一次登录态解析）、不动 preferences.json
  // （此前每次都调 clearContextNotes 写盘一次）。
  const localNotes = sources.listContextNotes().filter(note => note.text.trim().length > 0);
  const allDoneAndNothingToScan = record.contextNotesDone
    && record.deviceNotesDone
    && record.dismissedDone
    && localNotes.length === 0;
  if (allDoneAndNothingToScan) {
    return { ran: false, completed: true };
  }
  const client = await host.resolveClient({ accountId, productSpaceId: spaceKey.productSpaceId });
  if (!client) {
    return { ran: false };
  }

  const outcome: MemoryMigrationOutcome = { ran: true };

  // ── 步 1：按空间备注 → 本空间全局层 ────────────────────────────────────
  // 批 3 复查 P1-9：每次重扫本地 notesByContext（空才跳过）——不再被
  // contextNotesDone 关闭。冻结期引擎若漏写了 notesByContext（旧版本孤儿），
  // 下次触发照样收走；幂等键 migration:note:<id> 保证重放不重复。
  {
    try {
      const notes = localNotes;
      if (notes.length > 0) {
        const items = notes.map(note => ({
          layer: 'global',
          category: 'preference',
          title: truncateAtSentence(note.text.trim().split('\n')[0] ?? note.text.trim(), 200).text,
          body: note.text,
          origin: 'migration',
          sourceKind: 'migration',
          sourceKey: `migration:note:${note.id}`,
        }));
        outcome.migratedNotes = await batchApplyMigrationItems(client, spaceKey.productSpaceId, items);
        // 清空前把原 updatedAt 记入内部记录（wire 契约不带时间戳——ids 形如
        // `<id>@<原 updatedAt 毫秒>`，追溯可回）。
        host.appendLog({
          v: 1, ts: host.now(), kind: 'migration', spaceKey,
          outcome: 'ok', ids: notes.map(note => `${note.id}@${note.updatedAt ?? 0}`),
        });
      }
      // 写入成功（含空清单）→ 清空本 context（MEM-38）；其他账号 context 原样。
      // 终轮 P2-j：本地无备注且已完成过 → 不再写 preferences.json（每排水轮
      // 空写一次盘已省）。
      if (notes.length > 0 || !record.contextNotesDone) {
        sources.clearContextNotes();
      }
      record.contextNotesDone = true;
    } catch (error) {
      host.appendLog({
        v: 1, ts: host.now(), kind: 'migration', spaceKey,
        outcome: 'error', error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ── 步 2：设备级自由文本备注 → 个人空间全局层 ──────────────────────────
  // 批 3 复查 P2-b：步 1 失败不再饿死本步（三步互不依赖，各自独立判定）。
  // 批 3 复查 P2-a：个人空间**独立 resolve 客户端**——开关缓存键绑定在客户端
  // 构造空间上，复用当前空间客户端打个人空间会互写污染（个人空间关把当前
  // 空间写成关／成功时伪写成开）。
  if (!record.deviceNotesDone) {
    const personalSpaceId = host.resolvePersonalSpaceId(accountId);
    const deviceNotes = sources.readDeviceNotes();
    if (personalSpaceId && typeof deviceNotes === 'string' && deviceNotes.trim().length > 0) {
      try {
        const personalClient = await host.resolveClient({ accountId, productSpaceId: personalSpaceId });
        if (!personalClient) {
          // 个人空间客户端不可得（登录态收窄等）→ 本步等待，不阻塞步 3。
          host.appendLog({
            v: 1, ts: host.now(), kind: 'migration', spaceKey,
            outcome: 'error', error: 'personal space client unavailable',
          });
        } else {
          const segments = splitDeviceNotesForMigration(deviceNotes);
          const items = segments.map((segment, index) => ({
            layer: 'global',
            category: 'preference',
            title: truncateAtSentence(segment.split('\n')[0] ?? segment, 200).text,
            body: segment,
            origin: 'migration',
            sourceKind: 'migration',
            sourceKey: `migration:notes:${index}`,
          }));
          outcome.migratedDeviceNoteSegments = await batchApplyMigrationItems(personalClient, personalSpaceId, items);
          // 本机字段保留冻结（不清空——未登录窗口照旧；冻结在注入/写面）。
          record.deviceNotesDone = true;
          host.appendLog({
            v: 1, ts: host.now(), kind: 'migration',
            spaceKey: { accountId, productSpaceId: personalSpaceId },
            outcome: 'ok',
          });
        }
      } catch (error) {
        // 步 2 失败标 failed 记录，但不阻塞步 3（P2-b）。
        host.appendLog({
          v: 1, ts: host.now(), kind: 'migration', spaceKey,
          outcome: 'error', error: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (personalSpaceId && (typeof deviceNotes !== 'string' || deviceNotes.trim().length === 0)) {
      // 无设备级备注（或纯空白）→ 本步无事可做，直接标记完成。
      record.deviceNotesDone = true;
    }
    // personalSpaceId 不可得 → 本步等待（不标记不失败），下次触发重试。
  }

  // ── 步 3：首识删账本 → 抑制账本（exact_fingerprint）───────────────────
  // 批 3 复查 P2-b：步 1/2 持续失败不得饿死本步（抑制账本独立推进）。
  if (!record.dismissedDone) {
    try {
      const dismissedIds = sources.listDismissedIds();
      for (const fingerprint of dismissedIds) {
        // 同指纹重登记幂等返回既有行（不 409）——重放安全。
        await client.addSuppression(spaceKey.productSpaceId, {
          matchKind: 'exact_fingerprint',
          fingerprint,
          displayText: '（已删除的首识条目）',
        });
      }
      record.dismissedDone = true;
      outcome.migratedSuppressions = dismissedIds.length;
      host.appendLog({
        v: 1, ts: host.now(), kind: 'migration', spaceKey,
        outcome: 'ok', ids: dismissedIds,
      });
    } catch (error) {
      host.appendLog({
        v: 1, ts: host.now(), kind: 'migration', spaceKey,
        outcome: 'error', error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 批 3 复查 P2-b：状态恒写——每步的 done 标志各自如实（失败的步保持未
  // done，下次触发只重试未完成步）。
  state[sources.contextKey] = record;
  writeMigrationState(state, host.stateDir);
  outcome.completed = record.contextNotesDone && record.deviceNotesDone && record.dismissedDone;
  return outcome;
}
