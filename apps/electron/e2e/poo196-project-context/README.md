# poo196-project-context（POO-196 真机体验评审 harness）

真实 Electron + 生产 renderer 模块的体验评审钉子。仿既有配方 `apps/electron/e2e/product-closure-20261027/`。

## 运行

```bash
node apps/electron/e2e/poo196-project-context/run.mjs
# 退出码 0 = 全部检查通过；证据落 /tmp/poo196-experience/evidence/
```

可调环境变量：`POO196_BUILD_DIR`（默认 /tmp/poo196-experience/build）、`POO196_EVIDENCE_DIR`（默认 /tmp/poo196-experience/evidence）、`POO196_SCENARIOS=S13,R3`（逗号分隔前缀过滤，调试/复验用）、`POO196_H45_PHASE=before|after`（H45 阶段开关，默认 after，见 H45 一节）。多个会话同时跑这个 harness 时**必须**给前两个变量各指一个独立目录（Electron userData 在 `$POO196_BUILD_DIR/profile`，localStorage 随之隔离）。

当前场景基数 **36**：`S0–S21`（POO-196 首轮 + R2 追加轮的 23 个既有场景）+ `R3-01–R3-06`（POO-196 R3 新增六场景）+ `H45-01–H45-07`（POO-245 新增七场景）。POO-261 C8 改造后场景数不变，但 S1–S3/S5/S7/S11/S12/S16 的标签/置顶/Pin 面板断言改为事实源书签与筛选、无徽标语义与事实 tab；S5 更名为「行操作与事实源回路」。每场景 check 数随运行输出（`SCENARIO ok <名称> checks=<n>`），报告总数来自当次运行，不写死。另有 D12 规划的 `R3-07…R3-14` 八个场景以 TODO 骨架（空实现+内容说明）保留在 main.ts 末尾，未注册、不计入本次运行。

POO-261 C8 另有两处接线修复：夹具项目会话补 `projectId`（POO-205 起 ChatPage 只认 `session.projectId`，缺它 tab strip 在整棵树上不可达——改造前 S1–S12 的 tab 断言因该漂移全数失败）；preload/夹具补齐 C2/C6 的 15 个新 pc 通道（版本/事实页/条目族/相关条目/digest/下载到本机）。桌面形态适配：POO-221 D2 起 `pc-tabs` 是 compact 专用，桌面用顶栏 `pc-view-buttons`（aria-pressed 承载状态、点击活跃项返回消息）——`clickTab` 双形态驱动，场景等待用 `projectSurfaceReady`。夹具成员名册改按 POO-205 契约携带 `accountId`（面板的 isSelf/权限推导键），并补 `pmAddProjectMembers` / `pmUpdateProjectMember` / `pmRemoveProjectMember` 三个写通道。

**当前统计（2026-12-05，POO-261 C8 后）**：24/37 场景绿（S0–S12、S14、S17、S18、H45-01–07 全绿）。13 个红场景全部属于 POO-205 创建对话框/成员面板/首页重做之后的**退役合同漂移**（按本 README 的 H45 节既有约定「只记录不改写」）：S13/S16/R3-04 断言已删除的责任勾选、负责人补全框与 `paymentResponsibilityAccepted` 命令字段；S15/S19/S20/S21 驱动已退役的手机号/邮箱定向邀请流程（现面板为同事目录多选，fixture 已带新写通道）；R3-01/02/03/05/06/07 的首页项目目录断言含 README 已记录的「当前」徽标 / U14 身份条 / read_only 徽标 / twin 点击 committed 日志漂移。重写需按 POO-205 后的新合同另立工作项。

## R3（redesign-r3，裁决 D11/D12）新增面

