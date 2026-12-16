# poo221-chat-layout（POO-221 A 级证据 harness）

真实 Electron + **生产 `TabShell` + `AppShell`** 的布局证据钉子。同一份 harness 代码分别放进
「基线 worktree（产品代码未改）」和「任务 worktree（产品代码已改）」构建运行，产出
POO-221「改动前 / 改动后」逐状态可 diff 的截图与量测。仿既有配方
`apps/electron/e2e/poo196-project-context/`（build/preload/fixture 骨架来自它，场景矩阵重写）。

## 运行

```bash
node apps/electron/e2e/poo221-chat-layout/run.mjs          # PHASE=before（默认），采集不断言
POO221_PHASE=after node apps/electron/e2e/poo221-chat-layout/run.mjs   # 采集 + 验收断言（任一失败退出码非 0）
```

可调环境变量：

- `POO221_BUILD_DIR`（默认 `/tmp/poo221-chat-layout/build`）
- `POO221_EVIDENCE_DIR`（默认 `/tmp/poo221-chat-layout/evidence`）
- `POO221_PHASE=before|after`（默认 before）
- `POO221_VIEWPORTS=1080x895,1024x768`（调试过滤）
- `POO221_STATES=default,focus-mode`（调试过滤，含 `compact-700` / `dark-1080` / `three-tabs-hover` / 首进四组）
- `POO221_RESTART=1`（POO-240 U5）：重启两段式——同一 profile 连续两次 Electron spawn（`first` 首进 → `reentry` 再进），跑完删 profile；**首段 spawn 前先清一次该 profile**（上次运行被超时杀掉会留下残留 marker 与页签快照，直接跑 reentry 会假绿）
- `POO221_PROFILE_DIR` / `POO221_KEEP_PROFILE=1`：profile 覆盖与保留（重启流程内部使用；普通单次运行的 profile 在退出时删除）

输出：`<EVIDENCE_DIR>/<phase>/<视口>/<状态>.png` + 同名 `.json`；根下 `summary.json`
（全部 capture 的量测汇总，`PHASE=after` 时带 `acceptance` 块）与 `runtime.json`
（`source_ref` = `git rev-parse HEAD`、Electron 版本、host 页 URL、运行期 console error/warn）。
POO-240 U5 起**两相位共用证据目录时**，每次运行同时把 `summary.json` / `runtime.json`
写进 `<EVIDENCE_DIR>/<phase>/` 一份——后跑的相位不再覆盖前一个相位的根下汇总。

## 场景矩阵

每视口（`BrowserWindow.setContentSize` 使 `innerWidth×innerHeight` 精确相等）依次：

