# PROGRESS-533 — 换脑·客户端：换脑底座

分支：`POO-533/feat/client-delegate-runtime`（基线 dev @ `a488bd61b`，v0.97.2 同步后的 dev）
状态：**已实现、待集中验收（POO-532）**。卡 2 联调 re-pin 未做（卡 2 未合并）。

## 阶段清单

- [x] 矩阵骨架 — 「出口 × 结算」矩阵测试先行（6 出口 × 9 取消原因 × 5 条结算断言），提交 `e3b177248`
  - 验证：`bun test packages/server-core/src/sessions/__tests__/delegate-settlement.test.ts` → 16 pass / 0 fail
- [x] 纵切 — worker `delegate_run` → 临时会话 → 工具代执行 → `delegate_result`；H5–H8 全部落实；提交 `6ccd2f4cc`
  - 验证：`bun test ./packages/pi-agent-server/src/__tests__/delegate-run.wire.test.ts` → 5 pass / 0 fail（真实 worker 子进程 + loopback 上游）
- [x] 解析与闸 — 档位解析 / 花费闸 / 并发队列 / 参数表，提交 `e3b177248` ＋ `fcf78e6f5`
  - 验证：shared delegate 5 个单测 34 pass；协调器单测 12 pass
- [x] 注册与配套补丁（B2/H2/H3/H4/M10 与注册同一次提交 `6ccd2f4cc`）＋ M11 保护点（同提交）
  - 验证：tool-defs-filtering 39 pass、parity 7 pass、safe-mode 5 pass、call-llm-description 3 pass、delegate-pre-tool-use 3 pass、registration 4 pass、project-automations-visibility 9 pass
- [x] 记录与附件 — delegate-log.jsonl、诊断事件、反馈附件（delegate-records.ndjson）、i18n 七语言，提交 `537e64fbb`
  - 验证：report-contract 28 pass、support handler 13 pass、delegate-log 6 pass；i18n 三闸全过（sorted/parity/coverage exit 0）
- [x] 保护点测试 — grouping/delegate-display/TurnCard.guard.isolated，提交 `537e64fbb`
  - 验证：grouping 31 pass、delegate-display 5 pass、`bun test ./packages/ui/src/components/chat/__tests__/TurnCard.delegate-guard.isolated.tsx` → 6 pass
- [x] 全量验证 — 提交 `fcf78e6f5`（收尾类型收紧 + CTX-05 计数更新）

## 最终验证结果（如实数字）

| 命令 | 结果 |
|---|---|
| `bun test packages/session-tools-core/src/` | 590 pass / 0 fail |
| `bun test packages/shared/src/agent/__tests__/` | 1645 pass / 0 fail（含全部 delegate-* 套件） |
| `bun test packages/server-core/src/sessions/__tests__/` | 316 pass / 1 fail（session-credential-value.test.ts 环境隔离 flake，单跑 4/4 过，与本卡无关） |
| `bun test`（pi-agent-server 普通 18 个文件） | 226 pass / 0 fail |
| `bun test ./packages/pi-agent-server/src/__tests__/delegate-run.wire.test.ts` | 5 pass / 0 fail（两次跑过：开发期 + 最终） |
| `bun test apps/electron/src/main/handlers/__tests__/support.test.ts` | 13 pass / 0 fail |
| `bun test packages/ui/...turn-utils-grouping` ＋ `delegate-display` | 36 pass / 0 fail |
| `bun test ./packages/ui/...TurnCard.delegate-guard.isolated.tsx` | 6 pass / 0 fail（逐文件 isolate） |
| `bun run lint:i18n:sorted` / `parity` / `coverage` | 三个全过（exit 0） |
| `bun run typecheck`（core/shared/server-core/server/session-tools-core/pi-agent-server/electron/ui） | 除 `claude-agent.ts(1589)` 一处**基线就存在**的错误外全部干净（该文件与 HEAD 逐字节一致，非本卡引入） |

## 已知边界（如实）

