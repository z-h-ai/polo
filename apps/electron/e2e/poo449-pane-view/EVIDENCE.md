# 证据（EVIDENCE）— POO-449 万能编辑器·第一步（看）

> 收口状态：审查修复轮（review P1-4）。本文件现在是真实的收口文档：
> 修前基线缺口如实记录、修后门禁清单、UEV→场景映射、跑法与已知环境限制。

## 1. 修前基线：缺失（如实记录）

U0 工人被模型池限额中断，REPRO 复现矩阵未在未修树上执行。也就是说：

- **没有修前截图/修前 bodyLayers 记录**。读代码推定的修前行为（P2b/P3 残留、
  非受控菜单三家族漏登记、窄栏头部裁切、⌘F 重挂载重开）只有组件级复现
  （单测），没有端到端修前对照。
- 后果与处置：`residue.ts` 五条路径从「记录残留」升级为**零残留门禁**
  （`ctx.check`，残留即失败）——修后口径是可执行契约；修前行为作为
  `planExpectation` 的对照文字保留在各场景证据里。该基线缺口不可在已修
  树上补跑（跑出来就是修后行为）。

## 2. 修后门禁清单（本轮起 `ctx.check` 失败 = 运行失败）

| 门禁（场景 → check） | 断言 |
|---|---|
| REPRO-P1 → `P1 零残留` | ⋯菜单开着 → 真实 ⌘1 切首页 → `bodyLayers() == []` |
| REPRO-P2A → `P2a 零残留` | 重命名 Dialog → 两次真实点击首页 → `bodyLayers() == []` |
| REPRO-P2B → `P2b 零残留` | Dialog 开着（焦点非输入）→ 真实 ⌘1 → owner 收掉 → `bodyLayers() == []`（修前此处为残留） |
| REPRO-P3 → `P3 零残留` | 「+」面板开着 → 真实 ⌘1 → owner 收掉 → `bodyLayers() == []`（修前此处为残留） |
| REPRO-P4 → `P4 零残留` | 独立窗口 → 区域外真实 ⌘W 回首页 → `bodyLayers() == []`（toast 语义按实测记录：carrier 真正关闭时出现「已收回」） |

机械步骤（层打开、键落地、切页成功）全部保持硬断言；完整 bodyLayers
digest 进证据 JSON。

## 3. UEV → 场景映射（全部 `status: 'implemented'`）

| UEV | 场景（scenarios/） | 单元 | 真实输入 | 关键断言 |
|---|---|---|---|---|
| 05 | `pdf.ts::PDF_60P` | U4+U5 | 真实 ‹ › / 页码输入 40+Enter / 缩放菜单点击 | 总页 60、跳 40、单画布、fit-width = 栏内宽−32（P2-6）、− 步进 rect 变小 |
| 06 | `pdf.ts::PDF_TOC` | U5 | 真实开关/条目点击 | 12 条书签、点条目跳第 7 页、60 页无目录开关 |
| 07 | `pptx.ts::PPTX_CHROME` | U6a+U6b | 真实缩略图/开关点击；CJK 查询走桥 setter（sendInputEvent 无法注 CJK，ASCII 真实键入在 UEV-05 页码处覆盖） | 12 张缩略图、点第 3 张 → 3/12、搜「预算」→ 第 3/7 页、点命中 → `.polo-pptx-search-hit` 出现、关闭清高亮 |
| 08 | `markdown-code.ts::MARKDOWN_OUTLINE` | U7 | 真实开关/条目点击 | 8 条标题、点击后目标标题 rect 距容器顶 ≤24px |
| 09 | `markdown-code.ts::CODE_COPY` | U4+U8 | 真实点击复制 | 真实剪贴板 = 文件全文 + 「已复制」反馈 |
| 10 | `preview-zoom.ts::PREVIEW_ZOOM` | U4+U9 | 真实页签切换 | 内嵌代码查看器**无**缩放控件（U9 契约）+ `viewer-zoom` 家族与头部同源；**全屏分支不可达**（见 §5） |
| 11 | `find-gating.ts::FIND_GATING` | U3+U6b | 真实 ⌘F（sendInputEvent，经 Main before-input-event） | PDF 页签无 FindBar/面板；PPT 页签开搜索面板并聚焦输入；网页页签出 FindBar |
| 12 | `legacy-office.ts::LEGACY_OFFICE` | U10 | 真实确认/取消点击 + 真实 IPC/引擎 | 确认 → 新 .docx 页签 + 旧页签关闭 + 源 sha256/size 不变；取消停留说明面且按钮可转；.ppt 按能力矩阵（§5） |
| 13 | `popout.ts::POPOUT_CARRIER` | U3/U5/U6b/U8 | carrier 内真实 DOM 点击 + 真实 ⌘F（carrier webContents） | carrier 内 PDF 翻页/缩放、PPT ⌘F 面板、代码复制全文 |
| 14 | `i18n-narrow.ts::I18N_LANGS` | U11 | setLang(en\|ja) | 7 个新控件可访问名 = `t(key)`；en 头部无 CJK |
| 15 | `i18n-narrow.ts::NARROW_25` | U4/U5/U6b | 真实分隔条 ArrowLeft 到 240px 地板；真实点击 | 页码/缩放/关闭 rect 非零且不出栏右缘；缩略图开关已收缩；中键 compact |
| 16 | `gates.ts::RENDER_GATES` | U5/U6b/U10 | 真实页签打开稀疏大文件 | 101MB pdf → too-large 面、26MiB xlsx → 文字版、新查看器 testid 全不出现、无 console error |

