# 驱动真实客户端：配方、坑与起跑预检

> 配套 SKILL.md 第 1 节（起跑自检八项）与第 4 节（隔离三件套）。所有驱动都在隔离实例上做；驱动脚本与本节探针范例属于开发自测工具，验收用例放 `apps/electron/e2e/live-admin/journeys/`。

## 1. 起跑自检八项的具体查法

1. **实例目录真实路径**：`realpath <项目实例目录>`；macOS `/var` 是 `/private/var` 的软链，落在里面的路径会被客户端文件校验（POO-330 约束）拒绝。起实例时显式传真实目录（如 `~/polo-acceptance-<N>`）。
2. **构建产物一致**：记录构建命令退出码再看产物（后台构建 `BUILD_EXIT=1` 被吞，E2E 会跑旧产物假绿）；比 `apps/electron/dist/main.cjs` 的 mtime 与源树最新提交时间，落后就重建。
3. **依赖与包链接**：release/E2E 工作树先装依赖——native worker 包没链接时构建"成功"但跑的是别的旧产物（12-23 两次踩同一坑）。`bun install` 后再构建。
4. **staging 账号与配置**：脚本第 4 项恒验验收账号——档案里的 enterprise、personal 档各登录一次 staging，登不上 → blocked 并指名档案与归因（401/403 账号或密码、429 限流、5xx 服务端）；传了 `--require-model` 才追加模型点亮检测（开放模型、空间 AI 服务、额度三项齐备才算点亮，配方见 `staging-admin-verification.md` 第 2 节）。点亮失败→停+一句话报告缺什么。假服务验收（`launch --fake-admin`）预检加 `--fake-admin` 跳过本项。
5. **端口与隔离**：实例号（`POLO_AI_INSTANCE`）与 CDP 端口要空闲；`lsof -iTCP:<port> -sTCP:LISTEN` 查占用。被占时报告占用者（进程名+启动时间），等人裁决，不 kill 他方进程（本机多次发现并行会话的验收实例挂着）。
6. **open-external 拦截接线（POO-544）**：`scripts/e2e-preflight.ts` 第 6 项静态断言候选树 `apps/electron/e2e/live-admin/launch.ts` 的 WRAPPER_SOURCE 含 `shell.openExternal` 拦截与 wrapper config 的 `open_external_log` 接线；任一缺失 → blocked（旧候选树不起跑）。手工复核：`grep -n "shell.openExternal" apps/electron/e2e/live-admin/launch.ts`。
7. **连接器夹具验活与保活（POO-546/POO-588）**：`scripts/e2e-preflight.ts` 第 7 项自动保活连接器身份夹具（无夹具/无 `lark-cli`/已失效都只提示不阻塞），并一并验活授权窗登录态夹具 `<夹具根>/feishu/auth-partition/`（只读 Cookies 有效期，缺失/有效/过期/读不出都 pass）；用法与采集见 SKILL.md 第 3 节「连接器夹具」。
8. **验收浏览器入口（POO-547）**：`scripts/e2e-preflight.ts` 第 8 项自动跑（解析 Chrome for Testing、sweep 清遗留、list-unmanaged 提醒）；手工复核 `bun apps/electron/e2e/live-admin/acceptance-browser.ts resolve`（打印二进制与版本，缺则安装）。

## 2. CDP 连接方式

- 最完整样板：`polo-dir/POO-134/feature/polo-ai-goal/scripts/electron-goal-e2e.ts`——wrapper 拦 `setAsDefaultProtocolClient`、校验 main.cjs 哈希、`spawn(electron, ['--remote-debugging-port=0', wrapper])`，从 stderr `DevTools listening on ws://127.0.0.1:<port>/` 取端口；`GET /json/version` → `Target.getTargets` → 选 `type==='page'` 且 url 含 `renderer/index.html` → `Target.attachToTarget {flatten:true}` → `Runtime.enable`；点击 `Input.dispatchMouseEvent`、输入 `Input.insertText`。
- 轻量版：`GET /json/list` 直连页面 ws（注意各历史文件默认端口不一致，显式指定）。
- **应用是独立 guest target**：应用面板是 `<webview>`（非 iframe），主窗口 target 上看不到应用 DOM；要么 CDP 另挂 guest target，要么宿主里 `document.querySelector('webview').executeJavaScript(...)`。
- 要贴近生产形态：`bun run electron:build` 后跑产物（`electron:dev` 预加载是 E2E 模式，见 SKILL.md 第 4 节）。
- 原样发布包副本可直接跑：`"<副本>/Contents/MacOS/Polo AI" --remote-debugging-port=<端口>`；**不要改包内文件**（签名封印破坏后在 exec 阶段被系统挂起，零日志无弹窗）。打包版 userData 在 `~/Library/Application Support/@polo-ai/electron/instance-<N>`；测完只删自己的 instance-<N> 与同级 `sentry/`。

