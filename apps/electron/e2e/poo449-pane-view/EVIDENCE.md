# 证据（EVIDENCE）— POO-449 万能编辑器·第一步（看）

> 收口状态：复查小修轮（review P1-2 ②③ 产品三处 + ④ 断言口径）。本文件是
> 真实的收口文档：修前基线缺口如实记录、修后门禁清单、UEV→场景映射、
> 复查修复记录（§6）、跑法与已知环境限制、待验收首跑清单（§7）。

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
| REPRO-P5 → `P5 零残留` | 文件页 AssetRow ⋯ 菜单（**非受控 DropdownMenu 家族**，包裹层 open 镜像 + key nonce）开着 → 真实 ⌘1 切首页 → `bodyLayers() == []`（复查 P1-1/P1-4 补路径） |

机械步骤（层打开、键落地、切页成功）全部保持硬断言；完整 bodyLayers
digest 进证据 JSON。

## 3. UEV → 场景映射

默认跑 `status: 'implemented'`；**UEV-10 为 `partial`**（复查口径修正：只断
内嵌分支，全屏分支缺夹具——partial 不进默认集，验收不得把它记成绿，显式
`POO449_SCENARIOS=UEV-10` 可跑，见 §5）。

| UEV | 场景（scenarios/） | 单元 | 状态 | 真实输入 | 关键断言 |
|---|---|---|---|---|---|
| 05 | `pdf.ts::PDF_60P` | U4+U5 | implemented | 真实 ‹ › / 页码输入 40+Enter / 缩放 − ＋ 菜单点击 | 总页文本「/ 60」、跳 40、单画布、fit-width = 栏内宽−32（P2-6）、**− 步进：画布严格小于点击前基线（fitWidthRect，点击前采样，结案复查改1）+ 标签由「适合宽度」变数字百分比、＋ 步进严格回升**、**补 100% 档（恰为 100%、原始尺寸）与 适合整页 档（整页完整可见、无横向滚动、严格小于原始尺寸）**（复查弱点段） |
| 06 | `pdf.ts::PDF_TOC` | U5 | implemented | 真实开关/条目点击 | 12 条书签、点条目跳第 7 页、60 页无目录开关 |
| 07 | `pptx.ts::PPTX_CHROME` | U6a+U6b | implemented | 真实缩略图/开关点击；CJK 查询走桥 setter（sendInputEvent 无法注 CJK，ASCII 真实键入在 UEV-05 页码处覆盖） | 12 张缩略图、点第 3 张 → 3/12、搜「预算」→ 第 3/7 页、点命中 → `.polo-pptx-search-hit` 出现、关闭清高亮 |
| 08 | `markdown-code.ts::MARKDOWN_OUTLINE` | U7 | implemented | 真实开关/条目点击 | 8 条标题、点击后**目标标题进入滚动容器可视区（完整可见）**——短文档可达口径，不假断言「滚到顶」（复查口径修正）、**点击前 scrollTop 快照且点击后严格增大**（复查弱点段：夹具在 900px 固定窗口下溢出滚动容器，跳最后一条必须真滚动） |
| 09 | `markdown-code.ts::CODE_COPY` | U4+U8 | implemented | 真实点击复制 | 真实剪贴板 = 文件全文 + **CopyButton 真实成功信号**（aria-live「已复制」可见翻转 + 按钮 title 跟随——`code-preview-copy` 无 overlay-header-copied testid，复查口径修正） |
| 10 | `preview-zoom.ts::PREVIEW_ZOOM` | U4+U9 | **partial** | 真实页签切换 | 内嵌代码查看器**无**缩放控件（U9 契约）+ `viewer-zoom` 家族与头部同源；**全屏放大分支未覆盖**（需带 tool-output 的夹具消息，见 §5） |
| 11 | `find-gating.ts::FIND_GATING` | U3+U6b | implemented | 真实 ⌘F（sendInputEvent，经 Main before-input-event） | PDF 页签无 FindBar/面板；PPT 页签开搜索面板并聚焦输入；网页页签出 FindBar |
| 12 | `legacy-office.ts::LEGACY_OFFICE` | U10 | implemented | 真实确认/取消点击 + 真实 IPC/引擎（结案复查改3：harness 已接真转换通道） | **按转换通道能力分流**：本 harness 的 `convertLegacyOffice` 已接 server-core 真引擎链（产物落工作区 `legacy-office-converted/`、源只读）→ 确认后真转开新 .docx 页签 + **旧页签关闭之后**页签数守恒；无通道机器走产品 `!result` 路径 = failed 面、**不发 toast**（结案复查改2，原 toast 断言改 failed 面文案断言）、页签不增、源不变、说明面按钮有去向；.ppt 同口径（无 LibreOffice → unavailable 面）+ LibreOffice 分支等终端面或产品页签再读 |
| 13 | `popout.ts::POPOUT_CARRIER` | U3/U5/U6b/U8 | implemented | carrier 内真实 DOM 点击 + 真实 ⌘F（carrier webContents） | carrier 内 PDF 翻页/缩放、PPT ⌘F 面板、代码复制全文 |
| 14 | `i18n-narrow.ts::I18N_LANGS` | U11 | implemented | setLang(en\|ja) | 7 个新控件可访问名 = `t(key)`；en 头部无 CJK |
| 15 | `i18n-narrow.ts::NARROW_25` | U4/U5/U6b | implemented | 真实分隔条 ArrowLeft 到 240px 地板；真实点击 | pptx：页码/缩放/关闭 rect 非零且不出栏右缘、缩略图开关已收缩、中键 compact、**胶囊 aria-label 承载完整页码**；**pdf 补腿（复查 ②-1）**：先等 `pdf-page-input`（真实查看器挂载信号——`pdf-viewer` testid 在 lazy 占位上就存在，结案复查改4），240px 地板下胶囊无「/ N」、缩放 mini（仅 −/+）、其余控件 rect 非零且可真实点击（› 翻页、− 步进、关闭） |
| 16 | `gates.ts::RENDER_GATES` | U5/U6b/U10 | implemented | 真实页签打开稀疏大文件 | 101MB pdf → too-large 面；26MiB xlsx → **cannot-preview 面**（harness 文本通道对 xlsx 回 `unsupported`，产品走到底——复查口径修正；旧「文字版说明条 + 网格选择器」断言删除：前者在该 harness 永不出现，后者断言的是产品里不存在的元素）；新查看器 testid 全不出现、无 console error |

