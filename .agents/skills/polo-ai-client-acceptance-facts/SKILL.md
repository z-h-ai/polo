---
name: polo-ai-client-acceptance-facts
description: polo 客户端发布前后验收的唯一入口——隔离启动、验收账号与登录、自主/必问边界、E2E 起跑前九项自检（第 0 项执行位：wow2 主力、本机兜底）、验收预算与资源前置、能力存在性预检、真机红线、证据判定纪律、驱动配方、staging 与后台核验入口。发布前后做验收、起隔离验收客户端、取验收账号、登录验收实例、跑 E2E、定验收场景时先读本文。
---

# polo 客户端验收事实与自主边界

polo 客户端（本仓库）发布前后验收的唯一入口：隔离启动、账号与登录、自主/必问边界、起跑前自检、staging 与后台侧核验入口。机器可读事实在同目录 `acceptance-facts.json`，深水配方在同目录 `references/`（三层按需读：本文件 → references → 会话报告）。

## 0. 自主与必问边界（先读这一节）

验收里大量环节 Agent **自主执行、不打扰人**；只有红单才找用户。判断顺序：先查绿单，再查红单，都不在 → 按「staging 只读可自主、生产与破坏性必问」兜底并记入回执。

**绿单（自主执行，无需请示）**

- 起停隔离验收客户端、CDP 驱动、截图与证据采集、清场（只清自己起的实例与进程）；验收实例永不向系统浏览器 openExternal（wrapper 录制不真开，记录在实例 run/open-external.jsonl）。打包形态例外：没有 wrapper，打包登录会把授权页真开进默认浏览器一次（系统侧记录、`guard='none'`，见 client-driving.md §8）。
- **验收账号登录**：staging 验收账号登录由工具全自动完成（§3），不请用户登录、不改用手填网页表单、不另建账号绕过；连接器授权页上的创建/选应用/同意/授权由 Agent 用 CDP 代点，登录态还在就不扫码（§3「连接器夹具」）。
- **飞书全链旅程的飞书侧页面代点与代发（POO-666）**：授权窗/飞书管理后台页的创建、选已有、同意、授权、停用、删除由 Agent 代点——删除对象限本轮自建、名字带本 run 完整标记（`POO666-<YYMMDD>-<HHMM>`）的应用，allow-list 与三源 appId 核对由旅程脚本把守（§18）；飞书网页版发消息/发图/引用由 Agent 驱动（配方 client-driving.md §9）。
- staging polo-admin 数据库只读查询（计费/账本/收据/在途数核查）。
- staging AI 服务配置点亮与调整：算力控制平面草稿→check→重认证激活、开放模型增补、空间投递、礼品额度批条——用本机存档运营凭据走正规流程（配方 `references/staging-admin-verification.md`）。
- staging 计费核验与对账（billing runs、收据↔账本分录、积分流水）；staging 测试用兑换码创建/停用。
- staging 废弃计费运行收口（在途锁死的解法见 references）。
- 验收数据准备与清理（仅限自己或验收专用空间）；更新通道、CI、产物核验。

**红单（必须找用户，攒批问、不逐条问）**

- 真机专属项：系统通知真弹、⌘Q 退出、电源/睡眠、整机重启、专注模式开关（本机行为验证）。
- 扫码类（需要用户本人的手机与身份）：微信、企业微信、钉钉的连接授权，以及飞书在授权页没有可用登录态时的登录。请人之前先把其余步骤全部准备到「只差扫码」（实例起好、授权页打开并置前、后续脚本待命），一次说清要扫哪个码；用户不在场不反复弹窗，改约时间窗。
- 飞书全链旅程（POO-666）三态找人：飞书网页版登录态过期、授权窗登录态过期且夹具②不可用、验收账号无测试租户管理员权限（或固定验收机器人不可用）——请人前把其余步骤准备到「只差登录」，一次说清只差什么（旅程以 `NEED_USER:*` 退 3 并在 stdout 给明）。
- 生产发布放行：须用户明示批准（发版线的自动放行开关开通后按其机器闸执行；获用户明示批准后代理可代为执行并留痕，口径见发版技能）。
- 删除共享或生产数据：生产库写入、updates 盘卷清理中「非已被线上版本取代」的部分、镜像删除。
- 花钱或注册外部账号（第三方充值、新账号实名/短信）。
- 用户自有第三方 key（自带 key 回归类）。
- 一切**生产**运营配置写入（生产算力配置、生产兑换码）——配方在 references，执行前必问。

## 1. E2E 起跑前自检九项＝第 0 项执行位＋八项环境自检（不过不起跑；保活最长约 90 秒）

任何真实客户端 E2E 起跑前过一遍；逐项结果（PASS/AUTO-FIXED/BLOCKED）写进 E2E 回执。**先跑 `scripts/e2e-preflight.ts`（POO-494 起脚本化；POO-680 起九项），以脚本的逐项 JSON 结果与四字段汇总为准；脚本不可用时退回下面文档查法。**查法细节见 `references/client-driving.md`。原第 1–8 项编号与语义不变；第 7 项/第 8 项等既有引用不受影响。

**第 0 项·执行位（wow2-host，POO-680）：wow2 主力、本机兜底，机器判定不靠人记。**

