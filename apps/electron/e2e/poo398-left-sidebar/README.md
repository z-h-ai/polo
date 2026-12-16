# poo398-left-sidebar — POO-398 U6 e2e 验收 harness

POO-398（左侧栏交互优化：开关语义与文案、空间让位规则、悬停带、分隔条手势）的
U6 e2e 验收 harness。结构复制自 `e2e/poo221-chat-layout/`（build.mjs / run.mjs /
main.ts / preload.ts / fixture-data.ts + pages/host），真实 Electron 无框窗口 +
真实输入驱动：

- **窗口宽度跨阈值**：`win.setContentSize` 驱动 1280→1200→1250→1000→1440 等
  让位链阈值穿越（规则 04/06），视口探针等待 `innerWidth` 落定。
- **真实点击/拖拽**：`sendInputEvent` mouseDown/mouseMove/mouseUp 拖两条左侧
  分隔条与浮层右缘把手（规则 05/07/10），双击复位（LSB-06），左缘悬停带
  300ms/200ms 计时（LSB-07）。
- **真实键盘**：⌘B / ⌘. / ⌘T / ⌘1 走输入管线（规则 08 / LSB-13）。
- **fixture 隔离**：poo221 惯例——pc/pm/stub IPC fixture + 编程式 browserArea
  fixture（`__poo398ArmArea` 武装后 `browserArea.list` 播种一条会话 AREA，
  LSB-03 的可折叠右栏前提；解除武装 + 文件预览夹具驱动 LSB-04 的不可折叠链）。
- **存量迁移**：`?seedLayout=pinned` 在 React 首帧前预写
  `craft-session-list-layout-mode='"pinned"'`（LSB-09）。

## 运行

```bash
# 前置：repo 依赖已装（electron 在 node_modules/.bin）；packages/shared、
# pi-agent-server 已构建（host 页构建走 vite + 源码 alias）。
cd apps/electron/e2e/poo398-left-sidebar

# 标准（LSB-01..13），bun 或 node 均可：
bun run.mjs        # = node run.mjs

# LSB-14 reduced-motion 独立腿：
POO398_REDUCED_MOTION=1 bun run.mjs
```

- 退出码 0 = 全部已评估场景通过；1 = 有失败（summary 里逐条列出）。
- 证据：`$POO398_EVIDENCE_DIR`（默认 `/tmp/poo398-left-sidebar/evidence`）——
  `summary.json`（逐场景 checks）、`runtime.json`、`screenshots/*.png`。
  reduced 腿额外写 `summary-reduced-motion.json` / `runtime-reduced-motion.json`。
- 调试过滤：无（场景顺序即固定流程，形态流转互为前提；改动场景时注意
  LSB-05→06→07→10→08→13→12 的浮层/列形态接力）。
- 每次运行独立 profile（`userData` 按 pid 隔离，退出即删），localStorage 不跨
  运行泄漏；页与页之间 `loadPage` 预清 storage（`?seedLayout=` 种子由页面自己在
  挂载前写入，不受预清影响）。

## 场景 → 断言对照

| 场景 | 窗口/前提 | 核心断言 |
|---|---|---|
| LSB-01 | 1280×800 干净档 | 默认常驻列、浮层不激活、对话 ≥360、主开关在位 |
| LSB-02 | 800×600 | 列保持、对话 ≥360、非紧凑 |
| LSB-03 | 1280→1200→1440，AREA 右栏 | 右栏收窄→打开左栏→折叠+toast（精确文案）+两列保持；变宽后头部入口重开→三态共存不回折 |
| LSB-04 | 1440→1250→1000，文件预览右栏 | 收窄→S1 收→列表浮层→浮层召出，主开关全程可见可点、240 地板实测 |
| LSB-05 | S1+列表列 | 两条分隔条拖过 140：实时收窄+半透明预览、松手折叠+预拖宽恢复 |
| LSB-06 | S1+列表列 | 双击分隔条复位 220/300 |
| LSB-07 | 浮层形态 | 把手常驻、300ms 开（120ms 不开）/200ms 关、按钮悬停无预览 |
| LSB-08 | 列+浮层两形态 | ⌘B/⌘. 语义固定、状态对仗文案、七语言键、退役文案/死键清零、设置页文案来源（definitions） |
| LSB-09 | `?seedLayout=pinned` + 文件预览右栏 | 1000 空间推导为浮层（旧 pinned 会钉列）、变宽列回、写入只产生 auto/collapsed |
| LSB-10 | 浮层开 | 右缘拖动只调宽、layoutMode 不变、释放持久化 |
| LSB-11 | LSB-03 同窗口 | 折叠/恢复/⌘B 后主开关（或对话头恢复按钮）始终可见可点，无「点击后无恢复」死态 |
| LSB-12 | 700×700 | data-compact 现状回归保护 |
| LSB-13 | 干净档 | ⌘T 现状新建会话不回归、⌘1 现状无绑定（备注：导航批次合入后归该批）、主开关=最左可见列头部首位 |
| LSB-14 | `POO398_REDUCED_MOTION=1` 腿 | matchMedia reduce 生效、把手无 inline transition、浮层开合即时落位 |

## 已知边界

- poo221/poo268 旧 harness 对 ⌘B 对称语义与 pin 语义的假设已过期——不在本卡
  范围内，未改动它们。
- LSB-08 的设置页快捷键面本身不在 harness 挂载树（TabShell 全局面 +
  `onOpenKeyboardShortcuts` fixture no-op）；断言打在它渲染的同一来源上
  （七语言 `menu.toggleSidebar` 等 + `actions/definitions.ts` 的
  `view.toggleSidebar`/`view.toggleSessionList` 标签与热键）。
- LSB-13 按任务口径验证「现状不回归」：⌘1–9/⌘W 页签快捷键随导航批次
  （顶栏回归）才落地，本卡不实现、只记录现状。
