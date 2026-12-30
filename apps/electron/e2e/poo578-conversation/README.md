# POO-578 conversation journey — 连接器飞书对话主流程（真实客户端，假 CLI）

真实 Electron harness 驱动**真实链路**：宿主页挂生产 renderer 栈（生产
`TabShell`，连接器页签经生产入口 `openAppTabAtom` 委派打开），orchestrator
在真实 `WsRpcServer` 上跑**生产 `registerConnectorHandlers`** + **真实
`MessagingGateway`** + **真实前台**（`createFrontDeskCoordinator` + 真实
`createFrontDeskStateStore`，状态落在 `front-desk-state.json`）+ 生产
`configureFeishuChannelOrchestrator`（U5 消费者 / U4 BridgedAdapter / 欢迎语）。
出站断言面 = 真实 lark `BridgedAdapter.sendText`（harness spy 包一层记录，
原始 delegate 原样执行）+ 假 CLI 的 `im +messages-send` 调用日志（端到端
证据）。零 HTTP：本 journey 不需要 admin stub。

唯一的替身是**假 lark-cli**（`fixtures/lark-cli`）与**假 pi 回合**：

- **假 lark-cli**：经飞书驱动的**受守卫测试接缝 `POLO_TEST_LARK_CLI`** 注入
  （打包产物强制随包路径）。身份三段式与 poo486 夹具同形
  （`config init --new` 故意给非白名单 URL；`auth status --json` 按
  `POO578_LARK_STATE` 状态文件答 waiting/connected，connected 态带
  `open_id=ou_owner_test`）。消息通道：`event consume --dry-run` 按模式文件
  答 ok/deny/error；**长跑 `event consume` 每次启动都会 spawn 一个真实的
  `__bus_daemon` 子进程**（事件总线守护进程的替身，C1 的 kill 目标），消费
  循环守护轮询：守护进程一死消费进程即退出 1（transient）——生产重启路径
  随之重生新 consumer + 新守护进程；spool 游标**持久化**（重启不重投）。
  `event stop` 按 HOME 里的 pidfile 杀守护进程（防孤儿）。
- **假 pi 回合**：harness 会话替身把会话持久化在生产的
  `{workspace}/project-sessions/{projectId}/sessions/{id}/session.jsonl`
  布局；`sendMessage` 落 user 行后，延迟 150ms 追加 assistant 行并经
  `gateway.onSessionEvent`（生产事件入口）发真实 `text_complete` +
  `complete` 事件——真实网关随即按投递路由扇出回复。**零模型调用**。

前台分层（零模型纪律）：

- **规则层 / 状态层**（生产代码，全程真实）：B1 挂起问句回数字、B3 回项目
  名、B4 第一条的「继续刚才那个」focus 直路由、C2 问句失效，全部走
  `routeMessage` 的 pendingAsk / 手势分支；pendingAsk 经真实状态库种子并从
  `front-desk-state.json` 断言。
- **judge 层**：生产规则层只匹配裸手势——「换个话题 + 内容」这类自由文本
  必进 judge。judge 的 `complete` 端口是 harness **脚本化假 verdict**（场景
  预先入队；未脚本的调用直接抛错——绝不允许依赖真实模型）。B2、B4 第二
  条、C2 的续聊 verdict、C3 新建 verdict、C1 的续聊 verdict 共 5 次假
  judge 调用，收尾断言调用数恰为 5。

## Run

从仓库根：

```sh
bun apps/electron/e2e/poo578-conversation/run.mjs
```

- 退出码 0 = 全部检查通过（单 phase `POO578_PHASE=main`）。
- 构建目录 `$POO578_BUILD_DIR`（默认 `/tmp/poo578-conversation/build`）；证据
  `$POO578_EVIDENCE_DIR`（默认 `/tmp/poo578-conversation/evidence`）：
  `results.json`、各场景 PNG、假 CLI 调用日志快照、bus 守护进程日志。
- 端口：每轮 `listen(0)` 现取一个（仅 WsRpcServer）。两实例不得并发。
- 隔离：`POLO_AI_CONFIG_DIR`/`POLO_AI_SHARED_CREDENTIALS_DIR` 指 build 目录；
  每轮清空 profile + connectors + workspaces + spool + CLI 日志 + bus 日志
  从干净状态起跑（场景间彼此独立可重跑 = 每轮全序列独立）。

