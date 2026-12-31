# POO-486 connectors journey — 市场页 → 连接 → 取消 → 断开 → 重启保留（真实客户端，假 CLI）

真实 Electron harness 驱动**真实链路**：宿主页挂生产 renderer 栈
（TabShellProvider + 生产 `TabShell` = TopBar/页签条/TabContent，连接器页签经
生产入口 `openAppTabAtom` 的 CONNECTOR_APP_ID 委派打开），orchestrator 在真实
`WsRpcServer` 上跑**生产 `registerConnectorHandlers`**（生产 transport，浏览器
侧经生产 `WsRpcClient` + `buildClientApi` + `CHANNEL_MAP` preload 栈调用），
生产 boot 语义（`sweepStaleConnectingRows`、before-quit
`cancelAllConnectorSessions`）同步挂上。零 HTTP：本 journey 不需要 admin stub。

唯一的替身是**假 CLI 与微信网关 double**（对应 poo259 的 stub-admin 角色）：

- **假 lark-cli**（`fixtures/lark-cli`）：经飞书驱动的**受守卫测试接缝
  `POLO_TEST_LARK_CLI`** 注入（`feishu-driver.ts` 的
  `testInjectedLarkCliPath`：仅非打包环境生效，打包产物强制随包路径——守卫
  读 `POLO_AI_IS_PACKAGED`，单测钉住三种形态）。`config init --new` 输出
  `verification_url=https://example.invalid/authorize?token=…`（故意非白名单
  域——驱动授权 URL 白名单必须拒绝，且 harness 另外补丁 `shell.openExternal`
  只记录不打开，双保险）；`auth status --json` 按 `POO486_LARK_STATE` 状态文件
  答 waiting/connected；`docs +search/+fetch` 输出固定信封 JSON。
- **假 dws**（`fixtures/dws`）：落在 `<build>/resources/bin/<platformKey>/`，
  经 `POLO_AI_RESOURCES_BASE` 注入（与 handlers 级 isolated 测试同一注入面，
  P1-2 会先 stage 到隔离 dws-bin 再 spawn）。只走取消路径：`auth login
  --device` 打印官方域授权 URL 后挂起，`auth status` 恒 waiting。
- **微信网关 double**：`subscribeWechatEvents` / `startWechatConnect` /
  `disconnectPlatform` 契约同形，`startWechatConnect` 经**真实**
  `WECHAT_UI_EVENT` 广播发 `qr` 事件（空 `qrcodeUrl` + 原始 token → 生产模态
  走本地 QRCodeSVG 渲染，零图片请求）。ClawBot/iLink worker 子进程（真实
  网络、真实扫码）不在自动 journey 范围——卡片 reconcile、模态状态机、广播
  过滤全是真实生产代码。

零真实网络、零真实扫码、零真实系统浏览器打开。

## Run

从仓库根：

```sh
bun apps/electron/e2e/poo486-connectors/run.mjs
```

- 退出码 0 = 两个 phase 的全部检查通过。
- 默认两 phase、同一 userData/config：`POO486_PHASE=main`（C1–C5 + C6 种子）
  → `POO486_PHASE=restore`（C6 重启保留）。results.json 合并两 phase。
- 构建目录 `$POO486_BUILD_DIR`（默认 `/tmp/poo486-connectors/build`）；证据
  `$POO486_EVIDENCE_DIR`（默认 `/tmp/poo486-connectors/evidence`）：
  `results.json`、各场景 PNG、假 CLI 调用日志（`cli-calls.log` 快照进
  results）。
- 端口：每轮 `listen(0)` 现取一个（仅 WsRpcServer）。两实例不得并发（共享
  build/profile 是 C6 的被测对象）。
- 隔离：`POLO_AI_CONFIG_DIR`/`POLO_AI_SHARED_CREDENTIALS_DIR` 指 build 目录
  （连接器存储、feishu/dingtalk 隔离 home、dws staging、凭据加密文件全在
  里面，凭据后端是 CONFIG_DIR 内 AES 文件，不会碰系统钥匙串）；每轮清空
  profile + connectors 目录从干净状态起跑。

