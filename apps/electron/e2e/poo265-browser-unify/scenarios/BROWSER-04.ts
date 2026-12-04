/**
 * BROWSER-04（占位）浏览器有标签页时头部 🌐 出现；点击收起 / 展开；收起后点对话内容自动展开
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U4b（D5；入口三态 DOM 部分随 U4a isolated 测试）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser04: Scenario = {
  id: 'BROWSER-04',
  title: "浏览器有标签页时头部 🌐 出现；点击收起 / 展开；收起后点对话内容自动展开",
  unit: "U4b",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-04 由 U4b 实现')
  },
}
