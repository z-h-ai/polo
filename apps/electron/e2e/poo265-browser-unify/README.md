# POO-265 unified-browser E2E harness

统一浏览器（POO-265）的 E2E harness：生产 `BrowserPaneManager` + `BrowserAreaManager`（U2
区域真相）、生产 `RightSidebarPane`（U4a 区域组件）、`PanelHeader` + `BrowserAreaEntry`
入口与 `ToolbarStatusSlot` 在真实 Electron 里运行，只隔离账号 / 空间 / 会话与 IPC 传输
（夹具会话 `sess-a`、夹具空间 `ws-a`、本地 http 夹具服务、临时工作区）。
**不含登录后的生产后端，不含真实 AI provider；不向产品安装任何夹具内容**——助手标签页由
主进程测试入口直接驱动 `BrowserPaneManager`/`BrowserAreaManager` 创建（`fixture-agent-tab`），
网页用本地夹具页。

POO-304 口径（P2-C 方案 b）：预览包含判断按**原始拼写**比较 allowed dirs，因此交给区域
管理器的临时工作区/会话目录一律用 `realpathSync.native` 后的真实拼写（`main.ts` 建工作区
时即解析）。**工作区不要改放在会经软链解析的临时目录下**（macOS 上 `/var/folders/…` 的
realpath 是 `/private/var/…`）——否则 BROWSER-02 / SMOKE-CDN 的本地文件打开必然回退。

## 运行

从仓库根：

```sh
bun apps/electron/e2e/poo265-browser-unify/run.mjs
```

退出码 0 = 注册表里 `status:'implemented'` 的场景全部通过。长命令建议包一层超时：

```sh
perl -e 'alarm 900; exec @ARGV' bun apps/electron/e2e/poo265-browser-unify/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO265_BUILD_DIR` | `/tmp/poo265-browser-unify-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；按工作树取哈希，并行工作树互不干扰）。相对路径会先 `resolve()` 成绝对路径；解析后（含 realpath）落在仓库工作树内会**直接报错退出**，不写任何文件（run.mjs 与 build.mjs 各有一道护栏） |
| `POO265_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**（相对路径会先 `resolve()` 成绝对路径再使用）：每轮运行写入独立的 `run-<YYYYMMDD-HHmmss>-<pid>/` 子目录（`runtime.json`、截图 PNG + `.capture.json`、场景证据 JSON），根目录只写一个 `.poo265-evidence-root` 标记文件。**从不递归删除任何目录**：显式指定的根目录一律不清理；只有默认根目录会做保留清理，且只针对名字严格匹配 `run-<时间戳>-<pid>` 的子目录（保留最近 20 个，清理在本轮新目录创建之后执行，符号链接跳过不删）。run.mjs 结束时打印本轮子目录的绝对路径 |
| `POO265_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |
| `POO265_SCENARIOS` | 注册表里全部 `implemented` | 逗号分隔的场景 id，如 `SMOKE-01,BROWSER-01` |
| `POO265_REACT_DEV` | （关闭） | 设为 `1` 时 host/renderer 两处 `viteBuild` 加 `define: { 'process.env.NODE_ENV': '"development"' }`，按 React **开发版**构建：抛错带组件名与完整信息，而不是 `Minified React error #N`（真实 bug 诊断道，如 #185 标签行振荡的定位）。默认关闭，按生产语义构建 |

构建与解析（H0 r1 起）：

- **宿主页与生产渲染端页面（canvas-popout / browser-toolbar / browser-empty-state）每次运行都从源码重建**——不存在「输出已存在就跳过」的短路，改了宿主页源码重跑即可生效。
- 源码指纹（HEAD + `git status --porcelain` 摘要）只是**记录信息**：构建开始先删旧指纹文件，新值随 `main.cjs` 读入写进 `runtime.json` 的 `buildFingerprint`，不再控制任何删除/复用。
- 仓库根 `node_modules` 是指向 dev 工作树的软链，因此**所有工作区包**（不止 `@polo-ai/shared` / `@polo-ai/ui` / `@polo-ai/server-core`）经 resolver 强制解析到**本工作树**源码：exports 映射里 src 路径的子路径（含 `interceptor` → `interceptor-common.ts` 等不按 `src/` 布局的三个）用精确别名，其余按 `src/` 布局探测，兜底走 node 解析并把落在 `<dev>/packages|apps` 的结果改写回本工作树。
- 泄漏检查是**正向断言**，不是字符串 grep：esbuild 三个产物带 `metafile`，任何输入落在 `<dev>/packages/` 或 `<dev>/apps/` 即构建失败（main.cjs 的输入清单另存 `<build>/main-inputs.json` 可审计）；Vite 两个构建在 `generateBundle` 断言所有非 node_modules 模块 id 都以本工作树路径开头。node_modules（含嵌套在包内的第三方依赖）不算泄漏。

