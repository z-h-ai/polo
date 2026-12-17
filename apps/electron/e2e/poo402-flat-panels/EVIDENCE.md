# POO-402 U5 e2e 验收证据（EVIDENCE）

- 源树：`7d85b8ab37b92869d8e365089a7b07c9191036cf`（分支 POO-402/feat/composer-flat-panels，含 U1–U4 与审查修复 R1–R6，harness 提交前的干净基线）
- 结果：**FLAT-01..07 / 12 / 13 / 14 / 15 共 11 场景全部 PASS（88 checks，0 FAIL），连续两轮全绿**
- 运行时间：2026-12-17T04:27:59Z（本机 macOS/arm64，Electron 39.2.7 / Chrome 142.0.7444.235）
- 结论：扁平面板（「+」/ `$` / `/`）行为与验收规则逐条相符；运行过程中未发现产品行为与规则不符的缺陷，无需修复提交。
- 证据目录：`$POO402_EVIDENCE_DIR`（默认 `~/reports/2026-12-16-plus-flat-panel/e2e/`）——
  `summary.json`（逐场景逐断言）、`runtime.json`、`screenshots/*.png`（20 张）。

## 逐场景结论

| 场景 | 结论 | 断言 | 要点 |
|---|---|---|---|
| FLAT-01 「+」一步到技能 | PASS | 10/10 | 点「+」一步展开全量扁平面板：面板宽=输入框宽 810（diff=0 ≤8px）、底边距输入框上沿 4px、左缘对齐；添加→技能→常用提示词三组平铺（组序正确）；点「发布检查清单」→ 正文插入 `[skill:release-checklist]` 徽标、面板关闭。空间技能带「空间」小标签。 |
| FLAT-02 形态与底部提示 | PASS | 8/8 | 条目单行 h-8（2rem@根字号15px=30px，全部行等高不换行）；悬停提示 title=「名称 — 描述」全文（示例"发布检查清单 — 按发布窗口逐项核对交付物与上线风险"）；无搜索框（inputs=0）、无页签（tabs=0）、面板内无二级面板（nested=0）；底部一行提示「@ 项目文件 · / 模式与提示词 · $ 技能」；悬停高亮与键盘共用索引（悬停翻到目标行）。 |
| FLAT-03 空组、尾行与加载失败 | PASS | 8/8 | noprompts：「常用提示词」组只剩「新建常用提示词…」尾行，点击打开提示词创建编辑器（`project-prompt-editor-dialog` 在场、面板关闭）；noskills：「技能」组只剩「添加技能到项目…」尾行、提示词组不受影响；fail：两 RPC reject → 技能/提示词组各出失败行+重试按钮，恢复夹具（default 数据）后点重试 → 失败行消失、3 条技能恢复、面板保持打开。 |
| FLAT-04 条目多 | PASS | 7/7 | many 数据集（10 技能 + 8 提示词）全部列出、无「还有 N 个」；列表 clientH=440（封顶）且 scrollH>clientH（内部滚动）；↑↓ 共 21 步跨组走到末条「新建常用提示词…」（滚动跟随 scrollTop>0），Enter 选中末条打开提示词编辑器。 |
| FLAT-05 `$` 面板 | PASS | 9/9 | 键入 `$` 弹等宽贴沿面板（810=卡宽、gap=4）；单组无组标题、无页签/搜索框/顶部只读行；无筛选词时尾行+底部提示在列；继续键入拼音首字母 `sjzl` → 收窄到「数据整理」1 条、尾行与底部提示收起；回车 → `$sjzl` 整段替换为 `[skill:data-tidy]` 徽标，无 `$`/`sjzl` 残留。 |
| FLAT-06 `/` 带技能 | PASS | 6/6 | 空 `/`：模式/命令/常用提示词/最近的工作目录/技能五组在列、技能组全量 3 条；键入 `/sjzl` 各组一起筛 → 只剩匹配技能行「数据整理」（其余组行全部退场、单组不再渲染组标题）、底部提示收起。 |
| FLAT-07 `/` 选技能 | PASS | 4/4 | `/sjzl` + Enter → 触发段整段替换为 `[skill:data-tidy]` 徽标、无 `/`/`sjzl` 残留；`/发布` → 点「发布检查」行 → 正文开头插入 `/发布检查`。 |
| FLAT-12 多行草稿 | PASS | 7/7 | 草稿折到 3 行以上（cardH=151/editorH=113）；再键入 `$` / `/`（触发符前补空格——草稿以「，」结尾，触发规则要求行首/空白后）：面板底边=卡顶-4（整体在输入框上方、不遮挡草稿）、顶端不出窗口（top≥0）、右缘不探出输入框（panelRight≤cardRight 且 ≤viewport-8）。 |
| FLAT-13 最小窗口 800×600 | PASS | 10/10 | many 数据集 800×600：三面板顶端不出窗口；列表按生产推导收紧（clientH ≤ max(120,min(440, cardTop−4−8−40))，实测 expectedMax=428）；+ 与 / 列表内部滚动且 ↑↓ 走到末条；$ 选中+回车仍命中技能（10 技能≈338px 在收紧高内无需滚动，滚动证据由 + // 两腿承载）。 |
| FLAT-14 紧凑抽屉 | PASS | 8/8 | 700×700（<768 紧凑门）data-compact 在场；点「+」开底部抽屉：同一分组单视图（添加/技能/常用提示词三组同屏）、无页签/无二级面板/无返回键；列表高 ≤ flatDrawerListMaxHeight(700)=408（R4 收紧）；点技能 → 抽屉关+徽标入正文；重开点提示词 → `/发布检查` 入正文。 |
| FLAT-15 键盘 | PASS | 11/11 | 「+」：↓ 第一步同组（上传→引用项目文件）、第二步跨进技能组，Enter 选中插徽标；Esc 关面板且草稿「键盘保护草稿」原样保留。`$`：↓/↑ 往返移动高亮、Esc 关面板草稿 `$` 保留。`/`：↓↓↓ 连续跨组（模式→命令→提示词，三步高亮互异）、Esc 关面板草稿 `/` 保留；`/sjzl` + Enter 选中技能。fail 档：↑↓ 全程高亮只落在可选行（失败状态行被跳过）。 |

