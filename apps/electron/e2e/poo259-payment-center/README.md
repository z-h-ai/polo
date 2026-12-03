# POO-259 payment-center tab — U1 E2E harness + technical spikes

Real-Electron harness for the「积分与用量」payment-center tab. It runs the
**production webview gate** (`apps/electron/src/main/webview-security.ts`,
installed unmodified) against a **local stub admin** on two loopback ports that
mirrors the polo-admin payment contract, and drives a **regular webapp tab**
(a plain `<webview>` on the normal scoped `persist:tab-app-…` partition — the
dedicated `persist:payment-center-…` partition and the payment gate branch are
U3 scope; the handoff through that partition plus the payment-specific gate
checks are listed under「待 U3 后验证」below).

Build/preload/host mount chain modeled on `e2e/poo221-chat-layout`; `main.ts`
wiring modeled on `e2e/poo159-unified-browser/main.ts:265-276`.

## Run

From the repository root:

```sh
bun apps/electron/e2e/poo259-payment-center/run.mjs
```

- Exit code 0 = every check passed (minimal scenario + spike assertions).
- Build dir: `$POO259_BUILD_DIR` (default `/tmp/poo259-payment-center/build`);
  evidence: `$POO259_EVIDENCE_DIR` (default `/tmp/poo259-payment-center/evidence`),
  containing `results.json` (checks, probe timelines, stub request log,
  external-open records, CSP strings, gate log lines) and PNG captures.
- Ports: two free loopback ports are picked per run (`listen(0)`); the stub
  admin binds them at startup and the run fails loudly on a clash, so it never
  collides with other harnesses.
- Isolation: `POLO_AI_CONFIG_DIR`/`POLO_AI_SHARED_CREDENTIALS_DIR` point into
  the build dir; `config.json` written with `{ "adminUrl": "http://127.0.0.1:<port>" }`
  (read by `getAdminUrl()` in `packages/shared/src/config/storage.ts`;
  `POLO_AI_CONFIG_DIR` read in `config/paths.ts`). `app.setPath('userData')`
  points into the build dir too.
- Tickets never appear in logs or evidence: URLs are masked to
  `origin+path+#ticket=<len>` everywhere (fragments never reach the stub over
  the wire at all — the browser strips them).

## Stub admin (production contract mirror)

- `GET /pay/handoff` — page reads the hash ticket, `history.replaceState`
  drops the fragment, JSON `POST /api/auth/payment-handoff/redeem`, then
  `window.location.assign(redirectPath)` (NOT a 302).
- `POST /api/auth/payment-handoff/redeem` — same-origin Origin check, single-use
  ticket, returns `{status:'claimed', redirectPath:'/pay/<psid>/credits/consumption'}`
  + `Set-Cookie: organization_session=…; Path=/; HttpOnly; SameSite=Strict`.
- `GET /pay/<psid>/credits/consumption` — valid session: title「积分与用量」,
  `<link rel="icon" … /icon.svg>`, `data-testid="pay-home"`, test controls
  (cross-origin link, `target=_blank`, `window.open`, `file:` link);
  invalid session: server-rendered login card with
  `<meta name="polo-session-state" content="expired">` and
  `data-testid="payment-session-entry"`.
- `GET /icon.svg` (monochrome), `POST /api/auth/logout` (Bearer revocation).
- Second loopback port serves `GET /outside` and records every hit (with a
  `via=` marker identifying which mechanism opened it).
- Harness-only controls on the admin port: `/__control/issue-ticket`,
  `/__control/expire-all`, `/__control/state`.

## Minimal scenario (exit-0 gated)

Open webapp tab → handoff ticket → guest lands on
`/pay/<psid>/credits/consumption` with the cookie accepted →
`page-title-updated` (「积分与用量」) and `page-favicon-updated` (`/icon.svg`)
reach the host → settled host probe returns the ok state
(`pay-home` present, no expiry marker).

## Spike 结论 (each line: result + how observed)

> 证据：`$POO259_EVIDENCE_DIR/results.json`（checks/probes/stub 请求日志/externalOpens/popupWindowEvents/gate 日志）与同名 PNG。run3：23/23 checks PASS，exit 0。