- 真机验收默认跑在 wow2（同事 Mac mini：`ssh wow2`＝WowdeMac-mini，arm64 10 核 16GB），只有 wow2 不可用才回本机兜底。
- **判定**：四条探针顺序判定，首个不过即兜底——①ssh 可达（`ssh -o RemoteCommand=none -o BatchMode=yes wow2 true`）②load1 ≤ `POO_ACCEPTANCE_WOW2_MAX_LOAD`（缺省 4.0）③无重活（release-gate.sh／run-test-lanes.sh／electron:build／vite build／bun run build）④活跃实例数 < `POO_ACCEPTANCE_WOW2_MAX_CONCURRENT`（缺省 3）。全过＝detail `host=wow2 load=… instances=…`；任一不过或探针异常＝仍 pass、detail `host=local fallback=<原因>`（兜底不是失败，不影响退出码）；`POO_ACCEPTANCE_FORCE_HOST=wow2` 强制而任一探针不过或探针异常即 blocked（人点名的强需求不静默降级）。会话读该项 detail 决定这趟验收在哪跑。每条探针 12 秒进程级硬超时＋ssh ConnectTimeout 5 秒——任何探测失败都秒级落兜底、不挂死（「连上但不应答」也由 ConnectTimeout 约束，2027-01-01 实测 5.06s 兜底）。
- **自识别**：在 wow2 上跑预检/旅程时（hostname＝wowdeMac-mini.local 或 `~/polo-acceptance/.wow2-host-marker` 在）＝detail `host=wow2(self) probe skipped`，不发 ssh、不误报「本机兜底」。
- **wow2 实例操作**：一律显式 `--instance-root ~/polo-acceptance`（wow2 ssh 非登录会话 TMPDIR 空→tmpdir 落 /tmp 形态会被 `validateInstanceRoot` 拒）；`export PATH=$HOME/.bun/bin:/opt/homebrew/bin:$PATH`；证据目录绝对路径。环境清单与完整配方见 `references/client-driving.md`「远端实例（wow2）操作」节。
- **凭据边界（QB-A，2027-01-01 拍板）**：账号档案三档（enterprise/personal/third）过滤复制上 wow2（0600）＋Chrome for Testing 缓存已同步；生产账号档案、obs358 专用档案、运营凭据、部署凭据**永不上 wow2**；**连接器夹具不上 wow2**——刷新凭据滚动「用新废旧」，两机各存一份必互废且本机预检保活即刷新，所以**连接器旅程（飞书等）一期只在执行位=本机时跑**，wow2 只承接不涉连接器的验收；`--seed-connectors` 在 wow2 不可用。后续要迁另开小卡做「起跑前同步、回采后推回」。
- **破坏性真机项**：整机重启、电源/睡眠类验收项**不在 wow2 跑**（会打断并发实例）；留本机兜底跑或约窗口。系统通知、⌘Q 退出、专注模式随执行位跑。
- **并发上限 3**：wow2 同时最多 3 个活跃验收实例，第 4 路自动本机兜底并在回执标注原因（2027-01-01 三路实测：802/803/804 分账 enterprise/personal/third 并跑，各自旅程全绿；2 路=host=wow2、3 路=fallback 边界精确）。已知局限：判定先查后做、无锁——两会话同时判可用可能瞬时超一路；需要硬保证时 `POO_ACCEPTANCE_FORCE_HOST=local` 人工兜底。

1. 实例目录是真实路径：项目工作目录与实例目录先 `realpath`，落在软链（如 `/var/folders`）会被文件校验拒绝。
2. 构建产物与源树一致：显式检查构建退出码（`BUILD_EXIT=1` 被吞会跑旧产物假绿）；产物 mtime/哈希对不上就重建。
3. 依赖与包链接完好：release/E2E 工作树要重新装依赖（native worker 包不链接→跑的是别人的旧产物）。
4. staging 账号与配置：**验收账号能否登录恒验**——账号档案里的 enterprise、personal 档各登录一次 staging，登不上 → blocked 并指名档案与归因（401/403 账号或密码、429 限流、5xx 服务端），在起跑前就红，不等实例起来点登录才发现；传了 `--require-model` 才追加模型点亮检测（开放模型、空间 AI 服务、额度）。缺配置项按绿单自主点亮后重检；点亮失败或缺存档凭据→停、一句话报告缺什么。假服务验收（`launch --fake-admin`）预检加 `--fake-admin` 跳过本项。
5. 端口与隔离无冲突：实例号、调试端口空闲；发现被占，报告占用者等人裁决，不 kill 他方进程。
6. open-external 拦截接线（POO-544）：候选树 `apps/electron/e2e/live-admin/launch.ts` 的 WRAPPER_SOURCE 内嵌 `shell.openExternal` 录制不真开拦截，且 wrapper config 接好 `open_external_log`。任一缺失 → blocked（旧候选树不起跑：会把登录确认页真开进用户日常浏览器）。
7. 连接器身份夹具保活（POO-546）：夹具在时预检自动刷新（autofixed），失效或没有 `lark-cli` 只提示不阻塞；本项永远 PASS/AUTO-FIXED，只影响需要连接器「已连接」状态的旅程。同一项一并验活授权窗登录态夹具（POO-588，只读、永不阻塞），明细见 §3「连接器夹具」。POO-666 例外：显式 `--require-feishu-fullchain` 时第 7 项追加两条可阻塞判定（随包 lark-cli 缺失或版本≠锁定版本、授权窗登录态夹具②缺失或过期），可为 blocked——仅飞书全链旅程使用，其余调用方行为逐字不变（§18）。
8. 验收浏览器入口（POO-547）：`scripts/e2e-preflight.ts` 第 8 项解析 Chrome for Testing（缺则自动装进 `~/Library/Caches/polo-acceptance/chrome-for-testing/`；失败且无缓存 → blocked 并给手动安装命令）、跑一次 sweep 清会话掐断遗留（清掉几条写进报告）、list-unmanaged 以非阻断提醒列出非入口启动的正式版 Chrome（带调试端口，只提醒不关）。浏览器腿一律走入口 `apps/electron/e2e/live-admin/acceptance-browser.ts` 起停，任何情况下不用 `/Applications/Google Chrome.app`。

另（建议项、不阻断起跑）：staging 验收账号先查在途 run 与结算状态，防间歇 409 假打断验收——查法与解锁见 §3 与 `references/staging-admin-verification.md` §3。

## 2. 服务端地址怎么配

- 客户端没有环境变量或启动参数能改地址；地址来自配置目录里 `config.json` 的 `adminUrl`（`packages/shared/src/config/storage.ts` 的 `getAdminUrl()`），没有才回落到 `apps/electron/resources/config-defaults.json` 的生产地址。
- 预发地址：`https://staging.admin.z-h-ai.com/`。
- 取法：启动命令的 `--admin-url <地址>`。启动命令会写进隔离配置目录并复核客户端没有改写它。
- **不要手工改日常客户端的配置文件来换地址。**
- 生产地址永不作为验收目标：启动命令硬检查 `validateAdminUrl`，地址主机名等于生产主机名（`polo-admin.z-h-ai.com`）就拒绝退出（错误码 `ADMIN_URL_IS_PRODUCTION`）。

