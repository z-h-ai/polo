/**
 * 能力直通（POO-667 C0）— CLI 冻结通道清单。
 *
 * 今天 polo CLI 的全部 RPC 通道字面量（plan「事实依据」全量 grep，r1 定案
 * ①：既有 CLI 命令零变化）。三条高敏通道（LLM_Connection:save、
 * sources:saveCredentials、sessions:delete）第一批冻结不动，第二批才收窄
 * （裁决 4）——本清单就是「不收窄」的钉子：C1 策略表对清单内通道全部放行，
 * 配对方与 legacy-cli 都可以继续用（配对方调 pm:* 、 pc:* 等原始通道则被拒，
 * 外部写操作必须走 cap）。
 *
 * cliManaged.* 通道在清单内（CLI 托管回合的心跳/续约族，polo run/exec
 * 不变项覆盖；它们不在 protocol/channels.ts 的 RPC_CHANNELS 表里——由
 * server-core 的 cli-managed-broker 直接注册，CI 规则对这两类分别处理）。
 *
 * 零 zod 叶子（补丁 29）：与 external-access-codes.ts 同纪律，可进
 * preload 图与 CI 脚本而不拖 schema 链。
 */

export const CLI_FROZEN_CHANNELS = [
  // LLM 连接（既有设置/模型选择流）
  'LLM_Connection:list',
  'LLM_Connection:save',
  'LLM_Connection:setDefault',
  // 自动任务
  'automations:getLastExecuted',
  'automations:test',
  // CLI 托管回合（server-core cli-managed-broker 直注册族）
  'cliManaged.begin',
  'cliManaged.context',
  'cliManaged.finish',
  'cliManaged.heartbeat',
  // 凭据健康检查
  'credentials:healthCheck',
  // 标签
  'labels:list',
  'labels:create',
  'labels:delete',
  // 会话生命周期与消息
  'sessions:cancel',
  'sessions:command',
  'sessions:create',
  'sessions:delete',
  'sessions:get',
  'sessions:getMessages',
  'sessions:sendMessage',
  // 设置
  'settings:setupLlmConnection',
  // 技能
  'skills:delete',
  'skills:get',
  // 源
  'sources:create',
  'sources:delete',
  'sources:get',
  'sources:saveCredentials',
  // 状态列
  'statuses:list',
  // 系统
  'system:homeDir',
  'system:versions',
  // 窗口/工作区
  'window:switchWorkspace',
  'workspaces:create',
  'workspaces:delete',
  'workspaces:get',
] as const

export type CliFrozenChannel = (typeof CLI_FROZEN_CHANNELS)[number]

/** O(1) 成员判断（策略表 / CI 脚本共用）。 */
export const CLI_FROZEN_CHANNEL_SET: ReadonlySet<string> = new Set<string>(CLI_FROZEN_CHANNELS)
