# POO-434「安静纸面」对比图出图方法（U0 现状图 / U1 新版图 / 最终版 after/）

本目录存放第 1 批「安静纸面」的前后对比图。各批图用**完全相同**的方法生成，
只改令牌/组件源再再生基线，因此像素差异可归因于对应单元的改动。

## 出图方法

用系统无头 Chrome（`--headless=new --remote-debugging-port`）+ 本目录 `capture.js`
（Bun 原生 WebSocket 驱动的最小 CDP 客户端）打开设计规范当前实现基线
`.agents/skills/polo-ai-client-design-system/assets/source-baseline/entries/baseline.html`
的场景页（`?scene=<ID>&pure=1`，file:// 直接可开），以 `Emulation.setDeviceMetricsOverride`
钉 1440×900 视口、`Emulation.setEmulatedMedia` 钉 `prefers-color-scheme`，等场景就绪后
`Page.captureScreenshot`（clip + `captureBeyondViewport: true` 强制按当前 DOM 重新渲染）
存为 PNG。

深色**不走仓库代码开关**：`prefers-color-scheme: dark` 走产品 `ThemeProvider` 的
system 分支（`window.matchMedia`，ThemeContext.tsx:99-104），与真机行为同一路径，
浅色同理钉 `light`，两态都确定性。

## 复现命令（仓库根）

```bash
# U0 现状图（改动前，基线 main@a2c10a926）
bun design-demos/polo-ui-overhaul/capture.js --out-dir design-demos/polo-ui-overhaul/before --tag before-

# U1 新版图（U1 令牌改动 + 基线再生完成后）
bun design-demos/polo-ui-overhaul/capture.js --out-dir design-demos/polo-ui-overhaul/after-u1 --tag after-

# 最终版 6 张（U4 回复卡/外壳 + 裁定 A/B 全部落地、基线再生完成后）
bun design-demos/polo-ui-overhaul/capture.js --out-dir design-demos/polo-ui-overhaul/after --tag after-
```

可选参数：`--scenes home,chat,settings`、`--modes light,dark`、`--width/--height`。
整页需求用大视口一次截（如 `--height 4000`），**不要滚动后截图**——无头 Chrome
对滚动后截图会出空白，本工具从不滚动。

## 场景映射（assets/source-baseline/baseline-manifest.json）

| 输出名 | 场景 ID | 内容 |
|---|---|---|
| `*-home-*.png` | `workspace-home` | 工作台整页·首页路由（真实 TabShell + ClientHomeRouter） |
| `*-chat-*.png` | `assistant-conversation` | ChatDisplay 会话流·正常态（App.tsx renderPolo 同装配） |
| `*-settings-*.png` | `settings-app` | 设置注册表 app 子页 |

## 令牌源变更后的再生链（U1→U6 实际执行顺序）

改 `apps/electron/src/renderer/index.css`、两份规范 token CSS 等设计源后，除
Plan U6 的 6 步命令外，还需两步再生 Skill 绑定（否则 `check_design_system.py`
报 stale source / skill binding）：

1. 把变更源的 SHA-256 更新进 canonical 模型
   `docs/mvp-complete-flow-hifi/design-system.adoption.json`（只改 `sources[]`
   里对应条目的 `sha256`，与 5d7dc8f44 等历史再生提交同一模式）；
2. `python3 ~/.agents/skills/design-system-adopt/scripts/adopt.py
   docs/mvp-complete-flow-hifi/design-system.adoption.json --repo . --output
   .agents/skills/polo-ai-client-design-system --update`
   —— 再生 `SKILL.md` 与 `references/design-system.json`（两者只能由该工具生成）；
3. 再按序重跑 `build_review.py`（消费 SKILL.md 摘要）→ `build.py` →
   `check_design_system.py` → `build.py --check`，四者全绿。

## 与理想方法的偏离（均为基线既有缺口，截图工具侧绕开，未改任何仓库文件）
1. **`workspace-assistant-tab` 场景不可复现**：其 Polo 标签页要等
   `TabShellProvider` 异步 hydrate 后 `openApp`（scenes.tsx 的
   `NavigateOnceToPoloTab`），与 restore 重置存在竞争，同一 URL 多次运行
   「Polo 标签页是否处于激活态」结果不一致。对话页改用直接挂载的
   `assistant-conversation` 场景（同一真实 ChatDisplay 装配，稳定）。
2. **文档期 shim**：playground mock 的 `electronAPI` 缺 `onMenuCloseTab`
   （TabShell.tsx:304 直调，基线生成时未做浏览器运行时验证），场景 React 树
   会崩。`capture.js` 用 `Page.addScriptToEvaluateOnNewDocument` 在页面脚本前
   拦截 `window.electronAPI` 赋值，把缺失的 `onMenu*` 订阅补成 no-op（返回
   退订函数）。只补交互监听，不改视觉路径。
3. **首页项目区显示「无法加载项目」**：基线 fixtures 未覆盖 `pm:listProjects`
   （HomePage 项目数据源），属既有 fixture 缺口。before/after 条件一致，不影响
   令牌对比。
4. **Shiki 高亮警告**：生成 bundle 内 `__VITE_PRELOAD__ is not defined`，代码块
   无高亮着色，为基线既有问题，before/after 条件一致。

## 文件

- `capture.js` — 截图工具（唯一手工维护文件）
- `before/` — U0 现状图 6 张（1440×900 PNG）
- `after-u1/` — U1 新版图 6 张（同一方法）
- `after-u2/` — U2 首页落位后首页浅/深 2 张（同一方法）
- `after/` — 最终版 6 张（U4 + 裁定 A/B 全部落地后，同一方法）

## 最终版（after/）再生与目检记录（U4/U6，2026-12-20）

再生链（Plan U6 顺序 + confirmation.md 绑定刷新，全部 exit 0）：

1. `bun run --cwd packages/shared build`
2. `python3 .agents/skills/polo-ai-client-design-system/tools/build-token-preview.py`
3. 绑定刷新：本轮唯一哈希变化的绑定源是 `docs/client-journey-review/spec.md`
   （U6 追加 §13.15「安静纸面」），把新 SHA-256 更新进
   `docs/mvp-complete-flow-hifi/design-system.adoption.json` 后跑
   `python3 ~/.agents/skills/design-system-adopt/scripts/adopt.py
   docs/mvp-complete-flow-hifi/design-system.adoption.json --repo . --output
   .agents/skills/polo-ai-client-design-system --update`（再生 SKILL.md 与
   references/design-system.json，各只变一行哈希）；
4. `env VITE_BIN="$PWD/node_modules/.bin/vite" POLO_ELECTRON_ROOT="$PWD" python3 docs/mvp-complete-flow-hifi/tools/build_review.py`
5. `python3 .agents/skills/polo-ai-client-design-system/tools/source-baseline/build.py`（35 场景落位）
6. `python3 docs/mvp-complete-flow-hifi/tools/check_design_system.py` → exit 0
7. `python3 .agents/skills/polo-ai-client-design-system/tools/source-baseline/build.py --check` → exit 0

