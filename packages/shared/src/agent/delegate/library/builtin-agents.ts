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
import { DELEGATE_BUILTIN_READ_TOOLS } from '../toolset.ts';

/**
 * 内置「探查」：只读工具面（查证/检索/判断类任务的跑腿档）。POO-608：补
 * 一句话说明（官方清单段与目录行共用 formatSubAgentLine 渲染）、显式工具
 * 清单（custom 四读）、来源与启用位。
 */
export const BUILTIN_SUB_AGENT_SCOUT: SubAgentDefinition = {
  id: 'builtin:scout',
  name: '探查',
  description: '找事实：东西在哪、有没有、原文是什么，带出处',
  capability: 'read',
  tier: 'runner',
  tools: { mode: 'custom', names: [...DELEGATE_BUILTIN_READ_TOOLS] },
  brief: 'You are 「探查」, the read-only scout sub-agent. Your job is to locate and verify: find where something is, read it, and report what you actually saw with sources. You never modify files and never run commands that change state. Prefer the narrowest read that answers the question; cite file paths or locators for every claim; say plainly when something could not be found.',
  source: 'builtin',
  enabled: true,
  layer: 'builtin',
  createdAt: 0,
};

/**
 * 内置「通用」：bash 工具面（要跑命令的任务；文件围栏姿态同主会话）。
 * POO-608：工具面改存 `{mode:'all'}` 标记（官方条目可用 all；等价于七件
 * 全选，以后新增的内建工具自动获得）。
 */
export const BUILTIN_SUB_AGENT_GENERAL: SubAgentDefinition = {
  id: 'builtin:general',
  name: '通用',
  description: '必须运行命令、脚本或测试才能完成的活',
  capability: 'bash',
  tier: 'runner',
  tools: { mode: 'all' },
  brief: 'You are 「通用」, the general-purpose sub-agent with file-write and shell access. Your job is to carry the item through to a concrete result: run the commands, scripts or tests the task needs and edit files inside the working directory as required. Keep changes scoped to what the task asks; report exactly what you changed and what you ran, including failures. The final deliverable is assembled by the caller — leave the working tree in the state the task describes.',
  source: 'builtin',
  enabled: true,
  layer: 'builtin',
  createdAt: 0,
};

/** 内置定义（顺序即恒排前的展示顺序；调用方不得增删改）。 */
export const BUILTIN_SUB_AGENTS: readonly [SubAgentDefinition, SubAgentDefinition] = [
  BUILTIN_SUB_AGENT_SCOUT,
  BUILTIN_SUB_AGENT_GENERAL,
];

/**
 * 内置名集合（引用时精确匹配用；顺序同 BUILTIN_SUB_AGENTS）。POO-608
 * R3（审查）起它也是保留名判定的缺省兜底名单——isReservedSubAgentName
 * （在 normalize.ts）以参数缺省值收它（不传名单时「探查」「通用」仍判
 * 保留，fail-closed）；本文件不再做名字归一/保留名比较（那段逻辑随
 * normalizeTitleKey 单源在 normalize.ts，两模块只剩单向引用，不成环）。
 */
export const BUILTIN_SUB_AGENT_NAMES: readonly string[] = BUILTIN_SUB_AGENTS.map(def => def.name);