## 3. 手写 CDP 驱动的用法坑

下面的经验来自各线的手写驱动（最早的 client-rehearsal 系脚本已不在本仓）。**登录与起实例不要手写**——第 4 节有现成工具；实在要手写驱动别的页面时：

- `fill` 会重复插入文字（点击+insertText 失败再 Cmd+A 重试，而 Cmd+A 没全选）——精确输入：focus → 光标到末尾 → 按现有字数逐个 Backspace → `Input.insertText`。
- `click` 的 js-finder 是**不带括号的箭头函数** `() => {…return {x,y}}`；IIFE 写法报 not a function。finder 长就写文件再 `"$(cat 文件)"` 传。
- `eval --file` 默认只回前 6000 字符；管道 `tail -n +3` 会把结果第 1 行（PASS 行）一起吃掉——先看全量再裁。必须绝对路径。
- 截图 2800 宽被查看工具二次缩放，量尺寸一律 `getBoundingClientRect`；裁剪用 `sips --cropOffset <y> <x>`，**分量不能为 0**（0 被当未指定→居中裁剪），写 1。
- 模拟窗口宽度用 `Emulation.setDeviceMetricsOverride`；**deviceScaleFactor 不能给 0**（覆盖卡死且 clear 无效，复位=先设回正常值再 clear）。
- 命名框回车提交要 keyDown 带 `text:"\r"`；斜杠菜单打开时直接发原始 Enter 才是「接受」，先点输入框会把菜单点关。
- 右栏自研下拉菜单项没有 `role=menuitem`，用 `[data-simple-dropdown-item="true"]`；开菜单与点菜单项要在同一条 CDP 会话里完成。
- 隐藏容器里的元素 `getBoundingClientRect` 仍有尺寸，判可见要沿祖先链查 opacity/visibility/display 并做 `elementFromPoint` 命中；同一 testid 可能有多份，finder 加可见性过滤。
- 左栏 rail 由会话列表表头 `navigator-sidebar-toggle`（aria「切换侧栏」）控制；项目齿轮 `project-tab-settings` 在 rail 表头里；**右侧栏打开时 rail 打不开**（自动隐藏，无恢复按钮），先进设置先收右栏。
- toast 约 4 秒消失，视觉截图容易错过，证据用 DOM 实录补。
- 探针自己会出错（选择器过期、正则漏 oklch、testid 改名）——先截图核对再判产品问题。
- React 受控输入直接 `input.value = v` 再派 `input` 事件，表单读不到新值（提交的还是旧值）——要用原生 setter：`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)` 再派发 `input` 事件（2026-12-28 飞书线实证；正因为这条，登录才不要走填表单）。
- 首页应用卡、页签这类按钮 `el.click()` 不触发，要完整的 `mousedown → mouseup → click` 鼠标事件序列（2026-12-28 飞书线实证）。
- 连接器授权窗是同一 Electron 进程里的独立页面目标：`Target.getTargets` 里按标题（如「连接飞书 · Polo」）找到它再附着，官方页面上的按钮由 CDP 代点（见 SKILL.md 第 3 节「连接流程本身怎么验」）。授权窗的网页登录态有一份夹具：采集（人工登录一次后 `launch.ts stop` 自动回采）与播种（`--seed-connectors`）的口径见 SKILL.md 第 3 节「连接器夹具」②，夹具分区在 `<夹具根>/feishu/auth-partition/`。

## 4. 登录（全自动）与卡住时的自救

客户端自 v0.73.0（POO-401，2026-12-16 上线）只有「浏览器授权登录」：登录卡上只有「开始」按钮、等待块和「复制登录链接」，没有密码/短信表单。登录由工具做，不手写驱动。

