/**
 * BROWSER-03（占位）右栏为空时，对话头部与输入框均无浏览器入口
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U4b（M6；DOM 查询无该控件 + 截图；扫描范围含输入框工具栏（ToolbarStatusSlot）与对话头部（DOM 部分随 U4a isolated 测试））。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser03: Scenario = {
  id: 'BROWSER-03',
  title: "右栏为空时，对话头部与输入框均无浏览器入口",
  unit: "U4b",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-03 由 U4b 实现')
  },
}
