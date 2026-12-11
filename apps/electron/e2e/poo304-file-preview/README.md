# POO-304 chat file preview E2E harness

聊天文件预览（POO-304）的真实客户端 E2E harness：生产 `BrowserAreaManager`
（openFile 预览/渲染范围、参考页签、去重、同名找回）、生产 `RightSidebarPane`
+ 文件页签内容（office 查看器、项目文件页签、状态面）、生产 `PanelHeader` +
`BrowserAreaEntry` + 共享 chat-link openers、U6 独立窗口 carrier（browser-area
页）在真实 Electron 里运行。只隔离账号 / 空间 / 会话 / 文件读取 / 项目下载边界
——**不含登录后的生产后端，不向产品安装任何夹具内容**。

结构镜像 `e2e/poo265-browser-unify/`（构建/运行/场景注册表/证据收据）。

## 运行

从仓库根：

```sh
bun apps/electron/e2e/poo304-file-preview/run.mjs
```

退出码 0 = 注册表里全部场景通过。长命令建议包一层超时：

```sh
perl -e 'alarm 2400; exec @ARGV' bun apps/electron/e2e/poo304-file-preview/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO304_BUILD_DIR` | `/tmp/poo304-file-preview-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；解析后落在工作树内直接报错退出） |
| `POO304_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**：每轮运行写入独立的 `run-<YYYYMMDD-HHmmss>-<pid>/` 子目录（`runtime.json`、截图 PNG + `.capture.json` 收据、场景证据 JSON）。显式指定的根目录从不清理；只有默认根做保留清理（最近 20 个 `run-*`） |
| `POO304_SCENARIOS` | 全部 24 个 | 逗号分隔的场景 id，如 `OFFICE-01,REF-02` |
| `POO304_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |
| `POO304_REACT_DEV` | （关闭） | 设 `1` 时按 React 开发版构建 host/renderer 页（报错带组件名，诊断道） |
| `POO318_WT01_FILE` | （未设 → `poo318-wt01-big-xlsx` 跳过） | POO-318 WT-01 真机探针的**仓库外**大样例绝对路径（.xlsx，须 >25 MiB 库上限以强制走文字版）：场景在真 Electron 里打开它走文字版，全程以 ~25ms 间隔采样主进程 RPC 往返并断言单次 max < 1000ms（修复前 27.84MiB 同步阻塞 ~3.45s）。样例永不拷入仓库/fixtures；证据写当轮 run 目录 |
| `POO304_REALDOC_DIR` | （未设 → REALDOC-01..05 全部跳过） | 真实办公软件文档的**仓库外**归档目录：五个 REALDOC 槽位按扩展名在目录内排序取 docx×2 + xlsx×2 + pptx×1。目录内容永不拷贝进仓库/fixtures；证据（截图 + 场景 JSON）写 `POO304_EVIDENCE_DIR` 的当轮 run 目录，由运行方归档到仓库外的走查证据目录 |

构建（`build.mjs`，每次运行全量重建）：宿主页 + 生产 renderer 页面
（`browser-area` 是 U6 carrier 页；`officeXlsxWorkerPlugin` 一并挂载——react-xlsx
的 worker URL 改写与自包含 `assets/xlsx-worker.js` 缺了 xlsx 渲染必退文字版）+
fixture preload + 生产 browser-toolbar / browser-overlay / browser-file-tab
preload + harness main（esbuild，metafile 泄漏断言）。`renderer/assets/xlsx-worker.js`
会镜像到 `pages/host/assets/`（宿主页相对 `./assets/xlsx-worker.js` fetch 的
布局补丁）。

## 场景 × 结果（全量一次跑，18/18 通过）

| 场景 | 覆盖 | 结果 | 证据（证据目录内） |
|---|---|---|---|
| OFFICE-01 | docx 真实渲染：office-preview 就绪 + office-docx-content + 头部按钮只含缩放/适合宽度/关闭、无文件名路径 | 通过（6 checks） | `OFFICE-01.json`、`OFFICE-01-docx-rendered.png/.capture.json` |
| OFFICE-02 | 两表 xlsx：office-xlsx-content + office-xlsx-sheet-tabs（2 页签） | 通过（6） | `OFFICE-02.json`、`OFFICE-02-xlsx-rendered.png/.capture.json` |
| OFFICE-03 | pptx：office-pptx-content + 头部边界 | 通过（5） | `OFFICE-03.json`、`OFFICE-03-pptx-rendered.png/.capture.json` |
| REALDOC-01..05 | 真实办公软件保存的文档（`POO304_REALDOC_DIR`，槽位 docx×2 + xlsx×2 + pptx×1）：与 OFFICE 组同款契约（office-preview 就绪含 xlsx 二级 pending、头部边界、控制台 0 error），渲染失败断言正确退回文字版/cannot-preview 并 claim console error；**POO-321 (OFFSZ) 断言**——REALDOC-05 (pptx)：OFFSZ-01 首帧宽度自适应（帧宽 ≈ office-pptx-content clientWidth − 32、≥400px、非 200px 钳制）、OFFSZ-02 滚动可达（office-preview-scroll scrollHeight > clientHeight 且步进滚动 scrollTop 到 max）、OFFSZ-03 面板重算跟随（分隔条键盘步进 = 与拖拽同一条 setWidthRatio 路径的原子宽度变化，ResizeObserver 触发后帧宽跟随重算；真实驱动于 harness 内）；REALDOC-01 (docx) 对照高度行为不回退（超高内容仍可滚到底）；pptx 物化全部页后截缩放全览（zoom 按 deck 自然高度动态计算、上限 0.4——POO-321 复查 P1 修后帧按真实面板宽定尺寸，固定 0.4 不再能让多页 deck 一屏看全；可达性由 OFFSZ-02 的真实滚动证明）；含滚动/布局诊断（pptxScrollDiag：首帧/容器几何）；docx 有表格时追加表格元素特写；每份全景 + 内容区特写（`captureRegion` 元素区域裁剪，dpr 感知 + 钳制入收据）+ 还原度结构探针（页/图片/表格/页签/帧计数） | 跳过（未设 `POO304_REALDOC_DIR`）；带环境变量的走查结果见运行记录 | `REALDOC-XX.json`、`REALDOC-XX-<kind>-full.png`、`REALDOC-XX-<kind>-content.png`（各带 .capture.json；pptx 另有 `-content-overview`，docx 有表格时另有 `-content-table`） |
| TEXT-01 | >25MiB 真实 xlsx → 文字版本（notice + 用默认应用打开），office-preview 全程未出现 | 通过（6） | `TEXT-01.json`、`TEXT-01-big-xlsx-text-version.png/.capture.json` |
| SEC-01 | docx `javascript:` 超链接点击：location 不变、零外呼 | 通过（4） | `SEC-01.json`、`SEC-01-docx-javascript-link.png/.capture.json` |
| SEC-02 | xlsx 渲染根 mouseover/click：window.alert 0 次 | 通过（3） | `SEC-02.json`、`SEC-02-xlsx-alert-probe.png/.capture.json` |
| SEC-03 | pptx 渲染根 click：window.open 0 次 | 通过（4） | `SEC-03.json`、`SEC-03-pptx-window-open-probe.png/.capture.json` |
| IMG-01 | 合法 heic/tiff → `data:image/jpeg`（真实转码）；损坏 heic → coded 拒绝 + `browser-area-file-image-unsupported` 面 | 通过（5） | `IMG-01.json`、`IMG-01-corrupt-heic-face.png/.capture.json` |
| REF-01 | 参考行点击（生产 ProjectReferencesRow × parseProjectRefs）→ openFile wire 带 ref（productSpaceId/projectId/version/refVersion/title）→ `polo-ref://project/<id>` 页签 → 下载落 `Polo/项目文件/<空间>/<项目>/` → 绑定渲染 | 通过（11） | `REF-01.json`、`REF-01-ref-bound-and-rendered.png/.capture.json` |
| REF-02 | >50MB（真实 PC_FETCH_CONFIRM_BYTES 门）：large-confirm 对话框 + spinner-only；取消关页签；确认后第二次 pcFetchProjectFile 带 `largeFileConfirmed:true` | 通过（6） | `REF-02.json`、`REF-02-large-confirm-dialog.png`、`REF-02-confirmed-bound-rendered.png`（各带 .capture.json） |
| REF-03 | 下载转圈文本为空（spinner-only）；绑定后 >100MB → `browser-area-file-project-too-large` 面 | 通过（2） | `REF-03.json`、`REF-03-downloading-spinner-only.png`、`REF-03-too-large-face.png`（各带 .capture.json） |
| LINK-01 | 中文+空格路径 docx：文件链接 → 页签 + office 渲染 | 通过（3） | `LINK-01.json`、`LINK-01-chinese-space-docx.png/.capture.json` |
| LINK-02 | .cmd：`browser-area-file-no-preview` 面，文案本地化（Finder 为 darwin 平台词） | 通过（3） | `LINK-02.json`、`LINK-02-cmd-no-preview.png/.capture.json` |
| LINK-03 | Windows 盘符路径：invalid-path fallback toast；零系统调用、零页签 | 通过（6） | `LINK-03.json`、`LINK-03-windows-path-invalid.png/.capture.json` |
| TAB-01 | 区域收起时 openFile → 自动展开并切换 | 通过（4） | `TAB-01.json`、`TAB-01-auto-expand.png/.capture.json` |
| TAB-02 | 同路径再次打开 → 切回既有页签，不重复开 | 通过（4） | `TAB-02.json`、`TAB-02-dedup-switch.png/.capture.json` |
| TAB-03 | 范围外 HTML（home 内、scope 外）→ 只读源码页签（source-only） | 通过（4） | `TAB-03.json`、`TAB-03-outside-html-source-only.png/.capture.json` |
| TAB-04 | 窄屏（<768px）自动弹出独立窗口：Excel 与 PPT 在 carrier 里真实渲染；拉宽自动收回 | 通过（5） | `TAB-04.json`、`TAB-04-narrow-host-xlsx.png`、`TAB-04-narrow-carrier-xlsx.png`、`TAB-04-narrow-carrier-pptx.png`（各带 .capture.json） |
| poo318-wt01-big-xlsx | POO-318 WT-01 真机探针（`POO318_WT01_FILE`，未设 → 前置跳过）：仓库外真实 27MB+ xlsx 经生产 browserArea.openFile 走文字版全程（office-preview 不出现；markitdown 对合成文件失败时如实落 cannot-preview 并收窄正文断言），renderer 侧 ~25ms 间隔采样 fixture-stub 查询（`getAppTheme`，无副作用、每次都是主进程事件循环受理的真实 IPC 往返）——断言单次往返 max < 1000ms（修复前 27.84MiB 同步阻塞 ~3.45s 必采到 ≥3s 样本）、样本量 ≥20；转换总耗时与 rpcProbe {samples,maxMs,avgMs,p95Ms,channel} 入证据（不设上限断言，20s 预算由单元测试管）；mirror sizeBytes >25MiB、控制台 0 error | 跳过（未设 `POO318_WT01_FILE`）；带环境变量的探针数字见运行记录 | `WT-01.json`、`WT-01-big-xlsx-full.png`、`WT-01-big-xlsx-content.png`（各带 .capture.json） |

