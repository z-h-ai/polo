# CNB 测试主力（POO-628）启用配方与结论口径

> 文件名保留 `cnb-fallback.md`（历史链接不动）；定位已由「备援」升格为「测试主力」（POO-621 方向修订 r3：2026-12-30 用户裁决——GHA mac 池不稳，CNB 升测试主力，mac 段降通报不挡车）。

测试段门禁的主力执行位在 CNB（腾讯云原生构建）Linux runner：validate:ci＋三泳道＋逐文件隔离（平台守卫清单剔除 darwin-only 文件后）。权威依据：卡 POO-621（方向修订 r3＋Plan r3/r3.1/r3.2）；链路实现：`.cnb.yml`（测试段流水线，只有 push 事件）＋`scripts/release-gate-cnb.ts`（直推＋认领构建＋轮询＋「拒推 .cnb.yml blob≠dev 分支」的机器守卫）。GHA release-gate 不删：macos job 尽力跑、只通报不挡车（数据面保留）；`cloud_gate_backend` 键决定判据读哪个后端（见 `.release-lane.json.keys.md` 六组合表）。

## 何时用哪条链（用户选择面，r3 口径）

| 情形 | 选什么 |
| --- | --- |
| 测试段（常态） | **CNB 主力**：`backend=cnb` 时判据＝CNB 构建历史结论；GHA macos/portable 只通报 |
| mac 行为段 | GHA macos job 尽力跑、只通报不挡车（覆盖面代价已向用户明示：macOS 行为套件不再自动挡 mac 回归） |
| GitHub 整体断链（推不上去） | 构建/发布→POO-589 本机链（乙模式 server-direct）；测试段仍走 CNB（不经 GitHub） |
| 想用 GHA 跑测试轮 | 可以（`backend=github`）；它不再是测试判据来源，只是普通一轮 |

测试段的执行选择是显式动作：跑 `bun scripts/release-gate-cnb.ts` 就是往 CNB 推一轮；判据绑定由 `.release-lane.json` 的 `cloud_gate`＋`cloud_gate_backend` 键承载，没有任何自动 fallback 逻辑。

## 分工表（与备用发版链 POO-589）

| 面 | 归属 | 载体 |
| --- | --- | --- |
| 测试段主力（validate:ci、三泳道＋平台守卫、逐文件隔离） | **本链（POO-623/628）** | CNB Linux runner，`.cnb.yml` 三段流水线 |
| 构建与发布通道备援（十资产、签名公证、publish） | **POO-589 本机链** | `scripts/local-release-lane.ts`（甲 github-draft / 乙 server-direct） |
| mac 行为段（通报面） | GHA release-gate macos job（尽力跑）＋本机验收跑器 | `release-gate.yml`（backend=cnb 时为通报面）；打包启动探针留本机验收 |
| **GitHub 全断场景拼图** | 测试段走 CNB ＋ 构建发布走 POO-589 **乙模式**（server-direct） | 两卡各管一段 |

**乙模式口径（POO-621 r2.1 定案措辞）**：乙模式不经云门（不调 gate-green/override 检查，沿其自身 record 欠账机制）；此时测试证据＝**CNB 轮次**——即由本链流水线产出的构建日志与四字段结论承担测试证据面。

## 启用流程（一条链，只需一次）

1. **登录检查**：`cnb status`（未登录 `cnb login`）。
2. **建仓（必须用户在 CNB 网页端亲自建；CNB 主力的硬前置）**：在 `z-h-ai` 组下建 `polo`，可见性 **Private**（参照 polo-admin 先例），描述建议「polo 业务仓的 CNB 主力镜像（测试段流水线用），源仓库在 GitHub z-h-ai/polo」。
   2026-12-30 实测：CLI 建仓被 CNB 高风险门禁拦——`errcode 10025 "High-risk operation, only supported by the user in person"`，且 CLI 应用缺 `group-resource:rw` 作用域；个人命名空间同接口 404（create-repo 是组级端点）。**不要找 CLI 绕路，这一步只能本人来。**
3. **建只读个人访问令牌（与建仓同一次网页操作，r3.2 权限定稿）**：权限＝**`repo-cnb-history:r` 单权限**（构建历史记录自带 sha 与 status，判据核对不再需要第二权限）。令牌两条传输同一判定核心：
   - GitHub secret `CNB_TOKEN`（preflight 的 enforce+cnb 核对消费；`.github/workflows/electron-release.yml` 两处 lane 校验步骤已注入 env）；
   - 本机 `~/.config/polo-release/cnb-token` 令牌文件（**权限 600**，shell 导出 `CNB_TOKEN`），或回退 `cnb` CLI 登录态。