## 3. 账号怎么取、登录怎么做

- 本机已建档案：`~/.polo-acceptance/` 下 `accounts.json`（enterprise/personal 两档）为主；另有 obs358-local、obs358-staging、production 三个专用档案文件。存档路径可用环境变量 `POLO_ACCEPTANCE_ACCOUNTS_FILE` 覆盖。格式：`{ "schema_version": 1, "accounts": { "enterprise": { "identifier": "…", "password": "…" }, … } }`；文件权限必须 0600。
- 取法：启动/登录命令的 `--account <档案名>`。密码只在进程内使用，不进命令行、不进日志、不进证据文件。
- **登录是 Agent 的事，不找用户。** 客户端自 v0.73.0（POO-401，2026-12-16 上线）起只有「浏览器授权登录」，密码/短信表单已下线——登录卡上找不到密码选择器不是故障，别再去找。真实地址实例一条命令全自动：`launch.ts` 起实例后跑 `login.ts --account <档案> --instance <N> --instance-root <根> --evidence-dir <目录>`，它内部就是 `browser-login-real.ts` 的 approve 场景（验收浏览器里用档案密码预登录 → 打开客户端给的授权页 → 点批准；实例已登录时直接返回成功）。要 deny 场景或单独的登录证据时直接用 `browser-login-real.ts --scenario approve|deny`。`login.ts --manual` 才等真人在浏览器里确认——验收不加这个参数。
- **打包形态（dist 直跑副本 / 隔离安装目录副本）用 `apps/electron/e2e/live-admin/packaged-login.ts` 一条命令**：起打包实例 → 等调试端口 → 登录 → 落证据 → 收尾，`--app auto --account <档案> --instance <N> --evidence-dir <目录>`；`launch.ts`/`login.ts` 这条链接不了打包实例（没有会话文件）。护栏档位不同（`guard='none'`，授权页真开一次）与收尾/归属口径见 `references/client-driving.md` §8。
- **登录卡住先按错误码自救**（对照表见 `references/client-driving.md` §4）。三件事不要做：自己写驱动去填网页登录表单（那个页面短信、密码两个表单并存，默认露出的是短信表单——2026-12-28 飞书线因此误判「验收账号登不上」并另建了账号，原账号其实完好）、为绕过登录临时建号、拿运营超管账号顶替。账号真的失效（预检第 4 项 401/403）属环境事故：取证后修档案或重建验收账号并写回档案（staging 写入属绿单），全程不需要用户登录。
- 生产账号档案走同一条浏览器授权链；但生产地址不作为验收目标（第 2 节），碰生产属红单，非必要不做。
- 账号没建时用 `--fake-admin`（本地假服务 + 内置假账号，账号档案名 `fake`），**不拿日常账号顶替**。
- staging 验收账号的在途名额可能被未结算 run 占用，表现为间歇 409（POLO_IN_FLIGHT_LIMIT）或 Service Error 假打断验收（POO-526/501 两次实证）；起跑前先查该账号的在途 run 与结算状态（配方见 `references/staging-admin-verification.md` §3）。占用者不止未结算 run：同账号并发跑真回合的其他验收实例一样顶满名额（POO-666 U8 实证：三个 poo674-reverify pi-server 同账号在线时，纯文本回合连吃两次 409，pi 记录 `409 POLO_IN_FLIGHT_LIMIT`，pi 错误占位 assistant content:[] 勿误读成会话丢失）——多卡并发验收窗口内先错峰或先查他卡实例是否在打模型。
- **起实例只走 `launch.ts`**（第 4 节的三项隔离、协议注册拦截、openExternal 录制都在它的 wrapper 里）。手写一行 `require(dist/main.cjs)` 的 wrapper 起实例，三道护栏全没有：Chromium 档案落到开发态共用的默认目录、协议处理器可能被改、登录确认页会真开进用户日常浏览器（2026-12-28 飞书线实证）。需要保留登录态重启实例：`launch.ts stop`（不带 `--purge`）保留实例目录，再用实例目录里现成的 `run/launch-wrapper.cjs` 原样重拉（`launch.ts launch` 会重建整个实例目录，不能当重启用）；不要自己另起。仓内四个正当启动点（`launch.ts` 与三个 apps-refactor 旅程的重启/升级路径）都会向实例目录写 `run/instance.json` 台账（POO-596），`launch.ts stop` 凭它把扫到的进程归对主；不确定本机还有哪些验收实例时，用 `launch.ts stop --all --dry-run` 只读列出全机发现清单（含无台账的疑似实例，逐项点名类别与归属），再按归属收尾。
- **起实例只走 `launch.ts`**（第 4 节的三项隔离、协议注册拦截、openExternal 录制都在它的 wrapper 里）。手写一行 `require(dist/main.cjs)` 的 wrapper 起实例，三道护栏全没有：Chromium 档案落到开发态共用的默认目录、协议处理器可能被改、登录确认页会真开进用户日常浏览器（2026-12-28 飞书线实证）。需要保留登录态重启实例：`launch.ts stop`（不带 `--purge`）保留实例目录，再用实例目录里现成的 `run/launch-wrapper.cjs` 原样重拉（`launch.ts launch` 会重建整个实例目录，不能当重启用）；不要自己另起。打包形态不走这条链：dist 副本 / 隔离安装目录副本用 `packaged-login.ts`（上一条）——它自带同款隔离 env、实例归属核对与收尾，但同样没有 wrapper，授权页真开一次。

### 连接器夹具（两份：lark-cli 身份 + 授权窗登录态）

实例里的「连接器已连接」与「授权窗网页登录态」各有一份夹具，`POO-588` 起由同一套口径管理：**存在即采、先验活再写、每次收尾都采**（`launch.ts stop` 在删实例目录之前自动做，与是否 `--purge` 无关）。**夹具只在实例收尾时刷新——实例跑完必须 stop（回采）；同一时间以实例里那份为最新，实例运行期间夹具可能变旧。** 夹具根都是 `~/.polo-acceptance/connector-identities/`，可用环境变量 `POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR` 覆盖。

