---
name: polo-ai-client-test-gates
description: polo 客户端仓库「测试与门禁」这一步的规定——三层泳道、定向门禁、全量铁律、结果缓存复用、环境敏感集成族、专项回归集与诊断开关。要跑测试、判断一次改动该跑多少、发版前过门禁、测试莫名红/超时/卡死，或要查缓存复用规则时，先读本文。
---

# polo 测试与门禁

规定「自检」这一步在本仓怎么做：跑多少、怎么跑、结果怎么复用、怎么回报。入口（`AGENTS.md`）只留一句指路，细则都在这里。发布门禁的唯一入口在发版技能（`../polo-ai-client-release-lane/SKILL.md`）。

## 何时用

- 要跑测试，或判断一次改动该跑多少。
- 发版前过门禁。
- 测试莫名红、超时、卡死，或结果与上一轮不同。
- 要查同一候选的缓存复用规则。

## 这一步要做什么

1. 单功能修复走定向门禁（映射不到的改动回落快速泳道全集——宁多勿漏）。
2. 多卡合并的列车发布门禁必须一次全量隔离套件，不用定向替代。
3. 同一候选重跑只补红：绿泳道跳过、红泳道重跑；指纹不可用或缓存层故障一律退化全跑。
4. 按下方「回报纪律」回传结果。

完成的标志：该跑的范围全绿，并已按四字段回报。

具体命令、映射规则与缓存指纹见下面两节。

## 测试怎么跑

以下命令在仓库根目录执行，具体定义以 `package.json` 为准：

- 测试：`bun run test`（POO-344 起为三层泳道：journeys 串行 isolate → 重集成文件串行 60s 超时 → 其余并行快跑；清单与看门狗见 `scripts/run-test-lanes.sh`）。环境敏感集成族（真实 CLI/服务子进程链）不进门禁：单独跑 `bun run test:integration`（需安静机器）。单文件检查可用 `bun test <test-file>`。
- CLI runtime：`bun test apps/cli/src/runtime*.test.ts apps/cli/src/managed-provenance.integration.test.ts packages/server-core/src/sessions/cli-execution-authority.test.ts`（真实 server + Pi worker；应为 0 fail）。
- CLI managed：`bun test apps/cli/src/managed-controlled.integration.test.ts apps/cli/src/managed-lifecycle.integration.test.ts packages/shared/src/credentials/__tests__/desktop-managed-proxy.test.ts`（真实 Broker/proxy/Admin client + HTTP fixtures；应为 0 fail，不能作为真实计费验收）。
- 画布数据链路回归：`bun test packages/server-core/src/sessions/tool-payload-integrity.test.ts packages/server-core/src/sessions/genui-generation.integration.test.ts packages/shared/src/sessions/__tests__/jsonl-genui-path-recovery.test.ts apps/electron/src/renderer/components/app-shell/__tests__/genui-webview-lifecycle.test.ts`（应为 4 pass、0 fail；真实 Electron 渲染验证：`bun apps/electron/e2e/poo161-canvas-recovery/run.mjs`，cwd=/ 下写端完整性/读端恢复/三入口渲染/重启恢复，ALL PASS 为通过线）。
- 上下文用量报告：`bun run context:report <会话目录|工作区目录|.jsonl 路径>`（POO-351，只读分析 `.pi-sessions/*.jsonl` 的 token 用量与缓存命中率；`--json` 机器可读，`--compare <关闭态路径> <开启态路径>` 两态对比，`--capture <interceptor.log>` 输出请求体四类字符占比，不输出内容）。

### 定向门禁与全量铁律

- 单功能修复走定向门禁：`bun scripts/run-directed-tests.ts --since <基线>`（映射表 `scripts/test-lane-map.json` 前缀命中，映射不到的改动回落快速泳道全集——宁多勿漏）。
- 多卡合并的列车发布门禁必须一次全量隔离套件（`bun run test`，铁律——12-18 v0.78.0 教训），不用定向替代。

### 同一候选只补红（结果缓存，POO-494）

