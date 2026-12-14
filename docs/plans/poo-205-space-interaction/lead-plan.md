# POO-205 负责人收口计划（2026-11-09 起）

前同事实现已在库（截至 bf5344d3），但 e2e 报告的「✅」大量只核对了外壳。本文是
负责人审计后的问题清单、交互裁决与分批计划，后续 batch 以本文为准。

## 0. 目标线（用户 2026-11-09 裁决）

内测可交付：企业 owner / 企业成员 / 个人空间三种身份，在真实应用端到端走通
进组织 → 进项目 → 聊天 → 项目文件 → 成员 → 项目设置 → 我的应用保存/发布/撤回；
无阻断 bug；空态/报错/权限边界有处理；UI 按设计系统打磨。staging 才能验的
（KB 迁移、旧企业升级、管理后台 staff 旅程）不在本轮。

分工：客户端 → tmux `POO-205-exec`；polo-admin → tmux `z-h-ai-polo-admin-dir-poo-205`。
每批由负责人审 diff、跑测试、真实应用验收后提交到各自分支，不 push、不合并。

## 1. 审计结论（一句话版）

1. **项目 Tab 只是外壳**：所有项目 Tab 共用一套导航，切 Tab 只换了左栏列表，
   对话区还是上个项目的会话，发出去的消息进了别的项目（隔离级缺陷）。
2. **企业空间的隐藏「Polo 助手」Tab 还有 7 类入口**（关最后一个项目 Tab、⌘N、
   菜单新建、通知、深链、⌘1、助手类设置），进去就是全部会话 + 建会话失败。
3. **成员面板全功能不可用**：面板把 UI 字段 `viewerRoleHint` 塞进 strict RPC 入参，
   server-core 直接拒收；修好后传输层还会把所有 `prj_*` 错误码抹成通用错误。
4. **「我的应用」从未走通**：项目会话里画布路径校验按旧根推算 → 渲染/保存/固定全失败；
   自己的应用拿 MemberApp.id 去查实例 → 打不开；包里缺 `polo-app.json` → 成员装不上；
   发布后按 publishedEntryId 关联 → 徽标和撤回按钮消失；个人空间列表恒空。
5. **首页**：项目卡第 3 张起布局塌陷（响应式 `block` 盖掉 `flex`）；个人空间仍有
   项目区和创建按钮（违背 Q1）；工具栏和它过滤的网格被「我的应用」隔开，空态叠加。
6. **左栏仍是通用工作区导航**（数据源/技能/自动化是工作区全局数据，违背 Q13/J-5），
   其中编辑浮层与自动化在企业空间建会话必然失败；项目身份、设置入口不在左栏。
7. **项目设置只在首页卡上**，保存后已打开的项目 Tab 仍用旧名/旧指令。
8. **从未端到端验证**：项目文件上传（本地无对象存储与索引）、我的应用全旅程、
   成员账号视角、个人空间。
9. **数据层只落实一半**：session.jsonl 已按项目分存，但 Pi 转录与运行产物仍写旧根
   → 删除的项目会话重启复活、Pi 项目会话分支必失败；项目指令只在建会话时拍快照
   （Claude 后端从不注入）；企业会话仍读个人 AGENTS.md / 个人数据源 / 个人 skills；
   CREATE 不校验项目成员；Agent 会话工具与分支可跨项目。
10. **e2e 实例污染真实 workspace**：workspaces 根写死 `~/.polo-ai`，隔离实例的测试
    会话落进了真实 `my-workspace`（不猜删，待用户确认清理）。

审计原文（含 path:line 证据）由 5 个只读审计产出，要点已并入 §3 各批次。

## 2. 交互与产品裁决（负责人拍板，用户已授权）