**① lark-cli 身份夹具（连接器「已连接」免扫码，POO-546）**

- **在哪**：`<夹具根>/<平台>/config/connectors/`——某次真实授权后验收实例 `config/connectors/` 的快照：`<账号id>.json` 连接记录 + `<平台>-home/<作用域>/` 身份目录（作用域目录名是 `<账号>::<空间>::<平台>` 的 URL 编码）。当前支持 feishu。
- **怎么用**：启动验收客户端加 `--seed-connectors`，启动器在重建实例目录后、拉起任何进程之前把夹具合并播种进实例 `config/connectors/`（目录 0700、软链不跟随）。夹具绑定验收账号与空间：账号或空间不同不会显示已连接。夹具缺失是硬错误（`SEED_CONNECTORS_MISSING`），先采集再带旗标。
- **怎么保活与验活**：E2E 预检第 7 项自动刷新，只认随包 `lark-cli`（PATH 上的版本可能读不懂凭据：1.0.98 读 1.0.101 建的身份会报用户身份缺失）。访问令牌 2 小时过期、刷新凭据 7 天且滚动，靠预检续期；超过 7 天没跑预检就失效。**刷新凭据「用新废旧」**（2026-12-26 实测）：实例里播种进去的是副本，副本一旦自己刷新（实例连续运行超过 2 小时就会），夹具原件随即作废；同一时间只让一份活着。
- **怎么采集与回采**：采集=把实例 `config/connectors/` 下的 `<账号id>.json` 与 `<平台>-home/<作用域>` 拷进夹具。回采已自动化——每次 `stop` 先用随包 `lark-cli auth status` 验活实例里的身份，valid/needs_refresh 才整体替换夹具的该作用域目录（原子换名），并顺带把账号记录拷回；stale/读不出不动夹具并在结果 JSON 写明原因（`recaptured_connectors`）。
- **过期怎么办**：预检第 7 项提示「身份夹具已失效」时不阻塞起跑（只影响需要已连接状态的旅程）：先看有没有还活着的实例可回采；没有才重新真实授权一次，再回采。
- **与 POO-666 全链旅程的关系（2026-12-31）**：「选已有」路连上固定验收机器人后的 stop 回采是夹具①的刷新来源；「新建」路建出的测试机器人身份**必须在 stop 前在产品内断开**（身份目录随之烧掉），防止 stop 回采把测试机器人身份盖进夹具①；旅程收尾另做「preflight 先备份整树 → stop 后对夹具作用域目录实跑 auth status 比对 appId → 不一致从备份复原」三步核对。

**② 授权窗登录态夹具（飞书授权窗免扫码，POO-588）**

- **在哪**：`<夹具根>/feishu/auth-partition/`——飞书授权窗（Electron `persist:connector-auth` 分区）网页登录态的整目录快照；登录态在实例里落在 `<实例目录>/user-data/session/Partitions/connector-auth`（注意是 `session`，产品码追加的 instance-N 只改 userData 不改 sessionData）。
- **怎么用**：`--seed-connectors` 同一个旗标播两份夹具——启动器把夹具分区整目录拷进新实例之后，打开授权窗直接显示已登录，不用扫码。分区夹具缺失不阻塞启动：结果 JSON 记 `seeded_auth_partitions:[{platform,seeded:false,detail:"授权窗登录态夹具不存在，先登录一次采集"}]`。
- **怎么保活与验活**：没有定时保活，夹具只在实例收尾时由回采刷新。预检第 7 项一并离线验活（只读分区 Cookies 的有效期字段，不解密、不读 cookie 值），报最早过期时间或过期提示，任何状态都 pass、不阻塞起跑。
- **怎么采集与回采**：首次采集（也是过期后的再采集入口）=起一个不带旗标的实例 → 用 CDP 打开飞书授权窗请用户登录 → `launch.ts stop`。收尾先验活实例分区，验过才原子替换夹具分区（结果 JSON 的 `recaptured_auth_partition`）；实例里没有分区、已过期或读不出都不碰夹具。
- **过期怎么办**：授权窗要求重新登录时按上面「首次采集」的路径再来一遍；只影响需要授权窗登录态的旅程，其余旅程与预检总结论不受影响。

### 连接器「连接流程」本身怎么验（授权页，登录态还在就不扫码）

- 要验「点 + 到连上」这段流程时，授权窗里的官方页面由 Agent 用 CDP 驱动（附着授权窗的页面目标）：新建应用、选已有应用、点「同意 / 开通并授权」、点「授权」都可以代点——2026-12-27 飞书线与连接器线真机实证（补授权页先推给了用户点，最后是 Agent 用 CDP 点掉的）。只有页面要求登录时才需要用户扫码。
- **先看登录态再决定要不要人**：飞书网页登录态存在实例的 `<实例目录>/user-data/session/Partitions/connector-auth`。点「+」后授权窗打开，页面直接显示头像/应用页就是还有效，接着往下点；出现二维码才请用户扫（请法见第 0 节红单）。
- 这个登录态随实例目录走：`launch` 每次重建实例目录、`stop --purge` 都会清掉它。带 `--seed-connectors` 时由授权窗登录态夹具（上一小节②）播回来，不用重新登录；没播种或夹具过期时连接流程类旅程固定用同一个实例、一轮验收里不重建。用户扫过一次后，不要因为自己重建了实例再让人扫第二次（2026-12-23～27 连接器线为微信让用户扫了多次，其中多次是同一个根因——工作区身份重建让已存的绑定失效，产品侧归 POO-579）。

## 4. 隔离必须设的三项

只设配置目录不够——用户数据目录、单实例锁、凭据存储各有自己的根。

1. `POLO_AI_CONFIG_DIR`：配置目录（`packages/shared/src/config/paths.ts:19`）。决定 `config.json`、`config-defaults.json`、工作区目录读哪里。
2. `POLO_AI_SHARED_CREDENTIALS_DIR`：凭据存储目录（`packages/shared/src/credentials/backends/secure-storage.ts:647`）。不设时回落到配置目录。
3. `POLO_AI_INSTANCE`：实例号（`apps/electron/src/main/index.ts:514`）。把用户数据目录套到 `instance-N` 下，单实例锁随之分开；没有它第二个实例会因共享锁立刻退出。

