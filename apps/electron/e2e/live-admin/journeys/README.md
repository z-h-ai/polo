# journeys/apps-refactor.ts — 画布应用与生成式界面卡片重构旅程（POO-339）

集中验收卡 POO-339 的旅程框架与三个在跑阶段（`converse`、`evidence`、`toggles`），
外加 `home-scan`、`restart`、`conclude`。在真实项目会话里驱动真实模型（预发），
覆盖 33 个验收场景中本框架阶段能产证据的部分；右栏页签、重启恢复、首页保存、
打包形态、升级类场景属于集成后候选构建的面，结论里记 `not_run`。共享助手在
`apps-refactor-lib.ts`（LABELS 收新旧两版文案，切到改名后的界面是纯数据改动）。
只引用上游卡的 `../cdp.ts` 与 `../launch.ts`（不改它们）；不改任何产品代码。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `converse` | `--instance <N>`；`--instance-root <目录>`；`--evidence-dir <E>`（都必填）；`--project-id <编号>`（必填，企业验收项目）；`--label <运行标号>`（可选） | 进项目 → 「新建会话」→ 依次发 7 步消息（每轮 5 分钟上限、每轮只发一次、失败不重试）：① card 三按钮界面卡片 ② app1 加法计算器 ③ app2 摄氏转华氏 ④ share-q 问分享（只取证）⑤ big-table 25 行表（datatable 块 vs 新应用）⑥ card-click 点回第一张卡片的首个按钮 ⑦ named-skill 再开一条会话点名 `[skill:polo-create-app]`。每步写 `<E>/converse/<步骤>/result.json` + 截图，最后写 `<E>/converse/summary.json` | 0 全过；1 有步骤未过；2 用法 |
| `evidence` | `--instance`；`--instance-root`；`--evidence-dir <E>`；`--session <id>`（必填）；`--session2 <id>`（可选，点名技能的会话） | 不发消息。在实例目录定位会话日志（`config/workspaces/<工作区>/project-sessions/<项目>/sessions/<id>/session.jsonl` 与会话目录里 `.pi-sessions/` 的 Pi 转录），解析每轮工具名序列与关键参数、技能发现块（是否列出 polo-create-app、source、readPath、是否内联正文）、技能先读后建的位置、大表轮是否调了 generate_app。技能缺席 → `status: "not_applicable_on_this_build"`，原文照录，不崩。写 `<E>/evidence/result.json` | 0 写出；1/2 同上 |
| `toggles` | `--instance`；`--instance-root`；`--evidence-dir <E>`；`--project-id`（必填） | 打开 设置→工具页（顶栏账号菜单 → 设置… → `settings-item-tools`），截图并记录两个开关行标签（内联卡片「交互式界面卡片」、应用开关旧「画布应用」新「在对话中创建应用」）→ 关内联卡片开关：项目新建会话要三按钮卡片，断言没有卡片并截回复 → 拨回 ON → 关应用开关：新会话要计算器应用，断言没有应用卡片并记录回复是否提及该功能 → 拨回 ON。`finally` 与异常路径都强制恢复两个开关为 ON。写 `<E>/toggles/result.json` + 截图 | 0 全过；1 未过或阻塞；2 用法 |
| `home-scan` | `--instance`；`--instance-root`；`--evidence-dir <E>`（必填） | 只读：回首页截图，记录目录标题、「我的应用」标题/副标题/计数/卡片数与 `document.body.innerText` 里「画布」出现事实；再进 设置→工具页 截图记录同一事实（本构建预期出现「画布」，只记录）。写 `<E>/home-scan/result.json` | 0 写出；1/2 同上 |
| `restart` | `--instance`；`--instance-root`；`--new-port <P>`（必填） | 保留实例目录与登录态的重启：CDP `menuQuit` 干净退出 → 等进程消失 → 同一套隔离环境原地拉起 → 等新调试端口 → 更新 `<实例目录>/session.json` 的 pid/debug_port/cdp_ws_url（0600），`launch.ts stop` 仍可用。stdout 是 `{ ok, pid, debug_port, cdp_ws_url }` | 0 成功；1 失败；2 用法 |
| `conclude` | `--evidence-dir <E>`（必填） | 读 `<E>/converse/summary.json`、各阶段 `*/result.json`，按 `cases/apps-refactor.json` 的 33 个场景逐一给 `passed / failed / not_run / not_applicable_on_this_build`（判定规则在 lib 的 `judgeScenario`，集成面 not_run），写 `<E>/ui-conclusions.json` | 0 写出；1 用例文件不合规/证据目录读不了；2 用法 |

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POO-339/test/apps-refactor-acceptance
E=/path/to/evidence-root
R=/Users/wow/polo-acceptance-poo339-a        # 实例根目录（工作树之外）
PID=prj_8004c9d9-bcf4-4c01-ba19-dfa85a7116ee # 企业验收项目「验收项目」