- 未做：出场①② 编排（卡 4）、Claude 通道 `runDelegate` 投放（卡 5）、换脑行徽标（卡 6）、卡 2 联调 re-pin、真实崩溃恢复 manual、分享页截图对比。
- delegate-events.test.ts 的「换脑跑完后重载 jsonl」段需完整 SessionManager 夹具，本卡以协调器形状断言（tool_start/tool_result、规范化 toolUseId、parentToolUseId）＋ wire 层 H6 覆盖，jsonl 落盘路径由 processEvent 既有机制承接，未做端到端重载断言。
- 内建读工具（read/grep/find/ls）在 worker 侧执行（带 cwd 范围检查），数据源工具走 delegate_tool_request 主进程代执行——与 Plan「全部主进程代执行」的差异见最终报告。


## 审查修复轮（r5 修订后，提交 `7a1a6b63e` ＋ `8922e0819`）

- [x] 阻塞 1：路径围栏重做（realpathSync 界 + 逐段 lstat 拒 symlink + 拒空字节）＋符号链接逃逸 wire 用例
- [x] 阻塞 2：围栏违例 throw（SDK 契约）＋app-sandbox 且 enableFileSandboxTools=false 时脑子拿不到内建读工具
- [x] 阻塞 3：预算按回合并——resetTurnBudget（SessionManager 每回合注入主人 costUsd 活读）、槽后权威复判（P4）、地板 ≥ maxConcurrent×预留（P9/P10）
- [x] 阻塞 4：extractStructured 读脑子自报 status；done<total 降级 partial（FR-16 可达，wire 真实链路钉住）
- [x] 阻塞 5：worker 状态判定错误优先；402/policy 显式映射；超时显式标志
- [x] 阻塞 6：worker 发 delegate_proxy_ 前缀名；wire 端到端钉住（前缀名→复判→代执行→上游收到结果）
- [x] 阻塞 7：排队者纳入取消/崩溃（queuedSettledResults 预结算交回，绝不链式启动）；abort 路径无条件终止脑子（abortAndDrain 早退门的教训由 wire 钉住）
- [x] 阻塞 8：worker 逐请求累加用量；协调器超时结算 abort controller（发 delegate_cancel）；onDelegateLateResult → recordLateResult 补记账
- [x] 高 9：call_llm 档位解析（allowDelegate 时 runner 档 → model + strictModel + thinkingLevel 信封；两档没配回旧行为）
- [x] 高 10：SessionManager 每轮生成 batchId → X-Polo-Delegate-Batch 真实发出
- [x] 高 11：日志 sessionId（PendingRun 携带，cancel/超时路径全覆盖）；反馈附件磁盘优先（登记 delegate-log.jsonl 路径 + 尾读合并环）
- [x] 高 12：钱模式绝对上限 = min(地板成本×K, 运营值)
- [x] 中 13：排队超时结算不提前唤醒（release:false；P6 wire/单测钉住）
- [x] 中 14：不存在/已结算 delegate 的工具请求直接拒（协调器 + agent 双层）
- [x] 中 15：附件条目 item.label / progress.lastItem 过脱敏
- [x] 中 16：outputSchema 拼进脑子系统提示；supportsToolCalls 机制就位、数据源待卡 2/网关下发（诚实未接线，注释已记）
- [x] 中 17：顶层过滤只剔 delegate 子活动；Task/Agent 照现状计数（VA-06 钉子三条）
- [x] 中 18：managed-file-only 的 delegate_run 回失败结果
- [x] 中 19：三处头注照 r5 修订；contract.ts 坏引用删除
- [x] 中 20：onToolRequest 经 pendingDelegates 路由；代理工具接中止信号；evidence≤50/字段≤2000、uncertain≤50×500 截断；deleteSession 清理协调器；策略变更重建协调器
- [x] 测试缺口：delegate-events 端到端（接缝→processEvent→重载载荷＋存储往返）、tool-payload-integrity 规范化 id 用例、wire 七项新增（fence/thinking/FR24/parallel/H8-abort/H8-reinit/H9 + 真实 partial/402）、协调器自身路径六例、pi-query-llm 信封用例

### 审查修复轮验证（如实数字）

