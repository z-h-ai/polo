> **参考文档，不是绑定的设计素材，不可作 design_source。**
> 整理于 2026-12-22，当时对照的代码约为 `main@78611446e`（v0.87.0）；行号出处已过期，仅供参考。哪些条目是全 Polo 通用的规范、哪些只是某个页面的做法，尚未逐条判断——用到时先对照当前代码核实；需要升格为规范的，走设计系统技能的流程，不要直接把这里的条目当规范引用。
> 2026-12-30 自任务工作底稿归档进仓。

# Polo 真实设计语言速查（连接器页面 mock 合规手册）

生成日期：2026-12-22。目的：给下一个做连接器（飞书/微信/钉钉等）界面 mock 的人照着做，不再跑偏。
所有条目均带代码出处（`文件:行号`），截图结论均带实测像素色值，非凭感觉。

一句话气质：**安静纸面**——`#fbfbfa` 暖白底 + `#17181a` 墨字 + 发丝线边框 + 无重投影；
**accent 紫只做点缀**（唯一主按钮 / 选中态 / 文字链接），**不做主色调**；
绿色只表达「已连接/成功」，红色只表达「失败/危险」，且多为**字色或小圆点**，不是大色块。

---

## 权威来源层级（先读这里）

| 层 | 文件 | 说明 |
|---|---|---|
| 产品面 token 权威 | `main/.agents/skills/polo-ai-client-design-system/assets/tokens/workbench-base.css` | 外层产品页（首页/圈子/市场类页面）权威色/圆角/阴影/布局；SKILL.md:38 声明为 authority |
| 设计系统入口 | `main/.agents/skills/polo-ai-client-design-system/SKILL.md`（本项目 Skill）+ `references/foundations.md` | foundations.md:19 明确「不要用统一无阴影、灰蓝画布、黑按钮替换现有风格」「基础卡片 20px 圆角、最小阴影；dialog 用 edge 圆角和 panel 阴影」 |
| 助手面 token | `main/apps/electron/src/renderer/index.css` | Electron 渲染层 6 色系（oklch），POO-434「安静纸面」暖白纸底（index.css:114-119 注释） |
| 共享 UI 包主题 | `main/packages/ui/src/styles/index.css` | `@import "@polo-ai/ui/styles"` 消费（index.css:1-24 头注释）；与 renderer 已漂移（accent 光度不同），以 renderer 为准（component-inventory.md:129 明确记录漂移） |
| 组件盘点 | `main/.agents/skills/polo-ai-client-design-system/references/component-inventory.md` | 生产组件只读登记（2026-10-18） |

**注意：两套 token 同名不同值，不可混用**（component-inventory.md:117-129）：
产品面用 hex（`--accent:#6e56cf`），renderer 用 oklch（`--accent:oklch(0.62 0.13 293)` ≈ `#8a75cd`）。
连接器市场/详情属于**产品面**，优先 workbench-base.css + renderer 双落地都成立。

---

## ① 核心 token 速查表

### 1.1 颜色

