# Polo 组件素材使用索引（可再生展示与生产落点）

版本：`native-materials-r4-dev-aligned-20261023`。本文是 Skill 的维护源（登记于 `references/design-system.json` sources），由 `docs/mvp-complete-flow-hifi/tools/check_design_system.py` 校验其与 playground 注册的一致性。

## 定位与边界

- 生产组件留在所属代码模块，**通过真实 import 复用**；本文只给入口，不复制实现。
- 组件「可浏览」的权威方式是**可再生展示**：renderer playground 与 Skill 内当前实现基线组件画廊都直接 import 生产组件渲染，改组件即改展示。
- 下列素材**不是组件库**，不得当作完整组件实现来源：
  - `assets/components/*.js`（4 个）——原型共享行为脚本（Header 滚动线、空间切换序列/进度、圈子回执反馈），生产须接真实状态/服务，不移植模拟结果。
  - `docs/reports/2026-10-18-polo-design-component-library.html`——一次性手工组装展示快照（token 为逐值副本，会漂移），只作历史参考。
  - `design-demos/polo-client-source-baseline/components/index.html`——r12 之前的历史冻结画廊（旧 oklch token），非当前生产 React 证据。
  - `design-demos/polo-chat-options/`、`design-demos/polo-stage4-change-map/`——历史提案快照，非 authority。

## 可再生展示：renderer playground 与 Skill 内基线

两条可再生展示通道，分工不同，都直接 import 生产组件（展示自动跟随组件变更）：

- **renderer playground**（交互调参台）：`bun run electron:dev` 后打开 `http://localhost:5173/playground.html`，左侧按分类选择组件，支持变体切换与可调尺寸预览。注册协议见 `apps/electron/src/renderer/playground/registry/types.ts`（`ComponentEntry`），注册中心 `registry/index.ts`。
- **当前实现基线**（Skill 内离线场景，`assets/source-baseline/`）：统一入口 `assets/source-baseline/index.html`（三层导航 + 生成/验证记录），场景目录 `assets/source-baseline/entries/baseline.html`。其中**第二层组件画廊**（`entries/baseline.html?scene=components-gallery`，file:// 可开）按 Settings/聊天业务/Onboarding 三组收列生产组件卡与变体，每卡标注生产落点，渲染协议与 playground 注册同源（默认打开 Settings 分组；布局 guard 只抑制自动聚焦滚动，用户滚动立即接管）。由 `tools/source-baseline/build.py` 单向生成（tsc 真实类型检查 → vite 场景提取与打包 → 产物落位），fixture 只替换后端数据、不改组件；再生一致性由 check_design_system.py 强制（真实输入指纹 + 输出逐字节再生，非 HEAD 等值）。地址支持 `?scene=ID` / `#scene=ID`，`&pure=1` 为纯页面模式。

按产品区域的覆盖矩阵（区域 → Skill 内场景 → 生产文件）：

| 区域 | Skill 内场景（`assets/source-baseline/entries/baseline.html?scene=`） | 生产文件 |
|---|---|---|
| 登录 | `login-browser` / `login-browser-waiting` / `login-browser-disabled` / `login-error`（真实 OnboardingWizard 外层壳，含 useClientMaterialScope 材质画布） | `components/onboarding/OnboardingWizard.tsx` + `AdminLoginStep.tsx`/`BrowserLoginStep.tsx` |
| 工作台整页 | `workspace-home` / `workspace-assistant-tab` / `workspace-circle-detail`（真实 TabShell+TopBar+ClientHomeRouter，首页→圈子→详情产品路由；`workspace-assistant-tab` 经 openApp(POLO_APP_DEFINITION) 激活真实助手标签页） | `tab-browser/TabShell.tsx` + `app-shell/TopBar.tsx` + `circles/ClientHomeRouter.tsx` + `context/ClientPageContext.tsx` |
| 工作台首页 | `home-page`（正常应用目录 + 圈子关系，异常态另列于目录 fixture 说明） | `tab-browser/HomePage.tsx` |
| 圈子列表 | `circles-list`（付费+免费两条样例） | `circles/MyCirclesPage.tsx` + `MemberCircleRow.tsx` |
| 圈子详情 | `circle-detail-content` / `circle-detail-updates` / `circle-detail-subscription`（可读订阅周期+续费预览契约） | `circles/CircleDetailPage.tsx` + `CircleSubscriptionPanel.tsx` |
| 助手 | `chat-input-container` / `chat-turn-card` / `chat-turn-card-tasks`（整体复用 playground chat 注册的 wrapper/mockData 协议）；`assistant-conversation` / `assistant-conversation-streaming`（真实 NavigationProvider→ChatDisplay 装配，与 App.tsx renderPolo 同组合）、`assistant-session-list`（真实 SessionList + 会话 fixture）、`product-space-skills-dialog`（管理技能对话框，实现事实登记；产品验收仍暂缓） | `playground/registry/chat.tsx` 消费的 InputContainer/TurnCard 生产组件；`app-shell/ChatDisplay.tsx` + `app-shell/SessionList.tsx` + `product-space/ProductSpaceSkillsDialog.tsx` |
| 设置 | `settings-<注册表 key>`；完整集合见 baseline-manifest.json，另有账号安全未登录态 | `pages/settings/settings-pages.ts` + `pages/settings/*.tsx`（注册表自动遍历，不手抄场景目录） |

