# POO-368 sidebar-UX E2E harness

右侧栏与文件页交互梳理卡（POO-368）的验收 harness：**真实 Electron + 生产
TabShell + 生产 AppShell**（整个 shell 组合挂载，比三个先例高一层的集成面），
覆盖浏览器区（poo265 世界）、文件页（poo261/poo304 世界）与 shell 级行为
（挂起/park/收回可见性/成员开关）。只隔离账号 / 空间 / 会话 / IPC 传输 /
项目数据边界——**不含登录后的生产后端，不向产品安装任何夹具内容**。

结构镜像 `e2e/poo304-file-preview/`（构建/运行/场景注册表/证据收据），三处
先例组合：

- `poo265-browser-unify`：真实 `BrowserPaneManager` + `BrowserAreaManager`
  （网页/文件/应用页签、元素选取、U6 独立窗口 carrier、真实 `CanvasPopupManager`
  应用页签、本地 http 夹具页）；
- `poo261-project-facts`：可编程 pc*/pm* 项目数据 wire（资产、事实条目、
  capabilities、延迟、故障注入——SX-14 的失败面靠它）；
- `poo304-file-preview`：**真实 home** 下 `poo368-test-` 前缀工作区（预览包含
  判定按 home ∪ temp ∪ 调用方目录比较，绝不放 tmpdir）、生产读取语义的
  fixture 文件通道、OS 边界记录器纪律。

## 运行

从仓库根：

```sh
bun apps/electron/e2e/poo368-sidebar-ux/run.mjs
```

退出码 0 = 注册表里 `status:'implemented'` 且属于本轮 pass 的场景全部通过。
长命令建议包一层超时：

