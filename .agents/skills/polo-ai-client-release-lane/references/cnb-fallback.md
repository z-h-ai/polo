# CNB 测试段备援（POO-623）启用配方与分工

GitHub 不可用（Actions 排队遥遥无期、组织预算拦私有仓、断链事故）时，测试段门禁可以搬到 CNB（腾讯云原生构建）跑。权威依据：卡 POO-621（2026-12-30 定案：CNB 实际接线，**GitHub 不可用时用户可选**在 CNB 跑测试段）；链路实现：`.cnb.yml`（测试段流水线，只有 push 事件）＋`scripts/release-gate-cnb.ts`（直推＋认领构建＋轮询）。主链不动——CNB 是备援，不自动切，启用权在用户。

## 何时选 CNB（用户选择面）

| 情形 | 选什么 |
| --- | --- |
| GitHub 可达（常态） | 主力链：本地门禁 / POO-622 云门，CNB 不参与 |
| GitHub Actions 被预算拦、排队不可用，但 git 推 GitHub 仍通 | 等主力线自愈或 POO-622 的口径；CNB 是选项之一，由用户明说 |
| GitHub 整体断链（推不上去） | 测试段→CNB 备援；构建/发布→POO-589 本机链（见下分工表） |
| 只想多一轨证据（非断链） | 可以；CNB 轮次是普通测试轮，不替代门禁判定 |

选择方式是显式动作：跑 `bun scripts/release-gate-cnb.ts` 就是用户在选 CNB，没有任何自动 fallback 逻辑。

## 分工表（与备用发版链 POO-589）

| 面 | 归属 | 载体 |
| --- | --- | --- |
| 测试段门禁备援（validate:ci、三泳道、逐文件隔离） | **本卡（POO-623）** | CNB Linux runner，`.cnb.yml` 三段流水线 |
| 构建与发布通道备援（十资产、签名公证、publish） | **POO-589 本机链** | `scripts/local-release-lane.ts`（甲 github-draft / 乙 server-direct） |
| mac 专属段（云端不做沙箱审计——定案 Q4，随本地门禁退役的时点见 POO-621；打包启动探针） | 不在 CNB——CNB 无 mac 机器 | 主力链 GitHub mac runner 或本机 |
| **GitHub 全断场景拼图** | 测试段走 CNB ＋ 构建发布走 POO-589 **乙模式**（server-direct） | 两卡各管一段 |

**乙模式口径（POO-621 r2.1 定案措辞）**：乙模式不经云门（不调 POO-622 的 gate-green/override 检查，沿其自身 record 欠账机制）；此时测试证据＝**用户选择的 CNB 轮次**——即由本卡流水线产出的构建日志与四字段结论承担测试证据面。

## 启用流程（一条链，只需一次）

1. **登录检查**：`cnb status`（未登录 `cnb login`）。
2. **建仓（必须用户在 CNB 网页端亲自建）**：在 `z-h-ai` 组下建 `polo`，可见性 **Private**（参照 polo-admin 先例），描述建议「polo 业务仓的 CNB 备援镜像（测试段流水线用），源仓库在 GitHub z-h-ai/polo」。
   2026-12-30 实测：CLI 建仓被 CNB 高风险门禁拦——`errcode 10025 "High-risk operation, only supported by the user in person"`，且 CLI 应用缺 `group-resource:rw` 作用域；个人命名空间同接口 404（create-repo 是组级端点）。**不要找 CLI 绕路，这一步只能本人来。**
3. **加命名远端＋git 凭据**：先 `git remote add cnb https://cnb.cool/z-h-ai/polo.git`——脚本按命名远端 `cnb` 推送（polo 仓 origin→github.com，cnb CLI 的 git-credential 按远端 host 出凭据，只对 URL 形式的临时远端查不到 cnb.cool 凭据）。凭据走 cnb CLI 的 credential helper——脚本按一次性 `-c credential.helper=`（置空清掉已累积 helper）再 `-c credential.helper='!<cnb> git-credential'` 追加的顺序携带（2026-12-30 实测：osxkeychain 等全局 helper 会先于脚本 helper 被调用，钥匙串里的旧 cnb.cool 条目会抢先出旧 token），token 只在 cnb CLI 本地登录态里，不写仓库配置、不落盘。要持久化可自行**先对该键设空串重置、再 `--add` 追加**（`--unset-all` 在键不存在时退出码 5，且清不掉通用 osxkeychain，实测）：
   `git config --global credential.https://cnb.cool.helper ''`
   `git config --global --add credential.https://cnb.cool.helper '!<cnb CLI 绝对路径> git-credential'`
   （或改用命名远端＋一次性 `-c`——脚本默认路径，推荐。2026-12-30 已实测该链路可用：`git credential fill` 经 helper 取回 token。）
4. **自检（零远端写入）**：`bun scripts/release-gate-cnb.ts --dry-run`——打印将执行的 push/认领/轮询/树绑定命令＋期望树哈希。本仓尚未配 cnb 远端时**退出码仍 0**，只打印一行「dry-run 仅本地自检」提示（启用步骤未完成不该与「计划有误」混码）；真跑前先完成步骤 3。
5. **真跑**：`bun scripts/release-gate-cnb.ts --branch <分支名> [--sha <40位>]`——直推 CNB（push 事件自动触发构建）→`get-build-logs` 认领→轮询→四字段＋树哈希结论行。

## 用法要点

