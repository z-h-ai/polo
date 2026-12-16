# POO-398 U6 e2e 验收证据（EVIDENCE）

- 源树：`d258db4297ca8a398322975a67db457bf6c2cf71`（分支 POO-398/feature/left-sidebar-ux，基线 d258db429）
- 标准腿：13/13 PASS（连续两轮全绿；失败重试/诊断见 main.ts 对应场景）
- reduced-motion 腿：1/1 PASS（POO398_REDUCED_MOTION=1）
- 运行时间：标准 2026-12-16T06:48:31.242Z；reduced 2026-12-16T06:47:20.286Z（本机 macOS/arm64，Electron 39.2.7）
- 结论：**LSB-01..14 全部 PASS，0 FAIL**；运行过程中发现的全部缺陷均为 harness 自身（preload 通道缺口、broadcast API 误用、探针时序），未发现行为与 LSB 不符的产品缺陷，无需修复提交。

## 逐场景结论

| 场景 | 结论 | 断言 | 要点 |
|---|---|---|---|
| LSB-01 1280×800 默认布局为常驻列（右栏关；Q4-A） | PASS | 6/6 | 1280×800 干净档：默认常驻列 300px，对话 962px，主开关「打开分类导航」在列头首位（S1 因 POO-207 项目页签默认收起，列表列独立成立）。 |
| LSB-02 800×600 右栏关时列保持且对话 ≥360 | PASS | 4/4 | 800×600：列保持 300px，对话 482px ≥360，非紧凑带。 |
| LSB-05 分类导航栏分隔条拖过 140 实时收窄预览+松手折叠；会话列表分隔条同款 | PASS | 11/11 | S1 分隔条拖过 140：实时收窄 100px+半透明 0.5+collapse-preview 标记，松手折叠+恢复预拖宽 220（storage）；列表分隔条同款：预览 0.45 不覆写列宽，松手转浮层，恢复列落回 300。 |
| LSB-06 双击两条分隔条分别复位默认宽 220/300 | PASS | 5/5 | S1 拖宽 290→双击复位 220；列表拖宽 389→双击复位 300（storage 同步）。 |
| LSB-07 左缘把手常驻+悬停 300ms 开（120ms 不开）/离开 200ms 关+按钮悬停不预览 | PASS | 6/6 | 把手常驻（opacity=1）；连续采样：悬停开非瞬时（≥150ms，名义 300ms）、离开关非瞬时（≥150ms，名义 200ms）；对话头按钮悬停 700ms 浮层状态不变（悬停预览已删除）。 |
| LSB-10 浮层右缘拖动只调宽，不产生固定/恢复副作用 | PASS | 5/5 | 浮层右缘把手拖 +60px：宽 300→356 跟手、layoutMode 保持 collapsed、释放持久化 storage=356；拖回复原。 |
| LSB-08 ⌘B/⌘. 语义固定+七语言对仗文案+退役文案清零（含设置页文案来源） | PASS | 12/12 | ⌘. 列模式只翻 S1（列表不动）；⌘B 隐左区→浮层形态；⌘B 浮层模式开关浮层；状态对仗文案 S1 开=「收起分类导航」/关=「打开分类导航」；七语言 paired 键齐、navigator.pinColumn/restoreColumn 死键清零、「固定为列/展开并固定会话列表」语言包+关键组件（剥注释）零命中；设置页文案来源 definitions.ts ⌘B=Hide/Open Left Sidebar(mod+b)、⌘.=Hide/Open Category Navigation(mod+.)。 |
| LSB-13 与导航批次共存回归：⌘T/⌘1 现状行为不回归；主开关=最左可见列头部第一位（备注） | PASS | 3/3 | ⌘T 现状新建会话零错误零布局回归（navigatorShowsNewSession=no 备注：列表分组未实时含新会话，行为无回归）；⌘1 现状无绑定布局不变（备注：页签快捷键随导航批次落地，归该批所有）；主开关-列表列 lead=8px（规则 02 现状=列表头 leading 首位；顶栏回归后随该批对齐）。 |
| LSB-12 compact(<768) 布局与现状一致（回归保护） | PASS | 3/3 | 700×700：data-compact 在场、无左列、内容面正常（紧凑面承载）。 |
| LSB-09 存量 pinned 升级后形态按空间推导，无永久固定残留 | PASS | 7/7 | 预写 craft-session-list-layout-mode="pinned"：1000+文件预览右栏实测浮层（旧 pinned 会钉死常驻列）；变宽 1440 列自回；⌘B 写 collapsed、restore 写 auto，写入路径不再产生 pinned。 |
| LSB-03 右栏开+空间不足打开左栏：右栏收窄→折叠+toast，两列保持（含恢复共存） | PASS | 13/13 | 1200×760 + AREA 右栏（生产推导纯函数对照 mustCollapse=true）：右栏 573→510→(打开 S1)240 收窄→折叠零宽+精确 toast，S1(220)+列表(300) 两列保持；变宽 1440 后头部入口重开→三态共存不回折。 |
| LSB-11 右栏开着时不存在「点击后无恢复按钮」状态（corner-sheet B/G 回归） | PASS | 8/8 | 折叠后/⌘B 后/恢复后主开关（或对话头恢复按钮）始终可见可点：S1 关→开来回、overlay 形态恢复按钮点后落列——无「点击后无恢复按钮」死态（corner-sheet B/G）。 |
| LSB-04 持续变窄降级顺序：右栏收窄→分类导航收起→列表转浮层，主开关全程可见可点 | PASS | 12/12 | 文件预览右栏（不可折叠）1440→1250→1000：右栏收窄→S1 收（让位带主开关禁用=终审 P3② 有意设计，标签取推导态「打开分类导航」）→1000 实测右栏 240 地板+列表转浮层（默认闭合）→对话头「打开左侧栏」召出成功；无折叠 toast（不可折叠 pane 不武装折叠步）。 |
| LSB-14 prefers-reduced-motion 下折叠/浮层/收窄动效走 reduced 路径 | PASS | 6/6 | reduced-motion 腿（force-prefers-reduced-motion）：matchMedia reduce=true；把手 inline transition 为空（reduceMotion 分支）；⌘B 开/关浮层 1.2s 内落位；⌘. restore 路径正常。 |