Settings 分类注册（`registry/settings.tsx`，与本文联动校验；id 集合必须与下面列表一致）：

- `settings-unified-controls` — OptionSelect / WorkbenchSelect（共享键盘选择、工作台与 renderer 主题、长文本与禁用态）
- `settings-page-preview` — 整页拼装（registry `PageDemo` 组合展示示例，import `@/components/settings` 真组件；非直接 import `pages/settings`）：Section + divided Card + 行控件 + danger 区 + Footer
- `settings-section` — SettingsSection（default/danger 变体）
- `settings-toggle` — SettingsToggle（含禁用态）
- `settings-select` — SettingsSelect / SettingsSelectRow
- `settings-menu-select` — SettingsMenuSelect（含描述、超 8 项自动搜索）
- `settings-segmented-control` — SettingsSegmentedControl（sm/md）
- `settings-segmented-card` — SettingsSegmentedControlCard（2-4 列卡片段）
- `settings-radio-group` — SettingsRadioGroup / SettingsRadioCard（选中展开 expandedContent）
- `settings-input` — SettingsInput / SettingsInputRow（含 error 态）
- `settings-secret-input` — SettingsSecretInput（显隐切换）
- `settings-textarea` — SettingsTextarea（字数计数）
- `settings-row-divider-group` — SettingsRow / SettingsDivider / SettingsGroup 原语

相邻可参考的既有注册：`messaging-settings-page`（messaging 设置整页，间接展示 SettingsSection/SettingsCard 的真实组合，`registry/messaging.tsx`）；onboarding 登录步骤（`registry/onboarding.tsx`，对应 AdminLoginStep/BrowserLoginStep）。

## 生产组件消费

- 设置页组件：`@/components/settings`（导出面 `apps/electron/src/renderer/components/settings/index.ts`）；页面消费方 `apps/electron/src/renderer/pages/settings/*`（`settings-pages.ts` 注册表子页，当前集合以源码和生成 manifest 为准，自动保存 500ms debounce）。
- 应用侧原子基元：`apps/electron/src/renderer/components/ui/`（button/badge/input/switch/dialog/popover/select/dropdown-menu/table/avatar/empty 等 shadcn 式基元 + DataTable/EntityList 等复合件）。
- 共享技术组件库：`@polo-ai/ui`（`packages/ui/src/index.ts`，约 108 个导出：Spinner、Tooltip、Drawer、TurnCard 体系、Markdown/overlay/code-viewer 等）。
- 工作台样式桥梁（产品面 skill token → renderer）：
  - `apps/electron/src/renderer/lib/client-workbench-style.ts` — Vite `?raw` import Skill 两份 token CSS，解析 `:root` 生成派生别名；缺 `--surface/--shadow-panel` 即抛错。
  - `apps/electron/src/renderer/components/ui/client-workbench.ts` — Dialog/Menu/Button 组合类常量。
  - 注意两套 token 体系不可混用：renderer `index.css` 是 oklch 相对色（助手/全局），Skill 两份 CSS 是十六进制语义色（产品面）；对照见 `references/component-inventory.md` §7。

## Skill 合同组件 ↔ 生产落点 ↔ 展示入口

落点坐标继承 `references/component-inventory.md` §4（2026-10-18 dev@e7c0e6bd 只读登记；复用前按当前工作树核对）：

