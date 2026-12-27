---
name: polo-ai-client-acceptance-facts
description: polo 客户端发布前后验收的唯一入口——隔离启动、验收账号、自主/必问边界、E2E 起跑前八项自检、staging 与后台核验入口。发布前后做验收、起隔离验收客户端、取验收账号、E2E 起跑前自检时先读本文。
---

# polo 客户端验收事实与自主边界

polo 客户端（本仓库）发布前后验收的唯一入口：隔离启动、账号、自主/必问边界、起跑前自检、staging 与后台侧核验入口。机器可读事实在同目录 `acceptance-facts.json`，深水配方在同目录 `references/`（三层按需读：本文件 → references → 会话报告）。

## 0. 自主与必问边界（先读这一节）

验收里大量环节 Agent **自主执行、不打扰人**；只有红单才找用户。判断顺序：先查绿单，再查红单，都不在 → 按「staging 只读可自主、生产与破坏性必问」兜底并记入回执。

**绿单（自主执行，无需请示）**

- 起停隔离验收客户端、CDP 驱动、截图与证据采集、清场（只清自己起的实例与进程）；验收实例永不向系统浏览器 openExternal（wrapper 录制不真开，记录在实例 run/open-external.jsonl）。
- staging polo-admin 数据库只读查询（计费/账本/收据/在途数核查）。
- staging AI 服务配置点亮与调整：算力控制平面草稿→check→重认证激活、开放模型增补、空间投递、礼品额度批条——用本机存档运营凭据走正规流程（配方 `references/staging-admin-verification.md`）。
- staging 计费核验与对账（billing runs、收据↔账本分录、积分流水）；staging 测试用兑换码创建/停用。
- staging 废弃计费运行收口（在途锁死的解法见 references）。
- 验收数据准备与清理（仅限自己或验收专用空间）；更新通道、CI、产物核验。

**红单（必须找用户，攒批问、不逐条问）**

- 真机专属项：系统通知真弹、⌘Q 退出、电源/睡眠、整机重启、专注模式开关（本机行为验证）。
- 生产发布放行：GitHub 环境审批只有用户能点（发版线的自动放行开关开通后按其机器闸执行，见发版流程 spec）。
- 删除共享或生产数据：生产库写入、updates 盘卷清理中「非已被线上版本取代」的部分、镜像删除。
- 花钱或注册外部账号（第三方充值、新账号实名/短信）。
- 用户自有第三方 key（自带 key 回归类）。
- 一切**生产**运营配置写入（生产算力配置、生产兑换码）——配方在 references，执行前必问。

## 1. E2E 起跑前自检八项（不过不起跑；保活最长约 90 秒）

任何真实客户端 E2E 起跑前过一遍；逐项结果（PASS/AUTO-FIXED/BLOCKED）写进 E2E 回执。**先跑 `scripts/e2e-preflight.ts`（POO-494），以脚本的逐项 JSON 结果与四字段汇总为准；脚本不可用时退回下面八项文档查法。**查法细节见 `references/client-driving.md`。

1. 实例目录是真实路径：项目工作目录与实例目录先 `realpath`，落在软链（如 `/var/folders`）会被文件校验拒绝。
2. 构建产物与源树一致：显式检查构建退出码（`BUILD_EXIT=1` 被吞会跑旧产物假绿）；产物 mtime/哈希对不上就重建。
3. 依赖与包链接完好：release/E2E 工作树要重新装依赖（native worker 包不链接→跑的是别人的旧产物）。
4. staging 配置已点亮：验收所需配置项齐备（开放模型、空间 AI 服务、额度）。缺哪项按绿单自主点亮后重检；点亮失败或缺存档凭据→停、一句话报告缺什么。
5. 端口与隔离无冲突：实例号、调试端口空闲；发现被占，报告占用者等人裁决，不 kill 他方进程。
6. open-external 拦截接线（POO-544）：候选树 `apps/electron/e2e/live-admin/launch.ts` 的 WRAPPER_SOURCE 内嵌 `shell.openExternal` 录制不真开拦截，且 wrapper config 接好 `open_external_log`。任一缺失 → blocked（旧候选树不起跑：会把登录确认页真开进用户日常浏览器）。
7. 连接器身份夹具保活（POO-546）：夹具在时预检自动刷新（autofixed），失效或没有 `lark-cli` 只提示不阻塞；本项永远 PASS/AUTO-FIXED，只影响需要连接器「已连接」状态的旅程。
8. 验收浏览器入口（POO-547）：`scripts/e2e-preflight.ts` 第 8 项解析 Chrome for Testing（缺则自动装进 `~/Library/Caches/polo-acceptance/chrome-for-testing/`；失败且无缓存 → blocked 并给手动安装命令）、跑一次 sweep 清会话掐断遗留（清掉几条写进报告）、list-unmanaged 以非阻断提醒列出非入口启动的正式版 Chrome（带调试端口，只提醒不关）。浏览器腿一律走入口 `apps/electron/e2e/live-admin/acceptance-browser.ts` 起停，任何情况下不用 `/Applications/Google Chrome.app`。

