# 证据（EVIDENCE）— POO-449 万能编辑器·第一步（看）

> 收口状态：验收首跑完成（2026-12-22，§8）。复查小修轮（review P1-2 ②③
> 产品三处 + ④ 断言口径）之后，REPRO 6/6、默认全集（implemented 9 条）与
> 三条 partial 显式跑（UEV-10/11/15）全部真机绿；过程中修的均为 harness
> 场景/等待/输入口径，未动产品代码；一处疑似产品缺口（UEV-11 ⌘F 宿主窗口
> 路由）已留证待裁决——**已翻全：产品修复 57d94dbe0 落地后 UEV-11 升回
> implemented 并三连绿，见 §9。**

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
| 11 | `find-gating.ts::FIND_GATING` | U3+U6b | implemented | 真实 ⌘F（sendInputEvent，经 Main before-input-event；宿主窗口 FILE 页签腿经生产宿主快捷通路） | PDF 页签无 FindBar/面板；**宿主窗口 PPT 文件页签 ⌘F 开搜索面板并聚焦输入（翻全，见 §9）**；网页页签出 FindBar；**网页腿收尾后 FindBar ✕ 关闭（三跑卫生修正）** |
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

## 8. 验收首跑结果（2026-12-22，真机全绿 + 口径修正清单）

真机：macOS（arm64），真实 Electron 39 + 真实键鼠注入（sendInputEvent），
证据根 `/tmp/poo449-pane-view-a6d9156c/evidence/`（每轮 `run-<时间戳>-<pid>/`）。
**只修 harness 场景/等待/输入口径，未改任何产品代码。**

### 8.1 最终真跑结果

| 场景 | 结果 | 轮次 |
|---|---|---|
| REPRO-P1..P5（6 条零残留门禁） | PASS 6/6 | `run-20261222-012413-59569`（helpers 修改后复跑） |
| UEV-05 | PASS | `run-20261222-012008-45028` |
| UEV-06 | PASS | 同上 |
| UEV-07 | PASS | 同上 |
| UEV-08 | PASS | 同上 |
| UEV-09 | PASS | 同上 |
| UEV-10（partial，显式跑） | PASS | `run-20261222-011729-40505` |
| UEV-11（partial，显式跑） | PASS | `run-20261222-011621-39121`（翻全后见 §9） |
| UEV-12 | PASS | `run-20261222-012112-46078`（.ppt 夹具缺席按设计记录） |
| UEV-13 | PASS | 同上 |
| UEV-14 | PASS | 同上 |
| UEV-15（partial，显式跑） | PASS | 同上 |
| UEV-16 | PASS | 同上 |

§7 清单核销：REPRO ✓、默认全集 ✓、UEV-10 显式 ✓；UEV-12 的 .doc/.xls 真转
开分支在本机真跑（textutil/SheetJS），`.ppt` 真转开分支仍待可用 LibreOffice。

### 8.2 首跑修的口径问题（现象 → 根因 → 修法）

1. **UEV-05 键入页码 40 超时（首跑主诉）**：真实点击聚焦正常，键事件也到
   达 renderer（Enter 甚至触发 blur），但输入框值不变——Electron 39 的
   `sendInputEvent({type:'keyDown'})` 对可打印字符只到键不到字。→ `pressChord`
   对裸可打印字符补发 `type:'char'` 事件（同一真实输入管线）。
2. **UEV-05 键入偶发「401」**：⌘A 全选与点击焦点竞态（全选偶发塌回光标），
   数字插入未替换。→ 键入前等 `activeElement` 落在输入框 + ⌘A 后逐位校验
   输入值，不一致则以真实键（⌘A+重打）重试（≤3 次），证据 `UEV-15` 同款
   `UEV-05-page-input-typed`。
3. **UEV-05 总页数「/ –」竞态**：文档未加载完就读到占位符。→ 等
   `pdf-page-total` 文本 == 「/ 60」（20s）再断言。
4. **UEV-05 缩放三档 rect 读到 0/null**：缩放切档重挂 canvas（pdf.js 异步
   重渲染），标签翻转后立即采样为时过早。→ `stableCanvasRect`（非零且两次
   采样宽度一致再读）。
