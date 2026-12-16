# POO-392/393 tab-nav E2E harness

页签导航双卡（POO-392 单例设置页签/快捷键归属 + POO-393 项目顶栏常驻/统一退出）
的验收 harness：**真实 Electron + 生产 TabShell + 生产 AppShell + 生产
ClientPageProvider 路由栈**（比 poo368 再高一层的集成面），覆盖页签模型
（打开/激活/复激活/关闭、⌘, toggle、⌘1-9/⌘W/⌘T/⌘⇧[ ]、⌃1-3 焦点）、深链、
原生菜单 RPC 路径、已提交空间导航列、首页 ClientPage 栈、项目页签顶栏常驻、
技能/提示词/文件子视图的 Esc 逐层退与点当前页签收起、项目设置脏确认与
saving 冻结。只隔离账号 / 空间 / 会话 / IPC 传输 / 项目数据边界——**不含
登录后的生产后端，不向产品安装任何夹具内容**。

结构镜像 `e2e/poo368-sidebar-ux/`（构建/运行/场景注册表/证据收据），两处
先例组合：

- `poo368-sidebar-ux`：TabShell + AppShell 生产组合挂载、夹具宿主桥
  （`window.__harness`）、场景运行纪律（reset 卫生/console error 闸/
  OS 打开记录器）、pc-star/pm-star 可编程项目 store；
- `poo221-chat-layout` 系（项目会话装配）：项目页签 + 项目会话 +
  ChatPage 文件视图的真实装配。

与 poo368 的差异：本 harness **不挂 BrowserPaneManager/BrowserAreaManager
原生视图世界**（本卡不驱动网页/文件预览原生页签），原生视图 IPC handler
答中性空表并把意外调用记录进证据。

## 运行

从仓库根：

```sh
bun apps/electron/e2e/poo392-393-tab-nav/run.mjs
```

退出码 0 = 注册表里 `status:'implemented'` 的场景全部通过。长命令建议包
一层超时：

