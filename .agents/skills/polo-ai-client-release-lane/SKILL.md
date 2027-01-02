---
name: polo-ai-client-release-lane
description: polo 客户端仓库「发版」这一步的规定——取号发车：发版门禁的唯一入口、发号器用法（收尾、续跑、作废、看谁在发、交还窗口）、并行撞车协议、产物校验清单、审批治理、基础设施韧性与恢复迁移。用户说发版、发一个版本、上生产、热修、看谁在发、交还窗口，或要回退发号机制时，先读本文。
---

# polo 发版（取号发车）

规定「发版」这一步在本仓怎么做。入口（`AGENTS.md`）只留一句指路与不得绕过项，细则都在这里。通用的发布编排（切发布分支、合并、盯 CI）在全局技能 `git-flow-release`；本文件只写本仓特有的规定。

## 何时用

- 要发版、热修，或看现在谁在发、窗口有没有交还。
- 发版收尾中途断了要续跑，或要作废重发。
- 要回退整条发号机制。

## 这一步要做什么

发版走班车制（2026-12-30 定案，POO-630）：不再抢窗口、不再各线自己发版，改动统一候车，由车长按班次发车，无人值守按剧本执行。

1. **时刻表**：每天 10:00 / 16:00 / 22:00 三班（本地时间）；空车不开（池里没有入池卡就不发）。线上正在坏的热修卡入池即自动加开并飞书通报；新功能与优化不算热修。
2. **入池判据**：卡转 review ＋ 验收回执写卡（总判定=通过或逐场景 PASS 证据）＝入池；入池卡先合最新 dev，在合并后的版本上验收。各线收尾只入池，不再自己发版、不等窗口。
3. **验一趟**：车长在合并包上跑无参数全量门禁（唯一入口 `scripts/release-gate.sh`），同一步原地重跑一次仍红才算红。
4. **红了只停不修**：飞书点名造成红的卡并喊人；车长不改任何代码，池里的卡保留到下一班。
5. **未入池内容**：dev 上引用了非 review/done 卡的新提交，车长点名「入池或撤回」限时 15 分钟，超时本班取消、通报。
6. **停线**：构建链失败（CI 红且非代码问题）连续两班 → 停线：不再取新号，飞书喊人修链。
7. **自动放行**：`.release-lane.json` 的 `auto_deploy` 决定生产放行是自动还是等批准（关＝等用户明确回复后批准留痕）；前两班试运行＝到生产放行处等用户点一次，之后再全自动。不做灰度，上线即全量。
8. **到站收卡**：三件套核验（CI success ＋ 更新通道版本翻转 ＋ 三平台更新包探测可达，对应 `.release-lane.json` 的通道版本/CI/产物 URL 三项自动核验）全过 → `git-flow-release-finish --done` 交还（发号器的自动交还开启时，由机器核验并自动 `--done`＋飞书通报；未开启时人工核验后手动 `--done`，核验的自主/必问边界见验收技能 `../polo-ai-client-acceptance-facts/SKILL.md`）→ 车上卡转 done → 飞书通报上线内容与随车清单。
9. **车长剧本**：开车九步与纪律见 [references/conductor-playbook.md](references/conductor-playbook.md)；车长无人值守按剧本开车。
10. **退回上一版**：只留通道回指（破坏性动作），须用户明示。

发号前守卫照旧：发号器在合并后、发号前对即将发出的树自动跑发布终检（冲突标记／重复键／验证档／出口表／发布说明对账／渲染层打包，按阶段取舍），红了停在发号之前，按条款 4 只停不修、点名喊人。

完成的标志：到站收卡完成——已上线、三件套全过、`--done` 交还、车上卡转 done、飞书通报。

各步的规则与例外见下面各节；车长的操作顺序与每步证据落盘见车长剧本。

## 门禁