| Skill 合同组件 | 生产落点 | 可再生展示 |
|---|---|---|
| 登录表单 | `components/onboarding/AdminLoginStep.tsx` + BrowserLoginStep | playground `registry/onboarding.tsx`；页面基线 P-M01-* 与 login-browser 系列 |
| 工作台顶栏 | `components/app-shell/TopBar.tsx` + `product-space/ProductSpaceSwitcher.tsx` | 页面基线 P-M03-HOME-*（无独立 playground 注册） |
| 工作区布局 | `tab-browser/HomePage.tsx` / `circles/MyCirclesPage.tsx` / `CircleDetailPage.tsx` / `ClientHomeRouter.tsx` | 页面基线各整页场景 |
| 应用卡 | `components/tab-browser/MemberAppCard.tsx` | 页面基线 P-M03-HOME-PERSONAL / P-M07-DETAIL-* |
| 首页目录 | `components/tab-browser/HomePage.tsx` | 页面基线 P-M03-*（含 9 种系统态） |
| 圈子统一列表 | `circles/MyCirclesPage.tsx` + `MemberCircleRow.tsx` | 页面基线 P-M07-LIST / P-M07-EMPTY |
| 圈子详情分区 | `circles/CircleDetailPage.tsx` + Content/Updates/Subscription | 页面基线 P-M07-DETAIL-* |
| 确认对话框 | `circles/LeaveCircleDialog.tsx` | 页面基线 P-M07-LEAVE* |
| 系统态与恢复 | `product-space/ProductSpacePreparationScreen/ErrorScreen` + `ProductSpaceSwitchDialog.tsx` | 页面基线 P-M01-PREP* / P-M07-RETURN* 等 |
| 浏览器交接 | `tab-browser/WebAppView.tsx` + CircleReturnPanel | 页面基线 P-M07-RENEW* / P-M09-BROWSER*（主 manifest） |
| 微透材质表面 | 挂载层 `data-client-material` 标记 + `lib/client-workbench-style.ts` | `assets/prototypes/poo105-materials/approved-r5.html`（固定快照）+ token-preview 交互态区 |

## 新增/更新组件展示的规则

1. 生产组件变更无需复制实现；playground 直接 import。离线画廊必须重新运行 `tools/source-baseline/build.py` 并 `--check`，导出不会自动更新。
2. 新增 Settings 分类条目：加进 `registry/settings.tsx` 并同步更新本文「Settings 分类注册」id 列表（检查器强制一致）。
3. 新分类条目（非 Settings）：在 `registry/index.ts` 注册并在 `registry/types.ts` 的 `Category` 与 `categoryOrder` 登记；本文只需在「相邻可参考」提一句。
4. 禁止把生产组件实现复制进 Skill assets 或任何展示 HTML。

原生候选继续 import 原模块；任务内叶子副本的 alias、providers、fixture 和导出命令见 [native-reuse.md](native-reuse.md)。样式来源/预览见 [style-usage.md](style-usage.md)。


## POO-162 选择控件与菜单复用（2026-10-27）

- 复选框复用 `@polo-ai/ui/ui/checkbox`：原生 input 保留 label、表单、checked/onChange/ref 语义，外观由当前主题统一；卸载保留数据和 Markdown 只读清单共用。只读清单点击不改动选中状态。

- 单值选择复用 `@polo-ai/ui/ui/select` 的 Radix 基元；简单 options/value 场景用 `@polo-ai/ui/ui/option-select`。支持空值、禁用项、键盘导航、Escape 取消与焦点返回；对外值与内部 Radix key 分离。设置现有 Select 导入路径是兼容再导出，不维护第二实现。
- 首页/圈子使用 `components/ui/workbench-controls.tsx` 的 `WorkbenchSelect`。账号菜单根层和所有子层分别使用 `WorkbenchMenuContent` / `WorkbenchMenuSubContent`，每个 portal 都消费既有工作台 token adapter、44px 行、14px 面板圆角和相同焦点/悬停样式。空间切换保留身份、角色、当前项和不可切换语义。
- 助手表单、浏览器实例选择、日期年月下拉复用 renderer 主题，不向助手或第三方 App 全局注入工作台配色。日期控件的 hidden select 只保留 DayPicker change-event 契约，不展示原生弹出菜单；开发 playground 参数编辑器的原生 select 不属于客户端产品面。
- 普通下拉动作菜单与右键菜单保留各自 Radix 语义，统一间距、悬停、子菜单间隔和可滚动高度。命令搜索、提及、模型搜索保留适用的搜索/树形交互；OS 菜单、文件选择和第三方应用内部不替换。
- 展示：`settings-unified-controls` 注册卡（启用/禁用）及 `workspace-home` 的账号多级菜单。验证应打开各级 portal，检查同主题字体/行高/颜色、键盘选择/取消、长标签与 800×600 边界；截图不等于真实空间切换或支付验收。

