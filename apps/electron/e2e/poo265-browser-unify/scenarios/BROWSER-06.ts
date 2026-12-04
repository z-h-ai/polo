/**
 * BROWSER-06（占位）弹出：全部标签页出现在原生标题栏窗口；右栏收起；头部出现胶囊；关闭窗口后回到右栏且页面状态保留（表单输入不丢）
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U6（M7；同一 webContentsId 搬移 + fixtures/form.html 表单值保留，只由 E2E 证明）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser06: Scenario = {
  id: 'BROWSER-06',
  title: "弹出：全部标签页出现在原生标题栏窗口；右栏收起；头部出现胶囊；关闭窗口后回到右栏且页面状态保留（表单输入不丢）",
  unit: "U6",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-06 由 U6 实现')
  },
}