## 覆盖范围（U4b 后的现状）

- 窗口 1440×900（`frame:false + useContentSize`；实际视口与 DPR 随显示器而定——抓取机上是
  1440×841 / DPR 2——作为环境记录写进证据，不作断言）。
- 生产对话链接路径：宿主页点链接 → `browserArea.openUrl`（与 App.tsx 的桌面分流一致）→
  Main `BrowserAreaManager.openUrl`（USER 标签页 + 当前会话自动展开）→ 广播 → 渲染端
  `useBrowserAreaSync` 镜像 → 右栏 `RightSidebarPane` 嵌入。
- 夹具 `browserPane` 桥与生产 preload 同形：`focus` / `embed` / `unembed` / `setEmbedBounds` /
  `setEmbedOcclusion` / `setElementPicking` 按 IPC sender 解析宿主窗口——POO-198 的遮挡桥
  已接（BROWSER-12 可用）。夹具 `browserArea` 桥暴露生产 `ElectronAPI.browserArea` 全部
  方法与四条广播；`setBrowserControl` 刻意不暴露（U3a 入口已在产品侧存在，但 harness
  从未接接管桥——take-over / hand-back / stop 的 RPC 往返由单测承担，缺席时接管
  菜单置灰，决策 L——与产品基线一致）。
- 助手标签页测试入口 `fixture-agent-tab`：主进程直接驱动 `createForSession`（U2 的无条件
  区域标签页路径），经转发的事件被区域管理器收养——BROWSER-07 可用。
- 右栏区域出现 / 加载完成、入口收起展开后 webContents id 与页面状态保留、遮挡让位与复位、
  截图（宿主与浏览器页各自 `capturePage`，不合成）。
- 夹具服务请求计数（含 `/remote/leak.png` 白名单外远程图片）。
- 文件标签页（U8b）：`polo-file:` 文件标签页本体（经 `ctx.browserArea.openFile` 或宿主页的
  共享 chat-link file 分支）、同目录 css/js、白名单外远程资源零命中 + CSP guest console
  正向断言、页内可信点击（`sendInputEvent`，isTrusted）、脚本导航/弹窗/meta refresh 纯拒、
  越出子树的子框架取消、范围外文件 FILE_FALLBACK 广播；真实 CDN 联网冒烟单独为 SMOKE-CDN
  （`status:'smoke'`，失败不阻塞）。

## 未覆盖范围

- 登录后的生产后端、真实 AI provider、远端 workspace / 远端浏览器能力。
- 画布已随 U5 加入：真实 `CanvasPopupManager` 载体 +
  夹具 bundle（`<workspace>/genui-apps/poo265-canvas/index.html`）、宿主页挂生产 `GenUiCanvasBridge` / `GenUiAppPinBridge`
  （TabShell 为记录型桩，不真安装）、preload 补 `canvasPane` 桥与 `canvasGuestEval`（BROWSER-09 的 guest 状态断言）。
  文件标签页已随 U8b 加入（见「覆盖范围」）。
- 独立窗口形态（BROWSER-06 / 08，U6 已覆盖）：生产 `BrowserAreaManager` 开的独立窗口以
  **夹具 preload** 加载生产 `browser-area` 入口（`browser-area.html`），区域广播与实例流
  同时镜像给宿主与所有在世独立窗口（`main.ts` 的 `sendToCarriers`）。窄布局信号由宿主页
  测量自己的 shell 容器宽度（AppShell 同款量法），驱动**生产** `useBrowserAreaNarrowLayout`
  hook——不是宿主页复刻的规则。画布标签页的独立窗口搬移与 guest 快捷键的 E2E 覆盖由
  `handleCanvasGuestShortcut` 单测 + 手工冒烟承担（BROWSER-09 的画布 guest 挂载在合并树上
  已由集成修复解决：场景等真实载体就绪）。
- 多会话宿主页（BROWSER-04 / 06 / 07 / 08 需要多会话与 `ctx.selectSession()`）、
  多标签条 UI、快捷键、右键菜单、查找、缩放、文案——见下表对应单元。