## 场景 → 生产路径

| # | 驱动 | 断言（results.json 具名检查） |
|---|---|---|
| C1 | 生产入口（openAppTab 委派）打开连接器页签 | 页签条出现且激活、标题「连接器」；市场页标题「连上后，Polo 就能在这些地方帮你做事」+ 副题 + 空间独立小字；4 张卡按目录序渲染且全 idle；飞书/钉钉/企微/微信卡名正确、钉钉管理员小字**不可见**（POO-512 删除卡面小字）；底部隐私行渲染且可见（CONN-01） |
| C2 | 点飞书卡「+」（假 CLI waiting 态） | 卡翻「正在连接」稳定态（Spinner 文案 + P2 取消 X，P1-5 session-first 才翻行）；全程无中间页（页签集合不变、零 webview、零 shell:openUrl、零 openExternal——example.invalid 被授权 URL 白名单拒绝）；orchestrator 翻状态文件 → 驱动 2.5s 轮询 → 卡翻绿「已连接」（CONN-03）；存储行 connected；调用日志证明真驱动经接缝拉起假 CLI（`config init --new` + `auth status --json`）；隔离 HOME 标记落在 feishu-home/<实例键> |
| C3 | 点钉钉卡「+」再点卡上取消 X | 卡到「正在连接」（假 dws staging 成功）→ 点 X → 回「+」；存储无行；dingtalk-home 烧掉（scorched earth）；调用日志含 `auth login --device` 与 `auth logout`（CONN-04 部分） |
| C4 | 点微信卡「+」→ 模态 | 模态「连接微信」弹出，经 starting（等待授权中）到 show_qr（本地 QR token）；卡在模态后「正在连接」；关模态后卡**如实留在「正在连接」**（定案对齐 WhatsApp 对话框：关模态不中止流程，P2 的卡上 X 负责取消）→ 点 X → 回「+」；网关 double 收到 startWechatConnect(ws-a) 与 disconnectPlatform(ws-a, wechat)；存储无行；全程无中间页 |
| C5 | 悬停断开流程（U2 改造）：悬停露出断开 → 先不断仍连接 → 确认回+、行消失 | C5 断言 + 行消失后 store 无 feishu 行 + 实例目录烧毁（CONN-12） |
| C7 | 已连接卡悬停断开全流程 + 通道停机证据 | 胶囊默认不可点、悬停露出断开按钮 → 先不断仍连接 → 确认回 +、行消失、实例目录烧毁、CLI 日志含 event-stop（通道停机证据） |
| C8 | 主人消息路由 + 陌生人隔离 | 主人消息 → 会话替身收到（过渡落会话三级解析）；假 CLI 日志含发往 ou_owner_test 的欢迎 send；陌生人消息 → 只发固定回复、会话替身未调、无绑定 |
| C9 | 预检缺权限自动接补开页 | dry-run 夹具=deny → 连接保持 connecting、授权窗开白名单补开链接；夹具翻转=ok → 卡翻绿；取消回 + |
| C10 | 欢迎语时序（翻绿瞬间） | 翻绿后、任何入站前：假 CLI 日志已有发往 ou_owner_test 的欢迎 send；spool 为空（零入站） |
| C11 | 认主码全流程 | 已连接未认主微信卡：提示句可见 + 显示 6 位码 → 入站码消息 → 发送者落库 owner、认主即首条入站（firstInboundAt 落行，PAGE-03 统一规则）、码块消失 → 同码再用被拒（陌生人固定回复） |
| C12 | 引用续聊（出站留档反查） | 引用已留档出站消息（reply_to 命中 outbound-messages.json）→ 路由到那条所属会话（会话替身收到） |
| C13 | 手填通道让位 | 连接过程不恢复手填通道；断开后恢复调用被记录（registry 调用证据）；connector 凭据键不删 |
| C14 | 重启保留（通道再拉起） | 重启后新 event consume spawn（通道再拉起）；飞书行 connected+主人保留；微信行 connected+主人保留；无 connecting 行 |
| C15 | 微信首条标志（显示侧）+ 重启保留 | main 相：认主即首条 → 提示句已消失（说明句恢复）→ 再入站 firstInboundAt 幂等不变且消息路由过渡会话；restore 相：微信行 owner+firstInboundAt 过重启、提示句不再出现、入站经持久化绑定路由到会话替身（FCHAT-08 显示侧） |
| C16 | 消费者撤销退出 | 消费者 revoked 信封退出 → 飞书卡回 + 、行清除（编排器 onExit 已接线 handleRevoked；再失败即真回归） |
| C6 | 第二次 Electron 启动（同 profile/config）+ main 末尾种子（飞书重连保持绿） | 连接器页签恢复到页签条（inactive、标题渲染期本地化）；存储仍读 feishu connected；boot sweep 未碰 connected 行；激活页签后市场渲染 4 卡、飞书卡绿、钉钉/微信/企微 idle；页签条无重复；零 openUrl/openExternal |

