# 能力直通（external-access）四层可诊断性盘点

POO-673 C6·AC-C6-12。工具边界四层（可见性 → facade/通道 → 执行器 → 审计）各自的可诊断信号、
日志点与真实触发样本。分层自外向内对应排查路径：「模型看不到工具」→「工具调用被拒」→
「能力执行失败」→「事后对账」。文中样本除层 1（debug 开关下的 drift 日志，标注为源码逐字串）
外均为 2026-12-31 在本仓隔离夹具里真跑采集（真实 WsRpcServer + 真实客户端、真实
invokeCapability + 真实 AuditLog，临时目录、零真实用户数据）。

## 总览

| 层 | 排查问题 | 信号 | 落点（文件:约行） | 默认可见性 |
|---|---|---|---|---|
| ① 可见性（工具表） | 模型为什么看不到/突然看不到能力工具 | drift 重注册 debug 日志；工具调用时拒答文案 | `packages/shared/src/agent/pi-agent.ts:1896`（debug）、`pi-agent.ts:3641`（拒答） | 拒答模型可见；debug 需 `POLO_AI_DEBUG=1` |
| ② facade / 通道 | 工具调用或 CLI 通道为何被拒 | transport 策略拒绝 warn（含 channel+callerClass+code）；facade 真值表拒的 coded error | `packages/server-core/src/transport/server.ts:743`；`external-access/capability-facade.ts:60` | wire 错误直达调用方；warn 需 debug 开关 |
| ③ 执行器 | 能力为什么执行失败 | 结果 JSON 的 `error` 码（EXT_ACCESS_\* 与 pc_\*/prj_\*/pm_\* 透传）+ CLI stderr 单行错误 | `external-access/capability-registry.ts:349-352`（EXECUTOR_ERROR 兜底）、`executors/library.ts`、`executors/project.ts` | 恒可见（结果/stderr） |
| ④ 审计 | 事后对账：谁在什么时候调了什么、结果如何 | `~/.polo-ai/external-access/audit.jsonl` 每调用一行（source/pairId/pairName/sessionId/errorCode/summaryKey） | `external-access/audit.ts:121`（append）；设置页「审计」区块与 `polo` 侧同源 | 文件恒落盘（0600）；设置页 extAccess:auditTail |

## 层 ① 可见性（工具表）

- **drift 重注册日志**：armed 旗标与上一次注册发生漂移（回合形态切换：桌面主回合 ⇄ 配对
  headless 回合）时，Pi 子进程重注册工具表并打 debug 行
  （`pi-agent.ts:1896` `session tool visibility changed (…) — re-registering session tools`，
  逐字串取自源码；桌面主进程 `POLO_AI_DEBUG=1` 后进 diag 日志）。
- **工具调用时拒答**（模型可见，无需开关）：未武装回合上能力工具被调（陈旧子进程注册或
  use_tool 派发）→ 工具结果错误文案
  `这个回合没有开启 Polo 能力工具。能力工具只在绑定当前空间的主会话回合（或配对后的 headless 回合）可用；…`（`pi-agent.ts:3641`）。
- **判据表**（单源 `sessions/capability-eligibility.ts`，facade 逐次复核共用）：
  绑定当前空间的桌面主回合真；headless 仅配对回合真；messaging/automation/internal、
  hidden、mini、跨空间一律假。

## 层 ② facade / 通道

- **策略拒绝 warn**（通道层第一道门，含 code+caller 归因）——真实触发样本
  （legacy-cli 直调 `extAccess:invoke`，真 WsRpcServer + 真 WS 客户端）：

  ```
  2026-12-31T23:05:51.272Z [ws-rpc-server] WARN  Request denied by caller policy {"channel":"extAccess:invoke","callerClass":"legacy-cli","hasPairId":false,"code":"EXT_ACCESS_PAIR_REQUIRED"}
  ```

  同一拒绝的调用方可见面（wire coded error，无需 debug 开关）：
  `外部访问:invoke 仅配对方可调用`。
