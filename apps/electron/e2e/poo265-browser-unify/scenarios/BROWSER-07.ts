/**
 * BROWSER-07（占位）助手操作：出现带「助手」徽标的标签页，描边 + 禁点 + 胶囊；用户标签页不受影响；「停止」行为符合 D8；「接管」后本轮助手不再操作该标签页，「交还」或发送下一条消息后恢复
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U3b/U4a（M8；隔离部分 U1b、服务端门控 U3a、桌面段·右栏 U3b、置灰/徽标菜单/入口活动态 U4a（含非活动助手标签页上的截图））。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser07: Scenario = {
  id: 'BROWSER-07',
  title: "助手操作：出现带「助手」徽标的标签页，描边 + 禁点 + 胶囊；用户标签页不受影响；「停止」行为符合 D8；「接管」后本轮助手不再操作该标签页，「交还」或发送下一条消息后恢复",
  unit: "U3b/U4a",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-07 由 U3b/U4a 实现')
  },
}