### POO-638 卡 C — 双区与应用连接向导（TC01–TC05）

harness host 页（`pages/host.tsx`）在**渲染进程模块空间内**把三个席位翻
probe verified 并重建 LISTED（生产数据不动，shared 一致性测试仍钉全部
pending）：天眼查（http+apikey，官方）、GitHub（http+oauth，官方）、微信
读书（stdio+apikey，第三方）。连接走**生产链路**
CONNECT_TOOL → connectTool → materializeRequest → validateMcpConnection →
凭据 → 行 → CHANGED push → reloadSourcesForScope——探测落在
`fixtures/mock-mcp.ts` 的**回环 MCP mock**（评审修订 1 / X3）：

- main.ts 层 patch `globalThis.fetch`：**仅** mcp.tianyancha.com 与
  api.githubcopilot.com 两个 host 改写为 `http://127.0.0.1:<mockPort>`，
  其余请求原样透传；mock 只听 127.0.0.1（listen(0) 现取端口）。重定向缺位
  不会漏网——探测会失败而不是真连（evidence 记录每次拦截）。
- MCP 握手面：`initialize`/`tools/list` 按头鉴权（Authorization ===
  `poo486-valid-key`），错钥/无钥 → HTTP 401 → 生产启发式 needs-auth →
  key_invalid 桶；GET → 405。
- OAuth 发现面（github host）：`hang` 模式把请求停住（向导等待步可稳定
  断言），翻成 `fast-fail` 后停住的请求 flush 404 → PoloOAuth 发现穷尽 →
  tool_oauth_failed 推送 → 向导内联 reason 句。mode 文件由 run.mjs 预置
  （`POO486_MOCK_MCP_MODE` / `POO486_MOCK_OAUTH_MODE`），TC05 中途翻转。
- 全程零真实网络、零真实系统浏览器（openExternal 补丁照旧记录断言）。

| # | 驱动 | 断言 |
|---|---|---|
| TC01 | TCC-01 双区渲染 | 消息通道区标题 + 四卡页序零回归（`data-connector-id` 仍是恰 4 个）；应用连接区标题 + 恰 3 个 harness-verified 席（声明序 tianyancha/weread/github）；pending oauth 席不渲染 |
| TC02 | TCC-02 卡片文案矩阵 | http 席 dataHint 句、stdio 席 chatComingSoon 句、第三方席 sourceNote、连接按钮；工具卡用独立 `data-tool-connector-id` |
| TC03 | TCC-03 密钥向导 | 空钥禁提交；错钥 → mock 401 → 内联 keyInvalid 桶句（带席位名、无裸码），卡片回 idle、存储无行（无半连残留）；正钥 → 真握手成功 → 行落库 + reloadSourcesForScope 调用证据（易错④） |
| TC04 | TCC-03 断开 | 悬停浮现断开 → 确认框带工具专属正文（授权信息会一并删除）→ 卡回 + 、行消失、第二次 reload 调用；重连重新打开空表单（重新授权）；收尾零工具行 |
| TC05 | TCC-04 oauth 向导 | intro 授权入口 → hang 模式下等待步稳定可见 → 翻 fast-fail → 内联 tool_oauth_failed reason 句；github 卡 idle 无行；全程零 openExternal |