- 门禁唯一入口是 `scripts/release-gate.sh`：无参数全量绿才算门禁过（`--list`/`--only` 只用于查看与单步复跑，不算门禁过）。测试怎么跑见测试门禁技能（`../polo-ai-client-test-gates/SKILL.md`）。
- 门禁第一步 content-guard 红了先看它的逐条报告（文件:行＋改法），不要跳过直接重跑。

### 云门（测试门禁上云＋CNB 主力化，POO-621/622/628）

`.release-lane.json` 的 `cloud_gate` 三态（`off|shadow|enforce`；缺失=off，非法值=拒绝）与 `cloud_gate_backend`（POO-628：`github|cnb`；缺失=github 沿用现行为，非法值=拒绝）决定判据读哪个后端、谁挡车。**读取顺序＝总闸 `enabled` → 三态 → backend → 核对**；`off` 不读 backend（零变化）。六组合语义见 `.release-lane.json.keys.md`。r3 方向（2026-12-30 用户裁决）：测试段主力＝CNB Linux（`backend=cnb` 时判据来源＝`scripts/release-gate-cnb.ts` 结论，启用配方见 [references/cnb-fallback.md](references/cnb-fallback.md)）；GHA `release-gate` workflow 不删——`backend=cnb` 时 macos/portable job 降为通报面（红不自动挡车，是否照发由用户明说），`backend=github` 时维持现状（macos job 挡车判据，ubuntu 只记录不判）。触发/等待脚本＝`scripts/release-gate-cloud.ts`（GHA 面）；CNB 面＝`scripts/release-gate-cnb.ts`（直推＋认领＋轮询＋`.cnb.yml` blob 推送守卫）；双轨记录与切云判据＝`scripts/gate-dual-track.ts`。