- 所有 `shell.openExternal` 调用都会被记录（带场景归属）。U9 起：未被场景认领的记录在收尾
  判失败（`runtime.json` 的 `externalOpenRecords`，认领走 `ctx.claimExternalOpens()`）——夹具页
  不得放 `poloai://` 链接或任何会触发系统打开的链接，唯一例外是显式断言移交的
  SMOKE-APP-BLANK（B13 `_blank` 冒烟）。

## 已知限制（U9 落档）

- **Windows 下的 UNC 路径形状未验证**：文件标签页的 `polo-file://local/<segments>` URL 与
  `fileTabPathFromUrl` 的逐段解码按 POSIX 实现（`file-tab-menu-items.ts`），Windows 盘符
  （`polo-file://local/C:/Users/…`）在解码侧有分支，但 UNC 形状（`\\server\share\…`）
  未在任何平台实测。发布前的 Windows 冒烟需覆盖：UNC 文件进文件标签页、地址栏显示、
  右键菜单「用默认应用打开 / 在文件夹中显示 / 用系统默认浏览器打开」。
- **可信点击覆盖范围**：preload 记录的可信点击只覆盖顶层文档与本地 iframe / `srcdoc`
  子框架内的常规 HTML 锚点。**Shadow DOM 内的锚点、SVG `<a>` 锚点、`<area>`（图像地图）
  不在覆盖内**——它们的导航按脚本导航处理（拦截），用户真实点击它们不会开新标签页。
  这是已知限制而非缺陷：放开需要 preload 进入 shadow root / SVG 命中判定，另立卡评估。
- （既有）`shell.openExternal` 记录器见「未覆盖范围」最后一条：只有显式认领的
  SMOKE-APP-BLANK 允许出现记录。
- **`.git` 为文件（gitlink / worktree 指针）时敏感名单不匹配**：两份名单（server-core
  共享 + 文件标签页补充）的 `.git` 模式都要求 `.git` 后跟分隔符（目录形状）。`.git`
  作为**普通文件**（子模块 gitlink、`git worktree` 的指针文件）时 `a/.git` 不命中
  （终审探针实测）——该文件内容是一行 `gitdir:` 文本指针，不含仓库凭据，但与
  「`.git/` 一律禁」的名单意图有偏差；要不要收口需与 server-core 共享名单一起裁决。
- **BROWSER-10 的 ⌘F `found-in-page` 在 harness 内 0 次、根因未定位**：中继链的
  腿 1（查找条在 Main 调到 `findInPage`）是硬 check；腿 2/3（引擎应答 + Main 中继）
  与计数文案只记 `ctx.evidence`（`browser-10-find-relay` / `browser-10-carrier-find-relay`）。
  同一视图在主进程驱动的对照路径（create → navigate → embed → focus）上应答正常，
  抑制点在场景的渲染端驱动路径——见 `scenarios/BROWSER-10.ts` 的 r1 CORRECTION 注释。
- **`SimpleDropdown` 在 state updater 里调 `onOpenChange`**：v0.7.0 起的基线既有反模式
  （`packages/ui`），不是本卡引入的，也不在本卡修。
- **`useBrowserAreaSync` 双实例待收敛**：右栏与独立窗口各自挂一份同步 hook（同一条
  广播流），收敛方案另立卡。

## Windows / Linux 手工冒烟清单（U6 / U7，只列不执行）

本 harness 只在 macOS 上运行；以下项需要真实 Windows / Linux 机器手工冒烟：

U6（独立窗口 / 窄布局）：

- [ ] 独立窗口是**系统标准窗口**：Windows 有原生标题栏 + 最小化/最大化/关闭按钮；Linux（GNOME/KDE）标题栏齐全，窗口可拖动、可缩放。
- [ ] 标题跟随：切换标签页 / 页面加载后，独立窗口标题 = 「当前标签页标题 — Polo」。
- [ ] 红绿灯 / 标题栏关闭按钮：点独立窗口的关闭 = 浏览器回到右栏，标签页与页面状态保留（表单输入不丢），窗口消失。
- [ ] 窗口最小尺寸：拖到 480×360 以下被钳住（默认 1100×760）。
- [ ] 窄布局：主窗口缩到 <768px 自动出现独立窗口且**不抢焦点**（Windows / Linux 无 `showInactive` 语义差异时行为一致）；拉宽自动收回；手动弹出的窗口拉宽不收回。
- [ ] 任务栏 / Alt+Tab：独立窗口是独立任务；关掉所有主窗口只剩独立窗口时，停放标签页仍可被截图 / 操作（停车窗口存在，o-5）。

