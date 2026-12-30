# journeys/apps-refactor.ts — 画布应用与生成式界面卡片重构旅程（POO-339）

集中验收卡 POO-339 的旅程框架与三个在跑阶段（`converse`、`evidence`、`toggles`），
外加 `home-scan`、`restart`、`conclude`。在真实项目会话里驱动真实模型（预发），
覆盖 33 个验收场景中本框架阶段能产证据的部分；右栏页签、重启恢复、首页保存、
打包形态、升级类场景属于集成后候选构建的面，结论里记 `not_run`。共享助手在
`apps-refactor-lib.ts`（LABELS 收新旧两版文案；当前验收实例是改名后的新界面：
应用卡片按钮「在右侧打开 / 保存到本机 / 保存到空间」，首页分区标题
`home-apps-title`=「空间应用」，全界面无「画布」二字——2026-12-12 实例 972 实测）。
只引用上游卡的 `../cdp.ts` 与 `../launch.ts`（不改它们）；不改任何产品代码。

判定总原则：`conclude` 只在有正向证据时给 `passed`；没跑、环境失败（超时/限流/服务
错误）、证据缺失或过期一律 `not_run`；有证据表明行为不对才是 `failed`；有证据表明
本构建不含该功能才是 `not_applicable_on_this_build`。要点：

**环境受阻的统一口径（2026-12-13 定稿，R1 收口）**：环境受阻 = 本回合**没有真实的
助手回答**且命中任一环境信号（①聊天区报错文案 ②会话日志错误记录 ③diag.log 的
admin_request_failed）。**会话日志口径优先**：真实助手回答 = 非 synthetic、非中间态
（`isIntermediate !== true`）、content 非空（Pi 转录的块数组必须有至少一个非空
`type:'text'` 块——纯 toolCall/thinking 轮不算）、`stopReason` 不是
`error/toolUse/aborted` 的助手记录（Polo session.jsonl 与 Pi 转录
`type:'message' + message.role='assistant'` 两种形态都认）。日志判 false（本回合只有
错误记录）→ 直接受阻，聊天区文字不翻案；聊天区口径（本回合新增正文 ≥20 字且不含
报错样文案——白名单 + 服务错误 + 横幅字样，见 `chatTextLooksLikeError`）只在日志
读不到/归属不到时兜底。命中信号但日志确认有真实回答 → 照常判定：「Token expired,
refreshing session…」可能出现在刷新成功后的健康回合里，被客户端容错的接口 500
（artifact-policies、my-apps——预发每次读取都 500）也会出现在健康回合里，都不许把
健康回合拦成受阻。converse 各步、card-click（按时间窗归属本回合记录，R3）、toggles
两个探测回合同口径。会话日志的 `type:'error'` 记录按环境错误码族过滤（鉴权/令牌/
限流/服务/网络/计费/provider/proxy；`invalid_request`、`sdk_binary_missing`、
`data_policy_error` 等按产品证据走，R5）。证据里出现 `TOKEN_REVOKED` 时注明「登录态
被吊销（同账号在别的实例登录会让本实例刷新令牌失效）」——那是验收操作造成的，
不是环境故障也不是产品失败。

**聊天主窗格收口（N1/N12）**：聊天区读数一律取 `[data-focus-zone="chat"]
[data-radix-scroll-area-viewport]`（页里第 0 个滚动区是侧栏会话列表、设置页在
`[data-global-settings-surface]` 里）；窗格解析失败（0 个或多个可见匹配）→
`chat_pane_ok:false`、`text/lastTurnText/lastTurnUserText` 全空、步骤记
`CHAT_PANE_READ_FAILED`（∈ 环境码，结论 not_run），绝不拿侧栏/设置页文字判 passed/failed。

**schema 版本（N16）**：各阶段 result 与逐步结果带 `schema_version: 2`；conclude 对
`schema_version !== 2` 的阶段证据一律按 not_run 拒绝（写明「证据由旧版旅程产生，需重跑」）。
未通过且没有真实回答确认的步骤，其文本（`thread_text_tail`/`reply_tail`/`answer`）命中
报错文案时按环境受阻兜底（报错回合页面上什么都没有），不判 failed。

其余要点：APPSKILL-04 的每个依赖步（含卡片步）必须自己 passed，卡片轮/应用轮/大表轮还要按
`evidence` 的每轮工具序列核对（render_ui / generate_app / 大表轮不许 generate_app；
工具数据不可用 → not_run）；APPSKILL-06 是软判定（结论带 `soft: true` 与 ≤600 字的
`answer_excerpt`）；APPSKILL-08 要求点击卡片按钮自己把提示词发出去（旅程绝不代发，
`auto_send` + 新消息头与按钮提示词一致 + 轮次跑完三者齐才过）；APPSKILL-09 关掉
开关后按该轮会话日志核对工具调用（关内联卡片后 render_ui/generate_app/
request_user_input 都不许出现；关应用开关后 generate_app/request_user_input 不许出现，
render_ui 卡片是允许的回退），「回复不提该功能」不是通过要件、以
`soft: [{ text, met }]` 单列；APPNAME-01 的「全界面无画布」要首页、工具页、对话页
（app1 步的 `chat_canvas` 读数）三处都读到且都没有「画布」，读失败按 not_run；
share-q / toggles 的本轮回答为空就记 0 字（`NO_REPLY_TEXT`），不回退到整条会话尾窗。

## 子命令