- **触发与等待**：取号前（发车会话收尾前）对最终头触发并等绿——`bun scripts/release-gate-cloud.ts run --ref <发布分支> --expected-sha <40位头提交>`。等待预算 210 分钟（workflow job 超时 150 分钟，留 60 分钟排队余量）；出口 0=绿（两个事实都成立才算：macos job 绿 **且** marker job success——此时 `refs/release/gate-green/<头提交>` 轻量引用才确定已推；macos 绿而 marker 未 success＝出口 2，按输出里的 `gh run rerun` 提示重跑标记 job）、1=红（真红，必须处理）、2=失联类（总结论=失联，不写 red；等待超时→用输出里的 `--attach` 命令续等同一 run；run 被新 run 取代→脚本自动改认最新；startup_failure→自动重派发一次（保留原 boot_probe 入参、不认回旧 run）；macos 绿但 marker 未 success→按提示重跑 marker；已到终态但没有可用结论→带真实结论原文停下上报；action_required→停下上报）。日志落盘＋四字段回报，结论行带 run 链接与树哈希。
- **失联政策（POO-621 定案 Q8）**：停下等；用户明说放行才可带病发车，卡与发布记录如实记载。
- **树预演（取号前，与 renumber 并列的重触发条件）**：收尾前跑 `git merge-tree --write-tree main <发布分支>`，树≠绿标记树（main 前移／热修回流进分支）→ 先并 main 进发布分支、重跑云门、再收尾。
- **renumber 口径**：发号器停下改写版本文件后只在本地提交、不推送——流程是「先推发布分支，对最终头等云门绿，再 `--resume`」。机器闸在发布流水线 preflight（`release-lane-check.ts check` 核树等），主闸在取号前（含树预演）；两层分工：主闸省号，preflight 拦纪律违规。
- **双轨期口径（shadow）**：云门只记录不挡车，挡车的仍是本地门禁（`release-gate.sh`）。每轮把两边结论与红名单记进 `.gate-dual-track/rounds.jsonl`（`gate-dual-track.ts record`），真实发车顺带记＋手动挑树补轮（最近发布提交或 dev 头，POO-621 定案 Q6）。
- **切云判据（定案 Q5，`gate-dual-track.ts judge`）**：云端红＝真红必须处理；本机多出的红须逐条拿到负载/环境假红证据（现行三条证据链）记进归因字段才不算分歧（落在平台守卫清单内的本机红不算——CNB 侧被守卫跳过，judge 按清单口径过滤，POO-628）；两边绿或归因后等价＝该轮算数；连续 3 轮算数→「可切」。结论权注记随 `--backend`（缺省 github）＝macos 挡车、ubuntu 只记录与通报；`--backend cnb`＝判据来源＝release-gate-cnb.ts 结论、GHA macos/portable 通报面。红名单条目语法＝仓库相对路径（文件级）或「路径::用例名」，record 拒绝泳道级汇总（用 executor results.tsv 展开到文件级）；轮次记录钉守卫清单 blob，清单变更＝口径变更重新起算（POO-628）。
- **本机停跑时点（定案 Q7）**：切 `enforce` 后本地门禁完全停跑，只留触发与等结果（`release-gate-cloud.ts`）；mac 段若经双轨数据定型回本地，则只保留那一段。
- **override**：`refs/release/gate-override/<tag>`，用户明说放行后会话推送；标注提交说明含 `approver:`/`reason:`/`expected-tree:` 三行并校验（期望树≠当前 tag 树仍拒绝）。renumber 班按正式号推 override。`--abandon` 作废时删该引用（防旧 override 静默放行重发号）。本机甲模式（`local-release-lane.ts` 的 check 调用面）同读该引用；乙模式不经云门、不把守（POO-589 定案），其测试证据＝用户选择的 CNB 轮次。
- **伪造面**：本机直推 `refs/release/gate-green/*` 被 `.husky/pre-push` 拦截（CI 推送不经 husky）；`gate-override` 前缀放行。删除（带外清理）同理：本机 `git push --delete` 会被拦，走 `gh api -X DELETE repos/z-h-ai/polo/git/refs/release/gate-green/<sha>`；删前先核对现存 v* tag 的树是否仍被该标记覆盖（对比 tag 提交树与标记指向提交树），被需要的永不删（命令见 `.release-lane.json.keys.md`）。
- **CNB 面（测试主力，POO-628）**：测试段主力执行位＝CNB Linux（平台守卫清单剔除 darwin-only 文件后跑同三段）；触发脚本＝`scripts/release-gate-cnb.ts`（直推＋认领＋轮询＋四字段＋树哈希）。启用清单（网页建仓→只读 PAT `repo-cnb-history:r`→GitHub secret `CNB_TOKEN`→首跑取证）、残余伪造面声明与守卫路线见 [references/cnb-fallback.md](references/cnb-fallback.md)；`cloud_gate_backend=cnb` 的判据核对体（enforce 查 CNB 构建历史元数据，event=push 承重件）已落地：查询契约与三态指引见 [references/cnb-fallback.md](references/cnb-fallback.md) 判据查询契约节。

### 测试宿主 wow2（同事 Mac mini；验收主力、本机兜底——POO-680 取代 POO-626「可选、闲置时用」定位，2027-01-01 用户拍板）

