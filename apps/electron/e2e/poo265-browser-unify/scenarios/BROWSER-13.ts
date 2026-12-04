/**
 * BROWSER-13（占位）界面与 toast 中不再出现「对象已保留」「结束浏览器」「工作空间浏览器」「加入：」
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U9（D4；i18n key 断言 + 界面文本扫描；范围：右栏、独立窗口、对话头部入口、输入框工具栏、toast、原生确认框）。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser13: Scenario = {
  id: 'BROWSER-13',
  title: "界面与 toast 中不再出现「对象已保留」「结束浏览器」「工作空间浏览器」「加入：」",
  unit: "U9",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-13 由 U9 实现')
  },
}