| 语义 | 产品面（workbench-base.css） | renderer（index.css） | 用途 |
|---|---|---|---|
| 画布 background | `#fbfbfa`（workbench-base.css:2） | `#fbfbfa`（index.css:117，POO-434 暖白纸底） | 页面底色，**不是**纯白 |
| 卡片面 surface | `#ffffff`（workbench-base.css:3） | `#ffffff`（index.css:198） | 卡片/弹层白面 |
| 正文 foreground | `#17181a`（workbench-base.css:4） | `#17181a`（index.css:119） | 墨黑文字/图标 |
| 品牌强调 accent | `#6e56cf`（workbench-base.css:5） | `oklch(0.62 0.13 293)` ≈ **`#8a75cd`**（index.css:124；换算实测） | **唯一品牌紫**：主按钮、选中态、文字链接 |
| on-accent | `#ffffff`（workbench-base.css:9） | `oklch(1 0 0)`（index.css:126） | accent 实底上的文字 |
| 信息 info | **蓝** `#3275d8`（workbench-base.css:6） | 注释为 amber `oklch(0.75 0.16 70)` ≈ `#ed990e`（index.css:127）；另有冻结信息蓝 `--workbench-info:#3275d8`（index.css:129） | 产品面信息=蓝；助手面 info=琥珀（Ask 模式） |
| 成功 success | `#2d8a5b`（workbench-base.css:7） | `oklch(0.55 0.17 145)` ≈ `#098926`（index.css:130） | 已连接、做成、✓ |
| 危险 destructive | `#c84646`（workbench-base.css:8） | `oklch(0.58 0.24 28)` ≈ `#e6000c`（index.css:132） | 失败、断开、错误 |
| 边框 border | `#e6e7e9`（workbench-base.css:12） | `oklch(from fg / 0.05)`（index.css:209） | 全部描边、分隔线 |
| 灰阶 | `--fg-3/5/10/20/40/50/60/70/80`（workbench-base.css:13-21，向底色混合） | `--foreground-2..95`（index.css:191-201） | 次级文字用 fg-50/fg-60 |
| soft 派生 | `--success-soft`/`--info-soft`/`--destructive-soft` = 语义色 10% 透明；`--accent-soft` = accent 12%（workbench-base.css:22-25；index.css:206） | 同左 | 选中底、徽标底、图标 chip 底 |
| 遮罩 overlay | fg 42% 透明（workbench-base.css:26） | — | 弹层遮罩 |
| 次级文字 | fg-50/fg-60（workbench-base.css:18-19） | `--muted-foreground` = fg 65% 混底（index.css:194，5.46:1 注释） | 描述、辅助行 |

### 1.2 圆角

| token | 值 | 出处 |
|---|---|---|
| `--radius-xs` | 4px | workbench-base.css:30 |
| `--radius-sm` | 6px（图标按钮、小 chip） | workbench-base.css:31 |
| `--radius-md` | 8px（**按钮、输入、工具条**） | workbench-base.css:32 |
| `--radius-inner` | 10px | workbench-base.css:33 |
| `--radius-lg` | 12px | workbench-base.css:34 |
| `--radius-edge` | 14px（**dialog 弹层**） | workbench-base.css:35 |
| `--radius-card` | 20px（**基础卡片**） | workbench-base.css:36 |
| `--radius-pill` | 9999px | workbench-base.css:37 |
| renderer 全局 `--radius` | 0rem（组件各自带类） | index.css:237 |

foundations.md:19：「控件、头像、状态标签各用自己的尺寸和圆角，**不把卡片参数套到全部组件**」。

### 1.3 阴影（克制到发丝线）

| token | 值 | 出处 |
|---|---|---|
| `--shadow-minimal` | `0 0 0 1px rgba(23,24,26,.08)`（**纯 1px 细环，无投影**） | workbench-base.css:27；renderer 同义 index.css:142-144 |
| `--shadow-middle` | 同 minimal（POO-434 后退化） | workbench-base.css:28 |
| `--shadow-panel` | `0 20px 44px rgba(23,24,26,.14), 0 3px 9px rgba(23,24,26,.06)`（**只给浮层**） | workbench-base.css:29 |
| `--shadow-modal-small` | 浮层轻投影（renderer） | index.css:149-158；packages/ui 同名 index.css:69-77 |

POO-434 注释（index.css:135-137）：「卡片/按钮/输入框/工具条的阴影值一律退成 1px 细线；浮层保留很轻投影」。

### 1.4 字号与布局密度

