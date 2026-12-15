# POO-368 U6 — E2E 验收证据（poo368-sidebar-ux harness）

- **来源分支/HEAD**：`POO-368/feature/right-sidebar-ux` @ `d457f9e76`（含修复批六
  `39a60cc1b`、修复批七 `d457f9e76`；U6 收尾时树上无更新提交）。harness 代码 =
  `apps/electron/e2e/poo368-sidebar-ux/`（本目录）。
- **运行方式**：`bun apps/electron/e2e/poo368-sidebar-ux/run.mjs`（构建产物与
  证据在 `/tmp/poo368-sidebar-ux-<hash>/evidence/run-<时间戳>-<pid>/`；reduced
  遍加 `POO368_REDUCED_MOTION=1`）。
- **PASS 口径**：场景内 `check()` 全过 + 0 未认领 production-surface console
  error + 整窗/载具截图留存（每张 PNG 附 `.capture.json` 采集收据）。

## 一、场景 × 结果（正常遍，最终 HEAD 全量）

> 下表由最后一轮全量运行填充（见「运行记录」）；每一行的证据文件在当轮
> run 目录内：`<场景ID>.png`（截图）+ `<场景ID>.json`（断言与采样证据）。

| 场景 | 覆盖 | 结果 | 关键证据（run 目录内） |
|---|---|---|---|
| SX-01（13 checks 全过） | 纯图标选元素钮 + armed | **PASS** | `SX-01-sidebar-rest.png`、`SX-01-sidebar-armed.png`、`SX-01-armed-samples.json` |
| SX-02（10 checks 全过） | 独立窗口 Row1/Row2 + 放回主窗口 | **PASS** | `SX-02-carrier-row1.png`、`SX-02-back-to-sidebar.png`、`SX-02-carrier-diag.json` |
| SX-03（9 checks 全过） | PanelRight 头部入口 + 折叠口径 | **PASS** | `SX-03-collapsed.png`、`SX-03-fold-samples.json` |
| SX-04（11 checks 全过） | 技能/设置面瞬时折叠与恢复 | **PASS** | `SX-04-skills-folded.png`、`SX-04-settings-folded.png`、`SX-04-skills-resumed.png` |
| SX-05（13 checks 全过） | 三类页签回首页 park/恢复 | **PASS** | `SX-05-home-no-residue-{web,file,app}.png` |
| SX-06（8 checks 全过） | armed 不残留 | **PASS** | `SX-06-disarmed-after-return.png`、`SX-06-home-park-timeline.json` |
| SX-07（7 checks 全过） | 独立窗口回首页存活 + 红叉静默收回 | **PASS** | `SX-07-home-carrier-alive.png`、`SX-07-after-close-home.png` |
| SX-08（27 checks 全过） | chips=全部/文件/事实 + 仅看事实源 | **PASS** | `SX-08-factsource-only.png` |
| SX-09（9 checks 全过） | 事实源徽标 + 即时消失 | **PASS** | `SX-09-badge-on.png`、`SX-09-badge-off.png` |
| SX-10（17 checks 全过） | 点行预览 + 描边 + 守卫 | **PASS** | `SX-10-row-click-preview.png`、`SX-10-outline-cleared.png` |
| SX-11（8 checks 全过） | 统一说明页（.fig） | **PASS** | `SX-11-unsupported-face.png`、`SX-11-after-primary-click.png` |
| SX-12（15 checks 全过） | 事实详情 ↔ 右栏互斥 | **PASS** | `SX-12-detail-pane-collapsed.png`、`SX-12-multitab-no-squeeze.png`、`SX-12-popout-no-trigger.png` |
| SX-13（8 checks 全过） | 无会话项目落地 → 全屏浮层 | **PASS** | `SX-13-landing-fullscreen-overlay.png` |
| SX-14（19 checks 全过） | SWR 不僵住/写不进 loading/stale 面 | **PASS** | `SX-14-write-keeps-list.png`、`SX-14-stale-face.png` |
| SX-15（4 checks 全过） | capabilities 与列表并行 | **PASS** | `SX-15-parallel-first-load.png` |
| SX-16（14 checks 全过） | 成员按钮 toggle（push 实驱动 + drawer 挂起） | **PASS** | `SX-16-members-push-open.png`、`SX-16-members-closed.png`、`SX-16-members-drawer.png` |
| SX-17（9 checks 全过） | 回归子集（切会话隔离/窄窗 AUTO） | **PASS** | `SX-17-narrow-auto-popout.png` |
| SX-21（8 checks 全过） | 收回 toast + 「前往」全链路 | **PASS** | `SX-21-returned-toast.png`、`SX-21-go-restored.png` |
| VISUAL-01（2 checks 全过） | 定案图同状态整窗截图 | **PASS** | `VISUAL-*.png`（11 张，对照见下节） |