## 夹具与选择器清单

- **数据集**（`fixture-data.ts`，经 main.ts `selectDataset()` 在每次 `loadPage` 前切换；两 RPC 调用日志在 `summary.json.directoryCalls`）：
  - `default`：2 项目技能（发布检查清单 / 会议纪要整理📋）+ 1 空间技能（数据整理，URL 图标、拼音首字母 sjzl）+ 2 提示词（发布检查 / 周报助手）
  - `many`：10 技能（含 emoji 图标 🔍/📄、URL 图标、2 条空间技能）+ 8 提示词
  - `noprompts`：default 技能 + 0 提示词；`noskills`：0 技能 + default 提示词
  - `fail`：`pskillListCallable` / `ppromptList` 都 reject（`polo-rpc-code:*_fixture_down`）；恢复 = 编排侧切回 default + failMode=false → 点重试
- **目录 RPC**：`pskillListCallable → { skills: ProjectCallableSkill[] }`（wire 形状，source 只用 project/space）；`ppromptList → ListProjectPromptsResponse`（契约 r1 全字段）
- **键入**：`document.execCommand('insertText')`（真实编辑管线 → React onInput；poo196/poo261 同款）；**按键**：`sendInputEvent` keyDown/keyUp（方向键 accelerator 词表为 `Down`/`Up`）；**点击/悬停**：`sendInputEvent` mouseDown/mouseUp/mouseMove 于目标 rect 中心
- **关键选择器**：面板根 `[data-testid="composer-plus-panel"]` / `[data-testid="inline-skill-mention"]` / `[data-inline-menu]`（内部 `[data-flat-panel="true"]` + `[role="listbox"]` + `[data-flat-section]`）；行 `[data-testid="skill-picker-row"|"prompt-picker-row"|"slash-skill-row"|"composer-plus-upload"|"composer-plus-mention-file"|"skill-picker-add"|"prompt-picker-create"|"skill-picker-load-failed"(+"-retry")|"prompt-picker-load-failed"(+"-retry")|"skill-picker-space-tag"]`；底部提示 `[data-testid="flat-footer"]`；输入卡 = composer `containerRef`（form 的第一个 overflow-hidden 子元素，InputContainer 另带 rounded 外壳）；编辑器 `[data-tutorial="chat-input"]`（只认可见实例——TabShell keep-alive 会保留切走 tab 的隐藏 composer）；徽章原文 `[data-mention-text]`（编辑器把 `[skill:slug]` 渲染为 mention 徽章）；紧凑抽屉 `[data-vaul-drawer][data-state=open]`；视图断言 `[data-testid="project-prompt-editor-dialog"]` / `[data-testid="project-skills-list-panel"]`。