| 项 | 值 | 出处 |
|---|---|---|
| 基准字号 | html 15px | workbench-base.css:45；index.css:236 |
| 页面 h1 | 22px / 700 / -0.03em | workbench-base.css:124 |
| 首页 hero h1 | clamp(30-38px) / 750 / -0.055em | workbench-base.css:136-142 |
| 区块 h2 | 20px / 720 / -0.03em | workbench-base.css:206-210 |
| 卡片题 h3 | 15px / 720（home 网格 16px） | workbench-base.css:370-377 |
| eyebrow 小标 | 11px / 500 / 大写 / +0.75px 字距 / fg-50 | workbench-base.css:122 |
| 描述行 | 13px / fg-60 / 行高 1.5 | workbench-base.css:126-127 |
| 工作区容器 | max-width **1260px**，padding **46px 44px 72px** | workbench-base.css:121 |
| 区块间距 | `.section` margin-top 34px；section-header 下距 18px | workbench-base.css:182-190 附近（`.section`/`.section-header`） |
| 卡片网格 | 3 列，gap 16px | workbench-base.css:223-227 |
| 顶栏 | 高 64px，页签高 36px | workbench-base.css:62-80（`.workbench-bar`/`.tab`） |

---

## ② 按钮与卡片体系（真实样式）

### 2.1 按钮（三条并行体系，按页面归属选）

**A. 产品面 CSS（连接器市场/详情这类外层页面用它）** `workbench-base.css`：

| 变体 | 真实样式 | 出处 |
|---|---|---|
| `.button`（次级/默认） | min-height **32px**；padding 0 12px；**边框 1px var(--border)；透明底**；圆角 8px；字号 **12px**/500；hover `--fg-5` 底 | workbench-base.css:573-575 |
| `.button.primary`（主） | **accent 实底 + 白字**（边框同 accent）；hover = accent 86% 混黑 | workbench-base.css:577, 1030 |
| `.button.danger` | destructive 实底白字 | workbench-base.css:578 |
| `.button.quiet` | 28px 高的小按钮 | workbench-base.css:579 |
| `.card-action` | 卡片角上动作：30px 高、描边、radius-sm；hover 边框/文字变 accent | workbench-base.css:455-473 |
| 生产 Tailwind 等价 | `clientWorkbenchPrimaryClassName` = `min-h-[32px] rounded-lg border-accent bg-accent text-[14px] font-medium`，次级 = `border-border bg-transparent`，危险 = destructive 实底 | `apps/electron/src/renderer/components/ui/client-workbench.ts:19-21` |

**B. renderer Button（助手面/聊天侧）** `apps/electron/src/renderer/components/ui/button.tsx`：

- **default（主）= 墨黑底 `bg-foreground text-background`**，不是紫（button.tsx:11-12）
- outline = `border-foreground/15 bg-background`（:15-16）；secondary = `bg-foreground/5`（:17-18）；ghost = `hover:bg-foreground/3`（:19）
- 高度：default `h-9`（36px）、sm `h-8`（32px/text-xs）、lg `h-10`、icon `size-9`（:22-27）
- 真实飞书连接弹窗（LarkConnectDialog）全程用 `variant="outline" size="sm"`（`components/messaging/LarkConnectDialog.tsx:121-215`），连「保存」都是 outline——**Polo 的弹层主按钮经常就是低调的描边按钮**

**C. Onboarding 按钮**（最接近「授权流程」场景）：Back/Continue 都是 `flex-1 max-w-[320px] rounded-lg shadow-minimal`（`components/onboarding/primitives.tsx:246-250, 269-273`）——**即使是向导主按钮也不做通栏，最宽 320px**。

**按钮使用规则（从代码归纳）**：
1. 一个视口只有一个 accent 实底主按钮；其余全部描边/ghost/文字。
2. 主按钮高度 28–36px、圆角 8px、padding 12px——**小而 compact，没有大 hero 按钮**。
3. 选择态/分段控件选中 = 墨黑实底（renderer default）或 accent-soft 底 + accent 字（产品面选中导航），开关选中 = 墨黑（见 ③ 实测）。
4. 焦点可见性 = `outline: 3px solid color-mix(accent 24%)` + offset 2px（workbench-base.css:48-49）。

