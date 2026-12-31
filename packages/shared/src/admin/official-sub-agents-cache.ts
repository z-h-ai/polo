/**
 * POO-611 — 官方子智能体清单的设备级缓存文件
 * （`~/.polo-ai/admin-official-sub-agents.json`）。
 *
 * 为什么是独立文件：清单与算力连接同源下发，但不进 `config.json`——
 * `config.json` 的变更会触发协调器重建（delegatePolicy 摘要比对），而清单
 * 变化必须**活读**（每回合现查，下一回合即生效、协调器不重建）。设备级：
 * 与登录态无关，登出不清理、不做按账号分文件（后台只有一个部署，清单对
 * 所有账号相同，不存在串号）；每次成功同步**整体覆盖**。
 *
 * 文件形状（③契约 G）：`{ schemaVersion: 1, syncedAt, agents: [...] }`，
 * 内容是下发的合法条目（线上形状六字段）。
 *
 * 纪律（先例 app-catalog-cache 的原子写 + library/store 的按 stat 新鲜度）：
 * - 原子写（temp+rename），权限 0o600；
 * - 读按（路径, mtimeMs, size）进程内缓存校验通过的结果——会话进行中被
 *   改写（mtime/size 变化）下一读即取盘上真相；
 * - 文件缺失 / 损坏 / schemaVersion 不符 → 读作空数组，**不抛**；
 * - 读写两侧共用 parser 的单条校验尺（`parseOfficialSubAgentEntry`）与跨条
 *   规则（`dedupeAndCapOfficialSubAgents`：id/归一键唯一、20 封顶——POO-610
 *   C4 审查移交②抽出的共用纯函数；C3 审查 R9 起写侧也过跨条规则）——写
 *   侧过滤保证盘上只有合法条目，读侧过滤兜外部改写的脏档；坏条丢弃，不抛
 *   不删。
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from '../config/paths.ts';
import { atomicWriteFileSync, safeJsonParse } from '../utils/files.ts';
import {
  dedupeAndCapOfficialSubAgents,
  parseOfficialSubAgentEntry,
  type OfficialSubAgentEntry,
} from './official-sub-agents.ts';

const CACHE_SCHEMA_VERSION = 1;

/** 磁盘文件形状（③契约 G）。 */
export interface OfficialSubAgentsCacheFile {
  schemaVersion: typeof CACHE_SCHEMA_VERSION;
  /** 本次同步落盘时刻（epoch ms）——诊断用途，不参与生效判定。 */
  syncedAt: number;
  agents: OfficialSubAgentEntry[];
}

/** 进程内快照：按（路径, mtimeMs, size）判新鲜——与 library/store 同一口径。 */
interface CacheSnapshot {
  path: string;
  mtimeMs: number;
  size: number;
  agents: OfficialSubAgentEntry[];
}

let snapshot: CacheSnapshot | null = null;

function cachePath(): string {
  const configDir = process.env.POLO_AI_CONFIG_DIR || CONFIG_DIR;
  return join(configDir, 'admin-official-sub-agents.json');
}

/** 便捷测试缝：断言落点与直改缓存文件用（不进 Admin facade）。 */
export function getOfficialSubAgentsCachePath(): string {
  return cachePath();
}

/**
 * 深副本（POO-610 C4 审查移交②：返回值与缓存对象**零共享**——数组、条目
 * 与 tools 嵌套都新建）。快照对象视为不可变，调用方拿到的是自己的副本，
 * 就地改写不污染缓存与盘上数据。
 */
function cloneAgents(agents: readonly OfficialSubAgentEntry[]): OfficialSubAgentEntry[] {
  return agents.map(entry => entry.tools.mode === 'all'
    ? { ...entry, tools: { mode: 'all' as const } }
    : { ...entry, tools: { mode: 'custom' as const, names: [...entry.tools.names] } });
}

/**
 * 直读磁盘并逐条校验，再过跨条规则（POO-610 C4 审查移交②：与下发解析
 * 共用 {@link dedupeAndCapOfficialSubAgents}——外部改写的脏档带重复 id/
 * 归一键同名/超 20 条时，读侧与解析侧折出**同一个**清单）。任何残缺（解析
 * 失败 / 版本不符 / agents 非数组 / 坏条）折叠为丢弃，永不抛。
 */
function readAgentsFromDisk(path: string): OfficialSubAgentEntry[] {
  let raw: unknown;
  try {
    raw = safeJsonParse(readFileSync(path, 'utf8'));
  } catch {
    return []; // 损坏（含 BOM 已剥仍解析失败）＝读作空，不抛
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== CACHE_SCHEMA_VERSION) return [];
  if (!Array.isArray(record.agents)) return [];
  const perEntryValid: OfficialSubAgentEntry[] = [];
  for (const entry of record.agents) {
    const parsed = parseOfficialSubAgentEntry(entry);
    if (parsed) perEntryValid.push(parsed);
  }
  return dedupeAndCapOfficialSubAgents(perEntryValid);
}

/**
 * 读缓存里的合法条目（无文件 / 损坏 / 版本不符 / 全坏 → 空数组）。
 * 返回**深副本**（数组与条目零共享缓存对象，见 {@link cloneAgents}）——
 * 调用方可就地改写返回值，不影响缓存与后续读。
 */
export function readOfficialSubAgentsCache(): OfficialSubAgentEntry[] {
  const path = cachePath();
  let stats;
  try {
    stats = statSync(path);
  } catch {
    snapshot = null; // 缺文件 → 空
    return [];
  }
  if (snapshot && snapshot.path === path && snapshot.mtimeMs === stats.mtimeMs && snapshot.size === stats.size) {
    return cloneAgents(snapshot.agents);
  }
  const agents = readAgentsFromDisk(path);
  // 校验通过的结果（含「文件在但全坏→空」）按 stat 戳进缓存；文件被改写
  // （mtime/size 变化）下一读即穿透到盘。
  snapshot = { path, mtimeMs: stats.mtimeMs, size: stats.size, agents };
  return cloneAgents(agents);
}

/**
 * 整体覆盖写（每次成功同步调用一次；空数组也是合法写入＝回落兜底态）。
 * 原子写 0o600；写成功后按写入后的 stat 刷进程内缓存（同毫秒同长度写入
 * 防旧值命中）；stat 失败只清缓存（下一读直读磁盘），不算写失败。
 */
export function writeOfficialSubAgentsCache(agents: readonly OfficialSubAgentEntry[]): void {
  // 写侧同尺过滤（POO-610 C3 审查 R9：与读侧同一把尺——单条校验**加**跨条
  // 规则，文件头「读写两侧共用」对写侧同样成立）：生产调用方传的是
  // parseOfficialSubAgents 输出（已过跨条规则），这里是防御——未来调用方
  // 绕过 parser 也不能把重复 id/归一键同名/超 20 条的脏档写上盘。
  const validated = dedupeAndCapOfficialSubAgents(agents.flatMap(entry => {
    const parsed = parseOfficialSubAgentEntry(entry);
    return parsed ? [parsed] : [];
  }));
  const file: OfficialSubAgentsCacheFile = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    syncedAt: Date.now(),
    agents: validated,
  };
  const path = cachePath();
  atomicWriteFileSync(path, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  try {
    const stats = statSync(path);
    snapshot = { path, mtimeMs: stats.mtimeMs, size: stats.size, agents: file.agents };
  } catch {
    snapshot = null;
  }
}

/** 测试缝：只清进程内快照（盘上文件不动），下读强制穿透到盘。 */
export function resetOfficialSubAgentsCacheForTests(): void {
  snapshot = null;
}
