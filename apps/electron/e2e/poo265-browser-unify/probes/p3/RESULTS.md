# P3 探针结果：`polo-file:` 协议隔离与入参

- 日期：2026-12-04。运行环境：dev 工作树自带的 Electron 39.2.7（Chromium 142.0.7444.235），macOS 26.6，arm64。
- 脚本：`main.cjs`（同目录，一次性实验，不属于仓库）。运行方式：`cd <dev 工作树> && node_modules/.bin/electron <本目录>/main.cjs`。原始输出：`output.log`。
- 性质：只读实验，不改仓库任何文件。对应 POO-265 Plan 决策 F 的 P3 决策表与 Order of work 的 P3 行。
- 第四轮评审后的补测与对本文件的两处更正见 `RESULTS-supplement.md`。

## 结论

落在决策表「**无发起方字段，隔离成立**」一行：U8 不阻塞，但决策 F 要按下面的实测改写——**CSP 头是安全必需项**，**全局 `will-navigate` 守卫必须对文件标签页开口**，**「子资源限该标签页目录子树」要在 `webRequest` 层强制**。

## 实测事实

| 编号 | 问题 | 结果 | 证据 |
|---|---|---|---|
| F1 | 只装在一个 session 上的 handler，别的 session 能否访问 | **不能**。默认 session 与另一个分区里：`polo-file://` 顶层加载失败（`ERR_FAILED (-2)`），handler 一次都没被调用，页面 `fetch` 报「Cross origin requests are only supported for protocol schemes…」 | T1/T2：`handlerCalls: 0` |
| F2 | handler 收到的 request 有没有发起方字段 | **没有**。入参是 DOM `Request`：`referrer` 恒为空、`destination` 恒为空、`mode` 恒为 `cors`；没有 `webContentsId`、`frame`、`initiator`；请求头只有 `accept`、`user-agent`、`upgrade-insecure-requests`，没有 `Origin`、`Referer`、`Sec-Fetch-*`。主文档、子资源、子框架、`fetch` 全部一样 | T3 `request-shape` |
| F3 | `session.webRequest.onBeforeRequest` 能否补上发起方 | **能**。每条 `polo-file:` 请求都带 `webContentsId`、`resourceType`（`mainFrame` / `subFrame` / `stylesheet` / `script` / `image` / `xhr`）、`frame`（子资源请求给出所在 frame 的 URL；框架导航时为空）、`referrer`（只在远程 iframe 里再嵌的下一层子框架导航时给出父页面；一级子框架为空，详见补测 S1）；`cancel: true` 生效（`fetch` 变成「Failed to fetch」） | T8、T9 |
| F4 | HTML 响应带 `Content-Security-Policy: frame-src polo-file:` 能否拦住远程子框架 | **能**。带头的文档：远程 iframe 一次都没被请求（本地 http 服务零命中），控制台有「Framing … violates … The request has been blocked」（首轮夹具没有记到 `securitypolicyviolation` 事件；完整策略下事件有记录，见补测 S3）；`polo-file:` 子框架与 `srcdoc` 子框架照常加载 | T4、T8（csp 窗口）、T11 |
| F5 | 不带 CSP 头时，本地文档嵌入的远程 iframe 能否读本地文件 | **能**。远程页面的 `fetch('polo-file://…/data.json')` 读到了文件内容，并尝试再嵌一个 `polo-file:` 子框架 | T11（plain）：`fetch=ok:{"hello":"world"}` |
| F6 | 同一 session 顶层加载的 http 页面能否读 `polo-file:` 资源 | **能**（同 F5）；`polo-file:` iframe 跨源不可读，但 `fetch` 可读。`corsEnabled: false` 没有挡住 | T6 |
| F7 | 文件标签页内点链接（跳到另一个本地 HTML）是否触发 `will-navigate` | **触发**。按 `webview-security.ts:701-743` 现行规则（只放行 http/https）模拟：被 `preventDefault`，页面停在原处；不拦时正常跳转 | T5 |
| F8 | 从本地文档点到 http(s) 链接，能否拦截并改走新标签页 | **能**。`will-navigate` 收到 http URL，`preventDefault` 后文件标签页不离开 `polo-file:` | T10 |
| F9 | 从 http 页面发起的 `polo-file:` 顶层导航能否拦截 | **能** | T6（`will-navigate` 后 `finalUrl` 不变） |
| F10 | URL 形状与归一化 | 路径里的 `..` 在请求到达 handler 之前就被归一化；`%2F` 编码的斜杠会原样保留在 `request.url` 里；百分号编码的空格正常。按段解码后 `sub%2F..%2Fdata.json` 解析到子树内（200）；`site%2F..%2Fsecret.txt` 字面在子树内但文件不存在（404，无泄漏）；越界路径 403 | T7 |
| F11 | 同源能力 | 同源 `fetch` 成功；`polo-file:` 子框架与父页面同源（DOM 可读）；css / js / 图片正常加载 | T3 |