启动命令还设了 `HOME`、`POLO_AI_RUNTIME_DISCOVERY_FILE`、`POLO_AI_TERMINAL_HOME`、`POLO_AI_APP_NAME` 并用包装入口拦掉协议注册（`setAsDefaultProtocolClient` / `removeAsDefaultProtocolClient`）。

**不要用 `bun run electron:dev` 起验收实例**：预加载被编成端到端模式，协议注册拦不住。贴近生产形态用 `bun run electron:build` 后跑产物。

### 验收浏览器纪律

1. 验收实例的 `shell.openExternal` 由 launch wrapper 录制不真开（dev 链；打包形态没有 wrapper，授权页真开一次由系统侧记录，见 client-driving.md §8）——主进程与 preload 双进程 patch（preload 侧经 `run/guard-preload.cjs` 注入，CLIENT_OPEN_EXTERNAL 能力处理器跑在 preload 进程，只 patch 主进程够不着），openExternal 造成的浏览器新页为零（记录在 `<实例目录>/run/open-external.jsonl`，一行一条 `{ts,url}`；已知局限：`shell.openPath` 打开本地文件——如右键「默认应用打开」.html——可落到默认浏览器，不在本护栏内，当前无 journey 触发）。journey 断言录制记录（browser-login-real approve/deny 都在点「开始」后轮询等同 URL 记录、deny 收尾另断言本次新增恰 1 条）；`launch.ts stop` 结果 JSON 带 `open_external_count`。
2. 浏览器腿一律走验收浏览器入口启动 Chrome for Testing（`apps/electron/e2e/live-admin/acceptance-browser.ts`：一次性 user-data-dir，用完由入口正常关闭并删目录，回执 browser.json 记录浏览器与版本）；不借用用户的 Chrome 程序（/Applications/Google Chrome.app），不把验收页开进用户日常浏览器。
3. 用户 Chrome 里的存量遗留验收页（POO-544 之前真开进去的 `/desktop-login?flow=…`）用 `scripts/close-acceptance-chrome-tabs.ts` 清理：匹配器只认 staging.admin.z-h-ai.com 的确认页（只关 staging 验收遗留页，不动其他页），默认 dry-run 只列出，显式 `--close` 才关；首次运行 macOS 可能弹自动化授权框，授权后重跑。
4. Chrome for Testing 实机三坑（POO-547 实证）：持久身份目录导航会挂起——入口已默认 `--incognito`；读用户钥匙串会弹系统密码框——入口已改假钥匙串；旅程收尾关闭浏览器时，地址以 `/json/version` 返回的端点为准，不硬编码端口。
5. 例外（POO-666 定案，2026-12-31）：**飞书平台侧页面**（飞书网页版聊天、飞书管理后台）不走验收浏览器入口，由执行 Agent 在 ZCode 内置浏览器代为驱动（定案「人只在 ZCode 浏览器登录飞书一次」的直接后果）；这些页在任何情况下不得开进用户日常 Chrome。Polo 登录腿仍走入口（browser.json 照常产出）；飞书腿不伪造 browser.json，结果文件记 `browser:'zcode-iab'`（§18）。

## 5. 配置目录怎么解析（POO-551 后）

产品代码里原先按主目录写死的那批位置——消息网关日志、登出/「重置」删 `config.json`、消息目录、审计日志、`interceptor.log`、运行时发现文件 `runtime/electron.json`——已统一跟随配置目录 `POLO_AI_CONFIG_DIR`（POO-551；仅凭据迁移前的旧位置有意保留）。没设该变量时回落到 `homedir()` 下的 `.polo-ai`，仍被启动命令设的 `HOME=<实例目录>/home` 接住：隔离语义不变，只是解析入口统一了。`POLO_AI_RUNTIME_DISCOVERY_FILE` 继续由启动命令指到实例目录。

跑测试不用手动指：根 `bunfig.toml` 与 `packages/shared/bunfig.toml` 的测试入口（`scripts/test-support/isolate-config-dir.ts`，POO-549）给每个测试进程建一次性配置目录，已设 `POLO_AI_CONFIG_DIR` 时不干预。

### 环境变量接不住的

- **进程内的 app home**：macOS 上 `app.getPath('home')` 底层是 NSHomeDirectory，不跟随 `HOME` 环境变量——2026-12-08 假服务探针实测。按它解析的路径会落到实例外，涉及 auto-update 的更新缓存路径（`apps/electron/src/main/auto-update.ts:44`）。验收实例跑的是非打包产物，产品只在 `app.isPackaged` 时做启动更新检查，这条路径在验收实例上走不到；候选安装包上才是真实风险。
- **钥匙串**：macOS 钥匙串里的 Electron Safe Storage 条目，环境变量接不住；首次运行可能弹钥匙串授权框。启动命令设了 `POLO_AI_APP_NAME=Polo AI Acceptance <N>`，但条目是否按应用名隔离没有核实过，不作为隔离依据。
- **系统对 Electron.app 路径的登记**：LaunchServices 会登记运行过的应用路径；包装入口已拦掉协议注册，但 dev Electron 路径仍可能被系统记录。协议处理器变了的恢复办法：重启一次日常客户端。
- **测试里手写环境的子进程**：测试入口只作用于测试进程本身，子进程整体继承环境时才带得过去。测试自己给子进程手写环境（例如只带 `PATH` 和真实 `HOME` 的密封环境）时隔离变量传不过去，子进程按主目录回落到开发者的真实档案——2026-12-26 实测 `packages/pi-agent-server/src/__tests__/host-completion.test.ts` 的 worker 把报错写进真实 `~/.polo-ai/api-error.json`，测试照样全过。规矩：手写环境时 `HOME` 用一次性目录。

### 怎么证明一批测试没碰真实档案

监视目录事件和前后快照只能证明「没有被写」，读看不见，多会话机器上还混得进别人的写入。结论性的办法是把测试放进禁读禁写的沙箱跑，再看沙箱拒绝日志：