| # | 事项 | 裁决 |
|---|---|---|
| R1 | 项目 Tab 的导航模型 | 保留单例导航，补「项目维度」：每个项目记住自己的路由；不变式「项目 Tab 激活时，选中会话必属于该项目，否则落该项目空态」由 NavigationProvider 一处兜底。不做每 Tab 一个 AppShell |
| R2 | 进入项目的落点 | 该项目上次选中的会话 → 最近会话 → 项目空态 |
| R3 | 「新建会话」 | 企业项目内 = 进入项目空态（零写入，首发才建会话），不再落盘空会话。存量空会话不删 |
| R4 | 企业空间的 Polo 助手 | 企业空间 openTabs 不含 Polo Tab。⌘N/菜单新建：在项目 Tab → 本项目空态；在其他 Tab → 打开最近访问项目的空态；无项目 → 回首页并提示「先创建或进入一个项目」。通知/深链按会话 projectId 打开对应项目 Tab |
| R5 | 关闭项目 Tab | 一律回首页，不跳相邻项目；不停止该项目运行中的会话 |
| R6 | Tab 顺序与快捷键 | 新项目 Tab 追加到末尾；⌘1 = 首页，⌘2… 依可见 Tab；图标用文件夹类而非地球 |
| R7 | 项目 Tab 左栏（企业） | 头部：项目名 + 用途一行 + 成员头像/人数（开成员面板）+ 设置齿轮（开项目设置）+「新建会话」；下方保留项目内会话筛选（全部/状态/已标记/已归档/标签）。移除数据源、技能、自动化、工作区设置等工作区全局入口。个人空间不变 |
| R8 | 项目设置入口 | 只在项目 Tab 左栏头部；首页卡片去掉设置按钮（卡片只有「进入」一个动作）。成员可打开只读视图看指令全文 |
| R9 | 项目指令生效范围 | 按 Q12「注入该项目所有会话」：发送时由服务端取项目当前 name/purpose/instructions（短 TTL 缓存，取不到退回会话快照），已有会话下一次发送即生效；Claude 后端补注入 |
| R10 | 企业会话的个人上下文 | 企业会话不读个人 AGENTS.md、不继承个人默认工作目录/数据源/个人 skills；composer 不显示「在此文件夹中工作」。项目级 MCP（Q13-2）本轮不做，列边界 |
| R11 | 项目角色与权限 | 统一称呼「负责人/管理员/成员」，组织侧写「组织管理员」。只有负责人能授予/撤销/移除负责人；管理员管成员。自行退出本轮不做（找负责人移除） |
| R11（POL-379 修订，POO-358） | 项目角色两级化 | 项目侧角色只分「管理员/成员」两档：`owner` 退役并入 `manager`，不能移除或降级最后一位管理员；组织（企业空间）侧的「所有者/管理员/成员」三档不变，企业管理员不自动获得项目权限。项目文件协作按每项目「文件编辑策略」两档（全员可编辑/仅管理员可编辑）另见 POL-379 |
| R12 | 被移出项目 / 项目不可访问 | 项目列表加载后对账：已不在列表的项目 Tab 关闭并 toast「你已不在项目 X 中」；读写遇 prj_not_found 同样收口。服务端 CREATE/发送校验成员资格 |
| R13 | 项目重名 | 允许（卡片靠用途区分），本轮不加冲突码 |
| R14 | 我的应用 | 以 myapps:list 为唯一来源（计数=列表）。已发布应用留在「我的应用」，显示「已发布」徽标与「撤回」；发布者本人的 space 行在「应用」区不重复显示。发布前确认弹窗。保存幂等（同一会话同一画布再次保存 = 新版本而非新副本）；支持删除。手动上传 HTML 本轮不做 |
| R15 | 首页信息架构（企业） | 页头「首页」→ 我们的项目 → 已固定画布 → 应用（工具栏 + 共享网格紧邻）→ 我的应用。个人空间无项目区。空态合并：两类应用都空时只显示一个空态 |
| R16 | 管理技能入口 | 放回首页「应用」区标题右侧的次要按钮（原助手卡已退役） |

## 3. 分批计划

C = 客户端（POO-205-exec），A = polo-admin（admin worker）。每批独立可验，
负责人审 diff → 定向测试 → 真实应用验收 → 提交。批内改动 ≤ 约 300 行。

### M1 隔离与阻断（里程碑 1：企业 owner 能在多个项目间安全聊天、管成员）

