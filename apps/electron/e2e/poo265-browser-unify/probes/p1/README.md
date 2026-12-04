# P1 — 区域标签页停放方式探针（结论已回填 U1a）

对照「挂在隐藏窗口」与「不在任何窗口」（detached）两种停放基线：导航、`executeJavaScript`、
可访问性快照、原生点击与 CDP 按键、原始与标注截图、rAF / 定时器 / network-idle、Emulation 视口。
每种配置单独一个 Electron 进程跑 20 轮，结果与结论见 `RESULTS.md`。

脚本（原样保留，不改逻辑）：

- `parking.cjs` — 正式探针，每种配置一个进程。
- `main-combined.cjs` — 第一版单进程脚本，在建立 D1 配置时 SIGSEGV，留作对照。
- `summarize.cjs` — 汇总 `output-<配置>.log`。

## 运行方式

在 `apps/electron` 目录下（`node_modules/.bin/electron` 来自仓库依赖）：

```sh
cd apps/electron
P1_CFG=<H|V|O|Hfe|D0|D1|D1s> node_modules/.bin/electron e2e/poo265-browser-unify/probes/p1/parking.cjs
#   V 屏幕上显示（对照）  H 隐藏窗口  Hfe 隐藏窗口+焦点仿真
#   O 屏幕外显示          D0 detached  D1 detached+Emulation  D1s detached+立即 Emulation（SIGSEGV 复现项）
#   可选 P1_ROUNDS=<n> 改轮数（默认 20）
node e2e/poo265-browser-unify/probes/p1/summarize.cjs
```

注意两条禁区（`RESULTS.md`）：对从未导航过的 detached 视图立即调用
`Emulation.setDeviceMetricsOverride` 会 SIGSEGV（D1s）；对隐藏页调用
`Emulation.setFocusEmulationEnabled(true)` 会让首次 `loadURL` 挂死（Hfe）。

日志文件（`output-*.log`、`stdout/stderr`）不入库；结论落在 `RESULTS.md`。
