# UI 方案确认 · Polo 首页重设计（r1）

- 确认时间：2026-12-18（产品负责人在工作台拍板后粘贴回对话）
- 决策工作台：`workbench/index.html`（ui-grilling，11 题；`python3 ~/.agents/skills/ui-grilling/scripts/serve.py workbench/` 可重新起服务）
- 用户访谈原文：`evidence/interview.md`（2026-12-16 欧铭龙 × 小马，飞书文档 QDA6dGtqZoJqZtxGtJkc6SIPn1g）
- verify 记录：构建 + 校验通过（11 题逐选项画面差异、悬停/菜单探针生效、对比现状可用、零 console error）

## 确认原文（逐字）

【UI 方案确认】Polo 首页重设计 · 项目与应用分清、项目卡怎么设计（r1）
组合：Q1-A + Q2-A + Q3-A + Q4-A + Q5-A + Q6-A + Q7-A + Q8-A + Q9-B + Q10-A + Q11-A

逐题定案：
- Q1 首页整体方向：A 「继续工作」首页
- Q2 应用放哪：A 收成页面底部一行图标
- Q3 项目的排法：A 工作卡（卡片网格）
- Q4 项目图标：A 彩色首字母
- Q5 项目简介：A 我填的 + AI 补
- Q6 最近在做什么：A 上次对话 + 对话数
- Q7 成员与角色：A 成员头像堆叠
  · [Q7-A 取代声明] 2026-12-31 用户拍板：头像组常驻于「N 个对话」右侧（悬停/键盘聚焦不消失），「继续/开始」按钮独占右下悬停浮现——推翻本条 Q7-A 悬停换位（hover crossfade）口径；承接卡 POO-679。
- Q8 卡片操作：A 整卡可点 + 悬停出「继续对话」和「⋯」
  · [Q8-A 备注] 「⋯」的位置在右上角
  · [Q8-A 备注] 2027-01-01 POO-679：悬停按钮文案经七语言缩短（zh「继续」等，en/es/hu/pl 见 locale 文件），原「继续对话」措辞为历史定案文本。
- Q9 新建项目入口：B 只留标题行按钮（现状）
  · [Q9-B 备注] 新建项目 按钮需要更明显
- Q10 新手引导：A 三步上手卡
- Q11 标题与说明：A 问候语 + 项目、应用各一句说明
  · [Q11-A 备注] 不需要过多的解释性文案

与推荐对比：不同 → Q7（A，推荐 B）、Q9（B，推荐 A）
全局备注：无

## 素材哈希（sha256 前 16 位）

- workbench/index.html `bfef95a8c6a5240a`
- workbench/workbench.json `9b990bf9fad6e0e0`
- workbench/preview.js `f0c72eeac69b7597`
- workbench/preview.css `82910055bfda324b`

## 关键状态截图

- `evidence/desktop-rec.png`（推荐组合整页 1440×900）、`evidence/desktop-compare.png`（对比现状）、`evidence/narrow-rec.png`（窄窗口单栏）
- `workbench/shots/`（23 张状态截图：推荐态、悬停、菜单展开、个人空间、新用户三案、双页签两页、启动台、列表、封面卡、Q4 图标四案、Q7 头像、现状卡悬停、对比现状企业/个人、Q9/Q11 变体）

## 视觉验收绑定说明

视觉验收的 design_source 须为 Git 跟踪文件——在 Plan 锁定前把定案图复制进仓库并绑定（按 e2e 视觉政策执行）。