- `fixture-data.ts`：`pmListProductSpacesR3` 夹具（严格 v1 list + 逐 enterprise summary：`enterpriseKind: organization|project`、`purpose`、**无 `activeMemberCount`**——人数未知省略不伪造 0；organization 聚合列出不渲染卡）、D4 协作名册（`totalActiveMembers` 服务端总数 + `isSelf`，无联系/治理字段）、D3 同事目录（`projectState` 服务端判定、无源 `none` 为成功空态）、项目进入会话种子（`sess-r3-*`：同工作区多项目作用域过滤 + 更新的跨项目 decoy）、D13 空态/故障模式（`setR3SessionsMode recent|empty|fault`）、按次生成的全新 created-space id（与生产「每个项目全新 id」一致，避免创建对话框 auto-enter memo 误跳过）。
- `pages/host.tsx`：`?mode=home` 挂载生产 HomePage（生产 TabShell + MemberCatalog 注入契约——catalog 是 IPC 数据边界，夹具注入空实例，页面仍是生产源码）；space 上下文**真实提交**切换（active space + contextVersion bump，`onRequestSwitch` 可观测 `request:/committed:`，`onSelectProductSpace` 记 `select:`）；`currentAdminUser` 在 AppShell 边界内可编程（D7 ownerNeedsInput 两态）；`navigate()` 事件、`createSession`/visit-order（按账号，内存缓存用生产 `__resetProjectVisitsForTests` 清）全部可观察；入口发送门经全局 `projectEntryPendingAtom` 探针。
- `preload.ts`：新增 `pmListProductSpacesR3 / pmListCollaborationRoster / pmListColleagueOptions / pmCreateColleagueInvitation / pmQueryColleagueInvitation`（同一 coded-error 桥）。
- 新六场景（D12 编号）：`R3-01` 首页项目目录（区域顺序/organization 不出卡/未访问名称+ID 稳定排序/当前标识唯一/应用搜索不越界/同名 twin 按 ID）、`R3-02` 容量与排序（0/1/超两行边界、展开搜索收起、唯一创建入口、成功进入才写 visit、账号切换隔离）、`R3-03` 加载与撤权（骨架、error face 非空态 P4、versionUnsupported 无重试、撤权后卡与 summary 同步消失）、`R3-04` 最小创建与身份（唯一入口、表单字段可见性、责任勾选门、空介绍以合法空串穿透真实命令、129/128·513/512·65/64 DOM 边界、显示名缺失→「你的姓名」补全框+同步提示、创建成功经 onRequestSwitch 进入）、`R3-05` 直接进入与最近会话（request→committed 两段事务、fresh getSessions 后按 productSpaceId 选最近会话、无历史零写入、发送门 pending 期间拒绝+toast scopeChanged）、`R3-06` 成员面板形态（push/drawer 按 D8、名册/服务端计数/搜索、drawer role=dialog+aria-modal+backdrop、member 共享名册无管理动作）。
- **已知的 D12/实现差异（以生产代码为准）**：`useProjectEntry` 的空态进入走 `navigate(allSessions, { skipAutoSelect: true })`，但 NavigationContext 的 `NAVIGATE_EVENT` 处理只透传 `newPanel`（选项在事件边界被丢弃），自动选择会把 lastSelected 会话拉回——`project-entry-empty` 空态面在当前生产接线下不会经首页直接进入出现。`R3-05` 已按生产现实钉（零写入意图 + 落回 lastSelected 的观察钉）；空态组件自身的零写入/首发送语义由 C-UI 的 `ProjectConversationEmptyState.isolated.ts` 覆盖。`home-project-stale` testid 自 POO-245 起有生产写入方：项目目录后台刷新失败且本机有缓存时显示「可能不是最新」横条（带 `home-project-stale-retry` 重试），见 H45-04。

## H45（POO-245 首页体验修复）

