# POO-585 sidebar-header E2E harness

右侧栏顶部重排（收成两行）卡的验收/复现 harness（U12 单元）：**真实
Electron + 生产 TabShell + 生产 AppShell + 生产 BrowserAreaChrome/
BrowserAreaNavRow/各查看器**（整壳组合挂载，沿 poo368/poo449/poo450 骨架），
叠加三类能力——**真实键鼠注入**（`webContents.sendInputEvent`：pressChord /
clickAt / clickSelectorReal / 真实右键 / 真实 char 打字）、**合成
`file_edit_result` 会话事件注入**（走既有 `onSessionEvent` 订阅——不是新协议
通道、不进页签协议白名单，genui 隔离先例）、**真实写管线**
（`fileWriteText`/`fileEdit` 由 main 经生产 `writeTextFile`/`dispatchFileEdit`
在隔离工作区上服务）。只隔离账号 / 空间 / 会话 / IPC 传输 / 项目数据边界——
**不改任何生产代码，不向产品安装夹具内容**。

结构从 `e2e/poo450-universal-editor/` 克隆（= poo449-pane-view + 编辑器写管
线），POO585_* 环境变量同款。二进制文档夹具复用 poo449（pptx/pdf）与
poo304（docx）的已验证 fixtures；PNG 由 main 启动时生成（纯 zlib，无依赖）。

## 运行

从仓库根（Electron 实跑归**验收**；本机验证 = tsc + build + 场景实跑）：

```sh
# 全部 SBH 场景（默认 = 全部 implemented）
bun apps/electron/e2e/poo585-sidebar-header/run.mjs

# 单个场景
POO585_SCENARIOS=SBH-01 bun apps/electron/e2e/poo585-sidebar-header/run.mjs

# 建议包一层超时
perl -e 'alarm 2400; exec @ARGV' bun apps/electron/e2e/poo585-sidebar-header/run.mjs
```

退出码 0 = 本轮全部场景通过（另有 orphan check / 未认领 OS open / 场景外
console error 的全局失败闸）。

环境变量（`POO585_` 前缀）：`POO585_SCENARIOS`（逗号分隔场景 id）、
`POO585_BUILD_DIR`（构建产物目录，默认 /tmp/poo585-sidebar-header-<hash>，禁
止落在工作树内）、`POO585_EVIDENCE_DIR`（证据根目录，默认
`<build>/evidence`，每轮写独立 `run-<时间戳>-<pid>/`）、`POO585_SOURCE_REF`。

## SBH → 场景映射