5. **UEV-05 fit-width 宽差 11px**：场景拿栏根宽度近似 fit 容器——产品 fit
   数学量的是滚动容器 `clientWidth`（竖向滚动条已占宽）。→ 断言改为
   `canvas == scroller.clientWidth − 32`（同一元素两侧同源）。
6. **UEV-06 书签索引错位**：硬编码 index 7 实为「2.1.1 File naming」→ 页 6；
   「2.2 Reviews」在 flatten 序里是 index 8（大纲含根书签）。→ 按标题
   找条目再真实点击；目录条目数等待加大到 30s（异步 dest 解析 ×12 冷启动竞态）。
7. **helpers.waitForGone 永假（全局根因，首跑最大坑）**：探针写成
   `!ctx.js(...)`——对 Promise 对象取反恒为 false，`waitForGone` 无论 DOM
   如何都跑满超时并抛错（UEV-07 搜索面板、UEV-12 确认对话框均实为已关闭、
   截图为证）。→ 改 `!(await ctx.js(...))`。
8. **UEV-12 页签断言读错清单**：转换开的新页签走 `browserArea.openFile`，
   是 AREA 页签——`openTabs(ctx)`（TabShell atom）永远看不到。→ 改读
   `ctx.browserArea.list()`（本会话区域页签，Main 侧权威）。
9. **UEV-12 说明面按钮转开后标题含「取消」**：断言未变（真实通过）。
10. **UEV-14「en 头部无 CJK」误扫内容**：旧探针读整个 office-preview 子树，
    扫进幻灯片内容（中文夹具）与路径徽标（中文文件名）。→ 收窄为 chrome
    控件集（8 个新控件的 aria-label/title/text）。
11. **UEV-14/15 右栏宽度跨轮残留**：右栏宽度 ratio 持久化在 profile 的
    localStorage，上一轮的窄栏让本轮控件收缩、aria 读 null。→ UEV-14 开场
    用真实 sash 按键（逐按等待生效）加宽回 ≥600px。
12. **UEV-15 分隔条连按失效**：sash handler 从 render closure 读
    widthRatio，连按全部基于同一旧值（90 按只收到 ~454px）。→ 逐按等待
    宽度真实变化再按下一键。

### 8.3 降档（UEV-10 先例，均有实况证据）

- **UEV-11 → partial**：PPT 文件页签的 ⌘F nudge 在宿主窗口不可达。⌘F 的
  Main 侧来源只有 BPM 实例 webContents 与独立窗口 carrier 的
  before-input-event；宿主窗口渲染的 FILE 页签没有任何 ⌘F 通路（宿主
  renderer 无监听、产品菜单无 ⌘F 加速器；首跑实测无面板/无 FindBar/焦点
  不落输入框，证据 `UEV-11-ppt-host-no-route`）。网页页签 ⌘F 改走真实
  路径（guest BrowserView webContents 的真实按键，`UEV-11-web-guest`）真跑绿；
  PDF 页签零面板/零 FindBar 保持绿。**疑似产品缺口（宿主窗口 ⌘F 路由缺失），
  待裁决；harness 不补产品代码。——已翻全：57d94dbe0 后升回 implemented，
  见 §9。**
- **UEV-15 → partial**：「240px 地板 + 窄档两档」不可达——键盘地板是
  `CANVAS_PANE_MIN_RATIO(0.25) × 1440 = 360px`，restore 也按带钳制
  （canvas-pane.ts）；压窄窗口到 960/1080 触发 POO-398 让位链把右栏整个
  收起（toast「空间不足：右侧栏已收起」+ width=1，fold demo 证据
  `UEV-15-fold-demo`/`UEV-15-narrow-tier-gap` 随场景落盘）。可达子集真跑绿：
  真实键盘地板 360px + 全控件 rect 不出栏 + 真实点击（›/−/关闭）+ 两条
  页码胶囊 aria。两档规则的组件级覆盖在 isolated rect 模型（240/306/360）。
- **UEV-07 关闭断言加强（非降档）**：`waitForGone` 修复后保留更强的
  「面板卸载且不再出现」校验（逐轮采样落盘 `UEV-07-close-poll`）。