**harness 复活接线**（2026-12-02，POO-245）：基线 dev@7b244a6fa 上本 harness 无法构建/运行——HomePage 自 C11 R16 起 import `ProductSpaceSkillsDialog`，`build.mjs` 缺 `@polo-ai/shared/product-spaces` alias（Rollup 解析失败）；`pages/host.tsx` 缺 `ActionRegistryProvider`；夹具没有 `pmListProjects` 通道（POO-205 起首页项目目录读它）。三处最小接线把 harness 救活，逐处有 `POO-245` 注释。既有 S/R3 场景另有 POO-205 之后的断言漂移（「当前」徽标 / U14 身份条 / read_only 徽标 / twin 点击 committed 日志），**只记录不改写**。

**新增夹具与桥接**：`fixture-data.ts` 的 `homeCatalogApps`（4 张应用卡：短描述 `h45-app-a` / 超长描述 `h45-app-b` / 长名称 `h45-app-c` / 空描述 `h45-app-d`）；`myAppsList` 一行夹具让 `home-myapp-card` 渲染；`window.__poo196` 新增 `setHomeCatalog('empty'|'apps')`（默认 empty = 原永不加载行为）、`clearDirectoryCache(accountId?)`（删 `poo196.projects:directory-cache:*` 键，产品侧目录缓存的存储契约）、`directoryCacheKeys()`、`startTimeline()/stopTimeline()/timeline()`（50ms 采样 `{t, cards, loading}`；host URL 带 `&h45Sample=1` 时在 React 挂载前即开始采样）。

**阶段开关** `POO196_H45_PHASE`：`before` 只采集 + harness 自检、不对修复后行为断言、跑完退出码 0（在未修复的代码上取「改动前」证据）；`after` 采集 + 验收断言（修复后代码）。同一份代码，断言在 before 阶段只把观察值记进 JSON。证据落 `$POO196_EVIDENCE_DIR/h45/<phase>/`（截图 + 同名 JSON）与根下 `h45-summary.json`。

| 场景 | 验证点 |
|---|---|
| `H45-01` 创建按钮排版 | 1400×841 与 900×841：按钮为 flex 容器、图标在文字左侧、两者 centerY 差 ≤4px、高度 ≤40px |
| `H45-02` 再次进首页不闪白 | 缓存写盘后 700ms 慢响应下 `showHome()` 重挂载：首个采样即有卡片、全程无骨架、后台刷新 +1 |
| `H45-03` 重启后首次进首页直出 | `loadURL(…&h45Sample=1)` 重载 host 页：无骨架采样、首个有信号采样即有卡片 |
| `H45-04` 刷新失败保留缓存 | `pmListProjects` 持续故障：卡片保留、`home-project-stale`===1、无 error 面、`home-project-stale-retry`===1；清故障点重试后恢复 |
| `H45-05` 无缓存首载骨架 | 两阶段都断言：清缓存后慢响应出 `home-project-loading`，期间无空态/无匹配，最终有卡片 |
| `H45-06` 管理技能入口隐藏 | `home-apps-manage-skills`===0 且 `home-apps-title`===1 |
| `H45-07` 应用卡片统一尺寸 | 4 张卡宽度/高度极差 ≤0.5px（含第二行）、h3 单行、长名称被截断、描述段等高且 `webkitLineClamp`==='3'、长描述被截断、「打开」贴底距离一致 |

**R3-03 适配**：有了目录缓存后再次进首页不再出骨架，`scenarioR3LoadingAndRevocation` 在骨架段、fault 段、version 段之前各清一次目录缓存（`clearDirectoryCache()`），保证三段都走「无缓存首读」的真态。

## 夹具边界（窗口管理 / IPC / 登录态为桩，其余生产源码）

