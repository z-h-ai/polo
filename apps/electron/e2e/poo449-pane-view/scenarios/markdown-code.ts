/**
 * UEV-08/09 — Markdown outline (U7) and code/text copy (U4+U8) on
 * fixtures/outline-notes.md and fixtures/sample-code.ts.
 *
 * U0 PLACEHOLDER: fill after U7/U8.
 */
import type { Scenario } from './types'

export const MARKDOWN_OUTLINE: Scenario = {
  id: 'UEV-08',
  title: 'Markdown 大纲：面板列各级标题，点击滚到容器顶（U7 后填充）',
  unit: 'U7',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-08 not implemented yet — fill when U7 lands. TODO: markdown-outline-toggle on 大纲笔记.md, markdown-outline-item-<i> click, target heading at container top.')
  },
}

export const CODE_COPY: Scenario = {
  id: 'UEV-09',
  title: '代码复制：真实剪贴板等于全文 + 「已复制」（U8 后填充）',
  unit: 'U8',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-09 not implemented yet — fill when U8 lands. TODO: code-preview-copy on 示例代码.ts, read the real clipboard, assert full text + 「已复制」 feedback.')
  },
}