```
sandbox-exec -p '(version 1)(allow default)(deny file-read* file-write* (subpath "/Users/wow/.polo-ai"))(allow process-exec (with no-sandbox) (literal "/bin/ps"))' bun test --isolate <文件…>
/usr/bin/log show --start "<起跑时间>" --style compact --predicate 'eventMessage CONTAINS "Sandbox:"' | grep 'deny('
```

- 放行 `/bin/ps`：跨进程文件锁靠它取进程启动指纹，不放行会出「Cannot determine process start fingerprint」的假失败。
- 拒绝日志带进程名、进程号、操作和路径，被代码吞掉的读写尝试也会留痕（上一条就是这样抓到的：测试全过，日志里有两条写 `api-error.json`）。日志里出现 `.polo-ai` 就算碰过，零条才算没碰。
- zsh 里 `log` 是内建命令，要写全路径 `/usr/bin/log`；系统自己的沙箱也会往这份日志里写报告，按进程名筛掉再看。

## 6. 入口通道名

- 技能导入：`pskill:importFromLocal`
- 项目文件上传：`pc:uploadFile`
- 浏览器授权登录：`admin:desktopLoginInit`（点开始，铸造 flow、返回授权链接）→ `admin:desktopLoginPoll`（轮询到 ready 落登录态）。`admin:login` 是旧的密码登录通道，只为兼容旧服务端保留，客户端登录界面自 v0.73.0 起不再调用。
- 出处：`packages/shared/src/protocol/channels.ts`

## 7. 用例与台账放哪

- 可执行用例目录：`apps/electron/e2e/live-admin/journeys/`（已有 26 个文件：既有旅程与探针，含重型先例；新旅程卡在此建用例）。
- 飞书全链旅程（POO-666）例外落点：`apps/electron/e2e/poo666-fullchain/`（自带 harness 的独立目录，不入 journeys/；单测/typecheck 单独跑法见其 README）；旅程说明、两路与红线见第 18 节。
- 用例元数据七个字段（同上游 Spec 第 7 节）：id、name、journeys、entrypoints、dimensions、evidence、owner。
- 已发布内容用例册（48 条，2026-12-24）：`~/reports/2026-12-24-polo-summary-group-review/验收用例-已发布内容.md`，将按验收基线线并入仓内跨卡台账（落点由该线定）。
- 证据位置：`--evidence-dir` 指定的目录（验收时是 `/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/<卡号>/<运行编号>`），不在本仓库工作树内；回执格式见 `references/evidence-and-report.md`。
- 用例基线固定后随需求迭代维护；Agent 自拟的用例在用户确认前不算数（2026-12-24 拍板）。

## 8. staging 与后台侧核验（入口）

staging 库只读查询、AI 服务配置点亮、计费核验、兑换码、真模型探针、在途锁死解法：`references/staging-admin-verification.md`。生产侧同名操作一律红单。

## 9. 驱动真实客户端（入口）

CDP 连接方式、webview guest target、手写驱动的用法坑、登录选择器与登录卡住时的自救对照表、预检九项的具体查法、验收浏览器入口用法、打包版登录配方与错误码、远端实例（wow2）操作：`references/client-driving.md`。

## 10. 证据与回执（入口）

证据目录约定、REPORT 结构、回执字段、大输出落盘纪律：`references/evidence-and-report.md`。

## 11. 已知环境不具备项

见同目录 `acceptance-facts.json` 的 `known_gaps`。

## 12. 验收预算与资源前置（2026-12-27 第二批沉淀）

- 真实付费/额度类验收带用户批准的显式预算上限与停止条件：次数＋积分双上限、任一到达即停、不自动补额、开跑前重查余额、未知消耗保守计入未决占用；样本量超预算先缩减方案并请示（POO-194）。
- 大批量真机验收前先查上游渠道余额与 Polo 积分两侧余量（多卡并行验收曾把渠道烧干卡住发版终验）；烧干阻塞时给 key 首尾特征帮用户定位充值账号；积分透支走绿单配方自补并 DB 确认到账 scope；中断恢复后单一验证目标改聚焦小场景（<5 积分）替代全场景重跑。
- staging AI 额度枯竭用自补配方：导出 E2E_HMAC_SECRET 与 E2E_OPS 凭据跑 `staging-prepare.mjs ensure`（zaige 应用仓的变体配方），每次赠 e2e 企业空间 100 积分；polo 侧的 staging 配方见 `references/staging-admin-verification.md`（2026-12-27）。
- 真实验收外部资源（专用账号/第二业务账号/企业空间/候选运行入口与额度）在 Spec/Plan 列执行依赖并前置确认；缺资源工程可继续但发布卡保持未就绪，不闲置冻结候选（POO-194/410/501）。
- E2E 发车前置清单含测试账号算力额度预检（余额 0 时模型回合同秒计费失败卡死走查）；备选全无额度时经用户授权走生产 Ops 发礼品额度解阻（金额/有效期/requestId 幂等/giftId 落库留痕）（POO-362）。
- 验收空间 AI 服务/额度先配通（operations 控制面草稿→activate→空间同步投递 token→额度定向礼品），否则主链路真机验不了（POO-336/337）。
- 验收实例构建含最新修复核验：对比 dist 重建时间与修复提交时间、核版本号/关键串在 bundle；起验收实例前后各核一次（误起 packaged 旧版/残留旧构建白测整轮的教训）。

## 13. 能力存在性与场景纪律（2026-12-27）

- 集中验收排期前逐条场景指认真实入口＋后台接口＋置值流程；「只有文案/枚举无流程」的半成品占位登记「待能力」，不当能力已存在排入（POO-522/501）。
- 验收场景与 Plan 逐条对照后端接口现状能力，同类对象分别核不能由一处推及另一处，接口里没有的能力不得写进验收（POO-345 线两次）。
- 用例可达性核验：逐条确认入口在各空间/角色/平台可达，到不了的整批标「暂不可验」并区分「有意下线还是漏接」（287 条到不了的教训）。
- 用例目录/功能地图标注基线（版本＋日期）；基线后版本上线，受影响模块当轮增量重盘（v0.80.0 目录当天 v0.81.0 上线即失真的教训）。
- 平台受限场景写卡即定型「环境受限记录型」列发布后核验台账；前后端切片上线双向兼容验收；能力类改动双模型通道 parity（托管模型用户清单零次＝功能不存在）。
- 集中验收红线：真实会话必须在预发隔离实例＋打包产物上跑（属第 4 节隔离红线的集中验收细化）；真实支付彩排取最小金额专属测试包测完即下架。