- **定位（POO-680 起）**：**验收执行位主力**——真机验收由预检首项 `wow2-host` 机器判定（wow2 主力、本机兜底、并发上限 3、凭据与破坏性项边界），规则与配方在验收技能 §1「第 0 项」与 `references/client-driving.md` §11；本节只保留发车侧关心的部分。**门禁面 wow2 仍是可选补跑位**：一次只跑一个重活（门禁重负载，与验收 3 路并发分开口径）；wow2 只跑测试与验收：不进部署链（不碰 deploy 契约）、不发号不收尾。
- **起跑前看**：uptime 负载、有无重活在跑（验收执行位由预检探针机器判定，见上）；不占机过夜空跑。
- **环境**（2026-12-30 门禁就绪；2027-01-01 POO-680 验收环境就绪并全链实证）：`ssh wow2`（WowdeMac-mini，arm64 10 核 16GB）。检出在 `~/project/z-h-ai/polo`（全量 clone、跟 dev，勿改浅克隆——updates-static-deploy 测试要 origin/dev）；`~/.polo-ai` 是哨兵目录（门禁沙箱金丝雀的目标，留 README 说明），勿删；验收面＝账号三档过滤复制＋Chrome 缓存＋实例根 `~/polo-acceptance`（清单见 client-driving.md §11）。
- **门禁起跑配方**（每项都有实证理由，缺一会红）：
  ```bash
  ssh wow2
  export PATH=$HOME/.bun/bin:/opt/homebrew/bin:$PATH   # bun 钉 1.3.14（~/.bun；1.4.5 在嵌套 spawn/stdin 场景行为不同会假红）＋homebrew bash 5.3（系统 3.2 被 sweep 断言按设计拒跑）
  export DOCKER_CONFIG=~/project/z-h-ai/polo/.docker-config-for-gate  # 绕开同事残留的 credsStore=desktop（引用不存在的凭据助手）；同事 ~/.docker 原件未动
  export FAST_TEST_PER_TEST_TIMEOUT_MS=90000 FAST_TEST_TIMEOUT_SECS=300  # 慢机余量（POO-629 旋钮，缺省值对本机零变化）
  # TMPDIR 不用设——release-gate.sh 未设时自钉 confstr 原生目录（POO-634），已设零变化
  bash scripts/release-gate.sh
  ```
- **docker 类测试前置**（PoloCaddyfile 要起真 caddy 容器）：`colima start`（colima 0.10.3 已装；VM 系统镜像下载必须走同事的系统代理 `export https_proxy=http://127.0.0.1:7897`——直连拉 GitHub 资产会 94 分钟后 EOF）＋`docker pull caddy:2.10-alpine`（VM 内 docker hub 直连可用）。起跑前 colima 没起就先起，用完 `colima stop` 还机器给同事。PoloCaddyfile 起容器前自动双形态挂载 canary 选通侧（POO-634），colima 挂载配置需含 /private/var/folders 与 /private/tmp（现配置已满足，colima.yaml 可核）。
- 清理按精确 PID；wow2 上不装常驻服务、不建 cron/launchd。

## 发号器的用法与规则

- 发版只走 `git-flow-release-finish "<发布说明>"`（热修用 `git-flow-hotfix-finish`；不在发布分支的目录里收尾时带 `--release=<发布分支>`）。
- 号由发号器在收尾那一刻分配；发布分支名里预写的号只是预测。同一时间只有一个版本在发，别人在发时会直接告诉你等谁。
- 收尾时如果分支上预写的号与发出的号不同，发号器会改写版本文件并停下：做完随版本号变化的收尾后，用 `git-flow-release-finish --resume "<发布说明>"` 接着发。推送后任何一步断掉，也是重跑 `--resume`。
- CI 失败重跑 failed，不换号；要改内容用 `git-flow-release-finish --abandon` 作废后重来（号已经推出去就作跳号，没推出去不作跳号）。
- 看谁在发：`git-flow-release-finish --status`。上线核验三件套（CI success ＋ 更新通道版本翻转 ＋ 三平台更新包 206 可达）全过后必须 `git-flow-release-finish --done` 交还。不交还的后果：已上线的版本，下一个版本取号时会自动交还；没上线的版本，下一个版本要等它超时（且没有 CI 在跑）才能接管。
- 有发布运行在排队、进行中或等生产放行时不能接管别人的窗口；出口是拒绝或取消那条运行。
- 状态归一＝done→已验收、in-progress/in_progress→带病在修、review→待发（不拦车）、其余→未登记。

## 不得绕过

- 不要自己挑版本号、不要手工打或推 `v*` tag；已发的 tag 不挪也不删（推送检查会拦）。

## 已知坑