共 92 checks（既有 18 场景 87 + REALDOC 5 × 1 条跳过/前置检查；POO-318 后
默认全量再含 `poo318-wt01-big-xlsx` 的 1 条前置跳过检查 = 93）。
`runtime.json` 汇总每轮全部场景/check/记录。v0.54.1 验证记录：HEAD
`eb061d452` 全量 23/23 通过（REALDOC 未设环境变量按跳过计）；同一 HEAD 带
`POO304_REALDOC_DIR` 跑 REALDOC-01..05，五份真实办公软件文档全部走 office
内置渲染（docx×2 / xlsx×2 含公式工作簿 / pptx×1），头部契约与控制台 0 error
全中，证据归档在仓库外走查目录（截图 PNG + .capture.json + 场景 JSON）。
POO-321 复查修复轮（2026-12-10，P1 缩放反向失效 + 6 条 P2）：带
`POO304_REALDOC_DIR` 全量 23/23 通过（154 checks，五份真实文档全走 office 渲
染）。REALDOC-05 新增断言全中：P1 缩放契约（驱动头部真实缩放按钮）——57%
帧视觉宽 327.2px（= 574×0.57，±10 内、小于面板宽、无横向溢出），重置后放大
250% 帧 1435px（= 574×2.5，±30 内）且横向溢出（scrollWidth 1510 > clientWidth
638），重置回 574px / 100%；懒渲染物化 11/11 帧真实渲染（判据 = 帧 host 内有
渲染产物）；OFFSZ-01/03 读数前有界等待帧宽收敛到期望几何（±4）；缩放全览特
写恢复整份 deck 一屏（动态 zoom 0.174，11 页全见）。ui office 7 文件 40 用例、
RightSidebarPane interaction 18 用例与 BrowserAreaTabStrip interaction 59 用例
（复查 P2-6 恢复运行）全绿；harness tsc 与 typecheck:all 过；lint:electron
9 errors 与基线一致。