### 8.4 疑似产品缺陷（不修，待编排方裁决）

- **宿主窗口 FILE 页签无 ⌘F 通路**（UEV-11 降档根因，见 8.3）。产品行内
  注释设想的「Main 只在焦点于右栏根内时拦截 ⌘F」并未实现；如需达成
  「PPT 页签 ⌘F 开搜索面板」，需要产品侧在宿主窗口（或右栏根聚焦时）补
  ⌘F 拦截→nudge 的路由。
  **【2026-12-22 翻全复核，见 §9】该缺口已由产品修复 57d94dbe0 关闭：生产
  主窗口本就有 `attachHostShortcutListener` 的 ⌘F 拦截（browser-area-manager
  ——harness 的 wm stub 缺 `getMainWindowWebContents`/`onMainWindowCreated`
  两个钩子才让它缺席，五跑补齐）；57d94dbe0 另补的 renderer document
  capture 在挂载 AppShell 的表面会被 ActionRegistry 的 `app.search`
  （mod+f，window capture）先吞——主窗口上用户实际走的是 Main 侧通路，
  该 capture 只在无 AppShell registry 的表面（如 carrier 页）可达。scenario
  门禁断言用户可见结果（面板打开+聚焦输入），不绑内部送达层。

## 9. UEV-11 翻全（2026-12-22，产品修复 57d94dbe0 后真机三连绿）

产品修复 57d94dbe0（useAreaFindBar 内补 document keydown capture：darwin
meta/他端 ctrl、可编辑目标豁免 → handleFindRequested，路由复用既有
web/pptx 分发）落地后，本 harness 只改 harness 侧（场景 + 装配 + 构建定义），
产品代码零改动，UEV-11 由 partial 升回 **implemented** 并真机全绿：

| 轮次 | 结果 | run id | 备注 |
|---|---|---|---|
| 五跑 | PASS 1/1 | `run-20261222-072842-64368` | 首轮全绿，带 `POO449_KEYBOARD_TRACE=1` 键盘追踪 |
| 六跑 | PASS 1/1 | `run-20261222-074102-67095` | 干净复跑（无追踪 env） |
| 七跑 | PASS 1/1 | `run-20261222-074302-80951` | 干净复跑（无追踪 env）——连绿确认 |

证据根 `/tmp/poo449-pane-view-a6d9156c/evidence/`（截图
`UEV-11-ppt-host-find.png`、焦点前提 `UEV-11-ppt-host-focus.json`、键盘
取证 `UEV-11-ppt-chord-keylog.json`）。

### 9.1 本轮修的三处 harness 口径（现象 → 根因 → 修法，均非产品缺陷）

1. **网页腿 guest 发现竞态（二跑）**：host DOM 已见 web 容器时 guest 的
   首次导航仍在途（证据时间戳早于 did-navigate 日志，`guest.getURL()` 停在
   about:blank → `found:false` → 和弦发空）。→ guest 发现改 `until` 轮询。
2. **网页腿 FindBar 残留（三跑卫生修正）**：FindBar 随页签切换仍保持渲染
   （首跑/二跑/三跑一致；首跑 §8.3 的「无 FindBar」note 与它自己的 probe
   数据 `findBar:1` 矛盾——实为上一腿残留）。残留 bar 的自动聚焦输入框会把
   后续宿主 ⌘F 变成可编辑目标（产品捕获按设计豁免）。→ 网页腿收尾真实点击
   bar 自己的 ✕（本地化 aria-label），断言其卸载。
3. **宿主窗口 ⌘F 通路装配缺口（三~五跑定位，五跑修正）**：补齐 harness wm
   stub 的 `getMainWindowWebContents`/`onMainWindowCreated` 两个钩子——
   `BrowserAreaManager.attach()` 靠它们把生产 `attachHostShortcutListener`
   挂上宿主 webContents。此前 stub 缺钩子 → 生产主窗口的 ⌘F Main 侧拦截
   在 harness 缺席 → 注入的 ⌘F（`POO449_KEYBOARD_TRACE=1` 实证：到达
   Main `before-input-event`、`defaultPrevented=no`）被宿主页面 AppShell
   ActionRegistry 的 `app.search`（mod+f，window capture，无 when 子句）
   先吞，进不了任何 document 级监听。装配补齐后 trace 显示
   `key=f meta=true defaultPrevented=yes`——与生产主窗口一致：⌘F（焦点在
   区域内）由 Main 拦截 → `emitNudge('find')` → FIND_REQUESTED →
   useBrowserAreaSync → handleFindRequested → pptx nonce → 面板开 + 输入框
   聚焦。

