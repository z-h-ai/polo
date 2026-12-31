/**
 * 能力直通（POO-669 C2）— CLI 能力命令表探针。
 *
 * 导出 `CLI_CAPABILITY_IDS`（= shared 清单里 cli:true 的能力 id 集合）。
 * scripts/check-capability-manifest.ts 以本文件是否存在为探针（补丁 29）：
 * 存在即启用「CLI 命令表覆盖恰等于 cli:true」规则，并以本文件的**字面量**
 * 数组对表（POO-667 审查 P3：re-export 派生集会让规则恒真）。
 *
 * 注意：本文件内不要出现清单之外的裸能力 id 字面量（会被规则 9 计入）。
 * 单一事实源仍是 @polo-ai/shared/capabilities 的 manifest——清单加/改
 * cli:true 条目时同步改这里，守卫两侧都会红着提醒你。
 */

export const CLI_CAPABILITY_IDS = [
  'project.list',
  'project.create',
  'project.update',
  'project.archive',
  'project.restore',
  'project.memberList',
  'project.colleagueSearch',
  'project.memberAdd',
  'project.memberUpdateRole',
  'project.memberRemove',
  'connector.feishu.status',
  'connector.feishu.connect',
  'connector.feishu.disconnect',
  'library.search',
  'library.read',
  'library.list',
  'library.upload',
] as const