U7（快捷键，Ctrl 变体）：

- [ ] Ctrl+W 关当前标签页（焦点在区域内），主窗口不关；焦点回到对话 → Ctrl+W 关窗口。
- [ ] Ctrl+Shift+T 恢复最近关闭的标签页；Ctrl+F 打开查找条、Esc 关闭；Ctrl+L 聚焦地址栏。
- [ ] Ctrl+= / Ctrl++ / Ctrl+- / Ctrl+0 缩放（同站点记忆、⌘0 复位）。

路径探针（U8b 文件标签页敏感名单，终审新增——macOS 上 `realpathSync.native` 已实测
把 `.ENV` / `.ſsh` 等拼写归一到磁盘名，Windows 形状未验证）：

- [ ] NTFS ADS 拼写：`secret.env::$DATA`（以及 `NOTES.TXT:stream` 类流后缀）请求的
  判定与磁盘真实文件一致——`secret.env::$DATA` 不得绕过敏感名单。
- [ ] 尾点 / 尾空格：`secret.env.`、`secret.env `（Win32 剥尾点尾空格后指向
  `secret.env`）仍被拦截；普通文件的尾点尾空格请求能正常打开磁盘上同名文件。
- [ ] 8.3 短名：`SECRET~1.ENV` 短名形式访问长名敏感文件（如 `secrets.env`）不漏判；
  普通文件的短名形式能正常打开。
- [ ] UNC：`\\server\share\notes.html` 进文件标签页、地址栏显示、右键菜单
  「用默认应用打开 / 在文件夹中显示 / 用系统默认浏览器打开」（与「已知限制」
  第一条的 UNC 项对应）。

## 场景 → 实现单元 → 状态

| 场景 | 说明 | 实现单元 | 状态 |
|---|---|---|---|
| SMOKE-01 | 骨架冒烟：对话链接 browserArea.openUrl 开网页标签 → 右栏区域 → 截图 → 入口收起/展开状态保留 → 关标签页区域关闭 | H0（U4b 换到区域世界） | implemented |
| BROWSER-01 | 对话里点第 2 个链接：新标签页、原标签页不变、同链接只切换 | U4b（主进程部分 U2） | implemented |
| BROWSER-02 | 点 HTML 文件：文件标签页、同目录 css、页内链接、白名单外远程图片不加载 | U8 | implemented（U8b）。已知：U8a 评审 Major 1/2（可信点击被丢弃、敏感文件可读）由 U8a 修复轮修——合入前 C1–C4/D5 check 会失败，待复验 |
| BROWSER-03 | 右栏为空时无浏览器入口（对话头部与输入框） | U4b（DOM 部分 U4a） | implemented |
| BROWSER-04 | 头部 🌐 出现 / 收起 / 展开 / 点对话自动展开 | U4b（DOM 部分 U4a） | implemented |
| BROWSER-05 | 关标签页、「＋」、关最后一个关右栏（⌘⇧T 恢复随 U7） | U4b（快捷键部分 U7） | implemented |
| BROWSER-06 | 弹出独立窗口：标签页搬移、右栏收起、胶囊、关闭窗口回右栏且表单值不丢 | U6 | implemented |
| BROWSER-07 | 助手操作：operating 原生浮层描边 + 禁点（浮层页内读样式，非 DOM ring class）、接管后底带胶囊 / 页面解锁 / 徽标可见、停止后徽标消失、用户标签页不受影响。隔离 U1b、服务端门控 U3a、置灰 / 徽标菜单 / 入口活动态 U4a 由各自单测承担；「接管后在页面中部点击聚焦」是一次性人工验证（CDP Input 不经过原生视图命中路由），场景不假装覆盖 | U3b / U4a（桌面段 U9） | implemented |
| BROWSER-08 | 窗口 <768px 自动独立窗口，拉宽自动收回（主窗口保持焦点） | U6 | implemented |
| BROWSER-09 | 应用页签、无「画布 \| 浏览器」切换条、⋯ 菜单恰四项（刷新 / 保存到本机 / 保存到空间 / 回到对话中显示，无第五项）、「保存到本机」仍可用、guest 状态切页保留 | U5 | implemented |
| BROWSER-10 | 右键菜单、⌘F、缩放、⌘W / ⌘⇧T（右栏与独立窗口；画布 guest 随 BROWSER-09 的挂载问题，见下） | U7 | implemented |
| BROWSER-11 | 敏感浏览器操作确认卡回归：深流程（确认卡出现 / 拒绝 / 允许）由既有 `e2e/browser-authorization` harness 承接并随 U9 在合并树另跑记录；本场景钉桌面授权门（`executeAuthorizedAction` 无有效本机授权一律拒绝） | U9 | implemented |
| BROWSER-12 | POO-198 遮挡回归（多标签：只有活动标签页让位、切标签后遮挡态跟随） | U4b | implemented |
| BROWSER-13 | 旧文案清理：en + zh-Hans 扫描宿主面（右栏 chrome、头部入口、输入框工具栏、toast）、独立窗口载体、原生确认框（stub 录制的 title/message/detail/buttons）里不再出现「对象已保留」「结束浏览器」「工作空间浏览器」「加入：」及其英文原文 | U9 | implemented |
| SMOKE-APP-BLANK | B13 应用标签页冒烟：`target=_blank` 弹窗经 webview-security 通用弹窗策略交给 `shell.openExternal` 记录器恰好一次，不产生新标签页 / 子窗口，guest 不离开首文档。宿主页是无 TopBar 的精简生产渲染端，没有字面应用标签页（WebAppView）——冒烟驱动的是同一段弹窗策略代码（harness 自持的 BrowserView guest）；分区 attach 门仍由 webview-security 分区单测承担 | U9 | implemented |
| SMOKE-CDN | 联网冒烟：真实 CDN 白名单主机 script/style 与 esm.sh 模块嵌套依赖（失败不阻塞：`status:'smoke'`，只在显式选择时运行，失败仅记录） | U8b | smoke |