# 先 launch.ts 起实例、login.ts 登录（见本目录上一节），然后：
cd "$C"
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts converse   --instance 961 --instance-root "$R" --evidence-dir "$E" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts evidence   --instance 961 --instance-root "$R" --evidence-dir "$E" --session <会话1> --session2 <会话2>
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts home-scan  --instance 961 --instance-root "$R" --evidence-dir "$E"
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts toggles    --instance 961 --instance-root "$R" --evidence-dir "$E" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts restart    --instance 961 --instance-root "$R" --new-port 9223
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts conclude   --evidence-dir "$E"
```

## 证据布局

```
<E>/converse/summary.json                  会话 id、应用 id、逐步耗时与轮次摘要
<E>/converse/<step>/result.json            步骤结果（card/app1/app2/share-q/big-table/card-click/named-skill）
<E>/converse/<step>/*.png                  typed / turn-end / card-state / app*-card 等截图
<E>/evidence/result.json                   会话日志路径、每轮工具序列、发现块核对、位置事实、大表轮
<E>/toggles/result.json                    开关行标签、两个开关关闭后的回退读数、恢复状态
<E>/home-scan/result.json                  首页分区标题、「画布」出现事实（首页与工具页）
<E>/ui-conclusions.json                    33 个场景逐一的结论
```

## 副作用与红线

- 证据目录必须在工作树之外（`assertOutsideRepo`）；落盘统一过 `redactSecrets`、文件 0600。
- 本旅程只连预发会话（`ADMIN_URL_NOT_STAGING` 早退）；假服务实例没有真实模型，走不了。
- **真实模型调用计费**：converse 一共 8 轮、toggles 2 轮，每轮只发一次消息，失败记
  `TURN_FAILED`/`TURN_TIMEOUT` 不重试（重试请人工诊断转写后换新运行标号）。
- toggles 改的是隔离实例自己的用户级设置（实例 HOME 下），不碰日常客户端；无论成败
  两个开关都恢复 ON（异常路径也恢复）。
- restart 拉起的进程 stdio 落 `<实例目录>/run/client-stderr-restart.log`；session.json
  更新后 `launch.ts stop --purge` 照常收尾。
- CDP 求值表达式里不出现密码；本旅程不接触凭据（launch.ts/login.ts 自己管）。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `ADMIN_URL_NOT_STAGING` | 会话地址不是预发 | 是 |
| `SESSION_NOT_RUNNING` / `SESSION_CORRUPT` | 实例没起 / session.json 损坏 | 是（环境） |
| `CASES_INVALID` | cases/apps-refactor.json 不合规（conclude 早退） | 是（环境） |
| `TURN_FAILED` | 这轮没有助手输出且页面有错误横幅/限流字样（上游限流，不算产品失败，验收 Agent 手工判环境） | 否 |
| `TURN_TIMEOUT` | 一轮 5 分钟没等到空闲 | 否 |
| `CARD_BUTTONS_NOT_FOUND` / `CARD_NOT_FOUND` / `BUTTON_NOT_CLICKABLE` | 卡片步没等到三按钮 / 回点步没有第一张卡片或按钮不可点 | 否 |
| `APP_CARD_NOT_FOUND` / `APP2_NOT_DISTINCT` | 没等到应用卡片 / 第二个应用不独立 | 否 |
| `CLICKED_MESSAGE_NOT_SENT` | 点了卡片按钮但没等到新用户消息或轮次没跑完 | 否 |
| `TOGGLE_ROWS_NOT_FOUND` | 工具页没读到两个开关行 | 是 |
| `CARD_STILL_RENDERED` / `APP_CARD_STILL_APPEARED` | 关开关后仍渲染了卡片 / 仍出现应用卡片 | 否 |
| `TOGGLES_ERROR` | toggles 中途异常（恢复逻辑已尽力执行，result.json 里有状态） | 视内容 |

## 实测的 DOM 与落盘事实（本旅程依赖，后续任务直接引用）

- 输入框：`[contenteditable="true"]`（点击聚焦后 `Input.insertText`）；发送：
  `button[type="submit"][aria-label="发送消息"]`；轮次进行中该按钮消失、出现「停止」
  按钮；**会话 id 只在第一条消息发出后才出现在路由里**
  （`route=allSessions%2Fsession%2F<id>`），新建会话草稿态没有。
- 用户消息气泡：带 `[data-testid^="pc-share-message-<消息id>"]` 的分享入口，气泡容器
  类名含 `group/msg`；助手气泡没有 test id（轮次容器 = 用户气泡外两层）。
- 界面卡片（render_ui 的 action-buttons）：按钮无 test id，按文字找；卡片容器是
  `div.rounded-[8px].overflow-hidden.border`，外层块无 `data-gen-ui` 属性。
- 应用卡片：webview `src` 为 `file://…/genui-apps/<appId>/index.html?…&poloSession=<id>`；
  进右栏后变 `[data-genui-canvas-placeholder="<appId>"]` 占位（原生视图覆盖，主窗口
  截图里该区域空白，要看应用本体需 `attachTarget` 到 webview 目标截图）。
- **datatable 富文本块：`[data-ca-block-type="datatable"]`**（Markdown wrapBlock 的
  `data-ca-block-type/path/id` 三件套）——大表步断言用。
- 右栏（集成后）：`browser-area-tab-canvas:<sessionId>`、`browser-area-canvas-menu`、
  `browser-area-entry-toggle`、拖拽条 `aria-label` 旧「调整画布宽度」新「调整面板宽度」。
- 首页分区：目录标题 `[data-testid="home-directory-title"]`，我的应用分区
  `home-my-apps` / `home-my-apps-title` / `home-myapp-card`（计数是 h2 邻接 span）。
- 设置：顶栏账号菜单 `[data-testid="topbar-account"]` → `topbar-account-settings` 打开的
  是 **Polo scope**（提交空间下没有 assistant 捷径行，POO-205 C4）；**工具页要用
  `polo-ai-global-settings` 事件带 `subpage: 'tools'` 打开**（与 ⌘, 同路）；开关行是
  `[data-layout="settings-row"]` + 行内 `[role="switch"]`；收起 `global-settings-back`。
- 项目页签没有顶栏首页页签（frameless），回首页用 `[data-testid="project-home-button"]`
  （角落返回首页）；项目卡片 `[data-testid="home-project-card"][data-product-space-id=…]`。
- 会话落盘：`<实例目录>/config/workspaces/my-workspace/project-sessions/<项目 id>/sessions/<会话 id>/session.jsonl`
  （首行头，之后每行一条记录；记录带 `type` 字段 **不是 `role`**；工具记录的
  `toolName` 是 `Read` / `mcp__session__generate_app` / `mcp__session__render_ui` 这类
  原名，归一后比较）；发给模型的完整上下文（含 `<native_skill_discovery>` 块）在
  同目录 `.pi-sessions/*.jsonl` 的 Pi 转录里（JSON 转义形态）。用户目录的 genui 指南
  在 `<实例目录>/home/.polo-ai/docs/genui.md`（模型第一步常读它）。

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/apps-refactor.test.ts
```

不起客户端：用例文件 33 条校验与阶段一致性、轮次空闲判定（夹具读数序列）、会话日志
解析（内联 JSONL 夹具：分组、工具序列、技能先读后建的位置）、技能发现块核对（列出/
bundled/readPath/不内联正文，含 Pi 转录的转义形态）、落盘脱敏与 0600、conclude 场景
映射（not_run / not_applicable_on_this_build / 组合判定）、webview 源解析与按钮新旧
文案归类。

---

# journeys/skill-import.ts — 技能导入界面旅程（POL-326）

技能导入七条界面场景（六条外部场景编号）在隔离客户端上的执行脚本。只引用上游卡
POO-307 的 `../cdp.ts` 与 `../launch.ts`（不改它们）与仓库已有的 `fflate`；不改任何
产品代码。Plan：`.task/scope/poo-303-release-acceptance/plans/pol-326.md` 第 4.2 节。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `prepare` | `--evidence-dir <E>/external`（必填）；`--fixtures-dir <目录>`（可选）；`--admin-url <地址>` 或 `--max-archive-bytes <整数>` 二选一 | 给地址：企业账号登录预发、读限额接口；给整数：离线。生成五个夹具并写 `fixtures.json`（限额、期望超限提示原文、每个夹具的 sha256） | 0 成功，1 失败，2 用法 |
| `dialog-probe` | `--instance <N>`（必填） | 放行检查：写应答文件，经 CDP 调 `window.electronAPI.openFileDialog()`，10 秒内返回应答路径为通过 | 0 通过；1 且错误码 `DIALOG_HOOK_INEFFECTIVE` |
| `run` | `--account enterprise\|personal`（必填）；`--instance <N>`（必填）；`--evidence-dir <E>/external`（必填）；`--fixtures-dir`（可选）；`--resources <资源登记文件>`（可选，缺省认环境变量 `POLO_ACCEPTANCE_RESOURCES_FILE`，再缺省 `~/.config/polo-admin/acceptance/acceptance-resources.json`，与 Plan「缺省同服务端」对齐；夹具目录缺省认环境变量 `POLO_ACCEPTANCE_FIXTURES_DIR`） | 执行该账号名下的用例，逐场景写 `<场景编号>/result.json` 与截图（同账号重跑替换既有条目，另一账号追加） | 0 该账号名下全过；1 有未过或阻塞；2 用法 |
| `conclude` | `--evidence-dir <E>/external`（必填） | 读全部 `result.json`，按「场景×账号」核对完整性（RAC-D1-05 两份，其余单份），写 `<E>/external-conclusions.json`；只删五个夹具文件再 rmdir | 0 写出；1 缺任何「场景×账号」的结果（`CONCLUSIONS_INCOMPLETE`）；2 用法 |

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POL-326/feat/journey-skill-import
E=/path/to/evidence-root

# 放行检查（假服务实例）：
cd "$C" && bun apps/electron/e2e/live-admin/journeys/skill-import.ts dialog-probe --instance 931

# 夹具（离线；上线用 --admin-url https://staging.admin.z-h-ai.com 现读限额）：
bun apps/electron/e2e/live-admin/journeys/skill-import.ts prepare --evidence-dir "$E/external" --max-archive-bytes 52428800

# 界面场景（先 launch.ts 起实例、login.ts 登录）：
bun apps/electron/e2e/live-admin/journeys/skill-import.ts run --account enterprise --instance 931 --evidence-dir "$E/external"
bun apps/electron/e2e/live-admin/journeys/skill-import.ts run --account personal  --instance 932 --evidence-dir "$E/external"

# 汇总：
bun apps/electron/e2e/live-admin/journeys/skill-import.ts conclude --evidence-dir "$E/external"
```

## 对话框应答文件

原生文件对话框在主进程，`launch.ts` 的包装入口（POO-307 追加段）改写了
`electron.dialog.showOpenDialog`：每次调用读 `<实例目录>/run/open-dialog-answer.json`
（形状 `{"filePaths": ["…"]}`，每次调用时才读，一个实例里可以连续换），并在
`<实例目录>/run/open-dialog-calls.jsonl` 逐行记录 `{at, scripted, properties}`。
文件不存在或形状不对就走真实对话框。

`run` 每次导入前写应答文件、记调用日志行数；导入后核对日志恰好多一行且 `scripted`
为 true，否则报 `DIALOG_NOT_REACHED`——这是「界面真的走到了文件对话框」的证据。
导入这一步结束（无论成否）就删掉应答文件，本实例后续被调起的真实对话框不会被它误应答。

## 副作用与注意

- 证据目录与夹具目录都必须在客户端工作树之外（`assertOutsideRepo`）。
- 夹具缺省放在 `$(POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e)/fixtures/<本轮记号>/`；
  `conclude` 只删五个夹具文件再 rmdir（不递归强删，目录里有别的文件时保留现场），
  证据里只留清单（fixtures.json 的 sha256）。
- `run` 开始时核对会话 `admin_url` 主机名是 `staging.admin.z-h-ai.com`，否则
  `ADMIN_URL_NOT_STAGING` 退出 1——假服务实例只能跑 `dialog-probe`。
- `run` 在场景循环前做前置核对（审查 P6）：资源登记文件读不到或缺
  `skillImport.projects` 里本账号需要的键 → `RESOURCES_MISSING`；夹具（目录或
  fixtures.json）备不齐 → `FIXTURES_MISSING` / `FIXTURE_MISSING`。都是退出 1、
  不进循环、不逐场景记产品失败。
- `run` 写 `result.json` 按「场景+账号」落盘：同账号重跑替换该账号既有条目，
  另一账号的条目保留并在其后追加。
- 任何一步失败：截图 `failed-<步骤名>.png` 到该场景目录，本场景记未过，继续跑同账号
  名下的后续用例。
- 落盘文字先过 `redactSecrets`；CDP 求值表达式里不出现密码（本脚本不接触凭据，唯一
  例外是 `prepare --admin-url` 的预发登录，密码与令牌只进 `registerSecret`）；
  对预发的 fetch 一律不跟随重定向。
- `conclude` 对未过的场景写齐 `category: product`、`origin: pre_existing`、
  `blocking: true`；是否改成 `blocked`、`infrastructure` 由验收 Agent 按错误码清单
  （启动登录类、`ADMIN_URL_NOT_STAGING`、`SCREEN_UNEXPECTED`、`SKILLS_NAV_NOT_FOUND`、
  `DIALOG_NOT_REACHED`、`DIALOG_HOOK_INEFFECTIVE`、服务端 `pskill_storage_unavailable`）
  手工判，脚本不自动改。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `RESOURCES_MISSING` | 资源登记文件读不到、不是 JSON 或缺本账号需要的 `skillImport.projects` 键（循环前早退） | 是（环境） |
| `FIXTURES_MISSING` | 夹具备不齐：没有 fixtures.json（且该账号有用例依赖其内容）、没有可用的夹具目录、或夹具目录不存在（循环前早退） | 是（环境） |
| `FIXTURE_MISSING` | 夹具目录里缺本账号需要的夹具文件（循环前早退） | 是（环境） |
| `PROJECT_ID_MISSING` | 资源登记文件里没有目标项目编号 | 是（环境） |
| `LIMITS_SOURCE_NOT_STAGING` | fixtures.json 的 `source` 不是 staging（限额不是现读自预发接口），RAC-D1-07 直接判未过 | 是（环境） |
| `DIALOG_HOOK_INEFFECTIVE` | 主进程改写 showOpenDialog 无效，界面场景全走不了 | 是 |
| `DIALOG_NOT_REACHED` | 导入没走到文件对话框（调用日志没有新增 scripted 行） | 是 |
| `SCREEN_UNEXPECTED` | 没等到主页或空间选择界面 | 是 |
| `SKILLS_NAV_NOT_FOUND` | 侧栏里没有「技能」按钮 | 是 |
| `ADMIN_URL_NOT_STAGING` | 会话地址不是预发 | 是 |
| `NO_CASES_FOR_ACCOUNT` / `CASES_INVALID` | 用例文件里没有该账号的用例 / 用例文件不合规 | 是（环境） |
| `CONFLICT_DIALOG_MISSING` / `CONFLICT_TEXT_MISMATCH` | 改名对话框没出现 / 文案不符 | 否 |
| `RETRY_TOAST_MISSING` / `ROW_NOT_FOUND` / `TOAST_TEXT_MISMATCH` | 重试没成功提示 / 行没出现 / 提示文字不符 | 否 |
| `COUNT_NOT_ZERO_TO_ONE` | RAC-D1-01 的计数不是由 0 变 1 | 否 |
| `IMPORT_TIMEOUT` / `STEP_TIMEOUT` | 90 秒没等到提示或对话框 / CDP 等待超时 | 否 |
| `LIMITS_MISMATCH` | 超限提示里的上限与接口限额格式化结果不一致 | 否 |
| `UNEXPECTED_NEW_ROW` | 超限导入后列表多了行 | 否 |

前置类错误码（资源、夹具、地址、账号文件、启动登录类）全部属「环境/阻塞」：
run 在循环前早退或按 Plan 的阻塞清单由验收 Agent 改 `blocked`、`infrastructure`。

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/skill-import.test.ts
```

不起客户端（conclude 与 run 的早退用例走子进程，配假会话文件）；覆盖提示三档格式、
超限原文、conclude 汇总规则、场景×账号完整性、同账号重跑替换、限额来源须 staging、
RAC-D1-01 计数判据、夹具删除、run 循环前早退、用例文件校验与 launch.ts 追加段的
源码检查。

---

# journeys/project-files.ts — 项目文件界面旅程（POL-327）

项目文件三条界面场景（RAC-D2-01、RAC-D2-05、RAC-D2-03 的界面部分）在隔离客户端上的
执行脚本。只引用上游卡 POO-307 与旅程一就位的 `../cdp.ts` 与 `../launch.ts`（不改它们，
上传对话框的应答机制同旅程一）；不改任何产品代码。Plan：
`.task/scope/poo-303-release-acceptance/plans/pol-327.md` 第 5 节。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `prepare` | `--evidence-dir <E>/external`（必填）；`--fixtures-dir <目录>`（可选，缺省 `$(POLO_LIVE_ADMIN_BASE 或系统临时目录/polo-ai-e2e)/fixtures/<记号>/`）；`--stamp <记号>`（可选，缺省当前 UTC 时间戳，显式给时按运行编号同一规则校验） | 不联网。生成两个文本夹具（`acc-pf-ui-ent-<记号>.txt`、`acc-pf-ui-personal-<记号>.txt`，内容是一行中文藏检索词再垫到几百字节），写 `fixtures.json`（记号、每个夹具的名字、路径、sha256） | 0 成功，1 失败，2 用法 |
| `run` | `--account enterprise\|personal`（必填）；`--instance <N>`（必填）；`--evidence-dir <E>/external`（必填）；`--resources <资源登记文件>`（可选，缺省认环境变量 `POLO_ACCEPTANCE_RESOURCES_FILE`，再缺省 `~/.config/polo-admin/acceptance/acceptance-resources.json`） | 执行该账号名下 `via` 为 `run` 的用例：导航到项目文件页 → 对话框上传 → 每 20 秒重新加载等行走到已索引（最多 180 秒）→ 搜索框输入去扩展名的文件名核对恰好一行；逐场景写 `<场景编号>/result.json` 与截图 | 0 全过；1 有未过或阻塞；2 用法 |
| `fault-observe` | `--instance <N>`（必填）；`--evidence-dir <WF>`（必填，仓库外）；`--state <WF>/e2e-state.json`（必填，上游卡取证脚本写的状态文件） | 在「索引故障验收」项目的文件页找到制造期间上传的那个文件，核对失败徽标与菜单里的重试入口（10 秒），截图，Esc 关菜单再截一张。不上传、不点重试。写 `<WF>/fault-observe/result.json` | 0 通过；1 未过；2 用法 |
| `conclude` | `--evidence-dir <E>/external`（必填） | 读 `run` 的全部结果（RAC-D2-01、RAC-D2-05），写 `<E>/external/ui-conclusions.json`；删夹具目录（只删 fixtures.json 登记的夹具文件再 rmdir，目录里有别的文件时保留现场） | 0 写出；1 缺结果（`CONCLUSIONS_INCOMPLETE`）；2 用法 |

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POL-327/feat/journey-project-files
E=/path/to/evidence-root
WF=/path/to/fault-window-root

# 夹具（离线；记号用运行编号）：
cd "$C" && bun apps/electron/e2e/live-admin/journeys/project-files.ts prepare --evidence-dir "$E/external" --stamp "$RUN"

# 界面场景（先 launch.ts 起实例、login.ts 登录）：
bun apps/electron/e2e/live-admin/journeys/project-files.ts run --account enterprise --instance 941 --evidence-dir "$E/external"
bun apps/electron/e2e/live-admin/journeys/project-files.ts run --account personal  --instance 942 --evidence-dir "$E/external"

# 故障窗口内的界面观察（丙步，在乙的 fault 之后、丁的 restore 之前）：
bun apps/electron/e2e/live-admin/journeys/project-files.ts fault-observe --instance 943 --evidence-dir "$WF" --state "$WF/e2e-state.json"

# 汇总：
bun apps/electron/e2e/live-admin/journeys/project-files.ts conclude --evidence-dir "$E/external"
```

## 导航、上传与判据

- `openFilesView`：30 秒内等主页或空间选择界面（空间选择就点对应 `data-space-kind`
  的条目再确认）；60 秒内点 `[data-product-space-id="<项目编号>"]` 的项目卡片（属性名
  叫空间，值是项目编号，来自资源登记文件的 `projectFiles.projects`）；60 秒内点
  `pc-tab-files`；30 秒内等 `pc-library`（先出现 `pc-library-blocked` 就报
  `LIBRARY_BLOCKED`，30 秒没出现面板就报 `LIBRARY_NOT_FOUND`）；企业空间在 `run` 里再
  等 60 秒 `pc-upload-button` 可点（索引库就绪前它带 disabled），个人空间不等；
  `fault-observe` 不上传，跳过这个等待——只读一次按钮可点状态记进 result.json 的
  `upload_button_enabled`（标准输出与结果文件都带），索引库未就绪也继续走它自己的判据。
- `uploadViaDialog`（六步，与旅程一同一套对话框应答机制）：等提示清空 12 秒（仍有
  残留就以 `TOAST_NOT_CLEARED` 失败，为免把上一条提示误读成本次结果）→ 写
  `<实例目录>/run/open-dialog-answer.json` 并记调用日志行数 → 点 `pc-upload-button`
  （列表为空时点 `pc-empty-upload`）等 `pc-upload-dialog` → 点 `pc-upload-pick-smart`
  等 `pc-upload-file-summary`、读 `pc-upload-size` 文字 → 核对调用日志恰好多一行且
  `scripted` 为 true（否则 `DIALOG_NOT_REACHED`）→ 点 `pc-upload-submit`，90 秒内每
  200 毫秒看提示，出现立刻截图；超时报 `UPLOAD_TOAST_MISSING`。应答文件用完即删。
- `run` 判据（RAC-D2-01/05）：提示类型 success、文字「文件已上传」；行出现过；
  `data-processing` 最终是 indexed（每 20 秒 `reloadFilesView` 再读，最多 180 秒，
  中途 failed/unsupported 提前终止）；往 `pc-search` 输入去掉扩展名的文件名，等 3 秒，
  `pc-list` 里恰好一行且是这个文件、没有 `pc-empty-filtered`。文件库搜索框按名称匹配，
  是产品现状；内容可搜由运行器检查证明，外部结论如实写「搜索框按名称命中」。
- `fault-observe` 判据（RAC-D2-03）：项目编号与文件名取自状态文件的 `assets.A.projectId`
  与 `assets.A.name`；行还是 processing 时每 20 秒重新加载，最多 3 分钟；核对行存在、
  `data-processing` 是 failed、徽标文字「处理失败，可重试」；点 `pc-asset-menu-<资产>`
  后 10 秒内等 `pc-asset-action-index-retry-<资产>`，文字「重试索引」；Esc 关菜单。
  `retry_clicked` 恒为 false；`upload_button_enabled` 是导航时读到的按钮可点状态
  （仅记录，不参与判据）。

## 副作用与注意

- 证据目录与夹具目录都必须在客户端工作树之外（`assertOutsideRepo`）。
- 界面续跑（同轮证据目录再来一遍）之前必须重跑 `prepare` 并换记号（`--stamp` 给新
  值或省略它用当前时间戳）：夹具名带记号，记号不变时同名资产与上一轮并存，搜索
  「恰好一行」的判据必失败。conclude 会删掉本轮夹具目录，重跑 prepare 本来就要做。
- `run` 与 `fault-observe` 开始时核对会话 `admin_url`：主机名是 `staging.admin.z-h-ai.com`
  放行；`--fake-admin` 起的实例（`admin_url_source` 为 `fake-admin`）只放行回环主机名
  （127.0.0.1、localhost、[::1]），负向冒烟要能连上主窗口走到屏幕识别；其余
  `ADMIN_URL_NOT_STAGING` 退出 1。
- `run` 在场景循环前做前置核对：资源登记文件读不到或缺 `projectFiles.projects` 里本账号
  需要的键 → `RESOURCES_MISSING`；没有 fixtures.json → `FIXTURES_MISSING`；夹具文件缺
  → `FIXTURE_MISSING`。都是退出 1、不进循环、不逐场景记产品失败。
- 任何一步失败：截图到该场景目录（`failed-<步骤名>.png`），本场景记未过，继续跑同账号
  名下的后续用例。
- 落盘文字先过 `redactSecrets`；CDP 求值表达式里不出现密码（本脚本不接触凭据）。
- `conclude` 对未过的场景写齐 `category: product`、`origin: pre_existing`、
  `blocking: true`；是否改成 `blocked`、`infrastructure` 由验收 Agent 按错误码清单
  （`ADMIN_URL_NOT_STAGING`、`SCREEN_UNEXPECTED`、`PROJECT_CARD_NOT_FOUND`、
  `FILES_TAB_NOT_FOUND`、`LIBRARY_BLOCKED`、`LIBRARY_NOT_FOUND`、`STATE_MISSING`、
  `DIALOG_NOT_REACHED`、`DIALOG_HOOK_INEFFECTIVE`，服务端 `pc_feature_disabled`、
  `pc_library_not_ready`，以及上游启动与登录类）手工判，脚本不自动改。
  `LIBRARY_NOT_FOUND` 与 `STATE_MISSING` 是环境条件（库未就绪没出文件面板 / 状态文件
  缺 `assets.A` 的键），`fault-observe` 与 `run` 都可能产生，与服务端
  `BLOCKING_UI_ERROR_CODES` 同步。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `RESOURCES_MISSING` | 资源登记文件读不到、不是 JSON 或缺本账号需要的 `projectFiles.projects` 键（循环前早退） | 是（环境） |
| `FIXTURES_MISSING` / `FIXTURE_MISSING` | fixtures.json 缺，或夹具目录里缺文件（循环前早退） | 是（环境） |
| `PROJECT_ID_MISSING` | 资源登记文件里没有目标项目编号 | 是（环境） |
| `STATE_MISSING` | fault-observe 的状态文件缺 `assets.A` 的键 | 是（环境） |
| `ADMIN_URL_NOT_STAGING` | 会话地址既不是预发也不是假服务实例 | 是 |
| `SCREEN_UNEXPECTED` | 没等到主页或空间选择界面 | 是 |
| `PROJECT_CARD_NOT_FOUND` | 主页上没有目标项目的卡片 | 是 |
| `FILES_TAB_NOT_FOUND` | 项目会话头部没有「文件」页签 | 是 |
| `LIBRARY_BLOCKED` | 文件面板显示被拦截（pc-library-blocked） | 是 |
| `LIBRARY_NOT_FOUND` | 30 秒内没有出现文件列表面板（pc-library） | 是 |
| `DIALOG_NOT_REACHED` | 上传没走到文件对话框（调用日志没有新增 scripted 行） | 是 |
| `UPLOAD_BUTTON_NOT_ENABLED` | 企业空间的上传按钮 60 秒内没变为可点（索引库可能未就绪；只属于 run 用例，fault-observe 已跳过该等待） | 否（按产品失败处理，由验收 Agent 结合服务端 setup 的库状态判环境还是产品） |
| `UPLOAD_TOAST_MISSING` / `TOAST_TYPE_MISMATCH` / `TOAST_TEXT_MISMATCH` | 90 秒没等到提示 / 提示类型或文字不符 | 否 |
| `TOAST_NOT_CLEARED` | 等待清空 12 秒后仍有上一条提示残留，为免误读直接判未过 | 否 |
| `INDEXED_TIMEOUT` / `PROCESSING_FAILED` / `PROCESSING_UNSUPPORTED` / `ROW_NOT_FOUND` | 180 秒没走到 indexed / 行走到 failed / unsupported / 行没出现 | 否 |
| `SEARCH_EMPTY_FILTERED` / `SEARCH_ROWS_UNEXPECTED` / `SEARCH_ROW_MISMATCH` | 搜索后是空态 / 行数不是 1 / 那一行不是本文件 | 否 |
| `PROCESSING_NOT_EXPECTED` / `BADGE_TEXT_MISMATCH` / `RETRY_ITEM_TEXT_MISMATCH` | fault-observe：行没走到 failed / 徽标或重试项文字不符 | 否 |
| `NO_CASES_FOR_ACCOUNT` / `CASES_INVALID` / `SESSION_NOT_RUNNING` / `SESSION_CORRUPT` | 用例、会话类前置问题 | 是（环境） |

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/project-files.test.ts
```

不起客户端（prepare、conclude 与 run 的早退用例走子进程，假会话文件不出网）；覆盖
用例文件三条元数据与场景编号、run 只挑 via=run、conclude 汇总四键规则、fault-observe
判据在状态文件与页面读数上的四种组合、夹具内容与记号、run 循环前早退（含 fake-admin
实例放行地址核对）、夹具删除。

---
# journeys/apps-refactor-upgrade.ts — 升级兼容阶段（POO-339）

升级兼容的取证脚本：把一份用旧版客户端（v0.59.0 基线）造好数据的隔离实例，
换上新版候选构建**原地**拉起，验证升级前的产物照常可用、用户目录文档被新版本覆盖。
覆盖两条场景：**APPNAME-07**（升级前生成的应用卡片、已固定的本机应用、已保存的空间
应用，升级后照常打开，不需要迁移）与 **APPSKILL-10**（升级后用户目录 `genui.md` 被
新版本覆盖）。共享助手在 `apps-refactor-upgrade-lib.ts`（指纹/判定是纯函数，单测覆盖；
页面读数与进程操作在 IO 段）。只 import `../cdp.ts`、`../launch.ts` 与
`apps-refactor-lib.ts` 已导出的助手（只读使用；`resolveInstanceDir` / `stderrTail` /
`extractDevToolsPort` 等 launch.ts 导出直接复用）；不改任何产品代码。

**与 launch.ts 的边界（红线）**：本阶段绝不对实例跑 `launch.ts` 的启动或 `stop`——
那会把整个实例目录删掉重建（`stop --purge` 同样）；换构建用本脚本自己的
「保留目录、换包装入口与配置、原地拉起」路径。备份目录（旧版数据）只读；
`config` / `credentials` / `home` / `user-data` 四个目录是「升级前的用户数据」，
switch 一个都不碰；绝不按进程名杀进程，失败时只收拾自己记下 pid 的那个进程。
动实例之前先核对所有权：会话里的 pid 必须活着、命令行带本实例标记
（`assertSessionOwnership`，login.ts 同款事实），否则 `verify` / `quit` 拒绝连调试端口。
实例目录与证据目录在动任何东西之前都要过备份保护（`assertNotProtected`：两边先解析
真实路径，软链也算，互相包含或相等一律拒绝）——`switch` / `verify` / `quit` 因此
绝不作用于备份目录本身。

## 素材参数与环境变量

机器相关的素材不再写死在源码缺省里（`UPGRADE_DEFAULTS` 只留与本机无关的场景素材）：
CLI 参数优先，其次环境变量，都没有就是用法错误（退出码 2）。

| CLI 参数 | 环境变量 | 含义 |
|---|---|---|
| `--instance-root` | `POO339_UPGRADE_INSTANCE_ROOT` | 工作副本实例根（工作副本 = `<root>/instance-973`） |
| `--backup-instance-dir` | `POO339_UPGRADE_BACKUP_DIR` | 旧版数据备份（只读；restore/switch/verify/quit 都要给，保护与还原都靠它） |
| `--new-build-root` | `POO339_UPGRADE_BUILD_ROOT` | 新版本候选构建的工作树（只读） |
| `--wrapper-template` | `POO339_UPGRADE_WRAPPER_TEMPLATE` | 新版启动包装脚本模板 |
| `--expected-main-sha256` | `POO339_UPGRADE_MAIN_SHA256` | 新构建产物 `main.cjs` 的期望 sha256（switch 前重新计算核对，不一致就不动任何东西） |

## run_id 与构建 sha 门槛（一次升级运行只有一个 run_id）

**run_id 的生成与沿用**：`restore`（链路第一步）生成 run_id 并持久化到
`<E>/upgrade/run.json`（0600，带 started_at / instance / instance_root）；`switch` /
`verify` / `quit` / `conclude-upgrade` 沿用这个持久化的 id（`requireUpgradeRunId`）。
**缺 run.json = 升级运行没开始**：后续各步在动实例之前就报 `RUN_NOT_STARTED` 退出 1，
一步都不会执行（conclude 同样在第一道门拒绝，手工拼装的证据目录进不来）。

**重跑 restore = 新的一次运行**：生成新 id，并把旧 run 留在各步的
`result.json` / `conclusions.json` 挪开为 `*.prev-<旧run_id>.json`——旧结果绝不被新运行
沿用（run.json 不在的旧格式目录按 `unknown` 命名挪开）。

**每个子命令一开始就写 `<step>/result.json`**（`status: 'running'` + 上面那个 run_id），
任何结局（端口占用、实例在跑、拉起失败、步骤超时）都**覆盖**落盘；verify 每步做完就
持久化。`conclude-upgrade` 读各步 `result.json` 并对账：restore / switch / verify（quit
在场时也算）的 `run_id` 必须一致**且等于 run.json 持久化的那个**，verify 记录的
`build_main_sha256`（读自 session.json，即真正在跑的构建）必须等于 switch 的
`observed_main_sha256`——不一致直接报错（`RUN_IDENTITY_MISMATCH`，退出码 1），绝不给
passed。restore 没跑成（`ok !== true`）同样是结论的硬门槛。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `restore` | `--evidence-dir <E>`（必填）；`--instance-root`；`--backup-instance-dir`；`--instance <N>`（缺省 973） | **生成并持久化本次升级运行的 run_id 到 `<E>/upgrade/run.json`（0600）；重跑 = 新的一次运行，旧 run 的各步 `result.json` / `conclusions.json` 挪开为 `*.prev-<旧id>.json`** → 备份保护 → 确认工作副本上没有活着的客户端（有就报错停下，不杀）→ 删工作副本再 `cp -a` 备份过去 → 还原后与备份核对：文件数与 `genui.md` 指纹必须一致（不一致 = `RESTORE_MISMATCH` 失败，半截还原不能当基线）→ 记录旧版指纹（sha256 / 字节 / "canvas app" 次数）作升级前基线。写 `<E>/restore/result.json`（带 `run_previous_id` 与挪走的旧结果清单） | 0 还原成功；1 失败（含指纹/文件数不符）；2 用法/守卫 |
| `switch` | `--new-port <P>`（必填）与 `--evidence-dir <E>`（必填）；素材四件见上表 | **沿用 `<E>/upgrade/run.json` 的 run_id；缺它 = `RUN_NOT_STARTED` 退出 1，动实例之前就拒** → 先校验 `session.json`（坏文件在装包装/拉起之前就拒）→ 备份保护与端口预检 → 核对新构建 `main.cjs` sha256 → 换 `run/launch-wrapper.cjs` 为新版模板、写新 `run/wrapper-config.json` → 用新构建 Electron 原地拉起（cwd=新构建树，日志追加 `run/client-stderr-upgrade.log`；拉起失败只按记下的 pid 收拾并等它消失）→ 更新 `session.json` 的 pid/debug_port/cdp_ws_url，并把 `main_bundle_sha256` / `head` / `repo_root` 换成新构建的值 → 观测落点：**登录态丢了先如实记录**，再用会话里记录的账号档案调仓库 `login.ts` 重新登录；**重登失败 = switch 失败（退出码 1）**，失败现场带的是升级客户端真正写的 `client-stderr-upgrade.log` 尾巴。写 `<E>/switch/result.json` + 截图 | 0 成功；1 失败（含 RUN_NOT_STARTED；失败现场已落盘，下一次 restore 可以接手）；2 用法 |
| `verify` | `--evidence-dir <E>`（必填）；`--instance-root`；`--instance`；`--new-build-root`；`--backup-instance-dir` | **沿用 `<E>/upgrade/run.json` 的 run_id；缺它 = `RUN_NOT_STARTED` 退出 1，动实例之前就拒** → 所有权核对 + 记录 `build_main_sha256`（读自 session.json）。APPSKILL-10：用户目录 `config/docs/genui.md` 指纹 ≠ 旧基线、= 新构建 `resources/docs/genui.md`、不再含 "canvas app"，并统计其他文档的同步数。APPNAME-07 六个强制项，每步做完即持久化：① 首页「我的应用」判定（本机项按 testid 内嵌 appId 对号；`saved_present` = 至少渲染出一张空间保存行（有 `home-myapp-badge-saved-*` 徽标或行 identity 即算）；打开目标走 selectSpaceRow：优先与 会话内嵌空间应用 的 identity/标题**唯一**对应的那一行，对应不上且恰好一张就打开它，多于一张且无法确定 → `SPACE_ROW_AMBIGUOUS` **不点击**，绝不按标题取第一行；`localTitleSeen` 参与判定）；② 点本机项「打开」——点击前先取 CDP 目标基线，点击后按共用规则判定（见下「顶层页签」；页签身份 gen-ui-app，窗口 30 秒）；②b 回首页按选中行的 identity 点 `home-myapp-open-<identity>`（按 identity 定位，不按标题）同样判定（页签身份 product-space-app- 前缀 + webapp + 标题全等，**轮询窗口 60 秒**——未安装时先走 POO-237 无确认安装，期间出现的确认框只有文字含应用名才点确认，否则原样记录 `install_dialog`）；两步各附着 guest 断言 readyState=complete、协议非 `chrome-error:`、正文非空、见到期望标题，各截一图；③ 进项目开会话——**只读本会话且可见**的 webview（`poloSession=<sessionId>` + `checkVisibility()`；早先步骤打开、仍挂载的隐藏页签不算），等读数稳定（短轮询，不固定睡 2.5 秒），错误文字只看各卡片自身、不看历史会话原文，每个内嵌 guest 同样做健康检查与截图；④ 点「在右侧打开」断言右栏页签 + `native-canvas-surface` + `?poloCard=<appId>-canvas-` 画布目标 + guest 健康；⑤ 汇总全程提示快照（迁移提示/alert/toast/「画布」按界面与会话原文分账；「画布」还扫 aria-label/title/placeholder 属性；一份读数都没有不判过）。共享 CDP 客户端只 `Target.detachFromTarget`，绝不 `close()`；提示快照/健康读数失败 = 该步失败，不吞掉。写 `<E>/verify/result.json` + 截图 | 0 取证完成（各场景判定在 JSON 里）；1 取证中断（含 RUN_NOT_STARTED；带错误码，现场已落盘）；2 用法 |
| `quit` | `--instance-root`；`--instance`；`--backup-instance-dir`；`--evidence-dir <E>`（可选） | 给了 `--evidence-dir` 时先**沿用 `<E>/upgrade/run.json` 的 run_id（缺它 = `RUN_NOT_STARTED`，动客户端之前就拒）** → 备份保护 → 所有权核对 → 经 CDP `window.electronAPI.menuQuit()` 干净退出，等进程消失。不删除任何东西；证据目录同样过 `assertOutsideRepo` 与备份保护；写 `<E>/quit/result.json`（running → ok/error） | 0 进程消失；1 超时未退（含 RUN_NOT_STARTED）；2 用法/守卫 |
| `conclude-upgrade` | `--evidence-dir <E>`（必填） | **先核对 `<E>/upgrade/run.json` 在场（缺 = `RUN_NOT_STARTED`，手工拼装的证据进不来）** → run_id / sha 对账（四步一致且等于持久化的那个）→ 读各步 `result.json`，对 APPNAME-07 / APPSKILL-10 给 `passed / failed / not_run / not_applicable_on_this_build`（只有正向证据才 passed；restore/switch 没跑成或证据缺项 → not_run 附原因；**子判定记 not_run（旅程限制/数据不足，如空间行无法消歧、构建不带页签标识）不判 failed**；**一部分明确不过、另一部分缺证据/未跑 → failed**；结论的 observed 带每个子判定的状态（过/不过/未跑/缺证据）方便人工复核；「升级后需要重新登录」单列为 side fact 不混进通过判定）。写 `<E>/upgrade/conclusions.json` 与 `<E>/upgrade/result.json` | 0 写出；1 对账失败/写不出（含 RUN_NOT_STARTED）；2 用法 |

### 顶层页签（从首页「打开」应用后的判定；本机项与空间保存行按各自身份对号）

2026-12-12 实跑发现：应用从首页「打开」后以**顶层页签**打开——顶部页签条出现一个以应用
命名的页签，内容区是整块原生 webview；它不是右栏应用页签。页签标识（dev@f12b7cec4 起）：
普通页签固定 `[data-testid="topbar-tab"]`，带 `data-tab-id` / `data-tab-type` /
`data-active`。**两种打开入口的页签身份不同（源码事实，两套对号规则）**：

- **本机应用**（会话里点过「保存到本机」）：TabShell `openApp` 建固定 id 的页签，
  `data-tab-id="gen-ui-app-<appId>"`（前缀常量 `GENUI_PINNED_APP_ID_PREFIX`），
  按 data 属性精确对号，不看标题文字；
- **空间保存行**（`HomePage.handleOpenMyApp` → `ProductSpaceAppLaunchBridge`）：
  页签 `id = createTabId('product-space-app')`，即 `data-tab-id="product-space-app-<uuid>"`
  ——**id 每次随机，不能当身份**；地址是本机运行时 `http://127.0.0.1:<port>/…` 或
  web_url，没有 `/genui-apps/<appId>/` 路径。能对上的只有：
  `data-tab-id` 以 `product-space-app-` 开头 + `data-tab-type="webapp"` + 页签标题
  （空白折叠后）**全等**期望应用名，且该匹配在页签条里**唯一**（同名多条 = 无法确定，
  记 not_run，错误码 `SPACE_ROW_AMBIGUOUS`，不确认归属）。对号规则抽在纯函数
  `matchTopbarTabs`（读者与判定共用，单测钉住）。

**通过条件二选一**（都没有才是 failed，错误 toast 仍一票否决）：

- (a) 顶层应用页签按各自身份对上恰好一条且为当前页签（`data-active="true"`），并且有
  目标证据：
  - 本机应用：URL 命中 `/genui-apps/<appId>/index.html` 的目标（guest 健康另查、必须
    通过），或点击后**新**出现目标的 guest 文档标题命中；
  - 空间保存行：接受 `http://127.0.0.1:` 目标且 guest 文档标题命中——「点击后新出现的
    webview/page 目标」或「附着目标的 guest 文档标题命中」都算（**复用已有页签**时没有
    新目标，就靠后者：已打开过会被复用/前置，不一定产生新的 CDP 目标）；guest 健康
    （含标题命中）由调用方另查且必须通过；
- (b) 右栏应用页签激活（`browser-area-tab-*` + aria-selected=true 标题命中）+
  `native-canvas-surface` 在 + 可见 webview 命中；

两条都不成立：对号不唯一（空间路径同名页签多条）或读不到任何 `topbar-tab`（构建不带
页签标识）→ 该步记 **not_run**（不判 failed），错误码分别为 `SPACE_ROW_AMBIGUOUS` /
`TOPBAR_TAB_STRIP_NOT_READABLE`。

**空间保存行打开的轮询窗口 60 秒**（本机项 30 秒）：`handleOpenMyApp` 在该版本未安装时
先走 `memberActions.installAndOpen`（授权 → 装 bundle → 成功 toast → 重 resolve →
launch），可能明显更久。轮询期间出现的可见确认框（`[data-testid="confirm-dialog"]`，
按钮 `confirm-dialog-action`）按保守兜底处理：**只有框内文字包含应用名才点确认**，否则
一个都不点、原样把框内文字片段记进 result（`install_dialog` 字段）。源码事实：安装路径
是 POO-237 的**无确认安装**（`useMemberAppActions.installAndLaunch`，注释「no
confirmation dialog, no second click」），正常流程不弹框，此兜底只是防御。

## 用法示例

```sh
E=/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-339/20261212-integration/upgrade
C=<本旅程所在工作树>

cd "$C"
export POO339_UPGRADE_INSTANCE_ROOT=/Users/wow/polo-acceptance-poo339-upg
export POO339_UPGRADE_BACKUP_DIR=/Users/wow/polo-acceptance-poo339-upgold/instance-973
export POO339_UPGRADE_BUILD_ROOT=/Users/wow/project/z-h-ai/polo-dir/.task/scratch/cand-341
export POO339_UPGRADE_WRAPPER_TEMPLATE=/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-339/20261212-integration/upgrade/launch-wrapper.new-template.cjs
export POO339_UPGRADE_MAIN_SHA256=<候选构建 main.cjs 的 sha256>

bun apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.ts restore          --evidence-dir "$E"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.ts switch           --evidence-dir "$E" --new-port 9293
bun apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.ts verify           --evidence-dir "$E"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.ts quit             --evidence-dir "$E"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.ts conclude-upgrade --evidence-dir "$E"
```

（也可不用环境变量，逐条命令带对应 `--参数`；两条路等价，CLI 参数优先。）

按顺序跑：restore 生成 `<E>/upgrade/run.json` 之后，switch / verify / quit /
conclude-upgrade 才能沿用同一个 run_id（缺它 = `RUN_NOT_STARTED` 退出 1）。
**重跑整条链路从 restore 开始**——它会作废上一轮的各步结果（挪开为
`*.prev-<旧run_id>.json`）；只重跑中间一步而不重跑 restore，会被 conclude 的
run_id 对账拒为混批证据。

## 证据布局

```
<E>/upgrade/run.json                   本次升级运行的 run_id（restore 写，0600；switch/verify/quit/conclude 沿用）
<E>/restore/result.json                run_id + run_previous_id/run_archived（重跑时挪开的旧结果）
                                       + 还原读数（文件数、新旧指纹一致性）与升级前基线指纹
<E>/restore/result.prev-<旧id>.json    上一轮运行的 restore 结果（重跑 restore 时挪开作废，其余各步同理）
<E>/switch/result.json                 run_id + 新构建 sha256（观测与期望）、包装配置、pid/端口、
                                       session.json 更新项（main_bundle_sha256/head/repo_root）、
                                       落点、是否重新登录及结果（含所用账号档案）
<E>/switch/after-launch.png            升级后首屏截图
<E>/switch/login/…                     重新登录时 login.ts 自己的证据（login-result.json + 截图）
<E>/verify/result.json                 run_id + build_main_sha256 + 两个场景的全部读数与判定
                                       （文档覆盖/首页/两个打开步/卡片/右栏/提示 + 各 guest 健康读数）
<E>/verify/home-my-apps.png            首页「我的应用」分区截图
<E>/verify/local-app-open*.png         本机应用打开后的 guest 截图与主窗口截图
<E>/verify/space-app-open*.png         空间保存行打开后的 guest 截图与主窗口截图
<E>/verify/session-card-<appId>.png    会话内每个内嵌卡片 guest 的截图
<E>/verify/pane-open-main.png          「在右侧打开」后的主窗口（右栏区在原生视图下是空白）
<E>/verify/pane-open-app.png           右栏应用本体（按 CDP 目标附着截）
<E>/quit/result.json                   run_id + 退出方式、耗时、进程消失确认
<E>/upgrade/result.json                conclude 自身的运行状态（running/ok/error + run_id + persisted_run_id）
<E>/upgrade/conclusions.json           APPNAME-07 / APPSKILL-10 的结论（observed 带每个子判定状态）
                                       与升级侧事实（重登单列）
```

`result.json` 的新增字段（均为只增不改名）：各步的 `status`（running/ok/error）、
`run_id`；restore 的 `run_previous_id`、`run_archived`；switch 的 `session_updated`、
`login_account_profile`、重登失败时的 `stderr_tail`；verify 的 `build_main_sha256`、
`space_app_open`、`guest_healths`、`session_guest_healths`、各打开步的 `status`
（passed/failed/not_run）、`target_seen` / `new_target_seen` / `top_tab_active` /
`pane_tab_active` / `error_toast` / `guest_health` / `observed` / 空间打开步的
`install_dialog`（轮询期间出现的确认框事实）；conclude 的
`problems`、`persisted_run_id`、`status`。

## 判定规矩

- 只有**正向证据**才给 `passed`，每条结论引用具体读数与截图路径；一份读数都没有
  （如提示快照为空）不判过；
- `not_run`：前置没跑成（含 restore.ok ≠ true）、证据缺项、预发偶发不可用导致页面
  加载失败（附错误码）、**旅程限制/数据不足**（空间保存行无法消歧 `SPACE_ROW_AMBIGUOUS`
  / `SPACE_ROW_NONE`、构建不带页签标识 `TOPBAR_TAB_STRIP_NOT_READABLE`）；
- 子判定记 not_run → 场景结论是 not_run，**不判 failed**（数据不足不是产品失败）；
- 一部分明确不过、另一部分缺证据/未跑 → **failed**（缺项写进 observed）；两个场景的
  observed 都带每个子判定的状态（过/不过/未跑/缺证据），人工复核不用翻原始 JSON；
- run_id（四步互对 + 与 run.json 持久化值）/ 构建 sha 对不上 → conclude 直接报错退出，
  不写任何 passed；
- 「升级后需要重新登录」是升级侧事实，单列在 `upgrade_side_facts`，不混进通过判定；
- 某一步做不下去：现场落盘（result.json 带 status:'error' + code），不吞异常。

## 副作用与红线

- 证据目录必须在仓库之外（`assertOutsideRepo`）；实例目录与证据目录动任何东西之前
  过备份保护（`assertNotProtected`，真实路径比对）；落盘统一过 `redactSecrets`、文件 0600。
- `verify` / `quit` 连调试端口之前核对所有权（pid 活着 + 命令行带本实例标记），
  不是本旅程拉起的实例一律拒绝操作。
- `switch` 会替换工作副本的 `run/launch-wrapper.cjs` 与 `run/wrapper-config.json` 并
  写 `run/client-stderr-upgrade.log`，成功后更新 `session.json` 的
  main_bundle_sha256/head/repo_root；其余目录（config/credentials/home/user-data）不动；
  拉起失败只按记下的 pid 收拾（SIGTERM → 等消失 → 必要时 SIGKILL），并经同一条
  fail() 落盘。
- `restore` 会删除并重建工作副本目录（先确认无活进程；还原后与备份核对文件数与指纹）；
  备份目录只读。
- 登录态丢失时 switch 会调用仓库现成的 `login.ts`，账号档案取自 `session.json` 的
  `account_profile`（不写死）；脚本自己管凭据，本旅程不读账号文件、CDP 求值表达式里
  不出现密码。
- 不连接或操作其它任何实例；不按进程名杀进程。

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.test.ts
```

不起客户端：文档指纹与 "canvas app" 计数、覆盖判定（含「新旧指纹全同」的退化情形）、
文档同步比对、首页「我的应用」判定（saved_present 按保存行算、selectSpaceRow 身份/标题
唯一对应 + 唯一行兜底 + SPACE_ROW_AMBIGUOUS 不点击、唯一性/标题参与）、会话内嵌
卡片的作用域过滤与判定（别的会话/隐藏页签不算；错误文字只看卡片自身）、「打开」判定
（共用规则按两种页签身份：gen-ui-app 属性精确对号 / product-space-app- 前缀+webapp+
标题全等且唯一（matchTopbarTabs 单测钉住）；顶层页签路径 (a) / 右栏路径 (b) / 读不到
页签条 not_run / 同名应用页签多条 not_run；空间应用的运行时 http 目标与复用已有页签
（guest 标题命中）两条目标证据；错误 toast、guest 附着对象挑选两套兜底）、guest 健康
判定（错误页/空白正文必败）、
右栏页签与画布目标判定、提示快照判定（空读数不判过）、run_id / sha 混批拒绝（含
run.json 持久化 id 对账）、升级运行标识（restore 生成 / 其余步沿用 / 重跑作废改名）与
restore→switch→verify→quit→conclude 链路（临时证据目录、不连实例：正向链路不再
RUN_IDENTITY_MISMATCH；缺 run.json 各步拒绝；中途重跑 restore 旧结果作废）、conclude
四档结论（restore 门槛、强制项缺一不可、子判定 not_run 不判 failed、失败优先于缺项、
observed 带每个子判定状态）、重登事实单列、备份保护（真实路径/软链/不存在的子路径）、
所有权核对决策表（注入探针）、session.json 校验、稳定轮询、包装配置与安装（0600）、
DevTools 端口按偏移提取、实例目录推导与 launch.ts 同源。