逐张目检结论（对照 Plan UIO1-01/02/07/09/11）：

- `after-home-light.png`：暖白纸底、墨黑字；三步上手卡白面细边无阴影；顶栏实色平涂、
  首页页签白片无阴影；问候语 26px 半粗、行高 1.25 无紧排（UIO1-01/07/11 ✓）。
  项目区「无法加载项目」为基线 fixtures 既有缺口（见下「偏离」第 3 条），before/after 条件一致。
- `after-home-dark.png`：暖黑底，卡片暗面细边，层级清楚、文字可读（UIO1-02 ✓）。
- `after-chat-light.png`：回复白卡（`--surface`）加一条细边，无阴影/发光/渐变；
  用户消息气泡不变（UIO1-09 ✓）。
- `after-chat-dark.png`：回复卡抬亮暖黑面 + 细边，代码块/页脚/输入层级清楚（UIO1-02/09 ✓）；
  视口底部的灰带是 capture 视口高于内容所致，与 after-u1 完全一致的既有现象。
- `after-settings-light.png` / `after-settings-dark.png`：设置卡白面/暗面细边、平涂无阴影
  （UIO1-01/02 ✓）；场景外围灰底是 settings 注册表子页场景自身画布，与 after-u1 逐像素同源，非本卡回归。
- 观察项（非样式回归）：对话页输入框占位提示是动态提示语，两次运行选中的提示不同
  （after-u1 为「输入 @ 提及文件…」，本轮为「按 ⌘ + B 切换侧栏」）；样式面完全一致。

留给隔离实例验收（本工具截不出，见 Plan 工程决策 7）：应用页、分类导航浮层
（U3 让位带主开关）、半透明纸底（窗口 `vibrancy`）三类真机截图。

## 复审修正轮（2026-12-20，独立审查后修正）再生与目检记录

独立审查「修正后可合入」的修正项（H1-H2、M1-M6、L1-L6、S1）落地后，按上文
同一再生链重跑（本轮 4 个绑定源哈希变化：`spec.md`（§13.14 复审注）、
`foundations.md`（同注）、`workbench-review.css`（头注释同步）、
renderer `index.css`（scenic 顶栏模糊规则）；经 adopt.py --update 再生
SKILL.md/design-system.json 各 4 行哈希，`check_design_system.py` 与
`build.py --check` 均 exit 0），capture.js 重出 after/ 6 张最终图并逐张目检：

- `after-home-light.png` / `after-home-dark.png`：**激活「首页」页签恢复细线
  底片**（H2：`shadow-minimal` 令牌 U1 起就是 1px 细线，深浅两态页签与顶栏
  同底色下都有可见片）；其余与上一轮一致（UIO1-01/02/07/11 ✓）。
- `after-chat-light.png` / `after-chat-dark.png`：回复卡白面/抬亮面加细边无
  阴影不变（UIO1-09 ✓）；深色视口底部灰带与上轮逐像素同源的 capture 现象；
  输入框占位提示为动态提示语（本轮「输入 # 为此对话添加标签」），非样式回归。
- `after-settings-light.png` / `after-settings-dark.png`：设置卡平涂细边不变
  （UIO1-01/02 ✓）；场景外围灰底是 settings 注册表子页场景自身画布，非回归。

目检记录（复审 L2，方向确认）：外壳排除表不再发布 `--radius-*` 后，宿主内
Tailwind 刻度类回落到 Tailwind 自带值——TopBar 的 `rounded-md`（导航簇与三枚
按钮）为 6px、HomePage 卸载确认对话框的 `rounded-lg` 为 8px（renderer 15px
根字号下 0.5rem=7.5px），比旧主题 `--radius-md/lg`（8/12px）更小、更安静，
符合「圆角收到刻度」的方向，保持不动；主题的 `--radius-*` 不为此回调。

本轮其余修正项不出图（矩阵行为、主题派生数值、`bg-surface` 桥接、
`client-workbench-style` 次要文字跟随、浮层交互由单测/契约测试覆盖）；
Haze 半透明纸底与浮层真机观感仍留给隔离实例验收。

复审收尾的设计工具维护（同日）：首轮复检 `prototype_refresh.py --check`
两个边界报 `unreviewed-input-changes`——4 个被 WATCH 前缀覆盖却从未进基线
输入收集的路径（renderer 根 `__tests__` 与 `lib/__tests__` 的两个令牌契约
测试、shared 的 theme 派生契约测试、`packages/ui/src/styles/index.css`）。
裁定不放宽 WATCH 规则，按既有机制在 `tools/source-baseline/entries/
baseline.css` 逐一 `@source` 登记这 4 个路径（组件目录测试之所以在 known
里，正因 index.css 的扫描清单枚举了 components/contexts/… 树；本次按文件
而非目录登记，避免把数十个基线不消费的同目录测试扫进来）。绑定刷新后
再生：`check_design_system.py`、`build.py --check` 与两个边界的
`prototype_refresh.py --check` 全部 exit 0（status current），
`scripts/__tests__/test_prototype_refresh.py` 30 用例全过。

## 第二轮复查修正轮再生记录（2026-12-20）

复查「修正后可合入」的两高一中修完（TopBar 断言随 L3、H1 让位带改
「假设偏好开」派生、浮层点击限定导航行）加随手项（删 mixChannels、
24px blur 文档源头改为 §13.15 取代表述并 adopt.py --update 再生
SKILL.md、H2/M3(a) 契约测试）后，按同一再生链重跑：
`check_design_system.py` exit 0、`build.py --check` exit 0（35 场景，
快照落新 HEAD）、两个边界的 `prototype_refresh.py --check` 均 exit 0
（status current）。本轮派生计数（theme-muted-contrast 25 组合）实跑：
21 派生、2 回退（solarized 深浅）、2 跳过（default 深色 oklch 不参与
派生、haze 半透明画布）。

# POO-452 第 2 批（对话页与各面板收安静纸面）出图与记录

## U0 · 准备（2026-12-21，分支 POO-452/feat/quiet-paper-batch2，基线 617c02ca5）

**基线欠账清偿（单独提交，先于任何页面改动）**：`apps/electron/src/main/auto-update.ts`
与两个 `main/__tests__/auto-update-*.isolated.ts` 自 POO-391 合并起从未进基线输入
指纹，两边界 `prototype_refresh --check` 报 `unreviewed-input-changes`。按 POO-434
复审先例在 `source-baseline/entries/baseline.css` 逐一按文件 `@source` 登记
（非目录 glob），绑定哈希更新 + adopt.py --update 再生后走七步链（shared build /
token-preview / build_review / source-baseline build.py / check_design_system /
build.py --check，全 exit 0），两边界复查均转 current。