| 批 | 仓 | 内容 | 验收 |
|---|---|---|---|
| C1 | C | 成员面板：剥离 `viewerRoleHint` 出 RPC 入参（改 hook 签名）；`KNOWN_ERROR_CODES` 纳入 `PROJECT_ERROR_CODES`；my-apps service 统一小写 `.code`；面板测试 mock 用真实 schema 校验 | 名册加载、添加、改角色、移除在真实应用走通；prj_last_owner 显示专用文案 |
| C2 | C | workspaces 默认根随 `POLO_AI_CONFIG_DIR` 派生；e2e 实例改指隔离 workspace | 隔离实例新会话不再写入 `~/.polo-ai/workspaces` |
| C3 | C | R1/R2：NavigationProvider 项目维度（过滤/自动选中/lastSelected key/路由记忆/不变式兜底）；enter-project 已开 Tab 只激活；空态草稿与面板 key 加 projectId | A/B 两项目来回切，对话头会话恒属当前 Tab 项目；草稿不串 |
| C4 | C | R3/R4/R5/R6：企业无 Polo Tab、统一聊天入口分流、关 Tab 回首页、快捷键按可见 Tab、新 Tab 追加末尾、项目图标 | 7 类入口在企业空间都不出现无高亮 Tab |
| C5 | C | 会话存储根统一：SessionManager 下发会话 store root，Pi/base-agent/分享/导出/删除/任务事件/genui 信任校验全部改用；旧根伴生目录一次性搬迁 | 跑一轮后 `{ws}/sessions/{id}` 不存在；删除不复活；Pi 分支成功；项目会话画布渲染 |
| C6 | C | 跨项目守卫：分支 projectId 必须一致（服务端）；Agent 会话工具 scope 含 projectId；spawn_session 继承项目；importSession 企业空间校验；PROJECT_CONTEXT_REQUIRED 等码注册 + 7 locale 文案 | 定向单测 |
| C7a | C | R9/R12 服务端：listProjects 解析器（30s TTL，三态 member/not_member/unavailable）；CREATE 用服务端快照并校验成员（不可用即拒绝）；SEND 刷新上下文推给 agent（不可用退回快照，非成员拒绝且不落盘）；Claude 注入；闭合标签中和与长度截断 | 改指令后旧会话下一条回复体现 |
| C7b | C | R10：企业会话工作目录恒空、不读 AGENTS.md/CLAUDE.md、Claude settingSources=[]、数据源为空、个人 skills 关闭；composer 隐藏工作目录与数据源控件 | system prompt 反例断言测试 |

### M2 项目工作台可用（里程碑 2）

| 批 | 仓 | 内容 |
|---|---|---|
| C8 | C | R7/R8 左栏项目头 + 设置齿轮 + 移除全局入口；首页卡去设置按钮；设置对话框按设计系统重做（workbench dialog、保存 toast、错误码映射、字数提示） |
| C9 | C | R12 Tab 对账（删除/移出/改名/角色变化）；设置保存后刷新已开 Tab；未读/全部已读/通知按项目；「当前」→「已打开」 |
| C10 | C | 成员面板打磨：header 计数刷新、搜索过滤列表、DELETE 用返回名册、forbidden/scopeChanged 语义、空态区分、搜索不 trim、R11 角色可选项过滤 |
| A1 | A | R11 角色层级（只有负责人能动负责人）；契约补 PATCH 成员与 DELETE 返回名册 |

### M3 首页 + 我的应用 + 项目文件（里程碑 3）

| 批 | 仓 | 内容 |
|---|---|---|
| A2 | A | 本地对象存储：`PROJECT_CONTEXT_ENVIRONMENT=test` 时允许 loopback endpoint + path-style；本地 OpenViking 数据面 mock 脚本；library 就绪行播种脚本 |
| A3 | A | 我的应用：resolve-launch 支持 member 行；写入标准 `polo-app.json` 并统一版本号；个人空间目录输出本人 member 行；create 带 sourceKey 幂等成新版本；DELETE；发布前检查空间只读 |
| C11 | C | 首页：卡片显示类修复、个人空间无项目区、IA 重排与空态合并、管理技能入口、设计系统按钮/禁用态/14px |
| C12 | C | 我的应用：myapps:list 为唯一来源、按 appId 关联、保存后刷新、发布确认、撤回/删除入口、错误文案、临时包清理 |
| C13 | C | 本地 mock AI 节点支持触发画布应用生成（e2e 用） |

### M4 收尾（最终里程碑）

- 三身份全旅程 e2e（owner / 成员账号 / 个人空间），截图 1440×900 与 1024×768，800×600 回归。
- i18n 死键清理、文案统一、设计系统维护入口（「我的应用」定义、D-NAV-HEADER 技能位置）与 source-baseline 再生。
- A 档前后对照报告。

### 3.1 收口记录（2026-11-10，负责人验收后提交，均未 push）

客户端 `POO-205/refactor/space-interaction`：C1 `35d6b7a2`、C2 `a0c8ff7d`、C3 `ebdd1a11`、C4 `81fd7432`、C4-fix `f872fd25`、C5 `6eea6b36`、C6 `1ed6d1d7`、C8 `c72136ca`（合 `05a50a55`）、C10 `07d273ea`（合 `a4460eda`）、C7a `e5a7813c`、C11 `12b58d7d`（合 `b5648932`）、C7b `6d7ac696`、C9 `01569938`、C12 `b237a200`（合 `ff7df118`）。
admin `POO-205/integration`：A1 `d2ed1e96`、A2 `7f8e21a4`（上一轮已入库）、A3a `8ce7b784`、A3b `8c070ade`、C13 `b39ce1b7`。
负责人修复批（2026-11-10，M1 里程碑验收期发现）：X7 `f2c528f5`、X8 `87521a37`。
§1/§2 审计与裁决全部对账落地；M1+M2+M3 里程碑范围内的批次全部收口，M4（三身份 e2e 与 i18n 清理）待做。

