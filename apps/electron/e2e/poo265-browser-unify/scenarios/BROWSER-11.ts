/**
 * BROWSER-11（占位）敏感浏览器操作确认卡回归通过
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U9（B14；既有 browser-authorization E2E 回归）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser11: Scenario = {
  id: 'BROWSER-11',
  title: "敏感浏览器操作确认卡回归通过",
  unit: "U9",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-11 由 U9 实现')
  },
}
