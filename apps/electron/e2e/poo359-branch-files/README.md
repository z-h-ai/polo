# POO-359 branch session files E2E harness

分支会话文件（POO-359）的真实客户端 E2E harness：生产 `SessionManager.createSession`
的真实分支路径（`branchFromSessionId` / `branchFromMessageId` → 消息内嵌路径重写 +
`copySessionContentDirsForBranch` 五目录拷贝）、生产 files RPC 读通道的旧分支回退
（`validateFilePathWithBranchFallback`，经**真实** `WsRpcServer` + `WsRpcClient` 走
WebSocket 线）、生产 `BrowserAreaManager.openFile` 的旧分支回退（页签由生产
browser-area carrier 页在真实 Electron 窗口渲染）。只隔离 agent 预检 / 产品空间
resolver / 渲染端文件读取三个边界——**不含登录后的生产后端，不向产品安装任何夹具内容**。

结构镜像 `e2e/poo304-file-preview/`（构建/运行/场景注册表/证据收据）。

## 运行

从仓库根：

```sh
bun apps/electron/e2e/poo359-branch-files/run.mjs
```

退出码 0 = 全部场景通过。**场景严格串行**（机器负载 30+ 的纪律），任一场景失败先
在**同一进程内重试一次**（全新夹具重跑）再判负。长命令建议包一层超时：