| 状态 | 驱动方式（生产通道） |
|---|---|
| `default` | 加载后不动；工程 tab 经生产 `openProjectTabAtom` 打开，会话经生产 `navigate(routes.view.allSessions(sessionId))` 聚焦 |
| `list-hidden` | 真实 ⌘B（`webContents.sendInputEvent` metaDown+key b，`view.toggleSidebar`），等量测稳定（轮询，≈6s 上限）；截图后再按一次恢复。**场景名已名不副实（POO-240 U5 D14 注）：在本夹具空间它展开的是侧栏，不是隐藏**——id 保留基线取名，语义以 JSON 为准 |
| `right-pane-open` | 翻转 AppShellContext 的生产字段 `filePreview`/`filePreviewVisible`（见下） |
| `files-view` | 真实鼠标点击 `[data-testid="pc-tab-files"]`，等文件库渲染；Esc 退回消息视图——按**可见性**判定（files 控件不再激活且消息视口高度 >0；文件库/消息视图常驻挂载、只翻 `hidden` 类，行元素不离开 DOM）；`pc-tab-messages` 不存在（桌面 Tab 行退役）时兜底再点一次 `pc-tab-files`（激活态再点即回消息） |
| `list-overlay` | 仅当 `[data-testid="chat-session-list-toggle"]` 存在：点击开浮层→截图→Esc 关→再开→点消息区空白关；不存在则记 `skipped:true`。开/关判定读浮层元素 `[data-session-list-overlay][data-state="…"]`（开还要 computed `visibility !== 'hidden'` 且 `pointer-events` 非 none；按钮只带 `aria-pressed`，没有 `aria-expanded`——FX3 前探针误读后者） |
| `focus-mode` | 点击 `[data-testid="chat-focus-toggle"]` → 截图（内容头缺席按文本探针判定：桌面 PanelHeader 整体卸载 → `contentHeaderTitle` 与 `focusTogglePressed` 均为 null，`headerRows` 仅作信息——面板栈 8px 垂直溢出内边距会被行扫描计成第二行）。进入判定读产品自带的 `[data-workbench-focus="true"]` 标记（任务树 D9 整体卸载 header，按钮自身已不在 DOM，aria-pressed 探不到——FX3 前该探针误记 `setupFailed`）；基线树 header 不卸载，回落读按钮 `aria-pressed`；Esc 探测是否退出（结果记 `focus-mode-dismiss.json`），随后用同一按钮退出 |
| `three-tabs` | 测试钩子 `window.__poo221.openTabs()` 经生产 `openProjectTabAtom` 追加两个项目 tab（夹具空间为 enterprise，Polo tab 不入条——条内即 3 个项目 tab，FX3 前探针误按含 Polo 的 ≥4 计数）→ 截图；hover 态把鼠标 `mouseMove` 到一个非活动 tab 中心再截图，并记录每个 tab × 按钮的 computed `opacity`。**前提判定（POO-240 U5 D12；POO-393 U1 更新）**：先确认 `data-active-tab="project"` 已挂载（POO-393 U1 起顶栏常驻，回首页走标签条自带的 `topbar-home-tab`；旧 `[data-project-frameless]` 标记与左上角返回首页钮已退役），缺壳或壳在而 Home 页签点不到都记 `setupFailed`（`skipped` 只留给树上完全没有入口的情形） |
| `first-entry-new-member` | POO-240 U5 首进·企业新成员：加载带 `?entry=first-entry-new`（host 页**停在首页**，不自动开工程 tab），生产 hook 触发 `pm:ensureDefaultProject`；夹具应答空列表 + `{outcome:'created', project, targetProjectId}`。采三张：首屏（transient——就绪探针只等 `home-projects` 区块挂载，捕到的是 ensure 应答落地**之前**的「判定中」加载骨架帧，不做前后文本对照）、稳定后（项目页签落地 + 顶栏常驻 + composer + 空对话面正向标记）、`-home-return`（生产标签条 Home 页签回首页后的标签条与项目区；按钮不存在的树如实记 notRun，不进 ok） |
| `first-entry-existing-member` | POO-240 U5 首进·企业老成员：列表一条已有项目，ensure 应答 `{outcome:'none', reason:'observed'}`；落在首页，采首屏 + 稳定后（量测与 before 相位对照进 acceptance） |
| `first-entry-create-failed` | POO-240 U5 首进·创建失败：列表空，ensure 应答 `{outcome:'aborted', reason:'create-failed', errorCode:'prj_service_unavailable'}`（P7 的 aborted **结果**，不是抛错）；落在首页，断言无 dialog/alert、项目区不是错误面 |
| `first-entry-restart` | POO-240 U5 首进·重启（`POO221_RESTART=1` 专属，两段）：第一段「first」= 首进落地（同新成员），夹具把 marker 写进 profile 内 `fixture-default-project-marker.json`，收尾滞留 2.5s 让 localStorage 页签快照落盘；after 相位下复用新成员那组条目验收本段（此前该段无任何验收） |
| `first-entry-restart-reentry` | 重启第二段「reentry」：同一 profile 重新 spawn（首加载不清 localStorage → TabShell 快照恢复页签、强制回首页）；夹具按 marker 应答 `{outcome:'none', reason:'marked'}`；断言首页「默认项目」卡片、标签条里的项目页签、无空态闪现 |