- 泳道结果与全量日志缓存在 `.gate-cache/<指纹>/`（指纹=被测树内容寻址——临时索引 `git add -A` 后 `write-tree` 的内容树哈希+bun.lock 内容，同内容同指纹：脏树跑绿后 commit 内容不变不重跑，任何被测文件内容变化即换指纹全重跑；见 `scripts/gate-cache.ts`）；同指纹重跑绿泳道跳过、红泳道重跑；指纹不可用或缓存层故障一律退化全跑（禁用缓存，绝不退化成全跳）。

## 回报纪律

按入口「每次都要守的」第 4 条执行：门禁/测试输出只回传四字段（总结论/通过数/失败清单/日志路径），全量日志一律落盘，不进上下文。

## 已知坑

首批 4 条经用户裁决落入（2026-12-26，POO-572）；后续按入口「任务收尾」机制补录，每条带日期与出处。

### 1. 「整体红、单跑绿」先做环境对照（2026-12-26，POO-549）

门禁红随本机环境状态而非代码（该例：会话模块单测曾读真实 `~/.polo-ai`，档案状态污染结果；同族先例 POL-336）。判据：整组红但逐个单跑全绿、期间无代码变化 → 先怀疑环境与夹具（隔离配置目录、共享状态、并行负载），做最小环境对照后再定位代码，不按一行红就回滚。

### 2. 并行负载下的假红判据（2026-12-25/26，POO-532/547）

首跑失败、空载恒过 = 疑似负载假红；先串行/单文件复跑再定性，不改阈值。同类已实证：重集成与 isolated 计时用例负载红、polo-admin 侧 9 族并发 Postgres 死锁假红。

### 3. 泳道 runner 分块超时死锁（2026-12，POO-518 起）

分块同步等待子进程撞 30 秒超时后 runner 自身死锁，现象是「测试进程被杀后运行器卡住不动」。处置：按精确 PID 收尾后重跑该泳道（同指纹下绿泳道自动跳过，不会全量重跑；看门狗在 `scripts/run-test-lanes.sh`）。

### 4. `scripts/` 不在门禁 typecheck 范围（2026-12，POO-549 发现 dev 既有 4 处类型错）

scripts 下的类型错误不红门禁、会越积越多。根 tsconfig 的 include 只有 `src/**/*`，裸跑 `bunx tsc --noEmit` 查不到 scripts；逐文件 `bunx tsc --noEmit scripts/<文件>` 只能做无项目上下文的基本自检。是否把 scripts 扩进门禁范围另立卡裁决。

## 诊断开关（回合运行时，POO-479）

- 回合运行时调试：给 pi worker 子进程设 `POLO_TURN_RUNTIME_DEBUG=1`（worker env 继承自主进程，见 `buildPiSubprocessEnvironment`）打开 `packages/pi-agent-server` session-server 的 stderr 回合运行时日志——每次模型请求的输出上限下发/结束/升降档、看门狗与整理链路。默认静默；不影响 stdout 的 JSONL 协议。注意该变量只对桌面 worker 成立：CLI invocation-scoped worker 的继承环境走 runtime-env 白名单（`packages/shared/src/utils/runtime-env.ts` 的 `SAFE_RUNTIME_ENV_KEYS`），`POLO_TURN_RUNTIME_DEBUG` 会被剥掉。
- 回合运行时参数覆盖：`POLO_TURN_RUNTIME_PARAMS`（JSON 对象，键为 `packages/pi-agent-server/src/turn-runtime/params.ts` 里的毫秒常量，值必须为正数）在生产同样生效——worker 每次解析参数时都会读取，用于校准/诊断时临时收紧或放宽看门狗与截止常量。风险：错误的值会直接改变回合判定（如首事件超时调得过长会让无响应回合挂着、调得过短会误杀健康长生成），它不是用户设置，也不进界面；非法 JSON、未知键与非正数一律忽略并回落默认值。与 `POLO_TURN_RUNTIME_DEBUG` 一样，CLI invocation-scoped worker 会把它剥掉，只有桌面 worker（以及直接以完整环境启动的测试子进程）能看到。

## 由机器把守的部分

- 泳道清单、串行超时与看门狗：`scripts/run-test-lanes.sh`。
- 定向映射：`scripts/test-lane-map.json`，由 `scripts/run-directed-tests.ts` 读取。
- 结果缓存的指纹与只补红：`scripts/gate-cache.ts`。
- 发布门禁的唯一入口：`scripts/release-gate.sh`（用法见发版技能）。