- **facade 真值表拒**（工具调用面，逐次复核）：回合中途失权 →
  `EXT_ACCESS_CAPABILITY_UNAVAILABLE`＋`本回合没有能力工具授权（仅绑定当前空间的桌面主会话回合，或配对后的 headless 回合可用）。`——拒在 facade、不落审计（未进总闸），
  归因靠本条结果消息与层①的拒答文案。

## 层 ③ 执行器

结果 JSON 恒带码。真实触发样本（隔离夹具真跑 invokeCapability）：

```json
{"ok":false,"error":"EXT_ACCESS_CAPABILITY_UNAVAILABLE","message":"能力 library.upload 执行失败：boom: disk gone"}
```

```json
{"ok":false,"error":"EXT_ACCESS_CAPABILITY_UNAVAILABLE","message":"能力 project.delete 未开放（polo-admin 后台无删除 API；…）"}
```

- 意外异常兜底为 `EXT_ACCESS_CAPABILITY_UNAVAILABLE`，审计 errorCode 记 `EXECUTOR_ERROR`（区分
  「执行器内部炸」与「业务 ok:false 透传」——后者审计记业务码，如 `EXT_ACCESS_CONFLICT`、
  `pc_file_unreadable`）。
- CLI 侧同一信号：stderr 单行 `{"error":{"code","message","hint","data"?}}`（stdout 恒干净）。

## 层 ④ 审计

`~/.polo-ai/external-access/audit.jsonl`，0600、追加、5MiB 轮转留 1 份、seq 单调续接。
真实落盘样本（与层③同一次采集）：

```json
{"v":1,"seq":1,"ts":"2026-12-31T23:05:51.274Z","source":"cli-direct","pairId":"pair-diag","pairName":"diag@host","capability":"library.upload","risk":"standard","summary":"capability.library.upload.summary.default","summaryKey":"capability.library.upload.summary.default","summaryParams":{"name":"x.md"},"outcome":"failed","errorCode":"EXECUTOR_ERROR","durationMs":0}
{"v":1,"seq":2,"ts":"2026-12-31T23:05:51.274Z","source":"cli-direct","pairId":"pair-diag","pairName":"diag@host","capability":"project.delete","risk":"high","summary":"capability.project.delete.summary.default","summaryKey":"capability.project.delete.summary.default","summaryParams":{"projectId":"proj-diag"},"outcome":"denied","errorCode":"EXT_ACCESS_CAPABILITY_UNAVAILABLE","durationMs":0}
```

- outcome 词表：`allowed` / `denied` / `failed` / `confirm_approved` / `confirm_denied` /
  `confirm_timeout` / `confirm_unavailable`（配对生命周期事件以 `pair.<action>` 伪 id 同表落行）。
- `source` 三态：`chat`（桌面回合）/ `cli-direct`（polo cap 直调）/ `cli-turn`（polo send 配对
  headless 回合）；配对调用另带 `pairId`/`pairName`，会话调用带 `sessionId`。
- `summary`/`summaryKey`/`summaryParams`：服务端渲染的 ≤200 字回退文案 + 结构化键（渲染端按
  当前语言出文案）；永不落原始入参与凭据（路径只留 basename）。
- 查看面：设置 › 外部访问 › 审计（`extAccess:auditTail`，≤200 行，filePath 由服务端回填）。
- 已登记缺陷面：写盘失败静默吞（审计失败不得打断能力调用）——`audit.ts` append 的 catch 返回
  null，无哨兵；若需要「审计丢失可暴露」，属后续卡裁决面。

## 排查速查

| 症状 | 先看 |
|---|---|
| 模型说没有这个工具 | 层①：回合形态（桌面主会话？绑定当前空间？配对 headless？）＋ debug 开查 drift 日志 |
| 工具调了立刻报「本回合没有能力工具授权」 | 层② facade 真值表：回合中途是否切空间/隐藏/mini |
| `polo cap` 退 5 且 code=EXT_ACCESS_PAIR_\*/DISABLED | 层②策略拒绝：配对状态/总开关（设置 › 外部访问） |
| `polo cap` 退 6 / 结果 ok:false | 层③：error 码按词表定位（EXT_ACCESS_CONFLICT=同名冲突、pc_\*=资料库服务层） |
| 「到底执行了没有」 | 层④：audit.jsonl 该 capability 的最后一行 outcome/errorCode |
