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

## 文件

- `run.mjs` — 构建 + 现取端口 + 隔离 config + 两 phase spawn + results 合并；
  假 CLI 注入环境变量全部在这里设置。
- `build.mjs` — vite 宿主页（生产 renderer 栈，poo259 配方）+ esbuild
  preload（生产 transport client；'ws' stub）+ esbuild main（真实 handlers +
  WsRpcServer）+ 假 CLI 拷贝到 `resources/bin/<platformKey>/`（带执行位）。
- `main.ts` — orchestrator：受信 scope seams、真实 WsRpcServer +
  `registerConnectorHandlers`（微信网关 double 注入）、`shell.openExternal`
  记录补丁、C1–C6 驱动与证据。
- `preload.ts` — 生产 `WsRpcClient` + `buildClientApi` + `CHANNEL_MAP`
  （connectors*、onWechatEvent、openUrl、tabBrowser 走生产 RPC），其余
  electronAPI 面走显式 fixture 表。
- `pages/host.html` / `pages/host.tsx` — 生产 TabShell 挂载 + AppShell 装配
  （poo259 同构）+ `window.__poo486` 桥（生产 openApp 入口、页签读取）。
- `fixtures/lark-cli` / `fixtures/dws` — 假 CLI（POSIX sh，固定信封输出；
  每次调用向 `POO486_CLI_LOG` 追加一行作证据；`config init` 在隔离 HOME 里
  留实例隔离标记）。

## 红线与边界

- 不真实触发 TCC 系统框：连接器市场现仅 4 张云卡（用户 12-23 拍板移除
  本地文件夹连接器），无文件夹场景。
- 不动生产语义：唯一生产代码改动是飞书驱动新增受守卫的 `POLO_TEST_LARK_CLI`
  测试接缝（打包产物强制随包路径，见
  `src/main/__tests__/feishu-connector-driver.test.ts` 的守卫单测）。
- 真机扫码（微信 ClawBot/iLink）、真实 lark-cli/dws 信封核对、macOS TCC 真
  框留独立验收。
