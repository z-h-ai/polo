# poo261-project-facts（POO-261 事实页与事实链路真机走查 harness）

真实 Electron + 生产 renderer 模块（ChatPage 的消息/文件/事实三分区 + 沉淀卡片 + 「参考了」）的界面侧走查钉子。配方照抄 `apps/electron/e2e/poo196-project-context/`（fixture 边界、coded-error 桥、可编程通道、截图凭据同一套）。

## 运行

```bash
node apps/electron/e2e/poo261-project-facts/run.mjs
# 退出码 0 = 全部检查通过；证据落 /tmp/poo261-facts/evidence/
```

可调环境变量：`POO261_FACTS_BUILD_DIR`（默认 /tmp/poo261-facts/build）、`POO261_FACTS_EVIDENCE_DIR`（默认 /tmp/poo261-facts/evidence）、`POO261_FACTS_SCENARIOS=PF1,PF10`（逗号分隔前缀过滤，调试/复验用）。多会话同时跑必须给前两个变量各指独立目录。

## 场景基数 10（fixture 驱动，不连真实服务端）

| 场景 | PF | 验证点 |
|---|---|---|
| `S0-冒烟` | — | 宿主就绪、C2/C6 的 15 条新 pc 通道全数暴露（红线③）、项目会话三分区 tab strip 挂载（夹具会话带 `projectId`，POO-205 的项目面门） |
| `PF18a-顶栏切换` | 18 | 顶栏「文件/事实」切换；事实页在文件分区不渲染；分区往返后消息草稿不丢 |
| `PF18-事实页分段` | 18 | 全部/条目/文件分段（全部=条目 4+事实源文件 1）、已归档/回收站右端视图（条目 only、分段隐藏）、点条目右侧详情（标题/正文）与关闭 |
| `PF01-文件行` | 01/05/17 | 行副行来源（成员上传／来自对话《第 44 周周会》）、indexed 行无「已就绪」徽标、仅存储徽标+悬停说明、行尾书签写 `pcSetConfirmed` wire（data-confirmed 翻转+toast）、「只看事实源」筛选 |
| `PF02-版本记录` | 02 | 行菜单「版本记录」浮层：倒序 v3→v1、每行下载按钮（旧版下载 wire 带 `version`）、回退说明「下载旧版后再上传即为新版本」 |
| `PF06-新建条目与相关` | 06/08 | 新建事实→编辑器（create 模式）→相关条目盒 500ms 防抖（输入后立即不查）→命中列表→故障降级文案「暂时没法检查相关条目」（不拦保存）→保存走 `pcCreateEntry` wire→列表出现新条目 |
| `PF10-沉淀卡片` | 10 | `project_context_suggest` 工具结果渲染卡片：默认全勾、已选 2 条、主按钮「沉淀 2 条」、打开时逐条 `pcRelatedEntries` 预查徽标「与 1 条已有事实相近」、确认逐条 `pcCreateEntry`（2 次 wire、来源=会话标题）、结算「已沉淀 2 条」 |
| `PF14-参考了` | 14 | `PC_REFS_V1` 解析的「参考了 3 项」行：默认收起（aria-expanded=false）、展开列条目+文件两类（search/read 去重、资料层标注）、文件项/条目项点击→`browserArea.openFile` wire 开右侧栏页签（POO-304 P2 review：不切分区）、页签菜单跳转经 revealRequest（fixture 经 stub 通道发广播）→「在文件页中显示」文件页高亮 /「在事实页打开」事实页详情 |
| `PF09-来源变更` | 09 | 读时推导：updated（来源文件到 v3 而条目指向 v2）/deleted（来源已回收）/无警告三态图标；悬停呈现「来源已更新到新版本」 |
| `PF13-下载到本机` | 13 | 「⋯」菜单「下载到本机」存在（POO-304 FP-24 由「取到本机」改名；悬停=项目文件夹去向；POO-304 U2 复查补「下载」项悬停=系统下载文件夹去向的断言）、点击走 `pcFetchProjectFile` wire、toast=「已保存到项目文件夹：…」 |

## 夹具边界（窗口管理 / IPC / 登录态为桩，其余生产源码）

- `pages/host.tsx`：以生产 Provider 栈（Jotai / Theme / Focus / EscapeInterrupt / Dismissible / Modal / Navigation / ProductSpace / AppShell / ActionRegistry / Tooltip）挂载生产 ChatPage——由此组合出 ProjectContextTabs / ProjectFileLibrary / AssetRow / ProjectFactsPane / FactListItem / FactDetailPanel / EntryEditor / RelatedEntriesBox / AssetVersionsPopover / DistillSuggestionCard / TurnCard（含 ProjectReferencesRow）。会话 fixture 经生产 atom 写入路径（`replaceLoadedSessionAtom`）预置。
- `preload.ts`：electronAPI 中 31 个 `pc*` 方法（C2/C6 形状与生产类型逐条一致）与 4 个 `pm*` 方法转发主进程可编程 fixture（`fixture-pc` / `fixture-pm`），并按生产 `build-api.ts` codedErrors 的方式桥接编码错误；其余 renderer 用到的 electronAPI 方法以中性值应答。**不能用 Proxy 兜底**——contextBridge 无法克隆 Proxy。
- `main.ts`：fixture 状态机（资产/条目/能力/延迟/故障注入）+ 10 个走查场景编排 + console 观测（自首个 webContents 起）+ 截图（BrowserWindow.capturePage，1440x900）+ runtime.json / pc-calls.json 留痕。可编程通道：`setFault`（按方法注入 `pc_*` 错误码，支持 once）、`setLatency`、`setCapabilities`、`resetFixture`、`pcCallStats`。
- `fixture-data.ts`：真实感中文项目内容——事实源文件（当前版本已标记）、普通文件、仅存储/处理中/失败行、回收站文件；五态条目（无来源/会话来源/指向旧版本的文件来源→updated/指向已删文件的来源→deleted/已归档/已回收）；会话 transcript 内嵌 `PC_REFS_V1` 尾行（search+read 去重素材）与 `PC_DISTILL_SUGGESTIONS_V1` 信封（沉淀卡片素材）。资产/条目**不含任何标签或置顶数据**；服务层补冻结契约常量 `tags:[]`/`pinned:false`/`pinnedAt:null`。

## 驱动方式

`executeJavaScript` 探针 + `webContents.sendInputEvent`（真实 char/key/mouse 事件）。Radix 触发器/菜单优先走生产键盘路径（focus + Enter），合成 pointer 作备选；Tooltip 悬停走真实 mouse move。

## 与生产真相的已知差异（夹具侧）

- `pcListAssetVersions` 的历史行由当前版本派生（ fixture 不存逐版本历史），形状与 admin 契约一致；版本数与倒序语义是本 harness 的断言对象。
- `pcRelatedEntries` 用二元组（2-gram）重叠评分作语义预查的替身——徽标/防抖/降级文案是断言对象，检索质量不是（那属 admin 检索测试）。
- `pcFetchProjectFile` 落盘到 harness 构建目录（无真实下载授权链），`reused` 按文件存在性镜像。