## 截图（screenshots/）

- LSB-01: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-01-default-1280.png`
- LSB-02: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-02-800x600-column.png`
- LSB-03: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-03-fold-toast-1200.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-03-coexist-1440.png`
- LSB-04: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-04-1250-s1-yielded.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-04-1000-list-overlay.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-04-overlay-summoned.png`
- LSB-05: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-05-s1-drag-preview.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-05-s1-collapsed.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-05-list-drag-preview.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-05-list-collapsed-overlay.png`
- LSB-06: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-06-after-doubleclick-resets.png`
- LSB-07: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-07-hover-open.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-07-closed-after-button-hover.png`
- LSB-08: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-08-mod-b-hidden.png`
- LSB-09: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-09-pinned-floats-1000.png`, `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-09-restored-auto-1440.png`
- LSB-10: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-10-overlay-widened.png`
- LSB-11: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-11-restore-1440.png`
- LSB-12: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-12-compact-700.png`
- LSB-13: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-13-nav-keys.png`
- LSB-14: `/tmp/poo398-left-sidebar/evidence/screenshots/lsb-14-reduced-motion.png`

## 与 Plan 的偏离（harness 判断，记录不修）

1. LSB-03 的「1044–1123 S1+列表+右栏共存带」：按生产推导（right-pane-layout.ts），S1+列表两列同时在列时让位折叠带为 W<1350（S1 226+列表 306+chrome 18），无三实体（两列+可折叠右栏）共存带；S1+浮层列表+右栏的共存下界恰为 1044（240+560+226+18）。harness 以生产纯函数 `resolveSessionListSpace` 对照实测：折叠带断言（1200）+ 宽变 1440 后头部入口重开的共存断言（右栏 524+S1+列表稳定无回折）。若验收人对带宽口径另有定案，需产品侧裁决。
2. LSB-04「全程主开关可见可点」：让位带内 S1 恢复请求被有意禁用（终审 P3②：推导不承载 S1 列，点击不可能落列；标签取推导态）。harness 断言为「可见 + (可点 或 让位带禁用签名)」；可点性由对话头恢复按钮（可成功的 ask）继续证明。
3. LSB-08 设置页快捷键面未在 harness 挂载（TabShell 全局面 + fixture `onOpenKeyboardShortcuts` no-op）；断言打在其渲染的同一来源（七语言键 + actions/definitions.ts 标签/热键）。
4. LSB-13 按任务口径验证现状：⌘1–9/⌘W 页签快捷键与顶栏回归随导航批次落地，本卡不实现；harness 记录 ⌘1 无绑定、⌘T 现状不回归、主开关=最左可见列头部首位（lead=8px）。

## harness 修复记录（分诊：全部属 harness 自身，非产品缺陷）

- preload 缺通道（poo221 表落后当前树）：补 POO-385/POO-261/POO-368 族事件与方法、`ppromptList` 契约空值——缺 `onPcUploadProgress` 曾致挂载崩溃。
- fixture browserArea broadcast 误用 `BrowserWindow.getAllWebContents`（应为 `webContents.getAllWebContents()`）——曾致折叠 IPC 应答被拒：无 toast、镜像不更新（LSB-03 假红）。
- 探针修正：S1 预览标记在内层 focus-zone div；折叠视觉=零宽不卸载；悬停开/关改连续采样计时。
- LSB-05/LSB-10 偶发 mousedown 未命中分隔条/把手 → 带状态转储的单次重试。

## 复核方式

```bash
cd apps/electron/e2e/poo398-left-sidebar
node run.mjs                          # 标准腿 LSB-01..13
POO398_REDUCED_MOTION=1 node run.mjs  # LSB-14
```
逐断言明细见 `/tmp/poo398-left-sidebar/evidence/summary-standard.json`（标准腿）与
`summary-reduced-motion.json`（LSB-14 腿）；类型检查
`cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo398-left-sidebar/tsconfig.harness.json`。
运行方式见同目录 README。

## 重排树复跑（导航批次合入后，2026-12-16）

v0.72.0 发布分支（release/pre-v0.72.0）在 POO-392/393 页签导航批次（v0.71.0）合入后的重排树上全套重跑：**标准腿 LSB-01..13 两轮 13/13 全 PASS、reduced-motion 腿 LSB-14 1/1 PASS（共 14/14），0 FAIL**。

harness 自身适配（非产品缺陷，沿此前「harness 修复记录」同类分诊）：
- preload 缺导航批次新增的 `onMenuCloseTab` 订阅（TabShell 进入模块图即订阅），补齐后 host 才能挂载。
- dev 侧 POO-393 hover 预览（ChatPage toggle 悬停 ~300ms 召出浮层）按合并策略保留，规则 03「按钮悬停无预览」断言退役，改为验证预览回路：悬停召出 + 离开收回。
- LSB-13 的 ⌘1 断言按其原备注落定：⌘1 语义归导航批次（页签切换/回起点），本卡只断言零错误 + 主开关共存；「主开关=最左可见列头部第一位」检查在真实顶栏下通过（switchX-navigatorX=0）。
- LSB-12 因 ⌘1 会切离会话面，前置 ⌘T 回对话面再缩窗验证 compact（3/3 PASS）。
- 场景间指针归位（parkPointer）与浮层「状态 open 且视觉滑入」前提（rect.x>-10），消除预览回路与 ⌘B 开关态的竞态。