### 2.2 卡片

| 卡片 | 真实样式 | 出处 |
|---|---|---|
| `.product-card` / `.result-card` / `.detail-card` | padding **20px**；**1px var(--border)**；圆角 **20px**；`--surface` 白底；`--shadow-minimal`（1px 细环） | workbench-base.css:257-267 |
| 卡片 hover | 边框 `fg-20`（home 网格）/ accent 42% 混边框，**上浮 1–3px** + shadow-middle | workbench-base.css:276-286 |
| `.utility-card` | 13px 圆角、14px 16px 内距、82px 最小高 | workbench-base.css:503-521 附近（`.utility-card`） |
| `.dialog` | `min(520px,100%)`；1px border；**radius-edge 14px**；白底；**shadow-panel**；header 20px 内距 + 16px/600 标题；footer 右对齐 gap 8px | workbench-base.css:747-753 |
| 生产 Tailwind 弹窗 | `clientWorkbenchDialogClassName`：`rounded-2xl border-border bg-surface shadow-modal-small`，title 16px，description 14px，footer 上边框右对齐 | client-workbench.ts:12-13 |
| 设置卡 | `rounded-xl bg-background shadow-minimal`（无描边，发丝环代替） | `components/settings/SettingsCard.tsx:35` |

**卡片禁止**：彩色大圆角自造卡、双层投影、20px 圆角套按钮、灰蓝画布（foundations.md:19-21 明文）。

### 2.3 页签

| 形态 | 真实样式 | 出处 |
|---|---|---|
| 顶栏页签 `.tab` | 高 36px、圆角 9px、默认 fg-50 12px 字；hover surface-strong 底；**active = 白底 + shadow-minimal 细环** | workbench-base.css:79-81 |
| renderer Tabs | TabsList = `h-9 rounded-lg bg-muted p-1` 灰轨；trigger active = `bg-background + shadow` 白 pill | `components/ui/tabs.tsx:15, 31` |
| 选中导航项（左栏） | **accent-soft 浅紫 wash + accent 字 + 2px accent 左条** | ③ 实测；POO-105 合同 foundations.md:32「选中用强调色 9% 背景 + #392d65 文字」 |

### 2.4 状态徽标 / 状态点

| 形态 | 真实样式 | 出处 |
|---|---|---|
| `.status` 徽标 | **soft 底（10% tint）+ 语义字色**：good=success、info=info、bad=destructive、neutral=`fg-5 底 + fg-60 字` | workbench-base.css:420-453 |
| `.row-state` | 纯字色不带底：good 绿 / bad 红 / stopping info | workbench-base.css:838-841 |
| `.status-dot` | 7px 圆点，默认 fg-40；running = success 点 + `0 0 0 3px success-soft` 光环 | workbench-base.css:99-100 |
| SourceStatusIndicator（连接状态专用） | connected=`bg-success`、needs_auth=`bg-info`、failed=`bg-destructive`、untested=`bg-foreground/40`；尺寸 xs 6px / sm 8px / md 10px；connected 带 ping 动画 | `components/ui/source-status-indicator.tsx:34-77` |
| Badge 原子件 | `rounded-md border px-2.5 py-0.5 text-xs font-semibold`；default=墨底、secondary=`fg 5% 底` | `components/ui/badge.tsx:5-22` |
| 测试成功反馈 | `text-success-text` + 3.5 号 Check 图标，**纯文字行**（LarkConnectDialog.tsx:186-190）；失败 = `text-destructive` + X（:191-194） | — |

**「已连接」的正确画法**：`success-soft`（10%）底 pill + `success` 字 + 可选 7px 绿点；或绿点 + 灰字。**不是** mint/翠绿实色块。

### 2.5 输入类