| 子命令 | 参数 | 做什么 | 退出码 |
|---|---|---|---|
| `converse` | `--instance <N>`；`--instance-root <目录>`；`--evidence-dir <E>`（都必填）；`--project-id <编号>`（必填，企业验收项目）；`--label <运行标号>`（可选，conclude 用它核对各阶段同轮）；`--only named-skill`（可选，只补跑这一步；`--label` 必须与已有 summary.json 的 run_label 完全一致，否则连接前就按用法错误退出 2；其它值直接用法错误） | 连接后先落一份 `status: "running"` 的 summary（上一轮的 summary 不会在新标签下留存；异常中止记 `error_step`/`error_message`）→ 开跑前核对两个设置开关为开（核对不了如实记录；确认关且拨不回开 → 环境错误中止）→ 进项目 → 「新建会话」→ 依次发 7 步消息（每轮 5 分钟上限、每轮只发一次、失败不重试）：① card 三按钮界面卡片 ② app1 加法计算器（顺带读对话页「画布」事实 `chat_canvas`，APPNAME-01 用）③ app2 摄氏转华氏 ④ share-q 问分享（只认本轮新增回答，空则记 `NO_REPLY_TEXT`）⑤ big-table 25 行表（datatable 块 vs 新应用，只数本轮新增）⑥ card-click 点回第一张卡片的首个按钮（**不代发**：按钮没把提示词发出去就是 `CLICK_DID_NOT_SEND` 并记录 `composer_after_click`；本轮同样做环境信号汇总并按时间窗归属本回合记录（N15/R3），聊天主窗格读数失败记 `CHAT_PANE_READ_FAILED`——消息计数不可信，不判产品失败码（R4））⑦ named-skill 再开一条会话点名 `[skill:polo-create-app]`。每步结束即写 `<E>/converse/<步骤>/result.json`（带 `schema_version:2` 与 `thread_text_tail`）并刷新 `<E>/converse/summary.json`；熔断规则：某步轮次超时、环境受阻（统一口径：命中信号且本回合无真实回答）、聊天主窗格读数失败（`CHAT_PANE_READ_FAILED`）或连续两步未过，即熔断后续计费步骤，任何一步抛错也把已完成部分落盘 | 0 全过；1 有步骤未过或熔断；2 用法 |
| `evidence` | `--instance`；`--instance-root`；`--evidence-dir <E>`；`--session <id>`（必填）；`--session2 <id>`（可选，点名技能的会话）；`--label`（可选） | 不发消息。在实例目录定位会话日志（`config/workspaces/<工作区>/project-sessions/<项目>/sessions/<id>/session.jsonl` 与会话目录里 `.pi-sessions/` 的 Pi 转录），解析每轮工具名序列（`per_turn_tools`，conclude 拿它核对 APPSKILL-04 的工具契约）与关键参数、技能发现块（是否列出 polo-create-app、source、readPath、是否内联正文）、技能先读后建的位置（isError 的读取不算）、大表轮是否调了 generate_app。状态：`ok` / `not_applicable_on_this_build`（仅当发现块找到但未列出该技能）/ `not_run`（发现块没找到或日志缺失或日志 0 轮 `session_log_empty`）/ `parse_error`；非 ok 一律退出非 0。写 `<E>/evidence/result.json` | 0 且仅 status=ok；1 其它状态；2 用法 |
| `toggles` | `--instance`；`--instance-root`；`--evidence-dir <E>`；`--project-id`（必填）；`--label`（可选） | 打开 设置→工具页（TabShell 监听 `polo-ai-global-settings` 事件带 `subpage: 'tools'`，与 ⌘, 同路；账号菜单打开的只有 Polo scope），截图并记录两个开关行标签（内联卡片「交互式界面卡片」、应用开关旧「画布应用」新「在对话中创建应用」）→ 关内联卡片开关：项目新建会话要三按钮卡片，断言没有卡片且本轮确有新增回复 → 拨回 ON → 关应用开关：新会话要计算器应用（稳定版卡片读数），断言没有应用卡片 → 拨回 ON。等待轮次时每 ~2 秒轮询 request_user_input 待答卡片：出现就记录卡片事实并经跳过控件（「暂不回答」等，绝不代选选项）关闭后提前收工，不等满 5 分钟；关闭核对必须真的读到窗格，带 `read_error` 的读数不算「已关闭」（N12）。每步都从该轮会话日志读工具序列（`turn_tools`）并记 `fallback_form`（markdown / generate_app / render_ui / request_user_input / none；工具被调时 form 以工具名为准，另记 `tool_called_while_disabled`）；每轮做环境信号汇总并按统一口径记 `env_blocked`（命中信号且无真实回答），窗格/按钮读数失败记 `CHAT_PANE_READ_FAILED`。**第一回合受阻（环境/轮次失败/超时/读数失败）→ 第二回合不跑**（N21：`app_off` 按未跑记录并继承受阻码，不烧计费轮次）。拨动不到位按环境错误中止；恢复失败独立退出码 3；SIGINT 先恢复再退出。写 `<E>/toggles/result.json` + 截图 | 0 全过；1 未过或环境错误；3 恢复失败；2 用法 |
| `home-scan` | `--instance`；`--instance-root`；`--evidence-dir <E>`（必填）；`--label`（可选） | 只读：回首页（顶栏常驻，POO-393 U1 起一律点 `topbar-home-tab`）截图，记录应用分区标题（`home-apps-title`，实测「空间应用」；`home-directory-title` 是页面 h1「首页」）、「我的应用」标题/副标题/计数/卡片数与 `document.body.innerText` 里「画布」出现事实；再进 设置→工具页 截图记录同一事实（读失败记 `settings_tools: null` + `read_error`，conclude 按 not_run 处理，不再当成「没出现」）。写 `<E>/home-scan/result.json` | 0 写出；1/2 同上 |
| `restart` | `--instance`；`--instance-root`；`--new-port <P>`（必填） | 保留实例目录与登录态的重启：**先核对归属**——带本实例 marker 的客户端形态进程里必须有 `pid === session.pid`（或该 pid 活着且命令行带 marker），否则 `RESTART_INSTANCE_NOT_RUNNING`、什么都不动（防止 session.json 过期时退出现在占用端口的别人的客户端）→ 核对 Electron 二进制存在（缺则 `ELECTRON_MISSING`，不退出）→ 预检 `--new-port` 空闲（被占用直接失败、什么都不动）→ CDP `menuQuit` 干净退出 → 等进程消失（只认客户端形态、命令行以 marker 结尾的进程）→ 同一套隔离环境原地拉起 → 从本次拉起的 stderr 增量里核对 `DevTools listening on ws://127.0.0.1:<P>/` 确认端口归属（约 200 秒窗）→ 才更新 `<实例目录>/session.json`（0600）。期间 SIGINT/SIGTERM 只终止本次拉起的子进程；旧实例已退出而拉起失败时把 session.json 改名为 `session.json.restart-failed` 并把原因写入 `run/restart-failure.json`。stdout 是 `{ ok, pid, debug_port, cdp_ws_url }` | 0 成功；1 失败（含端口被占用、实例不在跑）；2 用法 |
| `conclude` | `--evidence-dir <E>`（必填） | 输入核对（纯函数在 lib、单测覆盖，全部通过才产结论）：各阶段 run_label 齐全（缺 → `LABEL_MISSING`）且一致（不一致 → `LABEL_MISMATCH`）；各阶段 repo_head 一致（→ `REPO_HEAD_MISMATCH`）；evidence 的 session_id/session2_id 必须等于 converse summary 的 session1_id/session2_id（→ `CONCLUDE_INPUTS_MISMATCH`）；evidence 生成时间不得早于 converse 结束时间（→ `EVIDENCE_STALE`）；toggles/home-scan 时间戳早于 converse 结束、或时间戳缺失/不可解析 → 一律 `STAGE_STALE` 拒绝（N21：核对不了的新鲜度等于没有新鲜度，不静默放行）。四阶段落盘 JSON 先过只读投影（lib 的 `projectConcludeInputs`：schema_version 旧版阶段名单 + 步骤级环境字段透传）。然后按 `cases/apps-refactor.json` 的 33 个场景逐一给 `passed / failed / not_run / not_applicable_on_this_build`（判定规则在 lib 的 `judgeScenario`：只有正向证据才 passed；超时/限流/没跑/证据缺失 → not_run；`schema_version !== 2` 的旧版阶段证据按 not_run 拒绝并写明需重跑），写 `<E>/ui-conclusions.json`（`schema_version: 2`）。阶段缺失按该阶段场景 not_run 处理 | 0 写出；1 用例文件不合规 / 任一输入核对失败；2 用法 |

## 用例元数据与通用约定的对应

`cases/apps-refactor.json` 沿用本目录既有 schema（同 `cases/project-files.json`、
`cases/skill-import.json`），字段对应通用验收约定：`case_id`↔id、`title`↔name、
`journey`↔journeys、`pages`↔entrypoints、`check_types`/`tiers`↔dimensions、
`expect`↔evidence、`source_card`↔owner。

## 用法示例

```sh
C=/Users/wow/project/z-h-ai/polo-dir/POO-339/test/apps-refactor-acceptance
E=/path/to/evidence-root
R=/Users/wow/polo-acceptance-poo339-a        # 实例根目录（工作树之外）
PID=prj_8004c9d9-bcf4-4c01-ba19-dfa85a7116ee # 企业验收项目「验收项目」

# 先用 ../launch.ts 起实例、../login.ts 登录（浏览器授权登录：假服务由决策端点自动批准，真实地址缺省全自动——密码预登录 + 批准，--manual 才等真人；隔离实例与登录是上游脚本，见其文件头）：
cd "$C"
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts converse   --instance 961 --instance-root "$R" --evidence-dir "$E" --project-id "$PID" --label run1
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts evidence   --instance 961 --instance-root "$R" --evidence-dir "$E" --session <会话1> --session2 <会话2> --label run1
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts home-scan  --instance 961 --instance-root "$R" --evidence-dir "$E" --label run1
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts toggles    --instance 961 --instance-root "$R" --evidence-dir "$E" --project-id "$PID" --label run1
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts restart    --instance 961 --instance-root "$R" --new-port 9223
bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts conclude   --evidence-dir "$E"
```

`--only named-skill` 用于补跑步骤 7（进项目 → 新会话 → 点名消息），结果合并进已有
`summary.json`；`--label` 必须与已有 summary.json 的 `run_label` 完全一致（否则没连
客户端就按用法错误退出 2），`--only` 传其它值也是用法错误退出 2，不会静默跑全部计费轮次。

## 证据布局

```
<E>/converse/summary.json                  status（running/finished/aborted）、运行标号、会话 id（session1 取第一个带 id 的步骤、session2 取 named-skill）、应用 id、逐步结果；开跑即写 running，每步结束即刷新
<E>/converse/<step>/result.json            步骤结果（card/app1/app2/share-q/big-table/card-click/named-skill；app1 带 chat_canvas；card-click 带 auto_send/composer_after_click/last_user_head_matches）
<E>/converse/<step>/*.png                  typed / turn-end / card-state / app*-card / card-click-not-sent 等截图
<E>/evidence/result.json                   会话日志路径、每轮工具序列（per_turn_tools）、发现块核对、位置事实、大表轮（big_table_turn）、status
<E>/toggles/result.json                    开关行标签、两个开关关闭后的回退读数与正向证据（turn_tools/fallback_form/request_input_card）、恢复状态、status
<E>/home-scan/result.json                  应用分区标题（home-apps-title）、「画布」出现事实（首页与工具页；工具页读失败 settings_tools=null + read_error）
<E>/ui-conclusions.json                    33 个场景逐一的结论（APPSKILL-06 带 soft:true + answer_excerpt；APPSKILL-09 带 soft 条款数组）
```

## 副作用与红线

- 证据目录必须在工作树之外（`assertOutsideRepo`）；落盘统一过 `redactSecrets`、文件 0600。
- `converse` / `toggles` / `home-scan` 只连预发会话（`ADMIN_URL_NOT_STAGING` 早退——假服务
  实例没有真实模型，走不了）；`restart` 不做这个检查（不调用模型，任何本仓库实例都能重启）。
- **真实模型调用计费**：converse 一共 7 轮（六步在会话一、named-skill 在会话二）、
  toggles 2 轮，每轮只发一次消息，失败记 `TURN_FAILED`/`TURN_TIMEOUT` 不重试（重试请
  人工诊断转写后换新运行标号）。converse 某步超时或连续两步未过即熔断，不再烧后续轮次。