```sh
perl -e 'alarm 3000; exec @ARGV' bun apps/electron/e2e/poo359-branch-files/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO359_BUILD_DIR` | `/tmp/poo359-e2e/build-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；解析后落在工作树内直接报错退出） |
| `POO359_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**：每轮运行写入独立的 `run-<YYYYMMDD-HHmmss>-<pid>/` 子目录（`runtime.json`、截图 PNG + `.capture.json` 收据、场景证据 JSON）。显式指定的根目录从不清理；只有默认根做保留清理（最近 20 个 `run-*`） |
| `POO359_SCENARIOS` | 全部 8 个 | 逗号分隔的场景 id，如 `BRFE-01,BRFE-08` |
| `POO359_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |

子进程的 `POLO_AI_CONFIG_DIR` 由 run.mjs 指向**封闭 config 目录**（无 llm
connections、无 admin URL）——真实 SessionManager 的 backend context
确定性地落到默认 anthropic provider，不触碰本机真实 Polo 配置、不发起网络请求。

构建（`build.mjs`，每次运行全量重建）：最小锚点宿主页 + 生产 renderer 页面
（`browser-area` 是 BRFE-03 的 carrier 页；`officeXlsxWorkerPlugin` 随
POO-304/265 惯例一并挂载）+ fixture preload + 生产 browser-toolbar /
browser-overlay / browser-file-tab preload + harness main（esbuild，
metafile 泄漏断言——main.cjs 打包**真实** SessionManager / WsRpcServer /
files handlers / BrowserAreaManager）。

## 场景 × 结果（全量一次跑，8/8 通过，88 checks，全部首试通过）

运行记录：2026-12-14，构建指纹
`4a053fb2e83bd376723210c6cbee0bc139433198+240f4f8ea71e6d73`（HEAD + 工作树
fix-1/2/3 未提交改动的脏列表哈希——本轮跑的是工作树上的当前实现）。全量连跑
两次（复现验证）均 8/8 通过、88 checks、全部首试通过；证据目录（仓库外）
`/tmp/poo359-e2e/build-713cf2b0/evidence/run-20261214-070554-3755/` 与
`/tmp/poo359-e2e/build-713cf2b0/evidence/run-20261214-070815-7244/`。

| 场景 | 覆盖 | 结果 | 证据（证据目录内） |
|---|---|---|---|
| BRFE-01 | 真实 SessionManager 分支：手写源会话（session.jsonl 原文绝对路径内嵌 + 五目录中文名/嵌套/genui-apps）→ `createSession` 真分支 → 分支 9/9 文件齐全字节一致、消息内嵌路径已重写为分支目录且文件存在、m3 留在源、分支头 `branchFrom*` 印记齐、源逐字节不变 | 通过（22 checks） | `BRFE-01.json` |
| BRFE-02 | 真实 files RPC 旧分支回退（真实 WsRpcServer + files handlers + WsRpcClient 走线）：分支自有文件直读；删分支 data 文件（旧分支形状）→ 回退读到祖先内容；两边都删 → `Failed to read file: … ENOENT`；祖先侧 `.env` → `cannot read sensitive files` 拒绝 | 通过（4） | `BRFE-02.json`（每次调用的记录在 `runtime.json` 的 `fixtureNotes.rpcCalls`） |
| BRFE-03 | 真实 browser-area openFile（旧分支形状：手造空 `data/` + header 带 `branchFromSessionPath`）：缺失分支文件 → `file-html` 页签打开且 url = 祖先文件 realpath（carrier 真实渲染祖先内容，地址栏指向祖先）；无处持有 → `missing` 页签（「找不到文件」面，carrier 截图）；祖先侧 `.env` → `missing` | 通过（10） | `BRFE-03.json`、`BRFE-03-ancestor-tab-carrier.png`、`BRFE-03-missing-face-carrier.png`（各带 `.capture.json`） |
| BRFE-04 | 项目会话：源写在 `project-sessions/prj-359/sessions/`（真实 `projectSessionStoreRoot` 形状），提交的 PERSONAL 空间（runtime fence + trusted account + resolver 测试 seam，配方照 `session-personal-project.test.ts`）→ 分支落同一项目 store、五目录 9/9 拷贝、分支头绑定 projectId/productSpaceId/accountId + admin 证明的 projectContext + `branchFromSessionPath` 指向项目 store 源目录 | 通过（16） | `BRFE-04.json` |
| BRFE-05 | 分支副本独立性（BRF-07）：改写分支副本 → 源逐字节不变；删除整个源目录 → 分支自有副本 fs 面 + RPC `file:read` 面都直读成功（自有优先，不依赖祖先） | 通过（7） | `BRFE-05.json` |
| BRFE-06 | 软链不落分支（BRF-03）：源 `data/` 内文件软链（→ /etc/hosts）与目录软链（→ 会话外目录）在真分支均不落分支；正本文件正常拷贝字节一致；整个分支树零软链条目；软链目标内容（泄漏.md）不在分支 | 通过（9） | `BRFE-06.json` |
| BRFE-07 | 拷贝上限（BRF-04，opts 面 UI 不可达）：`copySessionContentDirsForBranch` 导出面直调，`maxBytes=3500`/6×1000B → `truncated=true`、拷 3 拒 3（fix-2 语义：被拒文件计入 `skippedFiles`、扫描继续）、`totalBytes≤maxBytes`、盘上与 stats 一致；对照默认上限 6/6 全拷 | 通过（9） | `BRFE-07.json` |
| BRFE-08 | 分支的分支（BRF-06）：S0→(真分支)→S1→(真分支)→S2（S1 持久头补 `sdkSessionId` 等价「父会话已发一轮」）；S2/S1 两层都删 `data/方案.md` → `file:read` 沿 `branchFromSessionPath` 链两跳命中 S0 内容；链形状 S2→S1→S0 断言；对照 S2 自有副本直读 | 通过（11） | `BRFE-08.json` |

共 88 checks；`runtime.json` 汇总每轮全部场景/check/RPC 调用/夹具备注。
生产 surface console error 0、guest console error 0、cleanup errors 0、
unclaimed OS 边界调用 0、uncaught/unhandled 0。

## 夹具边界（真实链路 vs 夹具桥）

**真实链路（生产代码在真 Electron 里跑）**：

- `SessionManager.createSession` 的**整条分支路径**：branch 校验（空间/账号/
  provider/分支点）、冷源加载、消息内嵌路径重写（`sourceDir → branchDir`）、
  `copySessionContentDirsForBranch`（当前实现：fix-1 异步让路 / fix-2 超预算
  跳过继续 / fix-3 `O_NOFOLLOW` fd 拷贝）、`branchFrom*` 印记持久化；
- files RPC：真实 `WsRpcServer`（127.0.0.1 随机端口）+ 生产
  `registerFilesHandlers`（`file:read` 走
  `validateFilePathWithBranchFallback`）+ 真实 `WsRpcClient` 走 WebSocket；
  `validateFilePath` 是 server-core 的真实共享校验器；
- `BrowserPaneManager` / `BrowserAreaManager`（openFile 的 preview 范围判定 +
  POO-359 祖先回退 + 同名找回 + dedup）、polo-file:// 协议、生产
  browser-area carrier 页（文件页签真实渲染）；
- 渲染端文件读取的 fixture IPC 用生产语义实现（真实 `validateFilePath` +
  生产 platform imageProcessor），与 POO-304 同口径。

**夹具桥（隔离的边界）**：

- **agent 预检 seam**：`getOrCreateAgent → ensureBranchReady` 被 stub 成最小
  agent 形状——真实预检要 spawn 需要凭证的 provider backend，本 harness 不依
  赖凭证。这与仓库自己的分支测试（`session-personal-project.test.ts` 等）stub
  的**同一个 seam** 完全一致；seam 之后的全部逻辑都是生产代码；
- **产品空间 resolver seams**（仅 BRFE-04）：导出的测试 seam
  （`setProjectContextResolverAdminForTests` /
  `setProjectContextResolverSpaceReaderForTests` /
  `setTrustedProductSpaceAccountProvider`）注入 fake 个人项目花名册；
- **渲染端文件读取**：`fixture-file` IPC 以生产语义本地实现（真实校验器 +
  生产 imageProcessor）；`extractDocumentText` 无场景触达（办公面是 POO-304
  harness 的范围），被触达时如实落 `failed`；
- OS 边界（openUrl/openFile/showInFolder/shell.openExternal）是**记录器**：
  只记录不执行（`runtime.json` 的 `fixtureNotes.osBoundary`）；
- 会话夹具：**真实 home** 下 `~/poo359-e2e-<时间戳>-<后缀>`（BRFE-01 口径：
  containment 按 home ∪ temp 比较，夹具统一用 `realpathSync.native(homedir())`
  下的真实拼写）。收尾只删除严格 `poo359-e2e-` 前缀目录；构建/证据/config
  封闭目录在 `/tmp/poo359-e2e/` 下。

## 夹具生成（运行时，不入库）

源会话 `session.jsonl` 由场景**手写**（原始 JSON 行、绝对源路径直接内嵌进消息
内容——不是 `{{SESSION_PATH}}` 便携 token），五目录内容运行时生成：中文名
（`报告.md`、`图片 一.png`、`附件-说明.txt`、`计划-主.md`、`下载 包.zip`）、嵌套
子目录（`data/sub/嵌套/深層.md`）、genui-apps 布局
（`data/genui-apps/gapp-359/index.html`）、1×1 png（base64）、空 zip EOCD。
BRFE-03 的旧分支形状（空 `data/` + header 带 `branchFromSessionPath`）与
BRFE-06 的两类软链（文件 → `/etc/hosts`、目录 → 会话外目录）也是运行时手造。

## 场景编写注意

- `createManagedSession` 的运行时默认是 `messages: []`——BRFE-04 的 in-memory
  托管源必须把加载到的消息放进 **overrides**（照仓库测试的做法），否则校验期
  的 `persistSession` 会把源文件重写成无消息行，分支点查找直接失败；
- BRFE-06 的软链与正本文件必须在 `createSession` **之前**写入源目录（拷贝发生
  在 createSession 内部，之后写入天然不进分支）；
- 分支 `session.jsonl` 的**头一行**合法携带 `branchFromSessionPath` = 源目录
  （回退链靠它）——「原文不再含源目录」的断言只对**消息行**成立；
- `WsRpcServer`/`WsRpcClient` 的错误面：handler 抛出的
  `Failed to read file: …` 原文经 error envelope 到达 client，ENOENT 文案保真。
