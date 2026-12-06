# P5 — CDN 主机白名单边界探针（结论并入决策 F）

问题：放开 CDN 主机白名单后，白名单内 script / style / img / font / `@import` / ES module 是否
可加载；白名单外与跳转出去的是否被拦；白名单主机的 fetch / XHR / beacon / 表单 / Worker 是否被
拦；CDN 模块的嵌套依赖（referrer 为模块网址）怎么处理；引擎是否发 Referer；协议相对 URL 的
host 变更。`site/`、`site-relative/`、`site-hosts/` 是本地与联网夹具。

脚本（原样保留，不改逻辑）：

- `main.cjs` — 主轮（本地夹具，覆盖 CSP / webRequest 过滤矩阵）。
- `relative.cjs` — 协议相对 URL 与 referrer 变体。
- `hosts.cjs` — 名单其余主机的联网可达性（**需要外网**，失败不阻塞）。

结果见 `RESULTS.md`（2026-12-04）。

## 运行方式

在 `apps/electron` 目录下：

```sh
cd apps/electron
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p5/main.cjs
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p5/relative.cjs
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p5/hosts.cjs   # 需要网络
```