```sh
perl -e 'alarm 2400; exec @ARGV' bun apps/electron/e2e/poo368-sidebar-ux/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO368_BUILD_DIR` | `/tmp/poo368-sidebar-ux-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；解析后落在工作树内直接报错退出） |
| `POO368_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**：每轮运行写独立的 `run-<时间戳>-<pid>/` 子目录（`runtime.json`、截图 PNG + `.capture.json` 收据、场景证据 JSON、`SX-01-armed-samples` 等采样）。显式指定不清理；默认根保留最近 20 个 `run-*` |
| `POO368_SCENARIOS` | 本轮 pass 全部 implemented | 逗号分隔场景 id，如 `SX-01,SX-12` |
| `POO368_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |
| `POO368_REACT_DEV` | （关闭） | `1` 时按 React 开发版构建宿主页（报错带组件栈，诊断道） |
| `POO368_REDUCED_MOTION` | （关闭） | `1` = SX-20 的 reduced-motion pass：app 启动前加
`force-prefers-reduced-motion`，只跑 `reducedOnly` 场景（SX-04-R / SX-12-R） |

## 场景矩阵（automatable 子集）

| 场景 | 覆盖 | 说明 |
|---|---|---|
| SX-01 | 规则 01/Q1 | 导航行行尾选元素=纯图标（h-7 w-6 几何、无文字、悬停提示原文案）；armed=aria-pressed + 高亮 + tooltip 采样；再点退出 |
| SX-02 | 规则 02/Q2 | 独立窗口 Row1=[＋,放回主窗口]、无「弹出为独立窗口」、Row2 无按钮；放回主窗口→回右栏+窗口关闭 |
| SX-03 | 规则 03/Q3 | 头部入口=lucide-panel-right、展开高亮、「收起/打开右侧栏」口径；Row1 折叠钮同口径 |
| SX-04 | 规则 04/06/Q6 | 技能视图与全局设置面：右栏瞬时折叠（宽度 0 + instant-fold 标记 + 无 width 过渡）；切回恢复页签与展开态 |
| SX-05 | 规则 04/Q4 | 网页/文件/应用三类页签开着返回首页：`nativeFaces()` 全部非 embedded（park）+ 整窗截图；回项目恢复离开前页签 |
| SX-06 | 规则 04 | armed 选取中返回首页→回项目不残留（aria-pressed=false + 原子态清空） |
| SX-07 | 规则 02/05 | 独立窗口开着回首页：carrier 不动仍显示原页面；首页关窗（红叉同义）静默收回+主窗口零残留 |
| SX-08 | 规则 07/Q7 | chips=[全部/文件/事实]；「仅看事实源」开/关回原 kind；与搜索组合 |
| SX-09 | 规则 08/Q7 | 行内「事实源」徽标（Bookmark+文字）；取消书签徽标即时消失（本地先行）；恢复 |
| SX-10 | 规则 09/Q8 | 单击文件行→右栏开预览页签（真实 openFile wire）+ 行 accent 描边；关页签描边消退；书签/⋯不触发行；回收站行不可点；合成拖选不触发 |
| SX-11 | 规则 10/D | 单击 .fig→统一说明页（标题/副文案/「用默认应用打开」）；主按钮点击走 OS 打开记录器 |
| SX-12 | 规则 11/Q9 | 点事实行→右栏收起+380px 详情列；关详情右栏恢复；多页签无四列挤压；独立窗口打开时不触发（E 现状） |
| SX-13 | Q9 边界 | 无会话项目（新开空项目页签）落地页切文件视图、点文件→全屏浮层预览（`pc-preview-overlay`），右栏不开页签 |
| SX-14 | 规则 13/SWR | 快速切筛选（含未缓存 key）不僵住不白屏；写操作（标事实源）列表不进 loading、行不消失；失败保留旧数据+stale 横幅 |
| SX-15 | 规则 13 | 首进文件页 capabilities 与列表并行发出 |
| SX-16 | 规则 14/M1 | 成员按钮 toggle（push 形态实驱动、aria-expanded、焦点回按钮）；drawer 形态原生视图挂起断言 |
| SX-17 | 规则 16 | 同项目切会话 A→B 右栏随会话隔离；窄窗 AUTO 弹出/拉宽收回/AUTO 切会话不弹 toast（P1 回归） |
| SX-21 | 规则 02 C | 非归属页收回：toast「已收回「项目名」的右侧栏」+「前往」→跳归属项目+右栏展开 |
| VISUAL-01 | SX-19 证据面 | 定案图同状态整窗截图 11 张（对照表见 EVIDENCE.md） |
| SX-04-R / SX-12-R | 规则 17/SX-20 | reduced-motion pass（`POO368_REDUCED_MOTION=1`）：折叠/互斥瞬时与降级规格 |

SX-18（i18n 三闸门/快照）与 SX-19（静态视觉门禁）不在本 harness——归主线；
本 harness 产出 SX-19 的**截图对照证据**。SX-07 与 SX-21 拆开跑（前半：carrier
存活与静默收回；后半：toast + 前往完整链路）。

## 宿主页组合（pages/host.tsx）

生产组件全部按 App.tsx ready 分支的 provider 顺序挂载：

```
JotaiProvider(种子会话原子) > ThemeProvider > TooltipProvider > ActionRegistryProvider
  > FocusProvider > DismissibleLayerProvider > ModalProvider > EscapeInterruptProvider
  > AppShellProvider(夹具 shell 值) > ProductSpaceProvider(夹具空间)
  > MemberCatalogProvider(never-loaded 桩) > TabShellProvider > TabShell(TopBar+页签条+TabContent)
      renderPolo = NavigationProvider > AppShell(contextValue)
  + HarnessBridge（暴露 window.__harness）