| SBH | 场景（scenarios/） | 覆盖 |
|---|---|---|
| SBH-01/02/21 | two-rows.ts `SBH-01` | 项目/本机 pdf+image+markdown+html 两行同构、来源灰字分态、去查看器头部（文件名全程唯一）、消失组 testid=0、第二行无裁切、悬停 title 无缓存路径 |
| SBH-22 | two-rows.ts `SBH-22` | PPT 第二行 = 缩略图+搜索+页码胶囊（430 全量含 /N）+合并缩放、无独立适合宽度；Word 第二行 = 合并缩放 |
| SBH-16 | two-rows.ts `SBH-16` | 条目/missing/无法预览（本机·项目）来源分态 + 「⋯」仍在 |
| SBH-25 | two-rows.ts `SBH-25` | code/json「复制全部」在「更多」且剪贴板生效；纯文本可编辑第二行 = AI 标记+保存+同步芯片 |
| SBH-07 | tabs.ts `SBH-07` + `SBH-07-GUARD` | 单文件占满/多文件均分、悬停两行 title、真实右键菜单（本机三项/未绑定与条目仅关闭/missing=复制路径+关闭）、点关闭真实关闭 |
| SBH-05/06 | menu.ts `SBH-05` | 项目/本机/渲染文档「⋯」菜单分组顺序+分隔线+条目合集 |
| SBH-24 | menu.ts `SBH-24`（+two-rows/tabs 的守卫段） | 未绑定单项、missing 单项、条目单项 |
| SBH-10 | zoom.ts `SBH-10` | 点进查看器后 ⌘+/−/0 一次一档（pdf/image/office），图片不双触发 |
| SBH-11 | zoom.ts `SBH-11` | PDF 100%→200% canvas 宽比 ≈2、200% 左缘不悬出、控件显示 200%；聊天侧块基线记录 |
| SBH-14 | narrow.ts `SBH-14` | 400/300/240 真实 sash 键进窄：来源让位、页码去总数、缩放紧凑→迷你、开关隐藏、无裁切无换行（对 d8-{400,300,240} 定案图） |
| SBH-15 | narrow.ts `SBH-15` | 注入 3 条助手改动记录：430（带目录开关）紧凑徽标+数字、来源让位、缩放左侧、仍可点开；240 同compact不裁切 |
| SBH-08/19 | popout.ts `SBH-08` / `SBH-19` | 画中画图标、独立窗口两行（data-host=popout）、末尾＋+放回；480 最小宽可用不破版、「⋯」可开 |
| SBH-17 | theme-visual.ts `SBH-17` | 深/浅主题两行+「⋯」菜单截图 + 几何护栏 |
| SBH-18 | theme-visual.ts `SBH-18` | ×7 语言来源/菜单/新建页签文案完整不破行；ja/de 抽查统一词条与 Finder 插值 |
| SBH-12 | editor-flow.ts `SBH-12` | 编辑态第二行芯片（保存/开关在 row-2 portal）、无格式条 |
| SBH-13 | editor-flow.ts `SBH-13` | 内嵌 HTML 所见即所得可见、WYSIWYG↔源码+编辑往返不丢、script 反例不执行且安全显示 |

不在本 harness 范围：SBH-03/04（poo368 + live-admin 既有套件）、SBH-09
（ImagePreviewOverlay.isolated）、SBH-20（既有用例同步，U1–U11 的
isolated/更新套件）。

## 偏差与首跑实录（复查参考）

- **SBH-25 JSON 面（复查修正已落地，旧偏差作废）**：本地 code/json/text 仍
  在 FileEditorMount 的 `localPreviewFormat` 下映射成 text → 纯文本**可编辑**
  面（poo450 直编辑，POO-585 保持不变）。复查落地后场景改走**项目回收站里
  的 trashed json 资产**（`as-585-config-json`，读 workspace 的
  `配置样例.json` 小夹具）：资产非 active → `projectPolicy` 裁定
  `directEditMode 'none'` → 直编辑面让位，只读 JSONPreviewOverlay 真挂载并
  发布 copy-all —— 只读由资产状态决定，与体积无关，不再需要 10MiB 大 JSON。
  复制目标断言为 `JSON.parse` 后按 2 空格重新序列化的文档（前缀/长度同时
  证明发布者是 JSON 面而非 code 兜底）。另加「两个只读 code 页签来回切换」
  的交接腿（11MiB 本机只读 .ts ↔ 回收站项目 小 .ts 资产——同组件同 id
  'copy-all'，key={path} 同提交卸载+挂载），终态菜单复制钉住当前页签内容；
  切换之间等 `pre.shiki` 就绪（每次挂载都全文重高亮，盲等会并发堆积高亮、
  渲染进程假死——首跑实录卡死到 300s 场景超时）。
- **SBH-25 纯文本第二行芯片（复查更正口径）**：保存状态芯片是暂态的且 AI
  注入的记录停在捕获相位、不触发自动落盘 —— 场景改为真实键入一个字符弄脏
  文件再 until-then-check（SBH-12 同款纪律）；「同步状态芯片」原断言要求它
  在本机纯文本页签上出现 —— 但 SyncStatusChip 只在项目绑定的文件上渲染
  （`hasProject` 需要 FileEditorMount 的 `options.project`，本地页签从不
  携带），对本页签种类不可能成立，改为「不渲染」口径。