`status:'defined'` 的文件在 `scenarios/BROWSER-*.ts`，由实现单元改成 `implemented` 并补
`run(ctx)`；场景 ctx 契约见 `scenarios/types.ts`（后续单元只扩不改）。默认只跑
`implemented`；指定 `POO265_SCENARIOS=BROWSER-xx` 会运行占位并失败退出（明确提示未实现）。

`status:'smoke'`（U8b 起）：不进默认运行集；`POO265_SCENARIOS=SMOKE-CDN` 显式运行；失败写进
runtime.json 与汇总行（`smoke failures (non-blocking)`）但**不影响退出码**——断网 / CDN 抖动
不让离线回归变红。

**跨单元场景保持 `defined`**：一个场景由多个单元共同实现时（如 BROWSER-05 的 ⌘⇧T 恢复
属 U7，BROWSER-04 的 DOM 部分属 U4a），保持 `status:'defined'` 直到该场景**全部步骤**
可实现——不要提前置 `implemented` 让它以半成品状态进默认运行集。
**派工单例外（r1 m5 起）**：派工单可以显式把某步骤划给后续单元（如 U4b 派工单的
BROWSER-05「不含快捷键部分」）——此时场景可按派工单口径置 `implemented`，被划出的
步骤要在场景内以 `ctx.evidence` 记录去向（不算 `check()`，避免恒真断言抬高 PASS 数），
并在上表该场景的说明里注明；例外只覆盖派工单点名的步骤，其余「部分可实现」的场景
仍走 `defined` 规则。

## 目录