- **分支键**：`.cnb.yml` 配置在 `dev` 与 `gate/*` 两个分支键下（CNB checkout 只取触发分支，门禁与被测提交必须在同一条分支线上）。直推分支名必须匹配其中一个键；冒烟/补轮用 `gate/<名字>`。
- **只推不触发（审查定案）**：push 到匹配分支自动触发构建；脚本不再走 `start-build`/api 触发——同一推送会产生 push＋api 两条构建抢同一把锁，后到的排队 30 分钟后假红。脚本直推后用 `cnb build get-build-logs --sha <40位> --sourceRef <分支>` 认领该构建拿构建号，再轮询 `get-build-status`。**重跑同一提交**：push 无内容变化不产生新构建，认领会取同一 sha 的旧构建并直接报其终态（不是新跑的结果）——需要重跑请换提交，或在 CNB 构建页手动重建。
- **出口码**（POO-621 契约）：绿=0、红=1、失联/等待超时/本地设置缺失=2（失联面四字段总结论用「失联」与 green/red 区分，与 POO-622 同词；凭据或仓库缺失另打一次性启用指引）。
- **结论行带树哈希**：期望提交树 vs 构建提交树（POO-622 树绑定口径），结论只对树负责。`get-build-status` 的 data 只有 status/pipelinesStatus（2026-12-30 实测无 sha），终态后按构建号再查 `get-build-logs --sn` 读构建提交号、本地 `git cat-file` 换算树比对；拿不到构建树时结论行写「构建树=(未核对)」且退出 2，绝不放行 GREEN——**构建本身红时查不到提交号仍报红退出 1**（树核对只在成功路径强制）。轮询预算 360 分钟（盖住流水线段预算合计 330 分钟；锁过期 21600 秒同口径）。
- **四字段汇总**：`gate-summary.ts` 同款格式（失联轮由脚本本地格式化为「总结论=失联」，gate-summary.ts 是共享文件只认 green/red）；三段全量日志由流水线 `cat` 进 CNB 构建日志（构建页 `https://cnb.cool/z-h-ai/polo/-/build/logs/<sn>`；段被超时杀掉时由 endStages 保底段补 cat）——容器销毁后工作区文件不可恢复，证据只在构建日志里。

## 结论标注口径

- CNB 流水线只有 Linux runner，**不含 macOS 段**（CNB 无 mac 机器）。凡引用 CNB 轮结论（含乙模式的发布记录），一律带标注「不含 macOS 段，mac 结论未覆盖」；流水线 summary 段与脚本结论行已固定输出该标注。
- CNB 是用户显式选择的测试段执行位：其红按 POO-621 定案 Q5 的云端红口径对待——云端红＝真红必须处理；本机多出的红须逐条拿到负载/环境假红证据记进归因字段才不算分歧——不因「备援」降权。**备援模式下 CNB 轮次就是该轮判据，红=真红必须处理**：与 POO-622 云门 GHA ubuntu job「只记录与通报」不同角色（切云后 ubuntu 红同样只通报、是否照发由用户明说；CNB 轮没有这层缓冲）。门禁入口与跑多少的口径仍归 test-gates 技能。

## 现状与待验证（2026-12-30 实现期，如实记录）

- **已实证**：`z-h-ai` 组存在（仅 polo-admin，Private）；登录态与凭据 helper 链路可用；触发脚本 dry-run 全链计划与树哈希输出正确；凭据缺失/仓库缺失路径打指引退出 2 不崩；`.cnb.yml` YAML 结构与定向 tsc 通过。2026-12-30 实测并据实修正（审查修复轮）：`cnb status` 未登录时退出码是 0（登录判定＝退出码 0 且 stdout 不含「未登录」）；`get-build-status` 的 data 只有 status/pipelinesStatus（无 sha，树绑定改走 `get-build-logs --sn`）；cnb CLI 不在 PATH 时 ENOENT 裸抛（执行器归一 127、顶层兜底打指引退出 2）；`pipelinesStatus[*].stages` 带阶段名与状态（失败清单列到阶段级）。
- **流水线未实测**：建仓被 10025 高风险门禁拦（只能用户亲自），无仓可推可触发。启用（第 2 步）完成后，首跑按第 5 步执行即补上实测；首跑应关注：`node:22-bookworm-slim` 镜像拉取、apt/npm/PyPI 三源可达性、三段时长（首跑 gate-cache 空桶全量）、`gate/*` 通配分支键是否被 CNB 识别（不识别则把键改为直推分支名字面量）、origin/dev 预取是否真取到（`updates-static-deploy.test.ts` 无条件读 origin/dev，install-deps 段已前置 `git fetch origin dev:refs/remotes/origin/dev || true` 失败只告警——首跑要核对 toolchain 段打印的 `git remote -v`／`git branch -r` 取证，预取没成则该单测会红）、心跳与 endStages 是否按预期工作（三个 gate 段每 60 秒心跳行；endStages 汇总在段失败时也执行）、**阶段明细一致性三项**：判定段 summary 的阶段状态与构建状态是否一致（构建红时应看到 summary:error——脚本据此区分「测试真红」与「段没跑完的失联」）、end-evidence 是否出现在阶段明细里（endStages 段在明细里的形态待取证）、endStages 内能否看到工作区文件（rc／gate-dumped 哨兵／gate-*.log 的可见性决定保底倾倒是否有效）。降级取证的确切报错已记入 POO-623 卡与实现期汇报。

## 边界

- 版本号仍由发号器分配；CNB 轮不发号、不推 tag、不产发布物。
- CNB 仓是镜像性质的备援仓：只推测试分支/dev，不作为源仓库；不要把 GitHub 之外的历史写进来。
- 本备援不改变发车流程与云门判定（POO-622），乙模式的欠账机制归 POO-589。