## 场景 → 生产路径

| # | 驱动 | 断言（results.json 具名检查） |
|---|---|---|
| connect | 点飞书卡「+」（假 CLI waiting 态）翻绿 | 卡 connecting→connected；存储行 connected+owner(ou_owner_test)+messaging ready；消费通道拉起（consume-start）；lark BridgedAdapter 注册进真实网关并 connected；翻绿瞬间欢迎语已发；channel deps 携带 `routeWithFrontDesk` |
| B1 | 种子 pendingAsk（原话「帮我看看这个」）→ 注入「2」 | 新会话第一条 user 消息=原话（读 project-sessions/<项目>/sessions/<id>/session.jsonl）；pendingAsk 清除；出站回复经真实 adapter 送达 ou_owner_test + CLI 日志证据 |
| B2 | 注入「换个话题，给我讲个冷笑话」（judge 假 verdict=new） | 新建第二个部署上线会话（id ≠ B1 的）；整句原话入会话；出站送达 |
| B3 | 种子 pendingAsk → 注入「默认项目」 | 落进「默认项目」项目的新会话；原话入会话；pendingAsk 清除；出站送达 |
| B4 | 连注两条：「继续刚才那个」（focus 直路由）→「换个话题，再帮我算一下报销」（新建） | focus 会话收下手势原话并出站；新会话建好、整句原话入会话并出站；并行期投递路由互不串（deliveryRoutesFor：新会话在册、focus 会话已清、两条回复各恰好一次） |
| C2 | 种子 pendingAsk → 注入普通句子（非数字非项目名） | pendingAsk 被清除（B2 失效语义）且无残留键；消息正常续聊路由（无新会话）；出站送达 |
| C3 | 会话回合 settled（路由清零）后再发 complete | 出站收到固定引导句「这条回复还没落到具体会话。…」（真实出站链 + CLI 日志）；同会话再发 complete 不重发（每会话仅一次） |
| C1 | kill -9 假 CLI 的 event 守护进程（真实进程级） | 10 秒内新 consumer + 新守护进程重生（consume-start 计数 + bus 日志新 pid + pgrep + consume-exit 瞬态证据）；换血后再注入入站仍按路由送达 |

## 文件

- `run.mjs` — 构建 + 现取端口 + 隔离 config + 单 phase spawn + results 合并 +
  假 CLI 注入环境变量 + 跑前/跑后 bus 守护进程清扫（仅限本 journey 的
  build 路径）。
- `build.mjs` — vite 宿主页（生产 renderer 栈）+ esbuild preload + esbuild
  main（真实 handlers + WsRpcServer + 真实网关 + 真实前台模块经**相对源码
  导入**——server-core 的 exports map 不暴露 ./messaging-front-desk，裸子路
  径导入会退化成运行时解析失败）+ 假 CLI 拷贝。
- `main.ts` — orchestrator：受信 scope seams、真实 WsRpcServer +
  `registerConnectorHandlers`（registry double 把 adapter 生命周期接进真实
  网关并 spy 出站）、真实前台组装、B/C 场景驱动与证据。
- `preload.ts` — 生产 `WsRpcClient` + `buildClientApi` + `CHANNEL_MAP`
  （connectors*、openUrl、tabBrowser 走生产 RPC），其余 electronAPI 面走
  显式 fixture 表。
- `pages/host.html` / `pages/host.tsx` — 生产 TabShell 挂载（poo486 同构）+
  `window.__poo578` 桥。
- `fixtures/lark-cli` — 假 CLI（POSIX sh；含真实进程树：`__bus_daemon` 子
  进程、持久 spool 游标、pidfile 停机）。

## 红线与边界

- 零真实网络、零真实飞书账号、零真实模型调用（规则层直路由 + judge 脚本
  化 + 假 pi 回合）。会话回合断言到「会话创建 + 路由 + 出站调用」层。
- judge 层走假 verdict 是本 journey 的明确取舍：生产规则层只认裸手势，带内
  容的换话题文本必然进 judge；替换真实模型属于独立验收范围。
- 真机 lark-cli 信封核对、真实事件总线守护进程行为、真实模型回合留独立验收。