## 14. 真机与隔离红线（2026-12-27）

- 真机专属项动真机环境前先征询用户（睡眠合盖/权限卡/整机重启）。
- 无头/测试浏览器同样会弹系统框（钥匙串等）：动手前先说明并征得同意；临时测试浏览器默认带假钥匙串参数；涉管理员提权的探针与 E2E 禁真实执行会弹密码框的路径，未真机覆盖项如实交底。
- TCC/隐私弹窗类功能验收用「从未授权过 Polo」的干净环境（重置授权或干净账户），最终证据以系统 TCC 日志为准（UI 截图对系统框是天然盲区）。
- 验收/自动化会覆盖系统剪贴板等共享用户资产的操作（复制路径对照）先保存原值或征询；还原不可靠则禁做（188 字节富文本永久丢失教训）。
- 子智能体/彩排严禁启动用户本机 /Applications 正式版客户端冒烟（退出触发自动更新曾静默升级）；冒烟用隔离克隆或本地构建实例。
- 验收不可逆副作用先盘点（预发创建真实企业会耗尽账号一次性名额反堵复验）；半成品应用版本禁导入生产空间（导入即对全体成员可见），staging 不可用时「是否接受生产暴露」交用户拍板。
- 验收启动器每次启动重建实例 HOME，夹具不持久——重启/换实例后第一步回放夹具再跑场景；`describe=missing` 类静默信号先核夹具再疑产品缺陷。
- 新会话默认「计划模式」（只读）：写入类场景发指令前先切「变更前确认」模式。
- 验收实例上被测客户端 `shell.openExternal` 的录制拦截与预检硬闸见第 4 节验收浏览器纪律（主进程＋preload 双进程覆盖）。
- 多会话并行真机验收先跨会话协调＋runtime 发现文件指私有路径（细则见第 17 节场景设计）。

## 15. 证据与判定纪律（2026-12-27）

- 定案/验收证据的正式副本落仓库跟踪文件或看板卡正文与评论，外部目录（~/reports、/tmp）只作中转（~/reports 被删四轮工作台无法重建的教训）。
- diff-summary「改动前」截图在变更上线前采集归档；重采禁重拍已变更页面的 Before；渲染做前后像素一致性拦截；证据采集目录按所在工作树决定＋根目录可环境变量覆盖；修复提交落地后最终门禁与截图在新 HEAD 重采，否则如实标「未验证」。
- 工人/子代理回报「全绿/完成」只作线索：亲核细则见第 17 节；主会话报「全绿」须验证集等于受影响面全量并显式列覆盖面清单。
- 验收依赖运行日志时日志级别对齐生产默认（debug 级生产不输出）；计划/验收命令资源参数从 CI 门实测回填；验收回执场景编号以看板编号为准；验收环境内建必败任务/故障注入能力，失败路径证据不挂账他卡。
- 探针判定脚本禁写死环境假设（时区/绝对时刻），判定不符用权威数据离线复判；验收门槛随新发现同步加宽；成本类修复验收静置基线对照逐字段增量。
- 验收依赖外部配置就绪以服务端权威接口判定（以验收用户身份调接口），UI 横幅瞬态与客户端缓存不作数；修通后回写更新配方（staging 配方随网关升级整体过时）。
- 验收发现分级处置与回执纪律：见第 17 节回执与执行。
- 真实素材（办公文档等）验收在打 tag 前完成：按文件元数据鉴别真实生成来源、从真实落点取样，合成样例只作初验；真实业务文档只留本地归档不入仓。
- 用户反馈码（FB-XXXX-XXXX）取证直达配方见诊断技能。

## 16. 驱动配方补充（2026-12-27）

- 自研真机驱动/矩阵脚本进正式验收轮前先空跑校准：超时参数单位全批统一（秒/毫秒两次踩坑）、运行态只认会话对象权威信号不认输入框文字、只点可见且视口内按钮、错误卡＝轮次已结束不空等、中断走 Esc、发送前校验按钮语义（运行中该位置是「停止」，误点中断真实计费轮）。
- 真机驱动脚本连环局部补丁失败两次即整份重写干净版本，不再打补丁。
- 真机上传本地文件走 CDP `Input.dispatchDragEvent`（DragData 原生携带真实本地路径；拦 file chooser/隐藏 input/合成 drop 均无效）。
- transcript 判定探针按本轮 tool_call_id 切片，防跨场景事件串扰。
- 内部/验收账号在生产库的一切操作（1 分钱验证单、兑换码自兑）统一打标（专用前缀/内部标记），业务统计先剔除内部号。

## 17. 场景设计与回执纪律（2026-12-27 第二批沉淀）

### 场景设计

