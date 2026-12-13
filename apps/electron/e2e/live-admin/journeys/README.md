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
| `home-scan` | `--instance`；`--instance-root`；`--evidence-dir <E>`（必填）；`--label`（可选） | 只读：回首页（项目页签先点 `project-home-button`）截图，记录应用分区标题（`home-apps-title`，实测「空间应用」；`home-directory-title` 是页面 h1「首页」）、「我的应用」标题/副标题/计数/卡片数与 `document.body.innerText` 里「画布」出现事实；再进 设置→工具页 截图记录同一事实（读失败记 `settings_tools: null` + `read_error`，conclude 按 not_run 处理，不再当成「没出现」）。写 `<E>/home-scan/result.json` | 0 写出；1/2 同上 |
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

# 先用 ../launch.ts 起实例、../login.ts 登录（隔离实例与登录是上游脚本，见其文件头）：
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
- 用户消息气泡：带 `[data-testid^="pc-share-message-<消息id>"]` 的分享入口，气泡容器
  类名含 `group/msg`；助手气泡没有 test id（轮次容器 = 用户气泡外两层）。
- 界面卡片（render_ui 的 action-buttons）：按钮无 test id，按文字找（**包含匹配**——
  实测模型会给按钮加 emoji 前缀，如「📝 写周报」，精确相等会漏）；卡片容器是
  `div.rounded-[8px].overflow-hidden.border`，外层块无 `data-gen-ui` 属性。
  **`[data-gen-ui]`、`[data-genui-card]`、`[data-render-ui]` 三个属性在产品源码里都不
  存在**（2026-12-12 核对）——卡片的 DOM 读数用容器类签名
  （`rounded-[8px]` + `overflow-hidden` + `border` 且含按钮，readThread 的 `genuiCards`）；
  按钮文字归类统一走 `buttonClassifySnippet()`（lib 纯函数，注入 readThread 与
  readAppCardSummaries，单测直接求值——曾因 patterns 数组多包一层方括号把 5 个正则
  拼成一个逗号连接的正则、`label_match` 全 null，见 git 历史）。
- 应用卡片：webview `src` 为 `file://…/genui-apps/<appId>/index.html?…&poloSession=<id>`；
  卡片头部按钮（在右侧打开/保存到本机/保存到空间）与 webview 共用同一个
  `rounded-[8px] overflow-hidden border bg-muted/10` 容器（webview 的直接父级）；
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