**首进夹具机制（POO-240 U5）**：场景切换在 `main.ts` 的 `fixture-pm`（inline 桶只放常量应答；所有应答正常 resolve——「创建失败」是 P7 的 `aborted` 结果而非抛错，若需要拒绝走 `polo-rpc-code:` 标记）。每次 `pm:ensureDefaultProject` 的入参（scope 形状 + name）与应答、以及 `pmListProjects` 次数，按加载期记录进首进各 JSON 的 `firstEntry.ensureCalls` / `listCalls`。「还没有项目」闪现由模块求值期预置记录 + dom-ready 注入的 MutationObserver 记录（`firstEntry.flash.appeared`；Observer **安装成功时往记录写 `observerInstalledAt` 时间戳**，断言读它——缺时间戳即 Observer 没装上，相关条目记 notRun），同时采样活动页签切换时间线（`flash.activeTabTimeline`，含 atom 真值）。首进探针还直读 Plan 点名的「判定中」atom（`firstEntry.probe.entryAtom`）。每次进入恰好触发一次 ensure（产品 hook 在 TabShell isReady 后调用）。两条时序设定（实测定位，见下「已知差异」；都是**模拟生产时序**的事实记录，每份首进 JSON 的 `firstEntry.timing` 带 `ensureAnswerDelayMs` 与 `sessionsSeeded` 两个值）：**首进场景的 ensure 应答延迟 600ms**——真实命令有列表+创建的网络往返，夹具用同量级延迟让落地顺序贴近生产（即时应答曾让落地先于 NavigationContext 的初始路由恢复 `navigate(allSessions)` 而被拉回，是夹具时序伪影）；**首进加载不预置种子会话**（企业新成员本就没有会话；种子会话会喂给初始路由恢复的自动选择，把工程 tab 拉进条——不预置时初始路由恢复天然无会话可选，与 600ms 延迟互不依赖）。

回归（各一张）：`compact-700`（视口 700×800，`[data-compact]` 存在）、`dark-1080`
（`?theme=dark`，视口 1080×895）。

每张 capture：截图前后各跑一次可见文本探针（会话标题 / TopBar 活动 tab 文字 / 第一条
用户消息前 40 字 / 两个 toggle 的 `aria-pressed` / composer placeholder），JSON 记
`textsBefore` / `textsAfter` / `sceneStable`；`sceneStable=false` 或运行期出现任何
console error 都让该 capture `ok:false`。

## 量测探针（写入每份 JSON 的 `measures`）

- `viewport`：`innerWidth/innerHeight/devicePixelRatio`
- `topbar`：`[data-testid="app-topbar"]` rect
- `messageViewport`：**运行时探测**——从任一条 `P221Q…` 消息文本节点向上找第一个
  `overflow-y: auto|scroll` 祖先；记录 `top/bottom/height` 与 `height/innerHeight` 百分比
- `composer`：从 `[data-tutorial="chat-input"]` 向上找**最外层**带边框/非透明底且高度
  <400px 的容器（含工具栏的输入框整体）
- `chatColumn` / `navigator` / `sidebar` / `rightPane`：`[data-panel-role=…]`、
  `[data-right-sidebar-pane="true"]` 的 rect
- `headerRows`：内容面板水平中心、topbar 底到消息视口顶之间，用 `elementFromPoint` 逐
  像素扫描得到的「不同元素 top 边界」个数（Tab 行 / 徽章行退役证据）
- `compact`：`[data-compact]` 是否存在；`material`：`documentElement.dataset.clientMaterial`

## PHASE=after 的验收断言（`summary.json.acceptance`，任一失败退出码非 0）

- `1080×895` 与 `1024×768` 的 `default`：`messageViewport.height/innerHeight ≥ 0.70`
- `right-pane-open`（1080/1024）：`chatColumn.width ≥ 560`
- `1440×900` 的 `default`：`messageViewport.height ≥` 同目录 `before/1440x900/default.json`
  的值（before 不存在则跳过并标注）
- `focus-mode`（三视口）：topbar 不可见、navigator 宽 0、rightPane 宽 0、内容头整体卸载
  （取该 capture 的 `textsBefore`：`contentHeaderTitle` 与 `focusTogglePressed` 均为 null；
  `headerRows` 仅作信息，面板栈 8px 垂直溢出内边距会被行扫描计成第二行）。
  POO-240 U5（D9）：该功能被 POO-249 移除后条目记 `retired`，`pass:false` + `retired:true`——
  不再是 `pass:true` 的恒真项；`allPass` 仍只算 evaluated 条目，裁决不变
- `compact-700`：`[data-compact]` 存在且 capture ok
- `no-setup-failures`：任何 capture 都不带 `setupFailed`（某状态没到达前提即整体失败；
  `skipped:true` 的场景——该树不存在对应入口——不算失败）
