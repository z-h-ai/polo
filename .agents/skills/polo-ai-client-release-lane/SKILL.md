---
name: polo-ai-client-release-lane
description: polo 客户端仓库「发版」这一步的规定——取号发车：发版门禁的唯一入口、发号器用法（收尾、续跑、作废、看谁在发、交还窗口）、撞线规则与整条机制的回退。用户说发版、发一个版本、上生产、热修、看谁在发、交还窗口，或要回退发号机制时，先读本文。
---

# polo 发版（取号发车）

规定「发版」这一步在本仓怎么做。入口（`AGENTS.md`）只留一句指路与不得绕过项，细则都在这里。通用的发布编排（切发布分支、合并、盯 CI）在全局技能 `git-flow-release`；本文件只写本仓特有的规定。

## 何时用

- 要发版、热修，或看现在谁在发、窗口有没有交还。
- 发版收尾中途断了要续跑，或要作废重发。
- 要回退整条发号机制。

## 这一步要做什么

1. 过门禁：发布门禁的唯一入口是 `scripts/release-gate.sh`，无参数全量绿才算门禁过。
2. 取号发车：`git-flow-release-finish "<发布说明>"`（热修用 `git-flow-hotfix-finish`）。
3. 中途断了：重跑 `git-flow-release-finish --resume "<发布说明>"` 接着发。
4. 上线核验：三件套全过——CI success ＋ 更新通道版本翻转 ＋ 三平台更新包探测可达（对应 `.release-lane.json` 的三项自动核验：通道版本/CI/产物 URL）——然后 `git-flow-release-finish --done` 交还窗口。发号器的自动交还开启时，由机器核验并自动 `--done`＋飞书通报；未开启时人工核验后手动 `--done`（核验的自主/必问边界见验收技能 `../polo-ai-client-acceptance-facts/SKILL.md`）。

完成的标志：已上线、上线核验三件套全过、窗口已用 `--done` 交还。

各步的规则与例外见下面各节。

## 门禁

- 门禁唯一入口是 `scripts/release-gate.sh`：无参数全量绿才算门禁过（`--list`/`--only` 只用于查看与单步复跑，不算门禁过）。测试怎么跑见测试门禁技能（`../polo-ai-client-test-gates/SKILL.md`）。

## 发号器的用法与规则

- 发版只走 `git-flow-release-finish "<发布说明>"`（热修用 `git-flow-hotfix-finish`；不在发布分支的目录里收尾时带 `--release=<发布分支>`）。
- 号由发号器在收尾那一刻分配；发布分支名里预写的号只是预测。同一时间只有一个版本在发，别人在发时会直接告诉你等谁。
- 收尾时如果分支上预写的号与发出的号不同，发号器会改写版本文件并停下：做完随版本号变化的收尾后，用 `git-flow-release-finish --resume "<发布说明>"` 接着发。推送后任何一步断掉，也是重跑 `--resume`。
- CI 失败重跑 failed，不换号；要改内容用 `git-flow-release-finish --abandon` 作废后重来（号已经推出去就作跳号，没推出去不作跳号）。
- 看谁在发：`git-flow-release-finish --status`。上线核验三件套（CI success ＋ 更新通道版本翻转 ＋ 三平台更新包 206 可达）全过后必须 `git-flow-release-finish --done` 交还。不交还的后果：已上线的版本，下一个版本取号时会自动交还；没上线的版本，下一个版本要等它超时（且没有 CI 在跑）才能接管。
- 有发布运行在排队、进行中或等生产放行时不能接管别人的窗口；出口是拒绝或取消那条运行。

## 不得绕过

- 不要自己挑版本号、不要手工打或推 `v*` tag；已发的 tag 不挪也不删（推送检查会拦）。

## 已知坑

- **清理门禁/发布相关进程禁用 pkill 模式（2026-12-25，POO-549）**：`pkill -f release-gate.sh` 一类按名字匹配的清理会误杀他线正在跑的门禁包装进程（实证报废过一次裁决）。清自己的进程按确切 PID 收；发现他线在途门禁只报告不杀。

## 回退整条发号机制

- 把 `.release-lane.json` 的 `enabled` 改成布尔值 `false`（不能写成字符串）并合入 dev 与 main。推送检查读的是工作区里的那份；发布前校验读的是那次流水线检出的那份（推送触发时是 tag 提交里的，恢复草稿时是分发分支上的），所以必须合入才对 CI 生效。回退需要本机有 node。
- `.release-lane.json` 的 `online_version` 先直连更新服务器 `111.230.240.195`（gz-coolify-main）再走域名解析；更新服务器迁移后改这里。