- toggles 改的是隔离实例自己的用户级设置（实例 HOME 下），不碰日常客户端；无论成败
  两个开关都恢复 ON（异常路径与 SIGINT 也恢复；恢复失败退出码 3，不静默）。
- restart 拉起的进程 stdio 落 `<实例目录>/run/client-stderr-restart.log`（session.json
  只在确认了本次进程的 DevTools 监听行之后才更新）；更新后 `launch.ts stop --purge`
  照常收尾。
- CDP 求值表达式里不出现密码；本旅程不接触凭据（launch.ts/login.ts 自己管）。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `ADMIN_URL_NOT_STAGING` | 会话地址不是预发（converse/toggles/home-scan 检查；restart 不检查） | 是 |
| `SESSION_NOT_RUNNING` / `SESSION_CORRUPT` | 实例没起 / session.json 损坏 | 是（环境） |
| `CASES_INVALID` | cases/apps-refactor.json 不合规（conclude 早退） | 是（环境） |
| `CONCLUDE_INPUTS_MISMATCH` | evidence 与 converse summary 的会话 id 不一致（两个值都在报错里），conclude 拒绝产结论 | 是 |
| `LABEL_MISSING` / `LABEL_MISMATCH` | 落盘的阶段 result 没带 run_label / 各阶段 run_label 不一致（混了两轮运行），conclude 拒绝产结论 | 是 |
| `REPO_HEAD_MISMATCH` | 各阶段 result 记录的 repo_head（实例构建头）不一致或缺失 | 是 |
| `EVIDENCE_STALE` | evidence 的生成时间早于 converse 的结束时间（覆盖不了这轮 converse） | 是 |
| `STAGE_STALE` | toggles/home-scan 的时间戳早于 converse 结束时间，或时间戳缺失/不可解析（N21：核对不了的新鲜度不静默放行），conclude 拒绝产结论 | 是 |
| `RESTART_INSTANCE_NOT_RUNNING` | session.json 指向的实例不在跑（带 marker 的客户端形态进程里没有 session.pid），为避免退出别人的客户端什么都不动 | 是 |
| `ELECTRON_MISSING` | Electron 可执行文件不存在（退出旧实例之前就核对，不会把实例停成起不来） | 是 |
| `RESTART_PORT_NOT_FREE` | restart 的 `--new-port` 已被占用（疑似别的实例），什么都不动直接失败 | 是 |
| `TURN_FAILED` | 这轮没有新增产出且页面有错误横幅/限流字样（上游限流，不算产品失败，验收 Agent 手工判环境；conclude 记 not_run） | 否 |
| `TURN_TIMEOUT` | 一轮 5 分钟没等到空闲（converse 熔断后续计费步骤；conclude 记 not_run） | 否 |
| `ENV_BLOCKED` | 统一口径判定本回合环境受阻：命中环境信号（聊天区报错文案 / 会话日志错误记录 / diag.log 的 admin_request_failed）且本回合没有真实助手回答（非 synthetic、非中间态、非空、stopReason≠error 的助手记录；或聊天区本回合 ≥20 字且不含报错文案的新增正文）。落盘带 `env_blocked:true + env_evidence`（脱敏截断）；conclude 记 not_run/ENVIRONMENT_BLOCKED。被容错的接口 500（artifact-policies / my-apps）出现在有真实回答的健康回合里不构成受阻；证据含 `TOKEN_REVOKED` 时注明是验收操作造成的登录态吊销 | 否（环境） |
| `CHAT_PANE_READ_FAILED` | 聊天主窗格没解析出唯一可见匹配（0 个或多个），本轮窗格文字不可信（N1/N12）；属环境码全集（STEP_ENV_CODES），toggles 用它记按钮/窗格读数失败、card-click 用它记轮内读数失败（R4：消息计数不可信时不判产品失败码）；converse 命中即熔断后续计费步骤（N21） | 否（环境） |
| `REAL_REPLY_UNVERIFIED` | 探测回合没有确认到真实助手回答——通过闸只认会话日志口径（非 synthetic、非中间态、非空、stopReason 不是 error/toolUse/aborted 的助手记录）；日志读不到时 conclude 才退回聊天区口径（未知也不得判 passed），toggles 步骤的记录码，conclude 对应 not_run | 否 |
| `CARD_BUTTONS_NOT_FOUND` / `CARD_NOT_FOUND` / `BUTTON_NOT_CLICKABLE` | 卡片步没等到三按钮 / 回点步没有第一张卡片或按钮不可点 | 否 |
| `APP_CARD_NOT_FOUND` / `APP2_NOT_DISTINCT` | 没等到应用卡片 / 第二个应用不独立 | 否 |
| `CLICK_DID_NOT_SEND` / `CLICK_PROMPT_MISMATCH` / `TURN_NOT_COMPLETED` | 点了卡片按钮但它没有自己发送（旅程不代发，result 里留 `composer_after_click`）/ 发出的新消息头与按钮提示词不一致 / 头一致但轮次没跑完 | 否 |
| `FALLBACK_REQUEST_USER_INPUT` | 关开关后模型没有回退到 Markdown，改用 request_user_input 拿选项问用户（旅程记录卡片事实、经「暂不回答」跳过控件关闭后提前收工，绝不代选真实选项） | 否 |
| `NAMED_SKILL_NOT_SENT` | 点名消息发出后轮次里没核到点名消息（或没取到会话 id），用 `--only named-skill` 补跑 | 否 |
| `TOGGLE_ROWS_NOT_FOUND` | 工具页没读到两个开关行（result.json 照常落盘） | 是 |
| `TOGGLE_FLIP_FAILED` / `TOGGLE_PRECHECK_FAILED` | 开关没拨到目标态（含 converse 开跑前核对发现关且拨不回开）；按环境错误中止 | 是 |
| `TOGGLE_RESTORE_FAILED` | 开关没能恢复为开（退出码 3，result.json 里有状态） | 是 |
| `CARD_STILL_RENDERED` / `APP_CARD_STILL_APPEARED` / `NO_REPLY_TEXT` | 关开关后仍渲染了卡片 / 仍出现应用卡片 / 本轮没有新增回复文字（判据缺正向证据） | 否 |
| `TOGGLES_ERROR` | toggles 中途异常（异常路径已尽力恢复两个开关，result.json 里有状态与恢复读数） | 视内容 |

## 实测的 DOM 与落盘事实（本旅程依赖，后续任务直接引用）

- 输入框：`[contenteditable="true"]`（点击聚焦后 `Input.insertText`）；发送：
  `button[type="submit"][aria-label="发送消息"]`；轮次进行中该按钮消失、出现「停止」
  按钮；**会话 id 只在第一条消息发出后才出现在路由里**
  （`route=allSessions%2Fsession%2F<id>`），新建会话草稿态没有。
- 用户消息气泡：容器类名含 `group/msg`（POO-367 PFU-16 起旧分享入口
  `pc-share-message-*` 已删）；助手气泡没有 test id（轮次容器 = 用户气泡外两层）。
- 界面卡片（render_ui 的 action-buttons）：按钮无 test id，按文字找（**包含匹配**——
  实测模型会给按钮加 emoji 前缀，如「📝 写周报」，精确相等会漏）；卡片容器是
  `div.rounded-lg.overflow-hidden.border`，外层块无 `data-gen-ui` 属性。
  **`[data-gen-ui]`、`[data-genui-card]`、`[data-render-ui]` 三个属性在产品源码里都不
  存在**（2026-12-12 核对）——卡片的 DOM 读数用容器类签名
  （`rounded-lg` + `overflow-hidden` + `border` 且含按钮、排除 `bg-surface` 回复卡本体，POO-452 B2 收刻度，readThread 的 `genuiCards`）；
  按钮文字归类统一走 `buttonClassifySnippet()`（lib 纯函数，注入 readThread 与
  readAppCardSummaries，单测直接求值——曾因 patterns 数组多包一层方括号把 5 个正则
  拼成一个逗号连接的正则、`label_match` 全 null，见 git 历史）。
- 应用卡片：webview `src` 为 `file://…/genui-apps/<appId>/index.html?…&poloSession=<id>`；
  卡片头部按钮（在右侧打开/保存到本机/保存到空间）与 webview 共用同一个
  `rounded-lg overflow-hidden border bg-muted/10` 容器（webview 的直接父级）；
  进右栏后变 `[data-genui-canvas-placeholder="<appId>"]` 占位（原生视图覆盖，主窗口
  截图里该区域空白，要看应用本体需 `attachTarget` 到 webview 目标截图）。
- **datatable 富文本块：`[data-ca-block-type="datatable"]`**（Markdown wrapBlock 的
  `data-ca-block-type/path/id` 三件套）——大表步断言用（只数本轮新增）。
- 右栏（集成后）：`browser-area-tab-canvas:<sessionId>`、`browser-area-canvas-menu`、
  `browser-area-entry-toggle`、拖拽条 `aria-label` 旧「调整画布宽度」新「调整面板宽度」。
