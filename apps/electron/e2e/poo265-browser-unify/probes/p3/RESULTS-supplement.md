# P3 补测结果（第四轮评审后）

- 日期：2026-12-04。环境同首轮：dev 工作树的 Electron 39.2.7（Chromium 142.0.7444.235），macOS 26.6，arm64。
- 脚本：`supplement.cjs`（同目录，一次性实验，不属于仓库）。原始输出：`output-supplement.log`。
- 起因：第四轮评审指出首轮 Plan 的改写有三处缺证据——`webRequest` 各类请求的形态、`will-frame-navigate` 的字段与 `preventDefault`、完整 CSP 下的实际行为；另有一处 iframe 内链接的去向。

## 实测事实

| 编号 | 问题 | 结果 | 证据 |
|---|---|---|---|
| S1 | 各类请求在 `webRequest.onBeforeRequest` 里的形态 | **主文档（`mainFrame`）与一级子框架（`subFrame`）**：`frame` 与 `referrer` 都为空。**子资源**（`xhr` 等）：`frame.url` 是请求所在 frame——本地文档内为该文档 URL，`srcdoc` 内为 `about:srcdoc`，`about:blank` 内报父文档 URL；`referrer` 恒空。**远程 iframe 里发起的请求**：`frame.url` 为 http；它再嵌的下一层子框架 `referrer` 为 http | observe 窗口的 6 条 `webRequest` |
| S2 | `will-frame-navigate` 的事件字段 | 第一个参数即事件对象：`url`、`isSameDocument`、`isMainFrame`、`processId`、`routingId`、`frame`（新框架，URL 为空）、`initiator`（发起框架的 URL）。首轮探针读的是第二个参数，所以日志是 `{}` | observe 窗口 2 条事件 |
| S2 | `preventDefault()` 能否拦远程子框架 | **能**。对 http 目标 `preventDefault` 后，本地 http 服务零命中，远程框架里没有页面；本地 `polo-file:` 子框架照常加载 | block-remote-frames 窗口 |
| S3 | 完整 CSP 下哪些被拦、哪些照常 | 被拦（页面记到 `securitypolicyviolation`，本地 http 服务零命中）：远程 `<script src>`（静态与动态插入）、远程图片、远程 iframe、`<object>`、`<embed>`、`fetch`、`XMLHttpRequest`、`navigator.sendBeacon`、表单提交。照常：本地 css / js / 图片、内联 `<script>` 与 `<style>`、本地 iframe、`srcdoc`、本地 `fetch` | full-csp 窗口 |
| S3 附注 | 表单提交被拦时 | 主窗口的 `loadURL` promise 以 `ERR_ABORTED` 拒绝（页面加载期间发起的导航被 CSP 取消）；实现时首载失败要按「webContents 仍在、导航被取消」处理，不能当成标签页死亡 | `S3 note` |
| S4 | 非 HTML 文档 | SVG 作为顶层文档加载时同样带 CSP，内联脚本的远程 `fetch` 被拦 | svg-document 窗口 |
| S5 | 本地 iframe 里点链接 | 点 http 链接：被父文档的 `frame-src polo-file:` 拦在原地，**`will-frame-navigate` 不触发**，该框架变成错误页（URL 显示为目标地址）。因此「子框架里的 http(s) 链接开新网页标签页」不能靠 `will-frame-navigate`，要用别的方式（见下） | links-in-local-frame 窗口 |

使用的完整 CSP：

```
default-src polo-file: data: blob:; script-src polo-file: 'unsafe-inline'; style-src polo-file: 'unsafe-inline'; img-src polo-file: data: blob:; font-src polo-file: data:; connect-src polo-file:; frame-src polo-file:; object-src 'none'; base-uri 'none'; form-action 'none'
```

## 对 Plan 的影响（已并入第五版决策 F）

1. **`webRequest` 过滤按 `resourceType` 分支**：`mainFrame` 不看 `frame` / `referrer`；一级 `subFrame` 交给 CSP 与 `will-frame-navigate`；子资源看 `frame.url`（放行 `polo-file:`、`about:srcdoc`、`about:blank`）与 `referrer`（非空且不是 `polo-file:` 才取消）。
2. **`will-frame-navigate` 作为第二道防线成立**：`initiator` 给出父框架，`preventDefault` 实测有效。
3. **CSP 用完整策略**，对所有文档类响应下发：只给 `frame-src` 挡不住远程 `<script src>`。
4. **链接去向统一靠「可信点击」**：文件标签页 session 的 preload 在隔离世界记录用户对 `<a>` 的可信点击（所有框架）并上报主进程；只有与两秒内点击匹配的 http(s) 导航才开新网页标签页，脚本发起的导航一律拦下。这样顶层与子框架里的 http 链接行为一致，也堵住「脚本把文件内容塞进网址借导航外传」。这一条是标准 Electron 能力，**未在探针里验证**，由 U8 单测覆盖。
5. 本地相对链接按 Spec D3 后半句：一律拦下并改调 `openFile` 开新文件标签页，文件标签页永不离开首文档。

## 更正首轮文档

- `RESULTS.md` F4 写「页面收到 `securitypolicyviolation`」不准确：首轮日志里 `csp: []`，拦截的证据是控制台的 CSP 报错与本地 http 服务零命中。补测里完整策略下事件有记录。
- `RESULTS.md` F3 写「`referrer`（子框架导航时给出父页面）」只在「远程 iframe 里再嵌的下一层」成立；一级子框架的 `referrer` 为空。

## 没有覆盖的

- 只在 macOS 上跑过；`webview-security.ts` 的守卫是按其现行逻辑模拟的。
- 无 handler 的 session 的权限与下载默认值未实测：按 Electron 文档，权限请求默认全部放行；Plan 因此要求文件标签页 session 显式装策略。
- 「可信点击」机制（preload + IPC）未在探针里验证。