另（建议项、不阻断起跑）：staging 验收账号先查在途 run 与结算状态，防间歇 409 假打断验收——查法与解锁见 §3 与 `references/staging-admin-verification.md` §3。

## 2. 服务端地址怎么配

- 客户端没有环境变量或启动参数能改地址；地址来自配置目录里 `config.json` 的 `adminUrl`（`packages/shared/src/config/storage.ts` 的 `getAdminUrl()`），没有才回落到 `apps/electron/resources/config-defaults.json` 的生产地址。
- 预发地址：`https://staging.admin.z-h-ai.com/`。
- 取法：启动命令的 `--admin-url <地址>`。启动命令会写进隔离配置目录并复核客户端没有改写它。
- **不要手工改日常客户端的配置文件来换地址。**
- 生产地址永不作为验收目标：启动命令硬检查 `validateAdminUrl`，地址主机名等于生产主机名（`polo-admin.z-h-ai.com`）就拒绝退出（错误码 `ADMIN_URL_IS_PRODUCTION`）。

## 3. 账号怎么取

- 本机已建档案：`~/.polo-acceptance/` 下 `accounts.json`（enterprise/personal 两档）为主；另有 obs358-local、obs358-staging、production 三个专用档案文件。存档路径可用环境变量 `POLO_ACCEPTANCE_ACCOUNTS_FILE` 覆盖。格式：`{ "schema_version": 1, "accounts": { "enterprise": { "identifier": "…", "password": "…" }, … } }`；文件权限必须 0600。
- 取法：启动/登录命令的 `--account <档案名>`。密码只在进程内使用，不进命令行、不进日志、不进证据文件。
- staging 登录优先密码登录（免短信）；生产登录需种验证码——属红单前置（碰生产库），非必要不做。
- 账号没建时用 `--fake-admin`（本地假服务 + 内置假账号，账号档案名 `fake`），**不拿日常账号顶替**。
- staging 验收账号的在途名额可能被未结算 run 占用，表现为间歇 409（POLO_IN_FLIGHT_LIMIT）或 Service Error 假打断验收（POO-526/501 两次实证）；起跑前先查该账号的在途 run 与结算状态（配方见 `references/staging-admin-verification.md` §3）。

### 连接器身份夹具（连接器「已连接」状态免扫码）

- **在哪**：`~/.polo-acceptance/connector-identities/<平台>/config/connectors/`——某次真实授权后验收实例 `config/connectors/` 的快照：`<账号id>.json` 连接记录 + `<平台>-home/<作用域>/` 身份目录（作用域目录名是 `<账号>::<空间>::<平台>` 的 URL 编码）。路径可用环境变量 `POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR` 覆盖。当前支持 feishu。
- **怎么用**：启动验收客户端加 `--seed-connectors`，启动器在重建实例目录后、拉起任何进程之前把夹具合并播种进实例 `config/connectors/`（目录 0700、软链不跟随）。夹具绑定验收账号与空间：账号或空间不同不会显示已连接。
- **怎么保活**：E2E 预检第 7 项自动刷新，只认随包 `lark-cli`（PATH 上的版本可能读不懂凭据：1.0.98 读 1.0.101 建的身份会报用户身份缺失）。访问令牌 2 小时过期、刷新凭据 7 天且滚动，靠预检续期；超过 7 天没跑预检就失效。**刷新凭据「用新废旧」**（2026-12-26 实测）：实例里播种进去的是副本，副本一旦自己刷新（实例连续运行超过 2 小时就会），夹具原件随即作废；同一时间只让一份活着。
- **回采**：实例跑完、`stop --purge` 之前，把实例 `config/connectors/` 下的 `<账号id>.json` 与 `feishu-home/<作用域>` 拷回夹具的 `feishu/config/connectors/`，整体替换该作用域目录（采集与回采是同一个拷贝动作）。预检第 7 项提示「身份夹具已失效」时不阻塞起跑（只影响需要已连接状态的旅程）：先看有没有还活着的实例可回采；没有才重新真实授权一次，再回采。

## 4. 隔离必须设的三项

只设配置目录不够——用户数据目录、单实例锁、凭据存储各有自己的根。

