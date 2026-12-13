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

# journeys/apps-refactor-tabs.ts — 右栏应用页签阶段（POO-339）

右栏应用页签的集成面取证：内嵌卡片 →「在右侧打开」→ 独立页签、⋯ 菜单四项、保存、
关闭确认、重启恢复、独立窗口弹出/收回、退出登录销毁。在本工作树（旧界面基线）上
只新增文件跑这套旅程：客户端实例必须是**包含页签集成的候选构建**（本阶段实测实例
974 的构建源是 `.task/scratch/cand-341`，head `38195a1fa…`）。共享助手照旧从
`apps-refactor-lib.ts` 只读 import；本阶段专用助手在 `apps-refactor-tabs-lib.ts`
（它没导出的 restart-with-hook、requireStagingSession、CLI 参数解析在本阶段文件里
重写，不改旧文件）。取证场景：APPTAB-01/02/03/04/05/06/07/08/09/10/11 与 APPNAME-10。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `setup` | `--instance <N>`；`--instance-root <目录>`；`--evidence-dir <E>`；`--project-id <编号>`（都必填）；`--reuse <会话id>`（可选，复用已有会话免重复计费，此时 apps 由 `--app-a/--app-b` 或上次 result.json 提供） | 进项目 → 新建会话 → 两条真实消息（加法计算器两输入框 + 摄氏转华氏换算器），等轮次、记 app id/标题/卡片按钮、载体目标（type+URL 尾段）；断言默认内嵌态（webview 在、无占位条、右栏无页签条）——APPTAB-10 前半段证据。写 `<E>/tabs/setup/result.json` + 截图 | 0 全过；1 未过/阻塞；2 用法 |
| `tabs` | 同上（读 `<E>/tabs/setup/result.json` 取会话与应用 id，可用 `--session/--app-a/--app-b` 覆盖） | 在 setup 的会话上依次取证：APPTAB-10（点「在右侧打开」→ 占位条+页签+右栏展开）→ APPTAB-01（页签标题=应用标题；再开 B 两页签并存；再点 A 卡片数量不变、当前切回 A）→ APPTAB-02（经载体目标给 A 打值、B 打值，开网页页签再切回，值都在）→ APPTAB-03（键盘开启 ⋯ 菜单断言恰四项按序；刷新清值；「回到对话中显示」页签关、卡片内嵌）→ APPTAB-04（菜单存 B 到本机、重开 A 存空间；把 B 的 index.html 挪走再点「保存到空间」试失败提示并还原；首页对应项只记录）→ APPTAB-07（发一条让 AI 处理一会儿的消息，处理中点页签 × → 原生确认框（System Events 读按钮并点「取消」）→ 页签保留 → 等本轮跑完）→ APPTAB-08（新会话右栏无会话 1 页签，切回页签在）。每场景写 `<E>/tabs/tabs/APPTAB-XX.json` + 截图，汇总写 `<E>/tabs/tabs/result.json`；单场景异常不阻塞后续场景 | 0 全过；1 有未过；2 用法 |
| `popout` | 同上 | 前置两个应用页签、A 当前；经载体目标给 A/B 打标记值；点「弹出为独立窗口」→ 附着 `browser-area.html` page 目标：断言窗口内页签 A/B、当前 A、`native-canvas-surface`；应用 A 目标截图；独立窗口内切 B 读值、切回 A 读值；⋯ 菜单表现照实记录（独立窗口缺遮挡上报、原生视图可能盖住下拉项——**已知，修复中**）；点「收回右栏」→ 断言目标消失、主窗口两页签可来回切换。写 `<E>/tabs/popout/result.json` + 截图 | 0 全过；1 未过；2 用法 |
| `restore` | 同上；`--new-port <P>`（必填）；`--new-port-2 <P2>`（可选，APPTAB-06 第二次重启端口，默认 P+1）；`--collapsed`（可选：先收起右栏再重启） | APPTAB-05：两页签、当前 B，键盘把拖拽条调到明显不同值（记 `aria-valuenow`）→ 保留登录态重启（menuQuit → 原地拉起 → 更新 session.json）→ 重开同条会话：断言页签 A/B 恢复、当前 B、宽度差 ≤2 点、展开/收起状态一致（收起分支改为断言仍收起，展开后核对页签）。APPNAME-10：拖拽条无障碍名=「调整面板宽度」、右键增大左键减小。APPTAB-06：再干净退出 → **退出与拉起之间**删掉应用 B 的 `data/genui-apps/<id>/index.html`（改名留档）→ 重启重开会话：只恢复 A、无错误对话框/提示、A 能显示。重启后若回登录界面，自动调用现成 login.ts 重登录（凭据脚本自管，`relogin_required` 如实入档）。写 `<E>/tabs/restore/result.json` + 截图 | 0 全过；1 未过；2 用法 |
| `teardown-check` | 同上（**放在所有其它子命令之后跑，会改登录态**） | APPTAB-09：前置两页签（APPTAB-06 之后会自动把 B 的文件放回并重开 B 页签）→ 记载体目标清单 → 真实退出登录（账号菜单 `[data-testid="topbar-account"]` → 菜单项「退出登录」→ DOM 确认框 `topbar-logout-confirm` → `confirm-dialog-action`）→ 断言 `/genui-apps/` 载体目标清零、回到登录界面 → 用现成 login.ts 重登录 → 重开会话断言**没有**恢复应用页签、两张卡片内嵌 → 空间切换：读账号菜单找入口，找到也只留档不自动切（空间选择面的自动化路径未实现），没找到记 `not_run` 带菜单项清单。写 `<E>/tabs/teardown-check/result.json` + 截图 | 0 全过；1 未过；2 用法 |
| `conclude-tabs` | `--evidence-dir <E>`（必填） | 读五个阶段的 result.json，对 APPTAB-01/02/03/04/05/06/07/08/09/10/11 与 APPNAME-10 逐个给 `passed / failed / not_run / not_applicable_on_this_build`（判定规则在 tabs-lib 的 `judgeTabsScenario`：关键事实重算、各自否决；轮次环境失败传导为 not_run），写 `<E>/tabs/conclusions.json` | 0 写出；2 用法 |

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POO-339/feature/apps-refactor-tabs-phase
E=/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-339/20261212-integration
R=/Users/wow/polo-acceptance-poo339-c                    # 实例根目录（仓库之外）
PID=prj_8004c9d9-bcf4-4c01-ba19-dfa85a7116ee             # 企业验收项目「验收项目」