- **POO-240 U5 首进断言（只加不改）**，1440×900 与 1080×895，读各稳定后 capture 的
  `firstEntry` 探针记录（探针在**截图抓帧后立刻读**——JSON 与 PNG 同帧）：
  - 企业新成员：ensure 恰好一次、入参带 `organizationEnterpriseId`（夹具 `ent-apollo-01`）且
    name 非空；落在默认项目（`data-active-tab="project"` + 顶栏常驻（POO-393 U1）+ composer 在（`data-tutorial="chat-input"`，
    FreeFormInput.tsx:2080）+ 内容头标题含「默认项目」）；
    空对话面区分性标记：`[data-testid="project-composer-help"]`（项目作曲「输入帮助」图标，
    FreeFormInput.tsx:2366——只在 projectComposer 模式渲染，即「有项目页、无会话」）。
    `[data-testid="project-entry-empty"]`（对话空态面本体 ProjectConversationEmptyState.tsx:447）
    **不区分**——首页也在，只作上下文记录；composer 经 FreeFormInput 挂载，缺席的只是
    ChatInputZone 的 `data-testid="chat-input"` 包装（ChatInputZone.tsx:168）；
    整个进入过程 `home-project-empty` 从未出现（flash.appeared=false，且 flash 记录带
    `observerInstalledAt` 安装时间戳——Observer 未装上记 notRun，不算 pass）；
    生产标签条 Home 页签（`topbar-home-tab`）回首页后标签条里有「默认项目」页签
  - **home-return 显式验收（`first-entry-new-member-home-return-clean`）**：返回首页后
    `flash.appeared === false`（全程没有出现「还没有项目」；同样要求 `observerInstalledAt`
    在，缺戳记 notRun——不闪子句不许空过）、稳定态 `homeProjectEmpty === false`
    且 `homeProjectCards >= 1`（「默认项目」卡片在，firstCardTitle 含「默认项目」）、
    `homeReturn.clicked === true` 且真的回到首页、标签条留有「默认项目」页签。
    缺记录或缺 capture 一律判红（不记 ok）。机制（产品侧已修，归因见「已知差异」）：
    目录读早于首进落定时按过期处理——显示骨架并补读一次，harness 按结果钉住「不闪 + 卡片在」
  - 企业老成员：落在首页（topbar 在、`data-active-tab` 非 project、非空态面、卡片 ≥1）；ensure 入参同上；
    settled 量测（topbar/chatColumn/navigator/sidebar）与同目录 before 相位同一状态一致
  - 创建失败：落在首页；无 `dialog[open]` / `[role="dialog"]` / `[role=alertdialog]` /
    `[role=alert]` / `[data-sonner-toast]`（`[role="dialog"]` 是产品自己的弹窗信号——
    AppShell.tsx:1318 就按它短路轮询；sonner Toaster 的 toast 节点带 `data-sonner-toast`）；
    探针同时记录**命中的是哪个选择器**（`probe.dialogHits`），变红时直接看命中项；
    项目区是空态面或卡片、不是错误面；ensure 入参同上
  - 重启（`POO221_RESTART=1`，两段各跑自己的 acceptance）：**first 段**复用新成员那组条目
    验收本段 `first-entry-restart-settled`（ensure 一次 + 落地默认项目 + 空对话面标记 +
    无空态闪现；本段必须保持快照原样，故无 home-return 条目）；**reentry 段**：ensure 恰好一次且
    应答 `none/marked`（夹具 marker 在 profile 内）；首页有「默认项目」卡片；标签条留有项目页签；
    无空态闪现（同样要求 `observerInstalledAt` 在，缺戳记 notRun）。
    重启段（first/reentry）不跑既有验收矩阵——它的 captures 只有它自己
  - before 相位的头条数字：基线树**有**回首页入口（POO-249 的「× = 返回首页」旧钮，
    POO-301 换成左上角 `project-home-button`，POO-393 U1 起退役——回首页一律走标签条
    Home 页签 `topbar-home-tab`）——基线树缺的是首进入口本身，
    entry 不落地工程 tab，按钮不在屏上，home-return 走 `recordStateUnavailable` 记
    **`skipped`**（不产出截图，不进 ok/evaluated；before 相位 skipped 头条 +1/视口，
    新成员跑两个视口即 +2）。after 相位落地后按钮在屏上，照常 evaluated；
    after 树上若出现 skipped 的 home-return，home-return-clean 验收仍判红

