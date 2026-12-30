# live-admin：连预发的隔离验收客户端

一条命令起一个隔离的、服务端地址指向预发的 polo 客户端，并能用验收账号登录。隔离约定、账号格式与已知副作用见 `.agents/skills/polo-ai-client-acceptance-facts/SKILL.md`（仓库根 `AGENTS.md` 有入口行）。

## 用法

在仓库根执行。

起隔离客户端（连预发，账号建好之后）：

```
bun apps/electron/e2e/live-admin/launch.ts --admin-url https://staging.admin.z-h-ai.com/ --account enterprise
```

起隔离客户端（账号未建，用本地假服务验证启动与登录）：

```
bun apps/electron/e2e/live-admin/launch.ts --fake-admin --instance 907 --evidence-dir <目录>
```

浏览器授权登录（对已启动的实例）：假服务实例由决策端点自动批准；真实地址实例**缺省全自动**——走下面 `browser-login-real.ts` 的同一条链（密码预登录 + consent 批准），不需要人在浏览器里确认；显式 `--manual` 才等真人（缺省 5 分钟）。POO-401 起 login.ts 的命令行参数与结果形状不变，`--account` 仍记档案名。

```
bun apps/electron/e2e/live-admin/login.ts --account enterprise --instance 907 --evidence-dir <目录>
```

真链路浏览器登录（POO-430，对真实地址实例全自动；`login.ts` 的缺省路径就是它的 approve 场景）：验收浏览器入口（`acceptance-browser.ts`，POO-547）起的 Chrome for Testing 先用账号档案的密码在同源页面 `POST /api/auth/login`（头 `x-client: organization-console`）拿到 `organization_session` cookie，再打开客户端「复制登录链接」给的 authorizeUrl 出 consent 卡并点批准/拒绝；不需要短信。证据目录的 `browser.json` 记本次浏览器（二进制/版本/bundle id/关闭方式与耗时；入口拒绝或启动失败时写 rejected 原因）。`--admin-origin` 必须与 launch 的 `--admin-url` 同源；账号读 `~/.polo-acceptance/accounts.json` 的 `--account-role` 档案，密码不进日志与结果 JSON。consent 卡账号标签默认「非空即放行」——displayName 与档案末四位不一致不再误报 `ACCOUNT_LABEL_MISMATCH`，结果 JSON 记 `account_label_check: accepted-non-matching` 与 `account_label`，stderr 有提示；`--strict-account-label` 恢复末四位严格断言。短信验证码模式（`--sms-bearer`）已预留未实现）：

```
bun apps/electron/e2e/live-admin/browser-login-real.ts --instance 907 --evidence-dir <目录> --admin-origin https://staging.admin.z-h-ai.com --scenario approve --account-role enterprise
```

收尾（`--purge` 会删除实例目录，里面有登录后的凭据）：

```
bun apps/electron/e2e/live-admin/launch.ts stop --instance 907 --purge
```

单独起假服务（launch 内部也是这样起它）：

```
bun apps/electron/e2e/live-admin/fake-admin.ts --state <状态文件>
```

本机分享服务 stub（POO-432 分享撤销验收用，配 `--viewer-url`）：

```
bun apps/electron/e2e/share-revoke-dlink/local-stub.ts --port 8787
bun apps/electron/e2e/live-admin/launch.ts --fake-admin --instance 907 --viewer-url http://127.0.0.1:8787
```

stub 复用生产分享服务的路由实现（`apps/public-api`）加进程内内存仓储，另加控制端点：`POST /__ctl/offline`、`POST /__ctl/online` 模拟断网与恢复，`POST /__ctl/forget/:id` 让服务端忘掉某个分享（下一次 DELETE 得 404），`GET /__ctl/log` 看请求日志（只记方法、路径、状态码与是否带令牌头，绝不记令牌值）。仅供开发与验收，不进打包产物。

参数：

