/**
 * POO-611 — 生效官方子智能体清单（官方清单客户端链路的读取面）。
 *
 * 三个导出：
 * - {@link listEffectiveOfficialSubAgents}：缓存里有合法条目 → 转定义形状
 *   返回（顺序同下发）；否则 → `BUILTIN_SUB_AGENTS` 兜底两条。**活读**：
 *   每次调用现查缓存（缓存模块按路径/mtime/size 判新鲜）——会话进行中清单
 *   变化（下次同步覆盖缓存文件），下一回合即生效；清单不进 config.json、
 *   不经 `setAdminDelegatePolicy`，所以 `delegatePolicyMatches` 不受影响、
 *   协调器不重建（静态守卫测试钉住）。
 * - {@link officialSubAgentNameKeys}：生效清单的名字面（保留名比对面）——
 *   下发清单生效时是官方名、回落时是内置两条名，与旧口径（按内置名判保留）
 *   在未配置时逐字节一致。
 * - {@link officialSubAgentsSignature}：清单签名（sha256 前 16 位），对
 *   `(id, name, tier, tools, description)` 的 JSON 取值——不含任何随时间变
 *   的字段（source/enabled/layer/createdAt 不进哈希）。C6 的 delegate 工具
 *   描述缓存键用它判断「清单是否变化」。
 *
 * 纯读模块：不写盘、不落诊断（诊断在同步侧 admin.ts）。
 */

import { createHash } from 'node:crypto';
import { readOfficialSubAgentsCache } from '../../../admin/official-sub-agents-cache.ts';
import type { OfficialSubAgentEntry } from '../../../admin/official-sub-agents.ts';
import { BUILTIN_SUB_AGENTS } from './builtin-agents.ts';
import { deriveDelegateCapabilityFromTools } from './normalize.ts';
import type { SubAgentDefinition } from './types.ts';

/**
 * 下发条目 → 定义形状：`source:'delivered'`、恒启用、id 用下发 id、
 * capability 由 tools 清单派生（不存两份真相）。`layer` 沿用 'builtin'——
 * SubAgentLayer 的其余三值都是存储层（project/personal）或用户自建
 * （user），官方条目不落任何一层库文件、与内置同为设备级恒可见面；来源
 * 判定一律看 `source`（isSubAgentVisible 同口径）。
 */
function toDefinition(entry: OfficialSubAgentEntry): SubAgentDefinition {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    tier: entry.tier,
    tools: entry.tools,
    brief: entry.brief,
    capability: deriveDelegateCapabilityFromTools(entry.tools),
    source: 'delivered',
    enabled: true,
    layer: 'builtin',
    // 内置恒 0 同款：官方条目不参与 createdAt 排序面（顺序即下发顺序），
    // 签名也不含本字段。
    createdAt: 0,
  };
}

/**
 * 生效官方清单：缓存有合法条目 → 按下发顺序转定义形状；否则 → 内置两条
 * 兜底（数组副本——调用方不得改写元素，本模块每次调用重新构造，返回值
 * 不会被共享）。坏清单（缓存全坏/版本不符）读作空 → 自然落兜底。
 */
export function listEffectiveOfficialSubAgents(): SubAgentDefinition[] {
  const delivered = readOfficialSubAgentsCache();
  if (delivered.length === 0) return [...BUILTIN_SUB_AGENTS];
  return delivered.map(toDefinition);
}

/**
 * 生效官方清单的名字面（保留名比对面）。传给
 * `isReservedSubAgentName(name, officialNames)` 时以它为准（normalize.ts
 * 的口径：传了生效清单就以它为准，兜底并集由调用方决定）。
 */
export function officialSubAgentNameKeys(): readonly string[] {
  return listEffectiveOfficialSubAgents().map(def => def.name);
}

/**
 * 清单签名（C6 消费）：对 `(id, name, tier, tools, description)` 的 JSON 取
 * sha256 前 16 位。roster 里混入的其他形状（内置/自建）同样参与——调用方
 * 传什么清单就签什么清单（C6 传生效官方清单或空串）。同清单恒同签名；
 * name/tier/tools/description 任一变化即换签名；纯顺序变化也换签名（下发
 * 顺序即展示顺序，顺序变了描述段就得重建）。
 */
export function officialSubAgentsSignature(roster: readonly SubAgentDefinition[]): string {
  const payload = roster.map(def => ({
    id: def.id,
    name: def.name,
    tier: def.tier,
    tools: def.tools,
    description: def.description,
  }));
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex').slice(0, 16);
}