**capture.js 扩对话页 6 场景**：`chat-input`→chat-input-container、
`chat-turn-card`、`chat-turn-card-tasks`、`conversation`→assistant-conversation、
`conversation-streaming`→assistant-conversation-streaming、
`session-list`→assistant-session-list。六个场景均直接挂载无异步导航，
`SCENE_READY_SELECTOR` 同步补 null（首跑漏补导致 `querySelector(undefined)`
未就绪误判，已修）。

**D5 出图确定性**：`AssistantChatSurface` 的两处 ChatDisplay 夹具传固定
`placeholder="输入 @ 提及文件…"`（生产默认轮换随机提示，此前 confirmation.md
已两次记为观察项）；chat-input-container 场景走 playground 注册默认
`Message Polo AI...`，本就固定。

**改前图（before-b2/，1440×900，6 场景 × 浅深共 12 张）**：全部成功渲染。
逐张目检——
- `before-conversation-light/dark.png`：回复白卡（暗面抬亮）+ 细边，用户气泡不变；
  markdown、TypeScript 代码块、页脚复制/Markdown 行、输入区、完全访问徽章、
  In Progress 状态条均正常（UIO2-01/02 改前现状）；固定占位生效。
- `before-conversation-streaming-light/dark.png`：流式态渲染正常，与正常态同构。
- `before-chat-input-light/dark.png`：InputContainer 输入区（playground 注册），
  容器细线 + 徽章行正常。
- `before-chat-turn-card-light/dark.png`、`before-chat-turn-card-tasks-light/dark.png`：
  TurnCard 平铺/多任务嵌套卡内任务行、徽章、嵌套卡正常。
- `before-session-list-light/dark.png`：SessionList 分组/旗标/未读/标签正常。
- 已知既有现象：深色整页底部灰带为 capture 视口高于内容的工具侧现象
  （第 1 批已记录，与 before/ 条件一致）；Shiki 高亮着色缺失同前（基线既有）。

**D6 四条 HEAD 复核（2026-12-21 实测）**：
- 仍成立、U6 修（渲染层展示标签，7 语言）：
  1. `SendToWorkspaceDialog.tsx:277` `Sending...` / `Send`（BUG-035，修正节点名，仍在）；
  2. `SendToWorkspaceDialog.tsx:243` `Cancel`（BUG-035 同弹窗另一键，修正节未点名，仍在）；
  3. `ChatDisplay.tsx:3229` `Conversation Compacted`（DEV-15 压缩横线标签，仍在）；
  4. `CodeBlock.tsx:187` `plain text`（DEV-16 代码块标签；**偏差**：修正节记
     「HEAD 未查到写死」，实测 `packages/ui/src/components/markdown/CodeBlock.tsx:187`
     仍在——按「仍成立的才修」纳入 U6）；
  5. `SessionItem.tsx:218` `` `Connected to ${pill.label}` ``（BUG-035 平台徽章提示，
     修正节未列，仍在，纳入）；
  6. `SessionItem.tsx:238` `` `Matches found (${nextHotkey} next, ${prevHotkey} prev)` ``
     （BUG-035 匹配计数提示，同上纳入）。
- 仍存在但排除（修正节明令不碰）：`ChatDisplay.follow-ups.ts:64/81/91`
  `**Follow-ups**` 落盘标记；`pi-agent.ts:2323` `Permission denied by user.`
  拒绝理由。
- **偏差（影响决策，待技术负责人裁定）**：修正节把 `ChatDisplay.tsx:992`
  `Branch of …` 列入「实际改」，但 HEAD 该行上方有 POO-179 注释明示这是
  **落盘会话元数据**（「localizing it here would freeze a translation into the
  session list forever」），与修正节自己的排除规则（不碰落盘/会被解析回读的
  标记）冲突；本执行按排除规则**不改**，记此待裁。
- HEAD 已不存在、剔除成立：批量操作提示（N sessions flagged/archived/deleted）、
  `# Commentary`、`Warning` 压缩标签（现仅 compaction_complete 一处横线标签）、
  DEV-18 输入框「拖入 Skill 压缩包」提示、文件夹「单击展开、双击打开」提示。
- 不在「渲染层展示标签」内、不动：`ChatDisplay.tsx:469` 等处 `formatElapsed`
  的 `45s`/`1:02` 数字时长格式（修正节实际改清单未含，非文案标签）。

## U1 · 回复内容（2026-12-21）与闸门出图

**改动**：packages/ui 批内 51 个文件 162 处 `rounded-[Npx]` → 刻度类（D1 映射，
含方位变体 rounded-l/r-[6px]→l/r-md、rounded-t-[16px]→t-2xl——首提 3 处误叠
方位字母（rounded-l-l-md/rounded-r-r-md/rounded-t-t-2xl，Tailwind 不生成
CSS），复审修正去重）；GenUiChart:268
内联 `borderRadius: 8` → recharts `Tooltip wrapperClassName="rounded-lg"`（recharts 3
把 Tooltip props 整包透传 DefaultTooltipContent，wrapperClassName 落在可见内容盒）；
PreviewOverlay:206 内联 16 → `rounded-2xl` 类、MultiDiffPreviewOverlay:350 内联 12
移除（rounded-xl 已在本体）；ImageCardStack:179 `shadow-[1px_3px_8px_…]` →
`shadow-thin`；双线 3 处去描边类（GenUICard:751/948 去 `border
border-foreground/[0.06]`、ElementReferenceChips:55 去 `border border-border`，
均保留 shadow-minimal 细线）；office 两处注入 CSS（OfficeDocxContent/OfficePptxContent）
真阴影退 `0 0 0 1px rgba(var(--foreground-rgb), 0.06)`，docx 纸面复审恢复恒白
`#ffffff`（docx-preview 对节内文字写死 color: black，豁免注释随码；pptx 纸面
仍 `var(--surface)`）；守卫测试 ×2 落地（app-shell 与 U/chat __tests__，renderer 侧带
U2–U5 逐单元收缩豁免表 + 表内文件必须仍带任意值的反向检查；排除 `__tests__`
自身与 EmptyStateHint；范围外 annotations/lazy 两文件不扫）；eslint 例外表移除
ImageCardStack。TurnCard 容器（:2630 rounded-lg）未动，quiet-paper-face 契约
测试过（364 pass 含全目录）。

**偏差（与 Plan/修正节不符处）**：
1. `BrowserControls.tsx` 未移出 eslint 例外表——修正节称「已过期」不准：该文件
   :272 有内联 boxShadow，但是地址栏聚焦环（`0 0 0 1.5px var(--tb-focus-ring)`，
   工具栏专属令牌），非卡片阴影；换 shadow-minimal 会改聚焦反馈颜色与宽度，
   超出「只去真阴影」范围，故保留例外并在注释里写明。
2. `ElementReferenceChips.tsx` 归属：修正节把它的双线（:55）与 GenUICard 并列，
   未写单元；按内容块件归 U1 一并处理。

