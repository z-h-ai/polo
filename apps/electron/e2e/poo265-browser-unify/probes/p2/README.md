# P2 — 快捷键机制探针（结论已回填 U7）

四项判据：DOM 焦点在输入框 / 标签行时承载窗口 webContents 的 `before-input-event` 是否触发；
`preventDefault` 后 `role:'close'` 是否仍生效；BrowserView 内同样是否成立；guest 与画布载体内
⌘W 是否被拦。脚本（原样保留，不改逻辑）：

- `shortcut.cjs` — 合成按键（`webContents.sendInputEvent`），每项 5 轮，直接可跑。
- `shortcut-os.cjs` + `os-driver.mjs` — 真实 ⌘W（osascript / System Events）。
  结果与源码依据见 `RESULTS.md`（决策 J 照写，无需回退方案）。

## 运行方式

在 `apps/electron` 目录下：

```sh
cd apps/electron
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p2/shortcut.cjs          # 合成按键，可直接跑
node e2e/poo265-browser-unify/probes/p2/os-driver.mjs &                             # 真实按键探针（需系统辅助功能权限）
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p2/shortcut-os.cjs
```

**默认跳过真实按键探针**：osascript 发送按键需要「系统设置 → 隐私与安全性 → 辅助功能」
授权；未授权时被 TCC 拒绝（`RESULTS.md` 记录了这一情况），c2 的真实按键半边当时以
Electron 源码佐证。osascript 只在探针自己的 Electron 进程处于前台时才按键（`os-driver.mjs`
有前台校验，⌘W 不会落进用户的其他应用）。