```

TabContent 的挂起源 B、TabShell 的全局设置面挂起源、AppShell 的 skills 视图
挂起桥与收回可见性 hook、ChatPage 的成员开关与合并文件库、RightSidebarPane
的瞬时折叠——**全部是生产源码在真窗口里跑**，harness 只通过生产入口驱动
（`useTabShell().activateHome()`、`lib/navigate`、`publishOpenProjectSkillsView`、
`openGlobalSettings()`、真实 `BrowserAreaManager`）。

## 夹具边界

- 账号/空间：`setSyncTrustedProductSpaceAccountId` 等注入；会话
  `sess-apollo-main`（项目会话）/`sess-apollo-plain`（普通会话），工作区
  `ws-apollo`；
- 工作区：**真实 home** 下 `poo368-test-<时间戳>-ws`（`sessions/sess-apollo-main`
  会话目录、`fixtures/` 项目文档（docx/fig/md）、`genui-apps/poo368-canvas/`
  应用包、`Polo/项目文件/…` 下载布局）。收尾只删除严格 `poo368-test-` 前缀目录；
- `fixture-pc`/`fixture-pm`：可编程项目 store（延迟、coded 故障注入、每调用
  记录进 `runtime.json` 的 pcCalls）；
- `fixture-file`：生产读取语义（`validateFilePath` 真校验器）；
- OS 边界是**记录器**：openUrl/openFile/showInFolder/shell.openExternal 只记录
  不执行；未被场景认领（`ctx.claimOsOpens()`）的记录使整轮失败；
- 原生对话框桩化记录（默认取消按钮）；右键菜单弹出中性化；
- console error 按「生产面」分类：宿主页与 `<BUILD>/pages|renderer` 加载的页面
  error 判失败（可 `claimConsoleErrors()` 声明）；已知环境噪音（file:// 下
  pdf.js worker 警告、React DEV 构建的 validateDOMNesting）记档不判。

## 运行纪律（后续单元写场景须知）

- 场景间的 reset 除了销毁区域/实例/夹具复位外，还会**把 shell 恢复到
  polo/project 面**（前一场景留在首页会通过挂起通道把右栏折叠带进下一场景），
  并清掉全局设置面 / 技能视图 overlay。
- 以「首页收尾」的场景（SX-07 等）在断言完成后**显式回项目页签**——与
  reset 的面恢复同一口径。
- `pcListCapabilities`/`pcListAssets` 的首挂载并行断言读**全进程调用日志的
  首对**（客户端 SWR 缓存跨场景持续，后进文件的挂载不再发 wire——按挂载
  计数断言天然 flaky）。
- 客户端库筛选状态跨场景持续（pane 常驻）：`gotoFiles` 先归位「全部」。

## 已知限制 / 与真机的差距

- 独立窗口关闭用 `carrierWindow.close()`（与窗口红叉同一 close 路径）；
  真实红绿灯点击属真机走查（macOS）。
- Radix tooltip 在 armed 后被 grace-close，合成 pointermove 不可靠重开——
  SX-01 的 tooltip 文案切换按采样记录（`SX-01-armed-samples` 证据），armed
  状态断言走生产声明的 aria-pressed 信号；tooltip 文案切换的确定性断言由
  NavRow 交互单测承担。
- 窄窗 AUTO 弹出用 `host.setSize(700)` 驱动（真实拖拽缩放的等价 IPC 路径）。
- SX-17 的删会话分支未纳入（需要会话列表右键菜单编排，主覆盖在
  AppShell 隔离测试）；其余回归子集（切会话/compact AUTO）已覆盖。
- harness 窗口带原生红绿灯（`hiddenInset`，与产品 window-manager 同参），
  截图与定案图同画法。

## 类型检查

```sh
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo368-sidebar-ux/tsconfig.harness.json
```

（基线：产品侧 `FileTabContent.tsx` / `ProjectFileLibrary.tsx` 各有一条 tsc
报错——`e2e/poo304-file-preview` 的 harness tsc 同样存在，属存量表，非本
harness 引入。）

## 截图归档

截图 PNG 属运行证据，**不进 git**：每轮在 `POO368_EVIDENCE_DIR` 的
`run-*/` 里（`runtime.json` + PNG + `.capture.json` 收据）；归档副本放
`screenshots/`（本目录内 `.gitignore` 全遮）或 `/tmp` 归档路径，见
EVIDENCE.md 的记录。