**e2e 签名（修正节必改 4）**：apps-refactor-lib.ts:2153 GenUICard 容器签名
`rounded-[8px]` → `rounded-lg`，并加 `bg-surface` 排除（TurnCard 回复卡容器同签名，
不排除则每轮多计 1）；:2057 接口注释与 journeys/README.md:166/169/175 同步。
内联卡基数不变（仅剔除回复卡本体）；apps-refactor.test.ts 132 pass（差值断言
用夹具读数，不受基数影响）。重跑清单按修正节，全量泳道/electron:build 留给
编排方统一跑（本单元只跑 lib 纯函数单测）。

**闸门出图（after-u1-b2/，1440×900，10 场景 × 浅深共 20 张，逐张目检全过）**：

- 对话页 3 场景 + 流式（conversation / chat-turn-card / chat-turn-card-tasks /
  conversation-streaming 浅深）：回复白卡（暗面抬亮）+ 一条细边无阴影，圆角在
  刻度上；卡内代码块/页脚/徽章无叠影；用户气泡不变；流式态末行渐隐为流式
  预览语义（正常态无）。UIO2-01/02/09 基础面成立。
- **「白底叠白底」重点核查**：GenUICard secondary 按钮（双线去除后只剩
  shadow-minimal 细线）、ChatTransferRow 两行、DistillSuggestionCard 条目行、
  GenUI 图例 chips——浅深两态全部靠细线分得开，无叠白（深色靠抬亮面 + 细边）。
- genui-card 浅深：stat-card/alert/progress/action-buttons 四块型平涂细边正常；
  按钮 fixture 无 sessionId 呈禁用态（场景注释已写明）。
- genui-chart 浅深：双系列柱图 + 图例 chips 正常（tooltip 悬停态截图取不到，
  wrapperClassName=rounded-lg 经类型检查与 recharts 3 透传源码核实）。
- genui-app-card 浅深：只有头部门可见——`<webview>` 是 Electron 专属元素，
  无头 Chrome 不渲染画布（320px 体区不出现）；卡片门/头部门细边圆角已可核，
  应用画布本体留 electron:build/真机验收（与 confirmation.md 既有「隔离实例
  验收」清单同类）。
- image-card-stack 浅深：堆叠卡 + 细线边正常（shadow-thin 落地）；场景容器需
  显式高度（首版塌成条，已加 h-[360px] 重出）。
- distill-suggestion-card 浅深：条目行/主按钮/全选行细边正常。
- chat-transfer-row 浅深：awaiting_user 决策行 + done 上传行细线可辨。
- 已知既有现象（非回归，before-b2 同条件一致）：深色会话图代码区右侧渐隐
  （Shiki 高亮缺失 + 暗色代码渲染既有表现）；视口底部灰带（capture 工具侧）。

**再生与验证**：scenes.tsx 加 6 场景后哈希更新 + adopt.py --update + 七步链全
exit 0（基线 44 场景）；`bun run typecheck:all` exit 0；`bun run lint` exit 0；
i18n 三项 OK；定向测试：chat 364 / markdown 225 / overlay 11 / office 22
（6 isolated + guard）/ renderer chat 5 / apps-refactor lib 132 / 守卫 ×2
（ui 侧 2 pass、app-shell 侧 2 pass 89 断言）/ source-baseline tsc exit 0。

## U2 · 输入区（2026-12-21）

