/**
 * BROWSER-01（占位）对话里点第 2 个链接：出现新标签页，第 1 个标签页内容不变；再点同一链接只切换不新开
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U4b（M2；主进程部分（新建、去重、不复用助手标签页）随 U2 主进程单测）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser01: Scenario = {
  id: 'BROWSER-01',
  title: "对话里点第 2 个链接：出现新标签页，第 1 个标签页内容不变；再点同一链接只切换不新开",
  unit: "U4b",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-01 由 U4b 实现')
  },
}