| 件 | 真实样式 | 出处 |
|---|---|---|
| Input | `h-9 rounded-md border-foreground/15 bg-transparent px-3`，focus ring `foreground/30` | `components/ui/input.tsx:13` |
| 登录字段 | 44px 高、圆角 10px、`--fg-3` 底、1px border | workbench-base.css:798 |
| 密钥输入 | `SettingsSecretInput`（带显隐切换） | `components/settings/SettingsSecretInput.tsx`（LarkConnectDialog.tsx:24 引用） |
| 设置区块 | SettingsSection（title+description+action）、SettingsRow（`px-4 py-3.5`，hover `bg-muted/70`）、SettingsGroup 小标题 12px 大写 | `components/settings/SettingsSection.tsx:46-96`、`SettingsRow.tsx:55-59` |

---

## ③ 用户认可画面的实际气质（pa wb-v2 + notif-candidate 实测）

样本：`main/.tmp/pa-candidate/shots/wb-v2/full/`（pa-w3-a、pa-w1-a、pa-w3-b-fail、pa-detail-v2）
与 `main/.tmp/notif-candidate/shots/wb/full/`（b-mix、k-open、b-n4b-new）。括号内为 patch 实测色值。

**主按钮实际长什么样**
- 「立即运行」（pa-w3-a）：accent 紫 **`#8a75cd`**（= renderer accent oklch(0.62 0.13 293) 的换算值），**约 90×26px 的小按钮**，圆角约 7–8px，白字约 12px，紧贴标题行右侧——不是页面中央的大按钮。
- 「存为事实 (3)」（b-mix）：`#836dca`（同族 accent，截图压缩偏差），约 125×28px，带 14px 图标 + 计数，圆角 8px。
- **开关 toggle 选中 = 墨黑 `#17181a`**（pa 列表里的开关），不是紫。
- 顶栏/列表选中项 = **accent-soft 浅紫 wash `#f2f0fb`** + accent 字 + 2px 左紫条（pa 左栏「自动任务」、notif 选中会话）。

**卡片实际什么色底什么边框**
- 纯白 `#ffffff` 底 + **发丝线边框（实测 `#ededed`，≈border token）**，圆角约 12px，无可见投影；卡片内不再垫灰底。
- 信息表（「重复 / 错怎么办」两行）也是同一张白卡 + 内部分隔。

**页面标题层级**
- 详情页头：图标 chip（accent-soft 底 + accent 图标）+ **16–18px/700 标题** + 12px 灰色元信息行。
- 区块标题（「什么时候运行 / 要做什么 / 运行记录」）：15–16px/700 墨字，右侧可挂 ghost 小按钮（「编辑」= fg-5 底小 pill）。
- 生产规范值：页面 h1 22px/700、区块 h2 20px/720（见 ①1.4）。

**状态用什么色**
- 成功 = 绿**字**（「做成」实测 `#128d2e` ≈ renderer success）不带底；失败 = 红**字**（「没跑成」实测 `#e8111c` ≈ renderer destructive）+ **灰色原因行**（「飞书登录过期了，需要你重新登录」）。
- 恢复动作 = 右侧**紫色文字链接**（「去看看 / 重跑这一次」），不是按钮。
- 列表状态点 = 6–7px 小圆点：绿=正常、橙=警示（每月账单）、灰=停用、红=失败。
- 徽标 = `fg-5` 灰底小 pill（「小李创建」），计数徽标只有通知铃铛上的红色数字角标。

**留白密度**
- 画布 1260px 上限、44px 左右留白；区块间距约 34px；列表行高约 44–56px；卡片内距 20px；正文 13px、辅助 11–12px。整体**疏朗但行距紧凑，绝无大色块分隔**，分界全靠发丝线。

**气质关键词**：纸感、发丝线、轻投影只给浮层、紫色只点缀（选中态 + 唯一主按钮 + 文字链接）、状态用字色/小点不用色块、图标 chip 用 soft tint 底。

