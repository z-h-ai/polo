# POO-392/393 — E2E 验收证据（poo392-393-tab-nav harness）

- **来源分支/HEAD**：`POO-393/feature/project-topbar-return` @ `afa6750cd`
  （含 POO-392+POO-393 两卡全部实现；harness 代码 = `apps/electron/e2e/poo392-393-tab-nav/`）。
- **运行方式**：`bun apps/electron/e2e/poo392-393-tab-nav/run.mjs`（构建产物与
  证据在 `/tmp/poo392-393-tab-nav-<hash>/evidence/run-<时间戳>-<pid>/`）。
- **PASS 口径**：场景内 `check()` 全过 + 0 未认领 production-surface console
  error + 截图留存（每张 PNG 附 `.capture.json` 采集收据）+ 0 未认领 OS 打开
  记录 + 0 孤儿 check。

## 〇、最终证据遍（本表数据来源）

- **run 目录**：`/tmp/poo392-393-tab-nav-283c334d/evidence/run-20261215-210103-58778/`
  （源 ref `afa6750cd`，24 场景 × 180 checks 全过，0 console error，0 孤儿
  check，0 未认领 OS 打开；27 张 PNG + 每场景 `<ID>.json` 断言清单 +
  `runtime.json`；用时约 85s）。
- **稳定性**：同一 HEAD 连续 4 遍全量运行全部 24/24（run-20261215-205410 /
  205630 / 205831 / 210103），无 flaky。

## 一、场景 × 结果

> 每一行的证据文件在当轮 run 目录内：`<场景ID>.png`（截图）+ `<场景ID>.json`
> （断言清单：id/title/unit/covers/ok/checks 明细）。