## 对 Plan 的影响（首轮结论；第四版据此改写，第五版又按补测修订——以 `RESULTS-supplement.md` 为准）

1. handler 没有发起方，所以「每个请求按 realpath 落在已登记子树内才放行」仍是最后一道防线，但**按标签页限定子树**要在文件标签页 session 的 `webRequest.onBeforeRequest` 上做：`webContentsId` 必须是已登记的文件标签页，realpath 必须在该标签页登记的子树内；`frame.url` / `referrer` 不是 `polo-file:` 的请求一律取消。
2. **远程文档不得进入该 session**（F5、F6）：
   - 文件标签页的 `will-navigate`：`polo-file:` 且在该标签页子树内 → 放行；http(s) → 拦下并作为新网页标签页打开（与 Spec D3「页面内链接：http(s) → 新标签页」一致）；其余 → 拦下。
   - HTML 响应一律带 `Content-Security-Policy: frame-src polo-file:`（F4）；`will-frame-navigate` 再拦一层非 `polo-file:` 子框架。
   - `setWindowOpenHandler` 拒绝，http(s) 交给网页标签页。
3. **全局守卫要开口**（F7）：`webview-security.ts` 的通用 `will-navigate` 对「文件标签页 session 的 webContents」直接返回，交给上面的专用规则；其余 webContents 不变。Plan 文件表里该文件由「不改守卫；仅核验」改为「改：对文件标签页 session 的 webContents 跳过通用规则」。
4. realpath 规则写法：先确认文件存在，再 `fs.realpathSync`，再判子树；任一步失败即拒绝（F10）。
5. U8 的完成判据补四条可执行断言：文件标签页内点本地链接能跳转；点 http(s) 链接开新网页标签页且文件标签页不离开 `polo-file:`；远程 iframe 被 CSP 拦下（本地 http 服务零命中）；越出该标签页子树的请求被 `webRequest` 取消。

## 顺带得到的实现提示

- 窗口的**第一次**导航失败会直接销毁该窗口（探针第一版因此崩溃）：文件标签页首载失败时要按 webContents 已销毁处理。
- `loadURL` 在刚创建的窗口上可能与初始空白页竞争而以 `ERR_FAILED` 拒绝，重试即可。
- 探针用一个隐藏窗口接一个隐藏窗口地跑，必须注册 `window-all-closed` 监听，否则第一个窗口关掉时应用退出。

## 没有覆盖的

- 只在 macOS 上跑过；Windows 的 `polo-file://local/C:/…` 形状未实测。
- 没有在真实 Polo 进程里跑（用的是独立 Electron 进程），`webview-security.ts` 的守卫是按其现行逻辑模拟的。
- `will-frame-navigate` 的 `preventDefault` 没有单独验证（CSP 已把远程子框架拦在前面的请求阶段）；作为第二道防线由 U8 的单测覆盖。