| 参数 | 说明 |
|---|---|
| `--admin-url <地址> \\| --fake-admin` | 二选一；地址只收 http/https；生产主机名会被硬检查拒绝（退出 2，`ADMIN_URL_IS_PRODUCTION`） |
| `--account <档案>` | 账号档案名（`enterprise` / `personal`；假服务固定 `fake`）。launch 连真实地址时必填（缺了起不来）；login 缺省用会话里记的档案，假服务模式的实例两者都没有时用 `fake`。login 在真实地址实例上读该档案的账号密码做密码预登录（只在本进程内使用，不进日志与结果 JSON）；`--manual` 与假服务不读档案，档案名只进结果 JSON |
| `login --manual` | 只对真实地址实例有意义：不走密码预登录，等真人在浏览器里确认（缺省 5 分钟，结果里 `LOGIN_TIMEOUT` 即没等到）。缺省是全自动，验收不要加这个参数 |
| `login --accounts-file <文件>` | 覆盖账号档案文件路径（缺省读环境变量 `POLO_ACCEPTANCE_ACCOUNTS_FILE`，再缺省 `~/.polo-acceptance/accounts.json`；权限必须 0600） |
| `--instance <N>` | 实例号 1..99999，缺省环境变量 `POLO_LIVE_ADMIN_INSTANCE`，再缺省 907 |
| `--instance-root <目录>` | 实例根目录（launch/stop/login 都接受）：指定后实例目录是 `<目录>/instance-<N>`（`--instance` 的缺省逻辑不变；目录不存在则创建，mode 0700），不指定时仍在 tmpdir 下。不得指向 `/var`、`/tmp`、`/private` 开头的路径——macOS 上它们带软链祖先（`/var` → `/private/var`），产品侧 `validateFilePath` 按真实路径比对允许根，会把实例内文件一律判「允许范围外」（POO-330 按位置附件流程无法激活），报 `INSTANCE_ROOT_UNSAFE`（退出 2）；请指到真实目录，如 `/Users/<你>/polo-acceptance-907` |
| `--repo-root <根>` | 缺省脚本目录往上四级；launch 必须是有 `apps/electron/dist/main.cjs` 的工作树（stop 不要求，产物清掉后也能收尾） |
| `--evidence-dir <目录>` | 证据目录；不能在工作树内；缺省也读环境变量 `POLO_ACCEPTANCE_EVIDENCE_DIR`（只对 launch 与 login 生效，stop 不读环境变量）；`login.ts` 必须给 |
| `--debug-port <端口>` | 缺省 0（系统分配）；指定了且被占用就直接失败，不起进程 |
| `--viewer-url <回环 origin>` | POO-432：分享服务地址覆盖，写入子进程环境 `POLO_AI_VIEWER_URL`。只接受 `http://127.0.0.1:<端口>`、`http://localhost:<端口>` 或 `http://[::1]:<端口>`（必带显式端口，不带路径/查询/锚点；非法值解析期即拒，退出 2）。仅未打包运行生效——打包客户端恒用生产常量 `app.polo.z-h-ai.com`，环境变量被忽略。`stop` 不接受该参数 |
| `--seed-connectors` | POO-546：启动前把连接器身份夹具（`~/.polo-acceptance/connector-identities/`，可用环境变量 `POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR` 覆盖）合并播种进实例 `config/connectors/`，连接器「已连接」状态免扫码（夹具绑定验收账号与空间）。清空实例目录之前先完成预检与夹具账号记录解析（G4）：夹具目录缺失或没有平台带 `config/connectors` 报 `SEED_CONNECTORS_MISSING`、账号记录损坏报 `SEED_CONNECTORS_INVALID`，都退出 2 且实例目录原样保留。播种只带本平台的连接记录（记录里混着的其他平台行不进实例），多个平台提供同名账号记录时按 `space + connectorId` 并集合并，不后写覆盖先写。结果 JSON 带 `seeded_connectors` 字段。`stop` 不接受该参数 |
| `stop --purge` | 收尾时删除整个实例目录 |
| `stop --all` | 发现式收尾（POO-596）：按 ps 全表扫描发现客户端形态进程并按归属处置，默认只收**本工作树归属**的 `launch-wrapper` 实例（台账 `run/instance.json` 优先，无台账看 Electron 二进制路径），其他工作树与归属不明只报。与 `--instance` / `--instance-root` / `--purge` 互斥（退出 2）——`--all` 只收进程，不删任何实例目录（并行会话保留登录态的实例目录是资产） |
| `stop --all --dry-run` | 只读：列出发现清单与计划（`action:'stop-planned'`），不发任何信号、不删任何东西。真机收尾前固定先跑这一步看清单 |
| `stop --all --include-other-worktrees` | 显式放行其他工作树归属的 `launch-wrapper` 实例（并行会话机器上先核归属再放行） |
| `stop --all --kill-pid <pid,pid>` | 点名放行：只接受清单里类别为 `unknown` / `script-shell` / 归属不明的 `launch-wrapper` 的 pid；`dev` 与 `packaged`（正式 Polo / 打包副本）是受保护类，一律 `refused` 不动，`--dry-run` 下也回 `refused`。发信号前逐字核对当前命令行等于发现时命令行（防 pid 复用） |

每个 `--all` 的发现项都带 `category`（`launch-wrapper` / `dev` / `packaged` / `script-shell` / `unknown`）、`attribution`、完整命令行与台账读数（`ledger.found:false` 的无台账实例会被点名而非静默）。`dev`（`bun run electron:dev` 等开发态实例）与 `packaged` 没有任何旗标可放行。

