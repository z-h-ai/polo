# 驱动真实客户端：配方、坑与起跑预检

> 配套 SKILL.md 第 1 节（起跑自检九项＝第 0 项执行位＋八项环境自检）与第 4 节（隔离三件套）。所有驱动都在隔离实例上做；驱动脚本与本节探针范例属于开发自测工具，验收用例放 `apps/electron/e2e/live-admin/journeys/`。

## 1. 起跑自检的具体查法（第 0 项执行位＋八项环境）

第 0 项执行位（wow2-host，POO-680）的查法即跑脚本首项，语义见 SKILL.md §1「第 0 项」块；本机不 ssh 探针的手工对照＝`ssh -o RemoteCommand=none -o BatchMode=yes wow2 true`（可达）＋`ssh wow2 uptime`（load1）＋`ssh wow2 'ps -Ao args= | grep launch-wrapper.cjs | grep -v grep | wc -l'`（活跃实例数）＋远端 `ps -Ao args=` 查重活签名。

1. **实例目录真实路径**：`realpath <项目实例目录>`；macOS `/var` 是 `/private/var` 的软链，落在里面的路径会被客户端文件校验（POO-330 约束）拒绝。起实例时显式传真实目录（如 `~/polo-acceptance-<N>`）。
2. **构建产物一致**：记录构建命令退出码再看产物（后台构建 `BUILD_EXIT=1` 被吞，E2E 会跑旧产物假绿）；比 `apps/electron/dist/main.cjs` 的 mtime 与源树最新提交时间，落后就重建。
3. **依赖与包链接**：release/E2E 工作树先装依赖——native worker 包没链接时构建"成功"但跑的是别的旧产物（12-23 两次踩同一坑）。`bun install` 后再构建。
4. **staging 账号与配置**：脚本第 4 项恒验验收账号——档案里的 enterprise、personal 档各登录一次 staging，登不上 → blocked 并指名档案与归因（401/403 账号或密码、429 限流、5xx 服务端）；传了 `--require-model` 才追加模型点亮检测（开放模型、空间 AI 服务、额度三项齐备才算点亮，配方见 `staging-admin-verification.md` 第 2 节）。点亮失败→停+一句话报告缺什么。假服务验收（`launch --fake-admin`）预检加 `--fake-admin` 跳过本项。
5. **端口与隔离**：实例号（`POLO_AI_INSTANCE`）与 CDP 端口要空闲；`lsof -iTCP:<port> -sTCP:LISTEN` 查占用。被占时报告占用者（进程名+启动时间），等人裁决，不 kill 他方进程（本机多次发现并行会话的验收实例挂着）。
6. **open-external 拦截接线（POO-544）**：`scripts/e2e-preflight.ts` 第 6 项静态断言候选树 `apps/electron/e2e/live-admin/launch.ts` 的 WRAPPER_SOURCE 含 `shell.openExternal` 拦截与 wrapper config 的 `open_external_log` 接线；任一缺失 → blocked（旧候选树不起跑）。手工复核：`grep -n "shell.openExternal" apps/electron/e2e/live-admin/launch.ts`。
7. **连接器夹具验活与保活（POO-546/POO-588）**：`scripts/e2e-preflight.ts` 第 7 项自动保活连接器身份夹具（无夹具/无 `lark-cli`/已失效都只提示不阻塞），并一并验活授权窗登录态夹具 `<夹具根>/feishu/auth-partition/`（只读 Cookies 有效期，缺失/有效/过期/读不出都 pass）；用法与采集见 SKILL.md 第 3 节「连接器夹具」。POO-666 旗标：显式 `--require-feishu-fullchain` 时本项追加两条可阻塞判定（随包 lark-cli 缺失/版本≠锁定版本、授权窗登录态夹具②缺失或过期→blocked），仅飞书全链旅程使用（SKILL.md §18）。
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
| `ACCOUNT_FILE_MISSING` / `ACCOUNT_FILE_NOT_PRIVATE` / `ACCOUNT_FILE_INVALID` / `ACCOUNT_PROFILE_MISSING` | 档案文件缺、权限不是 0600、不是合法 JSON（报错只带路径，不回显内容，避免把密码漏进日志）、没有这个档名 | `chmod 600`；修好 JSON；`--account` 换成档案里有的档名 |
| `BROWSER_LOGIN_UNAVAILABLE` | 部署把浏览器登录关了 | 核对 staging 的 `browserLoginEnabled`（绿单可点亮） |
| `WAITING_BLOCK_MISSING`，stderr 有 `desktopLoginInit failed: Failed to reach admin server` | 客户端连不上 staging（网络瞬时） | 等 10 秒重跑一次（2026-12-27 车 2 实证重跑即过）；持续则查 staging 可达性 |
| `ADMIN_ORIGIN_UNREACHABLE`（打包入口） | journey 失败后工具主动探 admin origin 探不通（只有 DNS/连接层失败才算，任何 HTTP 状态——含 4xx/5xx——都算连上了）——网络归因，不是凭据问题。探测范围：`WAITING_BLOCK_MISSING` / `AUTHORIZE_URL_MISSING` / `LOGIN_TIMEOUT` / `LOGIN_CARD_NOT_REACHED` 四个候选码，外加 `PRE_LOGIN_FAILED` 的 `HTTP 0` 形状（浏览器侧 fetch 网络层失败，不是凭据裁决）；401/403/429 凭据类错误绝不改判成它 | 等 10 秒重跑一次（网络瞬时重跑即过）；持续失败查 staging 可达性（VPN/代理/DNS/TLS 证书——message 里带了探测错误类别）或核对 `--admin-origin` 拼写。它是上面 `WAITING_BLOCK_MISSING` 行在打包形态的归因来源——打包构建关了 electron-log，stderr 那条 `desktopLoginInit failed` 看不到，改由工具在 journey 失败后主动探测补上（POO-587 run-2 实证） |
| `AUTHORIZE_URL_MISSING` | 剪贴板没拿到授权链接 | 核对客户端窗口没被最小化（`navigator.clipboard` 需要焦点）；清掉剪贴板里的旧链接后重跑 |
| `OPEN_EXTERNAL_NOT_RECORDED` | 实例不是本仓 `launch.ts` 起的，openExternal 护栏没接上 | 不要继续；用 `launch.ts` 重起 |
| `PRE_LOGIN_FAILED` + HTTP 401/403 | **账号或密码真的不对**——只有到这里才轮到账号问题 | 与预检第 4 项同一判据：取证后修档案或重建验收账号并写回档案；不换手填表单、不拿别的账号顶 |
| `PRE_LOGIN_FAILED` + HTTP 429 | 限流 | 等一分钟重跑 |
| `CONSENT_CARD_MISSING` | 密码 cookie 没落进浏览器，或授权页改版 | 看 `browser-login-real-chrome-authorize-initial.png`；页面改版就更新本 journey 的 consent 选择器（出自 polo-admin 仓 `desktop-login-views.tsx`） |
| `LOGIN_REJECTED` / `LOGIN_TIMEOUT` | 批准已提交但客户端没收敛 | 看 `run/client-stderr.log`，重跑 |
| `APP_NOT_FOUND` | 打包入口：候选位置都没有带 `Contents/MacOS/Polo AI` 的 .app（`--app auto` 顺序找工作树 release/mac-arm64 → `--install-dir`） | 先构建候选产物（`bun run electron:dist:mac`），或 `--app` 指向现成 .app（配方见 §8） |
| `PATH_INSIDE_WORKTREE` | 任何入口：实例目录或证据目录落在工作树内（launch.ts `assertOutsideRepo`，起进程前核对） | 把 `--instance-root` / `--evidence-dir` 换到工作树之外的目录 |
| `ADMIN_URL_IS_PRODUCTION` | 任何入口：`--admin-url` 的主机名与仓库 `config-defaults.json` 里 `defaults.adminUrl` 相同（去末尾点、不分大小写、不看端口）——生产地址永不作为验收目标 | 用预发地址（缺省 staging）或 `--fake-admin`；确要指生产是走错了流程，停下问对接人 |
| `DEFAULTS_UNREADABLE` | 任何入口：仓库 `apps/electron/resources/config-defaults.json` 读不了或解析不了（生产主机名硬检查靠它取基准） | 在仓库根重跑 `bun install` / 还原该文件；不在工作树里跑才会触发 |
| `DMG_HANDOFF_RISK` | 打包入口：`--app` 指向 DMG 挂载卷（`/Volumes`）里的副本——卷内副本启动走 startup handoff，把安装动作交给已装副本，自动化不了 | 把 .app 拷进隔离安装目录（`--install-dir`）再用 `--app` 指过去，或 `--app auto` 取 release 产物 |
| `INSTANCE_ROOT_UNSAFE` | 打包入口：`--instance-root` 落在 /var、/tmp、/private 开头的路径（软链祖先被文件校验拒） | 换真实目录（缺省 `~/polo-acceptance-packaged`） |
| `INSTANCE_ALREADY_RUNNING` | 打包入口：同实例号已有存活进程但不是它起的（归属记录缺失或与当前候选包不匹配） | 核对是谁在跑（`<实例>/run/packaged-login-owner.json`、进程 `--user-data-dir` 含 `…/Polo AI Acceptance <N>/instance-<N>`）；换实例号或等人收场，绝不碰他方实例 |
| `SESSION_NOT_RUNNING`（打包入口） | 复用路径：归属记录指向的调试端口连不上（记录过期——进程活着但端口没起来，或 pid 被复用）。与上表第一行同码不同义，不要拿 `launch.ts` 重起 | `ps -p <记录里的 pid> -o lstart=,command=` 核对是谁；确属本实例但端口没起就先收掉它再重跑；只删归属记录重起没用——存活进程会被归属核对拦回 `INSTANCE_ALREADY_RUNNING` |
| `BOOT_TIMEOUT` | 打包入口：起包后 60 秒调试端口没就绪（被单实例锁挡住或启动即崩） | 看 `run/client-stderr.log`；确认同实例号没有别的进程再重跑 |
| `DEBUG_PORT_IN_USE`（打包入口） | 显式 `--port` 被占，或起包后端口的监听者不在本次起的进程树里 | 换 `--port` 或不指定让工具自动选空闲端口；工具报占用者（进程名+启动时间）但不代杀 |
| `START_FAILED` / `CHROME_LAUNCH_FAILED` | 打包入口：验收浏览器腿没起来（Chrome for Testing 缺失、起不来或提前退出） | `bun apps/electron/e2e/live-admin/acceptance-browser.ts resolve` 补浏览器后重跑；看证据目录 `browser.json` 的拒绝回执 |
| `EVIDENCE_UNREADABLE` | 打包入口：结果 JSON 落盘后读不回来（磁盘/路径问题） | 核对证据目录所在盘与权限，重跑 |