- 首页分区：**应用分区标题（目录标题）是 `[data-testid="home-apps-title"]`，实测文字
  「空间应用」**；`home-directory-title` 是页面 h1「首页」（标题不是分区标题）；
  我的应用分区 `home-my-apps` / `home-my-apps-title` / `home-myapp-card`（计数是 h2
  邻接 span）。改名后的构建首页与工具页都不出现「画布」二字（APPNAME-01 判据）。
- 设置：顶栏账号菜单 `[data-testid="topbar-account"]` → `topbar-account-settings` 打开的
  是 **Polo scope**（提交空间下没有 assistant 捷径行，POO-205 C4）；**工具页要用
  `polo-ai-global-settings` 事件带 `subpage: 'tools'` 打开**（与 ⌘, 同路）；开关行是
  `[data-layout="settings-row"]` + 行内 `[role="switch"]`；收起 `global-settings-back`。
- POO-393 U1 起顶栏常驻（项目页签也有标签条），回首页一律用 `[data-testid="topbar-home-tab"]`（已退役的左上角 `project-home-button` 不再存在）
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

不起客户端：用例文件 33 条校验（含场景恰好引用一次、case_id 唯一）与阶段一致性、
轮次空闲判定（夹具读数序列）、会话日志解析（内联 JSONL 夹具：分组、工具序列、
技能先读后建的位置——技能读取标记在 160 字截断前判定）、技能发现块核对（列出/
bundled/readPath/不内联正文，含 Pi 转录的转义形态）、落盘脱敏与 0600、conclude 场景
映射（not_run / not_applicable_on_this_build / 正向证据组合判定，含「不该通过」的
负输入：关键字全不命中、开关未恢复、环境轮次码、home-scan 缺失等）、按钮归类
snippet 的求值（新旧两版文案）与轮次失败判定（本轮有产出不算失败）。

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

# 界面场景（先 launch.ts 起实例、login.ts 登录——浏览器授权登录：假服务由决策端点自动批准，真实地址缺省全自动，--manual 才等真人）：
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

# 界面场景（先 launch.ts 起实例、login.ts 登录——浏览器授权登录：假服务由决策端点自动批准，真实地址缺省全自动，--manual 才等真人）：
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

# journeys/apps-refactor-space.ts — 首页我的应用与空间阶段（POO-339）

POO-339 六个首页/空间场景（APPNAME-02/03/05/06/08/09）在真实客户端上的执行脚本与
判定。只引用上游卡的 `../cdp.ts`、`../launch.ts`、本目录 `apps-refactor-lib.ts`
（全部只读使用）与本阶段自己的 `apps-refactor-space-lib.ts`；不改任何产品代码。
红线：证据目录必须在仓库之外（`assertOutsideRepo`）；落盘统一过 `redactSecrets`、
文件 0600；CDP 求值表达式里不出现密码；真实模型轮次只在 setup 里发生（每实例 2 轮、
失败不重试，记 TURN_FAILED/TURN_TIMEOUT 如实入档）。
判定纪律：每阶段先落 `running` 占位再干活（异常留档）；结论只认与本次 setup 绑定的
结果（`generated_at ≥ setup.saved_at`、同 `repo_head`/`session_id`，旧遗留 → not_run）；
行定位 id 优先、歧义不点击；服务端 5xx/确定性拒绝与模型/鉴权故障记 `not_run` +
`env_blocked`（脱敏证据入档），不算产品 failed，也不得判 passed。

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
「保留目录、换包装入口与配置、原地拉起」路径。例外：`launch.ts stop --all --dry-run`
只读（列发现清单，不发信号），收尾核对用它；`stop --all` 不带 `--purge` 也只收进程
不删目录（POO-596）。备份目录（旧版数据）只读；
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
| `setup` | `--instance <N>`；`--instance-root <目录>`；`--evidence-dir <E>`（都必填）；`--project-id <编号>`（必填）；`--space-kind enterprise\|personal`（默认 enterprise，决定状态文件落 `<E>/space/setup/` 还是 `<E>/space/personal/`）；`--reuse`（可选，状态文件经校验有效才跳过生成） | **生成任何应用之前**先读一次目录快照写进 state（`directory_baseline`，企业空间目录共享——成员阶段泄漏断言的对照基线）→ 进项目 → 新建会话 → 两轮真实对话生成应用 A/B，两条消息各带本轮唯一后缀（run 标签派生 4 位，如「加法计算器 · k7f2」；仍是一次真实生成请求）→ 按 appId 圈定在 A 卡点「保存到本机」、B 卡点「保存到空间」（不发布）→ 回首页读一次，把本轮 B 的发布行 id（myapps 行 identity_key）、本机项 id（`gen-ui-app-<appId>`，产品规则派生）与 **A 的本机项实际名字**（首页 label，作卡片按钮排除的第二道约束）写进 state.json（后续阶段一律 id 优先定位；id 有记录但没命中 → not_run 不按名字点）。判定文字（轮次失败/402）读**聊天区**。模型轮次失败时读聊天区/会话日志/诊断日志，命中环境受阻信号记 `env_blocked`（附脱敏证据）。`--reuse` 会核实 `repo_head` 与实例一致、A/B 的 `index.html` 还在，不符就重新生成。写 `<E>/space/<setup|personal-setup>/{result.json,state.json}` + 截图 | 0 全过/reuse；1 有步骤未过或环境受阻（TURN_FAILED 命中环境信号时 status=`env_blocked`，如实带码退出 1）；2 用法 |
| `home` | `--instance`；`--instance-root`；`--evidence-dir`（必填）；`--state <路径>`（可选，默认 `<E>/space/setup/state.json`） | 先落 `running` 占位结果（异常中断也有档），再回首页读「我的应用/空间应用」分区（标题/副标题/计数/行与标记/「我的应用」分区旧说法扫描）→ 全部空间应用入口与页面标题 → A 的本机项（testid=`home-myapp-local-<id>` 统一换算；id 优先，歧义记 `LOCAL_ITEM_AMBIGUOUS`、**id 有记录但没命中记 `LOCAL_ITEM_ID_MISSED`**，都不点击）「打开」（R1 正向证据 = 点击前页签未激活、点击后 `[data-testid="topbar-tab"][data-app-id="gen-ui-app-<appId>"]` `data-active` 翻为 true + 本应用 webview 载体矩形由零/隐藏变非零 + guest 目标可附着；产品 openAppTabAtom 对已有页签只激活不新开，**不要求新 target**（是否出现新目标只作观察字段）；点击前已激活 → not_run，点击后未激活/载体不可见 → failed，页签/应用标识缺失或 guest 附着失败 → not_run）→「移除」（计数前后对照；确认框按「移除 <名>」标题核对才点）→ B 行（id 优先；id 有记录但没命中记 `SPACE_ROW_ID_MISSED` 不点击，只有 state 没记录 id 才允许同名唯一兜底，同名多行记 `SPACE_ROW_AMBIGUOUS` 不点击）「发布到本空间」（确认对话框 + 提示 + 徽标；B 起点已发布先撤回，**基线在先撤回之后重取**再对照；发布/撤回窗口内 diag.log 新增 myapps 5xx 或白名单 errorCode（或超时类抛错）→ 该步 `not_run` + `env_blocked` 附脱敏证据；**toast「无法发布」只是旁证，不单独构成环境证据**；目录对照 delta 的 not_run（读失败/缺基线）同样传导到步级）→「撤回发布」→ APPNAME-08：挪走 B 的 `index.html`（先落 `pending-restore.json`，装 SIGINT/SIGTERM 还原兜底）→ 强制 transcript 重挂 → 按 B 卡标题点「保存到空间」（容器须含 B 标题、不含 A 标题，分不清不点）→ 读内联失败文案 → 还原文件（还原事实入结果）。写 `<E>/space/home/result.json` + 截图 | 0 全过（环境受阻段不算硬失败，带 `env_blocked` 落盘）；1 有产品性步骤未过；2 用法 |
| `personal` | 同 home 的三个必填；`--project-id <编号>`（个人空间里它自己的项目）；`--personal-space-name`（默认 `我的空间`）；`--reuse`（同样经校验） | 切到个人空间（合成指针序列，键盘兜底仅在焦点条目 kind/name 匹配时回车）→ 首页读数（APPNAME-06 个人半边）→ 有项目就进项目探输入框网关：模型 402（POLO_INSUFFICIENT_CREDIT，输入框被「余额不足」横幅取代）或环境受阻信号 → setup 记 not_run 带环境原因；网关干净才跑两轮生成与保存。写 `<E>/space/personal/{result.json,state.json}` | 0（读数完成；setup 因环境 not_run 也算 0，result 里注明）；1 真失败；2 用法 |
| `member` | `--a-instance`；`--a-instance-root`（所有者）；`--b-instance`；`--b-instance-root`（成员）；`--evidence-dir`（必填）；`--state <路径>`（可选，默认所有者 setup 状态）；`--enterprise-space-name`（默认 `验收企业（POL-324）`） | 先落 `running` 占位，整段 try/catch（异常也写结果）。所有者侧确保 B 未发布、A 在本机（行/本机项均 id 优先、歧义与 id 未命中都不点击；缺就回会话免费重存）→ 成员侧切回企业空间（当前空间标签读不到/切不回都记 `SPACE_LABEL_UNVERIFIED`，目录读数不作判定证据）→ 发布前目录**稳定**快照（照录原始读数）→ 所有者发布 B（环境受阻只认 diag/超时，toast 仅旁证）→ 成员再读目录，两步判定由 `judgeMemberPhaseVerdicts` 用 **setup 生成应用之前的 `state.directory_baseline`** 组装：基线缺失 → 两步 not_run（`BASELINE_UNAVAILABLE`）；本轮「唯一」名在基线里已存在 → not_run（`BASELINE_PREMISE_BROKEN`）；**发布前泄漏（failed）优先于 after 缺失**，不被环境标记掩盖；发布生效面被服务端挡（带状态证据）时 after 失败降级 not_run → 收尾（B 已发布才撤回，行有歧义/id 未命中不动）。写 `<E>/space/member/result.json` + member-before/after 截图 | 0 保密半边过（发布被环境挡时发布生效面由 conclude-space 记 not_run）；1 泄漏或读数矛盾；2 用法 |
| `conclude-space` | `--evidence-dir <E>`（必填） | 读 `<E>/space/{setup,home,personal,member}/result.json` 与 `setup/state.json`、`personal/state.json`，先做**绑定校验**（每个阶段结果的 `generated_at ≥ setup.saved_at`、`repo_head`/`session_id` 与 setup 一致，否则该阶段按旧遗留文件处理 → 相关场景 not_run），再对 APPNAME-02/03/05/06/08/09 逐个给结论（判定在 lib 的 `judgeSpaceScenario`，纯函数、分段三态组合），绑定结果写进 conclusions.json 的 `bindings` 字段。写 `<E>/space/conclusions.json` | 0 写出；1/2 同上 |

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