## 二、reduced-motion 遍（SX-20，`POO368_REDUCED_MOTION=1`）

| 场景 | 覆盖 | 结果 | 证据 |
|---|---|---|---|
| SX-04-R | reduced 下技能折叠仍瞬时（无 270ms 弹簧） | **PASS** | `SX-04-R-skills-folded.png` |
| SX-12-R | reduced 下互斥同帧切换/详情列瞬时 | **PASS** | `SX-12-R-mutex-folded.png`、`SX-12-R-mutex-restored.png` |

进程级前提断言：`window.matchMedia('(prefers-reduced-motion: reduce)')` 为 true
（Chromium `--force-prefers-reduced-motion`）。

## 三、视觉对照表（SX-19 的证据面）

定案图 = `docs/plans/poo368-ui-alignment/shots/full/`；harness 同状态整窗截图
= 当轮 run 目录 `VISUAL-*.png`（外加 `SX-10-outline-cleared.png` 补 q8-a-2 的
「描边已消退」态）。**并排合成图归档**：`/tmp/poo368-visual-archive/cmp-*.png`
（生成脚本 `archive-visual.py`；截图二进制不进 git，归档副本另存
`screenshots/`——见第五节）。

| 定案图 | harness 截图 | 结论 | 说明 |
|---|---|---|---|
| chat-q1-a | VISUAL-chat-q1-a | 一致 | 对话 + 右栏网页页签；导航行行尾图标组一致（纯图标选元素钮） |
| chat-q1-a-armed | VISUAL-chat-q1-a-armed | 一致 | armed 高亮（bg-primary/10）+ Row1 布局不变 |
| popout-q2-a | VISUAL-popout-q2-a | 一致（含已知偏差） | 独立窗口 Row1=[＋,放回主窗口]、无「弹出为独立窗口」；**已知预期偏差（工单记档不回改）**：q2-a 第二行行尾选元素钮在定案图里是旧文字样式，真机（本截图）已是纯图标+tooltip——按 U1/Q1 定案 |
| chat-q3-a | VISUAL-chat-q3-a | 一致 | 头部入口 PanelRight（非 globe）、展开灰底高亮 |
| chat-q3-a-collapsed | VISUAL-chat-q3-a-collapsed | 一致 | 折叠态头部入口文案/图标随态切换 |
| files-q7-a | VISUAL-files-q7-a | 一致（含已知偏差） | chips=全部/文件/事实 + 「仅看事实源」+ 状态 chips + 已归档；差异=夹具内容与右栏页签内容（网页夹具页 vs 定案图的发布检查清单.md），另 P2 记档项「右栏展开时筛选条两行」在本图同样可见（记档不立卡） |
| files-q7-a-on | VISUAL-files-q7-a-on | 一致 | 「仅看事实源」开：书签文件独存 |
| files-q8-a-1 | VISUAL-files-q8-a-1 | 一致 | 点行后右栏文件页签 + 行 accent 描边（ring-2 ring-accent） |
| files-q8-a-2 | SX-10-outline-cleared | 一致 | 关页签后描边消退（描边派生自右栏真实状态） |
| files-q9-a-1 | VISUAL-files-q9-a-1 | 一致 | 事实详情列 380px、右栏收起（永不同现） |
| files-q9-a-2 | VISUAL-files-q9-a-2 | 一致 | 关详情后右栏恢复 |
| members-push | VISUAL-members-push | 一致（含已知偏差说明） | 成员 push 面板（项目名头 + 成员列表 + 添加成员）；定案图对 push 态的成员按钮高亮差异无说明，本图与现行为一致（开态紫底 bg-accent/10） |

