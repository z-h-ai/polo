# Polo AI 开发指引

本文件是仓库级开发指引的唯一入口，只写两样：每次会话都要知道的事，以及「流程走到哪一步，先读本仓的哪份规定」。具体做什么、怎么算做完，都规定在技能（`.agents/skills/`）里，走到那一步再读，不提前占上下文。`CLAUDE.md` 是指向本文件的相对软链接。

Polo AI 桌面客户端（Electron）的 monorepo。安装与启动见 `README.md`。

## 流程走到哪一步，先读哪份

| 走到这一步 | 先读 |
|---|---|
| 把想法写成需求、写 Spec、定产品取舍 | `docs/client-journey-review/spec.md`（客户端产品规则）；方向原则见 `.agents/skills/polo-ai-client-product-principles/SKILL.md` |
| 把想法落成卡：建卡、写卡文、拆批次、卡收尾 | `.agents/skills/polo-ai-client-card-craft/SKILL.md` |
| 定方案、落代码级计划 | 下方「按改动范围阅读」里对应目录的 `AGENTS.md` |
| 拆活派工：子代理/实现工人、并行波次、接手中断 | `.agents/skills/polo-ai-client-orchestration/SKILL.md` |
| 实现：改界面、加页面、动样式或组件 | `.agents/skills/polo-ai-client-design-system/SKILL.md`，并核对适用范围与来源绑定 |
| 改跨仓契约、API 语义、工具描述与 skill 包文本、错误码 | `.agents/skills/polo-ai-client-contract/SKILL.md` |
| 自检：跑测试、判断该跑多少 | `.agents/skills/polo-ai-client-test-gates/SKILL.md` |
| 审查 diff、按审查意见修、裁决评审分歧、把关合并 | `.agents/skills/polo-ai-client-review/SKILL.md` |
| 验收（发布前后）：起验收实例、取验收账号、跑 E2E | `.agents/skills/polo-ai-client-acceptance-facts/SKILL.md` |
| 发版：取号发车、热修、交还窗口 | `.agents/skills/polo-ai-client-release-lane/SKILL.md` |
| 排障取证、监控告警、反馈码排查、定环境/代码/配置 | `.agents/skills/polo-ai-client-diagnosis/SKILL.md` |
| 调试怪现象、命令行为诡异、打包或启动异常 | `.agents/skills/polo-ai-client-engineering-gotchas/SKILL.md` |

不走上面流程的一类事：涉及子域名、DNS、腾讯轻量服务器（gz-coolify-main，111.230.240.195）、Coolify、部署链路的改动，动手前必读 `~/.agents/skills/z-h-ai-infra/SKILL.md`（硬性规则）与 `~/zeabur-migration/INFRA-PLAYBOOK.md`（完整运维手册）；核心三条见「不得绕过」。

## 按改动范围阅读

| 要改什么 | 先读 |
|---|---|
| Electron 主进程、preload、renderer | `apps/electron/AGENTS.md`（命令、进程模型、渲染状态、自定义 ESLint 规则、i18n） |
| 打包资源、发布说明 | `apps/electron/resources/AGENTS.md` |
| 公共类型与轻量工具 | `packages/core/AGENTS.md` |
| Agent、配置、凭据、会话、国际化 | `packages/shared/AGENTS.md`（硬规则、i18n 命名与校验、`queryLlm` 契约） |
| RPC 与会话管理；Pi 子进程 | `packages/server-core/`、`packages/pi-agent-server/`（无单独指引） |

目录级指引同样以各自的 `AGENTS.md` 为主，修改时只维护那份主文档。

## 最小命令

以下命令在仓库根目录执行，具体定义以 `package.json` 为准：开发 `bun run electron:dev`；构建 `bun run electron:build`；类型检查 `bun run typecheck:all`；Lint `bun run lint`；测试 `bun run test`。其余测试与诊断命令见 `.agents/skills/polo-ai-client-test-gates/SKILL.md`。

## 每次都要守的

1. 按改动范围运行检查，分别报告代码检查、实际运行和产品验收结果。
2. 工具输入与结果属于协议数据，包含可执行 HTML、命令与文件地址；会话层不得为了显示而改写其中的路径或模型标识。路径缩短只用于展示副本，不进入持久化或事件载荷。存储便携化与有明确旧格式边界的读取迁移由会话存储层统一处理，不能靠前端猜路径或放宽主进程安全门恢复。
3. 助手需要用本机文件时，把文件的位置交给本地工具处理，文件内容不经过模型。
4. 门禁/测试输出只回传四字段（总结论/通过数/失败清单/日志路径），全量日志一律落盘，不进上下文。
5. 密钥不进仓。

## 不得绕过

- 版本号只由发号器分配：不要自己挑版本号、不要手工打或推 `v*` tag；已发的 tag 不挪也不删（推送检查会拦）。
- 验收实例不要用 `bun run electron:dev` 起。
- 基础设施三条：新子域名必须"双登记"（阿里云 alidns 生效解析 + 腾讯 DNSPod 登记，缺一可能被腾讯侧拦截）；CI 部署走 `https://deploy.z-h-ai.com` + token，禁止回退 SSH 传输；禁止给腾讯 CWP 加地区登录白名单（会把真实入侵静音）。

## 任务收尾：把学到的沉淀回规范

本仓的项目技能是政策，会随项目迭代变化，不是一次性写定的。完成一个开发任务（或一次迭代收尾）后自查一次：这次踩的坑、确立的新做法，对应上面哪份技能或文档？判据与做法：

- 代码里能读出来的不写；同一件事第二次出现才写，事故级的坑不受此限。
- 能复现、不含取舍的坑：直接补进对应技能（如测试门禁技能的已知坑），并留证据与出处。
- 要规定「以后都怎么做」的新规则：先列候选问用户，不擅自定。
- 入口只放指针，细则放技能；一处事实只写一个地方。必须每次都成立的规则不靠文字，仍由发号器、门禁脚本等机器把守。

## 设计素材的维护时机

设计系统技能曾用名 `polo-client-design-system`，2026-12 改名；旧名只保留在历史文档（`docs/client-journey-review/**`、`docs/plans/**`）里，不改写。

在最终 main 集成候选锁定验收之前、依赖设计素材的新任务锁定依据之前，调用项目设计系统技能的维护入口（`.agents/skills/polo-ai-client-design-system/references/usage-playbook.md`）。只读检查；过期才在候选修源再生。维护不自动提交、push、tag 或发版。
