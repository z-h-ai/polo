/**
 * BROWSER-10（占位）右键菜单、⌘F、缩放在右栏与独立窗口均可用
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U7（M10；两个宿主各一遍（含画布标签页内）；⌘W/⌘F 冲突用例；缩放授权失效回归；fixtures/find.html）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser10: Scenario = {
  id: 'BROWSER-10',
  title: "右键菜单、⌘F、缩放在右栏与独立窗口均可用",
  unit: "U7",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-10 由 U7 实现')
  },
}
