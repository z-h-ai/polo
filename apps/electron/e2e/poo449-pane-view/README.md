# POO-449 pane-view E2E harness

右栏万能编辑器（第一步「看」）卡的验收/复现 harness：**真实 Electron + 生产
TabShell + 生产 AppShell**（整壳组合挂载，同 poo368 骨架），叠加 U0 的三类
能力——**真实键鼠注入**（`webContents.sendInputEvent`，poo402 范式）、
**body 层探针**（`__harness.bodyLayers()`，Plan §9 的页面内求值版）、
**语言切换**（`__harness.setLang/lang/t`，沿 poo368）。只隔离账号 / 空间 /
会话 / IPC 传输 / 项目数据边界——**不改任何生产代码，不向产品安装夹具内容**。

结构从 `e2e/poo368-sidebar-ux/` 克隆（build/run/main/preload/host/scenarios），
三处先例组合：poo265-browser-unify（真实 BrowserPaneManager +
BrowserAreaManager、独立窗口 carrier、本地 http 夹具页）、
poo261-project-facts（可编程 pc*/pm* 项目 store）、poo304-file-preview
（真实 home 下 `poo449-test-` 前缀工作区、生产读取语义、OS 边界记录器）。

## 运行

从仓库根：

```sh
# U0 修前复现矩阵（真实键鼠，会在屏幕上弹出隔离测试窗口）
POO449_SCENARIOS=REPRO bun apps/electron/e2e/poo449-pane-view/run.mjs

# 单个场景
POO449_SCENARIOS=REPRO-P2B bun apps/electron/e2e/poo449-pane-view/run.mjs
```

退出码 0 = 本轮 pass 的场景全部通过。建议包一层超时：

```sh
perl -e 'alarm 1500; exec @ARGV' env POO449_SCENARIOS=REPRO bun apps/electron/e2e/poo449-pane-view/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO449_BUILD_DIR` | `/tmp/poo449-pane-view-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；落在工作树内直接报错退出） |
| `POO449_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**：每轮运行写独立 `run-<时间戳>-<pid>/`（runtime.json、截图 PNG + `.capture.json` 收据、场景证据 JSON）。显式指定不清理；默认根保留最近 20 个 `run-*` |
| `POO449_SCENARIOS` | 全部 implemented | 逗号分隔场景 id；**`REPRO` 是组别名**，展开为 unit `U0-REPRO` 的全部场景（P1/P2a/P2b/P3/P4） |
| `POO449_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |

## U0 场景矩阵（REPRO 组）

| 场景 | 路径 | 步骤（全部真实键鼠） | Plan 读码预期 |
|---|---|---|---|
| REPRO-P1 | P1 | PPT 页签 → 真实点击页签条右端 ⋯（SimpleDropdown）→ 真实 ⌘1 | 不残留（chrome 卸载，portal 随之移除） |
| REPRO-P2A | P2a | 会话行 ⋯ → 重命名（Radix Dialog）→ 真实点击顶栏首页（预期两次点击语义）→ 再真实点击 | 首次点击落在 z-modal 遮罩只关对话框；第二次切页；无残留 |
| REPRO-P2B | P2b | 重命名开着 → 真实 Tab 把焦点移到对话框内非输入元素 → 真实 ⌘1 | **残留**（Dialog portal 在 body） |
| REPRO-P3 | P3 | 输入框「+」→ 真实 ⌘1 | **残留**（面板根 role=dialog 非可编辑放行；ViewportPortal 落 body，polo 面切首页仅 `hidden` 不卸载） |
| REPRO-P4 | P4 | 打开文件页签 → popOut 独立窗口 → 焦点回宿主页 → 真实 ⌘W | 回首页 + toast（**实测见 EVIDENCE.md**：⌘W 只回首页，carrier 存活；toast 在 carrier 被关闭时出现——场景续段补录） |

基线纪律：场景只硬断言**机械步骤**（层打开、键落地、面切换）；「残留 /
不残留」是**记录值**——`bodyLayers()` 前后输出 + 截图进 `REPRO-P*.json`
证据，并与 Plan 预期比对记 `matchesPlanExpectation`。跑不出或与预期不符
都如实记录，**绝不调探针让结果好看**。

后续单元的场景槽位已按 Plan §9 建好（status `defined`，显式选中会大声失
败）：`pdf.ts`(UEV-05/06)、`pptx.ts`(07)、`markdown-code.ts`(08/09)、
`preview-zoom.ts`(10)、`find-gating.ts`(11)、`legacy-office.ts`(12)、
`popout.ts`(13)、`i18n-narrow.ts`(14/15)、`gates.ts`(16)。

## harness 能力（window.__harness）

- **语言切换**：`setLang(lang)` / `lang()` / `t(key, opts)`（poo368 契约）。
- **body 层探针**：`bodyLayers()` — 扫 `document.body` 的**直接元素子节点**，
  排除 allowlist（`#root`、`SCRIPT/STYLE/LINK`、`vite-error-overlay`、
  `[data-sonner-toaster]`、`section[aria-live]`、
  `[data-body-layer-persistent]`），每层报 tag/class/testid/role/data-state
  /z-index/rect/可见性/文本片段；`body.style.pointerEvents === 'none'`
  （Radix modal 未收）附加 `BODY_POINTER_EVENTS_NONE` 行。**注意**：这是
  harness 自己的独立实现（Plan §9 的页面内求值版），生产侧的
  body-layer-registry / findLeftoverBodyLayers 属后续单元（U1），U0 不
  import、不 stub。