## 4. 跑法

```sh
# 修后零残留门禁（验收首跑的最小集）
POO449_SCENARIOS=REPRO bun apps/electron/e2e/poo449-pane-view/run.mjs
# 全部 UEV 场景（=默认：全部 implemented）
bun apps/electron/e2e/poo449-pane-view/run.mjs
# 单场景
POO449_SCENARIOS=UEV-15 bun apps/electron/e2e/poo449-pane-view/run.mjs
# harness TypeScript 门禁（本仓库惯例，从 apps/electron 跑）
../../node_modules/.bin/tsc --noEmit -p e2e/poo449-pane-view/tsconfig.harness.json
```

证据落 `POO449_EVIDENCE_DIR`（默认 `<build>/evidence/run-<时间戳>-<pid>/`）。

## 5. 已知环境限制（如实记录）

- **legacy-deck.ppt 夹具**：需要本机装有**可用** LibreOffice
  （`tools/make-fixtures.py` 现在带 soffice 反向转换路线，探测到可用
  soffice 才生成）。本轮机器的 `/opt/homebrew/bin/soffice` shim 指向已被
  删除的 `/Applications/LibreOffice.app`（U0 时已记录），夹具缺席；
  `main.ts` 记录缺席而不失败。装好 LibreOffice 后在仓库重跑
  `python3 tools/make-fixtures.py fixtures/` 并提交产物即可补齐。
- **转换器 LibreOffice 集成测试**（`legacy-office-converter.isolated.ts`
  的「LibreOffice engine (auto-gated integration)」）：探测到可用 soffice
  才真跑（真转 .ppt 并断言产物 OOXML 可解析）；本机 skip——与能力矩阵的
  `unavailable` 面一致，不是跳过的失败。
- **UEV-10 全屏分支**：全屏代码预览挂在聊天活动浮层（tool-output 消息），
  harness 夹具会话只有纯文本消息、`sendMessage` 是桩，暂无驱动入口。
  已断言可达面（内嵌无缩放契约 + `viewer-zoom` 同源家族）；全屏分支的
  组件级覆盖在 `CodePreviewOverlay.zoom` / `MultiDiffPreviewOverlay.zoom`
  isolated。补一个带 tool-output 的夹具消息后即可在场景内闭合。
- **P2a/P2b 用会话 RenameDialog 复现**（文件页无重命名入口）——U0 起的
  记录在案替换，见 residue.ts 头注。