| 命令 | 结果 |
|---|---|
| `bun test ./packages/pi-agent-server/src/__tests__/delegate-run.wire.test.ts` | 14 pass / 0 fail（含 fence/abort/reinit/parallel/FR24/thinking/H9/real-partial/real-402） |
| `bun test packages/server-core/src/sessions/__tests__/delegate-coordinator.test.ts` | 20 pass / 0 fail（含排队取消/崩溃/槽后复判/P6/超时计时器/迟到记账） |
| `bun test packages/server-core/src/sessions/__tests__/delegate-events.test.ts` | 1 pass / 0 fail（接缝端到端） |
| `bun test packages/server-core/src/sessions/tool-payload-integrity.test.ts` | 2 pass / 0 fail |
| `bun test packages/shared/src/agent/__tests__/` | 1648 pass / 0 fail |
| `bun test packages/server-core/src/sessions/__tests__/` | 325 pass / 1 fail（session-credential-value 并行隔离 flake，单跑 4/4，与本卡无关） |
| `bun test packages/session-tools-core/src/` | 590 pass / 0 fail |
| `bun test packages/shared/src/agent/__tests__/pi-query-llm.test.ts` 等 | 30 pass / 0 fail |
| wire 全量（14 项）单独跑 | 26.3s，两轮复跑均绿 |
| i18n 三闸 / typecheck 八包 | 全过（claude-agent.ts(1589) 基线已有，照旧标注） |


## 第三轮复查修复（提交 `current`）

- [x] 阻塞 1：围栏校验字符串＝工具执行字符串——`~/$HOME/@` 展开形式直接拒（DELEGATE_PATH_FORM_FORBIDDEN）；校验后绝对路径写回参数再执行（照 wrapAppSandboxFileTool 先例）；wire `W-FENCE-FORMS`（~/@ × read/grep/find/ls，无泄漏）
- [x] 阻塞 2：call_llm 显式点名 `request.model !== undefined` 原样返回（不再被档位默认静默替换）；`pi-query-llm.test.ts` 新用例：点名 X → 请求仍是 X
- [x] 中 3：W-FR24 重做——`POLO_TURN_RUNTIME_PARAMS = {"firstEventTimeoutMs":2000,"streamIdleTimeoutMs":2000}` 压到 2 秒，真实主回合（模型发起 delegate 工具调用→主进程 delegate_run→工具代执行拖 5 秒→回合收尾），断言 `polo_turn_end.outcome=completed` 且 reasons 不含 no_response/stalled；W-H9——**更正（终审 1）**：wire 夹具未加载 `--preload`，生产靠拦截器 bundle 注入请求头过滤器，该用例不可能因过滤器而失败（ H9 本身按构造成立：过滤器只对显式登记名单生效，`pi-context-registry.ts:203-209`，已有单测钉住「未登记名不进 registered 就不剥」）。带 preload 的 wire 用例或验收观察已登记验收清单
- [x] 中 4：主人花费＝本轮 `tokenUsage.totalTokens` 增量 × 策略最高单价（积分，costUsd 对自定义端点恒 0 弃用）；`delegate-policy.ts`/`budget.ts` 单位注释元→积分
- [x] 中 5：像 JSON 但解析失败的交回标 `unparseableJson` → 降级 partial + no_progress，结论保留；协调器用例钉住
- [x] 中 6（Plan r7）：被取消/超时的脑子回**只带用量、不带结论**的 delegate_result；contract 词表加回 cancelled；协调器迟到记账承接；wire `W-CANCEL-USAGE` 钉住（usage-only、text 空、totalTokens>0）
- [x] 低：排队者取消日志带真实 tier/parent/turn/session/批次元数据（不再硬编码 runner）；402 词边界精确匹配（`4021ms` 不再误判）；cwd 本身是 symlink 时双形式认界（normalizeAgainstRoot 先例）；W-H8-REINIT 放行上游后补终态断言；槽后校验回合有效性（turnInvalidated，cancelAll/failAll 置位、新回合复位）；策略改内容比较（引用比较恒不等已修）；磁盘反馈源改在**会话打开**（loadMessagesFromDisk）登记
- [x] 数据源缺口（按裁决登记，不修代码）：supportsToolCalls 放量前随卡 2 下发能力字段；requestIds 随卡 1、2 联调由代理层透传（RC-01 已知缺口）