4. **加命名远端＋git 凭据**：先 `git remote add cnb https://cnb.cool/z-h-ai/polo.git`——脚本按命名远端 `cnb` 推送（polo 仓 origin→github.com，cnb CLI 的 git-credential 按远端 host 出凭据，只对 URL 形式的临时远端查不到 cnb.cool 凭据）。凭据走 cnb CLI 的 credential helper——脚本按一次性 `-c credential.helper=`（置空清掉已累积 helper）再 `-c credential.helper='!<cnb> git-credential'` 追加的顺序携带（2026-12-30 实测：osxkeychain 等全局 helper 会先于脚本 helper 被调用，钥匙串里的旧 cnb.cool 条目会抢先出旧 token），token 只在 cnb CLI 本地登录态里，不写仓库配置、不落盘。要持久化可自行**先对该键设空串重置、再 `--add` 追加**（`--unset-all` 在键不存在时退出码 5，且清不掉通用 osxkeychain，实测）：
   `git config --global credential.https://cnb.cool.helper ''`
   `git config --global --add credential.https://cnb.cool.helper '!<cnb CLI 绝对路径> git-credential'`
   （或改用命名远端＋一次性 `-c`——脚本默认路径，推荐。2026-12-30 已实测该链路可用：`git credential fill` 经 helper 取回 token。）
5. **自检（零远端写入）**：`bun scripts/release-gate-cnb.ts --dry-run`——打印将执行的 push/认领/轮询/树绑定命令＋期望树哈希。本仓尚未配 cnb 远端时**退出码仍 0**，只打印一行「dry-run 仅本地自检」提示（启用步骤未完成不该与「计划有误」混码）；真跑前先完成步骤 4。
6. **真跑（首跑取证）**：`bun scripts/release-gate-cnb.ts --branch <分支名> [--sha <40位>]`——直推 CNB（push 事件自动触发构建）→`get-build-logs` 认领→轮询→四字段＋树哈希结论行。首跑按下面「首跑关注清单」逐项取证；平台守卫清单（`scripts/test-lane-darwin-only.txt` 头注的「待 Linux 实跑归因」段）随首轮红名单逐条归因定稿。

## 用法要点

- **分支键**：`.cnb.yml` 配置在 `dev` 与 `gate/*` 两个分支键下（CNB checkout 只取触发分支，门禁与被测提交必须在同一条分支线上）。直推分支名必须匹配其中一个键；冒烟/补轮用 `gate/<名字>`。CNB 轮次载体＝先推 dev 再推 `gate/<名>`（`.cnb.yml` 的 fetch origin dev 依赖）。
- **只推不触发（审查定案）**：push 到匹配分支自动触发构建；脚本不再走 `start-build`/api 触发——同一推送会产生 push＋api 两条构建抢同一把锁，后到的排队 30 分钟后假红。脚本直推后用 `cnb build get-build-logs --sha <40位> --sourceRef <分支>` 认领该构建拿构建号，再轮询 `get-build-status`。**重跑同一提交**：push 无内容变化不产生新构建，认领会取同一 sha 的旧构建并直接报其终态（不是新跑的结果）——需要重跑请换提交（空提交即可树不变），或在 CNB 构建页手动重建。要「断言真重跑」用 `--reclaim-new`（POO-673）：推前快照同 sha+分支既有构建，认领只接受推后新增的构建，捞不到＝显性失联＋重跑指引退出 2（绝不把旧结论冒充新轮次）；重挂旧构建看结论（推送后脚本中断重新接上）走缺省（不加参数）。**段间判定已改 env 通道（POO-678，键控降为证据层）**：三个 gate 段经 `##[set-output]`＋`exports` 把 `GATE_RC_*/GATE_RUN_*`（值＝退出码与 CNB_BUILD_ID）上报为流水线级环境变量（控制面跨节点传递、每构建全新）；summary 只读这六个 env 判红绿、不读任何文件——缺失/哨兵不匹配/rc 非数字一律按红（fail-closed 同时堵死假绿与假红）。POO-673 的键控文件（`gate-rc-${CNB_BUILD_ID}-<段>.txt`）保留为证据层（endStages 保底倾倒按其存在性门卫），不再参与判定；键缺失时 gate 段早红 fail-safe 保留。跨 runner/旧构建残留从判定路径上彻底移除（2026-12-31 班式 0/3 假红与同根因假绿均不可能）。
- **出口码**（POO-621 契约）：绿=0、红=1、失联/等待超时/本地设置缺失=2（失联面四字段总结论用「失联」与 green/red 区分，与 POO-622 同词；凭据或仓库缺失另打一次性启用指引）。
- **结论行带树哈希**：期望提交树 vs 构建提交树（POO-622 树绑定口径），结论只对树负责。`get-build-status` 的 data 只有 status/pipelinesStatus（2026-12-30 实测无 sha），终态后按构建号再查 `get-build-logs --sn` 读构建提交号、本地 `git cat-file` 换算树比对；拿不到构建树时结论行写「构建树=(未核对)」且退出 2，绝不放行 GREEN——**构建本身红时查不到提交号仍报红退出 1**（树核对只在成功路径强制）。轮询预算 360 分钟（盖住流水线段预算合计 330 分钟；锁过期 21600 秒同口径）。
- **四字段汇总**：`gate-summary.ts` 同款格式（失联轮由脚本本地格式化为「总结论=失联」，gate-summary.ts 是共享文件只认 green/red）；三段全量日志由流水线 `cat` 进 CNB 构建日志（构建页 `https://cnb.cool/z-h-ai/polo/-/build/logs/<sn>`；段被超时杀掉时由 endStages 保底段补 cat）——容器销毁后工作区文件不可恢复，证据只在构建日志里。
- **性能预算哨兵**（catastrophic-command 1500ms、extract-document-text worker）：**保留在门禁**（负责人裁决，不进平台守卫清单），预算按 CNB/Linux 实测校准后回写（POO-628 第一批不改预算值）。

