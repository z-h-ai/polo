# P5 探针结果：文件标签页放宽后的 CSP（可信 CDN 白名单）

- 日期：2026-12-04。环境：dev 工作树的 Electron 39.2.7（Chromium 142.0.7444.235），macOS 26.6，arm64。
- 脚本：`main.cjs`（六个阶段）、`relative.cjs`（补测：协议相对 URL）、`hosts.cjs`（补测：另外 5 个白名单主机）。一次性实验，不属于仓库；运行时生成 `site/`、`site-relative/`、`site-hosts/`。原始输出：`stdout.log`、`stdout-relative.log`（第一次运行的原始存档），`output.log`、`output-relative.log`（评审员复跑的记录，端口号不同）、`output-hosts.log`。
- 起因：用户对待裁决 2 答「可以宽松一点」（2026-12-04）。Plan 第七版按最严写法（不允许任何远程子资源）。本探针回答：放开「可信 CDN 白名单」后，边界还守不守得住，以及现行 `webRequest` 过滤规则要不要跟着改。
- 替身：A = 「可信 CDN」（CSP 白名单内，`http://127.0.0.1:<端口>`），B = 「攻击者主机」（白名单外）。两台本地服务记录每个请求的方法、路径、`Referer`、`Origin`。
- 阶段：p0 无 `Referrer-Policy` 头、无 meta；p1 页面 `<meta name="referrer" content="unsafe-url">`；p2 响应头 `Referrer-Policy: no-referrer` + meta；p3 p2 + `onBeforeSendHeaders` 剥 `Referer`；p4 真实 CDN 主机 + 第七版过滤规则；p5 真实 CDN 主机 + 修正后的过滤规则。

## 结论

1. 可信 CDN 白名单可以放开，边界守得住：白名单内的 script / style / img / font 能加载；白名单外的一切远程请求（含白名单主机 302 跳出去的）被 CSP 拦下；白名单内的主机也不能 `fetch` / XHR / sendBeacon / 表单 / Worker。
2. **第七版的 `webRequest` 过滤规则必须改**：CDN 模块的嵌套依赖带着「发起导入的模块网址」作为 `referrer`，按「referrer 非空且不是 `polo-file:` 即取消」会把整条依赖图掐断。放行条件加上「referrer 的 origin 在白名单内」后依赖图全部加载。
3. 本地路径不会经 `Referer` 泄露：引擎对 `polo-file:` 文档根本不发 `Referer`，页面 meta `unsafe-url` 也改变不了。
4. 两个新事实要写进实现：协议相对 URL 在 `polo-file:` 文档里解析成 `polo-file://<那个主机>/…`（端口被丢弃），handler 必须校验 host；CORS 模式请求（ES module、字体）会带 `Origin: polo-file://local`（不含路径）。

## 实测事实