`PHASE=before` 只采集不断言。

## POO-240 U5 的 harness 收尾项（U8-G 复审遗留）

- **等稳定改为截图前轮询量测探针**（D8）：固定延时（capture 前的 280ms、⌘B 后的 800ms、
  中性点驻留后的 900ms）全部换成「连续两次 MEASURE 探针结果相同（间隔 ≈250ms，上限 ≈6s）」；
  超时只告警不失败，sceneStable 文本对照继续兜底。截图后 150ms 的 textsAfter 间隔保留——
  它是漂移探测器，不是等稳定。
- **两相位共用证据目录**（D10）：每次运行同时写 `<phase>/summary.json` 与 `<phase>/runtime.json`。
- **profile 退出即删**（D11）：普通单次运行结束删 userData 目录（≈1.7MB/次）；重启流程由
  run.mjs 在两段跑完后删。
- **中止路径**（D13）：排定但没产出 capture 记录的条目记 `notRun`（`captureNotRunCount`），
  不算 evaluated。
- **注释对齐**（D14）：`list-hidden` 实际按的是 ⌘B（`view.toggleSidebar`）——在本夹具空间
  （工程 tab 打开时侧栏折叠）它做的是「展开」，场景 id 保留基线取名不改，语义以 JSON
  记录为准（见下「基线」节）。

## POO-240 U5 独立审查修复（review round 2）

- **探针与截图同一帧**：首进各 capture 的 `firstEntry` 探针不再由 runner 预读，改由
  `capture()` 在 `capturePage` 抓帧后立刻读（`probeAfterShot`）——JSON 证据与 PNG 是
  同一渲染帧；旧的「稳定前先读探针、capture 再等稳定再截图」顺序已全部移除。
- **home-return 显式验收**（新增 `first-entry-new-member-home-return-clean`，见验收节）。
- **`flashInstalled` 名实相符**：旧的 `Boolean(probe.flash)` 只是「host.tsx 每次加载必有的
  预置记录存在」，不是 Observer 装上了；现在安装成功时往记录写 `observerInstalledAt`
  时间戳，断言读它，缺失记 notRun。`window.__poo221FlashObserved`（写了无人读）随之移除。
- **「无弹窗」探针补盲区**：选择器加 `[role="dialog"]`（产品自身的弹窗信号）与
  `[data-sonner-toast]`（Toaster）。
- **就绪条件修正**：首进就绪改等 `home-projects` 区块（挂载即带加载骨架）或已落地的
  项目壳（`data-active-tab="project"`，POO-393 U1 前写法为 frameless 根标记）——旧条件等 `home-project-create`，该按钮在夹具空间永不渲染（宿主 context
  不提供 `onOpenCreateProject`），停在首页的场景每视口白等 15s（每次运行四次 WARN），
  落地场景的首屏也因此只拍到落地后。修正后首屏是真正的过渡帧（判定中骨架）。
- **重启 first 段验收**：复用新成员那组条目验收 `first-entry-restart-settled`。
- **首页旧账更新**：「创建失败骨架永不释放」已由产品修复（4e4b196e6），见「已知差异」。
- **杂项**：`run.mjs` 重启首段前清 profile；home-return 未走返回路径记 skipped（见
  下方复审跟进）；`tabIdWrites.via` 注释改为常量标签事实；600ms/不预置会话改为
  「模拟生产时序」事实描述并记入 `firstEntry.timing`；空对话面补正向标记断言。

## POO-240 U5 复审跟进（review round 3）

- **home-return 的 before 相位口径改 `skipped`**：之前记 notRun 但记录带 PNG+path，
  与 D13「没产出 capture 记录」的定义不符，日志还打成 CAPTURE FAIL。现走
  `recordStateUnavailable`（无 PNG、not-evaluated、日志 CAPTURE SKIPPED）——按钮不在
  屏上是因为该相位 entry 不落地工程 tab（基线树**有**按钮，three-tabs 就点得到），
  属「树上/该相位无入口」的既有 skipped 分类。before 相位 skipped 头条 +1/视口
  （新成员两个视口共 +2）；after 树上若出现 skipped 的 home-return，
  home-return-clean 验收仍判红。