## 视口浮层锚定防呆规范（POO-196 体验闭环，2026-11-06）

- 背景：聚焦面板带 `client-material-reading` 材质（`backdrop-filter: blur(var(--client-material-blur))`——非 none 的 backdrop-filter 即成立，POO-434 §13.15 起纯色主题该令牌为 0px 但包含块效应不变），面板/壳层还普遍挂 container-type（`@container/panel`、`@container/shell`）。这两类祖先都会成为 `position: fixed` 后代的包含块（前者按 Filter Effects 规范，后者按引擎实现），fixed 浮层一旦渲染在其子树内，left/bottom 视口坐标就被改挂到面板盒子——POO-196 验收中 @ 候选/斜杠/# 标签菜单整体飘到输入框右侧即此成因（真机归因：仅关 backdrop-filter 即恢复）。
- 规则：新增或调整视口定位（fixed + 视口坐标）浮层时，默认经 `renderer/components/ui/viewport-portal.tsx` 的 `ViewportPortal` 挂到 body；`useCloseOnViewportResize` 负责视口/布局变化时关闭旧锚，`clampFloatLeft`/`clampFloatBottom` 是统一的视口夹紧（浮层不得溢出视口，光标右侧时取右缘夹紧值）。新建/调整任何祖先的 container-type、contain、transform、filter、backdrop-filter 时，必须检查其子树内 fixed 浮层的实际包含块与锚定，并在真实 Electron 布局（非 jsdom）做几何回归：正常锚点 `abs(menu.left - caret.x) ≤ 40px` 且 `menu.bottom ≈ caret.y - 8`；边缘用夹紧期望值 ±2px；遮罩类浮层需验证覆盖全窗且实际命中层级正确。例外（需要面板局部定位的浮层）必须写明坐标契约并留同等回归。
- 层级：body 直挂浮层沿用语义 z token（panel 50 / dropdown 100 / tooltip 150 / modal 200 / overlay 300），处理遮罩类取 `calc(var(--z-dropdown)-1)` 夹在被挡面与浮层之间，不任意抬 z-index。
- 截图检查清单在常规项外必查：锚点是否在触发处、浮层四边是否可见（未溢出未截断）、遮罩覆盖范围、真实命中（点击落点）层级。

## 遮盖类界面退出通则（POO-392 复查，2026-12-15；本卡范围约束与豁免，2026-12-15 修订）

- 本卡（POO-392 页签导航模型）范围约束：盖住内容区的界面（面板、抽屉、浮层、页内遮罩）默认同时提供三条退出路径——`Esc` 键、点击页签条任意项（页签是壳层的顶层导航，盖层不得拦截它）、以及界面自身的关闭钮；全窗口遮罩（z-modal 级及以上）至少保留 `Esc` + 关闭钮两条，无页签可点的宿主（如独立窗口内）以关闭钮为准。新界面按此默认设计；本规则不构成对全部存量界面的全称判定。
- 已知豁免与后续卡（不按缺陷处理）：无边框项目页签本就没有可见页签条（其盖层退出以 `Esc` + 界面关闭钮为准）；POO107-03 运行中应用关闭确认故意不设角标 X（只有 取消 / 停止并关闭，`Esc` 仍可取消）；弹窗脏数据确认（未保存改动先走确认，不静默丢弃）本卡未全量实现，归后续卡。
- 弹窗统一语义（按现有组件默认行为）：`Esc` = 取消，点击遮罩外面 = 取消；需要脏数据确认的弹窗由各卡按需接入。
- 退出路径只做「关闭/返回上一状态」，不夹带路由跳转或副作用；需要导航的入口（如「前往设置」）是界面内的显式动作，不是退出路径的替代品。
- POO-125 全局设置浮层已退役为设置页签（POO-392），新界面不得再引入盖层式全局面板；新增全局能力优先沿用页签或弹窗既有形态。