## 4. 跑法

```sh
# 修后零残留门禁（验收首跑的最小集；REPRO 现含 P5 非受控菜单路径）
POO449_SCENARIOS=REPRO bun apps/electron/e2e/poo449-pane-view/run.mjs
# 全部 implemented 场景（=默认；UEV-10 partial 不在内）
bun apps/electron/e2e/poo449-pane-view/run.mjs
# partial 场景显式跑（UEV-10：内嵌分支为真、全屏分支缺夹具——结果按 partial 记录）
POO449_SCENARIOS=UEV-10 bun apps/electron/e2e/poo449-pane-view/run.mjs
# 单场景
POO449_SCENARIOS=UEV-15 bun apps/electron/e2e/poo449-pane-view/run.mjs
# harness TypeScript 门禁（本仓库惯例，从 apps/electron 跑）
../../node_modules/.bin/tsc --noEmit -p e2e/poo449-pane-view/tsconfig.harness.json
```

证据落 `POO449_EVIDENCE_DIR`（默认 `<build>/evidence/run-<时间戳>-<pid>/`）。

## 5. 已知环境限制（如实记录）

- **harness 已接真实转换通道**（结案复查改3，替换原「harness 无通道」记录）：
  main 的 fixture-file 新增 `convertLegacyOffice`，直接调用 server-core 的
  叶子模块 `convertLegacyOfficeFile`——生产 CONVERT_LEGACY_OFFICE handler 所
  包的同一引擎链（LibreOffice → macOS textutil → SheetJS）。handler 本体依赖
  HandlerDeps（sessionManager/platform/windowManager/工作区允许目录）本
  harness 不具备，故接叶子而非整个 handler；边界对齐 handler：路径校验用本
  harness 既有 `validateFilePath`，unsupported / failed / too-large + 封闭状
  态集一致。preload 的 electronAPI 暴露同名通道，UEV-12 的确认→转换→新
  .docx 页签→旧页签关闭整链在本 harness 真跑（status 保持 implemented）。
  产物落工作区 `legacy-office-converted/`（随工作区在收尾时删除），源文件
  只读。场景仍按 `window.electronAPI.convertLegacyOffice` 有无分流（能力探
  测）：无通道机器走产品 `!result` 路径——failed 面、**不发 toast**（结案复
  查改2：该分支的原 toast 断言在正确产品上永不出现，已改为 failed 面文案断
  言）。