- **一条命令**：`launch.ts … --admin-url <预发地址> --account <档案> --instance <N> --instance-root <根>` 起实例后跑 `login.ts --account <档案> --instance <N> --instance-root <根> --evidence-dir <目录>`。真实地址实例缺省全自动（内部就是 `browser-login-real.ts` 的 approve 场景）：验收浏览器入口起的 Chrome for Testing 打开客户端「复制登录链接」给的 authorizeUrl → 同源 `fetch POST /api/auth/login`（头 `x-client: organization-console`，只落 `organization_session` cookie，**不填网页表单**）→ 重开 authorizeUrl 出 consent 卡 → 点批准 → 客户端轮询落登录态。实例已登录时直接返回成功。结果 JSON：`ok`、`screen`（home / space-select）、`account_profile`、`open_external_recorded`；证据目录另有 `browser.json`（浏览器与版本）。
- **什么时候直接用 `browser-login-real.ts`**：要 deny 场景（`--scenario deny`）、要单独的登录证据文件（`browser-login-real-<scenario>-result.json`）、或用 `--account-role personal` 登个人档。`--admin-origin` 必须与 launch 的 `--admin-url` 同源。
- **`login.ts --manual`**：只等真人在浏览器里确认（缺省 5 分钟，`LOGIN_TIMEOUT` 即没等到）。验收不要加。
- 登录态掉了：同实例重跑 `login.ts`，重新全自动登一次。
- 手机号验证码登录在客户端已随 POO-401 下线（短信登录只在网页端）；staging 无短信通道，新用户手机注册链路标 SKIP（见 facts `known_gaps`）。生产种码=红单（碰生产库+HMAC secret），配方不在本仓。

**登录卡住：先按结果里的 `code` 自救，最后才怀疑账号**

| 结果里的 `code` | 含义 | 自己做什么 |
|---|---|---|
| `SESSION_NOT_RUNNING` / `SESSION_CORRUPT` | 实例没起、进程不在、或不是 `launch.ts` 起的（没有会话文件） | 用 `launch.ts` 重起；手写 wrapper 起的实例没有护栏，不要接着用 |
| `ACCOUNT_FILE_MISSING` / `ACCOUNT_FILE_NOT_PRIVATE` / `ACCOUNT_PROFILE_MISSING` | 档案文件缺、权限不是 0600、没有这个档名 | `chmod 600`；`--account` 换成档案里有的档名 |
| `BROWSER_LOGIN_UNAVAILABLE` | 部署把浏览器登录关了 | 核对 staging 的 `browserLoginEnabled`（绿单可点亮） |
| `WAITING_BLOCK_MISSING`，stderr 有 `desktopLoginInit failed: Failed to reach admin server` | 客户端连不上 staging（网络瞬时） | 等 10 秒重跑一次（2026-12-27 车 2 实证重跑即过）；持续则查 staging 可达性 |
| `AUTHORIZE_URL_MISSING` | 剪贴板没拿到授权链接 | 核对客户端窗口没被最小化（`navigator.clipboard` 需要焦点）；清掉剪贴板里的旧链接后重跑 |
| `OPEN_EXTERNAL_NOT_RECORDED` | 实例不是本仓 `launch.ts` 起的，openExternal 护栏没接上 | 不要继续；用 `launch.ts` 重起 |
| `PRE_LOGIN_FAILED` + HTTP 401/403 | **账号或密码真的不对**——只有到这里才轮到账号问题 | 与预检第 4 项同一判据：取证后修档案或重建验收账号并写回档案；不换手填表单、不拿别的账号顶 |
| `PRE_LOGIN_FAILED` + HTTP 429 | 限流 | 等一分钟重跑 |
| `CONSENT_CARD_MISSING` | 密码 cookie 没落进浏览器，或授权页改版 | 看 `browser-login-real-chrome-authorize-initial.png`；页面改版就更新本 journey 的 consent 选择器（出自 polo-admin 仓 `desktop-login-views.tsx`） |
| `LOGIN_REJECTED` / `LOGIN_TIMEOUT` | 批准已提交但客户端没收敛 | 看 `run/client-stderr.log`，重跑 |

起实例时的三个用法错（2026-12-28 飞书线逐个撞过）：连真实地址漏了 `--account` → `ACCOUNT_PROFILE_MISSING`；`--debug-port` 被占 → `DEBUG_PORT_IN_USE`（换端口，不 kill 别人的进程）；同实例号已在跑 → `INSTANCE_ALREADY_RUNNING`（先 `stop`）。产物目录没有 package.json，直接 `Electron dist/` 会零日志无声挂起——起实例只走 `launch.ts`。