- **取号/续跑的改写步骤不可与全量门禁并发（2026-12-30，POO-593 发车实证）**：占号与 --resume 的版本改写会跑 `bun install --lockfile-only`，能把正在跑门禁的同一工作树的 node_modules 剪出缺包（js-yaml/semver 消失），sweep 出 0.07 秒「Cannot find package」假红与「cwd 被删」——窗口在手时等全量门禁出结论后再续跑，或让两者不同时碰一棵树。门禁红先查逐文件日志（.gate-cache/<指纹>/sweep/files/）里是否「Cannot find package」再定分锅。
- **清理门禁/发布相关进程禁用 pkill 模式（2026-12-25，POO-549）**：`pkill -f release-gate.sh` 一类按名字匹配的清理会误杀他线正在跑的门禁包装进程（实证报废过一次裁决）。清自己的进程按确切 PID 收；发现他线在途门禁只报告不杀。
- **gf-rs/gf-rf（git-flow 起步/收尾脚本）被未跟踪目录挡时：只挪未跟踪子项且挪到仓外（2026-12-27，三次实证）**：stash 放仓内自身又成脏项；混有已跟踪内容的目录整搬会制造假「已删除」。挪到 /tmp，发完立即还原。
- **设计素材漂移销号（2026-12-27，POO-262）**：改设计系统登记源（index.css/spec.md/fixtures.tsx 等）的卡收口前跑 `build.py --check` 当场消化漂移（本卡再生或当场立跟进卡），禁「既有漂移按 Plan 不在本卡修」跨发版累积；来源指纹只由脚本更新不手改。
- **收尾报「改写版本文件失败」或「改写后版本一致性检查没过」，上方却没有守卫逐条输出（2026-12-30，POO-593）**：守卫在取号探针阶段被吞了输出（发号器把同一检查当「分支是否已带号」的探针且 `>/dev/null`），真实红因被藏住；去发布分支手跑 `bun scripts/release-content-guard.ts check` 看逐条报告，修完再续跑。
- **无 node_modules 的工作区里守卫靠 bun 自动安装 js-yaml（2026-12-30，POO-593）**：临时 worktree／发布分支检出通常没有依赖目录，守卫解析 workflow 的 js-yaml 由 bun 自动安装——依赖网络或 `~/.bun/install/cache` 缓存，且版本取注册表最新（非仓库锁的 ^4.1.1）；离线且冷缓存时守卫「未能运行」，同样按红处理，装好依赖或连网后续跑。

## 规矩补编（2026-12-27，POO-574 第二批沉淀；2026-12-30 按班车制逐条处置，POO-630）

逐条处置成三小节：已由机器把守的标注把守点；仍有效的坑一行化保留；被班车制取代的废除并注明取代条款。同类教训允许合并；基础设施操作细节属共享基础设施职责（`~/.agents/skills/z-h-ai-infra/SKILL.md`），本节只写发版视角的时机与审批边界。

### 已由机器把守

- 随车内容对账：车厢冻结在 origin/dev，随车清单＝池内卡内容能在 dev 提交说明中追溯，dev 上引用非 review/done 卡的新提交点名限时——「分支头夹带他人未发布改造甚至替对方推 main」的逐提交核对由它把守，发现夹带仍停下交用户拍板（把守点＝发号器清单闸＋未入池检查，车长剧本第 2/3 步）。
- 版本范围锁定：本版只含已过闸门的提交，未经闸门的并发提交不入版——车厢冻结 origin/dev＋入池判据（先合最新 dev、在合并后的版本上验收）把它结构化；他人未推送半成品仍不代推（把守点＝冻结车厢＋清单闸）。
- tag-树自洽与顶号：发布流预检按检出版本拒绝 tag-树版本不自洽；动手前只读核查 main 版本号未被顶号仍建议做一次（把守点＝发布流水线 preflight）。
- 产物启动与原生加载探针：门禁含真实启动探针（Windows 早退通道 `--polo-terminal-integration status` 抓启动即崩，带超时＋杀进程＋清实例残留；探针输出用 .NET Process 异步读管道，禁 Start-Process 重定向文件）与原生模块在 Electron 自己的 Node 运行时真加载断言（afterPack 缺包 throw 不许 skipping）；「其他平台不受影响」须解包产物实证，禁口头豁免（把守点＝release-gate.sh 产物段；教训＝Windows 全量用户 6 周启动即崩而 CI 全绿）。
- 打包演练与依赖一致守卫：打包态演练自带遮蔽垫片（包外路径遮蔽计数>0 才算过）；wasm/native 运行时伴生文件随包发布并列入产物必检清单；发布前在验收同源检出重建并逐字节比对包内依赖版本（含解包断言关键依赖版本号）；构建脚本拒绝「已装依赖与 vendored tgz 不一致」（把守点＝构建守卫＋打包演练断言）。
- 热修回流核验：发布门禁检查「热修已回流 main/dev」；dev/main 双轨同一改动各自提交＋逐文件证明树一致、禁直接合并；收尾回读核验修复文件与修复前确有差异（v0.87.1 三处实证）（把守点＝发布门禁热修回流检查）。
- 人工验收门不默认通过：发布前人工验收门未获用户回复不得默认视为通过，也不存在「既存授权放行」，只能挂起或如实标未验（2026-12-27 拍板）（把守点＝入池判据回执核验：车长剧本第 1 步无回执不上车）。
- 生产配置核对：发布/活动前门禁含「生产配置核对」项（模型开放清单等）；卡面承诺的管理入口须与承接卡同批或先行兑现，否则不发版（把守点＝发布前门禁「生产配置核对」项）。