- **转换通道的引擎依赖**：`.doc` 在 macOS 用自带 textutil（`/usr/bin/
  textutil`）；`.xls` 用 SheetJS（仓库依赖 `xlsx`）；`.ppt` 仍需本机
  LibreOffice（未装则 unavailable 面，是能力矩阵的设计行为）。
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
- **UEV-10 全屏分支（partial 的原因）**：全屏代码预览挂在聊天活动浮层
  （tool-output 消息），harness 夹具会话只有纯文本消息、`sendMessage` 是
  桩，暂无驱动入口。已断言可达面（内嵌无缩放契约 + `viewer-zoom` 同源
  家族）；全屏分支的组件级覆盖在 `CodePreviewOverlay.zoom` /
  `MultiDiffPreviewOverlay.zoom` isolated。补一个带 tool-output 的夹具
  消息、场景补上全屏断言后，status 才升回 `implemented`。
- **UEV-16 的 xlsx 文本通道**：harness 的 `extractDocumentText` 只回答
  文本类扩展名，xlsx 回 `unsupported` → 产品走 cannot-preview 面。产品里
  从不存在 `.office-xlsx-grid` 网格选择器（旧断言是空的，已删）。真实
  「26MiB xlsx → 文字版说明条」链路需要 harness 文本通道支持 xlsx 或在
  生产 IPC 环境跑。
- **P2a/P2b 用会话 RenameDialog 复现**（文件页无重命名入口）——U0 起的
  记录在案替换，见 residue.ts 头注。

## 6. 复查修复记录（review P1-2 ②③ 产品 + ④ 证据口径）

产品（三处，`菜单交互零变化 / scope 边界 / POO-321 / 聊天侧 PDF` 未动）：

1. **②-1 PDF 头部窄栏规则**（复查指出 `min-w-fit` 让 PDF 头部新引入右缘溢出：
   页码胶囊 + 缩放 + 关闭全 `shrink-0`，240px 时约 282px 内容塞 216px，关闭钮
   被挤出）——`PdfPagedViewer` 新增两级收缩（常量 + 契配 fit 数学写在
   `PdfPagedViewer.tsx`）：
   - `<320px`：页码胶囊去掉「/ N」总数（input + ‹ › 保留；胶囊 `aria-label`
     仍承载完整「N / M」——②偏离条件 3）；
   - `<280px`：`ZoomControl` 新增 `mini` 档（本仓 `compact` 的下一级）：缩放
     中键整个收起，只剩 −/+ 图标步进（fit/预设菜单在地段不可达，属复查点名的
     「只剩 −/+/图标」收缩）。
   - 断言：组件级 rect 模型三档（`PdfPagedViewer.isolated`：240/306/360）+
     e2e UEV-15 的 PDF 腿在 240px 地板用真实 Chromium rect 复核（关闭钮 rect
     始终在栏内、缩放步进可点）。
2. **②-2 项目文件页接 `embedded`**：`FileTabContent` → `ProjectFileTabContent`
   → `ProjectFileViewer` → `OfficeDocumentView`（→ `OfficePreview`）按
   `host === 'sidebar'` 透传；项目 docx/xlsx/pptx 在右栏与本地页签同一套窄栏
   收缩，弹出窗口保持默认 chrome；无会话 overlay 不受影响。
3. **②-3 阈值 340 → 380**（`OfficePreview.tsx::HEADER_NARROW_WIDTH`，复查②-3
   的死区：340–380 之间开关还在而页码文字截到 0–14px）：380 以上全控件齐备
   不截断，截断只发生在真正的地板段。