1. `POLO_AI_CONFIG_DIR`：配置目录（`packages/shared/src/config/paths.ts:19`）。决定 `config.json`、`config-defaults.json`、工作区目录读哪里。
2. `POLO_AI_SHARED_CREDENTIALS_DIR`：凭据存储目录（`packages/shared/src/credentials/backends/secure-storage.ts:647`）。不设时回落到配置目录。
3. `POLO_AI_INSTANCE`：实例号（`apps/electron/src/main/index.ts:514`）。把用户数据目录套到 `instance-N` 下，单实例锁随之分开；没有它第二个实例会因共享锁立刻退出。

启动命令还设了 `HOME`、`POLO_AI_RUNTIME_DISCOVERY_FILE`、`POLO_AI_TERMINAL_HOME`、`POLO_AI_APP_NAME` 并用包装入口拦掉协议注册（`setAsDefaultProtocolClient` / `removeAsDefaultProtocolClient`）。

**不要用 `bun run electron:dev` 起验收实例**：预加载被编成端到端模式，协议注册拦不住。贴近生产形态用 `bun run electron:build` 后跑产物。

### 验收浏览器纪律

1. 验收实例的 `shell.openExternal` 一律由 launch wrapper 录制不真开——主进程与 preload 双进程 patch（preload 侧经 `run/guard-preload.cjs` 注入，CLIENT_OPEN_EXTERNAL 能力处理器跑在 preload 进程，只 patch 主进程够不着），openExternal 造成的浏览器新页为零（记录在 `<实例目录>/run/open-external.jsonl`，一行一条 `{ts,url}`；已知局限：`shell.openPath` 打开本地文件——如右键「默认应用打开」.html——可落到默认浏览器，不在本护栏内，当前无 journey 触发）。journey 断言录制记录（browser-login-real approve/deny 都在点「开始」后轮询等同 URL 记录、deny 收尾另断言本次新增恰 1 条）；`launch.ts stop` 结果 JSON 带 `open_external_count`。
2. 浏览器腿一律走验收浏览器入口启动 Chrome for Testing（`apps/electron/e2e/live-admin/acceptance-browser.ts`：一次性 user-data-dir，用完由入口正常关闭并删目录，回执 browser.json 记录浏览器与版本）；不借用用户的 Chrome 程序（/Applications/Google Chrome.app），不把验收页开进用户日常浏览器。
3. 用户 Chrome 里的存量遗留验收页（POO-544 之前真开进去的 `/desktop-login?flow=…`）用 `scripts/close-acceptance-chrome-tabs.ts` 清理：匹配器只认 staging.admin.z-h-ai.com 的确认页（只关 staging 验收遗留页，不动其他页），默认 dry-run 只列出，显式 `--close` 才关；首次运行 macOS 可能弹自动化授权框，授权后重跑。
4. Chrome for Testing 实机三坑（POO-547 实证）：持久身份目录导航会挂起——入口已默认 `--incognito`；读用户钥匙串会弹系统密码框——入口已改假钥匙串；旅程收尾关闭浏览器时，地址以 `/json/version` 返回的端点为准，不硬编码端口。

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
- 登录：`admin:login`
- 出处：`packages/shared/src/protocol/channels.ts`

## 7. 用例与台账放哪

- 可执行用例目录：`apps/electron/e2e/live-admin/journeys/`（已有 26 个文件：既有旅程与探针，含重型先例；新旅程卡在此建用例）。
- 用例元数据七个字段（同上游 Spec 第 7 节）：id、name、journeys、entrypoints、dimensions、evidence、owner。
- 已发布内容用例册（48 条，2026-12-24）：`~/reports/2026-12-24-polo-summary-group-review/验收用例-已发布内容.md`，将按验收基线线并入仓内跨卡台账（落点由该线定）。
- 证据位置：`--evidence-dir` 指定的目录（验收时是 `/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/<卡号>/<运行编号>`），不在本仓库工作树内；回执格式见 `references/evidence-and-report.md`。
- 用例基线固定后随需求迭代维护；Agent 自拟的用例在用户确认前不算数（2026-12-24 拍板）。

## 8. staging 与后台侧核验（入口）

staging 库只读查询、AI 服务配置点亮、计费核验、兑换码、真模型探针、在途锁死解法：`references/staging-admin-verification.md`。生产侧同名操作一律红单。

## 9. 驱动真实客户端（入口）

CDP 连接方式、webview guest target、驱动脚本用法坑、登录选择器、预检八项的具体查法、验收浏览器入口用法：`references/client-driving.md`。

## 10. 证据与回执（入口）

证据目录约定、REPORT 结构、回执字段、大输出落盘纪律：`references/evidence-and-report.md`。

## 11. 已知环境不具备项

见同目录 `acceptance-facts.json` 的 `known_gaps`。