打包入口（§8）的结果 JSON 沿用本表同一批 journey 码：`PRE_LOGIN_FAILED`、`CONSENT_CARD_MISSING`、`AUTHORIZE_URL_MISSING`、`BROWSER_LOGIN_UNAVAILABLE`、`LOGIN_REJECTED`/`LOGIN_TIMEOUT` 的自救动作与上表相同；上表没有的 `ACCOUNT_LABEL_MISMATCH`（consent 卡账号标签为空，displayName 不一致是默认放行）看 `browser-login-real-consent-card.png` 人工确认。`OPEN_EXTERNAL_NOT_RECORDED` / `OPEN_EXTERNAL_RECORD_MISMATCH` 在打包入口不会出现——没有 wrapper，真开由系统侧记录（`guard='none'`，见 §8）。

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
## 8. 打包版登录（POO-587）

**2026-12-30 起打包版有自动登录入口（POO-587）**——`known_gaps` 里「打包版上没有仓内的自动登录配方」就此关账，本节即配方与实证口径（run-2 真机验收全过）。

打包形态（`electron:dist:mac` 的 release 副本直跑 / 安装后的测试构建副本）的一条命令入口 `apps/electron/e2e/live-admin/packaged-login.ts`：起打包实例 → 等调试端口 → 登录 → 落证据 → 收尾。与 dev 链（§4）的差别先说清：打包产物没有 wrapper、没有 session.json，launch.ts 的七项核对与会话文件约定在这里都不存在——起实例、归属核对、收尾由本工具自己做；`login.ts` / `browser-login-real.ts` 的 CLI 接不了打包实例（它们要读 launch.ts 的会话文件），打包实例一律走本入口。

