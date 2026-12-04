/**
 * BROWSER-12（占位）POO-198 遮挡场景回归通过
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U4b（B15；多标签遮挡（use-native-pane-occlusion 扩展随 U4b）+ fixtures/occlusion.html）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser12: Scenario = {
  id: 'BROWSER-12',
  title: "POO-198 遮挡场景回归通过",
  unit: "U4b",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-12 由 U4b 实现')
  },
}