### 仍然有效的坑

- 跨仓发布顺序门禁：服务端先上生产客户端再发、客户端发出后后台禁回滚；鉴权类改版禁造成集中掉登录；跨仓契约先行冻结进 shared、两端并行；跨仓改动 Spec 显式写「发布顺序无关」双向兼容条款；hotfix（加开）与在飞班车协调顺序防冲掉（POO-271/259/326/311/305/281）。
- fork 仓库（如 new-api）的变更基线先核实生产实际运行版本线（查镜像版本串）再合并，不能默认仓 main 即生产；origin/main 是上游同步线，本地合并线绝不推 origin/main（2026-12-27）。
- deploy_from_local 非增量 bundle 会把服务端镜像指针回拨到本地 sha：并行互发部署先核对自己 sha 是否为对方指针的后代（superset），等对方落定后原样重跑，禁指针拉锯。
- squash 收编下「提交是 dev 祖先」≠「内容已含 dev」：打 tag 前内容级 diff 核对 dev 含最新 tag 全部内容，缺失先合 main 回 dev 再定发布基线；main→dev 回同步是易断硬步骤，每次发布后核验远端。
- hotfix-finish 脚本副作用预检（push --tags 全推本地 tag、dev 回灌夹带他人未推提交），动手前 merge-tree 预演；车长纪律已禁动 tag，副作用知识留给取号发车环节。
- 打包检出与真机验收同树且依赖形态一致。
- 打 tag 前触发手动「Electron 定时验证」工作流，四平台真实构建＋校验跑绿再发版；CI Runner 镜像会静默更新移除预装工具，定因先比对上次成功构建日志区分环境漂移与代码回归；Windows zip 解压禁依赖环境 unzip。
- 门禁返回 success 核对其运行 sha 等于本批合入 sha（无 --sha 触发会跑旧头出假成功）；门禁失败定性 runner 环境性假红需三条证据链（本卡 diff 零触碰＋本机单跑全绿＋本机等价物全绿）齐备才重触发；凭本机等价物先行部署的顺序偏差如实记录。
- 生产门批准纪律：未获用户明示批准，代理不得以任何方式（含 gh API）批准生产门；用户模糊授权（「确认都发了，就收尾」）不构成批准指令。获用户明示批准后，代理可代为执行 approve 并留痕（2026-12-27 拍板）——班车期由 `auto_deploy` 开关与车长剧本第 7 步承载。
- production 审批前查该环境评审人配置与目标 sha 部署状态链：无评审人配置的环境 waiting 会自行解除、无人审批直接上生产；approve 返回 FORBIDDEN 优先按「部署已被处理」排查。
- 生产门 gh API 批准用有审批权的账号令牌（当前 gh 身份即评审人时 current_user_can_approve=true 可直批），且须用户明示批准在先；2026-12-30 实证：pending_deployments 的批准请求已改为按 **environment_ids**（旧 deployment_ids 形态返回 422「is not a permitted key」；environment id 从 GET pending_deployments 的 environment.id 取）。
- 独立复查作发布门必须在打 tag 之前出结论，不得与 CI 构建并行跑（复查不干净 abort 在 tag 之前）。
- 发前容量巡检＋旧版本/孤儿镜像按闸线清理（固化为每班固定步骤）；发版门前置自检（四包版本一致＋盘余量＋gh 凭据可用性＋通知配置）；发版后清理被取代 releases。
- 盘闸按动态余量管理：production 预检在四平台构建之后才跑，并行部署每次吃约 5 点——发车前请并行侧冻结部署或按预检时点预留余量，预检前主动 prune；批准前一刻复测盘位（清到线下会快速漂回）。
- updates 服务器深清：容器名前缀≠项目归属（qslqr 前缀实为 polo 生产回退槽），删除前逐座按运行状态＋归属核实；只删比最新 2 个回退槽更旧的停止容器；du 与 df 差值＝非 root 不可见的 overlay2。
- 发布链对更新服务器的长串行 SSH（production 约 30–40 条）内建「仅握手阶段断线」有界退避重试并配单测；人工核验合并为单条 SSH，批准生产门后零 SSH 让 job 独占通道；sshd 调优带自动回滚（drop-in＋sshd -t＋reload＋全新连接验证＋并发压测）。
- draft-release found 0：先查 GitHub status 判 outage，再双通道判别索引漏（GraphQL orderBy:CREATED_AT 与 REST 单查均在），随后 recover-draft 复用既有 Draft——严禁重跑四平台构建、严禁移动 tag。
- CI job 数小时无日志且 BlobNotFound＝runner 已死：取消后只按 --failed 重跑该 job；workflow 并发组（cancel-in-progress:false）审批等待期占槽会让 rerun 假死，先查 concurrency 定义；electron-release 同胞任务排队即死＝runner 池枯竭，直接原样重跑。
- 发布流水线首轮 macOS 腿整 15 分钟被 infra 取消是已知常态（对照历史耗时＋取消时刻判定），直接 rerun --failed 不排查代码。
- gz-main 生产同机禁跑 next build 级重型构建（OOM 压垮生产 70 分钟）；跑前核内存预算，宕机按 ping→TCP→TLS/SSH banner 分层定位＋OOM 快照定责；对外活动/演示窗口设「构建冻结」（不 push dev、不跑镜像构建）。
- 候选镜像与回滚镜像同等保护性 retag（防宿主 prune）；访问外部服务的发布脚本自带退避重试。
- billing drain 卡死（挂 13 小时）按既定出口走运营端 force-close（带原因＋密码复核＋审计留痕），不无限深挖拒因；触发带数据库迁移的生产部署前只读核对计费排空阻塞计数为零（孤儿请求＝排空超时切维护页，polo-admin 18 分钟全量 503）；关闭生产计费数据须用户逐项授权，未授权前搁置上线、飞书通知不空等、并行推进其余工作。
- 迁移部署平台逐项盘点旧平台部署定义是否接入新平台，同步更正 .env.example/事实文档的部署拓扑描述；生产后台编外进程（手动补偿容器）登记并在下版收编进正式部署或销毁。
- 功能下线时同步盘点并停掉服务端/建项目链路自动创建的配套计费资源（下线知识库后每建项目仍自动建企业版旧知识库，每项目每月约 36 元白烧），删除前逐项列清单给用户过目。
- gf-rf 网络中断半途删 release 分支无续跑：先盘点 main/tag/本地 sync/origin dev 四处落地状态再手工补完，先推 tag 后推 sync。
- 真实彩排逐条对照 acceptance 场景清单，覆盖不了的显式留验证计划；客户端行为改动依赖服务端配套时建卡显式引用配套卡、真机验收同步排期。
- 发布说明等用户可见声明逐端核对实际部署版本（含旁路部署的分享站）；admin 上线判定用 /api/version 的 commit 字段对照发布提交（version 字段有标签滞后不作数）。
- 功能下线/行为变更同版本清零随包助手文档（只留「已停用＋指向替代」一句）；纯文档改动验收核「安装后」副本非源仓文件；有分发拷贝的资产（技能包）改动同步全部副本 diff -r 并登记人工更新责任。
- 决策/入口反转或删除时全端扫残留引用：错误提示不得指向已删入口、文档清旧语义措辞、被取代的决策记录以新决定显式取代。
- 同 appId staged import 原位替换生产实例后删除被替换的 disabled 旧实例（带 reason）＋复核成员视角目录唯一性；无自动更新平台（Windows feed）门禁强度从严（坏包存量用户不可自救）。
- 发布核验写明性能目标值/实测值/差距与来源，未达立即立承接卡；性能收益钉产物级防回潮（细则见测试门禁技能性能基线节）。
- 守望/监控与多会话等待的纪律（完成三判据、四不得冻结、叫停收口、长流程通报）见编排技能「多会话与长任务」节。