```sh
perl -e 'alarm 2400; exec @ARGV' bun apps/electron/e2e/poo392-393-tab-nav/run.mjs
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO392_BUILD_DIR` | `/tmp/poo392-393-tab-nav-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；解析后落在工作树内直接报错退出） |
| `POO392_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**：每轮运行写独立的 `run-<时间戳>-<pid>/` 子目录（`runtime.json`、截图 PNG + `.capture.json` 收据、场景证据 JSON）。显式指定不清理；默认根保留最近 20 个 `run-*` |
| `POO392_SCENARIOS` | 全部 implemented | 逗号分隔场景 id，如 `NAV-02,PTB-11`（显式选中 skipped 场景直接报错） |
| `POO392_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |
| `POO392_REACT_DEV` | （关闭） | `1` 时按 React 开发版构建宿主页（报错带组件栈，诊断道） |

## 场景矩阵（automatable 子集）

| 场景 | 卡内验收号 | 覆盖 |
|---|---|---|
| NAV-01 | NAV-01 | 账号菜单「设置」→设置页签激活，原页签不变，toggle 记忆指向原页签 |
| NAV-02 | NAV-02 | ⌘, toggle：开→切分类→回上一非设置页签→再按回设置且分类保留 |
| NAV-03 | NAV-03 | 原生菜单路径（RPC 直发模拟）：onMenuOpenSettings→toggle；KEYBOARD_SHORTCUTS→shortcuts 分类 |
| NAV-04 | NAV-04 | 深链 poloai://settings/appearance → 外观；未知子页→应用（fail-closed） |
| NAV-06 | NAV-06 | 切走再切回分类保留；点当前设置页签→回默认分类 |
| NAV-07 | NAV-07（前半） | 设置页签 × 关闭 + ⌘W 关闭；重启不恢复后半归真机走查 |
| NAV-08 | NAV-08 | 已提交空间设置导航列无助手域行/交接行（fixture 企业空间形态，按现状断言） |
| NAV-09 | NAV-09 | 圈子详情点「首页」回根（ClientPage 栈截断）；⌘[ 退层（fixture circles 页形态：页面渲染其诚实失败面，断言路由栈事实） |
| NAV-10 | NAV-10 | ⌘1/⌘2/⌘3 与 ⌘⇧[ ] 环（设置页签在环里） |
| NAV-11 | NAV-11 | ⌘W 关当前项目页签→回首页；home 时无操作 |
| NAV-12 | NAV-12 | ⌘T = 新建对话（action/new-session 路由派发 + 会话创建；已提交空间不浮出助手页签） |
| NAV-13 | NAV-13 | ⌃1/⌃2/⌃3 聚焦（registry 动作触发）；⌘1 不再触发聚焦 |
| NAV-14 | NAV-14 | 设置页签活动时右栏挂起收起（source B 原子+DOM 双断言）；切回恢复 |
| PTB-01 | PTB-01 | 项目页签 TopBar 常驻（顶栏几何 + 首页/通知/账号条目） |
| PTB-02 | PTB-02 | 「首页」回首页保页签；页签条点回项目 |
| PTB-03 | PTB-03 | 页签条 × 关项目页签；左上角无小房子（POO-301 角标退役） |
| PTB-04 | PTB-04 | 项目页签内通知/账号菜单可开（冒烟） |
| PTB-05 | PTB-05 | 项目页签 ⌘, → 设置页签；返回项目后文件子视图与草稿保留 |
| PTB-06 | PTB-06 | 技能/提示词 Esc 逐层退（桌面 detail→close；review→detail→close 按实现） |
| PTB-07 | PTB-07 | 处理中 Esc 关子视图不中断（cancelProcessing 零调用） |
| PTB-08 | PTB-08 | 文件页 Esc 回对话（view.projectContextBack） |
| PTB-09 | PTB-09 | 点当前项目页签→技能/文件子视图收起回对话（TAB_REACTIVATED）、草稿保留 |
| PTB-09b | PTB-09b | 无会话落地页同款：点当前项目页签→文件视图收起回对话（TAB_REACTIVATED，ProjectConversationEmptyState 自己的监听）、落地草稿保留（POO-393 fix2 防真实路径再漏） |
| PTB-10 | PTB-10 | 项目设置脏确认：改→Esc→确认框→继续编辑保留 / 放弃丢弃重开见已存值；放弃路径零 pmUpdateProject |
| PTB-11 | PTB-11 | 保存路径不弹确认；saving 中 Esc 冻结；保存落地 toast + 页签标题随动 |
| PTB-13 | PTB-13 | **skipped**：个人项目形态需独立宿主变体（见 EVIDENCE.md）；企业形态已覆盖同一生产分支 |

NAV-05 / PTB-12 不在本派发覆盖清单内，未注册。

## 宿主页组合（pages/host.tsx）

生产组件全部按 App.tsx ready 分支的 provider 顺序挂载：

```
JotaiProvider(种子会话原子) > ThemeProvider > TooltipProvider > ActionRegistryProvider
  > FocusProvider > DismissibleLayerProvider > ModalProvider > EscapeInterruptProvider
  > AppShellProvider(夹具 shell 值) > ProductSpaceProvider(夹具企业空间)
  > MemberCatalogProvider(never-loaded 桩) > ClientPageProvider(N1 路由栈)
  > TabShellProvider > TabShell(TopBar+页签条+TabContent)
      renderPolo = NavigationProvider > AppShell(contextValue)
  + HarnessBridge（暴露 window.__harness）