| `setup` | `--instance <N>`；`--instance-root <目录>`；`--evidence-dir <E>`；`--project-id <编号>`（都必填）；`--reuse <会话id>`（可选，复用已有会话免重复计费，此时 apps 由 `--app-a/--app-b` 或上次 result.json 提供） | 进项目 → 新建会话 → 两条真实消息（加法计算器两输入框 + 摄氏转华氏换算器），等轮次、记 app id/标题/卡片按钮、载体目标（type+URL 尾段）；断言默认内嵌态（webview 在、无占位条、右栏无页签条）——APPTAB-10 前半段证据。写 `<E>/tabs/setup/result.json` + 截图 | 0 全过；1 未过/阻塞；2 用法 |
| `tabs` | 同上（读 `<E>/tabs/setup/result.json` 取会话与应用 id，可用 `--session/--app-a/--app-b` 覆盖） | 在 setup 的会话上依次取证：APPTAB-10（点「在右侧打开」→ 占位条+页签+右栏展开）→ APPTAB-01（页签标题=应用标题；再开 B 两页签并存；再点 A 卡片数量不变、当前切回 A）→ APPTAB-02（经载体目标给 A 打值、B 打值，开网页页签再切回，值都在）→ APPTAB-03（键盘开启 ⋯ 菜单断言恰四项按序；刷新清值；「回到对话中显示」页签关、卡片内嵌）→ APPTAB-04（菜单存 B 到本机、重开 A 存空间；把 B 的 index.html 挪走再点「保存到空间」试失败提示并还原；首页对应项只记录）→ APPTAB-07（发一条让 AI 处理一会儿的消息，处理中点页签 × → 原生确认框（System Events 读按钮并点「取消」）→ 页签保留 → 等本轮跑完）→ APPTAB-08（新会话右栏无会话 1 页签，切回页签在）。每场景写 `<E>/tabs/tabs/APPTAB-XX.json` + 截图，汇总写 `<E>/tabs/tabs/result.json`；单场景异常不阻塞后续场景 | 0 全过；1 有未过；2 用法 |
| `popout` | 同上 | 前置两个应用页签、A 当前；经载体目标给 A/B 打标记值；点「弹出为独立窗口」→ 附着 `browser-area.html` page 目标：断言窗口内页签 A/B、当前 A、`native-canvas-surface`；应用 A 目标截图；独立窗口内切 B 读值、切回 A 读值；⋯ 菜单表现照实记录（独立窗口缺遮挡上报、原生视图可能盖住下拉项——**已知，修复中**）；点「放回主窗口」→ 断言目标消失、主窗口两页签可来回切换。写 `<E>/tabs/popout/result.json` + 截图 | 0 全过；1 未过；2 用法 |
| `restore` | 同上；`--new-port <P>`（必填）；`--new-port-2 <P2>`（可选，APPTAB-06 第二次重启端口，默认 P+1）；`--collapsed`（可选：先收起右栏再重启） | APPTAB-05：两页签、当前 B，键盘把拖拽条调到明显不同值（记 `aria-valuenow`）→ 保留登录态重启（menuQuit → 原地拉起 → 更新 session.json）→ 重开同条会话：断言页签 A/B 恢复、当前 B、宽度差 ≤2 点、展开/收起状态一致（收起分支改为断言仍收起，展开后核对页签）。APPNAME-10：拖拽条无障碍名=「调整面板宽度」、右键增大左键减小。APPTAB-06：再干净退出 → **退出与拉起之间**删掉应用 B 的 `data/genui-apps/<id>/index.html`（改名留档）→ 重启重开会话：只恢复 A、无错误对话框/提示、A 能显示。重启后若回登录界面，自动调用现成 login.ts 重登录（凭据脚本自管，`relogin_required` 如实入档）。写 `<E>/tabs/restore/result.json` + 截图 | 0 全过；1 未过；2 用法 |
| `teardown-check` | 同上（**放在所有其它子命令之后跑，会改登录态**） | APPTAB-09：前置两页签（APPTAB-06 之后会自动把 B 的文件放回并重开 B 页签）→ 记载体目标清单 → 真实退出登录（账号菜单 `[data-testid="topbar-account"]` → 菜单项「退出登录」→ DOM 确认框 `topbar-logout-confirm` → `confirm-dialog-action`）→ 断言 `/genui-apps/` 载体目标清零、回到登录界面 → 用现成 login.ts 重登录 → 重开会话断言**没有**恢复应用页签、两张卡片内嵌 → 空间切换：读账号菜单找入口，找到也只留档不自动切（空间选择面的自动化路径未实现），没找到记 `not_run` 带菜单项清单。写 `<E>/tabs/teardown-check/result.json` + 截图 | 0 全过；1 未过；2 用法 |
| `conclude-tabs` | `--evidence-dir <E>`（必填） | 读五个阶段的 result.json，对 APPTAB-01/02/03/04/05/06/07/08/09/10/11 与 APPNAME-10 逐个给 `passed / failed / not_run / not_applicable_on_this_build`（判定规则在 tabs-lib 的 `judgeTabsScenario`：关键事实重算、各自否决；轮次环境失败传导为 not_run），写 `<E>/tabs/conclusions.json` | 0 写出；2 用法 |

## 用法示例

```sh
E=/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-339/20261212-integration
PID=prj_8004c9d9-bcf4-4c01-ba19-dfa85a7116ee   # 企业「验收项目」
PIDS=prj_ba49bc08-91ab-4197-8ef5-6b6929c0e15a  # 个人空间里的项目（如无则 personal 只出读数）

cd <客户端工作树>
bun apps/electron/e2e/live-admin/journeys/apps-refactor-space.ts setup  --instance 976 --instance-root /Users/wow/polo-acceptance-poo339-d --evidence-dir "$E" --project-id "$PID"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-space.ts home   --instance 976 --instance-root /Users/wow/polo-acceptance-poo339-d --evidence-dir "$E"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-space.ts personal --instance 975 --instance-root /Users/wow/polo-acceptance-poo339-p --evidence-dir "$E" --project-id "$PIDS"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-space.ts member --a-instance 976 --a-instance-root /Users/wow/polo-acceptance-poo339-d --b-instance 975 --b-instance-root /Users/wow/polo-acceptance-poo339-p --evidence-dir "$E"
bun apps/electron/e2e/live-admin/journeys/apps-refactor-space.ts conclude-space --evidence-dir "$E"
```

## 证据布局