```
run.mjs               入口：build → spawn Electron（退出码 = 失败场景数 ? 1 : 0）；剔除 ELECTRON_RUN_AS_NODE /
                      VITE_DEV_SERVER_URL、转发终止信号给 Electron、每轮证据写入带时间戳的
                      run-<时间戳>-<pid> 子目录（不删除任何既有目录；退出码 0 时核对 runtime.json 存在）；
                      相对 POO265_BUILD_DIR / POO265_EVIDENCE_DIR 先 resolve，落在工作树内直接报错退出
build.mjs             构建宿主页与生产渲染端页面（每次运行重建）、夹具 preload、生产 toolbar/overlay preload、
                      harness main、夹具页与画布包；全工作区包 worktree resolver + 泄漏正向断言（断言通过后才写产物）
tsconfig.harness.json harness TS 的类型检查配置（见下）
preload.ts            夹具 preload（browserPane + browserArea 桥 + canned electronAPI stubs）
main.ts               harness 主进程：1440×900 窗口、夹具 http 服务、夹具会话/工作区、区域管理器与广播接线、
                      fixture-browser-area / fixture-agent-tab 测试入口、场景注册表、
                      证据（含 guest console errors / 桩对话框记录）、收尾（窗口全关 / before-quit 也算失败收尾）
pages/host.html|tsx   宿主页：生产 PanelHeader + BrowserAreaEntry、ToolbarStatusSlot、RightSidebarPane
                      （区域组件）+ 最小对话区（链接列走 browserArea.openUrl + 输入框）
scenarios/            注册表（index.ts）、ctx 类型（types.ts）、共享 helper（helpers.ts）、SMOKE-01、
                      BROWSER-01/03/04/05/12（U4b，implemented）、BROWSER-06/08（U6，implemented）、其余 BROWSER 占位
fixtures/             local-html（含白名单外远程图片 /remote/leak.png）、links/form/find/occlusion 页、canvas-bundle
probes/               P1~P5 探针（脚本与 site 夹具原样拷入、日志不入库；各自 README 写运行方式）
```


## 证据与验收记录（U10 汇总，2026-12-05 发布候选 `22cc51e6`）


## 场景运行证据

- 默认集（SMOKE-01、SMOKE-APP-BLANK、BROWSER-01～13，15 条 implemented）：**15/15**，发布候选 HEAD `22cc51e6` 上连跑 2 轮全绿；此前 `4eda56674`（11/11 ×2）、`69a7c0d10`（含 BROWSER-02 全绿）、`cd23fc290`、`3d55ea96f`（15/15）、`8f5993dd6`（15/15 ×2）各轮证据齐全。
- 证据根目录：`~/reports/2026-12-03-polo-browser-unify/poo265/e2e/task-<HEAD短SHA>/run-<时间戳>-<pid>/`（`runtime.json`、每场景截图 PNG + `.capture.json` 采集凭据、场景证据 JSON）。
- SMOKE-CDN（显式选择运行）：1/1（可达性探测过、白名单外泄漏被拦、esm.sh 嵌套依赖加载）；断网时按设计记 `skipped` 不阻塞。
- 敏感文件边界：BROWSER-02 含 `.env`（小写）与 `.ENV`（大小写变体）双探针——后者由「realpathSync.native + 不区分大小写名单」修复后转绿，作为安全边界长期回归。
- 真实客户端终验（`~/reports/2026-12-03-polo-browser-unify/poo265/e2e-real/`）：REAL-00～08 全部走通；真实 bug #1（收起→展开 React #185）修复后多轮零复现、#3 同源消失；openFile 真机晚绑定缺陷修复后主路径 `opened` 且 polo-file 内容真实渲染（`e2e-real/fixof-openfile/`）。
- 独立 Reviewer 终审：`reviews/FINAL-r1.md`「通过（可发布）」，9 条改进项已全部修复（含修复引入的 BROWSER-08 回归按载体实例归属二次修正）。

## 已知限制（与本 harness 相关）

- ⌘F 查找：harness 的合成按键注入绕过主进程 `before-input-event`，`found-in-page` 中继腿 2/3 记 `ctx.evidence` 不算 check（腿 1 硬 check）；真实按键需人工确认一次。
- Windows / UNC 路径形状未在本机验证；Windows 冒烟清单（含 ADS `::$DATA`、尾点尾空格、8.3 短名、UNC 四项路径探针）见上节。
- `SimpleDropdown` 在 state updater 里调 `onOpenChange`（React 反模式，dev 构建下 error 级 console）为 v0.7.0 起基线既有，不在本卡修。
- `useBrowserAreaSync` 双实例（RightSidebarPane + AppShell）收敛方案已落档（`reports/U9-report.md`），另立卡实施。
- 退役的 poo-batch-20261027「设置面叠层」组本地覆盖随之消失，如需重建另立卡。


## 类型检查

`apps/electron/tsconfig.json` 只 include `src/**/*`，harness 的 TS 不在其内。给 harness
单独跑（从 `apps/electron` 目录，不要改 `apps/electron/tsconfig.json`）：

```sh
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo265-browser-unify/tsconfig.harness.json
```

## 运行纪律（后续单元写场景须知）

- 每个场景开始前 harness 会 `destroyAll`、清零夹具服务命中计数、把对话框桩答案复位为「取消」、
  并把宿主页复位为默认值（`window.__harness.reset()`：原子 + 对话输入框 + toast）；场景结束时的
  状态不保证留给下一个场景。**reset 失败会让该场景判失败、整轮退出码非 0。**