## 非项目部分（FLAT-15 尾项）——不在 harness 内跑，由既有单测覆盖

本 harness host 的内容面驻留在项目页签里（TabShell keep-alive），运行时 `navigate(routes.view.allSessions(<非项目会话>))` 不换装 composer（会话/页签路由范围超出本卡 harness 能构造的面）。按任务书许可记录如下，非项目行为由这些既有单测覆盖：

- `components/ui/__tests__/composer-plus-flat-panel.isolated.tsx`：「no prompts directory (undefined) → the 常用提示词 group stays hidden entirely」「missing host callbacks disable the tail rows (aria-disabled, click inert)」（非项目「+」只有添加组、尾行置灰）
- `components/ui/__tests__/slash-command-skills.test.ts`：「no skills prop → no skills group (非项目输入面 unchanged)」
- `components/ui/__tests__/skill-mention-menu.test.ts`：触发规则组（`$` 后跟字母/数字不触发、filter 无空白）与 hook 的「无命中 → 面板保持关闭」节奏（hasHits 门）

## 发现的产品代码疑点

无（本轮 11 场景 88 断言全部与规则相符，无 console 错误）。两处记录在案的观察、均非缺陷：

1. **行高 30px 而非名义 32px**：条目行 h-8 = 2rem，应用根字号为 15px（`index.css --font-size-base`）→ 实测 30px。断言打在「单行、全部行等高、等于 2rem token」上；如需视觉 32px 需产品侧定夺（非本卡范围）。
2. **URL 图标行为空**：夹具的 `https://fixture.polo.local/...` 图标不可达（harness 无网络），FlatSkillIcon 的 `<img>` 元素在场（probe images=1）但渲染为空。emoji 图标（📋/🔍/📄）渲染正常。

## 与 Plan 的偏离

1. **FLAT-15 非项目部分不进 harness**（任务书许可项）：见上节，单测清单已列。
2. **FLAT-02 「单行 32px」的断言口径**：按生产 token（h-8=2rem@15px 根字号=30px）断言等高单行，而非字面 32px——名义值来自同一 token，见疑点 1。
3. **FLAT-12/触发符前置空格**：草稿以「，」结尾后直接键入 `$`/`/` 不满足触发规则（行首/空白后），场景按真实用户行为先补一个空格再打触发符。
4. **FLAT-13 $ 腿的滚动断言**：800×600 下 10 技能+尾行 ≈338px 低于收紧后的列表高（~428），无需滚动；滚动证据由 + （22 可选行）与 / （24 行）两腿承载，$ 腿断言选中+回车可达。
5. **FLAT-06 筛选后组标题**：筛到单组后 FlatPanel 不再渲染组标题（单组不显示标题的 ZCode 规则），断言按「只剩匹配行 + 无其它组行」表达。

## harness 自身修复记录（分诊：全部属 harness 自身，非产品缺陷）

- 初始 about:blank 帧的 executeJavaScript 永不返回（poo398 同款已知坑）→ 任何 js 前先 loadPage。
- 卡片定位：本树 composer 卡是 InputContainer 的 rounded 外壳，生产几何锚点（containerRef）= form 第一个 overflow-hidden 子元素 → walker 改按此定位。
- 徽章断言：编辑器把 `[skill:slug]` 渲染为 mention 徽章（textContent 只有显示名）→ 改读 `data-mention-text`。
- `sendInputEvent` 方向键 accelerator token 是 `Down`/`Up`（`ArrowDown` 被拒：Invalid accelerator token）。
- TabShell keep-alive：探针与键入只认「可见」（rect.width>0）的编辑器/按钮实例。
- Esc 后草稿保留（验收点本身）导致 `/sjzl` 追加成 `//sjzl` 落不进触发规则 → 该步先清稿。

## 复核方式

```bash
cd apps/electron/e2e/poo402-flat-panels
node run.mjs                        # 全部 11 场景（两次运行均 11/11）
POO402_ONLY=FLAT-13 node run.mjs    # 单场景诊断腿
POO402_EVIDENCE_DIR=/tmp/x node run.mjs   # 自定义证据目录
```

退出码 0 = 全部已评估场景通过。类型检查：
`cd apps/electron && ../../node_modules/.bin/tsc --noEmit -p e2e/poo402-flat-panels/tsconfig.harness.json`。
运行方式与场景→断言对照见同目录 README。