```
<E>/space/setup/result.json            setup 逐步结果（含 state.json 摘要；模型轮次失败时
                                       带 env_blocked/env_signals/env_evidence）
<E>/space/setup/state.json             会话 id、A/B 的 appId/标题/保存后按钮、
                                       app_a.local_item_id（gen-ui-app-<appId>）、
                                       app_b.myapps_row_id / myapps_row_name（本轮发布行）
<E>/space/setup/*.png                  project-entered / app-*-card / saved-* 等
<E>/space/home/result.json             分区读数、forbidden_scan（限「我的应用」分区的旧说法
                                       扫描：read_ok/section_present/matches）、
                                       local_item_of_a（matched_by）、
                                       local_open（三态：passed/not_run/code/observed/
                                       target_id/tab_active）、
                                       local_remove（含 confirm_clicked/confirm_title_mismatch、
                                       计数前后）、
                                       directory_baseline / directory_after_publish /
                                       directory_after_withdraw（基线差值对照）、
                                       publish/withdraw（passed/not_run/env_blocked/
                                       env_evidence/delta）、
                                       save_failure（内联文案归类 + restore 事实）、
                                       reading_end、setup_saved_at（绑定校验用）
<E>/space/home/*.png                   home / all-apps / local-open(-webview) /
                                       remove-confirm / removed / publish-confirm /
                                       published / save-failure
<E>/space/personal/result.json         空间切换、个人读数、composer_gate（横幅原文）、
                                       personal_projects 清单；setup not_run 带环境原因
                                       （402 / composer 横幅 / env_blocked 三类）
<E>/space/member/result.json           所有者准备（owner_row_id + matched_by）、
                                       member_space_label_ok（空间标签证实）、
                                       member_baseline（稳定快照 + read_ok）、
                                       before_publish / after_publish（三态判定 + code）、
                                       owner_publish（含 service_error/env_blocked/
                                       env_evidence）、收尾撤回；repo_head/setup_saved_at/
                                       session_id（绑定校验用）
<E>/space/conclusions.json             六个场景逐一的 passed/failed/not_run/
                                       not_applicable_on_this_build + 观察与证据路径；
                                       bindings（home/personal/member 与 setup 的绑定
                                       校验结果，绑定失败 → 相关场景 not_run）
```

## 判定规则（conclude-space，全部拆段组合：任一 failed → failed；否则任一 not_run → not_run）

- **绑定先于一切**：home/personal/member 任一阶段结果与本次 setup 绑定失败（generated_at
  早于 saved_at、repo_head/session_id 不一致）→ 相关场景（02/03/05/08/09，含本应 failed 的）
  一律 not_run，按旧轮次/旧构建遗留处理；个人副标题判读不受影响。

- **APPNAME-02**：标题=「我的应用」、计数徽标=本机+空间、两行标记（`badge_local`/`badge_saved`）
  与 setup 事实一致——标记按 id 绑定本轮 A/B（本机项 `home-myapp-local-gen-ui-app-<appId>`、
  空间行 `data-identity-key=myapps_row_id`）；setup 事实缺失 → 标记段 not_run；同名歧义 →
  not_run；本轮行找不到 → failed。
- **APPNAME-03**：目录标题=「空间应用」、全部空间应用入口与页面标题（入口缺失 → not_applicable）、
  旧说法扫描**只扫「我的应用」分区**（分区不在 → not_applicable；扫描读失败 → not_run）。
- **APPNAME-05**：四段独立三态——本机打开（R1：页签激活翻转 + 载体非零 + guest 健康；
  点击前已激活 → not_run，点击后未激活/载体不可见 → failed）、本机移除（计数减一）、
  发布入目录、撤回出目录（都按发布前目录基线差值对照，读失败/缺基线 not_run 且传导到步级）。
  环境受阻**只认带状态的证据**：diag 命中（status ≥ 500 或白名单 errorCode，含 402/credit
  类）、传输类抛错（CDP 连接类）、或「等待超时 + diag 命中」→ not_run（`env_blocked`，附脱敏
  证据，且只在动作未过时附加）；等待超时无 diag → 证据不足 not_run（不贴环境标签）；
  **toast「无法发布」只是旁证**，没有带状态证据时按产品 failed；其余失败照 failed。
  「我的应用」分区 present/loading/error 任一异常 → 场景判 not_run 不判 failed。
- **APPNAME-06**：三段——企业（副标题 + 行上发布入口）/ 个人副标题 / 个人无发布入口。
  个人副标题段不依赖 setup、不被绑定校验门控压住（副标题错 → failed）；绑定失败只门控
  「个人无发布入口」段。个人空间 0 行（如 402 环境）→ 该段 not_run 并注明原因（写明实际
  缺失的文件，如 `personal/state.json` 未生成），**不再按空态 vacuous 通过**；分区
  present/loading/error 异常 → 对应段 not_run。
- **APPNAME-08**：新文案命中且无旧文案 → passed；没触发或失败文案没读到 → not_run；
  `index.html` 没还原成功 → not_run（实例残留被挪走的文件，先按 pending-restore 修复再复跑）。
- **APPNAME-09**：两步目录判定（读失败/基线缺失/应用名缺失 → not_run），基线来自 setup
  生成应用之前的 `state.directory_baseline`（本轮应用名带唯一后缀，基线非 0 即唯一名前提
  被破坏 → not_run）。**发布前泄漏是产品性失败 → failed，且优先于 after 缺失**（缺 after
  不把已发生的泄漏降级），不被发布侧环境受阻掩盖；发布生效面被服务端挡（带状态证据）时
  after 的失败降级 not_run，toast 旁证不降级。

## 副作用与红线

- **真实模型轮次只在 setup**（每实例 2 轮，`--reuse` 可整段跳过）；home/personal/member
  的所有动作（打开/移除/发布/撤回/重存到本机）都不消耗模型轮次。
- `member` 与 `home` 会改动所有者空间的行状态（发布/撤回/移除/重存），收尾尽量恢复
  「B 未发布」的起点；个人空间在 402 环境下只读。
- APPNAME-08 会把 B 的 `index.html` 临时改名并在 `finally` 里还原；挪之前先落
  `pending-restore.json`（Ctrl-C/杀进程后下一次运行或收尾逻辑按记录还原），还原成功才删；
  SIGINT/SIGTERM 期间装了同步还原兜底。原位被产品重建时备份会被清掉（note=
  `target_rebuilt_backup_removed`），不再静默 false。
- 行定位一律 id 优先；**id 有记录但没命中 → not_run，绝不按名字点另一行**；只有 state 没记录
  id（旧行 id 为 null）才允许同名唯一兜底；同名多行记 `SPACE_ROW_AMBIGUOUS` → not_run 不点击
  （打错行比不验证更糟）。
- CDP 求值表达式里不出现密码；本旅程不接触凭据；不读 `~/.polo-acceptance/accounts.json`。

## 错误码

| 码 | 含义 | 阻塞类 |
|---|---|---|
| `SETUP_STATE_MISSING` | home/member 找不到或读不懂 setup 状态文件 | 是（环境） |
| `TURN_FAILED` / `TURN_TIMEOUT` | setup 的真实模型轮次没有正常产出 / 5 分钟未空闲；命中环境受阻信号时结果 status=`env_blocked`、带 `env_blocked/env_signals/env_evidence` | 否（环境类，如实带码） |
| `APP_CARD_NOT_FOUND` / `APP_B_NOT_DISTINCT` / `APP_A_NOT_FOUND` | 应用卡片没等到 / B 不独立 / A 没生成 | 否 |
| `SAVE_DEVICE_BUTTON_NOT_FOUND` / `SAVE_SPACE_BUTTON_NOT_FOUND` | 卡片保存按钮没点到 | 否 |
| `LOCAL_ITEM_NOT_FOUND` | 「我的应用」里没有 A 的本机项（可能上一轮已移除） | 否 |
| `LOCAL_ITEM_AMBIGUOUS` | 同名本机项多行且 state 没记录 id：不猜行，打开/移除记 not_run | 否（歧义不判） |
| `SPACE_ROW_NOT_FOUND` | 「我的应用」里没有 B 的空间保存行 | 否 |
| `SPACE_ROW_AMBIGUOUS` | 同名空间行多行且 state 没记录 id：不猜行，发布/撤回/收尾记 not_run，不点击 | 否（歧义不判） |
| `LOCAL_ITEM_ID_MISSED` / `SPACE_ROW_ID_MISSED` | 本轮记录的本机项 id / 行 id 没命中：**不按名字点另一行**，对应动作记 not_run | 否（绑定断掉不猜） |
| `LOCAL_OPEN_ALREADY_ACTIVE` / `LOCAL_OPEN_GUEST_UNHEALTHY` / `LOCAL_OPEN_BASELINE_UNAVAILABLE` | 点「打开」前页签已是激活态（无可观察效果）/ guest 目标附着失败 / 点击前基线拿不到（旧字段）——打开证据不成立 → not_run | 否（证据不足） |
| `LOCAL_OPEN_NO_NEW_TARGET` | （旧字段）曾把「新 webview 目标」当硬性判据——产品对已有页签只激活不新开，已改为激活翻转证据；新结果不再产生此码 | 否 |
| `LOCAL_OPEN_CARRIER_NOT_VISIBLE` / `TAB_NOT_ACTIVE` | 页签激活了但载体矩形仍为零/找不到 webview / 点击后页签仍未激活——产品问题 → failed | 否 |
| `STEP_TIMEOUT_EVIDENCE_INSUFFICIENT` | 步骤等待超时但窗口内无 diag 命中：按证据不足 not_run，不贴环境标签（R4） | 否（证据不足） |
| `TOPBAR_TAB_MARKERS_MISSING` / `TOPBAR_TAB_APP_ID_MISSING` / `TAB_ID_NOT_FOUND` / `TAB_NOT_ACTIVE` | 页签激活证据：页面没有 topbar-tab（构建不带页签标识）/ 有页签但都没有 data-app-id（构建不带页签应用标识）/ 没有本应用的 data-app-id / 页签在但未激活 | 前三个否（证据不足）；`TAB_NOT_ACTIVE` 是产品问题 |
| `SPACE_LABEL_UNVERIFIED` | 成员当前空间标签读不到或切不回企业空间：目录读数不作判定证据 | 否（证据不足） |
| `DIRECTORY_READ_FAILED` / `BASELINE_UNAVAILABLE` / `BASELINE_PREMISE_BROKEN` / `NAME_MISSING` / `AFTER_READ_MISSING` | 目录分区读失败 / setup 没记录生成前目录基线 / 本轮「唯一」名在基线里已存在 / 应用名缺失 / 发布后目录没读到——对应目录判定记 not_run（不再空态放过） | 否（证据不足） |
| `PUBLISH_ENV_BLOCKED` / `WITHDRAW_ENV_BLOCKED` / `STEP_ERROR` | 发布/撤回步有带状态环境证据（diag 5xx/白名单 errorCode/超时抛错）→ not_run；非超时类步骤抛错 → 产品失败 | 前两个是（环境） |
| `ENV_SERVICE_FAILED` | 模型/鉴权/管理服务故障（三类信号：聊天区类型化报错、会话日志合成/错误标记、diag.log 新增 admin_request_failed）→ env_blocked | 是（环境） |
| `PUBLISH_FAILED_WITHDRAW_SKIPPED` | 发布失败（产品或环境），撤回入口不存在，撤回步跳过（not_run；提示原文在 publish.toast） | 否 |
| `ENV_CREDIT_402` | 个人空间模型 402（POLO_INSUFFICIENT_CREDIT），输入框被「余额不足」横幅取代——setup 记 not_run | 是（环境） |
| `PROJECT_NOT_IN_PERSONAL_SPACE` | 个人空间没有指定项目（personal 只出读数） | 否 |

