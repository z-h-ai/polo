/**
 * BROWSER-05（占位）标签 × 关闭该页；「＋」新建空白页；关最后一个后右栏关闭、🌐 消失；⌘⇧T 恢复
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U4b（M5、R1-A；主进程 closeTab / restoreClosedTab 单测随 U2，快捷键部分随 U7）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser05: Scenario = {
  id: 'BROWSER-05',
  title: "标签 × 关闭该页；「＋」新建空白页；关最后一个后右栏关闭、🌐 消失；⌘⇧T 恢复",
  unit: "U4b",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-05 由 U4b 实现')
  },
}