oauth 等待步的用户取消（cancelToolOAuth → 'OAuth flow cancelled' → 静默回
表单）在组件级 isolated 测试中确定性覆盖
（`ToolConnect.market.interaction.isolated.tsx`）——真机 cancel 依赖
PoloOAuth 发现挂起语义，e2e 不再重复。

## 文件

- `run.mjs` — 构建 + 现取端口 + 隔离 config + 两 phase spawn + results 合并；
  假 CLI 注入环境变量全部在这里设置（POO-638 起含两个 mock mode 文件）。
- `build.mjs` — vite 宿主页（生产 renderer 栈，poo259 配方）+ esbuild
  preload（生产 transport client；'ws' stub）+ esbuild main（真实 handlers +
  WsRpcServer）+ 假 CLI 拷贝到 `resources/bin/<platformKey>/`（带执行位）。
- `main.ts` — orchestrator：受信 scope seams、真实 WsRpcServer +
  `registerConnectorHandlers`（微信网关 double 注入 + POO-638 的
  reloadSourcesForScope double）、`shell.openExternal` 记录补丁、回环 MCP
  mock + fetch 重定向（评审修订 1 / X3）、C1–C16 + TC01–TC05 驱动与证据。
- `preload.ts` — 生产 `WsRpcClient` + `buildClientApi` + `CHANNEL_MAP`
  （connectors*（含 connectTool/startToolOAuth/cancelToolOAuth）、
  onWechatEvent、openUrl、tabBrowser 走生产 RPC），其余 electronAPI 面走
  显式 fixture 表。
- `pages/host.html` / `pages/host.tsx` — 生产 TabShell 挂载 + AppShell 装配
  （poo259 同构）+ `window.__poo486` 桥（生产 openApp 入口、页签读取）+
  POO-638 的席位 probe 测试缝（仅 harness 渲染进程，生产数据不动）。
- `fixtures/lark-cli` / `fixtures/dws` — 假 CLI（POSIX sh，固定信封输出；
  每次调用向 `POO486_CLI_LOG` 追加一行作证据；`config init` 在隔离 HOME 里
  留实例隔离标记）。
- `fixtures/mock-mcp.ts` — POO-638 回环 MCP mock（握手/鉴权/OAuth 发现
  双模式），main.ts 直接 bundling。

## 红线与边界

- 不真实触发 TCC 系统框：连接器市场现仅 4 张云卡（用户 12-23 拍板移除
  本地文件夹连接器），无文件夹场景。
- 不动生产语义：唯一生产代码改动是飞书驱动新增受守卫的 `POLO_TEST_LARK_CLI`
  测试接缝（打包产物强制随包路径，见
  `src/main/__tests__/feishu-connector-driver.test.ts` 的守卫单测）。
- 真机扫码（微信 ClawBot/iLink）、真实 lark-cli/dws 信封核对、macOS TCC 真
  框留独立验收。


## POO-516 V16 scenario table

