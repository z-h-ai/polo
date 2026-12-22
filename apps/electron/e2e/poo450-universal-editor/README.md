# POO-450 universal-editor E2E harness

右栏万能编辑器（第一步「改」）卡的验收/复现 harness（U14 单元）：**真实
Electron + 生产 TabShell + 生产 AppShell + 生产 file-editor surfaces**（整壳
组合挂载，沿 poo368/poo449 骨架），叠加三类能力——**真实键鼠注入**
（`webContents.sendInputEvent`：pressChord / clickAt / clickSelectorReal /
双击选词 / 真实 char 打字 / 拖选）、**合成 `file_edit_result` 会话事件注入**
（同 poo449 的 `__harness` 桥模式：走既有 `onSessionEvent` 订阅，主进程把
合成事件送到每个渲染根——**不是新协议通道、不进页签协议白名单**，genui
隔离先例）、**真实写管线**（`fileWriteText`/`fileEdit` 由 main 经生产
`writeTextFile`/`dispatchFileEdit` 在隔离工作区上服务——同一把按文件锁、
rev、历史、守卫）。只隔离账号 / 空间 / 会话 / IPC 传输 / 项目数据边界——
**不改任何生产代码，不向产品安装夹具内容**。

结构从 `e2e/poo449-pane-view/` 克隆（build/run/main/preload/host/scenarios）；
**二进制文档夹具（pptx/pdf/doc/xls/web-fixture）直接复用 poo449 的
`fixtures/`（build.mjs 引用复制，git 不重复一份）**，本 harness 另有四个
手写文本夹具（见下）。

## 运行

从仓库根（Electron 实跑归**验收**；本机验证 = tsc + build + node --check）：

```sh
# 全部 UEE 场景（默认 = 全部 implemented）
bun apps/electron/e2e/poo450-universal-editor/run.mjs

# 单个场景
POO450_SCENARIOS=UEE-06 bun apps/electron/e2e/poo450-universal-editor/run.mjs

# 建议包一层超时
perl -e 'alarm 2400; exec @ARGV' bun apps/electron/e2e/poo450-universal-editor/run.mjs
```

退出码 0 = 本轮全部场景通过（另有 orphan check / 未认领 OS open /
场景外 console error 的全局失败闸）。

环境变量（`POO450_` 前缀）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `POO450_BUILD_DIR` | `/tmp/poo450-universal-editor-<仓库路径哈希>` | 构建与运行产物目录（不进工作树；落在工作树内直接报错退出） |
| `POO450_EVIDENCE_DIR` | `<build>/evidence` | 证据**根目录**：每轮运行写独立 `run-<时间戳>-<pid>/`（runtime.json、截图 PNG + `.capture.json` 收据、场景证据 JSON）。显式指定不清理；默认根保留最近 20 个 `run-*` |
| `POO450_SCENARIOS` | 全部 implemented | 逗号分隔场景 id |
| `POO450_SOURCE_REF` | `git rev-parse HEAD` | 记录进证据的源码 ref |
| `POO450_REACT_DEV` | 关 | `=1` 时宿主/渲染页按 React development build 构建（诊断 lane，poo449 同款） |

## 场景清单与 UEE 映射表