- **一条命令**：`bun apps/electron/e2e/live-admin/packaged-login.ts --app auto --account enterprise --instance <N> --evidence-dir <工作树之外的目录>`。`--app auto` 先找工作树 `apps/electron/release/mac-arm64/Polo AI.app`，再找 `--install-dir` 指定目录下的 `Polo AI.app`；也可 `--app <.app 路径>` 显式指。其余参数：`--instance-root`（缺省 `~/polo-acceptance-packaged`）、`--admin-origin`（缺省 staging，过生产主机名硬检查）、`--port`（缺省自动选空闲端口）、`--timeout-ms`（缺省 5 分钟）、`--keep-running`、`--accounts-file` / `--repo-root`（同链上其他入口同名同义；显式传了 `--accounts-file` 时，登录失败 `PRE_LOGIN_FAILED`（凭据类 401/403/429；`HTTP 0` 网络形状会先归因成 `ADMIN_ORIGIN_UNREACHABLE`，见 §4）的自救 hint 指向这个文件而不是缺省档案 `~/.polo-acceptance/accounts.json`——dev 链的 hint 是固定文案，自定义档案（含相对路径）会指错排查方向）；`--evidence-dir`、`--instance` 可用 `POLO_ACCEPTANCE_EVIDENCE_DIR`、`POLO_LIVE_ADMIN_INSTANCE` 环境变量代。stdout 打结果 JSON；退出码 0=成功且收尾完成、1=登录或核对失败、2=用法错、3=登录成功但收尾失败。
- **两种形态，绝不碰 /Applications**：dist 直跑（release 副本，包内文件原样，签名封印不破）与安装后的测试构建（把 .app 拷进隔离安装目录再用 `--install-dir` 指过去）。用户在 /Applications 日常在用的那份永不作为候选——那是日常客户端（碰真实 userData 与钥匙串，退出触发自动更新）。DMG 挂载卷（`/Volumes`）内的副本明确不支持：卷内副本启动走 startup handoff，把安装动作交给已装副本，解析层直接报 `DMG_HANDOFF_RISK` 不起。
- **隔离**：env 用 launch.ts 同一套 `buildChildEnv`（`POLO_AI_CONFIG_DIR`、`POLO_AI_SHARED_CREDENTIALS_DIR`、`POLO_AI_INSTANCE`、`POLO_AI_APP_NAME="Polo AI Acceptance <N>"`、`HOME=<实例目录>/home` 等），全部指向 `<instance-root>/instance-<N>`；userData 落 `~/Library/Application Support/Polo AI Acceptance <N>/instance-<N>`。实例目录不能落在 /var、/tmp、/private（软链祖先，`INSTANCE_ROOT_UNSAFE`）。隔离 config 预写 `autoUpdateEnabled: false`（不下载更新）；启动版本检查照跑，取证见证据一节。
- **实例归属**：`<实例目录>/run/packaged-login-owner.json`（0600）记 pid、调试端口、命令行、启动时间、任务号、工作树。启动前判定不只看 pid 是否存活（pid 会被操作系统复用给无关进程）：先 `ps -p <pid> -o command=` 取活进程命令行，必须同时含当前候选包二进制路径与 `--remote-debugging-port=<记录端口>` 才算「就是它」→ 复用不重启（调试端口取记录里的）；命令行对不上按 pid 复用处理，记录缺失/损坏/进程已退出/换了候选包 → 重新起并覆盖记录；记录缺失或对不上但进程表里仍有本实例 userData 的存活进程 → `INSTANCE_ALREADY_RUNNING`，绝不碰他方实例。
- **幂等（PKGL-02）**：起进程后先探当前落点，已在主页/空间选择 → 不起验收浏览器、不点「开始」（也就没有真开），只补一张 `packaged-login-already-logged-in.png` 与结果 JSON，`already_logged_in: true`。探测带渲染窗口重试：15 秒预算 / 500ms 间隔轮询（run-2 实测冷启动 renderer 渲染要秒级，一次性探测会把「已登录但还没渲染完」误判成未登录、白起一次验收浏览器）；登录卡一出现就提前按未登录退出，不白等满预算；探测抛错（窗口没建、evaluate 未就绪）不算终局，预算用尽也按未登录处理、交给 journey 自己的等待与错误归因。登录态在实例目录的 config、credentials、user-data，收尾不清这三处。
- **护栏现状（Plan 降级方案 B，PoC 实证）**：打包形态没有 wrapper，CDP 注入换不掉 `window.electronAPI`（contextBridge 定义成不可写不可配置），所以 `guard` 恒 `'none'`——**每次打包登录都会把授权页真开进默认浏览器一次**（产品正常路径），跑完人工关掉真开的标签，工具不代关。真开由系统侧探测记录：起实例前取基线（常驻浏览器进程 + 到 admin 主机与 `updates.polo.z-h-ai.com` 的既有 TCP 连接），journey 期间 500ms 采样差分（新出现的已知名单浏览器进程、不属于本实例与本工具自身进程树的新连接），事件追加进 `<实例目录>/run/open-external-system.jsonl`（0600，一行一条 `{ts,kind,detail,pid}`，`kind` 是 `browser-process` / `external-connection`）并复制进证据目录；`open_external_recorded` 是事件数，`open_external_real_opened` = 有事件。差分只排除**本实例**（客户端进程树）与**本工具自身**（CLI + 验收浏览器）两棵进程树——同机其他会话的实例或浏览器外联照样进事件：多实例并存时 `open_external_recorded` 偏大（run-2 PKGL-01 的 51 条里有 5 条 `external-connection` 来自另一会话的 dev 实例 Electron，不是真开授权页），判读真开以 `browser-process` 类事件为准。两条已知边界如实记着：①进程识别按一份固定的 macOS 浏览器 `.app` 名单（Chrome/Edge/Brave/Arc/Firefox/Safari 及其 Beta/Dev/Canary 变体等），**名单之外的浏览器开了新页不会被记**，`open_external_real_opened: false` 不等于「没有任何浏览器开新页」；②复用路径先把上一轮留在 run/ 的日志轮转成 `open-external-system-<上一轮 started_at>.jsonl` 再清空，上一轮事件绝不记进本轮证据（PKGL-02 幂等命中因此如实为 `false`）。journey 以 `openExternalRecordPolicy: 'system-side'` 跳过 wrapper 录制断言（dev 链缺省 `'require'`，行为不变），所以 §4 表里的 `OPEN_EXTERNAL_NOT_RECORDED` / `OPEN_EXTERNAL_RECORD_MISMATCH` 在打包入口不会出现。
- **证据**：`<evidence-dir>/packaged-login-result.json`（0600）：`ok`、`code`（成功 `'OK'`，失败是核对码或 journey 码）、`message`/`hint`、`screen`、`account_profile`、`already_logged_in`、`guard`、`open_external_recorded`/`open_external_real_opened`、`auto_update`（`auto_update_enabled` 读隔离 config、`downloaded` 看更新缓存 pending 目录、`check_observed` 来自更新检查的独立观测通道——对客户端进程树直接采样到更新服务 IP 的已建立 TCP 连接，不经真开差分（差分排除本实例进程树，永远看不见它自己），admin 主机与更新服务的 IP 也按主机分开记；`available` 恒 null——打包构建关闭 electron-log 落盘，检查结果拿不到，如实置 null 不编值）、`candidate`（`app_path`、`app_version`（Info.plist CFBundleShortVersionString，读不到为空串）、`build_exit_code` 恒 null（本工具不构建产物，构建退出码由构建步骤另记）、`resolved_from`）、`instance_dir`、`debug_port`、`reused`、`client_pid`、`screenshots`、`teardown`、`stderr_tail`。走登录链时证据目录另有 journey 截图与 `browser.json`（验收浏览器与版本、关闭方式与耗时）。**起进程之后的失败**先把会随收尾消失的东西抢救进证据目录（`open-external-system.jsonl` 副本 + 脱敏后的 `client-stderr-tail.log`，hint 同步补上副本落点），再做停进程与清理——顺序反了 `stderr_tail` 恒空、hint 指向已删日志。密码与账号标识不进命令行、不进日志、不进证据（`registerSecret` 登记后所有出口遮蔽）。起进程之前的核对失败只往 stdout 打一份最小失败 JSON（`guard: 'unknown'`，盘上没有结果文件）。
- **收尾（默认路径）**：证据先落盘并校验可解析（读不回报 `EVIDENCE_UNREADABLE`）→ SIGTERM 等 5 秒 → 仍不退才 SIGKILL → 核验调试端口真关了（无监听且 /json/version 不可达）→ 只清本实例 `instance-<N>` 下的 home/runtime/run 与同级 `sentry/instance-<N>`（归属记录随 run/ 一起清掉，下次是全新启动）。端口没关就不清目录，`teardown.ok: false`（退出码 3）。`--keep-running` 不停进程不清目录：teardown detail 给出仍在跑的 pid、调试端口与归属记录路径，归属记录保留着，下次同一命令直接复用。失败路径走同一条收尾（不复述弱化版本）：证据落盘后才停进程；`--keep-running` 且客户端还活着时失败也不停进程、不清目录（run/ 归属记录留给下次复用，detail 报 pid/端口/记录路径）；起进程就失败（没有 pid）则走同一端口闸再清。
- **起跑预检**：本入口起进程之前逐项核对并各给错误码——候选包存在（`APP_NOT_FOUND`）、DMG 挂载卷（`DMG_HANDOFF_RISK`，按 realpath 归一后判，软链或小写 `/volumes/` 拼写同样拒）、调试端口空闲（`DEBUG_PORT_IN_USE`，报占用者进程名+启动时间，不代杀）、实例号活性（他方实例 `INSTANCE_ALREADY_RUNNING`）、账号档案（`ACCOUNT_FILE_MISSING` / `ACCOUNT_FILE_NOT_PRIVATE` / `ACCOUNT_FILE_INVALID` / `ACCOUNT_PROFILE_MISSING`，语义见 §4 表）、生产地址硬检查（`ADMIN_URL_IS_PRODUCTION`）与证据目录出工作树（`PATH_INSIDE_WORKTREE`），自救动作都看 §4 表同码行。staging 账号可用性与模型点亮仍属 e2e-preflight 第 4 项，打包形态同样先跑预检再打包登录；预检第 6 项的 wrapper 拦截接线断言对打包入口没有约束力（不走 wrapper，真开是既定降级口径）。