POO-318 WT-01 真机探针（2026-12-10，HEAD `fbbd4057f`）：带 `POO318_WT01_FILE`
（真实 34.03 MiB xlsx，环境变量指向仓库外，hardlink 零拷贝落位工作区）跑
`poo318-wt01-big-xlsx` + REALDOC-03/05 陪跑 3/3 通过——outcome=text（正文
1,971,067 字符，notice + 「用默认应用打开」，office-preview 全程未出现），
转换全程 6.75s 的 renderer 侧探针（fixture-stub `getAppTheme`，~25ms 间隔）
66 样本：**max 2.10ms / avg 0.164ms / p95 0.30ms**（修复前 27.84MiB 同步阻塞
主循环 ~3.45s——探针必采到 ≥3s 样本）；控制台 0 error。同日全量回归
（REALDOC + WT01 环境变量齐带）24/24 通过（169 checks），五份真实文档全走
office 渲染，WT-01 复测探针 64 样本 max 0.70ms / avg 0.163ms / p95 0.30ms；
未设 `POO318_WT01_FILE` 时该场景按前置跳过，默认全量 24/24（93 checks）。

## 夹具边界（真实链路 vs 夹具桥）

**真实链路（生产代码在真 Electron 里跑）**：

- `BrowserPaneManager` / `BrowserAreaManager`（openFile 的 preview/render 范围
  判定、参考页签、dedup、同名找回、reveal、U6 carrier）、polo-file:// 协议、
  文件页签 preload、`installWebviewSecurityHandlers`；