---

## ④ connector-candidate 违规清单（逐条：错在哪 → 应该是什么）

样本：`main/.tmp/connector-candidate/shots/`，全部 1440×900。像素实测值已标注。

### 4.1 `feishu-auth-page.png`（问题最重）

1. **通栏大紫按钮「开通并授权」**（约 600×36px，实测 `#8a75cd`）
   错：Polo 全仓库没有通栏业务按钮；连 onboarding 向导主按钮都封顶 `max-w-[320px]`（onboarding/primitives.tsx:247,271）；产品面主按钮是 compact 的 min-h-32/px-12（client-workbench.ts:19；workbench-base.css:573,577）。
   → 应为：**紧凑 accent 按钮**（min-h-32px、px-12、rounded-lg、12–14px 字），放在 actions 区右对齐或居中，gap-8 配次级按钮（dialog-footer 模式，workbench-base.css:752）。

2. **自造步骤条**（亮绿填充圆 ✓ + 紫色填充圆 ③）
   错：mint/翠绿填充圆不在任何 token 里（success 产品面=#2d8a5b）；大色块步骤圆在 Polo 无此组件。
   → 应为：Polo 无步骤条组件时，用**字色状态**表达：完成步 = success 字色/Check 图标（fg 弱化），当前步 = accent 字/描边圆；或直接复用 onboarding 的 64px 图标位（primitives.tsx:64）+ 灰色小标。禁止引入新绿色。

3. **mint 绿勾选方块清单**（实测块底 `#e6f3e9`）
   错：勾选/选中控件在 Polo 是 **accent 紫**（notif 认可画面 b-mix 的 checkbox 即紫色）或墨黑 toggle；mint 绿是自造第三种绿。
   → 应为：权限清单用真实模式——`dialog-row` 行式清单（workbench-base.css:756-757）或 AuthRequestCard（`components/chat/AuthRequestCard.tsx`，授权范围四形态已存在）；勾图标用 accent（accent-soft 底 + accent 图标，同 `.app-art` 模式 workbench-base.css:332-337）。

### 4.2 `feishu-detail.png` / `feishu-detail-tabs.png`

4. **「已连接」mint 绿徽标**（实测底 `#ddebdf`、字深绿 `#17471d`）
   错：绿过亮过饱和，且底色约为 18% tint，超出 success-soft 10% 规范（workbench-base.css:22）。
   → 应为：`success-soft`（10%，#eaf3ef）底 + `success`（#2d8a5b）字 + 7px 绿点（.status.good workbench-base.css:439 + .status-dot :99-100）；或直接 SourceStatusIndicator 绿点（source-status-indicator.tsx:40-44）。

5. **主按钮颜色与市场页不一致**：详情页「放进项目资料库」是 accent 紫（`#8a75cd`），市场页「连接」却是纯黑 `#17181a`——同一功能两种主按钮色，正是「颜色乱」的直接来源。
   → 应为：统一到产品面规范：**连接/放进资料库 = accent 主按钮**（client-workbench.ts:19）；墨黑按钮属助手面 Button default（button.tsx:12），不要混进产品面。一个页面只留一个 accent 实底。

6. **页面标题偏小**：「飞书」约 17px，低于产品面 h1 22px/700/-0.03em + 13px fg-60 描述的规格（workbench-base.css:121-127）。
   → 应为：`app-page-heading` 结构：22px h1 + 一句话描述 + 右侧 heading-actions。

7. （tabs 变体做对了的部分，供确认）灰轨白 pill 的分段页签符合 renderer Tabs（tabs.tsx:15,31）✓；但「12px 灰字标注『对照示意』」是 mock 专用说明，生产不该出现。

### 4.3 `market-categorized.png`