## 9. 驱动飞书网页版（POO-666，2026-12-31 实证配方沉淀）

飞书网页版（`www.feishu.cn/messenger/`）在 ZCode 内置浏览器里由执行 Agent 驱动（SKILL.md §4 第 5 条例外：不走验收浏览器入口、绝不进用户日常 Chrome）。page function 源码由旅程 handoff 内联给出（`apps/electron/e2e/poo666-fullchain/lib/feishu-web-recipes.ts`，选择器集中带 `SELECTOR_VERSION` 版本号），执行方只复制执行、不自拟选择器。已实证的页面行为与手法：

- **内测 tooltip**：页面会弹「新版本邀您参与内测」的 `[role="tooltip"]` 遮挡交互——每次交互前先跑 `removeBetaTooltip` 移除（按文案匹配才删）；**禁 reload**（登录态与聊天窗状态都会丢）。
- **feed 卡点击**：左侧消息列表项不吃合成 click 的默认分支——对命中项页内派发冒泡鼠标序列 `mouseover→mousemove→mousedown→mouseup→click`（`clickFeedCard`）；按带标记的机器人名找「最浅命中」（嵌套节点取最外层）。
- **输入**：输入框是 contenteditable——**必须走 cua**：`composerRect` 取中心 → `cua.click(x,y)` 聚焦 → `cua.type(全文)` → `composerText` 逐字相等才允许 Enter；禁 `setViewportSize`＋reload；禁直接 set 值。
- **截图**：截图接口对该页会超时——截图尝试限时 10 秒，超时一律以 DOM 快照（`chatSnapshot`：`{url, header, messages:[{idx, sender, text, hasImage, quoteText, reactions}]}`）为证，**不把截图当判据**。
- **回复/引用**：对消息 hover 显形动作区后按「回复」文案点（`openReplyFor`，先认真 `button/[role=button]` 再退 `[class*="action"]` 容器）；引用预览文本发送前必须采回（`composerQuoteText` → `extracted.quotePreview`，ACC 判据）。
- **表情时间线**：进聊天窗即装页内记录器（`installRecorder`：MutationObserver＋300ms 间隔，帧记 `{t, msgs:[{idx, sender, needle, reactions, textLen}]}`）；回复采到后 ≥3 秒再 `collectRecording`——「表情出现→回复出现→表情消失」的判定在脚本侧解析时间线。
- **选择器改版处置**：page function 失败返回结构化 `{ok:false, failedAt, selectorVersion, sample(outerHTML 截段≤20KB)}` 而非抛错——执行方把整包结果放进 snapshots、`status:'selector_failed'`，不静默、重试不超过 2 次；改版走维护流程：更新 `SELECTOR_VERSION` 与 `fixtures/dom-samples` 样本 → 单测先红后绿 → 再对活页校准。
- **账号错配识别**：消息到达但无会话、且飞书侧是固定说明文案 → 网页版登录账号≠授权账号（`FEISHU_WEB_LOGIN_ACCOUNT_MISMATCH`），不要反复重发。