- 渲染端：`RightSidebarPane` + `FileTabContent`（office 分派 / 项目文件页签 /
  状态面 / sandbox viewer 槽）、`OfficeDocumentView` → `OfficePreview`
  （docx/xlsx/pptx 真渲染器，懒加载 + 退回链）、`ProjectReferencesRow` +
  `parseProjectRefs`（生产 parser）、`createChatLinkOpener` /
  `createChatFileLinkOpener`、`useBrowserAreaSync` / `useBrowserAreaNarrowLayout`
  / `useBrowserPaneEvents` / `useFileFallback`；
- 读取通道语义：`validateFilePath` 是 server-core 的真实共享校验器；
  HEIC/HEIF/TIFF 走生产 `platform.ts` imageProcessor（含 POO-304 修复的 OS
  转码回退）；文字提取用真 markitdown-js + 生产限界常量
  （`EXTRACT_DOCUMENT_TEXT_LIMITS`）；项目下载走真常量
  `PC_FETCH_CONFIRM_BYTES`（>50MB 确认门）。

**夹具桥（隔离的边界）**：

- 账号/空间：`setSyncTrustedProductSpaceAccountId` 等 fixture 注入；会话
  `sess-p304` / 工作区 `ws-p304`，窗口管理器为最小 stub；
- 工作区：**真实 home** 下 `~/poo304-test-<时间戳>-ws`（含 `sessions/sess-p304`
  会话目录与 `Polo/项目文件/Apollo 项目空间/APO 大屏/` 项目目录布局）与
  `~/poo304-test-<时间戳>-outside`（TAB-03 的范围外 HTML）。不放 tmpdir——
  POO-304 预览包含判定按 home ∪ temp ∪ 调用方目录比较，夹具统一用
  `realpathSync.native(homedir())` 下的真实拼写。收尾只删除严格
  `poo304-test-` 前缀目录；
- `fixture-file` IPC：readFile/readFileBinary/readFileDataUrl/
  extractDocumentText 以生产语义本地实现（真实校验器 + 生产 imageProcessor +
  真 markitdown-js）；
- `fixture-pc` IPC：stubbed admin（getAsset/getDownload，grant 携带
  sizeBytes）驱动 pcFetchProjectFile/pcGetAsset——确认门/结果契约/登记表
  （reused）语义照 server-core，传输为夹具；
- OS 边界是**记录器**：openUrl/openFile/showInFolder/shell.openExternal 全部
  只记录不执行；场景断言自己的记录，UNCLAIMED 记录使整轮运行失败；
- 不可信文档噪音：SEC 场景向宿主页喂敌意文档，`claimConsoleErrors()` 逐条
  声明本场景 production-surface console 错误（记入 runtime.json），未声明的
  错误仍失败整轮。

## 夹具生成（运行时，不入库大文件）

- probe-docx.docx / probe-pptx.pptx / probe-xlsx.xlsx：入库
  （`fixtures/`，来自 office-spike 样本；docx 含 `javascript:` 超链接，pptx
  slide1 含 `javascript:` rel）；
- TEXT-01 的大 xlsx：jszip STORE 压缩运行时生成（单表 700 行 × ~14k 字符
  inlineStr ≈ 37 MB > 26,214,400）；
- OFFICE-02 的两表 xlsx：jszip 运行时生成（入库 probe-xlsx 为单表）；
- heic/tiff：macOS `sips` 从 1×1 png 转换（`transcodeMethod` 记入
  runtime.json；失败降级到系统壁纸 heic，均记录）；损坏 heic 为随机字节；
- 中文+空格 docx 副本、`.cmd`、范围外 html：运行时生成/拷贝。

## 场景编写注意

- office 就绪判定要等**内容根有子节点**（docx-preview 的 renderAsync 在
  Suspense fallback 消失之后才挂正文，`awaitOfficeReady` 已处理）；
- 「参考了」行的 expanded 状态在组件内跨场景保留，`expandPcRefs` 幂等
  （按 `aria-expanded` 判定）；
- 60s 复查去重是模块级按 tab id：每个 REF 场景用不同 asset，重跑靠
  场景间 area 销毁保证 tab id 不复用；
- REF-02 的 fetch 历史天然是 3 次（取消流程、二次首跑、确认重跑），
  断言「恰好一次 confirmed 且最后发生」。