| 场景 id | UEE | 文件 | 断言要点（全部真实键鼠/真实管线） |
|---|---|---|---|
| `UEE-04` | 04 | mini-input.ts | 选区→小输入框；10 行真实键入；Shift+回车换行不误发；回车发送→pending 卡 + 桥接日志带第 8 参（fileEdit.target + fileSelectionReferences）；5s 无结果→「助手没有改文件」 |
| `UEE-06` | 06 | checklist.ts | **真实引擎** apply 6 处 whole-file 替换 + 合成事件带真实 records→结果卡→对照→安静标记点开清单（6 行全勾）→取消两处→「撤销未勾选的（2）」一次 applyEdits(reason undo)→盘上恰好还原那两处、其余 4 处保留 |
| `UEE-07` | 07 | checklist.ts（与 06 同流） | 「全部撤销」→盘上逐字节还原初始内容；安静标记归零隐藏 |
| `UEE-06-DIAG` | — | checklist-diag.ts（status manual，显式跑） | 诊断：第二个勾选框点击折叠定责——坐标点击（elementFromPoint 前后取证）vs 可信 DOM click（el.click()，无 pointer 事件），window 捕获层 instrumentation 全程记录目标链；结论进 EVIDENCE §2.1 |
| `UEE-08` | 08 | quiet-undo.ts | office 改动集栈：pptx 第 3 页标题真实引擎改写（需 office 运行时）→安静标记 1 处→真实 ⌘Z→恰好一条 applyEdits(undo)→标题还原、标记消失；**引擎不可用时**为生产正确的失败分支：失败卡 + 无标记 + ⌘Z 捕获门负断言（两条分支都记 `engineAvailable` 证据，不 skip） |
| `UEE-12` | 12 | markdown-direct.ts | 点进正文→真实打字→1s 已保存 + 盘上落字；⌘Z（contentEditable 内=编辑器自身撤销）→还原再写回；切源码/切回所见即所得往返一致；未编辑的文件零写回 |
| `UEE-13` | 13 | markdown-direct.ts | 真实双击选词→格式条加粗→`**roadmap**` 自动保存；标题级别 select 用真实键盘步进（Esc 收起原生弹层 + 方向键）→`### ` 自动保存 |
| `UEE-14` | 14 | markdown-direct.ts | 守门先于写：含 `<table>` 的文件加载即降级源码 + 通知 + 字节不动；真实 ⌘V 贴 HTML→拦截降级源码并原样插入；回切所见即所得仍守门驻留源码 |
| `UEE-14-I18N` | 14 | i18n.ts | setLang(en)：卡片占位/安静标记/清单标题/提示/全部撤销/没问题/已保存 逐键 = t(key) 且**无 CJK 残留**；setLang(ja)：= t(key)（等值即排除 zh-Hans 残留）+ 片假名存在；结束恢复 zh-Hans |
| `UEE-15` | 15 | history.ts | 两次真实编辑→≥3 版（initial + 2 自己保存）；⋯菜单真实点开「历史版本」（面板在页签 DOM 内，body 零残留层）→回到这一版→盘上还原初始字节（reason restore 走同一管线） |
| `UEE-21` | 21 | mini-input.ts | 输入框随 12 行真实键入长高、40% 封顶后框内滚动、全程不出文件区 |
| `UEE-23` | 23 | boundaries.ts | 101MiB 稀疏 pdf（运行时生成，不提交）→「文件过大」门 + 零查看器/编辑器挂载；窗口缩窄后小输入框夹在文件区内不裁切、宽 = min(400, 区宽−16)，占比如实记录 |
| `UEE-25` | 25 | autosave.ts | 结构化 io-error 故障（不伪造管线）→「未保存」+ registry failure{kind:'io-error',errno}→退避重试烧掉两枚故障→解除后自动恢复「已保存」→盘上内容不丢→3s 后闪显隐去 |
| `UEE-28` | 28 | plan-mode.ts | safe 会话的项目文件页签（pc 夹具世界）→只读计划提示→指着说真实发送→方案卡（「去对话里看方案」）→**零写入零 applyEdits**、桥接日志带 project target |
| `UEE-33` | 33 | idle-dom.ts | idle：md/txt 零浮层节点（layer/卡片/安静标记/sync）；office/pdf **零任何** `data-file-editor-*` 与 `file-editor` testid（查看器 DOM 与升级前同形）；干净文件无保存状态 chip |
| `UEE-35` | 35 | popout.ts | popOut 独立窗口：carrier 渲染同一编辑面；合成事件在 carrier 点亮同一结果卡/安静标记（计 2 处）；carrier 内真实选区→同一小输入框；直发桥（无 Shell）记下同一 8 参；双窗截图 |

Plan §单元拆分 U14 的自证清单对照：UEE-04/06/07/08/12/13/14/15/21/22/23/25/28/33/35
全部有场景。**UEE-22**（清单 30 处可滚动）由 UEE-06 的清单断言覆盖机械行为
（>12 行内部滚动在 U9 isolated `AI_REVIEW_PANEL_MAX_ROWS` 已断言；30 处的
滚动计数属视觉巡检，验收 lane 在 UEE-06 证据上复核）——本 harness 不重复
造一个 30 处注入场景。

## harness 能力（window.__harness）

- **语言切换**：`setLang/lang/t`（poo368 契约，i18n 场景的采样基准）。
- **body 层探针**：`bodyLayers()`（poo449 同款 harness-local 实现）。
- **POO-450 新增**：
  - `editorSnapshot(path)` — **生产 fileEditorRegistry 快照**直读（宿主页
    与页签面共用同一个 vite bundle 模块实例，非 stub）：savePhase/failure/
    changeSets/quietBadgeCount/queuedEvents/pendingInstruction；
  - `fileEditorNodes()` — 全文档扫描每个带 `data-file-editor-*` 属性的元素
    （UEE-33 断言面）；
  - `fileEditorTestIds()` — 全部 `[data-testid^="file-editor"]`；
  - 发送日志 `sendMessageLog` 记录**尾第 8 参**（fileEditSend 原样）。
- **真实键鼠**（scenarios/helpers.ts，主进程侧）：`pressChord`（含 carrier
  孪生）、`clickAt/clickSelectorReal/clickVisibleReal`、`doubleClickSelectorReal`
  （原生 word select）、`dragSelectReal`、`typeRealText`（逐字符 char 事件）、
  `selectViaKeyboard`（Shift+方向键）、carrier 孪生全套（`carrierJs` /
  `carrierClickSelectorReal` / `carrierTypeRealText` …）。

## Main 侧的决定

- **不装应用菜单**（`Menu.setApplicationMenu(null)`）：⌘Z 必须作为普通
  keydown 到达渲染层（文件区捕获 / 编辑器自身 undo），原生 accelerator 会
  截走按键、测错层。