| 场景 | 覆盖 | 取舍 |
|------|------|------|
| S1 首启 Setup 窗 (SETUP-01/11) | `first-run-setup.isolated.tsx` | 居中/遮罩/四卡/文案全矩阵在 real DOM + real React 测试（component-level e2e），e2e harness 挂 HomePage 需大幅改 host.tsx → 留单测 |
| S2 关后不弹/连后不弹/存量不弹 (SETUP-05/06/12) | `first-run-setup.isolated.tsx` + `connectors-handler.isolated.ts` SETUP-12 backfill | 标记走 preferences 文件（real），e2e 增量=真实 IPC 调用 → 留单测 |
| S3 窗内连接+继续+药丸 (SETUP-02) | 部分：`wecom-connector-driver.test.ts` 假 socket 连接 + `first-insight-engine.isolated.ts` 假数据面 | 窗内连接需真实 Electron renderer + 连接器页交互 → 留单测（连接+药丸各自覆盖） |
| S4 交底卡改删同步 (SETUP-03/08) | `first-insight-engine.isolated.ts` + `first-run-preferences.test.ts` | 3–5 条产出/建议/设置页同步在 real preferences 文件 → 留单测 |
| S5 零连接+达上限 (SETUP-07/10) | `first-insight-engine.isolated.ts` | 零连接 empty/达上限 capped/120s 截止/2 次限额全覆盖 → 留单测 |
| R1 归属与新开续聊 (ROUTE-01/02/04/05) | `gateway-front-desk.test.ts` + `front-desk.test.ts` | 前台 session/replied/unavailable 决策全矩阵在 REAL gateway → 留单测（e2e 仅验 routeWithFrontDesk 在场） |
| R2 列表与问句 (ROUTE-07/09) | `front-desk.test.ts` | 列表回编号/问句原文挂起/数字回答路由 → 留单测（规则层零模型） |
| R3 标签与钉住 (ROUTE-13/14) | `source-label-suppression.isolated.ts` + `front-desk-handlers.isolated.ts` + gateway-wecom | 标签播种/抑制/补标/钉住 channelId 来源 → 留单测（e2e 验四预设在场） |
| R4 并行与来源行 (ROUTE-16/17) | `gateway-front-desk.test.ts` | 来源行 text/linkUrl 组装在 connector-channel-deps → 留单测（e2e 加 sourceLine 回调在场检查） |
| W1 企微全链 (WCOM-01/02) | `wecom-channel-orchestrator.isolated.ts` + `wecom-connector-driver.test.ts` + `gateway-wecom-channel.test.ts` | 假 socket 企微事件→主人门→回复经 sendWecomResponse → 留单测（e2e 验编排器配置在场） |
| W2 陌生人/被拒/互踢 (WCOM-04/05/06) | `wecom-connector-driver.test.ts` | 陌生人回复/权限拒绝分类/互踢 close code → 留单测 |
| W3 重启恢复 (WCOM-07) | `wecom-channel-orchestrator.isolated.ts` 启动恢复+孤儿清理 | 凭据读取/删行/恢复连接 → 留单测 |

**e2e harness adds** (RPC-level integration checks in the real Electron process):
- V16-R1: channel deps carry `routeWithFrontDesk` (front desk wired)
- V16-R2: wecom is a known messaging platform
- V16-W1: wecom channel orchestrator is configured
- V16-R3: source labels seeded (four presets in workspace)

**POO-516 V16 收紧 — W 链 + R 规则层场景** (real driver + real coordinator in the harness process):
- V16-W1: 假 wecom socket → 主人入站 → sendWecomResponse 回复 + response blob 回响
- V16-W2a: 陌生人消息解析（owner gate 输入侧）
- V16-W2b: 订阅拒绝 48001 → permission_denied
- V16-W2c: close 4000/4001 → kicked; 1006 → transient
- V16-R-rule-1: 「新开一个」→ 新建会话 in default project
- V16-R-rule-2: 「最近聊了什么」→ 编号列表 reply
- V16-R-rule-3: 列表后回数字 → sendMessage 到选中会话

The S1–S5 SETUP/insight scenarios require **HomePage mounting in the harness
host page** — a significant host.tsx rework that the V16 dispatch permits
deferring (「取舍并报告」). The isolated component tests serve as
component-level e2e (real React + real DOM + real preferences file + real
wire format assertions).