### 已废除（被班车制取代）

- 个人开火车与多列车 etiquette：开火车前查同版本在途/已发布去重、并行会话集中登记/预留版本号、撞车只读侦察后废错号合成统一版本（v0.83.0 废弃统一发 v0.83.1）、多列车并发按「更高版本是否已含本车改动」取消本车——班车制单列取代：只有车长按时刻表开车，各线收尾只入池、不再自己发版（取代条款①②⑨；发号器仍保同一时间只有一个版本在发）。
- 降级拒收 etiquette：降级拒收已验证版本先 `merge-base --is-ancestor` 核验用户是否已收到、Draft 保留不硬推——退回上一版改为通道回指，破坏性动作须用户明示（取代条款⑩）。
- 长阻塞候选重启/跨会话接手的 re-pin 门禁（重核三仓基线 SHA＋旧 PASS 作废语义重植不 cherry-pick＋拟发号按最新 tag 重核被占即顺延＋卡内权属声明防双执行者；POO-194 场景）——被入池判据与验一趟取代：每班先合最新 dev、在合并包上重新全量验收与门禁，旧 PASS 天然作废（取代条款②③）。
- 发布被其他会话接管收尾后的补回归（用实际发布安装包真机补回归＋在实际发布提交源码树补跑全部门禁、接管前结论不作数）——车长纪律「窗口被占通报并等下一班、绝不接管」取消接管场景（取代条款⑨纪律）。