**两条硬规矩**（2026-12-28 飞书线：误判「凭据过期」把登录推给用户三次、耗了约 2 小时 48 分，账号其实完好）：①不下没验证的结论——「登录未完成」两次就断定账号过期，而同一组凭据换个方式一测就是 200；②网页登录页短信、密码两个表单并存，默认露出短信表单，而且是 React 受控输入——所以不走表单，走上面的接口预登录。

## 5. 复用实例目录惯例

- 长期验收实例放在 `~/polo-acceptance-<N>` 这类真实路径；profile 内保留 staging 登录态与验收专用项目，可跨会话复用。
- 实例号分配先查活性（并行会话常挂 6 小时级验收实例）；确认无主再复用号段，清场只清自己起的。

## 6. openExternal 录制与断言（POO-544）

- launch wrapper 把验收实例的 `shell.openExternal` 拦成「录制不真开」：主进程与 preload 双进程 patch（登录卡 CLIENT_OPEN_EXTERNAL 能力处理器跑在 preload 进程，preload 侧由 `session.registerPreloadScript` 注入 `<实例目录>/run/guard-preload.cjs`，把 preload 世界的 shell 换成向主进程发 `poo544:record-open-external` 落盘）。每次调用把 `{ts, url}` 追加写进 `<实例目录>/run/open-external.jsonl`（JSONL，一行一条），返回已兑现的 Promise，永不真开系统浏览器——openExternal 范围内浏览器新页为零；已知局限：`shell.openPath` 打开本地文件（右键「默认应用打开」.html 等）可落到默认浏览器，不在护栏内，当前无 journey 触发。挂钩与注册结果显形在 `run/wrapper-diag.json` 的 `open_external_guard` 节，未就位会在启动核对（`OPEN_EXTERNAL_GUARD_NOT_INSTALLED`）拦下。`launch.ts stop` 的结果 JSON 带 `open_external_count`；解析入口是 `readOpenExternalRecords(path)`（launch.ts，唯一口径，坏行跳过）。
- journey 断言（browser-login-real，需实例由本仓 launch.ts 启动）：approve/deny 场景都在剪贴板取得 authorizeUrl 后轮询（≤5s）等录制文件出现同 URL 记录，等不到报 `OPEN_EXTERNAL_NOT_RECORDED`（拦截未生效，别再跑下去）；deny 收尾另断言本次 journey 新增恰 1 条与 authorizeUrl 一致的记录（基线在点「开始」前记录，同实例重试不误报），否则报 `OPEN_EXTERNAL_RECORD_MISMATCH`。结果 JSON 的 `open_external_recorded` 字段是记录数。历史遗留的真开页用 `scripts/close-acceptance-chrome-tabs.ts` 清理（默认 dry-run，匹配器只认 staging.admin.z-h-ai.com 的 /desktop-login?flow=…）。

## 7. 验收浏览器入口（POO-547）

浏览器腿统一走 `apps/electron/e2e/live-admin/acceptance-browser.ts`，一条命令起、一条命令收；各会话 Agent 临时用浏览器也走这组命令，不再手写 spawn，也不借用用户的 Chrome 程序（`/Applications/Google Chrome.app`，入口根本不提供这个选项）。