**改动**：input/**（13 文件）+ AttachmentPreview + ActiveOptionBadges 共 49 处
`rounded-[Npx]` → 刻度类（含 ToolbarStatusSlot 的 2 处 `rounded-b-[12px]` →
`rounded-b-xl`，修正节 D1 方位规则；首提误写 rounded-b-b-xl，复审修正去重）；
守卫豁免表删去 U2 块（13 行，表剩
U3/U4/U5 组）。本区无 shadow-[…]/boxShadow 字面量，无需 D2 项；InputContainer
:276 `shadow-middle/minimal` 细线类不动（Plan 事实锚点 :266/:275/:276 与 HEAD
一致）。

**出图（after-u2-b2/，chat-input 浅深 2 张）**：InputContainer 容器细边 +
meta chips（Bug/Priority/Due date）+ 底栏（变更前确认、In Progress、来源
GitHub API Linear、repo chip、发送键）浅深两态平涂细线正常（UIO2-08 呈现面）。

**再生与验证**：七步链全 exit 0（快照 6c37d8f88，44 场景）；typecheck:all
exit 0；定向测试：input 65、AttachmentPreview 4+3、ActiveOptionBadges 8、
守卫 2（豁免表 76 断言）。lint/i18n 见提交前最后一轮全量。

## U3 · 消息流与状态（2026-12-21）

**改动**：ChatDisplay 6 处、AuthRequestCard 2 处、ChatPage:766 1 处、C/ui/**
27 文件 62 处 `rounded-[Npx]` → 刻度类（共 71 处）；双线 2 处去描边类——
ChatDisplay:2321「跳到最新」按钮去 `border border-border/60` 与
`hover:border-border`（保留 shadow-tinted 细线）、:2389 出错气泡去
`border border-destructive/20`（保留 destructive 色 shadow-tinted）。
修正节计数勘误核实：ChatDisplay 圆角实为 6 处（非 7）。:2437/:3261 是纯
border 无 shadow（唯一分隔线），保留不动。守卫豁免表删 U3 块（31 行，表剩
U4/U5 组）。

**出图**：本单元 Plan 未要求出图；AuthRequestCard 四态（UIO2-07）与出错/
加载失败/信息气泡（UIO2-06）的真机验收留 acceptance（基线无授权卡场景，
出错/信息气泡需真实会话状态）。

**再生与验证**：七步链全 exit 0（快照 81d94ab17）；typecheck:all exit 0；
lint exit 0；i18n 三项 OK；定向测试：ChatDisplay 七个测试文件 51 pass、
ChatPage 两个 23 pass、client-workbench-style 4 pass、ChatInputZone
sync-banner 4 pass、守卫 2（豁免表 46 断言）。

## U4 · 面板框架（2026-12-21，两个提交）

**U4a（5cdc67c97）panel-constants**：RADIUS_INNER 10→12、RADIUS_EDGE mac
14→16（其余平台 8 不变，isMac 分支与内联数字写法保留，7 处调用点不改）。
理由落码注释：12/16 为 15px 根字号刻度取整；非 mac 改后为 8 与 12 的反差，
mac 保「边角大于内角」层次。布局测试只引用 PANEL_EDGE_INSET/PANEL_GAP
（session-list-layout 32 pass、right-pane-layout 41+3 pass、AppShell
nav-history-split 3 pass）。**Mac/Win/Linux 面板真机图未出**（隔离实例截图
归编排方统一跑，UIO2-03/13）。

**U4b 本地清理**：会话列表件 4 文件 6 处 rounded（10→xl、14→2xl）；
D4 三处清字面量——LeftSidebar 头像渐变紫 `linear-gradient(135deg,var(--accent),
oklch(0.50_0.18_290))` + text-white → `bg-accent text-accent-foreground`；
SendToWorkspaceDialog 进度描边 `#8B5CF6` → `var(--accent)` 并去双层
drop-shadow 光晕；FabNewChat 去 `hover:shadow-strong`（保留 resting
shadow-tinted）。新增源码契约 hardcoded-color-guard.test.ts（2 用例：头像
无渐变/写死 oklch、描边无 #8B5CF6/139,92,246/drop-shadow）。守卫豁免表删
U4 块（表剩 U5 组）。

**再生与验证**：七步链全 exit 0（U4a 快照 2ddb334e1、U4b 快照 5cdc67c97）；
typecheck:all exit 0；lint exit 0；i18n 三项 OK；定向测试：LeftSidebar
user-menu 3、AppShell shell-compact-gate 3、PanelStackContainer compact-skills 2、
守卫 2（42 断言）、无写死色契约 2 全绿。浮层轻投影（shadow-modal-small）、
shadow-panel-focused（多面板聚焦）未动（不变项）。

## U5 · 面板内容（2026-12-21）

**改动**：browser 12 文件 26 处、project-context 18 文件 76 处、right-sidebar 1
文件 2 处、C/info 7 文件 8 处、ProjectSettingsView 6 处——共 40 文件 110 处
`rounded-[Npx]` → 刻度类。AssetRow 的强调色内描边（D2 保留项）未动。
**守卫豁免表清空**（renderer 侧批内全清零；packages/ui 侧 U1 起即空），
两表均带「保持为空」断言。

**Plan §6 预期内断言更新（非检查让步——类名按 D1 设计变更，Plan 点名三处）**：
BrowserAreaTabStrip.interaction.isolated.ts:1286 `rounded-[6px]` →
`rounded-md`、:1376-1377 `rounded-[4px]` → `rounded-sm`（含 not 断言）与
:1373 注释同步；ProjectFileLibrary.interaction.isolated.ts:1177
`rounded-[10px]` → `rounded-xl`。ProjectContextViewButtons.isolated.ts:110
无圆角断言，回归不红。

**再生与验证**：七步链全 exit 0（快照 de6b9c56b）；typecheck:all exit 0；
lint exit 0；i18n 三项 OK；定向测试：browser 10 文件 168 pass、
project-context 30 文件 322 pass（ProjectFileLibrary.interaction 在批量
连跑时出现一次失败，独立复跑与串行三连跑均 0 fail，判为并发环境抖动，
建议验收泳道关注）；守卫 2（空表 2 断言）。文件/浏览器/来源/成员面板与
右侧栏平涂细边的真机图（UIO2-04）留隔离实例验收。

## U6 · 体验项（2026-12-21，D6 六处 + 七语言）

按 U0 复核结论（本文件 U0 节）只修渲染层展示标签，排除规则严格执行：
`**Follow-ups**`（ChatDisplay.follow-ups.ts 落盘标记）与 `Permission denied
by user.`（pi-agent.ts 拒绝理由）未碰；`ChatDisplay.tsx:992` Branch of …
（POO-179 落盘会话元数据，修正节列了它与自身规则冲突）**未改，待裁**。

实际修 6 处：
1. SendToWorkspaceDialog「Cancel」→ `t('common.cancel')`（复用既有键）；
2. TransferButton「Send / Sending...」→ `sendToWorkspace.sendButton /
   sendingButton`（新键；TransferButton 是独立组件，补 `useTranslation`——
   首轮实现漏了它被 typecheck 抓住，修复后重跑全链绿）；
3. ChatDisplay 压缩横线标签「Conversation Compacted」→
   `chat.compactedLabel`（新键；落盘的 compaction_complete statusType 未动）；
4. CodeBlock 代码块语言标签「plain text」→ `chat.codeBlockPlainText`（新键；
   修正节曾误记「HEAD 未查到」）；
5. SessionItem 平台徽章提示「Connected to …」→ `session.connectedTo`
   （新键，pill.label 作 {{platform}} 插值；SessionItem 补 `useTranslation`）；
6. SessionItem 搜索计数提示「Matches found (…)」→ `session.matchesFoundHint`
   （新键，next/prev 快捷键插值）。

**i18n**：6 个新键 × 7 语言（en/zh-Hans/ja/de/es/hu/pl）全部补齐；三项检查
过（parity 4429 键 × 6 翻译语言、sorted、coverage）。中文界面下六处均显
中文（UIO2-14 的静态面；真机截图留验收）。

**再生与验证**：七步链 + typecheck:all + lint + i18n 三项（严格管道退出码）
全 OK；定向测试：turn-details-localization 6、markdown 全目录 225、
ChatDisplay follow-ups/jump-to-latest/source-url-routing 各 13 全绿。

## U7 · 收尾（2026-12-21）

- `docs/client-journey-review/spec.md` 追加 §13.16「对话页与各面板收安静
  纸面（第 2 批）」：批内零任意值圆角（守卫钉住）、阴影只留细线（双线 5 处
  去描边）、面板常量 12/16、D4 头像与描边跟主题、D6 六处接 i18n 7 语言、
  不变项清单与出图索引。绑定哈希更新 + adopt.py --update + 七步链全 OK。
- ESLint 例外表终态：仅剩 BrowserControls.tsx（聚焦环理由见 U1 偏差 1）与
  styled-dropdown.test.ts；ImageCardStack 已移出。
- 台账遗留记录（修正节「其它采纳」）：首页 `C/tab-browser/HomePage.tsx`
  仍有 44 处任意值圆角（含 13/20px）属第 1 批残留，记台账不改（第 3 批
  或清理卡处理）。
- 全量泳道 `scripts/run-test-lanes.sh`、`run-isolated-tests.sh` 全量、
  `electron:build`（含首屏体积预算）与 12 个 e2e 重跑（poo221、poo402、
  poo398、poo368、poo304、poo265、poo196、poo359、poo261、poo392-393、
  poo161、live-admin）按派发要求**留给编排方统一跑**；编码侧每单元已跑
  所涉目录定向测试 + 再生链 + typecheck:all + lint + i18n 三项。
- prototype_refresh 两边界检查在最终提交后复核（见 U7 提交说明）。

## 批次终稿摘要（2026-12-21）

提交序列（分支 POO-452/feat/quiet-paper-batch2，基线 617c02ca5）：
2c707b3b5（U0 欠账）→ 00fb7d024（U0 capture/图/D6 复核）→ 69a00f53a
（U1）→ 6c37d8f88（U1 再生收尾）→ 81d94ab17（U2）→ 2ddb334e1（U3）→
5cdc67c97（U4a）→ de6b9c56b（U4b）→ 49246b93f（U5）→ 64e4547ee（U6）→
U7（本提交）。

出图清单：before-b2/ 12 张（改前对话页 6 场景浅深）；after-u1-b2/ 20 张
（U1 闸门：对话页 3 + 6 内容块件 + 流式，浅深）；after-u2-b2/ 2 张
（chat-input 浅深）。逐张目检结论见各单元节。

## 复审修正（2026-12-21，两轮）

第一轮（ca6223bf9 + b239e6ce2）：docx 纸面恢复恒白 `#ffffff`（docx-preview 写死
黑字，豁免注释随码）、5 处方位类名字母重复去重、TurnCard:2628 注释恢复原词、
EditPopover 内联 16 → `rounded-2xl`、annotations/lazy 两漏收件收刻度、守卫加
反向断言；confirmation U1/U2 自述同步与代码一致。深色 office 验证图 capture
管线无该场景，留隔离实例真机验收。

第二轮守卫加固（复核通过后）：**守卫语义裁决——注释里的旧类名是文字引用，
不算使用**；剥注释由正则改为 TypeScript 解析器取真实注释区间（字符串/模板串/
正则字面量/JSX 文本内的 `//`、注释开始符不吞其后真实类名，复核方三条注入探针
入库为自测），白名单补逻辑方位前缀 s/e/ss/se/es/ee，ui 侧补扫 annotations/lazy
（两文件第一轮已收刻度）。两豁免表仍为空。

# POO-453 第 3 批（B3）——设置、应用、技能、登录、计费、企业圈子收安静纸面

## U0 · 准备（2026-12-21，分支 POO-453/feat/quiet-paper-batch3，基线 667769314）

**两边界**：`build.py --check` 与 `prototype_refresh --check --boundary {new-task,main-integration}`
在 HEAD 均为 current。注意：`build.py --check` 需要发布时同款环境变量
`VITE_BIN=/Users/wow/project/z-h-ai/polo-dir/main/node_modules/.bin/vite`——该值经
vite `import.meta.env` 内联进 entries/baseline.html，缺省时 bundle 差 74 字节报 drift
（本工作树首次直跑即因此失败；带该变量逐字节再生通过）。

**守卫扩建（D7 + 审查修正①②③，跨单元串行改）**：
- `rounded-scale-guard.test.ts`：WALK_DIRS 加 B3 十二棵树；SINGLE_FILES 加
  `pages/settings/**`（18 文件）、`pages/SkillInfoPage.tsx`、`App.tsx`、`utils/session.ts`；
  永久排除补 Q18 六文件（AllAppsView/ManageHomeAppsDialog/OrganizationAppCard/AppIcon/
  SettingsEditRow/WorkspaceCreationScreen/ConnectionIcon）；豁免表列全量 50 文件
  （U1 16 + U2 12 + U3 17 + U4 1 + U5 3 + U6 1）；「表为空」断言改为
  「表全量登记（非空）」；行内豁免标记 `uio3-exempt:` 同行生效（stripComments
  保留带标记注释），自测探针入库。8 pass。
- `hardcoded-color-guard.test.ts`：由双文件契约扩为通用扫描（保留 b2 两文件契约
  测试）。色相清单 amber/yellow/orange/emerald/green/red/blue/sky + warning 令牌
  （修正③）；扫描范围与圆角守卫同款 + `components/ResetConfirmationDialog.tsx`；
  豁免表列全量 32 文件（U1 11 + U2 7 + U3 3 + U4 1 + U6 10；MessagingPlatformIcon
  品牌色为 hex 字面量不入调色板类扫描，U2 改码时按 D3 加行内标记）；
  新增 warning 零出现与 `--on-accent` 调用点零出现断言（修正①：限 renderer，
  排除 lib/client-workbench-style.ts 继承声明；残余表 U6 清空）。9 pass。

**场景与出图**：scenes.tsx 新增 8 场景（project-skills-list / project-prompts-page /
automations-list-panel / automation-info-page / product-space-select /
messaging-pairing-code-dialog / messaging-whatsapp-connect-dialog / circle-detail-support），
自动化与消息五场景整体复用 playground 注册（registryEntryScene，条目无 wrapper 时
补挂 NavigationProvider——AutomationInfoPage 走 useNavigation，playground 全局有、
基线场景层需自挂）；fixtures.tsx 增技能/提示词/支持分区夹具（本地改动点、已保存态、
待审核徽标各有承载行）。capture.js 同名键 41 个 + 圈子深路由就绪选择器。
改前图 `before-b3/` 82 张（41 场景 × 浅深）已逐张目检：技能列表本地改动琥珀点与
待审核徽标、自动化详情琥珀/绿徽标、空间选择受限红标与紫 CTA、WhatsApp 二维码、
设置 18 页、登录四态、圈子三分区、画廊、对话/回复卡/genui 卡全部挂载正常。

**D9 复核冻结（决定 28 延续，七条全部在 HEAD 复现）**：
| 项 | HEAD 复核 | U7 动作 |
|---|---|---|
| DEV-18 | zh-Hans creatorSkills 段仍写「Skill」（新建 Skill 草稿/Skill slug/type.skill/slugPlaceholder） | 文案统一「技能」，7 语言核对 |
| DEV-24 | MessagingSettingsPage.tsx:894 `settings.messaging.<platform>.notConnected` zh-Hans 缺键回退英文 | 补 7 语言键 |
| DEV-26 | CircleSubscriptionPanel.tsx:400/:411 分区头与页头重复圈子名+状态 pill | 去分区头重复 |
| BUG-037 | ProjectSkillsListPanel 待审核徽标无数字替代组数量（isolated:370 钉现状） | 徽标带数字；断言随单元更新（修正⑥） |
| BUG-048 | ProjectPromptsPage 空态右栏留白（技能页有完整空态） | 空态面对齐技能页 |
| BUG-060 | CrashFallback.tsx:19-25 标题「请重启」按钮「重新加载」；上报关闭仍写已上报 | 文案对齐实况 |
| DEV-13 | zh-Hans.json:4293 退出确认框写「清空本机…本地数据」实际全保留 | 文案对齐实况（7 语言） |

**13 道产品拍板项**：只整理待问清单（编号/现状/问题/改前图引用）交编排方统一问
（决定 30），本批不加入口不改行为；答复除纯文案外转功能缺陷卡（修正⑦）。

## U1 · 技能（2026-12-21）

**改动**（118 处替换，全部带计数断言落地）：
- 圆角收刻度 79（project-skills 7 文件）+ 34（project-prompts 4 文件）+ 5（automations
  5 文件）；映射 4→sm、5/6→md、7/8→lg、10/12→xl、14→2xl。
- 语义色：amber/orange→info 家族、emerald→success 家族（ProjectSkillDetailPage 五处、
  ProjectSkillsListPanel 徽标与改动点、ProjectSkillDraftCard/PromptDraftCard 已保存态、
  ProjectPromptReviewPanel 冲突条与待审徽标、ProjectPromptsPage 待审入口、SkillInfoPage
  三条警示条、app-shell/SkillsListPanel:162 安全过期徽标）；warning 假令牌 5 处改 info
  （AutomationAvatar ×2 组、AutomationEventTimeline blocked）；成对 dark: 变体删除。
- 双线 5 处去 `border border-*` 留细线类（ProjectSkillDraftCard:124、PromptDraftCard:122、
  PromptReviewPanel:155、ProjectPromptsPage:687、ProjectSkillsEmptyState:83 只删
  `border border-accent`——shadow-minimal 被测试钉住保留，Plan D2 细则）。
- `shadow-panel-focused`（HistoryDrawer 抽屉）按 Plan 保留不动。

**守卫**：两表删 U1 组行（圆角 16、颜色 11+SINGLE_FILES 恢复 SkillInfoPage 扫描行——
首版脚本误删已复原）；守卫 17 pass。

**定向测试**：project-skills 7 文件 105、project-prompts 3 文件 46、automations 3 文件
25、SkillInfoPage 2 文件 7、SkillsListPanel 13——全 0 fail。typecheck:all / lint /
i18n 三项全过；再生链七步全绿（build.py 52 场景再生；check_design_system 与
build.py --check 需带发布时 VITE_BIN 环境变量——check_design_system 内部裸跑
build.py --check，U0 记录适用）。

**闸门图**：after-u1-b3/ 10 张（5 场景浅深）逐张目检通过。深色对比重点：本地改动小标
与待审核徽标换 text-info-text 后暗部亮度与改前 dark:text-amber-400 相当（逐像素
ΔB≈+6，清晰可读）；已保存态 text-success-text 在深浅两态均清晰。默认主题 --info
本身即琥珀（hue 70），故浅色外观与改前一致属预期（联动换主题才是差异点）。

## U2 · 圈子与企业（2026-12-21）

**改动**：circles 10 文件圆角 98 处收刻度（13px×48→xl、14/16/20px→2xl、8px→lg、
10/12→xl、6→md，与 Plan 锚点计数一致）；双线 2 行去 `border border-border` 留细线
（MemberCircleRow:93 shadow-xs、CircleReturnPanel:164 shadow-middle）；messaging 语义
色 8 处（三连接对话框已连接态 emerald→success、AccessModeBanner amber→info、
BindingAllowListPopover 选中勾、OwnersListEditor 成员徽标）；workspace 8 色收口
（ConnectRemote 连接成功×2→success-text、旧服务警示 yellow→info 家族）；primitives
`shadow-strong` 改 `border border-border bg-surface`（D2-3）；MessagingPlatformIcon
2 处 `rounded-[3px]`→sm + 品牌色 3 行加 `// uio3-exempt` 行内标记（D3）。

**守卫**：两表删 U2 组行（圆角 12、颜色 7）；守卫 17 pass。

**定向测试**：circles 8 文件 157、messaging 1 文件 6、workspace 1 文件 3——全 0 fail。
typecheck:all / lint / i18n 三项过；再生链七步全绿。

**闸门图**：after-u2-b3/ 16 张（8 场景浅深）逐张目检通过：我的圈子与详情三分区
平涂白面细边、无双线无真阴影；设置·消息页平台图标品牌色不变（Telegram 蓝/
WhatsApp 绿/Lark 青）；配对码与 WhatsApp 二维码对话框正常；「Not connected」英文
回退为已冻结的 DEV-24（U7 补文案）。

## U3 · 启动登录与空间（2026-12-21）

**改动**：页面级 `shadow-modal-small` ×7 删除（OnboardingWizard:139、AdminLoginStep:223、
AdminKickedStep:14、ContractGate:39、ErrorScreen:16、PreparationScreen:44、
SelectScreen:116——卡片均已有 border border-border）；AdminKickedStep 毛玻璃卡改
`rounded-2xl border border-border bg-surface p-7 text-center`（blur/border-white/20/
bg-background/72 删）；ApiKeyInput:734 真浮层 shadow-modal-small 保留（红线）；
onboarding 21 + product-space 16 + apisetup 3 + App.tsx 1 + utils/session.ts 1 圆角收
刻度（含 24/18/17/14→2xl、3→sm、2→xs）；ResetConfirmationDialog amber→info 家族 2 处；
GitBashWarning text-red-500→text-destructive；utils/session.ts 搜索高亮黄 rounding 收
xs 并加 `// uio3-exempt` 行内标记（b2 D4 遗留）。

**守卫**：两表删 U3 组行（圆角 17、颜色 3）；守卫 17 pass。

**定向测试**：onboarding 4 文件 23、product-space 5 文件 53、apisetup 1 文件 13、
utils 2 文件 55、transport banner 7——全 0 fail。typecheck:all / lint / i18n 三项过；
再生链七步全绿。

**闸门图**：after-u3-b3/ 12 张（6 场景浅深）逐张目检通过：登录四态卡白面细边无投影；
空间选择卡投影消失（改前后对比 before-b3/before-product-space-select-*.png 底部
投影差可见）；输入框弹出层保留轻投影（ApiKeyInput 真浮层不动）。

## U4 · 设置收尾（2026-12-21）

**改动**（Plan D6：只 2 处圆角 + ServerSettingsPage warning）：SettingsNavigator
:110/:143 `rounded-[8px]`→`rounded-lg`（导航骨架不动）；ServerSettingsPage:187/:266
`bg-warning` 假令牌条改 `bg-info/10 border-info/20 text-info`（D4-3；warning 类无
令牌、改前 CSS 不生成，属呈现缺陷修复）。SettingsEditRow 无引用不动（Q18）。

**守卫**：两表删 U4 组行（各 1）；守卫 17 pass。

**定向测试**：pages/settings/__tests__ 17 文件 103 用例全 0 fail（含
SettingsNavigator.assistant-shortcut）。typecheck:all / lint / i18n 三项过；再生链
七步全绿。

**闸门图**：after-u4-b3/ 36 张（settings×18 浅深）与 before-b3/ 逐张像素对照：
全部 0 个 >3Δ 像素——与「仅 2 处圆角变化」一致（0.5px 刻度差的抗锯齿低于阈值）；
警示条是条件态（开关后才出现），补交互探针图
u4-settings-server-warnings-{light,dark}.png：真实点击「启用服务器模式」后两条
警示条（needsRestart + 未启用 TLS）以 info 家族样式渲染，深浅可读。

## U5 · 首页遗留（2026-12-21）

**改动**：b1 欠账 50 处任意值圆角收刻度——HomePage 40（横幅 13px×4→xl）+
MemberAppCard 5 + HomeAppErrorToastDescription 1；42px 应用图标 tile `rounded-[13px]`
保留并加 `// uio3-exempt: Q14-A` 行内标记（HomePage 3 处 + MemberAppCard 1 处，
见下方偏离记录）；lib/project-visuals.ts 兜底色板加豁免注释（D3 永久豁免，lib 不在
守卫扫描内）。

**偏离 Plan 记录**：Plan/审查修正写「豁免仅应用图标 tile 2 处」（HomePage:538、
MemberAppCard:111）；HEAD 实际同款 42px `rounded-[13px]` tile 活代码共 4 处
（HomePage 另有 :3148 设备本地卡、:3208 我的应用字母 tile）。Q14-A「角是图标形状
组成部分」对四处同等成立，改 15px 会 visibly 改图标形状——按派发规则 6 就地修正：
四处全部带标记保留，「豁免 2 处」为侦察计数漏，请在验收时按 4 处核对。

**守卫**：圆角表删 U5 组行（3）；守卫 17 pass（标记识别放行 4 处 tile）。

**定向测试**：tab-browser HomePage 11 文件 191、MemberAppCard 26、
project-visuals.isolated 5（预期不红清单项）——全 0 fail。typecheck:all / lint /
i18n 三项过；再生链七步全绿。

**闸门图**：after-u5-b3/ 6 张（home-page、workspace-home、workspace-circle-detail
浅深）目检通过：首页与工作台整页正常，guide/项目卡圆角在刻度上，创建项目按钮
规格不回退。

## U6 · 全产品写死色收口（2026-12-21）

**改动**：b1/b2 域残留调色板色 30 处清零——app-shell（AppShell 2、SessionItem 4 标记、
SourcesListPanel 1、TransportConnectionBanner 2、ImageSupportWarningBanner 2）、
project-context（AssetRow 2、AssetUploadDialog 1、ProjectFileLibrary 2、SourceNoticeIcon 1、
BatchUploadView 2）、info/Info_GroupedList warning→info；warning 假令牌全产品清零；
`--on-accent` 调用点 3 处改 `text-accent-foreground`（client-workbench.ts:19、
ProjectMembersPanel:713、packages/ui DistillSuggestionCard:462——renderer 扫描零残留；
Checkbox.tsx:21 不改登记遗留，修正①）；support/ReportProblemDialog 圆角 7 处收刻度。
品牌/搜索高亮黄行内标记补齐：SessionItem 4 处（平台 pill ×2 + 搜索高亮 ×2）、
MessagingPlatformIcon 3 处（U2）、utils/session.ts 1 处（U3）、project-visuals.ts 注释（U5）。

**守卫收口（D7 串行改终点）**：两表删 U6 组行（圆角 1、颜色 11）并清空；「表为空」
断言在两守卫恢复；ON_ACCENT_RESIDUAL 清空、`--on-accent` 零出现转绝对断言。
守卫 17 pass：**renderer 活代码任意值圆角 0（豁免仅 4 处 42px 应用图标 tile 行内
标记）、调色板色与 warning 0（豁免仅品牌/搜索高亮行内标记）**——UIO3-11 成立。

**定向测试**：transport 7、history-error 2、tab sidebar 31、static-siblings 3、
FileLibrary 38、AssetRow 17、UploadDialog 13、MembersPanel 15、BatchUpload 9、
ReportProblemDialog 26、DistillSuggestionCard 14——175 用例全 0 fail。
typecheck:all / lint / i18n 三项过；再生链七步全绿。

**回归图**：after-u6-b3/ 8 张（conversation、chat-turn-card、genui-card、
product-space-select 浅深）目检通过；client-workbench 主按钮（空间选择 CTA）
`text-accent-foreground` 默认主题零视觉变化（修正④单独回归面）。

## U7 · 体验项（D9 冻结清单，2026-12-21）

| 项 | 落地 |
|---|---|
| DEV-18 | zh-Hans 20 处「Skill/Creator Skill/workspace Skill」→「技能」（creatorSkills 段 18 值 + project.entry.emptyHint + projectSkills.emptyBody；其余 6 语言本就合法） |
| DEV-24 | 补 `settings.messaging.{telegram,whatsapp,lark}.notConnected` × 7 语言（:894 的英文回退消除） |
| DEV-26 | CircleSubscriptionPanel 分区头去重：圈子名+状态 pill 删除（页头 circle-detail-title/status 承载一次）；分区根加 `data-status` 机器可读状态 |
| BUG-037 | 待审核徽标改 `projectSkills.reviewsNavCount`（带数字「待审核 (N)」；AppShell 同款键复用，无新键） |
| BUG-048 | 新组件 ProjectPromptsEmptyState（镜像技能空态双入口语言）+ AppShell empty overlay 接线（原返回 null 留白处）；4 新键 × 7 语言 |
| BUG-060 | errors.crash.description 7 语言改「界面出现问题。重新加载即可恢复。」（去「请重启」与「错误已被上报」两处不实文案） |
| DEV-13 | topbar.account.logoutConfirmDescription 7 语言改「本机的会话与草稿会保留，云端数据不受影响」（对齐 PC-F09 实况） |

**随单元更新的断言**（修正⑥口径，逐条）：ProjectSkillsListPanel.isolated 徽标
`'待审核'`→`'待审核 (2)'`、拖入安装文案两处 Skill→技能；CircleSubscriptionPanel
.interaction 17 处 status pill 引用改分区根 `data-status`/去重断言；
CircleDetailPage.interaction R7 时钟到期断言同改。行为断言（validity/restore/cap/
suspension/价格单次）全部保留。

**定向测试**：skills list 14、prompts page 33、新 ProjectPromptsEmptyState 2、
subscription 41、CircleDetailPage 30、Messaging forget 4——全 0 fail。i18n 三项过
（parity 4435 键 × 6、sorted、coverage）；typecheck:all / lint / 再生链七步全绿。

**证据图**：after-u7-b3/ 4 张——skills 徽标带数、订阅分区头仅「订阅与权益」一次。
提示词空态面挂在真实 AppShell 覆盖层，基线场景（面板直挂）不可达，留真机出图清单；
其 face 由新增孤立测试钉住。

## 批次终稿摘要（POO-453 B3，2026-12-21）

提交序列（分支 POO-453/feat/quiet-paper-batch3，基线 667769314）：
723471dbe（U0 守卫扩建+8 场景+before-b3 82 张+D9 冻结）→ 7e0acb100（U1 技能）→
c41cd8cd9（U2 圈子与企业）→ 0637aaa19（U3 启动登录与空间）→ 429afcbb6（U4 设置
收尾）→ 72a87bdd6（U5 首页遗留）→ d4c360d34（U6 全产品写死色收口+守卫清空）→
930da9d9c（U7 D9 冻结七条）→ U8（本提交：spec.md §13.17 + 绑定再生 + 终稿）。

出图清单：before-b3/ 82、after-u1-b3/ 10、after-u2-b3/ 16、after-u3-b3/ 12、
after-u4-b3/ 38（36 对照 + 2 探针）、after-u5-b3/ 6、after-u6-b3/ 8、after-u7-b3/ 4。
逐张目检结论见各单元节。

终批门禁状态：renderer 任意值圆角 0（豁免 4 处应用图标 tile 行内标记）、调色板色与
warning 0（豁免品牌/搜索高亮行内标记）——两守卫豁免表为空且钉住；两边界 current
（build.py --check 需发布时 VITE_BIN 指向 main 工作树 vite，环境要求见 U0 节）。
全量泳道、隔离全量、electron:build 与 e2e 重跑按派发留给编排方统一跑。