## GitHub 断链：本机备用发版链（POO-589）

- GitHub 出问题（构建机器不够／连不上 GitHub）时，用本机把版本发出去；平时闲置不用，启用权在用户（构建连续被平台撤＋重试耗尽→报告→用户点头才切）。
- 入口：`scripts/local-release-lane.ts`（self-check → build → validate → assemble → publish 甲/乙 → record，默认 dry-run）。**启用配方、一次性环境准备、坑账见 [references/local-backup-lane.md](references/local-backup-lane.md)**；定案与演练清单见卡 POO-589。
- 硬边界：版本号仍由发号器分配；`--execute` 双保险；win/linux 交叉产物带「未真机验证」标注发布；老款与新款 mac 交叉产物带「未做启动与升级演练」标注；乙模式远端发号核验记欠账、恢复后补验。

## 回退整条发号机制

- 把 `.release-lane.json` 的 `enabled` 改成布尔值 `false`（不能写成字符串）并合入 dev 与 main。推送检查读的是工作区里的那份；发布前校验读的是那次流水线检出的那份（推送触发时是 tag 提交里的，恢复草稿时是分发分支上的），所以必须合入才对 CI 生效。回退需要本机有 node。
- `.release-lane.json` 的 `online_version` 先直连更新服务器 `111.230.240.195`（gz-coolify-main）再走域名解析；更新服务器迁移后改这里。