## 结论标注口径

- CNB 流水线只有 Linux runner，**不含 macOS 段**（CNB 无 mac 机器）。凡引用 CNB 轮结论（含乙模式的发布记录），一律带标注「不含 macOS 段，mac 结论未覆盖」；流水线 summary 段与脚本结论行已固定输出该标注。mac 行为面的覆盖缺口由 GHA macos 通报面＋本机验收跑器补位（不再自动挡 mac 回归——r3 已向用户明示的取舍）。
- CNB 是测试段判据来源（`cloud_gate_backend=cnb` 时）：其红按 POO-621 定案 Q5 的云端红口径对待——云端红＝真红必须处理；本机多出的红须逐条拿到负载/环境假红证据记进归因字段（或落在平台守卫清单内＝CNB 侧本来就跳过，`gate-dual-track.ts` 按清单口径过滤，不算分歧）才不算分歧。门禁入口与跑多少的口径仍归 test-gates 技能。

## 残余伪造面（如实声明，r3.2 第 2 条）与机器守卫

- 推一个**自带流水线定义的分支**（改过 `.cnb.yml` 的分支）到 CNB 造 success 构建＝显性可审计伪造：push 留痕、流水线定义可查——与 GHA 侧「推一个改过 workflow 的分支」同款同级，平台都存不了「改旧日志」但挡不住「造新构建」。判据绑定因此用**平台元数据**（构建历史记录的 sha＋status）而非日志文本，r3.2 定稿。
- **机器守卫（已落地，POO-628 第二批）**＝`release-gate-cnb.ts` 触发脚本推送前核对「被推提交的 `.cnb.yml` blob == origin/dev 的 blob」（`git rev-parse <sha>:.cnb.yml` vs `git rev-parse origin/dev:.cnb.yml`）：不一致拒绝推送并说明「自带流水线的分支造绿属显性可审计伪造，守卫拒推；要改流水线先改 dev」；读不到 origin/dev 同样拒推（先 `git fetch origin dev`）。顺手抄近路被机器拦，手推绕脚本属显性（push 留痕可审计）。**设计内代价**：`.cnb.yml` 变更后比它旧的提交（如「最近发布提交」补轮）被拒——先合 `.cnb.yml` 变更进 dev 再补轮。husky 对 gate-green 的拦截不变。
- 用户明说放行的显性通道仍是 override 载体（`refs/release/gate-override/<tag>`，POO-622 口径不变）。

## 判据查询契约（enforce+cnb，`release-lane-check.ts`，已落地）