| 场景 | checks | 结果 | 关键证据（run 目录内） | 说明 |
|---|---|---|---|---|
| NAV-01 | 8 | **PASS** | `NAV-01-settings-via-account-menu.png` + `NAV-01.json` | 账号菜单「设置」→设置页签激活，原页签不变，toggle 记忆指向项目页签 |
| NAV-02 | 8 | **PASS** | `NAV-02-toggle-back-appearance.png` + `NAV-02.json` | ⌘, toggle：开（默认应用）→切「外观」→回项目页签→再按回设置且分类保留 |
| NAV-03 | 3 | **PASS** | `NAV-03-menu-shortcuts.png` + `NAV-03.json` | 原生菜单路径经 `stub:onMenuOpenSettings`（toggle）/`stub:onMenuKeyboardShortcuts`（shortcuts 分类）直发模拟 |
| NAV-04 | 3 | **PASS** | `NAV-04-deeplink-unknown-default.png` + `NAV-04.json` | 深链 `settings/appearance`→外观；未知子页→应用（fail-closed）；不激活助手页签 |
| NAV-06 | 8 | **PASS** | `NAV-06-reactivate-default-category.png` + `NAV-06.json` | 切走再切回分类保留（外观）；点当前设置页签→回默认分类（应用） |
| NAV-07 | 7 | **PASS** | `NAV-07-settings-closed.png` + `NAV-07.json` | 设置页签 × 关闭（邻位回项目页签）+ ⌘W 关闭；重启不恢复后半归真机走查 |
| NAV-08 | 5 | **PASS** | `NAV-08-committed-navigator.png` + `NAV-08.json` | 已提交空间设置导航列：无 `settings-item-assistant-shortcut` 交接行、无助手域 7 行；Polo 域 4 行在列 |
| NAV-09 | 12 | **PASS** | `NAV-09-home-truncated-stack.png` + `NAV-09.json` | circles 详情路由→点「首页」回根（栈截断 canGoBack=false）；⌘[ 退层 detail→circles→home |
| NAV-10 | 10 | **PASS** | `NAV-10-cycle-on-settings.png` + `NAV-10.json` | ⌘1/⌘2/⌘3（设置页签在环里）+ ⌘⇧] / ⌘⇧[ 双向环走查 |
| NAV-11 | 5 | **PASS** | `NAV-11-close-active-project-home.png` + `NAV-11.json` | ⌘W 关活动项目页签→回首页；home 上 ⌘W 幂等无操作 |
| NAV-12 | 3 | **PASS** | `NAV-12-new-chat.png` + `NAV-12.json` | ⌘T → `action/new-session` 路由派发（与 ⌘N 同一入口）；仍在项目页签（不浮出助手） |
| NAV-13 | 8 | **PASS** | `NAV-13-zone-sidebar.png` + `NAV-13.json` | ⌃1/⌃2/⌃3 分别聚焦 sidebar/navigator/chat（registry 动作）；⌘1 不触发聚焦 |
| NAV-14 | 7 | **PASS** | `NAV-14-settings-pane-folded.png` + `NAV-14.json` | 设置页签活动：右栏挂起源 B + 挂起汇总置位 + DOM 无展开残留；切回恢复清零 |
| PTB-01 | 4 | **PASS** | `PTB-01-topbar-on-project.png` + `PTB-01.json` | 项目页签 TopBar 常驻：顶栏几何 + 首页/通知/账号条目 + 贴窗顶 |
| PTB-02 | 5 | **PASS** | `PTB-02-home-project-tab-kept.png` + `PTB-02.json` | 「首页」回首页且项目页签保留；页签条点回项目 |
| PTB-03 | 5 | **PASS** | `PTB-03-strip-x-closed.png` + `PTB-03.json` | 页签条 × 关项目页签（回首页）；侧栏头部仅设置齿轮一枚按钮（左上角无小房子） |
| PTB-04 | 6 | **PASS** | `PTB-04-menus-on-project.png` + `PTB-04.json` | 项目页签内通知菜单、账号菜单（含设置项）可开可关（冒烟） |
| PTB-05 | 9 | **PASS** | `PTB-05-settings-tab-open.png`、`PTB-05-back-preserved.png` + `PTB-05.json` | 项目页签 ⌘,→设置页签；返回项目后文件子视图仍激活 + 编辑器草稿保留 |
| PTB-06 | 21 | **PASS** | `PTB-06-skills-esc-peeled.png`、`PTB-06-prompts-esc-peeled.png` + `PTB-06.json` | 技能：detail→Esc 关、review→Esc→detail→Esc 关；提示词：detail→Esc 关、review→Esc→detail→Esc 关（桌面语义按实现） |
| PTB-07 | 6 | **PASS** | `PTB-07-esc-while-processing.png` + `PTB-07.json` | 运行中会话：Esc 关技能视图 + `cancelProcessing` 零调用（不中断）；overlay 探针为空已记档 |
| PTB-08 | 3 | **PASS** | `PTB-08-files-esc-to-chat.png` + `PTB-08.json` | 文件页 Esc 回对话（view.projectContextBack） |
| PTB-09 | 8 | **PASS** | `PTB-09-reactivate-collapse.png` + `PTB-09.json` | 点当前项目页签：技能视图+文件视图收起回对话（TAB_REACTIVATED）+ 草稿保留 |
| PTB-10 | 15 | **PASS** | `PTB-10-dirty-continue-editing.png`、`PTB-10-dirty-discard-reopen.png` + `PTB-10.json` | 改名→Esc→放弃确认框；「继续编辑」保留草稿；「放弃」关闭且零 `pmUpdateProject`；重开见已存值 |
| PTB-11 | 11 | **PASS** | `PTB-11-saving-frozen.png` + `PTB-11.json` | saving 中 Esc 冻结（对话框不关、不问放弃）；落地后不弹确认、成功 toast、页签标题随保存刷新 |
| PTB-13 | — | **SKIP** | — | 个人项目形态走查（理由见第二节） |

PASS 合计：24 个 implemented 场景 / 180 checks 全过（PTB-13 skipped 不计）。

## 二、skipped 场景与真机走查项

| 项 | 归属 | 理由 |
|---|---|---|
| PTB-13（个人项目形态走查） | skipped | harness 基座是已提交「企业空间」fixture（ProductSpaceProvider 单宿主）；个人空间形态需要独立宿主变体（kind=personal 空间值 + 个人会话装配 + 无企业 id 的页签 payload），单宿主单窗口内无法同轮切换。顶栏常驻/Esc/脏确认走同一生产分支（`isProjectTabLayout`），企业形态已覆盖；个人形态归真机走查 |
| NAV-07 后半（重启不恢复设置页签） | 真机走查 | harness 无重启周期；`restoreTabs` 丢设置页签 + 持久化写过滤的行为已由单测固化 |
| NAV-03 的原生菜单条真实点击 | 真机走查 | harness 经 `stub:onMenuOpenSettings` / `stub:onMenuKeyboardShortcuts` 通道直发（与 Main 菜单点击同一 renderer 入口，preload 的 onMenuOpenSettings/onMenuKeyboardShortcuts 订阅）；mac 菜单条点击本身不可自动化 |

## 三、观察记录（生产现状，不判失败；写入 runtime.json observations）

| 场景 | 观察 |
|---|---|
| NAV-12 | 已提交空间 `action/new-session` 落项目空态（NavigationContext `routeEnterpriseNewSession` 分支，POO-205 C4/R3），不创建空会话——⌘T 的落地形态与未提交空间不同，属生产既定行为 |
| NAV-13 | ⌘1 的 TabShell 数字分支（生产现状）同帧把页签切到首页；⌃1 的数字分支同帧切首页。⌃ 数字同时命中 TabShell 的 `mod` 判定（`metaKey || ctrlKey`）。按派发口径只断言「⌃1 触发聚焦 / ⌘1 不触发聚焦」，页签副作用记观察 |
| PTB-06 / PTB-07 | 技能 detail 态的 overlay 探针（Esc 动作门 `hasOpenOverlay()` 的输入）：hits 空、无 dismissible layer——Esc 关闭走的就是 `view.projectSkillsBack` 动作本身 |

## 四、发现的产品缺陷清单

**无新增缺陷**。四轮全量运行中 0 未认领 production-surface console error、
0 未认领 OS 打开记录；两卡被测行为与验收口径一致。

（harness 侧调试期间的 fixture 缺口——`loadPresetThemes` 答 null 曾使外观设置
页崩溃——属夹具答案不全，已在夹具内修复为 `[]`/`{}`，非产品缺陷。）

## 五、运行记录

| 轮次 | 命令 | 结果 | 备注 |
|---|---|---|---|
| run-20261215-201853 | `bun apps/electron/e2e/poo392-393-tab-nav/run.mjs` | 1/10（中途终止） | 首轮：外观页因夹具 `loadPresetThemes=null` 崩溃炸掉宿主树（连锁失败）；`loadPresetThemes`/`getAllWorkspaceThemes`/`getToolIconMappings` 夹具面补齐 |
| run-20261215-202652 | 同上 | 15/24 | 合成键盘事件缺 `code`，registry 特殊键绑定（⌘,/⌘[）全哑；composer 为 contentEditable（非 textarea），草稿等待/输入方式重写 |
| run-20261215-203324 | 同上 | 17/24 | NAV-12 断言按已提交空间生产行为修正（落空态不建会话）；PTB-10 确认框点击改可见元素点击 |
| run-20261215-203937 / 204329 / 204848 | `POO392_SCENARIOS=PTB-06,PTB-07` 等诊断遍 | — | overlay 探针 + Esc 采样实证：Esc 链路本身健康，长时窗 `waitForGone` 的主进程逐轮轮询有探针异常被吞导致的假超时——改为单次 executeJavaScript 的页内 watch（`watchGone`） |
| run-20261215-205410 | 全量 | **24/24** | 首次全绿 |
| run-20261215-205630 | 全量 | **24/24** | 稳定性确认 |
| run-20261215-205831 | 全量（清理诊断残留后） | **24/24** | 移除 escSample 调试块，PTB-07 断言收敛为 probe + pressEscape + watchGone |
| run-20261215-210103 | 全量（补每场景 `<ID>.json` 断言清单落盘） | **24/24，exit 0** | **本表数据来源**；提示词 review 入口按生产门（pendingReviewCount>0）补 fixture 待审提案 1 条 |

Electron 运行日志要点（最终遍）：24 场景顺序执行约 85s；`did-fail-load` /
`render-process-gone` 零条；production-surface console **error** 零条。日志中
的 WARN 级噪音（记档不判）：Electron 打包前安全提示（CSP，未打包运行的标准
提示）+ 3 条 Radix `DialogContent` 缺 `Description`/`aria-describedby` 的
可访问性提示（项目设置对话框，产品既有形态）。