8. **「连接」按钮 = 纯黑 `#17181a` 实底**（实测）
   错：见第 5 条——与详情页 accent 主按钮同功能不同色；且纯黑比 token 墨色更重。
   → 应为：accent 主按钮（同 clientWorkbenchPrimaryClassName），或最低限度用 `.button` 描边款（workbench-base.css:573）保持全页一致；禁止黑/紫混用。

9. **图标块过重**：48px 高饱和品牌圆 logo。
   错：Polo 的 `.app-art` 是 **38px（home 网格 42px）+ soft tint 底**（workbench-base.css:297, 332-337）；品牌色可保留（component-inventory.md:72「品牌图标写死颜色」），但尺寸应收敛。
   → 应为：42px 内图标 + 圆角 13px（home-app-grid app-art :297-301），第三方品牌 logo 原色放置即可，不再放大加饱和底。

10. （做对了的，保留）白卡 + 发丝线 + 大圆角 ✓；「未连接」灰字 ✓（对齐 .row-state neutral）；前提小字 11px fg-50 ✓（对齐 source-line）；顶栏「连接器」页签图标 chip = accent-soft 底 + accent 图标（实测 chip 底 `#efecf8` ≈ accent 12% 混白）✓。

### 4.4 `wechat-qr.png`

11. **遮罩过黑**：实测 `#7d7d7d`（≈50% 纯黑），规范是 `--overlay` = fg 42%（workbench-base.css:26，换算约 `#9b9c9c`）。
    → 应为：使用 `--overlay` token（renderer Dialog 默认 `bg-black/50` 是助手面值，dialog.tsx:40；产品面用 clientWorkbenchOverlayClassName = `var(--overlay)`，client-workbench.ts:14）。

12. **弹层结构自造**：居中图标 + 大标题 + 无 footer，无标题/描述层级。
    → 应为：真实 QR 弹层已有生产样板——WhatsAppConnectDialog（`components/messaging/WhatsAppConnectDialog.tsx:99-141`）：`DialogContent sm:max-w-[480px]` + DialogTitle/Description + 状态行（Spinner/`text-success` Check）+ 二维码放 `rounded-lg bg-white p-4` + 错误态 = `border-destructive/30 bg-destructive/10 text-destructive`。微信品牌绿图标 ✓ 可保留（品牌资产不参与 currentColor，component-inventory.md:72）。
    同类真实参考：LarkConnectDialog（`components/messaging/LarkConnectDialog.tsx`）= App ID + App Secret + 地域选择 + Test→Save 门控——飞书连接弹层应直接对齐它。

### 4.5 共性根因（给下一班的人三句话）

1. **全 mock 集主按钮色不统一**（黑 `#17181a` / 紫 `#8a75cd` / mint 绿点缀混用）→ 一套页面锁定一种主按钮 = 产品面 accent，其余全是描边/ghost。
2. **发明了 Polo 没有的组件**（通栏大按钮、绿色步骤圆、mint 勾选块）→ 先在 ⑤ 的清单里找真实组件，找不到就用「白卡 + 发丝线 + 字色状态」拼。
3. **绿色系失控**（mint 徽标、翠绿步骤、深绿勾）→ 全页绿只允许一个来源：success token（产品面 `#2d8a5b`），且以 soft tint + 字色形式出现。

---

## ⑤ 在对话里建连接器页面时应复用的真实组件清单

import 别名：`@/` = `apps/electron/src/renderer`；`@polo-ai/ui` = `packages/ui`（src/index.ts 导出）。