- **写/改通道经生产管线**：`fixture-file-write`/`fixture-file-edit` 直接调
  `server-core` 的 `writeTextFile`/`dispatchFileEdit`，域守卫、按文件锁、
  rev、历史全部真实；每次调用按场景记录 wire 日志（`fileWriteCalls`/
  `fileEditCalls`）。`syncPending` 未接线（越出本 harness 场景；被调用会
  显式报错进证据）。
- **写故障注入**（UEE-25）：`configureWriteFault` 让夹具按生产结构化契约
  应答 `{status:'io-error', operation, errno}`，**不伪造管线**；解除即恢复
  真实管线。
- **合成事件注入通道**（interface D）：`fixture-inject` 把负载按 U6 工具
  事件形状包装（带 `edits` 时先经生产引擎 apply，真实 change records 回填
  事件），经**既有** `stub:onSessionEvent` 订阅送达宿主页 + 全部 popout
  carrier——与生产 `onSessionEvent` 流量同一条订阅，不是新协议通道，
  **不进页签协议白名单**（genui 隔离先例）。
- **租约降级**（UEE-34 纪律）：`pcEditLease` 应答
  `{status:'unavailable', reason:'not-deployed'}`——租约层在本 harness 永不
  阻塞，编辑面照常可用。
- `getSendMessageKey` 应答 `'enter'`（生产枚举值；小输入框据它绑定回车/
  ⌘回车语义）；`sendMessage`/`showNotification` 为记录型 stub（popout 直发
  桥与 appliedAfterWait 通知的证据面）。
- **运行时稀疏渲染门夹具**：101MiB `.pdf`（合法 PDF 头 + truncate）启动时
  于隔离工作区生成，**不提交**；门按文件大小判定（stat 在 parse 之前）。
- 工作区夹具布局：夹具以中文文件名铺进 `<home>/poo450-test-*/fixtures/`
  （`会议纪要.md`、`评审清单.md`、`纯文本笔记.txt`、`表格附录.md`、
  `预算汇报-12页.pptx`、`指南-60页.pdf`），项目文件下载走
  `Polo/项目文件/Apollo 项目空间/Apollo 主项目/` 生产目录布局；收尾只删
  严格 `poo450-test-` 前缀目录。

## 夹具

本 harness 自有（`fixtures/`，全部合成样例，无真实用户数据，手写 ASCII
正文——真实键入的 char 事件对 ASCII 稳定）：

| 文件 | 用途 |
|---|---|
| `meeting-notes.md` | 所见即所得安全样本（H1/H2/列表/稳定词），UEE-04/12/13/15/21/23/28/33/35 主战场 |
| `rule-replace.md` | 6 个互斥替换词（alpha…foxtrot），UEE-06/07 的 whole-file 引擎靶 |
| `plain-notes.txt` | 纯文本面（UEE-33） |
| `table-doc.md` | 含裸 `<table>`（守门降级样本），UEE-14 |

复用（build.mjs 从 `e2e/poo449-pane-view/fixtures/` 引用复制，git 不重复）：
`deck-budget-12.pptx`（第 3 页 shapeId=2 标题含「预算总览」——UEE-08 的
office 改动集靶）、`guide-60p.pdf`、`legacy-report.doc`、`legacy-sheet.xls`、
`web-fixture.html`。若 poo449 目录缺文件，build 记录缺失并继续（与 poo449
main 的 legacy-deck.ppt 容忍同款）。

## 类型检查

```sh
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo450-universal-editor/tsconfig.harness.json
```

## 验收 lane 注意事项

- **UEE-08 全分支需要 office 运行时**（uv / python-pptx，同 U4 冒烟前置）。
  引擎不可用时场景走失败分支并记 `engineAvailable:false`——不是 skip，
  两条分支都是生产行为的真实断言。
- **UEE-28 依赖 pc 夹具世界**（poo261 discipline）：`pcFetchProjectFile` 把
  资产落到生产目录布局，`use-project-file-source` 真机下载链路照跑。
- UEE-22（30 处滚动）、UEE-21/23 的比例观感属**视觉巡检**：机械包含断言在
  场景内，截图与比例进证据，验收 lane 复核。
- Electron 实跑、截图审阅与 staging 对照由验收环节执行；本机的完成口径见
  下方「验证命令」。

## 验证命令（本机口径）

```sh
# harness 类型检查（poo450 + poo449 两套）
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo450-universal-editor/tsconfig.harness.json && ../../node_modules/.bin/tsc --noEmit -p e2e/poo449-pane-view/tsconfig.harness.json
# 构建全量（完成后对 main.cjs / preload.cjs 跑 node --check）
POO450_BUILD_DIR=/tmp/poo450-build-check node apps/electron/e2e/poo450-universal-editor/build.mjs && node --check /tmp/poo450-build-check/main.cjs && node --check /tmp/poo450-build-check/preload.cjs
# 三包 typecheck + ui tsc、bun test、lint:i18n —— 见派发消息与仓库脚本
```