| 编号 | 问题 | 结果 | 证据 |
|---|---|---|---|
| S1 | 白名单主机的 script / stylesheet / 图片 / 字体 / 本地 CSS 里 `@import` / ES module / 同主机 302 跳转 | **全部加载**：`window.__cdn` 有值、计算色为样式表里的颜色、图片 `naturalWidth: 1`、字体请求到达、`@import` 的样式生效、动态 `import()` 成功、跳转后的脚本执行 | p0–p3 `page`、`serverA` |
| S2 | 白名单外主机的 script / css / 图片 / iframe，含脚本动态插入的 script 与图片 | **全部被 CSP 拦**，B 零命中；`securitypolicyviolation` 逐条记录（`script-src-elem`、`style-src-elem`、`img-src`、`frame-src`） | `page.viol`、`serverB` |
| S3 | 向白名单主机 `fetch` / XHR / `sendBeacon` | **全部被 `connect-src` 拦**：`Failed to fetch`、XHR `error`、beacon 入队返回 true 但零命中 | `page.dyn`、`serverA`（无 `/echo`、`/beacon`） |
| S4 | 白名单主机的 Worker、表单提交 | Worker **构造时即抛错**（`worker-src`）；表单 POST 提交后零命中，页面留在原处（`form-action 'none'`） | `page.dyn`、`afterForm`、`formHits` |
| S5 | 白名单主机 302 跳到白名单外主机（script 与图片两种） | 跳转后的请求被 CSP 拦；B 零命中；A 只收到跳转前那一次请求 | `page.viol`、`serverA` 的 `/redirect-off*`、`serverB` |
| S6 | 页面用 `<meta http-equiv="Content-Security-Policy" content="script-src * …">` 放宽 | **无效**：B 的脚本照旧被拦（响应头的策略与 meta 的策略取交集） | `page.viol` |
| S7 | 白名单 CSS 里引用白名单外的图片（`background-image: url(…)`） | 被拦：`img-src` 管到样式表内部的 `url()` | `page.viol`（`img-src` 指向 B 的图片） |
| S8 | `Referer`：默认策略 / 页面 meta `unsafe-url` / 响应头 `no-referrer` / 再加网络层剥除 | **四种配置下都没有 `Referer`**（`onBeforeSendHeaders` 里看到的与服务端收到的都是空）。引擎对 `polo-file:` 文档不发 `Referer`，页面 meta 改不了 | p0–p3 `hdr`、`serverA/B` 的 `referer` |
| S9 | `Origin` 头 | 只有 CORS 模式请求带：ES module 与字体请求是 `Origin: polo-file://local`；普通 script / css / 图片不带。不含路径 | `hdr.origin`、`serverA.origin` |
| S10 | 数据经 URL 发往白名单主机（`/sink?d=SECRET`） | **会发出**：替身 A 收到；真实阶段 `cdn.jsdelivr.net/sink?d=SECRET` 的响应被 ORB 拦（`net::ERR_BLOCKED_BY_ORB`），但请求已发出 | `serverA`、p4 `err` |
| S11 | CDN 模块的嵌套依赖在 `webRequest` 里的形态 | `frame.url` 仍是本地文档；**`referrer` 是发起导入的那个模块的网址**（`https://esm.sh/react-dom@18.2.0`、`…/scheduler@%5E0.23.0?target=es2022`）。按第七版规则三条全被取消（`net::ERR_BLOCKED_BY_CLIENT`），`import()` 失败 | p4 `reqlog`、`err`、`page.esm` |
| S12 | 修正规则：`referrer` 为空、或 `polo-file:`、或其 origin 在白名单内 → 不取消 | esm.sh 的 react-dom 依赖图两级嵌套（`react.mjs`、`scheduler.mjs`、`react-dom.mjs`）全部 200，`import()` 返回模块；过滤零取消 | p5 `done`、`page.esm`、`reqlog` |
| S13 | 真实 CDN 主机 | jQuery 3.7.1（jsDelivr）、React 18.2.0（unpkg）、Lodash 4.17.21（cdnjs）、Google Fonts 的 CSS 与 gstatic 字体（`document.fonts.check` 为真）、esm.sh 模块图（见 S12）、jsDelivr 图片（72px）全部加载；对这些主机的 `fetch` / beacon / Worker 照旧被拦；无 `Referer` | p4、p5 `page`、`done`、`viol` |
| S14 | 协议相对 URL `//127.0.0.1:<端口>/pr.js` | 解析成 **`polo-file://127.0.0.1/pr.js`**（端口被丢弃，host 变成那个主机），请求进入 handler；探针 handler 校验 host 返回 403，脚本 `onerror` | `relative.cjs` 两条 `CASE`、p0–p3 `handler` |
| S15 | 第七版过滤规则与白名单放行是否冲突 | 不冲突：远程子资源请求的 `frame.url` 是本地文档、webRequest 的 `referrer` 为空，过滤零取消，去留由 CSP 决定 | p0–p3 `reqlog` |
| S16 | 白名单外的远程 iframe | 被 `frame-src` 拦，iframe 里是 CSP 错误页；不触发 `will-frame-navigate` | `console`、`stderr.log` 的 `ERR_BLOCKED_BY_CSP` |
| 杂 | 字体请求的噪声 | 替身假字体与真实 gstatic 字体都同时记到一次 `net::ERR_CACHE_MISS` 与一次 200 完成；真实字体可用 | `err`、`done`、`fontCheck` |
| S17 | `cdn.tailwindcss.com`（Tailwind Play CDN）在白名单 CSP 下是否可用 | **可用，不需要 `unsafe-eval`**：`window.tailwind` 存在，`text-red-500` 计算色 `rgb(239, 68, 68)`、`p-4` 为 16px；脚本 302 到同主机 `/3.4.17` 后 200 | `hosts.cjs` → `output-hosts.log` 的 `tailwind` |
| S18 | `code.jquery.com`、`ajax.googleapis.com`、`cdn.plot.ly` | **脚本加载并执行**：jQuery 3.7.1（两个来源各一次）、Plotly 2.35.2 的 `newPlot` 渲染出 13 个 svg；无违规 | `output-hosts.log` 的 `jquery`、`googleapi`、`plotly` |
| S19 | `code.iconify.design`（`iconify-icon` 组件） | 脚本能加载、自定义元素已注册，**但图标不渲染**（svg 数 0）：组件运行时向 `api.iconify.design`、`api.simplesvg.com`、`api.unisvg.com` 取图标数据，三条 `connect-src` 违规。结论：从名单删除，不为它放开 `connect-src` | `output-hosts.log` 的 `iconify`、`CONSOLE` |
| S20 | 首载 `loadURL` 与远程资源的关系 | 原始运行里 p5（真实 CDN）阶段的首载 **20 秒内没有 resolve**（之后页面与全部资源都正常）；评审员复跑时正常。两次运行出现一次 | `stdout.log`（原始）p5 `load: "loadURL timeout"`；`output.log`（复跑）p5 `load: "loaded"` |

