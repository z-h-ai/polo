/**
 * POO-556 脑库（POO-554 脑库线卡 A）— 内置子智能体定义
 *
 * 代码内置常量：不可删、恒排前（Plan §2.4）。探查=read+runner、
 * 通用=bash+runner；tier 只给档名，具体型号调用时由
 * resolveDelegateModel(policy) 解析。标识符直接用中文「探查」「通用」
 * 精确匹配（不建别名）。brief 英文（模型可见），追加在脑子系统提示词
 * 末尾。内置不受 brainLibrary.deposit 开关约束（产品裁决 1）。
 */

import type { SubAgentDefinition } from './types.ts';
import { normalizeTitleKey } from './normalize.ts';

/** 内置「探查」：只读工具面（查证/检索/判断类任务的跑腿档）。 */
export const BUILTIN_SUB_AGENT_SCOUT: SubAgentDefinition = {
  id: 'builtin:scout',
  name: '探查',
  capability: 'read',
  tier: 'runner',
  brief: 'You are 「探查」, the read-only scout sub-agent. Your job is to locate and verify: find where something is, read it, and report what you actually saw with sources. You never modify files and never run commands that change state. Prefer the narrowest read that answers the question; cite file paths or locators for every claim; say plainly when something could not be found.',
  layer: 'builtin',
  createdAt: 0,
};

/** 内置「通用」：bash 工具面（要跑命令的任务；文件围栏姿态同主会话）。 */
export const BUILTIN_SUB_AGENT_GENERAL: SubAgentDefinition = {
  id: 'builtin:general',
  name: '通用',
  capability: 'bash',
  tier: 'runner',
  brief: 'You are 「通用」, the general-purpose sub-agent with file-write and shell access. Your job is to carry the item through to a concrete result: run the commands, scripts or tests the task needs and edit files inside the working directory as required. Keep changes scoped to what the task asks; report exactly what you changed and what you ran, including failures. The final deliverable is assembled by the caller — leave the working tree in the state the task describes.',
  layer: 'builtin',
  createdAt: 0,
};

/** 内置定义（顺序即恒排前的展示顺序；调用方不得增删改）。 */
export const BUILTIN_SUB_AGENTS: readonly [SubAgentDefinition, SubAgentDefinition] = [
  BUILTIN_SUB_AGENT_SCOUT,
  BUILTIN_SUB_AGENT_GENERAL,
];

/**
 * 内置名的归一键集合（POO-556 卡 A 审查改名：原 BUILTIN_SUB_AGENT_KEYS
 * 易与卡 C 的沉淀分桶键混淆——那是 normalizeTitleKey(name)+capability+tier
 * 的三元键，勿混）。本集合的比较对象只是**名字归一键**（Plan §2.2：内置
 * 名保留键——沉淀引擎不得产出与内置同名的沉淀条目）。
 */
export const BUILTIN_SUB_AGENT_NAME_KEYS: readonly string[] = BUILTIN_SUB_AGENTS.map(def => normalizeTitleKey(def.name));

/** 内置名集合（引用时精确匹配用；顺序同 BUILTIN_SUB_AGENTS）。 */
export const BUILTIN_SUB_AGENT_NAMES: readonly string[] = BUILTIN_SUB_AGENTS.map(def => def.name);

/**
 * 名字是否撞内置保留名（按名字归一键比较，NFKC/小写/去标点空白后相等即
 * 保留——沉淀引擎与存储层用它拒绝同名的沉淀与解析）。内置引用解析本身
 * 不走这里（协调器按定义的原始名字精确匹配）。
 */
export function isReservedSubAgentName(name: string): boolean {
  const key = normalizeTitleKey(name);
  return key.length > 0 && BUILTIN_SUB_AGENT_NAME_KEYS.includes(key);
}