## 10. 飞书测试机器人清理配方（POO-666）

后台（`<租户域>/admin/appCenter/manage`）停用并删除本轮自建测试机器人的固定手法；**安全模型是 allow-list**（`lib/feishu-admin-cleanup.ts`），任何不匹配零页面动作。

- **红线**：只删「本轮自建、名字含本 run 完整标记（`POO666-<YYMMDD>-<HHMM>`）」的应用；存量机器人一个不碰——`cli_aa66d25dcef81c10`（wow飞书cli）硬编码保护，且 H01 清单里全部 id 并入运行时保护名单；销毁 handoff 只在「三源 appId 全等（身份目录 auth status＝创建后授权窗 URL＝后台清单 id）＋`assertDeletable` 五项通过」后由脚本发出，绝不按名字直接删。
- **两段式**：第一段 resolve 只读（逐页枚举清单 `adminListPage`/`adminGotoPage`/`adminPagination`，分页项 `.ud__pagination-item-N`，按带标记全名精确匹配取 `{id,name}` 写回）→ 脚本核对 → 才发第二段 destroy。
- **停用**：进 `…/admin/appCenter/manage/<appId>` → 点 `.active-switch .ud__switch`（后台页开关不吃合成 click 时配页内冒泡序列）→ 确认框按文案「停用」点（`adminConfirm`）。
- **删除**：开 `https://open.feishu.cn/app/<appId>/baseinfo` → 点「删除」主按钮（`adminDeleteClick`）→ 确认框按文案「删除/确认删除」点。
- **核对**：删除后逐页枚举清单——数量回到 H01 基线、无名字含 `POO666-` 的残留、H01 全部存量 id 仍在列；三者任一不满足退 5 并打印人工兜底（应用 id＋停用/删除两个直达 URL）。
- **重试纪律**：每个后台动作失败重导航重试 ≤2 次；仍失败 `status:'failed'` 如实记录（脚本判残留退 5），不硬造成功。