截图环境差异（记档）：harness 窗口带原生红绿灯（`titleBarStyle: hiddenInset` +
`trafficLightPosition {18,17}`，与产品 window-manager 同参），定案图为工作台
同款画法；夹具项目/文件内容与定案图文案不同（对照判结构与时点，不判文案内容）。

## 四、发现的产品缺陷清单

**范围内、批六已修（U6 只验证）**——六条 P1 均在本 harness 场景覆盖面内：

1. 说明页主按钮报错（SX-11 验证：主按钮点击现走 pcFetchProjectFile 外开记录
   器，`SX-11-after-primary-click.png`）；
2. 降权行仍可点（SX-10 守卫组运行通过）；
3. 事实借用锁死文件列表降权（SX-14 运行通过）；
4. 跳转开详情被自动关（SX-12 互斥链路运行通过）；
5. 技能视图+⌘, 右栏重开（SX-04 运行通过）；
6. poo196 e2e 点位（批六自修，非本 harness 范围）。

**U6 harness 自发现（夹具面，非产品缺陷）**：均为 harness 侧修复——
pcListFacts/pcSetConfirmed 的 fixture 响应形状按生产 wire 对齐、shell 挂载
所需的 electronAPI 形状补齐（listViews/getUnreadSummary/checkForUpdates/
pskill*）。

**疑似产品缺陷（清单外，未修，建议另立卡核查）**：
- **回收站首载可能卡「正在加载回收站…」**（SX-10 调试期间观察）：写操作
  （书签切换）后立刻进回收站视图，trash 首载 wire 已 ok 返回 1 行，但
  `trashLoading` 不清除、列表不渲染；用户点「刷新」后恢复。发生在修复批七
  （F-A..F-H 竞态改造，`d457f9e76`）之后，触发序列=写→立刻切 trash；不触发
  于先切 trash 再写。证据：`SX-10-trash-diag.json`（历史 run，输出在 harness
  汇报）。不属于本卡 SX/规则覆盖面（回收站视图属 POO-261/328 面），按纪律
  不由 U6 修复——建议交由批七责任人或另立卡复核。

## 五、截图归档

- **终版运行（本文件数字的来源）**：
  - 正常遍 `/tmp/poo368-sidebar-ux-7815fbaa/evidence/run-20261214-142311-80173/`
    （19 场景 211 checks 全过、46 张截图收据、runtime.json）；
  - reduced 遍 `/tmp/poo368-sidebar-ux-7815fbaa/evidence/run-20261214-142416-80485/`
    （SX-04-R / SX-12-R，12 checks）。
- 每轮证据（含全部截图 PNG + `.capture.json` 收据 + runtime.json）：
  `/tmp/poo368-sidebar-ux-*/evidence/run-*/`（保留最近 20 轮）。
- 并排视觉对照：`/tmp/poo368-visual-archive/cmp-*.png`（12 张，定案图 | harness
  截图左右并排）。
- 归档副本：`screenshots/`（本目录内，`.gitignore` 全遮，不进 git；已复制终版
  运行的 46+ 张截图）。

## 六、运行记录

| 时间（本地） | HEAD | 遍 | 结果 | 证据目录 |
|---|---|---|---|---|
| 2026-12-14 22:23 | `2f3877602ed5` | 正常遍（19 场景全量） | 19/19 通过，211 checks，0 console error | `/tmp/poo368-sidebar-ux-7815fbaa/evidence/run-20261214-142311-80173` |
| 2026-12-14 22:24 | `2f3877602ed5` | reduced-motion 遍（SX-20） | 2/2 通过，12 checks，0 console error | `/tmp/poo368-sidebar-ux-7815fbaa/evidence/run-20261214-142416-80485` |
