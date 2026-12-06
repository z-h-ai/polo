# P2 探针结果：快捷键机制（2026-12-04）

真实 Electron 39.2.7 / macOS，脚本 `shortcut.cjs`（合成按键 `webContents.sendInputEvent`，每项 5 轮）、`shortcut-os.cjs` + `os-driver.mjs`（真实 ⌘W，经 System Events）。日志 `output.log`、`output-os.log`、`driver.log`。

## 结果（事实）

| 判据 | 结果 | 证据 |
|---|---|---|
| c1 DOM 焦点在输入框 / 标签行元素时，承载窗口 webContents 的 `before-input-event` 触发 | **成立** | 5/5 轮，`input-focus` 与 `tab-focus` 两种焦点下都触发；payload：`{ type:'keyDown', key:'w', code:'KeyW', meta:true, control:false, shift:false, alt:false, isAutoRepeat:false, isComposing:false, location:0, modifiers:['meta'] }` |
| c2 `preventDefault` 后 `role:'close'` 不生效 | **成立（按 Electron 源码）**，合成按键无法直接触发菜单 | `shortcut.cjs`：不带监听时合成 ⌘W 也 0 次触发 `role:'close'`（合成事件没有 NSEvent）；真实按键：`osascript` 被 TCC 拒绝（「不允许发送按键」），未能实测。源码 v39.2.7 `electron_api_web_contents.cc` `PreHandleKeyboardEvent`：对 `kRawKeyDown`/`kKeyUp` 先发 `before-input-event`，`prevent_default` 为真即返回 `HANDLED`——事件不再转给渲染进程，也不会走到 `PlatformHandleKeyboardEvent`（mac 版在 `electron_api_web_contents_mac.mm:38-70` 里 `[[NSApp mainMenu] performKeyEquivalent:]`）。见下节 |
| c3 BrowserView（挂主窗口）内同样成立 | **成立** | `before-input-event` 落在 BrowserView 自己的 webContents（`viewBefore` 每轮 1），**主窗口 webContents 一次都不触发**（`hostBefore` 0）；`preventDefault` 后页面 DOM 没有第二次 keydown |
| c4 guest（`<webview>`）与画布载体内 guest 的 ⌘W 被拦 | **成立** | 两处都是 guest 自己的 webContents 收到 `before-input-event`（`guestBefore` 每轮 1），宿主 0 次；`preventDefault` 后 DOM 无第二次 keydown。嵌套 guest（载体 BrowserView → `<webview>`）按 `webContents.getAllWebContents()` 的 type `webview` 可取到 |
| 独立窗口 | 其 webContents 自己收到 `before-input-event` | 5/5 |

附带事实：
- CDP `Input.dispatchKeyEvent`（生产 `browser-cdp.ts` 的打字路径 `{type:'keyDown', text}`）在**显示且有焦点**的窗口里 5 种写法都能到达 DOM（`a_keyDown_text` → keydown/keypress/input 齐全）；`Input.insertText` 只触发 input。P1 里「原生点击之后再发 CDP 按键不到达」的现象这里没复现（本探针没有先点）——E2E 若遇「点完打不进字」先怀疑这一条。
- `type:'keyDown'` 的合成事件在 `before-input-event` 里就是 `type:'keyDown'`（Electron 把 `kRawKeyDown` 报成 `keyDown`，源码注释写明是为向后兼容）；`matchBrowserAreaShortcut` 只认 `keyDown` 即可，与 `matchWebviewMenuShortcut` 一致。

## 源码依据（Electron v39.2.7）

- `shell/browser/api/electron_api_web_contents.cc` `WebContents::PreHandleKeyboardEvent`：`kRawKeyDown` / `kKeyUp` → `Emit("before-input-event")` → `prevent_default` 则 `return HANDLED`。这是在事件转给渲染进程**之前**的浏览器侧前置过滤。
- 同文件 `HandleKeyboardEvent`：`kWebView` 类型把未处理按键交回 embedder（所以 guest 的按键最后会到宿主窗口 → 菜单），其余交 `PlatformHandleKeyboardEvent`；非 mac 版先查 `ShouldIgnoreMenuShortcuts()` 再交 `NativeWindow::HandleKeyboardEvent`；mac 版在 `electron_api_web_contents_mac.mm:38-70`：`skip_if_unhandled` 或 `kChar` 直接返回，系统快捷键（带 Fn）已由 Chromium 送过菜单，其余 `[[NSApp mainMenu] performKeyEquivalent:ns_event]`。
- 结论：只要 `before-input-event`（keyDown）里 `preventDefault()`，页面与菜单快捷键都不会再看到这次按键，三个平台同一逻辑。

## 落到 U7（实现决定）

- **决策 J 照写**，不需要回退方案：`menu.ts:159` 的 `role:'close'` 保留；`before-input-event` 监听来源 = 区域拥有的全部 webContents（每个标签页的 `pageView.webContents`、助手浮层视图、画布载体及其 `<webview>` guest——只对「宿主是已登记的画布载体」的 guest 生效、独立窗口的 webContents、承载主窗口的 webContents 仅在渲染端上报「焦点在区域」时处理）。
- 匹配函数只认 `input.type === 'keyDown'`；macOS 用 `input.meta`、Windows/Linux 用 `input.control`（与 `matchWebviewMenuShortcut` 同口径）。
- 真实 ⌘W 的手工冒烟项（macOS 补一条）：焦点在区域内 → 关当前标签页、主窗口不关；焦点回到对话 → 关窗口；画布标签页的 guest 内 → 关当前标签页。

## 未能实测

- 真实按键下 `role:'close'` 与 `before-input-event` 的先后（TCC 拒绝 `osascript` 发键）。按源码与 `electron.d.ts` 的说明成立；E2E 用 CDP 按键只能覆盖 `before-input-event` 路径，菜单路径留手工冒烟。
- Windows / Linux 的 Ctrl+W（同一监听，逻辑同源码）。