- 单场景超时 60 秒，超时判失败；全局超时 = 60s × 场景数 + 120s（H0 r4 N3 起：main.cjs 按
  **实际选中的场景数**计算并在运行开始打印，不再由 run.mjs 正则数源文件）。
- `check()` 必须在 `run(ctx)` 返回前调用：每个场景运行绑定一个 run token，超时后仍在跑的场景的
  迟到 check 记为 orphan check（不会算到下一个场景头上）并判整轮失败。
- **console error 按「生产面」分类，默认方向是被测内容（R1）**：只有来自生产面的 error 判失败——
  宿主窗口自己的 webContents、从 `<BUILD>/pages/` 加载的页面、从 `<BUILD>/renderer/` 加载的页面
  （toolbar / empty-state / canvas-popout）、`data:` URL 的 overlay 页。其余一律视为被测内容
  （guest）：http 夹具页、`polo-file://` 文件标签页（U8 之后）、产品自己加载的任意页面——它们的
  console error **不判失败**，只记录进 `runtime.json` 的 `guestConsoleErrors`，由场景自行正向断言
  （如 BROWSER-02 的 CSP 拦截）。正在销毁的 webContents（无法分类）仍判失败（宁严勿松）。
- 生产面的 console error 若在**场景之外**触发（`scenario === null`，如宿主页加载期错误），没有场景
  条目可判失败——运行结束时计为**全局失败**、退出码非 0（R2）。
- `ctx.guestConsoleErrors()` 只返回**当前运行场景**的条目（R7），返回副本；全场景完整列表在
  `runtime.json`。
- 助手控制中的 `requestDestroy` 会弹的原生确认框（`dialog.showMessageBox`）被桩化：记录进
  `runtime.json` 的 `dialogs`，按 `ctx.setDialogResponse(n)` 配置的按钮作答（默认 0 = 取消，
  保证不做破坏性动作；每轮场景前复位为默认）。BROWSER-07 用 `setDialogResponse` 配置答案。
- 场景自洁：自己开的东西在 `finally` 里关。

## 后续单元接入提示

- 宿主页已挂区域世界（头部入口 / 工具栏槽位 / 右栏 / 对话链接）：U5 要把画布桥
  （`GenUiCanvasBridge` / canvas 原子）加回宿主页并给 preload 补 `canvasPane` 桥；`polo-file:` 协议
  已由 U8a 装好，U8b 只需在工作区根放文件夹具；U6 的弹出独立窗口需要独立的镜像 / preload 桥。
- **U8a/U8b 已接入文件标签页**：`polo-file:` scheme 在 main.ts 顶部注册（ready 之前）；
  `BrowserAreaManager` 按产线子集接线（state/removed 转发、openFile 范围解析器 = 夹具
  `sessions/sess-a` + 工作区根、`setActiveSession`、`registerBrowserFileTabClickIpc`），经
  `ctx.browserArea` 暴露——`await ctx.browserArea.openFile({ workspaceId:
  ctx.workspaceId, sessionId: ctx.session, path })` 直接开文件标签页（不经渲染端
  链接分流）。渲染端分流（U8b）：宿主页的对话文件链接走共享 lib/chat-link-routing file
  分支（`window.__harness.openFileLink(path)` → 'opened' | 'preview'），preload 的
  `browserArea` 桥补了 `openFile` 与 `onFileFallback`（FILE_FALLBACK 广播由宿主页
  `window.__harness.fileFallbacks()` 记录）；文件标签页 preload（可信点击桥）由 build.mjs
  构建到 `<BUILD>/browser-file-tab-preload.cjs`（BPM 从 main.cjs 同目录解析）。
- `pages/host.tsx` 不在任何 Tailwind `@source` 范围内——只在 host.tsx 里用的类不会生成 CSS，
  宿主页新增 UI 用内联样式。
- ctx 已含 `host / manager / fixtureServer / workspace / session / workspaceId / evidence /
  capture / check / guestConsoleErrors / setDialogResponse`；需要新能力（如 CDP、网络拦截桩）时在
  `types.ts` 上扩展成员，不改旧成员。
- 夹具服务按路径计数：BROWSER-02 断言白名单外资源零命中时用 `fixtureServer.hits('/remote/leak.png')`。