### 9.2 产品侧观察（如实记录，未改动产品）

- **57d94dbe0 的 renderer document capture 在挂载 AppShell 的表面被
  `app.search`（mod+f）遮蔽**：ActionRegistry 在 window capture 层
  preventDefault + stopPropagation，document capture（含 57d94dbe0 新加的）
  永远收不到 ⌘F。主窗口上用户 ⌘F 实际由 `attachHostShortcutListener` 的
  Main 侧通路服务（面板/FindBar 照常打开——用户可见行为达成）；该 capture
  只在无 AppShell registry 的表面（如 popout carrier 页）可达。
  **连带发现（建议产品跟进）**：`use-area-find-bar.ts` 新加代码直接读
  `process.platform`——生产 renderer bundle 无 define、页面主世界无
  `process`（sandbox:false + contextIsolation:true + bootstrap preload，
  本机探针双向实测 `typeof process === 'undefined'`），该模块在生产主窗口/
  carrier 首次挂载即抛 `process is not defined`（harness 宿主页同因整页
  崩溃，run-20261222-070356-73580 日志为证）。harness 侧以 build define
  对齐仓库既有 build-time define 纪律烘入平台（build.mjs `rendererDefine`）
  绕开；产品侧建议 apps/electron vite.config.ts 补 define 或改走 preload
  暴露的平台标记。

## 10. F-C 终版 HEAD 重采（2026-12-22，POO-450 第三轮审查）

复审指出 §9 的三连绿 build 均含 57d94dbe0（该提交在集成线已被 revert，
33d7e5ced），UEV-11 的取证需在最终 HEAD 重采。POO-450 F-A/F-B 修复落地后
（sourceRef=`2a9a1d3de`；重采时 HEAD 为 `06f1c1a7b`，该提交仅增补本文档、
不改产品代码，sourceRef 对应其 HEAD~1 `2a9a1d3de` 的产品代码），产品通路
未动（⌘F 路由在 Main 侧 `attachHostShortcutListener`），UEV-11 与 REPRO
回归重跑：

| 场景 | 结果 | run id | 备注 |
|---|---|---|---|
| UEV-11 | PASS 1/1 | `run-20261222-090444-59709` | 宿主窗口 PPT 页签 ⌘F → office 搜索面板开 + 聚焦 + 收尾关；`failures: 0, orphan checks: 0` |
| REPRO（6 条零残留门禁） | PASS 6/6 | `run-20261222-090534-67178` | 含 P5 非受控菜单路径；`failures: 0, orphan checks: 0, cleanup errors: 0` |

证据根 `/tmp/poo449-pane-view-a6d9156c/evidence/`（UEV-11 的键盘/焦点取证
沿用 §9 同名文件名落在新 run 目录；REPRO 六条 check 的前后 capture 齐）。
两个 run 的 `runtime.json` `sourceRef` 均为 `2a9a1d3de60a99a9856a1766371a4d2b55bfeb9a`。
UEV-11 状态维持 **implemented**；57d94dbe0 已 revert 的前提下 ⌘F 通路由
Main 侧拦截照常服务（§9.2 的观察不变），产品代码本轮零改动。

> R5 补记（POO-450 第五轮审查 H1–H5 修复轮）：本轮 G1–G5（含 H1 复核
> 保守分支、H2/H3 assistantOwned 发布归属、H4 发布回执、H5 注释收口）全部
> 落在项目文件同步引擎 / 事件通道与文档层，**不触及 UEV-11 的 ⌘F 通路**
> （Main 侧 `attachHostShortcutListener` → `emitNudge('find')` 路由零改动）。
