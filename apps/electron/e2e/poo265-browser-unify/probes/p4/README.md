# P4 — 可信点击机制探针（结论并入决策 F）

问题：preload 在 `sandbox` + `contextIsolation` + `nodeIntegrationInSubFrames` 下能否进入子框架
与 `srcdoc`；隔离世界的 `preventDefault` 能否取消可信点击的导航；回车激活是否可信、脚本
`.click()` 是否不可信；`window.open` / `_blank` 脚本点击 / meta refresh 是否被纯拒绝拦住；中键
走 `auxclick`。`site/` 是本地夹具页，`preload.cjs` 是探针自己的 preload。

脚本（原样保留，不改逻辑）：`main.cjs`。结果见 `RESULTS.md`。

## 运行方式

在 `apps/electron` 目录下：

```sh
cd apps/electron
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p4/main.cjs
```

2026-12-04 已出结果（Electron 39.2.7）：上述判据全部按预期成立；升级 Electron 时需重跑本探针
（`nodeIntegrationInSubFrames` 在类型声明里标为实验性）。