- **端点与凭据**：`GET https://api.cnb.cool/z-h-ai/polo/-/build/logs`，`Authorization: Bearer <CNB_TOKEN>`＋`Accept: application/vnd.cnb.api+json`；令牌＝只读 `repo-cnb-history:r` 单权限（构建历史记录自带 sha 与 status，r3.2 权限定稿）。**本机令牌文件 `~/.config/polo-release/cnb-token` 权限必须 600**；回退传输＝cnb CLI 登录态。
- **event=push 是信任链承重件**：CNB `POST start-build` 允许对任意 sha 附带 config 造构建，本机登录态若含 trigger 权限即可给没跑过测试的树造 success；平台强制此类构建的 event 以 `api_trigger` 开头——**event≠push 的记录一律不作证**（查询参数与客户端复滤双保险，钉测防放宽）。
- **翻页与预算**：不传 createTime/endTime（用接口默认最近 30 天，避开按天与时区边界）；翻页终止＝响应顶层 `hasMore!==true`（真网实测字段）；单请求 15s、总预算 60s（落在本机甲模式子进程 150s 预算内）；预算超时按不可达处理（fail-closed，绝不拿半份历史判绿）。
- **判定**：本地算 tag 树 → 逐条 success 记录在被测检出里 `git rev-parse <sha>^{tree}`（对象缺失的记录不作证跳过）→ 任一树与 tag 树相等即放行（结论行带作证记录 sha/sn）；全部不中＝拒绝。**契约细节（端点参数名/响应字段/翻页参数）待真网二次取证**——首跑实证已覆盖认领链（sn/sha/sourceRef/event/status 形状），判据查询体（release-lane-check.ts）的真网调用尚未发生过，切换 enforce+cnb 前先对 shadow 轮次做一次真网取证核对。
- **三态指引各不同**（读取顺序不变：总闸→三态→backend→核对；off 不读 backend）：
  - 未配 CNB_TOKEN：shadow 只 notice 不拦；enforce 单独拒绝＋配 token 指引（`CNB_TOKEN_NEXT_STEP`，与「重跑轮次」分开）。
  - 查不到绿证（含 30 天默认窗内没有 event=push 的 success 树等）：enforce 拒绝＋「换提交重跑 CNB 轮次（空提交即可，树不变；同 sha 重推不产生新构建，需换提交或页面重建）」；shadow 只 notice。
  - 接口不可达/预算超时：enforce 拒绝＋「重跑本 job」（沿 `CLOUD_GATE_UNREADABLE` 口径——这是「读不到」不是「没绿」）；shadow 只 notice。

## 现状与待验证（2026-12-30 实现期，如实记录）

- **已实证**：`z-h-ai` 组存在（仅 polo-admin，Private）；登录态与凭据 helper 链路可用；触发脚本 dry-run 全链计划与树哈希输出正确；凭据缺失/仓库缺失路径打指引退出 2 不崩；`.cnb.yml` YAML 结构与定向 tsc 通过。2026-12-30 实测并据实修正（审查修复轮）：`cnb status` 未登录时退出码是 0（登录判定＝退出码 0 且 stdout 不含「未登录」）；`get-build-status` 的 data 只有 status/pipelinesStatus（无 sha，树绑定改走 `get-build-logs --sn`）；cnb CLI 不在 PATH 时 ENOENT 裸抛（执行器归一 127、顶层兜底打指引退出 2）；`pipelinesStatus[*].stages` 带阶段名与状态（失败清单列到阶段级）。
- **流水线未实测**：建仓被 10025 高风险门禁拦（只能用户亲自），无仓可推可触发。启用（第 2 步）完成后，首跑按第 6 步执行即补上实测；首跑应关注：`node:22-bookworm-slim` 镜像拉取、apt/npm/PyPI 三源可达性、三段时长（首跑 gate-cache 空桶全量）、`gate/*` 通配分支键是否被 CNB 识别（不识别则把键改为直推分支名字面量）、origin/dev 预取是否真取到（`updates-static-deploy.test.ts` 无条件读 origin/dev，install-deps 段已前置 `git fetch origin dev:refs/remotes/origin/dev || true` 失败只告警——首跑要核对 toolchain 段打印的 `git remote -v`／`git branch -r` 取证，预取没成则该单测会红）、心跳与 endStages 是否按预期工作（三个 gate 段每 60 秒心跳行；endStages 汇总在段失败时也执行）、**阶段明细一致性三项**：判定段 summary 的阶段状态与构建状态是否一致（构建红时应看到 summary:error——脚本据此区分「测试真红」与「段没跑完的失联」）、end-evidence 是否出现在阶段明细里（endStages 段在明细里的形态待取证）、endStages 内能否看到工作区文件（rc／gate-dumped 哨兵／gate-*.log 的可见性决定保底倾倒是否有效）。降级取证的确切报错已记入 POO-623 卡与实现期汇报。
- **平台守卫待 Linux 实跑归因**：`scripts/test-lane-darwin-only.txt` 头注的「待 Linux 实跑归因」段（GHA ubuntu 红因可疑者：pwsh 预装×validator root、stat/statx、mtime 精度、UV_CACHE_DIR 泄漏等）与隔离段首次 Linux 实跑归因（该段轮次在归因前不计入双轨 3 轮，GCD-02）。

## 边界

- 版本号仍由发号器分配；CNB 轮不发号、不推 tag、不产发布物。
- CNB 仓是镜像性质的主力测试仓：只推测试分支/dev，不作为源仓库；不要把 GitHub 之外的历史写进来。
- 本链不改变发车流程主体与 override 语义（POO-622），乙模式的欠账机制归 POO-589。
