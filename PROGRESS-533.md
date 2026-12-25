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