- **焦点探针**：`activeElementInfo()`（tag/testid/是否在 dialog 内）——⌘1
  的 `isEditableTarget` 门的问题就靠它回答。
- **真实键鼠**（`scenarios/helpers.ts`，主进程侧）：`pressChord`（⌘1/⌘W/Esc
  等，accelerator 词表）、`clickAt` / `clickSelectorReal` /
  `clickVisibleReal` / `hoverSelectorReal`（读真实 rect 再
  sendInputEvent）。poo368 的 `domClick` 与 poo392 的页内 `pressKey` 是
  合成事件，不进 Chromium 输入管线，不能证明层叠/遮罩语义——U0 一律真实。
- DOM/几何探针、toast 探针、页签/面板状态（paneProbe/carrierProbe）沿
  poo368。

## Main 侧的决定

- **不装应用菜单**（`Menu.setApplicationMenu(null)`）：⌘W/⌘1 必须作为普通
  keydown 到达渲染层 TabShell（原生 accelerator 会截走按键、测错层）。
  右键菜单 popup 中性化保留（poo368 纪律）。
- **运行时稀疏渲染门夹具**：101MiB `.pdf`（合法 PDF 头 + truncate）与
  26MiB `.xlsx`（PK 头 + truncate）在启动时于隔离工作区生成，**不提交**；
  渲染门按文件大小判定（stat 在 parse 之前），内容不需要可读——README 与
  代码注释均已写明。
- 工作区夹具布局：提交的 fixtures 以中文文件名铺进
  `<home>/poo449-test-*/fixtures/`（`预算汇报-12页.pptx`、`指南-60页.pdf`
  等），收尾只删严格 `poo449-test-` 前缀目录。
- 崩溃场景遗留的 Radix 层：reset 阶段做一轮合成 Esc 清扫（poo368 只清设置
  面，本 harness 额外清 body 层并记 cleanupErrors）。

## 夹具（fixtures/，提交二进制；全部合成样例，无真实用户数据）

| 文件 | 内容 | 生成方式 |
|---|---|---|
| `guide-60p.pdf` | 60 页，每页 "Page N"，无目录 | reportlab（`tools/make-fixtures.py`） |
| `guide-toc.pdf` | 10 页，3 级书签指向不同页 | reportlab outline |
| `deck-budget-12.pptx` | 12 页，「预算」在第 3、7 页 | **手工 OOXML zip**（见下） |
| `outline-notes.md` | H1/H2/H3 大纲 | 手写 |
| `sample-code.ts` | 60+ 行示例 TS | 手写 |
| `legacy-report.doc` | 真实 Word .doc（Composite Document） | `/usr/bin/textutil -convert doc` |
| `legacy-sheet.xls` | 真实 BIFF8 .xls（CDFV2 Microsoft Excel） | 仓库树内 SheetJS `bookType:'biff8'`（`tools/make-xls.mjs`） |
| ~~`legacy-deck.ppt`~~ | **未生成**：本机 LibreOffice 不可用 | 见「偏差」 |

**偏差（相对 Plan）**：Plan 假设 `/opt/homebrew/bin/soffice` 可用——wrapper
文件存在但其目标 `/Applications/LibreOffice.app` 缺失，caskroom 的 app
bundle 也是指向同一路径的悬空符号链接。影响：

1. `deck-budget-12.pptx` 改为手工最小 OOXML zip（presentation/master/
   layout/theme/12 slides/docProps 全部件；已由真实 Electron 内的
   pptx-renderer 渲染验证）。它的打开/搜索/渲染验证由 U6a 的 isolated 测试
   与 REPRO-P1 的真实渲染承担。
2. `legacy-sheet.xls` 改用仓库已有 xlsx@0.18.5（SheetJS）的 BIFF8 writer。
3. `legacy-report.doc` 改用 textutil 直转 .doc（真实 Word 97 格式）。
4. `legacy-deck.ppt` 无法合成（没有 BIFF ppt writer）；UEV-12 的 .ppt 分支
   本就按能力探测设计为 `unavailable` 面。U10 的 go/no-go spike 需把这条
   记为「本机不可用」，不要在 U10 里再试 soffice。

重新生成：`python3 tools/make-fixtures.py <输出目录>`，产物拷回 `fixtures/`。

## 类型检查

```sh
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo449-pane-view/tsconfig.harness.json
```

## 与 poo368 的差异清单（审查用）

- `run.mjs`/`build.mjs`：env 前缀 `POO449_`、目录名、无 canvas-bundle 步骤；
- `preload.ts`：eventMethods 补 5 个本基线新增订阅
  （onMenuCloseTab/onMenuToggleSessionList/onPcUploadProgress/
  onProjectPromptDraftProposed/onProjectSkillDraftProposed——缺
  onMenuCloseTab 时 TabShell 挂载即崩）；
- `main.ts`：无应用菜单、稀疏渲染门夹具、夹具布局、REPRO 组别名、reset 的
  body 层清扫、场景超时 180s、无 canvas 夹具面；
- `pages/host.tsx`：+`bodyLayers()`/`activeElementInfo()`，其余同 poo368；
- `fixture-data.ts`：资产表换成 poo449 夹具（md/ts/pptx/pdf 行 + 1 trashed）；
- `scenarios/`：helpers 增真实键鼠族 + bodyLayers/setLang 导出；residue.ts
  为 U0 复现矩阵；其余 9 个场景文件是占位（status 'defined'）。
