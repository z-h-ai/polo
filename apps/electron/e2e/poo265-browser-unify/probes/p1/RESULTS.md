# P1 探针结果：区域标签页的停放方式（2026-12-04）

真实 Electron 39.2.7 / Chromium 142.0.7444.235（`dev` 的 `node_modules/electron`），硬件加速开启（与生产一致）。脚本 `parking.cjs`（每种配置单独一个进程；`summarize.cjs` 汇总），各 20 轮，日志 `output-<配置>.log`。`main-combined.cjs` 是第一版单进程脚本，在 D1 建立时 SIGSEGV，留作对照。

## 对照表（20 轮）

| 配置 | visibilityState | 导航 / 执行 JS / 可访问性快照 | 原生点击（`sendInputEvent`） | `capturePage` 非空（最多 3 次） | 标注截图（覆盖层已画） | rAF（500ms） | 定时器（500ms） |
|---|---|---|---|---|---|---|---|
| V 屏幕上显示的窗口（对照） | visible | 20 / 20 / 20 | 20/20 | 20/20，第 1 次即成 | 20/20，1 次 | 30 | 5 |
| H 隐藏窗口（`show:false`） | hidden | 20 / 20 / 20 | **0/20** | 19/20（1 轮 3 次都空） | 20/20，1 次 | **0** | 0–1 |
| O 屏幕外显示的窗口（`showInactive()`，x/y=-20000） | **visible** | 20 / 20 / 20 | **20/20** | 20/20，第 1 次即成 | 20/20，1 次 | 30 | 5 |
| D0 detached（不挂任何窗口） | hidden | 20 / 20 / 20 | **0/20** | **0/20**（全是 0×0） | 19/20 | 0 | 0–1 |
| D1 detached + `Emulation.setDeviceMetricsOverride(900×700)`（首载后设置） | hidden | 20 / 20 / 20 | **0/20** | **1/20** | 20/20 | 0 | 0–1 |
| D1s detached + Emulation（视图从未导航时立即设置） | — | **SIGSEGV**，命令不返回 | | | | | |
| Hfe 隐藏窗口 + `Emulation.setFocusEmulationEnabled(true)` | — | **首次 `loadURL` 挂死**（240 秒看门狗），随后「target closed」 | | | | | |

其余：network-idle（等 `fetch('/slow?d=1200')` 结束）各配置 20/20，约 520ms；CDP `Page.captureScreenshot` 在 detached 上要么超时（10 秒）要么 900×700，不可靠；Emulation 视口改 480×320 后 `innerWidth/Height` 各配置都正确（detached 也能改），截图为 960×640（DPR 2）。

## 结论（事实）

1. **detached 视图不能作为停放方式**：`capturePage` 0/20（加 Emulation 也只有 1/20），注入的点击/按键全部丢失（连 `mousedown` 都没有）。按 Plan「Order of work」P1 的决策表（detached 全部不劣于隐藏窗口才用 detached），**sink = 停车窗口**。
2. **隐藏窗口也不接收注入输入**：原生点击与 CDP 按键都不到达页面，rAF 暂停、定时器节流到约 1 次/秒。这是今天「隐藏/切会话后的实例」的既有行为。
3. **屏幕外显示的窗口**（`showInactive()`，坐标放在所有显示器之外）是唯一同时满足截图与输入的配置：页面 `visible`、原生点击 20/20、截图 20/20、rAF 正常。代价：停放中的标签页按 60fps 渲染（rAF 在跑）。
4. 两条禁区：对「从未导航过的 detached 视图」立即调用 `Emulation.setDeviceMetricsOverride` → SIGSEGV；对隐藏页调用 `Emulation.setFocusEmulationEnabled` → 首载挂死。
5. 标注截图在 H / O 都是一次成功（用 `capturePage(undefined, { stayHidden: true, stayAwake: true })`，注入覆盖层后 150ms）；detached 上要靠 DOM 变更逼出一帧，不可靠。

## 落到 U1a（实现决定）

- `setTabSink` 的默认值 = `'parking-window'`。停车窗口在 **macOS 上 `showInactive()` 并放到屏幕外**（x/y = -20000，尺寸 = 标签页最近的嵌入尺寸）；**Windows / Linux 默认隐藏**（未实测；Windows 的遮挡追踪可能把屏幕外窗口当成被遮挡，部分 Linux 窗口管理器会把窗口位置钳回屏幕内），一处常量可切换，U6 / U7 的手工冒烟清单各加一项「停放中的标签页能被助手截图与点击」。
- 停放标签页改尺寸用停车窗口上的 `view.setBounds`，**不用 Emulation**（避开第 4 条）。
- `'detached'` 保留为 `setTabSink` 的合法值（单测替身与兜底），注释写明它不能截图、不接收输入。
- 停车窗口的 `focus` 事件：立即把焦点还给所属主窗口（Cmd+` 等系统行为落到屏幕外窗口时的兜底）；`show: false` 创建、`showInactive()` 显示，从不 `show()` / `focus()`。Plan 决策 A 的退出规则（无停放标签页即销毁；最后一个主窗口关闭时销毁并转 detached；主窗口全部关闭后不再创建）照写。
- 本机窗口菜单由 `WINDOW_MENU.items` + `role:'front'` 构成（`menu.ts:212-222`），没有 `role:'windowMenu'`，停车窗口不会出现在菜单里；仍须按决策 G 经 `registerAuxWindow` 排除在 `getWindowByWorkspace` 之外（U6）。

## 推断（未实测）

- Windows 上屏幕外窗口大概率被 Chromium 的遮挡追踪判为被遮挡 → 行为退回「隐藏窗口」（能截图、不接收输入）。
- 停放标签页 60fps 渲染的 CPU/GPU 开销与动画页面数量成正比；可后续用「助手操作时才唤醒」的方式优化，另立卡。