**UEV-15 约定偏离（复查裁决：接受，附三条件，已全部落实）**：窄栏（右栏
240–274px）下 office 页码胶囊的可见「N / M」文字被 flex 压到只剩 ‹ ›（文字
约 0–14px），274px 以上完整。接受理由：216px 放不下页码 + 完整缩放 + 关闭，
截断可见文字代价最小，‹ › 与关闭全部可用。条件：① 死区已修（本节第 3 条）；
② 本条即为 EVIDENCE 记录，验收不得当缺陷报；③ 胶囊 `aria-label` 已加
（完整页码文本，不随可见截断），UEV-15 场景断言之。

证据（复查 ④ 的必败/假通过口径，全部改到「正确产品上必然通过」的形状）：

| 场景 | 原断言问题 | 修后口径 |
|---|---|---|
| UEV-05 `pdf.ts` | `total === '60'`（实际文本 `/ 60`）；「− 后变小」与 fit 宽比，步进失灵也能过 | 断言 `/ 60`；− 步进：百分比严格小于 − 前 + canvas rect 同步变小；＋ 步进严格回升 |
| UEV-08 `markdown-code.ts` | 参照物是含 48px 头部的窗格根；短文档末标题滚不到顶 | 以目标标题最近的可滚祖先为容器，断言标题**进入可视区（完整可见）** |
| UEV-09 `markdown-code.ts` | 等 `overlay-header-copied`（代码查看器的 CopyButton 无此 testid） | CopyButton 真实信号：`aria-live` span 翻转为 `t('common.copied')` 且可见 + 按钮 title 跟随；剪贴板全文断言不变 |
| UEV-12 `legacy-office.ts` | harness 无 `convertLegacyOffice` 恒 failed 面却断言新页签；旧页签未关就读页签数；LibreOffice 分支 spinner 后立刻读页签 | 按通道有无分流（§5）；守恒在旧页签关闭**之后**读；LibreOffice 分支等终端面或产品页签出现再读 |
| UEV-16 `gates.ts` | `office-text-version-notice` 在该 harness 永不出现；网格选择器在产品里不存在（空断言） | 断言 cannot-preview 面 + 文字版说明条不出现；删除网格选择器；查看器 testid 全不出现 + 无 console error 保持 |
| UEV-10 `preview-zoom.ts` | 只断内嵌无缩放却标 `implemented`（验收会记成绿） | `types.ts` 增加 `partial` 档；UEV-10 标 partial、不进默认集、场景与 EVIDENCE 写明缺口（§5） |
| UEV-15 `i18n-narrow.ts` | 只测 pptx，卡的 PDF 页码与复制按钮没覆盖 | NARROW_25 增加 PDF 腿：240px 地板下窄栏规则 + 全控件 rect + 真实点击（›/−/关闭），并断言两条胶囊的 aria-label |
| UEV-05 五种缩放只测两种 | 同 −/+ 步进修正 | 见上；fit-width 仍单独断言 |

## 7. 待验收首跑清单（REPRO + UEV 真跑）

复查只做静态审读，本轮 harness 场景**仍未真跑**（工作树无 Electron 运行
环境口径；以下清单供验收首跑执行并回填证据）：

- [ ] `POO449_SCENARIOS=REPRO`（P1–P5 六条零残留门禁，含新增 P5 非受控
      DropdownMenu 路径）
- [ ] 默认全集（全部 `implemented`：UEV-05/06/07/08/09/11/12/13/14/15/16）
- [ ] `POO449_SCENARIOS=UEV-10` 显式跑（结果按 partial 记录）
- [ ] **UEV-12 已接真通道（结案复查改3），验收机需 textutil（macOS 自带）**：
      确认分支在本机真跑 server-core 引擎链——`.doc` 走 textutil、`.xls` 走
      SheetJS；`.ppt` 的真转开分支（新 .pptx 页签）需另装可用 LibreOffice 并
      补 `legacy-deck.ppt` 夹具，无 LibreOffice 时按 unavailable 面断言
- [ ] 上述结果（含截图/证据 JSON）回填本目录；任何 FAIL 按门禁口径处置
- [ ] 装有可用 LibreOffice 的机器：补 `legacy-deck.ppt` 夹具 +
      `legacy-office-converter.isolated.ts` 的集成分支 +
      UEV-12 的 `.ppt` 真转开分支（harness 本体已携带转换通道，缺的只是该机
      LibreOffice 与夹具）
