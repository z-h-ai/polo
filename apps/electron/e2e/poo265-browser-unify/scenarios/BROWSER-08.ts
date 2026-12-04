/**
 * BROWSER-08（占位）窗口缩到 <768px：自动出现独立窗口；拉宽后自动收回
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U6（M9；setActiveSession 单测随 U6，E2E 改窗口尺寸并断言自动弹窗后主窗口仍有焦点）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser08: Scenario = {
  id: 'BROWSER-08',
  title: "窗口缩到 <768px：自动出现独立窗口；拉宽后自动收回",
  unit: "U6",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-08 由 U6 实现')
  },
}