- **归因更正**：「目录读早于首进落定按过期处理」是集成分支的 `cf4ac56b3`（集成分支上
  `f477afb96` 又把过期判定改为按落定对象身份、不依赖时钟——不在本工作树基点）；
  `4e4b196e6` 只修「骨架永不释放」。见「已知差异」。
- **`observerInstalledAt` 守护补全**：`first-entry-new-member-home-return-clean` 与
  reentry 的 `first-entry-restart-reentry-home-card-and-strip` 也要求 flash 戳在——
  Observer 没装上时「不闪」子句不许空过，缺戳记 notRun。
- **空对话面标记口径**：区分性标记只有 `project-composer-help`；
  `project-entry-empty` 首页也在、只作上下文；composer 本体在
  （`data-tutorial="chat-input"`，FreeFormInput 直挂），缺席的只是 ChatInputZone 的
  `chat-input` 包装。
- **「无弹窗」探针记命中项**：`probe.dialogHits` 列出命中的选择器，变红时能看出命中的是什么。
- **profile 预清失败即中止**：`run.mjs` 预清 `rmSync` 失败时不再仅告警——直接
  `process.exit(1)`，任何一段都不会带着脏 profile 前提启动。

## 夹具边界（窗口管理 / IPC / 登录态为桩，其余生产源码）

- **生产源码**：`TabShell`、`TopBar`（含 tab 条、空间标签、账户菜单）、`TabContent`、
  `AppShell`（PanelStackContainer / LeftSidebar / navigator / PanelHeader）、`ChatPage`
  （含 ProjectContextTabs、ProjectFileLibrary、ChatDisplay）、`FreeFormInput`、
  `RightSidebarPane`、`NavigationContext`、全部 Provider（Jotai / Theme / ActionRegistry /
  Focus / Dismissible / Modal / Tooltip / ProductSpace / MemberCatalog / ClientPage /
  TabShell / AppShell）。挂载链逐层对齐 `apps/electron/src/renderer/App.tsx:4079–4230`。
- **桩 / 夹具**：
  - `pages/host.tsx` 的 `AppShellHost` 提供 AppShellContext **值**（回调 no-op、数据夹具，
    `as unknown as AppShellContextType` 边界）——AppShell 生产组件消费它；生产里这个值由
    App 组装，属「App 装配边界」，与 poo196 的 shellValue 同性质。
  - 会话 / 项目目录 / 成员名册 / 资产库是 IPC 数据边界：`fixture-data.ts` 经生产 atom
    `replaceLoadedSessionAtom` 预置；`pmListProjects` / `pmListProjectMembers` /
    `pmListOrganizationColleagues` / `pc*` 按生产 contract（`poo205-contract-r1`）应答。
  - `preload.ts`：electronAPI 全部方法显式列表（renderer 源码树枚举，无 Proxy——
    contextBridge 克隆不了 Proxy），分 `pc*`/`pm*`（fixture-pc/fixture-pm）、
    fixtureMethods（按名应答）、neutralMethods（中性 `{}`，不透传参数）、eventMethods
    （`stub:` 订阅、真实退订）、`browserPane`/`canvasPane` 显式桩命名空间。
  - `main.ts`：fixture 状态机 + 场景编排 + console 观测（自首个 webContents 起）+
    `BrowserWindow.capturePage` 截图 + summary/runtime 留痕。
  - 未挂 `PlatformProvider` / `ShikiThemeProvider` / `WindowCloseHandler` / `SplashScreen`：
    实测被测面不依赖（ChatPage/AppShell/TopBar 在其缺席下正常挂载）。

## right-pane-open 的实现方式

**生产 context 字段路由**：AppShell 以 `contextValue.filePreview`（+ `filePreviewVisible`）
决定是否挂生产 `RightSidebarPane`（`AppShell.tsx:3493`），pane 的可见性与宽度量测全部
发生在生产组件里。harness 通过测试钩子 `window.__poo221.setRightPane(true)` 翻转
`AppShellHost` 的 React state，从而重供 context 值；**只有 pane 的子树是一个夹具空态**
（`data-testid="poo221-right-pane-fixture"`），`RightSidebarPane` 本体（含 pane 外壳、
宽度动画、sash）是生产源码。canvas/browser 两条真数据路由（genui 应用、browserPane 实例）
都需要额外服务端/原生视图支撑，不属本卡范围；README 如实用「context 字段 + 夹具子树」
方式记账。

