# 证据（EVIDENCE）— POO-450 万能编辑器·第二步（改）

> 首跑收口（2026-12-22）：UEE 全部 15 个场景真机跑绿（真实 Electron 39 +
> 真实键鼠 + 真实写管线）。过程中修的均为 harness 场景/等待/输入口径，未改
> 任何产品代码。本文件为首跑证据记录：结果表、口径修正清单、已知环境限制。

## 1. 最终真跑结果（2026-12-22）

证据根 `/tmp/poo450-universal-editor-a6d9156c/evidence/`（每轮独立
`run-<时间戳>-<pid>/`）。最终全绿轮：

| 场景 | 结果 | 轮次 |
|---|---|---|
| UEE-04（小输入框） | PASS | `run-20261222-040718-96004` |
| UEE-06（勾选清单 6 处 + 撤销未勾选的） | PASS | 同上 |
| UEE-07（全部撤销，与 06 同流显式注册） | PASS | 同上 |
| UEE-08（office 改动集栈 ⌘Z，真实引擎分支） | PASS | 同上（uv/python-pptx 本机可用，走真引擎） |
| UEE-12（Markdown 直接改 + ⌘Z + 源码往返） | PASS | `run-20261222-040400-74170` |
| UEE-13（格式条加粗 + 标题级别） | PASS | 同上 |
| UEE-14（守门降级 + 粘贴拦截） | PASS | 同上 |
| UEE-14-I18N（en/ja 文案采样） | PASS | 同上 |
| UEE-15（历史版本回退） | PASS | 同上 |
| UEE-21（小输入框 12 行长高 + 40% 封顶） | PASS | `run-20261222-040535-85143` |
| UEE-23（101MiB 门 + 窄宽小输入框） | PASS | 同上 |
| UEE-25（io-error 故障→退避重试→自动恢复） | PASS | 同上 |
| UEE-28（plan-mode 只读指向说） | PASS | 同上 |
| UEE-33（idle 零浮层/零编辑器 DOM） | PASS | 同上 |
| UEE-35（popout carrier 同一面板/同一桥） | PASS | 同上 |

UEE-22（清单 30 处滚动）按 README 口径由 UEE-06 的清单断言 + U9 isolated
覆盖，不单独造场景（视觉巡检 lane 在 UEE-06 证据上复核）。

## 2. 首跑修的口径问题（现象 → 根因 → 修法）

1. **waitForFileTab 选择器漂移（全场景首步必挂）**：区域页签条是 nav-row 的
   兄弟节点而非后代——`[data-testid="browser-area-nav-row"] [role="tab"]`
   永远匹配不到（首跑截图：页签其实在条上）。→ 改
   `[data-testid="browser-area-tab-strip"] [role="tab"]`。
2. **helpers.waitForGone 对 Promise 取反（同 poo449 首跑根因）**：
   `!ctx.js(...)` 恒 false → 所有 waitForGone 跑满超时必炸。→
   `!(await ctx.js(...))`。
3. **UEE-04/21/23/28/35 小输入框打字即关卡**：卡片的 textarea 在本环境
   不自动聚焦（activeElement 停在 BODY），首字符落进 contentEditable、替换
   卡片的锚点选区 → 卡片关闭。→ `focusMiniInputTextarea`（真实点击 textarea
   + 等待焦点，carrier 孪生 `carrierFocusMiniInputTextarea`）。
4. **Shift+Enter 不换行**：合成 keyDown Enter 不触发 textarea 的默认插入
   （char '\n' 也不插）。→ 真实 shifted Enter keyDown 保持「不误发」语义 +
   `webContents.insertText('\n')` 完成插入（`typeShiftEnter`）。
5. **UEE-12/13 撤销等待键错**：post-undo 等待用 `'decisions'`/原文已含的
   子串——撤销没落盘也能通过；后改按「被撤销文本消失 + chip saved」等待；
   标题步进的落盘断言补 1s debounce 的落盘等待（首跑实测 dirty 未写）。
6. **UEE-12 大小写**：fixture 为 `## Decisions`（大写 D），等待键
   `'decisions'` 永假。→ 改 `'Decisions'`。
7. **UEE-13 标题步进在 macOS 不可达**：原生 `<select>` 的 ArrowDown 打开
   OS 级弹层，sendInputEvent 的键永远进不去（两种键序实测 value 停 2）。
   → 按 harness 既有 CJK 桥 setter 先例，改 React 原生 value setter +
   change 事件完成步进；断言的产品行为不变（H3 落盘 + 条带反映 3）。
8. **UEE-14 粘贴命令不触发**：合成 ⌘V chord 不产生 paste 编辑命令。→
   `webContents.paste()`（同一编辑命令路径）。
9. **UEE-14 粘贴进错面板（batch）**：tab 切换后 face 的重新读取是异步的，
   旧文档还在 face 里就点击/粘贴，写入交叉。→ 等 face 真正带上新文件的
   标记文本再交互 + `clickVisibleSelectorReal`（可见过滤，防隐藏孪生吃点击）。