- **SBH-25 剪贴板确定性（首跑实录）**：文件页签的 WebContentsView 持有
  document 焦点，合成的 sendInputEvent 点击不恢复焦点 —— Chromium 拒绝未聚焦
  文档的 `navigator.clipboard.writeText`（NotAllowedError，clip-diag 证据：
  hasFocus=false → NotAllowedError）。`assertCopyAllInMenu` 每次尝试先真实
  聚焦宿主并轮询 `document.hasFocus()`，再用探针写使陈旧剪贴板内容失效，
  复制后校验；未命中整轮重试（最多 3 次，诊断逐轮落证据）。
- **SBH-16/24 未绑定引用来源**：复查修正已落地（POO-585 复查）——
  `fileTabSourceLabel`/`fileTabHoverTitle` 先判 `polo-ref://` 未绑定标记再看
  mirror 的 `file.state`，未绑定引用（含无法预览的项目 zip）来源灰字 = 空、
  悬停只给文件名；SBH-16/24 已回到严格口径断言（证据
  SBH-24-unbound-label.json / SBH-16-unpreviewable-project-label.json 现记
  空灰字）。
- **SBH-13 WYSIWYG 空文档**：复查修正已落地（POO-585 复查）——根因是
  `toggleToWysiwyg` 在非源码相位也从陈旧的 `sourceDraft`（初始 ''）播种，
  守卫对空串放行 → 面被重播成空文档。现在该开关只在源码相位消费
  `sourceDraft`（所见即所得下点击 = 幂等空操作）；场景已去掉「先切源码」
  绕行，直接断言装载后立即点 WYSIWYG 内容不丢。
- **SBH-07 右键菜单**：真实右键 sendInputEvent 在本壳不打开 Radix
  ContextMenu（首跑实录），场景以真实右键先行、合成 `contextmenu` DOM 事件
  兜底，两条路径都记录。
- **SBH-14 几何**：d8 的 240/300 需要工作台几何（会话列表收起 + 窗口收窄），
  场景以真实拖拽收列表、按 0.25 ratio floor 求解窗口宽度后真实拖页签 sash
  到位；d8-{400,300,240} 终态全对齐。

## 夹具（fixtures/，提交；全部合成样例）

| 文件 | 内容 | 来源 |
|---|---|---|
| `guide-toc.pdf` / `guide-60p.pdf` | 10 页带书签 / 60 页 | poo449（reportlab） |
| `deck-budget-12.pptx` | 12 页手工 OOXML | poo449 |
| `probe-docx.docx` | 真实 docx | poo304 |
| `outline-html.md` | H1/H2 + 内嵌 div/em/strong/注释 + script 反例 | 本 harness 手写 |
| `plain-outline.md` | H1/H2/H3 大纲（SBH-23 大纲开关） | 本 harness 手写 |
| `sample-code.ts` / `sample-data.json` | 代码 / JSON 只读面 | poo449 / 手写 |
| `plain-notes.txt` / `archive.zip` | 纯文本可编辑面 / 无法预览面 | 手写 |
| `sample-photo.png` | 480×320 PNG | main.ts 启动时生成（不提交） |

## harness 能力（window.__harness + ctx）

- 语言切换 `setLang/lang/t`；主题切换 `setTheme`（ThemeProvider）。
- `editorSnapshot(path)` / `fileEditorNodes()`：生产 fileEditorRegistry 读口。
- `ctx.injectFileEditResult`：合成会话事件（raw changes 或经生产引擎 apply）。
- REAL 键鼠：`pressChord`（⌘+/−/0/⌘Z…）、`clickAt/clickSelectorReal/
  clickVisibleSelectorReal`、真实右键（tabs.ts 场景内联）。
- 两行探针：`twoRowProbe`（行存在/来源灰字/消失组 testid/顶区去重计数）、
  `row2ClipAudit`、`setPaneWidth`（真实 sash 键进窄，UEV-15 纪律）。

## 类型检查

```sh
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo585-sidebar-header/tsconfig.harness.json
```