## 4. 边界（本轮不做，已知）

项目级 MCP 数据源与配置分级（Q13-2）；存量会话迁移接线与旧企业升级（staging）；
自行退出项目、删除项目；手动上传 HTML 到我的应用；创建项目时填写指令；会话列表
按成员资格的服务端过滤（同账号本地数据）。真实 workspace 里前次 e2e 留下的测试会话
待用户确认后清理。企业空间下 Edit Popover（AI 编辑个人配置）禁用；自动化、消息网关 /new、
远程会话迁入在企业空间不建会话，只给可读原因（C6）。他人在其他设备改项目指令，
本机最迟 30 秒（解析器 TTL）后的下一次发送生效（C7a）。

## 5. 执行中新增发现（负责人验收时记录）

| # | 发现 | 证据 | 归属 |
|---|---|---|---|
| X1 | 全局设置浮层切 Tab 不关，盖住新 Tab 内容 | 真实应用：B Tab 开设置 → 点 A，路由已落 A 的会话，画面仍是设置 | C4 |
| X2 | 会话「加载会话内容失败」时 composer 仍可发送；服务端发送路径是否先从磁盘装载再持久化未证实，存在以空历史覆写的风险 | `261109-sharp-spruce` 发送前磁盘仅头行（历史已因 X3 丢失），失败态下发送成功并写入 头+2 条 | C5 |
| X3 | bf5344d3 修复前的项目会话：内存 meta 有 messageCount/preview，磁盘 session.jsonl 只有头行（历史未落盘）| `261109-dynamic-clay` meta messageCount=4，文件 1 行；`azure-hill`、`aware-lion` 同 | 边界：存量数据已丢，不可恢复；C5 后新会话不再出现 |
| X4 | C5 开发期一次未 pin workspace 的测试实跑（`new SessionManager()`→真实 getWorkspaces→initialize→搬迁）动过真实 my-workspace：sharp-spruce/neat-sapphire 伴生目录被合并进项目库、statuses 图标重写 | worker pane 02:09 unpinned 跑；同批即改注入临时 workspace；副作用盘点仅上述两项，记录数据无损，journal 零冲突 finishedAt | 已随 C5 修复；「测试必须 pin workspace」写进后续批次约束 |
| X5 | 21:41 启动的 e2e 实例持启动时旧 workspace 注册表（config 后来才改指 poo205-e2e），自动化 SchedulerTick 双写：隔离 events.jsonl 与真实 my-workspace/events.jsonl 每分钟各一份（同一 workspaceId）| 两文件 mtime 同步增长 + tick 内容对照 | 重启实例（载入 poo205-e2e）后复查：真实文件仍增 tick 则立独立修复批 |
| X6 | 侧栏折叠态（sidebarVisible=false 持久化）下项目 Tab 身份头渲染在 0 宽 sidebarRef 容器内被盖住，成员/设置/新建会话入口全部不可见不可点 | 真实应用折叠态截图：项目头区域零像素 | M4 前修复（M1 收口时仍开） |
| X7 | 项目会话 generate_app 画布写端用 sessionStorage 纯工作区根派生（{ws}/sessions/{id}），读端（twin 门/打包/校验）按 C5 store dir（project-sessions/prj_*/sessions/{id}）找 → 画布产物落旧根，「无法将此应用打包保存」必现 | 裸调 packageGenUiAppArtifact 前后对照；修复后 ok:true（bundle 992B, 6ms） | `f2c528f5` |
| X8 | GenUiAppPublishBridge 每次保存带 sourceKey（A3b 幂等键），shared 协议与 server-core CreateSchema 均 .strict() 且无该字段 → 每次保存必 VALIDATION_ERROR（被 X7 掩盖，X7 修后显形）| 真实应用：点保存 → 按钮翻转「已保存到我的应用」；DB version1→重存 200+version2，恒 1 行 | `87521a37` |
| X9 | 画布卡片保存态（「已保存到我的应用」）不跨会话恢复：publishState 是组件内存态，重进会话后按钮回退「保存到我的应用」；因 A3b sourceKey 幂等（重存=200 新版本而非新行），误触重存不产生脏数据 | 真实应用：保存成功后离开再回该会话，按钮回到「保存到我的应用」；member_apps 恒 1 行 | M4 候选（需把 publishState 挂到 myapps:list 按 sourceKey 回查） |