```

本卡新增的生产面与接线：

- **ClientPageProvider**（poo368 未挂）：home 复激活截断路由栈、⌘[ 退层、
  首页 ClientHomeRouter（home/circles/circle-detail）真实路由；
- **原生菜单订阅**（镜像 App.tsx）：onMenuOpenSettings→`openGlobalSettings(null,'toggle')`、
  onMenuKeyboardShortcuts→`openGlobalSettings('shortcuts')`——orchestrator 经
  `stub:*` 通道直发模拟 Main 的菜单点击；
- **shell 值设置项**（镜像 App.tsx）：`onOpenSettings='app'`、`onOpenSettingsToggle`、
  `onOpenKeyboardShortcuts='shortcuts'`；
- **HarnessBridge 探针**：页签模型原子（openTabsAtom/settingsTabSubpageAtom/
  lastNonSettingsTabIdAtom/committedSpaceKindAtom）、右栏挂起原子
  （rightPaneSuspendedAtom/SurfaceFolded/SurfaceHidden/ProjectOverlay）、
  ClientPage 路由栈、FocusContext 当前焦点区、navigate/createSession 记录。

TabShell 的 toggle/键盘/深链处理、设置页签模型、TabContent 的挂起源 B、
AppShell 的 skills/prompts Esc 层与 TAB_REACTIVATED 桥、ProjectTabSidebar 的
脏确认与 saving 冻结、ChatPage 的文件视图 Esc——**全部是生产源码在真窗口里
跑**，harness 只通过生产入口驱动。

## 夹具边界

- 账号/空间：`setSyncTrustedProductSpaceAccountId` 等注入；已提交**企业空间**
  fixture；会话 `sess-apollo-main`（项目）/`sess-apollo-plain`（普通）/
  `sess-apollo-processing`（运行中，PTB-07）,工作区 `ws-apollo`；
- 工作区：**真实 home** 下 `poo392-test-<时间戳>-ws`（`sessions/`+`fixtures/`
  一个 markdown；fixture-file 通道的生产读取语义）。收尾只删除严格
  `poo392-test-` 前缀目录；
- `fixture-pc`/`fixture-pm`：可编程项目 store（延迟可编程——PTB-11 的
  saving 窗口、每调用记录进 `runtime.json` 的 pcCalls/pmCalls）；
  `pmUpdateProject` 是 PTB-10/11 的落线通道；
- `pskillList`/`ppromptList`：各答 1 条 fixture 技能/提示词 +
  `pendingReviewCount=1`（PTB-06 的 detail/review 层的真实数据面）；
- `memberCircles`：生产桥**形状**（对象+方法），答诚实失败面——首页 circles
  页挂载渲染其失败相，NAV-09 只断言路由栈事实；
- OS 边界是**记录器**：openUrl/openFile/showInFolder 只记录不执行；未被认领
  的记录使整轮失败；
- 原生对话框桩化记录；右键菜单弹出中性化；
- console error 按「生产面」分类：宿主页与 `<BUILD>/pages` 加载的页面 error
  判失败（可 `claimConsoleErrors()` 声明）。

## 运行纪律（后续单元写场景须知）

- 场景间 reset：脏确认链（放弃）→设置对话框干净关→技能/提示词逐层 Esc→
  文件视图回消息→关设置页签+分类归位→项目页签恢复（重开刷新携带名）→
  ClientPage 回根→项目主会话恢复→夹具与调用日志清零→视口复位；
- 以「首页/设置收尾」的场景在断言完成后**显式回项目页签**——与 reset 的面
  恢复同一口径；
- PTB-11 改了页签携带名：reset 用 `openProjectTabAtom` 重开（刷新携带快照），
  后续场景看到的项目名回到基线。

## 已知限制 / 与真机的差距

- 原生菜单**点击**不可自动化：NAV-03 经 `stub:onMenuOpenSettings` /
  `stub:onMenuKeyboardShortcuts` 通道直发（与 Main 菜单点击同一 renderer
  入口），原生菜单条的真实点击归真机走查；
- 重启不恢复（NAV-07 后半：restoreTabs 丢设置页签 + 持久化写过滤）无重启
  周期，归真机走查（行为已由单测固化）；
- NAV-09 的 circles 页渲染 fixture 失败相（无圈子后端数据）——断言目标是
  ClientPage 路由栈事实（回根截断/退层），不是圈子内容；
- ⌃1 在 TabShell 的数字分支（生产现状）同帧把页签切到首页——NAV-13 按派发
  口径断言「⌃1 触发聚焦 / ⌘1 不触发聚焦」，页签副作用作为观察记录进证据，
  不判失败；
- PTB-13（个人项目形态）skipped——需要独立宿主变体，见 EVIDENCE.md。

## 类型检查

```sh
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo392-393-tab-nav/tsconfig.harness.json
```

（基线：产品侧存量 tsc 报错表与 poo368 相同，不在本 harness 的 include 内。）

## 截图归档

截图 PNG 属运行证据，**不进 git**：每轮在 `POO392_EVIDENCE_DIR` 的 `run-*/`
里（`runtime.json` + PNG + `.capture.json` 收据）；归档副本放 `screenshots/`
（本目录内 `.gitignore` 全遮）或 `/tmp` 归档路径，见 EVIDENCE.md 的记录。