- 起：`bun apps/electron/e2e/live-admin/acceptance-browser.ts start`（默认无头、`--remote-debugging-port=0` 随机端口；`--headed` 带窗口、`--port N` 固定端口）。浏览器以隐身身份（默认 `--incognito`；真机实测 Chrome for Testing 159 持久身份下导航挂起、隐身正常）启动，cookie 只在本次会话内有效；不访问用户钥匙串（默认 `--use-mock-keychain`，cookie 用固定假钥匙加密，避免每实例弹系统授权框）。输出一行 JSON：`ws_url`/`port`/`pid`/`record_path`/`binary`/`version`。
- 收：`bun apps/electron/e2e/live-admin/acceptance-browser.ts stop <record_path>`（只收 tmpdir 直下的本入口记录文件）——先核对归属记录与进程身份（pid 正整数、命令行以记录 binary 开头且带本次 --user-data-dir、调试端口监听者恰为该 pid）才发 CDP `Browser.close`（地址取自 /json/version）等 20 秒（159 实测约 10.3 秒退出，留足余量）→ SIGTERM 等 5 秒 → 仍不退才 SIGKILL；退出后删一次性身份目录与归属记录，回执 JSON 带 `via`（browser-close/sigterm/sigkill/already-exited；pid-reused/invalid=身份核对不过，只处理记录、绝不动进程与目录；unverifiable=取不到进程命令行（ps 一时失败/僵尸），无法核对身份、未处理——保留归属记录不发信号，退出码 1，不是需要手动清理的失败，下次巡检会再核对）与 `elapsed_ms`。
- 解析与缓存：`… resolve` 打印二进制与版本（缺则从官方最新稳定版清单下载装进 `~/Library/Caches/polo-acceptance/chrome-for-testing/<版本>/`，清单结果在缓存目录 latest-stable.json 记 24 小时）；`… resolve --refresh` 跳过 24 小时有效期强制重查清单（人工排查用）；`POLO_ACCEPTANCE_CHROME` 可显式指定 Chrome for Testing 可执行文件，bundle id 不是 `com.google.chrome.for.testing` 就拒绝（不回退到任何别的浏览器）。
- 巡检遗留：`… sweep` 只动带本入口归属记录（tmpdir 下 `polo-acceptance-browser-*.json`）的浏览器——记录非法（pid 非正整数等）只报不动；进程已不在的删现场（身份目录不在 tmpdir 直下则不删）；进程还在但身份核对不过（pid 被复用/记录被伪造）只删记录、进程与目录不动；取不到进程命令行（unverifiable，无法核对身份）保留记录只报不动、不发信号；存活、身份核对过、记录带 owner_pid 且启动方已退出且调试端口无已建立连接的立刻按关闭流程收掉（进程内调用请传 `ownerPid`（`process.pid`，browser-login-real 已带），启动方退出后浏览器会在下一次巡检被收掉；命令行启动的没有 owner_pid，按 24 小时宽限处理）；其余存活、身份核对过、调试端口无已建立连接且启动超过 24 小时的按关闭流程收掉；其余不动。`… list-unmanaged` 只报不动，列两类：非入口启动的正式版 Chrome 主进程且带 `--remote-debugging-port=`（排除 for Testing 与 Helper），以及失联的入口浏览器（进程命令行是本入口布局的 Chrome for Testing 主进程、`--user-data-dir` 基名带 `polo-acceptance-browser-` 前缀，但临时目录下没有任何归属记录引用它——只报 pid/身份目录/调试端口/启动时间，不关闭）。

## 8. 收尾核对（POO-596）

实例台账与发现式收尾后，「收干净了」按三步核对，不凭单次 stop 的回执下结论：

1. **先只读看清单**：`bun apps/electron/e2e/live-admin/launch.ts stop --all --dry-run --evidence-dir <E>`——列出全机发现项（类别 / 归属 / 完整命令行 / 台账读数），不发任何信号。正式 Polo 以 `packaged`、开发态实例以 `dev` 在列且只报不收；无台账的疑似实例以 `ledger.found:false` 点名。
2. **再单实例收尾**：`bun apps/electron/e2e/live-admin/launch.ts stop --instance <N> --instance-root <根> --purge --evidence-dir <E>`——判据看结果里的 `clean`（不是 `ok`）；`residual_processes` 非空会退出 1 并逐项列出 pid＋命令行＋归属。
3. **再跑一次第 1 步的 dry-run**：本工作树的 `launch-wrapper` 清空、正式 Polo 的 pid 与收尾前相同，才算收干净。

ST-04/ST-05 证据清单：`E/stop-discovery-before.json`（收尾前 dry-run）、`E/stop-result.json`（单实例收尾）、`E/stop-discovery.json`（收尾后 dry-run）、以及 `ps -axo pid,command | grep -F "<实例目录>"` 无输出的截图或落盘文本。台账核对：`cat <实例目录>/run/instance.json` 的 `pid` 与 `ps` 里的主进程 pid 一致、`repo_root` 是起它的工作树。

注意：`--all` 不接受 `--purge`（只收进程不删目录）；其他工作树归属的实例默认只报，放行需 `--include-other-worktrees`；`--kill-pid` 对 `dev` / `packaged` 一律 `refused`（带 `--dry-run` 也一样），没有整类放行的旗标。