### 第三轮验证（如实数字）

| 命令 | 结果 |
|---|---|
| wire 全量 | 15 pass / 0 fail（28s；含 W-FENCE-FORMS、W-FR24 重做、W-CANCEL-USAGE（W-H9 用例存在但**不验过滤器**——见上更正）） |
| delegate-coordinator.test.ts | 21 pass / 0 fail（token 增量折算、半截 JSON 降级） |
| pi-query-llm.test.ts | 7 pass / 0 fail（点名不改＋缺省对照） |
| 全套（shared agent / server-core sessions / session-tools-core / support / UI） | 复跑于下方总验证 |


## 终审收尾登记（终审 1、5；提交见 git log 顶部）

- **H9 验证缺口登记（终审 1）**：现 wire 夹具无 `--preload`，请求头过滤器的生产注入路径（拦截器 bundle）未被 wire 覆盖。已登记验收清单：① 后续给 delegate wire 夹具补 `--preload`（拦截器 bundle）的用例，或 ② 卡 7 验收观察（按需加载开启的会话里跑换脑，确认脑子代理工具不被剥——H9 本身按构造成立：过滤器只按显式登记名单过滤，`pi-context-registry.ts:203-209` 有单测）。
- **相对上限偏宽登记（终审 5，不改代码）**：`budget.ts` 的主人花费折算现按「每个 token 用输入＋输出价合计」计——比设计宽约一倍。已登记卡 4 / 验收卡清单：放量前把主人花费改为输入/输出 token 分别按对应价计价（`estimateCost` 已具备分项计价能力，改动点只在 SessionManager 注入的 token 增量拆分）。


## smoke-1 真机冒烟修复轮（POO-532 复测驱动；证据 smoke-1/observations.md ＋ run3-artifacts）

### 修复
- **阻塞 2（子活动未嵌套）**：根因＝run3 的 dispatcher 模式在场（先 load_tools 再调用），12 个 delegate 走 `handleUseToolExecuteRequest` 内层派发，该路径**丢 toolCallId/canonicalTurnId** → run 的 parentToolUseId 为空 → 子活动平铺。修复：`pi-agent.ts` handleUseToolExecuteRequest 签名加 `toolCallId`，内层 `executeSessionTool` 调用透传（`{ suppressSelfHealPromotion, toolCallId, canonicalTurnId }`）；delegate 分支 turnId 兜底回合规范 id。用例：`pi-use-tool-dispatcher.test.ts`（dispatcher 信封 ids 透传进内层 options）；`delegate-events.test.ts` 协调器形状＋存储往返既有用例保持。
- **阻塞 1a（时限）**：smoke-1 实证 600s 对「runner 档＋max 思考＋工具循环」不够（4 个先遣全 partial/run_timeout，241–600s、2.8–6.6 万 token）；`queueWaitMs=180s` < 单槽占用时长 → 后 8 个必然 queue_timeout。修复：`maxRunMs 600s→1200s`、`queueWaitMs 180s→1200s`（≤ maxRunMs，排队者至少等到一个槽位）；自检断言同步（runtime-params 测试）。
- **阻塞 1b（检索空转）**：脑子系统提示词与任务提示词加回退指引——检索不可用/无结果时不重试，直接用 read/ls 按已知路径读取；task 内嵌原文或给了路径时优先直读（`delegate-coordinator.ts` BRAIN_SYSTEM_PROMPT / buildBrainPrompt）。
- **阻塞 1c/4（指引层）**：delegate 工具描述补两条——timed_out/failed 的份视为未完成，补派（一份一call）或自做后再拼交付物（一批完整的判据＝每份都有可用结果）；成果文件路径按**项目工作目录**解析，不用会话内部目录（run3 把对照表写进了 sessions/<会话>/）。