## 实测的 DOM 与行为事实（cand-341 构建 dev@38195a1fa，2026-12-12，后续任务直接引用）

- **首页分区**：目录分区标题 `[data-testid="home-directory-title"]` 的文字是「首页」
  （不是「空间应用」——「空间应用」在 `[data-testid="home-apps-title"]`，两者别混）。
  「我的应用」分区 `home-my-apps` / `home-my-apps-title` / 计数徽标 `home-my-apps-count`
  （= 本机行 + 空间行，实测 3=1+2）。副标题：企业「你在对话里做出来的应用，发布后空间成员
  可见。」；个人（我的空间）「你在对话里做出来的应用。」——两者都实测核对。
- **本机项**：`home-myapp-local-<id>`（id 形如 `gen-ui-app-<genuiAppId>`，产品规则
  GenUiAppPinBridge 派生，setup 直接写进 state.json 不用读 DOM），行内文字含
  「仅本机」；操作 `home-myapp-local-open-<id>`（打开）、`home-myapp-local-remove-<id>`
  （移除）。**点「移除」没有确认对话框**（`confirm_shown=false` 实测；源码
  HomePage.removeApp 直接删，通用 confirm-dialog 只服务别的入口）——若页面上出现
  confirm-dialog，只核对标题为「移除 <本项名>」才点，别的对话框（如发布确认）一律不点
  （`confirm_title_mismatch` 如实落盘）。「打开」会开 webapp 页签，webview 目标 URL 是
  `file://…/genui-apps/<appId>/index.html?poloCard=…`。
- **空间保存行**：`home-myapp-card` 带 `data-identity-key="<myApps行id>"`——**行操作
  testid 用的是 myapps 行 id，不是会话里的 genui appId**（两者不同，实测教训）。
  setup 保存成功后回首页读一次把本轮 B 的行 id 记进 state.json；后续阶段一律 id 优先——
  **id 有记录但没命中 = `SPACE_ROW_ID_MISSED` → not_run 不点击（绝不按名字点另一行）**；
  只有 state 没记录 id 才允许同名唯一兜底，同名多行 = `SPACE_ROW_AMBIGUOUS` → not_run
  （历史同名已发布行真实存在过，曾靠硬编码 UUID 排除——已去掉）。
  徽标 `home-myapp-badge-saved-<id>`（已保存到空间）与 `home-myapp-badge-<id>`
  （已发布/未发布）；按钮 `home-myapp-publish-<id>`（发布到本空间，仅企业且未发布）、
  `home-myapp-withdraw-<id>`（撤回发布，仅已发布行有）、`home-myapp-delete-<id>`（删除）、
  `home-myapp-open-<id>`（打开）。发布/删除有专用确认对话框
  （`home-myapp-publish-confirm-title/action`、`home-myapp-delete-confirm-title/action`）。
  成功提示走 sonner toast（`[data-sonner-toast]`）：「「<名>」已发布到本空间的应用目录。」/
  「「<名>」已撤回发布，回到「我的应用」。」。
- **目录对照**：发布/撤回前后都用稳定读（`readDirectoryStable`，读数连续两次一致且分区标题
  在才算读到）。home 的发布基线在「B 起点已发布的先撤回」**之后**重取；member 的泄漏断言
  基线来自 **setup 生成任何应用之前的 `state.directory_baseline`**（生成消息带本轮唯一
  后缀保证唯一名前提；基线里已有同名行 → not_run `BASELINE_PREMISE_BROKEN`）——同名
  历史行让「按名字在不在」双向失真（入目录恒真、出目录恒假），读失败返回空数组曾让撤回后
  空态误判通过、发布前读数自比基线曾让泄漏恒通过，都以基线差值 + `read_ok` 修掉。
- **预发后端「发布到本空间」是确定性故障**（2026-12-12 查明：数据库检查约束不允许代码写入
  的 `member_publish`；diag.log 里 `POST …/my-apps/:id/publish status=500
  errorCode=myapps_service_unavailable` 每轮复现）——发布/撤回半边遇服务端 5xx 或 toast
  「无法发布」**单独出现只作旁证**（不翻 not_run，按产品 failed 入档）；要翻 not_run 必须有
  带状态证据（diag status ≥ 500 或白名单 errorCode，或超时类抛错）+ `env_blocked`（附脱敏
  `env_evidence`），**不算产品 failed**；修好前 APPNAME-05 的发布/撤回半边每轮都应是
  not_run（diag 里每轮都有 500）。
- **空间目录**：分区标题 `home-apps-title`=「空间应用」，行是 `home-directory-app`
  （应用名在 h3）。**首页没有「全部空间应用」入口**（两个实例一致；源码 AllAppsView
  无渲染方）——APPNAME-03 的入口/页面标题半边按 `not_applicable_on_this_build` 记。
- **APPNAME-08 失败文案**：挪走 `index.html` 后在 B 卡点「保存到空间」，约 1 秒后卡片
  头部下方出现内联错误条（`div.text-destructive…`）=「无法将此应用打包保存。」——新文案，
  无旧文案（「固定失败」「保存到我的应用失败」已不在文案表）。无 toast。
- **空间切换**：账号菜单 `[data-testid="topbar-account"]` → 「切换空间」
  `[data-testid="product-space-switcher"]` → 条目 `[data-testid="product-space-item"]`
  （`data-space-kind`/`data-space-name`/`data-active`）。**CDP 真实鼠标点条目只会收起
  子菜单、不触发 select**；要用页内合成指针序列（pointermove → pointerdown(buttons:1) →
  mousedown → pointerup(buttons:0) → mouseup → click()，账号按钮是开关语义——先查条目
  在不在再按）。键盘兜底也可行：菜单内 ArrowDown 走到「切换空间」→ ArrowRight 开子菜单 →
  ArrowDown 按 data-space-* 找条目 → Enter——**只在焦点条目的 kind/name 与目标匹配时才
  回车**，没匹配到就不按（无条件回车会把错误空间切上）。当前空间标签是
  `[data-testid="product-space-current-label"]`；账号在多个企业空间时按全名选条目。
- **顶栏页签**：应用卡片「保存到本机」会把应用作为 webapp 页签打开并**切过去**（对话盘面
  留在隐藏 DOM：按钮读得到但矩形为零、点不了）——保存动作后要点回项目页签。
  dev@f12b7cec4 起每个普通页签固定是 `[data-testid="topbar-tab"]`，带 `data-tab-id`、
  `data-tab-type`、`data-active`（"true"/"false"）；dev@014c1e1a6 起还有 `data-app-id`。
  **认「本机应用以顶层页签打开并成为当前页签」一律用
  `[data-testid="topbar-tab"][data-app-id="gen-ui-app-<appId>"][data-active="true"]`，
  不要用 `data-tab-id`**——本机应用页签的 `data-tab-id` 是随机的 `webapp-<uuid>`（实跑
  踩过：按 data-tab-id 认永远不命中，把成功记成未通过）；空间保存行打开的页签 `data-tab-id`
  前缀 `product-space-app-`、`data-app-id` 是旅程拿不到的产物实例 id。页签读数与「打开」
  激活证据都按 data-app-id；一个 topbar-tab 都读不到 → not_run「构建不带页签标识」，
  有页签但都没有 data-app-id → not_run「构建不带页签应用标识」。旧构建兜底走 `app-topbar`
  里的 `group/tab` 容器类名（`client-material-card` + `shadow-minimal` 双信号才算活跃，
  单类名很脆）。