1. **Guest 内 fetch POST 写入的 `SameSite=Strict; HttpOnly` cookie 在 loopback http 下可写、可存、可再发**：同源下一跳（`?again=1`）与 `reload()` 后的 consumption GET 均带 `organization_session` 且 stub 判定 `cookieValid=true`。观察：results.json `stubFinalState.requests` + checks `spike1 …`。
2. **宿主探测时序**：在 `did-navigate` 与 `did-stop-loading` +0/300/1000ms 的每一次采样，SSR 标记都已可读（失效页 meta `polo-session-state=expired` 与 `payment-session-entry` 在 `did-navigate` 提交时即存在，0ms 采样即命中）；两轮 reload（ok 页与失效页）共 10+ 个采样点 `webview.executeJavaScript` 全部成功、无一抛错（提交后执行，导航在飞时未采样到抛错）。观察：results.json `probes.reloadOkPage` / `probes.reloadExpiredPage`。
3. **不加 `allowpopups` 时弹窗在 EMBEDDER 层被终结，生产的 guest `setWindowOpenHandler` 根本不会触发**：`window.open(http)` 与 `target=_blank` 宿主侧都得到 null，不产生任何带 `hostWebContents` 的 window webContents（`popupWindowEvents` 为空），deny+`shell.openExternal` 路径零次触发（`externalOpens` 为空，patch 已验证生效 `openExternalPatchOk=true`），outside 服务器没有 `via=window-open/target-blank` 命中；`window.open(file:)` 与 `file:` 锚点被 Chromium 以 "Not allowed to load local resource" 拦下，guest URL 不变。普通跨源 http 锚点则由今日 tab-app 的 `will-navigate` 分支放行、在 guest 内完成导航（outside 记录到 Electron UA 命中）。**U3/U7 含义**：支付 webview 不加 `allowpopups` 时弹窗天然不存在，S08 不能指望 guest handler 路径；若将来加 `allowpopups`，deny+外开路径才是活的。观察：results.json `externalOpens`、`popupWindowsCreated=0`、`stubFinalState.outsideHits`、`consoleErrors`、`gateLogLines`。
4. **改已 attach 的 `<webview>` 的 `src` 属性会触发导航**（setSrc 后 guest URL 变为 `?via=src-change`，`did-navigate` 到达宿主，guest 存活）。实现一律用 key 重挂，不依赖该行为。观察：check `spike4 …`。
5. **活 guest 时 `clearStorageData()`**：下一个请求完全不携带 cookie（stub 记录 cookieNames 为空、cookieValid=false），服务端渲染登录卡（探测 `state=expired` + `hasEntry=true`），guest webContents id 不变、依旧 attached。观察：checks `spike5 …`。
6. **CSP**：生产渲染层 CSP（`apps/electron/src/renderer/index.html:6`，`img-src 'self' data: https: file: thumbnail:`）不含 loopback http，mask favicon 需要的图标加载会被拦；harness host 自带 CSP 放行 `img-src http://127.0.0.1:*`（host 内 `new Image()` 加载 `/icon.svg` 成功）。观察：results.json `productionCsp` / `harnessCsp` + check `spike6 …`。生产 admin 为 https 已被 `https:` 覆盖，仅 E2E 需要 harness CSP。

## 待 U3 后验证（U7 场景，不在本骨架内）

- 交接走专用 `persist:payment-center-<哈希>` 分区（本骨架走普通 webapp 分区）。
- `will-attach-webview` 支付分支：分区等于推导值、初始 src 为配置的 admin origin 且 pathname 以 `/pay/` 开头才放行；错分区/错 origin/非 `/pay/` 路径拦下。
- 支付 guest 的跨源 http(s) 导航拦截 + `shell.openExternal` 外开（本骨架中生产 tab-app 分支允许跨源 http 导航——spike 3 已记录该现状）。
- 非 http(s)（除 genui 已有分支外）在支付分区内的拦截矩阵。
- 权限收窄为 `['clipboard-sanitized-write','fullscreen']`。

## Files

- `run.mjs` — build + free ports + config.json + spawn Electron（exit code 透传）。
- `build.mjs` — vite host page + esbuild preload/main（生产闸随 main 一起 bundle，poo159 式 node_modules 链接仅指向本树）。
- `main.ts` — 编排器：受信 scope 种子 + 生产闸 + stub admin + 最小场景与六个 spike + 证据落盘。
- `stub-admin.ts` — 双端口桩（admin 契约镜像 + outside 命中记录）。
- `preload.ts` — 显式方法表桥（launch 信息 + control）。
- `pages/host.html` — 自带 CSP（loopback img-src 放行，spike 6）。
- `pages/host.tsx` — webapp tab 宿主：webview 事件记录、探测机械（`did-stop-loading` +0/300/1000ms、`did-navigate`、`did-navigate-in-page`）、spike 驱动。
