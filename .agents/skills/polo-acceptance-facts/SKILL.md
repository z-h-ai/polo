---
name: polo-acceptance-facts
---

# polo 客户端验收事实

polo 客户端（本仓库）发布前验收的隔离启动、账号与已知副作用。启动命令：`bun apps/electron/e2e/live-admin/launch.ts`，收尾：同命令 `stop`，登录：`apps/electron/e2e/live-admin/login.ts`（浏览器授权登录；假服务自动批准，真实地址需人工在浏览器里确认）。机器可读事实在同目录 `acceptance-facts.json`。

## 1. 服务端地址怎么配

- 客户端没有环境变量或启动参数能改地址；地址来自配置目录里 `config.json` 的 `adminUrl`（`packages/shared/src/config/storage.ts` 的 `getAdminUrl()`），没有才回落到 `apps/electron/resources/config-defaults.json` 的生产地址。
- 预发地址：`https://staging.admin.z-h-ai.com/`。
- 取法：启动命令的 `--admin-url <地址>`。启动命令会写进隔离配置目录并复核客户端没有改写它。
- **不要手工改日常客户端的配置文件来换地址。**
- 生产地址永不作为验收目标：启动命令硬检查 `validateAdminUrl`，地址主机名等于生产主机名（`polo-admin.z-h-ai.com`）就拒绝退出（错误码 `ADMIN_URL_IS_PRODUCTION`）。

## 2. 账号怎么取

- 两个档案：`enterprise`、`personal`。
- 存放位置：环境变量 `POLO_ACCEPTANCE_ACCOUNTS_FILE`，未设时是 `~/.polo-acceptance/accounts.json`。格式：`{ "schema_version": 1, "accounts": { "enterprise": { "identifier": "…", "password": "…" }, "personal": { … } } }`；文件权限必须 0600。
- 取法：启动/登录命令的 `--account <档案名>`。密码只在进程内使用，不进命令行、不进日志、不进证据文件。
- 账号没建时用 `--fake-admin`（本地假服务 + 内置假账号，账号档案名 `fake`），**不拿日常账号顶替**。

## 3. 隔离必须设的三项

只设配置目录不够——用户数据目录、单实例锁、凭据存储各有自己的根。

1. `POLO_AI_CONFIG_DIR`：配置目录（`packages/shared/src/config/paths.ts:19`）。决定 `config.json`、`config-defaults.json`、工作区目录读哪里。
2. `POLO_AI_SHARED_CREDENTIALS_DIR`：凭据存储目录（`packages/shared/src/credentials/backends/secure-storage.ts:647`）。不设时回落到配置目录。
3. `POLO_AI_INSTANCE`：实例号（`apps/electron/src/main/index.ts:514`）。把用户数据目录套到 `instance-N` 下，单实例锁随之分开；没有它第二个实例会因共享锁立刻退出。

启动命令还设了 `HOME`、`POLO_AI_RUNTIME_DISCOVERY_FILE`、`POLO_AI_TERMINAL_HOME`、`POLO_AI_APP_NAME` 并用包装入口拦掉协议注册（`setAsDefaultProtocolClient` / `removeAsDefaultProtocolClient`）。

**不要用 `bun run electron:dev` 起验收实例**：预加载被编成端到端模式，协议注册拦不住。

## 4. 仍会碰到的两处

产品代码里仍有按主目录（`homedir()`）写死、不看配置目录的路径。验收实例设了 `HOME=<实例目录>/home`，下面两类都被它接住；不设 HOME 就会写进（或删掉）真实的主目录。

1. **按主目录写死的一类**：消息网关日志 `~/.polo-ai/logs/messaging-gateway.log`（`apps/electron/src/main/logger.ts:84`）是代表。同类还有（全部由 HOME 接住）：
   - 登出/「重置」会删除 `~/.polo-ai/config.json`（`packages/server-core/src/handlers/rpc/auth.ts:67`；界面的重置经 `apps/electron/src/renderer/App.tsx` 调到）——**破坏性最高的一条**；
   - 消息目录（`apps/electron/src/main/index.ts:1085`）；
   - 审计日志 `~/.polo-ai/logs/privileged-actions.jsonl`（`packages/server-core/src/services/privileged-execution-broker.ts:25`）；
   - `interceptor.log`（`packages/shared/src/interceptor-common.ts:40`，模块一加载就建目录、转存旧日志）。
2. **运行时发现文件**：`~/.polo-ai/runtime/electron.json`（`packages/shared/src/runtime-discovery.ts:65-78`）。不带 `POLO_AI_RUNTIME_DISCOVERY_FILE` 时客户端会读/覆盖真实文件；启动命令已把它指到实例目录。

### 环境变量接不住的

- **进程内的 app home**：macOS 上 `app.getPath('home')` 底层是 NSHomeDirectory，不跟随 `HOME` 环境变量——2026-12-08 假服务探针实测，设了 `HOME=<实例目录>/home` 后进程内取到的仍是系统家目录。按它解析的路径会落到实例外，涉及 auto-update 的更新缓存路径（`apps/electron/src/main/auto-update.ts:44`，`~/Library/Caches/<应用名>-updater/`）。启动核对把它记为证据布尔 `app_home_applied`（false 时向标准错误打一行警告，不阻断启动）。验收实例跑的是非打包产物，产品只在 `app.isPackaged` 时做启动更新检查（electron-updater 对非打包应用直接跳过，`apps/electron/src/main/index.ts:1691`），这条更新缓存路径在验收实例上走不到；候选安装包上才是真实风险。
- **钥匙串**：macOS 钥匙串里的 Electron Safe Storage 条目，环境变量接不住；首次运行可能弹钥匙串授权框。启动命令设了 `POLO_AI_APP_NAME=Polo AI Acceptance <N>`，但条目是否按应用名隔离没有核实过，不作为隔离依据。
- **系统对 Electron.app 路径的登记**：LaunchServices 会登记运行过的应用路径；包装入口已拦掉协议注册，但 dev Electron 路径仍可能被系统记录。协议处理器变了的恢复办法：重启一次日常客户端。

## 5. 入口通道名

- 技能导入：`pskill:importFromLocal`
- 项目文件上传：`pc:uploadFile`
- 登录：`admin:login`
- 出处：`packages/shared/src/protocol/channels.ts`

## 6. 用例放哪

- 可执行用例目录：`apps/electron/e2e/live-admin/journeys/`（技能导入旅程卡 POL-326 起建；目前为空）。
- 现有 `apps/electron/e2e/` 下 21 个目录是开发自测场景，不是验收用例。
- 用例元数据七个字段（同上游 Spec 第 7 节）：id、name、journeys、entrypoints、dimensions、evidence、owner。
- 证据位置：`--evidence-dir` 指定的目录（验收时是 `/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/<卡号>/<运行编号>`），不在本仓库工作树内。

## 7. 已知环境不具备项

见同目录 `acceptance-facts.json` 的 `known_gaps`。
