# POO-666 飞书全链自主验收旅程 — 新建机器人到聊天闭环

隔离验收实例里由 Agent 全程自助走通飞书两条连接路（真新建机器人→授权→连接；固定验收
机器人走「选已有」），再用飞书网页版给机器人发文字/图/引用，验证到达、建会话、回复
送达、表情加上又撤掉，最后自动停用并删除本轮自建机器人。Plan：`~/reports/2026-12-31-connector-phase2/plan-666.md`（r1 锁定）。

## Run

从仓库根（**只走 launch.ts 起停，绝不用 `bun run electron:dev`；实例根不用 /tmp**）：

```sh
# 1) 建 run + 预检（步骤 01；预检九项＝首项执行位＋八项环境，带 --require-feishu-fullchain，夹具①自动备份）
bun apps/electron/e2e/poo666-fullchain/run.mjs preflight \
  --evidence-dir /Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-666/<运行编号> \
  --instance 66 --instance-root ~/polo-acceptance --account enterprise \
  --admin-url https://staging.admin.z-h-ai.com/

# 2) 循环：next →（退 4 时）Agent 按 AGENT-STEPS.md 做浏览器步、写结果文件 → 再 next
bun apps/electron/e2e/poo666-fullchain/run.mjs next --evidence-dir <同上> ...

# 选已有路（ACC-02）需要：
... next --fixed-bot <固定验收机器人显示名>

# 3) 中止 / 择日清理 / 两轮比对 / 重渲染报告
bun apps/electron/e2e/poo666-fullchain/run.mjs abort --evidence-dir <E>
bun apps/electron/e2e/poo666-fullchain/run.mjs cleanup --app <appId> --marker <完整标记> --evidence-dir <E>
bun apps/electron/e2e/poo666-fullchain/run.mjs compare <dirA> <dirB>
bun apps/electron/e2e/poo666-fullchain/run.mjs report --evidence-dir <E>
```

通用参数：`--evidence-dir <E>`（**必须在工作树外**，缺省 polo-dir/.task/acceptance 下）、
`--instance <N>`（缺省 66）、`--instance-root <根>`（缺省 `~/polo-acceptance`）、
`--account <档案>`（缺省 enterprise）、`--admin-url <staging 地址>`（缺省 staging，生产地址
会被 launch 硬检查拒绝）、`--admin-base <域>`（缺省 `zhihui-ai.feishu.cn`）、
`--fixed-bot <名>`（ACC-02 必填）、`--max-turns`（缺省 6）、`--delete-orphans`。

## 退出码（所有子命令一致）

| 码 | 含义 |
|---|---|
| 0 | 全绿 / 完成 |
| 1 | 有检查未过（ok!==true 即红；ok:null=not_run 不算绿） |
| 2 | 前置不满足且未起任何东西（预检 blocked、SPACE_MISMATCH、用法错误） |
| 3 | 红单需人（`NEED_USER:*`，stdout 给出只差什么；如 `iab_feishu_login`、`auth_window_login`） |
| 4 | 已写出 handoff，等 Agent 结果文件（仅 next） |
| 5 | 仍有带标记的测试应用残留（清理未完成，stdout 给人工兜底步骤） |

退出码跟随检查结果，不跟随进程成败（防假绿洞，poo578 同款）；结果文件缺失/截断/
schema 不合法一律判红。

## 证据文件（E = --evidence-dir）

- `E/state.json` — 状态机游标与元数据（崩溃后从它续跑）。
- `E/checks-log.jsonl` — 检查流水（追加式；results 由它汇总）。
- `E/handoff/<NN>-<name>.json` — 给 Agent 的浏览器操作卡（page function 源码内联，只复制执行）。
- `E/agent/<NN>-<name>.json` — Agent 写回的观测结果（schema 见 state.validateAgentResult）。
- `E/created-app.json` — 本轮自建应用凭据（步骤 08 立即落盘；**后续任何崩溃都凭它清理**）。
- `E/preflight.json`、`E/results.json`、`E/REPORT.md`、`E/checks-log.jsonl`。
- `E/polo/*.png`（Polo 主窗截图）、`E/feishu/*.json`（快照/时间线）、`E/admin/*.json`。
- `E/fixture-backup/` — 夹具①防覆盖三步之①的整树备份 + 夹具 appId 基准。
- Polo 登录腿的 `browser.json` 由 browser-login-real（验收浏览器入口）照常产出；
  **飞书腿不伪造 browser.json**，结果文件记 `browser:'zcode-iab'`。

## 步骤序列（编号即 handoff/证据前缀）