## 基线（before @ c7112cc9）`default` 量测数字

| 视口 | messageViewport.height | height/innerHeight | chatColumn.width | navigator.width |
|---|---|---|---|---|
| 1080×895 | 556.13 | 0.62 | 762 | 300 |
| 1024×768 | 429.13 | 0.56 | 706 | 300 |
| 1440×900 | 561.13 | 0.62 | 1122 | 300 |

（企业项目 tab 打开时侧栏折叠 → `sidebar.width=0`；right-pane-open 时生产
`shouldAutoHideNavigation` 把 navigator 收起，1080 下 chatColumn=578.7、rightPane=483.3。）

**`list-hidden` 场景名不副实**（POO-240 U5 D14）：它按的是真实 ⌘B（`view.toggleSidebar`），
但在本夹具空间（`default` 态工程 tab 打开、侧栏已折叠）⌘B 实际是「展开」——JSON 记录的是
sidebar 0→220。场景 id 沿用基线取名，不改。

## 已知差异 / 注意

- **「创建失败」骨架永不释放——已修复（4e4b196e6，本分支已并入）**：此前实测「创建失败」
  场景（ensure 应答 `aborted/create-failed`、目录为空）落在首页后，项目区的加载骨架
  （`home-project-loading`）永不释放——而 entry atom 已 settled/aborted（探针
  `entryAtom` 直读）。根因是 HomePage 的 M1 入口门：`entryGateArmed` 只在 layout
  effect 里评估一次，HomePage（首页 tab 内容）与 entry hook（AppShell 内）是兄弟挂载，
  armed 锁 true 后 deps 不再变化、永不重评，只有「空目录 + aborted」暴露。
  产品修复分两件事，归因不混：**`4e4b196e6` 只修「骨架永不释放」**（「the home entry
  gate never latches — a Home mounted while the entry is pending releases the skeleton
  when it settles」：挂载时 entry 仍 pending 的 Home 在 entry settled 后释放骨架）；
  **「返回首页闪空态」是集成分支的 `cf4ac56b3`** 修的（目录读早于首进落定时按过期处理——
  显示骨架并补读一次；本 harness 工作树的基点已含它）。其后集成分支上的
  `f477afb96` 把「过期」判定改成按落定对象身份、不依赖时钟（时钟回拨 + 空目录时
  Date.now() 比较会反复误判过期、背靠背补读）——该提交**不在本工作树基点里**，
  最终成对运行（编排者在最终提交上重出）时才在树上。
  现状：骨架正常释放，稳定态 `empty=true loading=false`；返回首页不闪。harness 断言
  未放宽，「创建失败」场景仍按「无 dialog/alert、项目区是空态面或卡片」判定，
  home-return 显式验收另按「不闪 + 卡片在」钉住该机制。
- `list-overlay` 在基线树（550066619 一系）无 `chat-session-list-toggle` testid，记
  `skipped:true`；任务树若补了该入口，同一 harness 自动转为真截图。
- 企业项目 tab 打开时侧栏默认折叠（POO-207 生产行为）：`default` 态 `sidebar` 宽 0，
  ⌘B 实际是「展开」，`list-hidden` JSON 如实记录（基线：sidebar 0→220，chatColumn
  762→542）。
- 基线实测：Esc **不**把文件视图带回消息视图（`files-view-dismiss.json` 记
  `restoredVia:"messages-tab"`），Esc **不**退出专注模式（`focus-mode-dismiss.json` 记
  `exitedVia:"toggle"`）——正是 POO-221 要补的两条路径；after 树同 harness 复跑时这两个
  字段应翻转。
- 窗口带 `force-device-scale-factor=1` 但本机 retina 下 `capturePage` 仍输出 2x PNG
  （`devicePixelRatio: 2`）；before/after 同参数，diff 不受影响。
- 窗口首帧必须先 `show()` 再 `loadFile`：本 Electron（v39）对未导航过的 about:blank 帧
  `executeJavaScript` 永不 resolve——harness 的首次加载因此跳过 localStorage 预清理
  （profile 每次运行都是全新目录，无残留）。
