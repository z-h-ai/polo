# Polo AI 开发指引

本文件是仓库级开发指引的唯一主文档；`CLAUDE.md` 是指向本文件的相对软链接。
目录级指引同样以各自的 `AGENTS.md` 为主，修改时只维护主文档。

## 按修改范围阅读

- Electron 主进程、preload、renderer：[apps/electron/AGENTS.md](apps/electron/AGENTS.md)。
- 公共类型与轻量工具：[packages/core/AGENTS.md](packages/core/AGENTS.md)。
- Agent、配置、凭据、会话与国际化：[packages/shared/AGENTS.md](packages/shared/AGENTS.md)。
- `packages/server-core/` 负责 RPC 和会话管理；`packages/pi-agent-server/` 负责 Pi 子进程。
- 打包资源目录的专用说明见 `apps/electron/resources/AGENTS.md`。

## 常用命令

以下命令在仓库根目录执行，具体定义以 `package.json` 为准：

- 开发：`bun run electron:dev`。
- 构建：`bun run electron:build`。
- 测试：`bun run test`（POO-344 起为三层泳道：journeys 串行 isolate → 重集成文件串行 60s 超时 → 其余并行快跑；清单与看门狗见 `scripts/run-test-lanes.sh`）。环境敏感集成族（真实 CLI/服务子进程链）不进门禁：单独跑 `bun run test:integration`（需安静机器）。单文件检查可用 `bun test <test-file>`。
- CLI runtime：`bun test apps/cli/src/runtime*.test.ts apps/cli/src/managed-provenance.integration.test.ts packages/server-core/src/sessions/cli-execution-authority.test.ts`（真实 server + Pi worker；应为 0 fail）。
- CLI managed：`bun test apps/cli/src/managed-controlled.integration.test.ts apps/cli/src/managed-lifecycle.integration.test.ts packages/shared/src/credentials/__tests__/desktop-managed-proxy.test.ts`（真实 Broker/proxy/Admin client + HTTP fixtures；应为 0 fail，不能作为真实计费验收）。
- 类型检查：`bun run typecheck:all`。
- Lint：`bun run lint`。
- 回合运行时调试（POO-479）：给 pi worker 子进程设 `POLO_TURN_RUNTIME_DEBUG=1`（worker env 继承自主进程，见 `buildPiSubprocessEnvironment`）打开 `packages/pi-agent-server` session-server 的 stderr 回合运行时日志——每次模型请求的输出上限下发/结束/升降档、看门狗与整理链路。默认静默；不影响 stdout 的 JSONL 协议。注意该变量只对桌面 worker 成立：CLI invocation-scoped worker 的继承环境走 runtime-env 白名单（`packages/shared/src/utils/runtime-env.ts` 的 `SAFE_RUNTIME_ENV_KEYS`），`POLO_TURN_RUNTIME_DEBUG` 会被剥掉。
- 回合运行时参数覆盖（POO-479）：`POLO_TURN_RUNTIME_PARAMS`（JSON 对象，键为 `packages/pi-agent-server/src/turn-runtime/params.ts` 里的毫秒常量，值必须为正数）在生产同样生效——worker 每次解析参数时都会读取，用于校准/诊断时临时收紧或放宽看门狗与截止常量。风险：错误的值会直接改变回合判定（如首事件超时调得过长会让无响应回合挂着、调得过短会误杀健康长生成），它不是用户设置，也不进界面；非法 JSON、未知键与非正数一律忽略并回落默认值。与 `POLO_TURN_RUNTIME_DEBUG` 一样，CLI invocation-scoped worker 会把它剥掉，只有桌面 worker（以及直接以完整环境启动的测试子进程）能看到。
- 上下文用量报告：`bun run context:report <会话目录|工作区目录|.jsonl 路径>`（POO-351，只读分析 `.pi-sessions/*.jsonl` 的 token 用量与缓存命中率；`--json` 机器可读，`--compare <关闭态路径> <开启态路径>` 两态对比，`--capture <interceptor.log>` 输出请求体四类字符占比，不输出内容）。
- 画布数据链路回归：`bun test packages/server-core/src/sessions/tool-payload-integrity.test.ts packages/server-core/src/sessions/genui-generation.integration.test.ts packages/shared/src/sessions/__tests__/jsonl-genui-path-recovery.test.ts apps/electron/src/renderer/components/app-shell/__tests__/genui-webview-lifecycle.test.ts`（应为 4 pass、0 fail；真实 Electron 渲染验证：`bun apps/electron/e2e/poo161-canvas-recovery/run.mjs`，cwd=/ 下写端完整性/读端恢复/三入口渲染/重启恢复，ALL PASS 为通过线）。

## 来源与验证

- 安装与启动说明见 `README.md`，目录内的具体约定见上述开发指引。
- 客户端产品规则见 `docs/client-journey-review/spec.md`；UI 任务读取
  `.agents/skills/polo-ai-client-design-system/SKILL.md` 并核对适用范围与来源绑定。
- 设计系统技能曾用名 `polo-client-design-system`，2026-12 改名；旧名只保留在历史文档（`docs/client-journey-review/**`、`docs/plans/**`）里，不改写。
- 在最终 main 集成候选锁定验收之前、依赖设计素材的新任务锁定依据之前，调用项目设计系统 Skill 的维护入口（`references/usage-playbook.md`）。只读检查；过期才在候选修源再生。维护不自动提交、push、tag 或发版。
- 按改动范围运行检查，分别报告代码检查、实际运行和产品验收结果。
- 工具输入与结果属于协议数据，包含可执行 HTML、命令与文件地址；会话层不得为了显示而改写其中的路径或模型标识。路径缩短只用于展示副本，不进入持久化或事件载荷。存储便携化与有明确旧格式边界的读取迁移由会话存储层统一处理，不能靠前端猜路径或放宽主进程安全门恢复。
- 助手需要用本机文件时，把文件的位置交给本地工具处理，文件内容不经过模型。