第七轮评审核实的补充事实（评审员直接探测，各主机取前 256 字节）：12 个主机全部可达，都带 `access-control-allow-origin: *`；`esm.run/react-dom@18.2.0` 301 到 `cdn.jsdelivr.net/…`（两者必须同时在名单）；`unpkg.com/react/umd/…` 不带版本号时 302 到 `/react@19.3.1/…`——同一个本地文件，不同时间拿到的代码可以不同。

## 对 Plan 的影响（并入第八版决策 F）

1. **CSP 放开可信 CDN 白名单**，只开 `script-src` / `style-src` / `img-src` / `font-src` 四条；`connect-src`、`worker-src`、`frame-src`、`object-src`、`base-uri`、`form-action` 不变（S1–S4、S13）。
2. **白名单是一处常量**（`TRUSTED_CDN_ORIGINS`，https、精确主机、不带通配），CSP 与 `webRequest` 过滤都从它生成。扩展名单只改这一处。
3. **`webRequest` 子资源规则改两点**（S11、S12）：远程 URL 的 origin 必须在白名单内；`referrer` 非空时，其 origin 必须是 `polo-file:` 或白名单主机。
4. **handler 先校验 host 为 `local`**（S14）；过滤层的 `mainFrame` / `subFrame` 分支同样只认 host 为 `local` 的 `polo-file:` URL。
5. 响应头加 `Referrer-Policy: no-referrer`（S8：引擎本就不发，响应头是兜底）；不加网络层剥除。
6. 判据随之改：白名单内可加载、白名单外（含跳转出去的）被拦、白名单内主机的 `fetch` / XHR / beacon / 表单 / Worker 被拦、嵌套模块依赖图不被过滤取消、响应头存在。
7. 风险表加两行：白名单 CDN 作为数据落点（请求会发出，攻击者读不到，S10）；供应链（白名单 CDN 上的包即代码）。第七轮评审指出后者要写成老实话：名单里 `cdn.jsdelivr.net`、`esm.run`、`unpkg.com`、`esm.sh` 是人人可发布的开放平台，白名单约束的是数据去向、不是代码来源。
8. 补测（S17–S19）：名单定为 11 个主机——删掉 `code.iconify.design`（运行时要连别的 API 主机，图标渲染不出来），其余 11 个都有运行时证据。
9. 首载不能等 `loadURL` 完成（S20）：远程资源慢时它可能长时间不 resolve，标签页的显示与失败判定要独立于此。

## 没有覆盖的

- DNS 预取、preconnect、WebRTC 的 STUN 主机名（本地无法观测，维持「写明不设防」）。
- `Referrer-Policy` 响应头与页面 meta 谁优先：引擎对 `polo-file:` 文档不发 `Referer`，在本环境无法制造出差异。
- `<a ping>`、`link rel=prefetch/prerender`、`media-src`（音视频，按策略应被 `default-src` 拦，未测）。
- 真实 CDN 的跳转行为只测了 esm.sh 的模块图与 Google Fonts 的字体；unpkg 不带版本号的同主机跳转未测。
- Windows；SRI；真实 CDN 的长期可用性（E2E 若依赖真实 CDN 需要容错）。