01 preflight（脚本）→ 02 instance-up（脚本：起 --seed-connectors → 登录 → 空间硬核对 →
连接器页 → 断开烧播种身份）→ 03 H01（Agent：网页版预检+后台清单）→ 04-08（脚本：点+ →
授权窗 → 创建页改名加标记双读回 → 授权 → 结算五项 → 身份落点+created-app）→
09 H02 / 10 H03 / 11 H04（Agent：发文字/发图+补一句话/引用）→ 12 chat-verify（脚本：
双向证据判定）→ 13 断开（脚本）→ 14/16 H05 resolve+destroy（Agent 两段式清理）→
15/17 核对（脚本：三源 appId、allow-list、清单差分）→ 18 选已有+结算（脚本）→
19 H06（Agent：T4 一轮）→ 20 固定轮判定 → 21 finalize（stop+回采+夹具防覆盖三步②③）。

## 红线与边界

- **只删本轮自建、名字带本 run 完整标记（`POO666-<YYMMDD>-<HHMM>`）的应用**；存量机器人
  （含「wow飞书cli」`cli_aa66d25dcef81c10`）绝不碰（allow-list 硬编码 + H01 清单并入）。
- 隔离实例红线：只走 `launch.ts` 起/停；生产地址永不作验收目标；实例根不用 /tmp。
- 新建路必须在 stop 前产品内断开（步骤 13），防测试机器人身份回采盖掉夹具①；stop 后
  按「备份→夹具 appId 实跑比对→不一致复原」三步核对。
- 测试机器人建在验收测试租户；H01 租户域核对不过即停，不读工作租户数据。
- 读回门禁：创建页名称写入后双读回逐字相等才点创建——**绝不创建无标记应用**。
- 三源 appId（身份目录 auth status＝创建后授权窗 URL＝后台清单 id）全等才发销毁 handoff。
- 飞书网页版登录态过期 = 红单找人（`NEED_USER:iab_feishu_login`）；授权窗登录态缺失
  同理（`NEED_USER:auth_window_login`）。请人前把其余步骤准备到「只差登录」。
- 实例带播种副本连续运行超 2 小时会触发令牌刷新作废夹具①原件——起跑后尽快断开（步骤 02）。

## 单元测试与类型检查

- 本目录单测：`bun test apps/electron/e2e/poo666-fullchain/lib/`（全部纯离线：happy-dom
  页面样本 + 注入 runner；不真跑 CLI、不连飞书、不起实例）。
- typecheck/lint 不含 e2e 子目录，单独跑：
  `bunx tsc --noEmit -p apps/electron/e2e/poo666-fullchain/tsconfig.json`。
  已知唯一残留：`live-admin/launch.ts:2335` 的既有类型洞（`--all` 发现式收尾的
  StopResult 字面量缺 recaptured 两字段，基线 bc71b1e76 就存在、本卡未触碰该文件；
  仓内 typecheck/lint 均不含 e2e，故此前从未暴露）——本目录 lib/** 全部干净。

## 文件

- `run.mjs` — 薄入口（仅 import lib/cli.ts）。
- `lib/cli.ts` — 子命令解析与退出码；`lib/journey.ts` — 脚本步实现与 handoff 构建。
- `lib/state.ts` — 状态机/证据布局/结果校验/断点续跑；`lib/checks.ts` — 检查记录、
  results/REPORT、ACC 映射、compare。
- `lib/naming.ts` — 标记/机器人名/四条文案（逐字固定）；`lib/instance.ts` — 起停与
  Polo 登录腿（自己驾驭选空间步）；`lib/polo-drive.ts` — 主窗 CDP（连接器页/卡/断开/空间）；
  `lib/auth-window-drive.ts` — 授权窗 CDP（URL 白名单附着/创建页双读回/选已有）；
- `lib/polo-evidence.ts` — diag/连接记录/session/出站判定；`lib/identity.ts` — 身份目录与
  auth status 解析（不回显令牌）；`lib/feishu-web-recipes.ts` — 网页版 page functions
  （选择器版本化，失败结构化留证）；`lib/feishu-admin-cleanup.ts` — 后台清理 allow-list
  与差分。
- `fixtures/dom-samples/` — 脱敏 DOM 样本（单测钉 page function；活页校准时更新）；
  `fixtures/polo/` — diag/会话/出站样本；`fixtures/media/` — 样本图与生成脚本。
- `AGENT-STEPS.md` — 给 Agent 的逐步浏览器操作卡。

## 已知边界（U8 前）

- 真机/活页校准一律未做：全部 page function 选择器以 `SELECTOR_VERSION='2026-12-29'`
  版本化，正确性由 fixtures/dom-samples 的 happy-dom 单测钉；活页校准（U8）发现改版时
  更新版本号与样本，先红后绿。
- 发图注入可行性、创建后授权窗 URL 是否暴露 appId、真实 auth status 信封 appId 字段名、
  「选已有」页面流程、创建页名称框选择器/长度限制——开工前实测项（Plan 已列），U8 阶段
  实测后钉死；取不到时按 plan 的替代三源/降级裁决路径走。
- ACC 判定钉 664 表情 DOM 与 665 图片落盘布局：相应检查已就位，等三卡合入后补样本用例。