退出码：0 成功（stop 含「只有待确认清单、无本实例范围残留」）；1 启动或登录失败（进程已清理），或 stop 收尾后 `residual_processes` 非空（stderr 一行 `[live-admin] 残留 N 个进程，见 residual_processes`）；2 用法错误。标准输出只有一个 JSON 结果对象，过程信息走标准错误（前缀 `[live-admin]`）。失败时字段是 `ok`、`code`、`message`、`hint`、`stderrTail`（客户端标准错误末 20 行，已脱敏）。

## 前提

- 先在仓库根 `bun run electron:build`（构建产物比 HEAD 提交旧时启动会警告）。
- 依赖已安装（`bun install`）；macOS；构建产物 `apps/electron/dist/main.cjs` 与 Electron 可执行文件存在。
- 账号文件 `~/.polo-acceptance/accounts.json`（权限 0600），或用 `--fake-admin`。
- 每次启动验收客户端之前，先备份日常客户端的两份配置文件（只复制，不改日常客户端的任何文件）：

```
B=~/.polo-acceptance/daily-config-backup/$(date +%Y%m%d-%H%M%S); mkdir -p ~/.polo-acceptance "$B" && chmod 700 ~/.polo-acceptance "$B"
for f in ~/.polo-ai/config.json ~/.polo-ai/config-defaults.json; do [ -f "$f" ] && cp -p "$f" "$B/" && chmod 600 "$B/$(basename "$f")"; done
```

## 已知副作用

- 调试端口开在本机回环地址（`127.0.0.1`），运行期间本机其他进程可以连上它。
- 程序坞会多一个带 `Acceptance` 字样的应用图标（`POLO_AI_APP_NAME=Polo AI Acceptance <N>`）。
- 客户端会访问 `--admin-url` 指向的服务端（预发或本地假服务）。
- 首次运行可能弹 macOS 钥匙串授权框（Electron Safe Storage 条目在钥匙串里，环境变量接不住；是否按应用名隔离未核实）。

## 收尾

单实例收尾（要删目录才带 `--purge`；不带则保留实例目录与登录态）：

```
bun apps/electron/e2e/live-admin/launch.ts stop --instance 907 --instance-root ~/polo-acceptance-907 --purge
```

干净的判据是结果里的 `clean`：`no_residual_process` 为 true 且 `protocol_handler_changed` 不为 true（POO-596 起 `ok` 只表示命令执行完成，不再当「干净」用）。`no_residual_process` 一律取「收尾后复扫」的结果：同实例号在别的实例根下还活着、或进程收不掉时，它会以 pid＋完整命令行＋归属列进 `residual_processes` 并退出 1，不再回「已清理干净」的假成功；其他工作树归属的同号实例列进 `reported`（退出不变 0）。旅程脚本（apps-refactor 系列）重启的实例同样收得到：四个正当启动点都会向实例目录写台账 `run/instance.json`。无会话文件收尾时 `had_session` 为 false，此时 `protocol_handler_changed` 与 `other_instances_still_running` 为 null——没有基线，未比较。证据已在 `--evidence-dir`。再核对一遍日常客户端两份配置的 sha256 与启动前备份一致。

本机全清点（只读先看清单）：

```
bun apps/electron/e2e/live-admin/launch.ts stop --all --dry-run
bun apps/electron/e2e/live-admin/launch.ts stop --all
```

`--all` 默认只收本工作树归属的实例，`dev` / `packaged` / 其他工作树 / 归属不明只报不收——清单里每一项都点名（类别、归属、命令行），收不干净的用 `residual_processes` 如实列出。多会话机器上同一工作树的并行会话实例无法互相区分，放行前先核对清单里的 `instance_dir` / `started_by` / `started_at`。

协议处理器变了的恢复办法：重启一次日常客户端（LaunchServices 会重新登记）；启动命令的包装入口已拦掉协议注册，正常流程不会发生。

## 排障顺序

1. 先看结果 JSON 里的 `code`（错误码见 SKILL.md 与失败 JSON 的 `hint` 字段）。
2. 再看实例目录 `run/client-stderr.log` 的末尾（结果 JSON 的 `stderrTail` 就是它的脱敏摘要）。
3. 端口被占：`--debug-port` 指定端口被占用报 `DEBUG_PORT_IN_USE`，换端口或省略。
4. 产物缺失：报 `BUILD_OUTPUT_MISSING`，先 `bun run electron:build`。
5. 实例已在运行：报 `INSTANCE_ALREADY_RUNNING`，先 `stop`（需要保留登录态时不带 `--purge`）。