## 基础设施与域名（z-h-ai.com）

涉及子域名、DNS、腾讯轻量服务器（gz-coolify-main，111.230.240.195）、Coolify、部署链路的改动，动手前必读：

- 硬性规则（skill）：`~/.agents/skills/z-h-ai-infra/SKILL.md`。
- 完整运维手册：`~/zeabur-migration/INFRA-PLAYBOOK.md`。

核心三条：新子域名必须"双登记"（阿里云 alidns 生效解析 + 腾讯 DNSPod 登记，缺一可能被腾讯侧拦截）；CI 部署走 `https://deploy.z-h-ai.com` + token，禁止回退 SSH 传输；禁止给腾讯 CWP 加地区登录白名单（会把真实入侵静音）。

## 验收（发布前与发布后）
- 一切验收先读 `.agents/skills/polo-acceptance-facts/SKILL.md`（自主/必问边界、起跑自检八项、账号与隔离三件套）；验收实例不要用 `bun run electron:dev` 起。
- 绿单内自主执行不打扰人（staging 只读查询、配置点亮、计费核验、数据准备、证据采集、清场）；红单才找用户（真机专属项、生产放行、删共享/生产数据、花钱或注册外部账号、生产配置写入），攒批问、不逐条问。
- E2E 起跑前过八项预检，不过不起跑；staging 与后台核验配方在同目录 `references/`（密钥不进仓）。逐项证据与回执按 `references/evidence-and-report.md`。
- 验收实例对系统浏览器的 openExternal 一律由 launch wrapper 录制不真开（openExternal 造成的浏览器新页为零，记录在实例 `run/open-external.jsonl`；已知局限：`shell.openPath` 打开本地文件可落到默认浏览器，不在护栏内）；浏览器腿走验收浏览器入口起停 Chrome for Testing（一次性身份目录，用完由入口正常关闭并删目录，不借用用户的 Chrome 程序，入口 `apps/electron/e2e/live-admin/acceptance-browser.ts`）；用户 Chrome 遗留验收页用 `scripts/close-acceptance-chrome-tabs.ts`（默认 dry-run，只关 staging 验收遗留页）清理。

### 门禁分层与结果复用（POO-494）
- 单功能修复走定向门禁：`bun scripts/run-directed-tests.ts --since <基线>`（映射表 `scripts/test-lane-map.json` 前缀命中，映射不到的改动回落快速泳道全集——宁多勿漏）。
- 多卡合并的列车发布门禁必须一次全量隔离套件（`bun run test`，铁律——12-18 v0.78.0 教训），不用定向替代。
- 同一候选只补红：泳道结果与全量日志缓存在 `.gate-cache/<指纹>/`（指纹=被测树内容寻址——临时索引 `git add -A` 后 `write-tree` 的内容树哈希+bun.lock 内容，同内容同指纹：脏树跑绿后 commit 内容不变不重跑，任何被测文件内容变化即换指纹全重跑；见 `scripts/gate-cache.ts`）；同指纹重跑绿泳道跳过、红泳道重跑；指纹不可用或缓存层故障一律退化全跑（禁用缓存，绝不退化成全跳）。
- 门禁/测试输出只回传四字段（总结论/通过数/失败清单/日志路径），全量日志一律落盘，不进上下文。

## 发版（取号发车）
- 门禁唯一入口是 `scripts/release-gate.sh`：无参数全量绿才算门禁过（`--list`/`--only` 只用于查看与单步复跑，不算门禁过）。
- 发版只走 `git-flow-release-finish "<发布说明>"`（热修用 `git-flow-hotfix-finish`；不在发布分支的目录里收尾时带 `--release=<发布分支>`）。不要自己挑版本号、不要手工打或推 `v*` tag；已发的 tag 不挪也不删（推送检查会拦）。
- 号由发号器在收尾那一刻分配；发布分支名里预写的号只是预测。同一时间只有一个版本在发，别人在发时会直接告诉你等谁。
- 收尾时如果分支上预写的号与发出的号不同，发号器会改写版本文件并停下：做完随版本号变化的收尾后，用 `git-flow-release-finish --resume "<发布说明>"` 接着发。推送后任何一步断掉，也是重跑 `--resume`。
- CI 失败重跑 failed，不换号；要改内容用 `git-flow-release-finish --abandon` 作废后重来（号已经推出去就作跳号，没推出去不作跳号）。
- 看谁在发：`git-flow-release-finish --status`。上线并核验更新通道后必须 `git-flow-release-finish --done` 交还。不交还的后果：已上线的版本，下一个版本取号时会自动交还；没上线的版本，下一个版本要等它超时（且没有 CI 在跑）才能接管。
- 有发布运行在排队、进行中或等生产放行时不能接管别人的窗口；出口是拒绝或取消那条运行。
- 回退整条发号机制：把 `.release-lane.json` 的 `enabled` 改成布尔值 `false`（不能写成字符串）并合入 dev 与 main。推送检查读的是工作区里的那份；发布前校验读的是那次流水线检出的那份（推送触发时是 tag 提交里的，恢复草稿时是分发分支上的），所以必须合入才对 CI 生效。回退需要本机有 node。
- `.release-lane.json` 的 `online_version` 先直连更新服务器 `111.230.240.195`（gz-coolify-main）再走域名解析；更新服务器迁移后改这里。
