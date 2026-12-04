# P4 探针结果：文件标签页的「可信点击」机制

- 日期：2026-12-04。环境：dev 工作树的 Electron 39.2.7（Chromium 142.0.7444.235），macOS 26.6，arm64。
- 脚本：`main.cjs`（同目录，一次性实验，不属于仓库；运行时生成 `preload.cjs` 与 `site/` 夹具）。原始输出：`output.log`。
- 起因：第五轮评审指出第五版 Plan 的「可信点击」缺探针、决策表与回退，并给出改进设计（preload 在捕获阶段对可信点击 `preventDefault` 再上报；主进程按上报开标签页；导航处理器变成纯拒绝）。本探针按改进设计验证。

## 结论

机制成立，四项待验全部通过；不需要回退。

## 实测事实

| 编号 | 问题 | 结果 | 证据 |
|---|---|---|---|
| A | preload 能否进入子框架与 `srcdoc` | **能**。`sandbox: true` + `contextIsolation: true` + `nodeIntegrationInSubFrames: true` 下，主框架、本地 iframe、`srcdoc` 框架各上报一条 `p4-hello`，`senderFrame.url` 分别是文档 URL、iframe URL、`about:srcdoc` | `A preload frames` |
| A | 页面主世界是否多出全局 | **没有**。preload 不调用 `contextBridge.exposeInMainWorld`，`Object.keys(window)` 里没有 `p4` / `electron` / `ipc` / `require` / `node` 相关的键 | 同上 |
| B | 隔离世界的 `preventDefault()` 能否取消可信点击的锚点导航 | **能**。CDP 模拟的鼠标点击命中 `<a>`：preload 收到 `isTrusted: true` 的 `click`，`preventDefault` 后没有 `will-navigate`，页面停在原处 | `B` |
| C | 回车激活算不算可信点击 | **算**。聚焦 `<a>` 后按回车：`click` 事件 `isTrusted: true`，被取消，不导航 | `C Enter activation` |
| C | 脚本 `.click()` 算不算 | **不算**。`isTrusted: false`；导航照常发起，`will-frame-navigate` 与 `will-navigate` 都触发，纯拒绝处理器拦下，页面停在原处 | `C script .click()` |
| D | 子框架与 `srcdoc` 里的可信点击 | 与顶层一致：本地 iframe 里的远程链接与本地链接、`srcdoc` 里的远程链接，都上报 `trusted: true` 并被取消；没有任何导航事件；iframe 没有变成错误页，仍在原处 | `D` |
| E | 脚本对 `target=_blank` 锚点 `.click()`、脚本 `window.open(...)` | 都进了 `setWindowOpenHandler`，返回 `deny` 后没有新窗口；本地 http 服务零命中 | `E script target=_blank …` |
| E | 用户真实点击 `target=_blank` 链接 | preload 记录 `trusted: true` 并取消，没有弹窗（由主进程按记录开网页标签页） | `E trusted click on target=_blank` |
| E | meta refresh | 到 http：`will-frame-navigate` 触发（没有 `will-navigate`），拦下后页面停在原处；到 `polo-file:`：`will-frame-navigate` 与 `will-navigate` 都触发，拦下后页面停在原处 | `E meta refresh …` 两条 |
| F | 中键点击 | 上报 `auxclick`、`isTrusted: true`，被取消，不导航、不弹窗 | `F middle click` |

## 对 Plan 的影响（已并入第六版决策 F）

1. 可信点击按改进设计写：preload（`preload/browser-file-tab.ts`，隔离世界，`nodeIntegrationInSubFrames: true`）在捕获阶段对可信点击的 http(s) / `polo-file:` 锚点 `preventDefault()`，再经 IPC 上报（网址、时间、所在框架）；记录单次有效。主进程校验 `sender` 是已登记的文件标签页、`senderFrame` 属于它，http(s) 开新网页标签页，`polo-file:` 调 `openFile`。不依赖 IPC 与导航事件的先后。
2. 文件标签页的 `will-navigate` 与 `setWindowOpenHandler` 是纯拒绝；`will-frame-navigate` 只放行「已登记标签页、目标 `polo-file:` 且在该标签页子树内、发起框架为 `polo-file:` / `about:srcdoc` / `about:blank`」，其余拒绝——初始的本地 iframe 加载也走这个事件，不能一刀切拒绝。
3. 顶层、本地 iframe、`srcdoc` 三处的链接去向一致；iframe 不再因为点了外链变成错误页（第五版靠 CSP 拦在原地，会把 iframe 变成错误页）。
4. 弹窗路径不再有缺口：脚本 `window.open` 与脚本点击 `_blank` 都被纯拒绝；用户真实点击 `_blank` 走点击记录开网页标签页。
5. 中键与 ⌘点击走 `auxclick` / 带修饰键的 `click`，与普通点击同样处理（开新标签页并切过去）。

## 顺带得到的实现提示

- CDP 命令在页面提交之前发送不会返回（探针第一版因此挂住）：先 `loadURL` 再 `debugger.attach`。
- 主框架的脚本导航与 meta refresh 也会触发 `will-frame-navigate`（`isMainFrame: true`），且 http 的 meta refresh 只触发了它、没有触发 `will-navigate`——两个处理器都要拒绝才完整。

## 没有覆盖的

- 输入用 CDP 模拟（`Input.dispatchMouseEvent` / `dispatchKeyEvent`），与真实鼠标键盘的差别只在事件来源；`isTrusted` 语义相同。
- 没有测 ⌘点击本身，只测了中键。
- 只在 macOS 上跑过；`nodeIntegrationInSubFrames` 在类型声明里标为实验性，升级 Electron 时需要重跑本探针。