10. **UEE-14 收尾遗留守门脏文件**：粘贴腿故意把会议纪要.md 弄脏（含裸
    HTML），后续场景挂载即永久降级源码（UEE-14-I18N 首跑实测）。→ 场景
    收尾先回主页卸载编辑面再 `writeFileSync` 恢复原始字节。
11. **跨场景状态隔离（batch 波动的根因）**：fileEditorRegistry（宿主页
    模块单例）与 markdown 降级记忆（module-level Set）都活过 area destroy
    ——旧条目让下一个场景跳过磁盘读、按旧文档写回（wire log 实证：表格内容
    写进会议纪要.md）。→ harness reset 调用产品自带 test seam
    `fileEditorRegistry.__resetForTests()` +
    `markdownEditability.__resetMarkdownDowngradesForTests()`（host 桥新增
    `registryReset`；不修改产品代码）。
12. **UEE-15 历史跨场景残留**：file-edit 的 per-path 历史（server-core 进程
    内）跨场景累积，「初始」版本是旧场景的快照 → 恢复落盘字节与 pristine
    不符。→ resetFixture 用产品 test seam
    `resetFileHistoryForTests(path)` 逐夹具清史。
13. **UEE-15 ⋯菜单条目匹配不到**：文件 ⋯ 菜单是 SimpleDropdown 家族——条目
    带 `data-simple-dropdown-item`、无 role=menuitem，role 基匹配只找到会话
    列表 option。→ 按 `data-simple-dropdown-item` + 本地化文案匹配。
14. **UEE-15 i18n 键名漂移**：面板来源标签的键是
    `fileEditor.history.source.selfSave`（场景写成 `.reason.`）。→ 改正。
15. **UEE-06 对照面板关闭**：通用 `button[aria-label]` 探针抓到的是撤销钮，
    面板永不关。→ 用面板自己的 ✕（`file-editor-ai-compare-close`）。
16. **UEE-06 eval 字符串里的 TS 语法**：`(btn as HTMLElement)` 原样进页面 →
    SyntaxError（宿主 console 实证）。→ 去 cast。
17. **UEE-06 取消勾选的两连击**：清单重排后盲 nth 点击可能同一行点两次。
    → 韧性循环：按「当前勾选」找行点击；面板被收起则从安静标记重开；撤销
    点击后未落盘则重开面板补一次。
18. **UEE-07 未注册**：README 声称 07 由 checklist.ts 覆盖，但注册表只有
    UEE-06（`POO450_SCENARIOS=UEE-07` 报 Unknown id）。→ 注册
    `CHECKLIST_ALL_UNDONE`（id UEE-07，run 同一条连续流——清单状态不跨场景
    存活，07 的断言在该流尾部，显式选择时跑全程）。
19. **UEE-23 窗口收窄方式**：setSize(960) 触发 POO-398 让位链整栏收起
    （poo449 同款）。→ 真实 sash 键盘逐按收窄到 0.25 比例地板（≈360px，
    满足 ≈25% 断言且右栏保持打开），收尾加宽回。
20. **UEE-35 宿主卡片断言**：popOut 后编辑面整体住在 carrier，宿主页没有
    挂载编辑面 → 合成事件到达但无卡片可渲染，宿主 0 卡是正确产品行为。→
    断言改为「宿主无挂载面」+ 记录型证据（`UEE-35-host-card-record`）。

## 2.1 排查中的已知产品观察（不改产品，仅记录）

- **UEE-06 双击勾选框的整面收起**：第二次勾选框点击（含可信 DOM click 实
  验）会把结果卡+清单整个收回到安静标记 chip——首跑后期两种注入方式都复
  现，最终流程以「先点 ✕ 关对照、再按 DOM 序两次勾选」的顺序稳定通过
  （多次复跑全绿）。若产品侧认为「点第二个勾选框不应收回面板」，值得产品
  复核；harness 已按稳定顺序锁定口径，不构成场景阻塞。
- **UEE-13 原生 select 的 macOS 键盘不可达**：OS 弹层吃掉一切注入键（限制
  而非缺陷；产品如需键盘可达可考虑自定义下拉）。

## 3. 跑法

```sh
# 全部 UEE 场景（默认 = 全部 implemented，现含 UEE-07）
bun apps/electron/e2e/poo450-universal-editor/run.mjs
# 单场景
POO450_SCENARIOS=UEE-08 bun apps/electron/e2e/poo450-universal-editor/run.mjs
# harness 类型检查（poo450 + poo449）
cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo450-universal-editor/tsconfig.harness.json && ../../node_modules/.bin/tsc --noEmit -p e2e/poo449-pane-view/tsconfig.harness.json
```

批量验收建议按 3 批跑（单命令 10 分钟上限内的实测分批）：04/06/07/08、
12/13/14/14-I18N/15、21/23/25/28/33/35。