## 11. 远端实例（wow2）操作（POO-680，2027-01-01 全链实证配方）

wow2 是验收主力宿主（执行位判定见 SKILL.md §1 第 0 项）。驱动链（launch→login→旅程→stop）整条在 wow2 本地跑、经 `ssh -o RemoteCommand=none wow2 '…'` 派发（ssh 配置带 RemoteCommand，裸 `ssh wow2 '命令'` 会掉进交互会话）；CDP 驱动写死 127.0.0.1，**不做跨机隧道**。全部命令的前置：

```bash
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:$PATH"   # bun 1.3.14 钉版＋homebrew bash
```

- **环境清单（2027-01-01 就绪并实证）**：clone `~/project/z-h-ai/polo`（跟 dev）；`node_modules/electron` 二进制在；`apps/electron/dist` 构建过生产形状断言；账号档案 `~/.polo-acceptance/accounts.json`＝三档过滤复制（enterprise/personal/third，0600；生产/obs358 档案、运营与部署凭据不上机）；Chrome for Testing 缓存 `~/Library/Caches/polo-acceptance/chrome-for-testing/`；实例根 `~/polo-acceptance`（自识别标记 `.wow2-host-marker` 在此）；**无连接器夹具**（QB-A：连接器旅程一期只在执行位=本机跑，`--seed-connectors` 在 wow2 不可用）。
- **实例根必须显式传**：`--instance-root /Users/wow/polo-acceptance`——wow2 ssh 非登录会话 TMPDIR 为空、bun tmpdir() 回落 /tmp（符号路径形态），会被 `validateInstanceRoot` 拒。证据目录用绝对路径（`assertOutsideRepo` 拒工作树内落点）。
- **全链命令形态**（实例号用 801+ 段，与常见本地实例错开）：
  ```bash
  bun apps/electron/e2e/live-admin/launch.ts launch --admin-url https://staging.admin.z-h-ai.com/ --account enterprise --instance 801 --instance-root /Users/wow/polo-acceptance --evidence-dir /Users/wow/polo-acceptance/evidence/<卡号>/<run>
  bun scripts/e2e-preflight.ts --instance-root /Users/wow/polo-acceptance --worktree /Users/wow/project/z-h-ai/polo
  bun apps/electron/e2e/live-admin/login.ts --account enterprise --instance 801 --instance-root /Users/wow/polo-acceptance --evidence-dir <同上绝对路径>
  bun apps/electron/e2e/live-admin/journeys/apps-refactor.ts home-scan --instance 801 --instance-root /Users/wow/polo-acceptance --evidence-dir <同上绝对路径>
  bun apps/electron/e2e/live-admin/launch.ts stop --instance 801 --instance-root /Users/wow/polo-acceptance --evidence-dir <同上绝对路径>
  ```
- **证据口径**：证据落 wow2 本地（`/Users/wow/polo-acceptance/evidence/<卡号>/…`），本机会话只回传四字段与关键截图（scp 拉回 `polo-dir/.task/acceptance/<卡号>/`），全量日志不进上下文。
- **并发纪律**：上限 3 活跃实例（探针机器判定）；三实例分账 enterprise/personal/third（同账号他实例登录会互踢令牌）；并发期间**不要整跑预检**（第 4 项会真实登录 staging、踢掉实例登录态）——只调探针或 `POO_ACCEPTANCE_FORCE_HOST`。
- **坏账与还原**：`~/.ssh/config` 的 wow2 块改前备份改后还原（U4 不可达模拟的做法）；`~/.docker-config-for-gate` 是门禁专用（验收链不用 docker、不起 colima）；清理按精确 PID，禁 pkill。