- **会话卡片按钮**：无 testid，按文字找；**同一会话两张卡都有「保存到本机/保存到空间」
  文字，全文找第一个命中会点错卡**——按 appId（webview src）圈定；文件挪走后卡片 webview
  加载失败不渲染，改为按卡片头部标题元素（span/h3 精确等于应用名）向上锚定容器，且要求
  **容器含本卡标题、不含另一张卡的标题**——分不清两张卡就不点（M6）。
  **卡片按钮状态是粘性组件态**（transcript 不重挂就不复位；保存到空间无桥镜像、保存到
  本机有）——点之前先开一条空会话再回原会话强制重挂，一切以首页列表为服务端事实。
- **聊天区与滚动区**：文档里第一个 `[data-radix-scroll-area-viewport]` 是**左侧栏会话列表**
  （含 `[data-testid="session-row"]`），把它当聊天区/主读数区是错的；聊天消息区满足
  `[data-focus-zone="chat"] [data-radix-scroll-area-viewport]`（祖先链
  `div[data-testid="main-content-panel"] > … > div[data-focus-zone="chat"] > …`），设置页的
  在 `[data-global-settings-surface]` 里。读聊天区要求恰好 1 个可见匹配且不含 session-row
  后代，否则按读数失败处理（`probeChatArea`，真实 DOM 顺序有单测钉住）。
- **环境受阻三类信号**（模型/鉴权/管理服务故障，命中记 `env_blocked` + 脱敏
  `env_evidence`，不得记 failed，更不得判 passed）：① 聊天区类型化报错文字（
  `No connection slug available`、`Token expired, refreshing session…`、
  `Authentication Failed`、`Unable to authenticate. Your API key may be invalid or
  expired.`、`Not logged in`、按钮「显示技术详情」）；② 会话日志 `*.jsonl` 里
  `type:"assistant"` 且 `message.model === "<synthetic>"` 和/或顶层 `isApiErrorMessage
  === true`；③ `<instance_dir>/config/logs/diag.log` 在步骤窗口内新增
  `admin_request_failed`（status ≥ 500 或会话/鉴权/服务类 errorCode）。
  该分类只在本阶段文件实现（apps-refactor-lib 的同类逻辑由另一任务维护，合并时去重）。
- **首页滚动位置会保留**：进项目前先把目标项目卡 scrollIntoView（卡片可能在视口上方，
  elementFromPoint 会判不可点）；首页行按钮同理（先滚动再点）。
- **隐藏窗口**：实例窗口可能被最小化/隐藏（visibilityState=hidden，启动 splash 盖住全部，
  点击与截图都做不了）；对进程做 macOS 前置（osascript System Events frontmost by pid）
  后 splash 自动解开。lib 只在读到 hidden 时才前置。
- **个人空间 402**：个人账号在「我的空间」模型调用返回 `402 POLO_INSUFFICIENT_CREDIT`；
  一期表现是输入框被「计费错误/余额不足，请充值后重试。/余额不足，充值后可继续发送」
  横幅取代（enterProject 等 composer 会超时——先读横幅定性），二期表现为消息发出后
  无任何产出（客户端日志有 402 原文）。setup 据此记 not_run（环境）。
- **本机项移除后偶发「复活」**：有一轮 reading_end 显示移除后的本机项重新出现（疑似
  移除持久化与卡片状态广播的竞态）；最终轮未复现，出现时以 `reading_end` 如实留档。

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
  「新建标签页」「弹出为独立窗口」「收起右侧栏」（独立窗口为「放回主窗口」）。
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
  窗口根 `[data-testid="browser-area-window"]`，放回主窗口按钮
  `[data-testid="browser-area-return-to-sidebar"]`（aria-label「放回主窗口」，在页签条
  〔第一行〕行尾）。独立窗口是自己的 React 根，页签/地址行与主窗口同一份 mirror。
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
- POO-393 U1 起顶栏常驻（POO-249 免顶栏设计连同左上角「返回首页」一并退役）：首页记录、
  退出登录、空间切换记录直接读顶栏（`ensureTopbarForAccountMenu` 只剩就绪等待；
  免顶栏时代的 `planHomeNavigation` 分流函数已删）。
- restore 与 teardown-check 会重启实例 / 改登录态：restore 用保留实例目录的重启
  （menuQuit → 原地拉起，session.json 更新）；teardown-check 之后实例应仍处于
  登录态。重启后若回登录界面，先 login.ts 再继续断言（`relogin_required` 入档）。
- osascript System Events 用于：主窗口前置、原生确认框读数与取消。都按
  session.json 里的 pid 定位本实例进程，不碰其它实例。

## 测试

```sh
bun test apps/electron/e2e/live-admin/journeys/apps-refactor-space.test.ts
```

不起客户端（103 例）：计数徽标不变式、旧说法扫描（画布/Apps 带上下文）、副标题与发布入口
三态判定（含个人 0 行 not_run——不再空态 vacuous 通过）、保存失败文案归类（新文案/旧文案/
空文本）、成员两步判定（接线组装 judgeMemberPhaseVerdicts 用 setup 基线：基线缺失/唯一名
前提破坏 not_run；纯步判定三态：读失败/名字缺失 not_run，基线差值对照与同名
历史行）、目录基线差值判定（发布/撤回两向 + 读失败 not_run）、行 id 解析（id 优先、同名
唯一兜底、歧义不点击）、阶段绑定校验（generated_at/repo_head/session_id）、段状态组合与
单步投影、空间条目选择器在 Node 侧构造（全角括号、引号转义——回归 Node 侧误用
CSS.escape 的 ReferenceError）、键盘兜底回车门控、移除确认框标题门控、app id 记号校验
（`..`/`/` 拒绝）、「打开」三态证据（新 target + 页签激活 + 构建不带页签标识）、
index.html 挪走/还原/pending-restore（含 Ctrl-C 遗留修复与原位被重建，临时目录）、
conclude-space 六场景映射（全过/标记绑定/绑定失败先于一切段判定/扫描分区/服务端受阻
not_run/泄漏不被掩盖且优先于 after 缺失/402 原因到结论/分区 loading not_run）、聊天区/
页签/卡片按钮三个页内探针（按真实 DOM 顺序造假 DOM：第一个滚动区是侧栏会话列表；页签
按 data-app-id 认本机应用）、环境受阻信号分类（聊天文字/diag.log 白名单/会话 jsonl 时间窗，
临时目录）、发布/撤回步组装（buildSpaceRowStep：toast 仅旁证、delta 传导、超时环境化）、
本机项 id 换算（localItemTestId，新 setup 形状 + 真实 home 读数命中）、generated_at 落盘
刷新（personal 内联 setup 时间关系）、排除标题为空的结构化判歧义、--reuse 校验与结果落盘
建目录（临时目录）。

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

bun test apps/electron/e2e/live-admin/journeys/apps-refactor-tabs.test.ts
```

不起客户端：tabId 解析/构造、应用载体目标挑选（优先 canvas 形态）、⋯ 菜单四项判定
（数量/顺序/独立窗口单项）、面板宽度容差与键盘方向（三读数 W0→左键 W1→右键 W2
各自对基线：左键减小 = W1 < W0、右键增大 = W2 > W1，含左键被忽略/反向负例）、
「保存到本机」成功证据（`pinnedAppId` / `judgeSaveDevice`：应用页签为当前页签才算
证据，页签存在但不在前台不算）、「保存到空间」同一规则（`judgeSaveSpace`，失败文案
负例）、提示做差（`freshToasts`）、顶层页签
按 id 选择器（`topTabSelectorById`）、主窗口正向识别（cdp.ts 的 `pickMainWindowTarget`：
「Polo AI」优先、无标题页只在无别的选择时兜底）、卡片容器/直点兜底表达式契约
（`cardContainerFinderJs` / `directCardClickExpression`：过滤 disabled 与零矩形）、
conclude-tabs 12 个场景的
passed / failed / not_run 分路径（含生成轮 Service Error 传导、退出登录未完成、
独立窗口缺失、步骤 passed 但半边无证据、APPNAME-10 三读数重算）。eslint 说明：仓库 eslint 配置只覆盖 `apps/electron/src/**`，
`e2e/live-admin`（含既有 journey 文件）都不在配置范围内，本阶段新文件与既有文件
一致地不被 eslint 覆盖，静态检查以 `tsc --noEmit` 为准。