- `pages/host.tsx`：以生产 Provider 栈（Jotai / Theme / Focus / EscapeInterrupt / Dismissible / Modal / Navigation / ProductSpace / TabShell / MemberCatalog / AppShell / Tooltip）挂载**生产 ChatPage / HomePage / ProjectConversationEmptyState / CreateProjectDialog**——由此组合出 ProjectContextTabs / ProjectFileLibrary / AssetRow / 上传与替换弹层 / ProjectPinPane / ProjectTrashView / AssetMentionPopover / ProjectAssetChip / ChatDisplay / FreeFormInput / ProjectMembersPanel / PanelHeader 成员入口。会话 fixture 经生产 atom 写入路径（`replaceLoadedSessionAtom`）预置；home 模式在入口落地后按 MainContentPanel 同一规则切换表面（details→ChatPage；已提交项目无 details→空态）。
- `preload.ts`：electronAPI 中 31 个 `pc*` 方法（POO-261 C8 起含 C2/C6 的版本/事实页/条目族/相关条目/digest/下载到本机）与 10 个 `pm*` 方法转发主进程可编程 fixture（`fixture-pc` / `fixture-pm`），并按生产 `build-api.ts` codedErrors 的方式桥接编码错误（code 随 message 过桥，`readRpcErrorCode` 解码）；`getSessions` / `getSessionMessages` / `openFileDialog` / `readFileBinary` / `getHomeDir` / `productSpaceList` 等按场景应答；其余 renderer 用到的 electronAPI 方法以中性值应答（不透传调用参数，避免不可克隆负载）。注意：**不能用 Proxy 兜底**——contextBridge 无法克隆 Proxy，会导致整个 preload 加载失败。
- `main.ts`：fixture 状态机（资产/能力/搜索索引/延迟/故障注入/文件对话框队列/预览授权 HTTP 服务/R3 目录·会话·名册·同事夹具）+ 36 个评审场景编排 + console 观测（自首个 webContents 起）+ 截图（BrowserWindow.capturePage，1440×900；H45 场景按声明视口 `setContentSize` 精确尺寸）+ runtime.json / pc-calls.json 留痕。可编程通道见下方 `fixture-program`。
- `fixture-data.ts`：真实感中文项目内容（需求文档 v2.3、设计稿-首页、会议纪要-1030、原型演示-首页.html 等；indexed/processing/failed/unsupported 多状态、已确认/未确认、trashed、多版本、多上传者、de 长名资产；POO-261 起不再携带标签/置顶数据，服务层补冻结契约常量 `tags:[]`/`pinned:false`/`pinnedAt:null`）+ 项目会话 `projectId` + R3 目录/名册/同事/进入会话夹具。

## 可编程通道（fixture-program）

场景运行中可注入：`setFault`（按方法注入 `pc_*` 错误码，支持 once）、`setPmFault`（`pm_*` 同理，含无码传输丢失 `plain`/`lost`）、`setLatency`、`setCapabilities`、`setDegraded`（搜索降级）、`queueFileDialog`、`indexAsset` / `bumpAssetVersion`（模拟他人并发变更）、`add100Assets`、`resetAssets`、`pcCallStats`、`setPmCreateScript` / `setPmInviteScript` / `setPmEmailDelivery` / `setPmReceiptState` / `resetPm` / `pmCallStats`；R3 追加：`setR3DirectoryScript`（ok/empty/one/version/fault/revoked）、`setR3SessionsMode`（recent/empty/fault）、`setR3RosterRole`（名册 viewerRole 是 live authority，member 面需按 member 应答）、`setColleagueScript`（available/none/ambiguous/fault——none/ambiguous 是成功空来源态）、`setColleagueInviteScript`、`resetR3`、`r3Stats`。

## 驱动方式

`executeJavaScript` 探针 + `webContents.sendInputEvent`（真实 char/key/mouse 事件）+ 生产 `craft:submit-input` 事件（模拟按下发送）。Radix 触发器/菜单优先走生产键盘路径（focus + Enter，与浮层提示「↑↓ 选择 · Enter 确认」一致），合成 pointer 作备选——合成 pointerdown 在 Radix 触发器上不稳定；受影响时以生产同通道兜底（如创建表单以 `#create-project-form` 的 submit 事件驱动，与浏览器 Enter 提交同一 onSubmit）。成员面板为 R3 push 形态（非模态）：Esc 步退仅在焦点位于面板内时生效（生产用户点入面板后的真实路径），面板关闭走面板自身关闭按钮。