| 用途 | 组件 | import | 出处 |
|---|---|---|---|
| 按钮（助手面/弹窗） | `Button`（default/outline/secondary/ghost × sm/default） | `import { Button } from '@/components/ui/button'` | button.tsx:42 |
| 按钮类常量（产品面页面） | `clientWorkbenchPrimaryClassName` / `clientWorkbenchButtonClassName` / `clientWorkbenchDestructiveClassName` | `import { ... } from '@/components/ui/client-workbench'` | client-workbench.ts:19-21 |
| 弹窗 | `Dialog / DialogContent / DialogHeader / DialogTitle / DialogDescription / DialogFooter`；产品面壳用 `clientWorkbenchDialogClassName` | `import { Dialog... } from '@/components/ui/dialog'`；常量 from '@/components/ui/client-workbench' | dialog.tsx；client-workbench.ts:12-13 |
| 页签 | `Tabs / TabsList / TabsTrigger / TabsContent` | `import { Tabs } from '@/components/ui/tabs'` | tabs.tsx:55 |
| 徽标 | `Badge`（default/secondary/destructive/outline） | `import { Badge } from '@/components/ui/badge'` | badge.tsx:39 |
| 连接状态点 | `SourceStatusIndicator`（connected/needs_auth/failed/untested） | `import { SourceStatusIndicator } from '@/components/ui/source-status-indicator'` | source-status-indicator.tsx:79 |
| 输入 | `Input` | `import { Input } from '@/components/ui/input'` | input.tsx:20 |
| 密钥输入 | `SettingsSecretInput` | `import { SettingsSecretInput } from '@/components/settings'` | settings/index.ts（LarkConnectDialog.tsx:24 同款引用） |
| 设置区块/行 | `SettingsSection / SettingsGroup / SettingsCard / SettingsRow` | `import { SettingsSection, SettingsCard } from '@/components/settings'` | SettingsSection.tsx:46、SettingsCard.tsx:29 |
| 空状态 | `Empty / EmptyMedia / EmptyTitle / EmptyDescription` | `import { Empty } from '@/components/ui/empty'` | empty.tsx |
| Loading | `Spinner`（3×3 方块，继承字号/currentColor） | `import { Spinner } from '@polo-ai/ui'` | packages/ui/src/components/ui/LoadingIndicator.tsx（component-inventory.md:14） |
| 浮层提示 | `Tooltip / TooltipContent`；菜单 `StyledDropdown` | `import { Tooltip } from '@polo-ai/ui'` | packages/ui/src/components/tooltip.tsx；StyledDropdown.tsx |
| 图标 | lucide-react 直接 import（高频 Check/X/ChevronRight/ChevronDown） | `import { Check } from 'lucide-react'` | component-inventory.md:69 |
| **飞书连接真实样板** | `LarkConnectDialog`（App ID+Secret、地域选择、Test→Save 门控、outline sm 按钮） | `import { LarkConnectDialog } from '@/components/messaging/LarkConnectDialog'` | LarkConnectDialog.tsx:42 |
| 扫码连接真实样板 | `WhatsAppConnectDialog`（QR 状态机、状态行、错误框） | `import { WhatsAppConnectDialog } from '@/components/messaging/WhatsAppConnectDialog'` | WhatsAppConnectDialog.tsx:99 |
| 会话内授权卡 | `AuthRequestCard`（授权范围/凭据四形态 + pending/completed/cancelled/failed 状态机） | `import { AuthRequestCard } from '@/components/chat/AuthRequestCard'` | components/chat/AuthRequestCard.tsx（component-inventory.md:102） |
| 主题样式 | 共享 Tailwind 主题 | `@import "@polo-ai/ui/styles";` | packages/ui/src/styles/index.css:1-7 |

**禁用清单（本次跑偏来源）**：自造通栏按钮、绿色步骤圆、mint 勾选方块、黑/紫主按钮混用、发灰蓝画布、卡片重投影、把 20px 卡片圆角套到按钮上（foundations.md:19-21）。

**Token CSS 引用**（如需在 mock HTML 里直接取值）：
- 产品面：`.agents/skills/polo-ai-client-design-system/assets/tokens/workbench-base.css`（:1-40 全部 token）
- renderer：`apps/electron/src/renderer/index.css`（:113-260 light；:282 起 dark）
- 预览页：`assets/tokens/token-preview.html`（build-token-preview.py 生成，SKILL.md:106）