### 阻塞 3 根因（diag 证据）与登记
- run3 尾态 aborted 的直接原因（diag-log-snapshot.log）：`turn_outcome no_response` @ 01:36:21，`turn_timing totalMs=1,209,598`——**不是 delegate 等待期间**（12 份结果最迟 600s 已全部回到主模型，交付文件其后已写盘），而是**收尾模型请求**（写完文件后的下一步）首事件超 30s 无事件，worker 首事件看门狗按现有判断收 no_response → abort。
- 修复归属：turn-runtime.ts / createTurnWatchdogs 属卡 4（Plan §5 明确本卡不改该文件）——已登记卡 4 / 验收卡：重负载长回合（>20min、max 思考、staging 网关）的 no_response 判定需分级（有交付物时以正常完成收尾或仅提示重发最后一步）。
- 本卡已做的缓解：queueWaitMs 联动后 8 个 queue_timeout 消失（不再有整批缺料的收尾压力）；delegate 工具指引要求逐份补派/自做后再收尾。

### 非阻塞登记
- 5. adminDelegatePolicy 落盘晚于首轮工具构建（run1/run2 零换脑，run3 正常）——同步时点与回合工具构建的竞态，观察项；后续会话自愈。
- 6. 无核对行/无核对状态行：run3 回合被 no_response abort 在交付前，出场② 未走到——阻塞 1 修复后随 smoke-2 复测。
- 7. client-driving.md §4 密码登录链在 HEAD 已失效（POO-401 后只剩浏览器授权）——文档修正项，不急。
- 4. 交付物落点根因：主 agent 把相对路径按会话 CWD 解析（会话 CWD=会话目录）——指引层已改（delegate 工具描述）；主回合提示词侧措辞归卡 4。


## smoke-2 真机重放（POO-532 复测驱动；证据 smoke-2/）

### 已验证（真机，本分支构建 HEAD 588bda4d7 = dev 全量 + 本卡全部修复）
- 实例 pool417 以本分支构建启动（launch PASS，admin-url staging 正确）。
- **allowDelegate=true 实测武装**：4 个新会话回合的注册日志全部 `Registered 54 session tools (... allowDelegate=true)`（run/client-stdout.log 02:02/02:04/02:13/02:19 四条）——政策挂载→工具注册链路真机打通。
- 任务已发入 4 个新会话（261225-amber-bear 等），NP-21 持续干净（sessionRows 只随手动新建增长、unreadEls 恒 0）。
- 权限链路真机验证：问题卡（文件位置）radio 选择→确认→Bash 全盘搜索 允许一次 审批，全流程 CDP 驱动可用（shots/question-card.png、radio-selected.png）。
- 证据：smoke-2/（shots/ 6 张、observe-*.log 6 份、diag-log-snapshot、electron-build 日志）。

### 未达成（如实）
- **4 次新会话模型均未选择委托**（attempt1/2/3 自读自答收尾；attempt4 在权限批准后深度思考中）。策略与工具注册实测在位（上方日志），但模型是否发起委托＝MS-01「该换脑时换」的真模型行为项，属 POO-532 集中验收维度——本卡底座修复（父 id 透传、时限、指引）已由单测/wire 钉住；「真实委托发生时的子活动嵌套」待 MS-01 首次自然触发或卡 7 验收观察。
- run3（委托正路径）跑在修复前的构建上；修复后的真机正路径验证待上述触发。


### smoke-2 重放终态（4 次尝试后）
- attempt4（答完文件位置＋批准全盘搜索后）回合处理 17.7 分钟后自然收尾，同样**未委托**——4 次新会话全部由主模型自读自答。delegate-log 未产生（策略挂载与工具注册均在位，见上节日志证据）。
- 结论：本卡底座修复（代码层）全部落地并有测试钉住；「模型是否发起委托」＝MS-01 真模型行为项（POO-532 集中验收维度）——4 次重放的负结果本身是 MS-01 的首批量化数据（指引效果不足，非底座缺陷；delegate 工具在册且可调用）。run3 正路径跑在修复前构建上；修复后真机正路径待 MS-01 首次触发（驱动/实例/脚本均可复用）。