- 时间断言从实现规则推导并锚定机制事件，禁手写秒数；用例前置「可构造性/时效性」核验（产品状态可能已不存在）；验收窗口冻结 staging 部署版本，结论绑 commit。
- 真机触发手段（诊断开关/夹具）前置确认，造不出当场降级声明；UI 时序断言统一等待/容差写法禁即时断言；e2e 选择器以可见容器 testid 作用域化；视觉禁 class 字符串断言、headless 截图盲区真机补图；E2E 合成输入与真机不等价处（快捷键/原生点击/拖拽）留真机人工确认。
- 改 testid/改版收口全仓盘点既有 journey 断言与落点判定标记（含契约测试清单随批盘点，测试锚新定案而非产品迁就旧测试）。
- 真模型 staging 遇 TURN_TIMEOUT 先抓现场截图定性再归因：模型可能把验收消息当真实任务反问问题卡（轮次在等人回答，不是挂死）；journey 验收消息内容预估模型反应或能处理问题卡。
- e2e 失败步骤的残留副作用跨步骤污染：pending 提案、未关确认框/抽屉/空态视图挡住后续断言——脚本开头固定重置夹具，失败后先清残留再探测；依赖窗口聚焦/打开视图等真实用户事件的刷新路径 CDP 不触发，公共库显式复现同路径并等待状态翻转。
- 每轮重跑前清理自己上一轮的调试残留（手动复现打开的面板/遮罩、并行监视器、临时插桩还原）再重跑 journey；真机测量脚本先在基线构建实跑校准（选择器/时序/前提假设/实例指向构建版本），归因分清「产品行为 vs 工具假设」，探针误判不得进产品结论。
- 多会话并行真机验收先跨会话协调（飞书请对方暂停真机操作）＋`POLO_AI_RUNTIME_DISCOVERY_FILE` 指私有路径；staging 目录同 appId 停用旧实例只留唯一启用＋open-app 沉降期校验（guest 文档存活＋createDisabled=false）才放行；一个测试账号单活会话，并发按会话分配独立成员号（harness 成员号用环境变量覆盖禁硬编码），互踢按环境撞车定责。
- 多会话共享同一 staging 现场时零扰动：接管会话勿重建共享验收客户端（重建会掩盖对方对照实验）；清「孤儿」进程与收尾清状态文件前先核归属并打招呼。
- 能力存在性预检（见第 13 节）通过后才排期；环境产不出的平台场景定型「环境受限记录型」。

### 回执与执行

- 验收发现分级处置：高中风险当场修复＋复跑相关场景，低风险记录不阻塞发布；范围内 bug 修复后先重跑受影响场景再全量复跑。
- 缺证据显式写「未验」禁静默跳过，本机缺真实数据转 CI E2E 欠账编号跟踪；需真人介入场景按预定交接口径以等价证据计入并注明；验收卡只取证不改产品代码，缺陷回交子卡。
- 修复轮以同等强度复验（重跑全部变异＋真实路径复测），修复常引入新回归。
- 实现方「已按通则核对达标」的自查声明不作验收回执判据，须独立真实路径走查复核；全称交互规则 grep 全部宿主/入口逐一接线并配真实用户路径用例。
- 工人/子代理回报的「全绿/完成」只作线索：主控亲核关键产物（对比稿逐张核图、抽查要害 diff 与真实链路截图）；工人上报的偏离/假设由主控对照定案台账与授权范围裁决并留卡；主会话报「全绿」须验证集等于受影响面全量并显式列覆盖面清单。

## 18. 飞书全链旅程（POO-666，2026-12-31）

由 Agent 全程自助走通飞书两条连接路＋聊天闭环＋自动清理的旅程：隔离实例里真新建带标记机器人→授权→连接，再用飞书网页版发文字/图/引用验双向证据，最后自动停用并删除本轮自建机器人。Plan：`~/reports/2026-12-31-connector-phase2/plan-666.md`（r1 锁定）。

- **入口**：`apps/electron/e2e/poo666-fullchain/run.mjs`，子命令 `preflight｜next｜cleanup --app <id> --marker <标记>｜abort｜compare <dirA> <dirB>｜report`。起跑前置＝九项预检（含首项执行位）带 `--require-feishu-fullchain`（第 7 项追加门只在此旗标下生效）。浏览器腿（飞书网页版/管理后台）按 `AGENT-STEPS.md` 的 handoff 协议执行：旅程脚本写出 `E/handoff/<NN>-<名>.json`（page function 源码内联，执行方只复制执行、不自拟选择器），执行方写回 `E/agent/<NN>-<名>.json` 后再跑 `next`；飞书平台侧页面走 ZCode 内置浏览器（§4 第 5 条例外），绝不进用户日常 Chrome。
- **两路顺序**：一轮先走「新建路」——点 + → 附着授权窗（按 URL 白名单域，不按标题）→ 创建页读预填值、写入带标记全名（双读回逐字相等才点创建，防 663 代改覆盖；读回不等绝不点）→ 授权 → 结算五项（连接记录 connected、diag finished ok 且无 reason、owner=connect_identity、卡片 connected 且无配对按钮、授权窗目标消失）→ 身份落点核对＋`created-app.json` 立即落盘 → 飞书网页版 T1 文字/T2 先图后字/T3 引用三轮（双向证据以 needle 锚定）→ 产品内断开烧身份 → 后台两段式清理（resolve 只读读回、三源 appId 全等＋allow-list 通过才发销毁 handoff：停用→删除→清单差分核对）→ 再走「选已有路」（固定验收机器人按名选中→授权→结算→T4 一轮）。两轮 run 的 `compare` 检查名集合相同且全绿才算可复现。
- **人的参与点**：正常全程无人在场。三个 NEED_USER 红态（退 3）：飞书网页版登录态过期（请用户在 ZCode 内置浏览器登录一次）、授权窗登录态过期且夹具②不可用、验收账号无测试租户管理员权限或固定机器人不可用。
- **退出码**（所有子命令一致）：0 全绿；1 有检查未过（`ok:null`=not_run 不算绿）；2 前置不满足且未起任何东西（预检 blocked、SPACE_MISMATCH、用法错）；3 NEED_USER 红单；4 handoff 已写出等浏览器腿结果（仅 next）；5 仍有带 `POO666-` 标记的测试应用残留（stdout 给应用 id、名字与两个直达 URL 的人工兜底步骤；`cleanup` 子命令可择日重跑）。
- **清理红线**：只删本轮自建、名字带本 run 完整标记（`POO666-<YYMMDD>-<HHMM>`）的应用；存量机器人一个不碰——`cli_aa66d25dcef81c10`（wow飞书cli）硬编码保护，且 H01 清单里的全部 id 并入运行时保护名单；「新建」路必须在 stop 前产品内断开（防测试机器人身份回采盖夹具①，§3）；stop 后按「备份→夹具 appId 实跑比对→不一致复原」三步核对。
- **证据位置**：`--evidence-dir`（缺省 `/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-666/<运行编号>`，必须在工作树外）：`results.json`/`REPORT.md`/`checks-log.jsonl`/`state.json`（断点续跑）/`created-app.json`（崩溃清理凭据）/`handoff·agent`（浏览器腿协议文件）/`fixture-backup`（夹具①防覆盖基准）/`polo·feishu·admin`（两侧证据）。
