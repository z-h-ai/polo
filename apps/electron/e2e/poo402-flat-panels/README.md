# poo402-flat-panels — POO-402 U5 e2e 验收 harness

POO-402（输入框「+」「$」「/」三面板换扁平面板：components/ui/flat-panel.tsx 的
FlatPanel/FlatSection/FlatRow/FlatFooter/useFlatPanelKeyboard）的 U5 e2e 验收
harness。结构复制自 `e2e/poo398-left-sidebar/`（build.mjs / run.mjs / main.ts /
preload.ts / fixture-data.ts + pages/host）：真实 Electron 无框窗口挂生产
TabShell + AppShell（经生产 atoms 播种项目会话），真实输入驱动：

- **真实键入**：`document.execCommand('insertText')` 走真实编辑管线（→ React
  onInput → `$`/`/` 触发与筛选；poo196/poo261 同款）。逐字符 stepwise 键入
  模拟连续输入流。
- **真实按键/点击/悬停**：`sendInputEvent` keyDown/keyUp（方向键 accelerator
  词表是 `Down`/`Up`）、mouseDown/mouseUp/mouseMove 于目标 rect 中心。
- **可编程目录夹具**：`pskillListCallable` / `ppromptList` 按数据集应答
  （default / many / noprompts / noskills；fail 档双 reject）。数据集在每次
  `loadPage` 前由编排侧切换——目录 atoms 的挂载/picker-open 重取在 R5 的 30s
  成功节流之外，页面重载即拿到新数据集（`summary.json.directoryCalls` 留
  调用日志）。
- **窗口尺寸跨阈值**：`setContentSize` 驱动 1280×800 → 800×600（最小窗口，
  FLAT-13）→ 700×700（紧凑门 <768，FLAT-14）。
- **生产推导对照**：期望列表高按 flat-panel.tsx 的常量与 `flatListMaxHeight`
  公式在编排侧复算（主进程无 window，`flatDrawerListMaxHeight` 直接调用），
  宽度带数学不靠手抄。

## 运行

```bash
# 前置：repo 依赖已装（electron 在 node_modules）；packages/shared 等已构建。
cd apps/electron/e2e/poo402-flat-panels

node run.mjs                          # 全部 11 场景 FLAT-01..07/12/13/14/15
POO402_ONLY=FLAT-13 node run.mjs      # 单场景诊断腿（其余场景记 notRun）
POO402_EVIDENCE_DIR=/tmp/x node run.mjs
POO402_START_W=1280 POO402_START_H=800 node run.mjs   # 初始窗口 content size
```

- 退出码 0 = 全部已评估场景通过；1 = 有失败（summary.json 逐条列出）。
- 证据：`$POO402_EVIDENCE_DIR`（默认 `~/reports/2026-12-16-plus-flat-panel/e2e/`）
  ——`summary.json`（逐场景 checks + 目录 RPC 调用日志）、`runtime.json`、
  `screenshots/*.png`。
- 隔离：每次运行独立 userData profile（按 pid，退出即删）；host 页只读 fixture
  electronAPI，不触网、不打印凭证。
- harness 的 TS 不参与 apps/electron 主 typecheck；单独检查：
  `cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo402-flat-panels/tsconfig.harness.json`。

## 场景 → 断言对照

| 场景 | 窗口/数据集 | 核心断言 |
|---|---|---|
| FLAT-01 | 1280×800 default | 「+」等宽（≤8px）/贴沿（4px）/左对齐；添加→技能→常用提示词三组平铺；点技能插 `[skill:slug]` 徽标+关面板；空间技能「空间」标签 |
| FLAT-02 | 同上 | 条目单行 h-8（2rem@15px 根字号）、悬停 title「名称 — 描述」、无搜索/页签/二级层、底部提示行「@ 项目文件 · / 模式与提示词 · $ 技能」、悬停高亮同键盘索引 |
| FLAT-03 | noprompts → noskills → fail | 空组只剩尾行；新建尾行开提示词创建编辑器；fail 失败行+重试，恢复夹具后重试列表恢复 |
| FLAT-04 | 1280×800 many | 10 技能+8 提示词全量无「还有 N」；440 内部滚动；↑↓ 走到末条+Enter 选中 |
| FLAT-05 | 1280×800 default | `$` 等宽贴沿、单组、无页签/搜索/只读行；`sjzl` 拼音首字母收窄、尾行+提示收起；回车换徽标无残留 |
| FLAT-06 | 1280×800 default | 空 `/` 五组在列、技能全量；`/sjzl` 各组一起筛、匹配技能在列、提示行收起 |
| FLAT-07 | 1280×800 default | `/sjzl`+Enter 换徽标无 `/` 残留；选提示词正文开头插 `/名称 ` |
| FLAT-12 | 1280×800 default | 3+ 行草稿后 `$`/`/`：面板整体在输入框上方（贴沿）、顶端不出窗、不探出输入框右缘 |
| FLAT-13 | 800×600 many | 三面板顶端不出窗、列表按剩余高度收紧（扣提示行，生产推导对照）、仍可滚动与选中 |
| FLAT-14 | 700×700 default | 紧凑抽屉同一分组单视图、无三层钻返、列表高 ≤ flatDrawerListMaxHeight(700)、可选技能与提示词 |
| FLAT-15 | default+fail | 三面板 ↑↓ 跨组、fail 档跳过不可选行、Enter 选中、Esc 先关面板不误伤输入；非项目对照由既有单测覆盖（见 EVIDENCE.md） |

## 已知边界

- 非项目输入面（非项目「+」只有添加组、`$` 不弹）不在 harness 内：host 内容面
  驻项目页签，运行时会话切换不换装 composer。覆盖清单见 EVIDENCE.md「非项目
  部分」节。
- URL 图标夹具地址不可达（harness 无网络）：`<img>` 元素在场、渲染为空；emoji
  图标渲染正常。
- 条目行名义 32px 在本应用根字号（15px）下实测 30px（h-8=2rem）——断言打在
  等高单行 + 2rem token 上。