cd "$C"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.ts setup   --instance 974 --instance-root "$R" --evidence-dir "$E/tabs" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.ts tabs    --instance 974 --instance-root "$R" --evidence-dir "$E/tabs" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.ts popout  --instance 974 --instance-root "$R" --evidence-dir "$E/tabs" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.ts restore --instance 974 --instance-root "$R" --evidence-dir "$E/tabs" --project-id "$PID" --new-port 50611
bun apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.ts teardown-check --instance 974 --instance-root "$R" --evidence-dir "$E/tabs" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.ts conclude-tabs --evidence-dir "$E/tabs"
```

## 证据布局

```
<E>/tabs/setup/result.json                 会话 id、应用 A/B 的 id/标题/载体目标、默认内嵌态读数
<E>/tabs/setup/*.png                       project-entered / turn-*-end / inline-default / app-*-webview
<E>/tabs/tabs/result.json                  tabs 阶段各场景汇总
<E>/tabs/tabs/APPTAB-XX.json               单场景读数（含失败码与截图引用）
<E>/tabs/tabs/*.png                        各场景前后截图
<E>/tabs/popout/result.json                独立窗口读数、应用值切换、⋯ 菜单记录、收回断言
<E>/tabs/restore/result.json               APPTAB-05 / APPNAME-10 / APPTAB-06 读数与两次重启记录、重登录记录
<E>/tabs/teardown-check/result.json        退出登录前后载体目标、登录界面、重登录后内嵌态、空间切换留档
<E>/tabs/conclusions.json                  12 个场景逐一结论
```

## 实测的 DOM 与系统事实（本构建 cand-341，后续任务直接引用）

- **网页页签怎么开**：草稿会话没有会话 id，开不了；选中会话后生产入口是
  `window.electronAPI.browserArea.openUrl({ sessionId, url })`（与聊天里点链接同路，
  `chat-link-routing` 的 desktop 分支），开出的页签 id 形如 `browser-1`，地址栏是
  可编辑 input，内容区 `[data-testid="browser-area-content-web"]`。
- 页签条：`[data-testid="browser-area-tab-strip"]` / `browser-area-tab-row`；页签
  `[role="tab"][data-tab-id]`，testid `browser-area-tab-<tabId>`；应用页签 tabId 是
  `canvas:<sessionId>:<appId>`；页签内 × 的 aria-label 是 `关闭 <标题>`（激活页签的
  × 常显，非激活页签 hover 才显）；行尾三个按钮 aria-label 依次
  「新建标签页」「弹出为独立窗口」「收起浏览器」。
- ⋯ 菜单：触发按钮 `[data-testid="browser-area-canvas-menu"]`（aria-label「更多操作」），
  **键盘开启**：`el.focus()` 后对触发按钮派发 keydown（Enter）；条目 testid 在内层
  span 上（`browser-area-canvas-menu-refresh / -save-device / -save-space /
  -back-to-chat`），顺序即刷新/保存到本机/保存到空间/回到对话中显示，点击内层 span
  会冒泡到条目按钮；条目本身带 `[data-simple-dropdown-item="true"]`，Escape 收菜单。
- 提示（sonner）：`[data-sonner-toast]`，几秒自动消失，动作后 6–8 秒内轮询读。
- 拖拽条：`[role="separator"][aria-label="调整面板宽度"]`，`aria-valuenow` 是面板宽度
  百分点（min 25 / max 70），`tabindex=0` 可聚焦；左右方向键每步 ±2.5（四舍五入后
  读数 ±2~3）。右栏收起后 sash 不在 DOM（读数为 null），`browser-area-entry-toggle`
  的 `aria-pressed=false`。
- **独立窗口**：点「弹出为独立窗口」后出现新的 page 目标
  `file://…/dist/renderer/browser-area.html?sessionId=<id>&workspaceId=<id>`；
  窗口根 `[data-testid="browser-area-window"]`，收回按钮
  `[data-testid="browser-area-return-to-sidebar"]`（aria-label「收回右栏」，在地址行
  行尾）。独立窗口是自己的 React 根，页签/地址行与主窗口同一份 mirror。
- **主窗口可能被 macOS 藏到后台**：`document.visibilityState === 'hidden'` 时 rAF
  暂停，右栏宽度动画停在 0%（页签条只剩 ~11px，页签的 × 落在窗口外，点击全部失效）。
  框架的处理：几何交互前 `ensureMainWindowVisible`——不可见就用
  `osascript` System Events 按 pid 把进程调到前台（`set frontmost of (first
  application process whose unix id is <pid>) to true`），再等 `visibilityState`
  回到 visible 且 pane 宽度连续两次读数一致。
- **关闭应用页签的确认框是原生对话框**（主进程 `dialog.showMessageBox`，标题
  「关闭此应用？」、按钮 [取消, 关闭]），CDP 输入事件点不到。框架用 System Events
  按 pid 读 `sheet 1 of window` 的按钮与静态文字、再 `click button "取消"`——
  退出登录的确认框反而是 DOM（`topbar-logout-confirm`），两条路径不同。
- 会话列表行：`[data-testid="session-row"][data-session-id="<id>"]`（先
  `scrollIntoView` 再点）；项目卡片与「新建会话」入口沿用共享助手的
  `enterProject` / `startNewSession`。
- 退出登录：顶栏账号 `[data-testid="topbar-account"]` → 菜单项文字「退出登录」→
  DOM 确认框 → 确认后回登录界面（`topbar-account` 消失、正文出现「登录与注册 /
  浏览器登录」）。退出后 `/genui-apps/` 载体目标全部消失。
- 应用本体是原生视图：主窗口截图里右栏内容区是空白；要看/操作应用必须按
  `Target.getTargets` 附着 type=webview、URL 含
  `/genui-apps/<appId>/index.html`（右栏载体 URL 带 `poloCard=<appId>-canvas-`，
  内嵌卡片不带）的目标，之后 `Runtime.evaluate` / `Input.*` /
  `Page.captureScreenshot` 都走这个附着会话。**附着的会话与主连接共享同一个
  CdpClient，中途不要 `.cdp.close()`**，统一由子命令 finally 关主客户端。
- 载体目标的生死由 Main 按会话持有：切到别的会话，会话 1 的应用载体目标仍在
  （APPTAB-08 只断言右栏 DOM，不断言目标清零）；退出登录才清零（APPTAB-09）。

## 副作用与红线

- 证据目录必须在仓库之外（`assertOutsideRepo`）；落盘统一过 `redactSecrets`、
  文件 0600、截图 0600；CDP 求值表达式里不出现密码；本旅程不接触凭据——重新登录
  只调用现成 `login.ts`（调用失败最多重试 2 次，`RELOGIN_FAILED` 如实入档）。
- 真实模型调用计费：setup 2 轮、tabs 的 APPTAB-07 1 轮；每轮只发一次，失败记
  `TURN_FAILED`/`TURN_TIMEOUT` 不重试；预发「Service Error」记 not_run 不算产品失败。
- APPTAB-04 会把应用 B 的 `index.html` 改名挪走再**放回**；APPTAB-06 删除动作也是
  改名留档（`.poo339-moved`），teardown-check 会把它放回并重开 B 页签。
- APPTAB-04「保存到本机」的成功证据（三者任一，`judgeSaveDevice`）：成功提示；卡片
  按钮变成「取消保存到本机」；应用以**顶层页签**打开且为当前页签。第三条是产品真实
  的成功反馈（与卡片上「保存到本机」同一条流程：安装后打开应用页签，不弹提示），
  之前只找提示与卡片按钮，把成功误判成了「无反馈」。顶层页签条按产品标识读取
  （`[data-testid="topbar-tab"]` + `data-app-id` / `data-tab-type` / `data-active`），
  不靠类名或标题文字；应用页签按 **`data-app-id = gen-ui-app-<appId>`** 对号——页签自身的
  `data-tab-id` 是打开时随机生成的 `webapp-<uuid>`，不是应用 id（发版构建实跑时按页签 id
  对号读不到应用页签，已更正）。构建不带标识时读数 `supported:false`；没有一枚页签带
  `data-app-id` 时 `app_ids_readable:false`。看到应用页签后先截图留证，再回到会话页签
  （按已取到的 `data-tab-id` 点，`activateTopTabById`；不按类型点——多项目时会命中
  第一枚同类页签）读卡片按钮。
- APPTAB-04「保存到空间」与「保存到本机」同一成功规则（`judgeSaveSpace`）：成功提示
  匹配 /已保存|保存成功/ 或卡片按钮含「已保存」；产品失败文案（「无法将此应用打包保存。」
  「保存应用失败。」「当前没有可保存的空间。」）不是成功证据——此前「有任何提示就算
  成功」会把失败当成成功。提示统一先取基线再做差（`waitToasts` 的 baseline 参数）：
  只认点击后新出现的提示，上一步残留的提示不算本步证据。
- 项目页签下顶栏整个不渲染（POO-249 免顶栏设计，不是缺陷）：需要顶栏（首页记录、
  退出登录、空间切换记录）时先点项目头部的「返回首页」离开项目（`planHomeNavigation`
  按读数决策、`ensureTopbarForAccountMenu` 带重试），不再回退进会话视图——那会切回
  项目页签，顶栏只会再次消失。
- restore 与 teardown-check 会重启实例 / 改登录态：restore 用保留实例目录的重启
  （menuQuit → 原地拉起，session.json 更新）；teardown-check 之后实例应仍处于
  登录态。重启后若回登录界面，先 login.ts 再继续断言（`relogin_required` 入档）。
- osascript System Events 用于：主窗口前置、原生确认框读数与取消。都按
  session.json 里的 pid 定位本实例进程，不碰其它实例。

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.test.ts
```

不起客户端：tabId 解析/构造、应用载体目标挑选（优先 canvas 形态）、⋯ 菜单四项判定
（数量/顺序/独立窗口单项）、面板宽度容差与键盘方向（三读数 W0→左键 W1→右键 W2
各自对基线：左键减小 = W1 < W0、右键增大 = W2 > W1，含左键被忽略/反向负例）、
「保存到本机」成功证据（`pinnedAppId` / `judgeSaveDevice`：应用页签为当前页签才算
证据，页签存在但不在前台不算）、「保存到空间」同一规则（`judgeSaveSpace`，失败文案
负例）、提示做差（`freshToasts`）、回首页路径选择（`planHomeNavigation`）、顶层页签
按 id 选择器（`topTabSelectorById`）、主窗口正向识别（cdp.ts 的 `pickMainWindowTarget`：
「Polo AI」优先、无标题页只在无别的选择时兜底）、卡片容器/直点兜底表达式契约
（`cardContainerFinderJs` / `directCardClickExpression`：过滤 disabled 与零矩形）、
conclude-tabs 12 个场景的
passed / failed / not_run 分路径（含生成轮 Service Error 传导、退出登录未完成、
独立窗口缺失、步骤 passed 但半边无证据、APPNAME-10 三读数重算）。eslint 说明：仓库 eslint 配置只覆盖 `apps/electron/src/**`，
`e2e/live-admin`（含既有 journey 文件）都不在配置范围内，本阶段新文件与既有文件
一致地不被 eslint 覆盖，静态检查以 `tsc --noEmit` 为准。
