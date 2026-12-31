# POO-585 代码级计划（右侧栏顶部重排）

起草：plan-architect（2026-12-29，基线 origin/main@1de794efb = v0.123.0）。Spec 权威在 POO-585 卡正文；本文件回答卡内「方案评审待钉清单」①–⑬。

## 0. 不变项

- 无页签条的宿主（旧 filePreview 槽 App.tsx:4677、无会话浮层 ProjectAssetPreviewOverlay.tsx:160、对话工具输出浮层 ChatDisplay.tsx:3409/3435/3507、Markdown 块预览）查看器头部原样保留。
- 网页/应用页签的第二行不变（BrowserAreaNavRow.tsx:382-421、:446-472）；应用页签菜单四项不动。
- 原生右键菜单数据源 fileTabContextMenuItems（file-tab-menu-items.ts:188-195 → browser-pane-manager.ts:7331-7380）不动。
- embedded 参数（FileTabContent.tsx:151、PdfPagedViewer.tsx:542）保持原职责（红绿灯留白），不再承担宿主标记。
- 聊天侧 PDF 页宽钳制 .react-pdf__Page{max-width:100%}（renderer/index.css:1455-1465）保持。
- 旧 ZoomControls 组件保留（MermaidPreviewOverlay.tsx:59 仍在用）。
- 现有 testid 尽量不动；只消失三个：browser-area-file-copy、office-preview-fit-width、format-*。

## 1. 十三道待钉逐条定案

① 第二行槽位机制与上下文边界 — React context 作用域的注册表 + portal（不用候选工程的模块级全局 Map：生产主窗口同时挂多个查看器，全局 Map 会把对话浮层的控件传送进右栏第二行）。采纳候选的 createPortal + useSyncExternalStore 机制，改名 ViewerChromeOutlet/ViewerChromePortal（§2.1）。助手接管变灰：不改（变灰只对助手自己的页签生效，BrowserAreaChrome.tsx:124-126）。

② 宿主标记贯穿 — ViewerChromeProvider 只挂在两个有页签条的宿主：RightSidebarPane.tsx:502-571 与 renderer/browser-area.tsx:223-285（独立窗口）；注册表经 BrowserAreaChrome 新 prop viewerChrome 下传并用 Provider 包住 BrowserAreaContent。查看器 useViewerChrome()：null → 渲染自己的头部（无页签条宿主零改动）；非 null → 头部不渲染、控件 portal 进第二行。

③ 缩放快捷键路由 — 复用 ⌘F 的 nudge 模式（路由在渲染侧）。Main 的 dispatchAreaShortcut（browser-area-manager.ts:2261-2269）对 kind==='file-html' 且非渲染文档的页签改发新事件 browser-area:zoom-requested（负载含 action），网页与 polo-file:// 渲染文档仍走 bpm.setTabZoom。渲染侧纯函数 resolveZoomRequestTarget(tab) → 'pdf'|'image'|'office'|'none'，命中则 registry.requestZoom(action)；查看器 useViewerChromeZoom 只响应新请求（不回放挂载前的 n，同 OfficePreview.tsx:250 的 seenRef 纪律）。档位：PDF 用 nextPdfZoomStep（pdf-zoom.ts:47-58）；Office ×1.2；图片 ×1.25。复原：网页=100%、PDF=fit-width（查看器默认）、Office=scale 1、图片=scale 1+translate 0（整图适配）。防双触：唯一属主=Main→nudge；图片查看器自己的 window keydown（useRichBlockInteractions.ts:164-185）在有注册表的宿主关闭（keyboardShortcuts={false}），无注册表宿主保留。Main 各路径已 preventDefault，DOM 收不到第二次。独立窗口：载体监听走同一 dispatchAreaShortcut；nudge to:'all'，由 use-browser-area-sync.ts:258-261 同款会话过滤。

④ 图片适配语义与换装范围 — 适合整页=现有 zoomToFit（容器 90% 整图适配）；适合宽度=scale-1 渲染宽度撑满容器宽（img rect.width / 当前 scale 得 scale-1 宽，再 容器宽/它），translate 归零，钳 0.25–4；无持久适配态（fit=null，与 Office 同口径）。换装范围：ImagePreviewOverlay 全部宿主（文件页签+MarkdownImageBlock+旧槽）统一换 ZoomControl；单独复原键随之消失。

⑤ 页签右键菜单 — 渲染层 Radix ContextMenu（components/ui/context-menu.tsx:344-359）挂在 kind==='file-html' 的页签。条目：复制路径、用默认应用打开（仅 !isFileTabUnboundReference 且 state!=='entry'，同 addressCopyable 守卫）→分隔线→关闭 {{title}}（复用 browserArea.tabStrip.closeTab）。关闭走 onCloseTab(tab.id)=页签 × 路径→Main 现有确认链。网页/应用页签不加。

⑥ 页签弹性宽度与悬停 — 全部页签同待遇（去 max-w-[120px] BrowserAreaTabStrip.tsx:642；computeStripLayout 不改：放得下=自然宽、放不下=均分预算）。悬停 title＝完整文件名＋位置：本机/missing/recovered 用 tab.url 所在目录；项目页签用「项目资料库 · vN」（绑定后 url 是缓存路径，绝不进 title，同 addressTitleFor）；条目/未绑定只给名字；网页/应用维持现状。

⑦ 断点表 — 纯函数 computeViewerChromeLayout(width, caps) 按「预算择优」（§2.3），三档终态对齐工作台定案图 d8-{240,300,400}.png。各查看器现有阈值（PDF 340/320/280、Office 380）只保留给「自带头部」模式。

⑧ PDF 200% 修复 — 根因核实：react-pdf 10.3.0 给 canvas 写内联 style.width，被全局 .react-pdf__Page{max-width:100%} 与 .react-pdf__Page__canvas{max-width:100%;height:auto!important}（index.css:1455-1465）钳回容器宽。修法：PdfPagedViewer 新增 pdf-paged-viewer.css，规则只作用于滚动容器新类 .pdf-paged-viewer-scroll：两条 max-width:none。特异性 (0,2,0) 压过 (0,1,0)，与加载顺序无关；全局规则一字不动。

⑨ 内嵌 HTML — 新增两个原子节点 rawHtmlBlock（块级）/rawHtmlInline（行级）进 markdownCoreNodes（TiptapMarkdownEditor.tsx:35-55），原文存 attrs。三道门同改：①legacyMarkdownExtension html:true（:58-64）；②parse.setup 覆写 markdown-it 的 html_block/html_inline 渲染规则，输出占位元素（带转义原文属性）（tiptap-markdown 0.9.0 的 setup 钩子），节点 parseDOM 读属性；③markdown-editability.ts:176-177 不再把 html 计为 construct 命中。序列化照 tiptap-markdown 自家 markdownHTMLNode 形状（state.write(attrs.html)+块级 closeBlock）。安全底线：原始 HTML 从不物化为 DOM（渲染规则先换占位属性，节点 renderHTML 以文本子节点输出，无 innerHTML）；script/img onerror 只显示为代码样式文本。稳定性与可见文字两道校验保留，不稳即降级源码（永不写入）。

⑩ 合并菜单分组落点 — file-tab-menu-items.ts：fileTabActionMenuItems 改新顺序（①打开类→②项目/条目→③历史/源码），新增纯函数 groupFileTabMenuItems(items)→组数组；FileTabMenu 渲染组间分隔线。代码/JSON 的「全部复制」经注册表 publishMenuActions 进第③组末尾（「其余」）。

⑪ 格式条删除波及面 — 删 FormatStrip.tsx 与其测试；TiptapMarkdownEditorHandle 的 toggleBold/setHeadingLevel/isBoldActive/activeHeadingLevel（仅格式条使用）一并删除（气泡条直接用 editor 命令）；孤儿键 fileEditor.format.{toolbar,bold,heading,body,h1,h2,h3} ×7 语言删除（与删组件同一提交，否则 i18n coverage 红）；守卫提示行（MarkdownFileEditor.tsx:494-498）保留；源码态旁的「源码」字样删除（开关已表意）。

⑫ 提示条/搜索面板/历史面板 — 项目提示条、recovered 提示位于查看器之上，去头部后紧贴第二行，代码不动；PPT 搜索面板内联停靠原头部位置，代码不动。历史版本面板打开时第二行保留来源灰字与 ⋯，仅不渲染控件出口（面板盖住它们作用的查看器）。

⑬ 恢复页签的 HTML 源码入口 — 该开关在页签宿主里 portal 进第二行作为开关控件（图标按钮、aria-pressed），非页签宿主仍在头部。

## 2. 接口约定

### 2.1 packages/ui/src/components/overlay/viewer-chrome.tsx（新，经 overlay barrel 与 index.ts 导出；仅依赖 react/react-dom）

interface ViewerChromeLayout { showSource; showToggles; showPageTotal; zoomForm:'full'|'compact'|'mini'; markerForm:'full'|'compact'; editToggleForm:'full'|'icon'; showSaveStatus; syncChipCompact }
interface ViewerChromeCapabilities { marker:boolean; toggleCount:number; toggleLabeled:boolean; pageNav:boolean; zoom:boolean; editChips:boolean; editToggle:boolean }  // Markdown 有所见即所得/源码开关；纯文本无 → 预算不得为它预留开关宽
interface ViewerChromeMenuAction { id; i18nKey; icon:'copy'; run():void }
interface ViewerChromeRegistry {
  setOutlet(el:HTMLElement|null):void; setWidth(px:number):void; setCaps(c):void; setLayout(l):void
  requestZoom(action:'zoomIn'|'zoomOut'|'zoomReset'):void   // → {action,n} n 单调递增
  publishMenuActions(a:ViewerChromeMenuAction[]):void
  subscribe(l):()=>void; getCaps(); getLayout(); getZoomRequest(); getMenuActions()
}
createViewerChromeRegistry(); ViewerChromeProvider({registry,children}); useViewerChrome(): Registry|null
useViewerChromeLayout(): ViewerChromeLayout|null      // 非页签宿主为 null
useViewerChromeCapabilities(caps):void                 // effect 发布、卸载归零
useViewerChromeMenuActions(actions):void; useViewerChromeZoom(handler):void
ViewerChromeOutlet({registry}); ViewerChromePortal({children})  // 无容器时渲染 null

### 2.2 第二行 DOM（文件页签）

[来源灰字 flex-1 truncate, testid=browser-area-address-readonly] [出口 shrink-0 gap-1, testid=browser-area-row2-controls] [⋯ BROWSER_AREA_TRAILING_ICON_CLASSNAME]。右缘几何沿用 browser-area-row-geometry.ts:13-16。删除：带边框地址框、独立复制按钮。来源文字：项目=项目资料库 · vN；本机/missing/recovered=tab.url 所在目录名（按 / 与 \ 双分隔符取倒数第二段）；条目/未绑定=空；canvas 不变。

### 2.3 断点表（browser/viewer-chrome-layout.ts，纯函数）

标称宽（根字号 15px）：⋯ 22.5、gap 3.75、标记 全118/缩38、缩放 全138.5/紧凑110.5/迷你53.5、页码胶囊 全118/无总数90、图标开关 26.25、带字目录开关 66.4、编辑开关 全121/仅图标50、保存芯片40、同步芯片 全110/紧凑70。行内宽=W−11.25。阶段按让位顺序：0 全量 → 1 标记标签→徽标+数字 → 2 页码总数 → 3 缩放→紧凑 → 4 开关隐藏/编辑开关仅图标/保存芯片隐藏 → 5 缩放→迷你；取第一个放得下的阶段；来源在 W≥340 且余宽≥28 时显示。终态：240 [‹1›][−+][⋯]；300 [‹1›][− 45%⌄+][⋯]；400 项目… [目录][‹1/8›][− 适合宽度⌄+][⋯]；默认 430 带标记 [助 3][目录][‹1/8›][− 适合宽度⌄+][⋯]。标记在最窄档仍是徽标+数字且可点。

### 2.4 Main nudge 通道

RPC_CHANNELS.browserArea.ZOOM_REQUESTED='browser-area:zoom-requested'（channels.ts:1001 旁）；events.ts:133 旁事件类型；routing.ts:539 旁白名单；dto.ts:1680 旁 BrowserAreaZoomNudgePayload；transport/channel-map.ts:841 旁 browserArea.onZoomRequested；shared/types.ts:2249 旁类型；browser-area-manager.ts:1785-1792 旁 onZoomRequested；handlers/browser-area.ts:464-469 旁 pushTyped；use-browser-area-sync.ts 加选项 onZoomRequested(action)。不新增 invoke 面，不复用 setTabZoom（作用于隐藏的 about:blank pageView，对查看器无效）。

### 2.5 i18n（7 locale，字母序）

- 改值 browserArea.tabStrip.newTab（tooltip 与 aria-label 同键）：en New web tab、zh 新建网页标签页、de Neues Web-Tab、es Nueva pestaña web、hu Új weblap、ja 新しいウェブタブ、pl Nowa karta internetowa。
- 统一 browserArea.file.projectAddress{,NoVersion}：de Projektbibliothek、ja プロジェクトライブラリ、es Biblioteca del proyecto、hu Projektkönyvtár、pl Biblioteka projektu（en/zh 已是）。
- 新键 fileEditor.sync.notSyncedCompact：zh 未同步、en Not synced、de Nicht synchronisiert、es Sin sincronizar、hu Nincs szinkronizálva、ja 未同期、pl Nie zsynchronizowano。
- 删 fileEditor.format.* 7 键 ×7 语言。其余全部复用现有键。

## 3. 实现单元与并行波次

| 单元 | 文件 | 关键符号 | 测试 | 依赖 |
|---|---|---|---|---|
| U1 菜单模块 | browser/file-tab-menu-items.ts | fileTabActionMenuItems（新序）、groupFileTabMenuItems | file-tab-menu-items.test.ts | — |
| U2 ViewerChrome 基础设施 | 新 overlay/viewer-chrome.tsx、overlay/index.ts、ui index.ts；新 browser/viewer-chrome-layout.ts | §2.1 全部、computeViewerChromeLayout | 新 viewer-chrome.isolated.tsx、viewer-chrome-layout.isolated.ts（三档终态+标记） | — |
| U3 缩放 nudge 通道 | channels.ts、events.ts、routing.ts、dto.ts、transport/channel-map.ts、shared/types.ts、main/browser-area-manager.ts、main/handlers/browser-area.ts | ZOOM_REQUESTED、onZoomRequested、dispatchAreaShortcut 分支 | browser-area-manager.test.ts 新用例 | — |
| U4 PDF 200% | 新 pdf/pdf-paged-viewer.css；PdfPagedViewer.tsx:581 加类 | .pdf-paged-viewer-scroll 两条 max-width:none | 新 pdf-paged-zoom-css.test.ts（全局钳制未动、新规则带作用域前缀） | — |
| U5 内嵌 HTML 节点 | 新 markdown/extensions/RawHtml.ts；TiptapMarkdownEditor.tsx、tiptap-editor.css；file-editor/markdown-editability.ts | rawHtmlBlock/Inline、html:true、渲染规则覆写 | markdown-editability.isolated.ts 更新；新 tiptap-raw-html.isolated.tsx | — |
| U6 PDF/Office 接入 | PdfPagedViewer.tsx、OfficePreview.tsx | 头部条件渲染、portal、hooks；删 office-preview-fit-width | PdfPagedViewer.isolated、OfficePreview.{fit-width,pptx-chrome}.isolated | U2 |
| U7 图片换装 | overlay/ImagePreviewOverlay.tsx | ZoomControl 接入、fitWidth 计算、keyboardShortcuts=!chrome | useRichBlockInteractions.test.ts 更新；新 ImagePreviewOverlay.isolated.tsx | U2 |
| U8 代码/JSON/FilePreviewPane | CodePreviewOverlay.tsx、JSONPreviewOverlay.tsx、app-shell/FilePreviewPane.tsx | 头部条件渲染；publishMenuActions(copy-all)；大纲/源码开关 portal | CodePreviewOverlay.{copy,zoom}.isolated、FilePreviewPane 系列 | U2 |
| U9 编辑器面 | MarkdownFileEditor.tsx、删 FormatStrip.tsx、PlainTextFileEditor.tsx、AiQuietMarker.tsx、ProjectFileSyncCards.tsx（compact）、TiptapMarkdownEditor 句柄清理、7 语言删孤儿键 | 状态行 portal、删格式条、标记 compact | markdown-file-editor.isolated、plain-text-file-editor.isolated、ai-result-surface.isolated 更新；删 format-strip.isolated | U2、U5 |
| U10 两行落地 | BrowserAreaChrome.tsx、BrowserAreaNavRow.tsx、BrowserAreaTabStrip.tsx、RightSidebarPane.tsx、renderer/browser-area.tsx、hooks/use-browser-area-sync.ts；新 hooks/use-area-viewer-zoom.ts、browser/zoom-request-target.ts | viewerChrome prop、ViewerChromeOutlet、来源灰字、分组菜单+发布动作、历史面板时隐藏出口、去 120px、title 规则、ContextMenu、PictureInPicture2、新 tooltip | BrowserAreaTabStrip.{interaction,layout}、BrowserAreaNavRow.menu.interaction、RightSidebarPane.interaction、browser-area-entry、FileTabContent 系列、ProjectFileTabContent 更新；新 zoom-request-target.isolated、use-area-viewer-zoom.isolated | U1、U2、U3 |
| U11 i18n 值 | 7 个 locale JSON | §2.5 | lint:i18n:{sorted,parity,coverage} | — |
| U12 测试同步与新 e2e | 新 e2e 骨架 apps/electron/e2e/poo585-sidebar-header/（复制 poo449-pane-view 骨架） | — | 见 §4 | 全部 |

波次：W1={U1,U2,U3,U4,U5} 全并行；W2={U6,U7,U8,U9,U10,U11}（U9 另依赖 U5；U10 依赖 U1–U3）；W3={U12}。

## 4. 测试映射（SBH → 证据）

新 e2e 骨架 apps/electron/e2e/poo585-sidebar-header/（复制 poo449-pane-view 的 main/preload/run.mjs/fixture-data，POO585_* 环境变量同款）。

- SBH-01/02/16/21/22/23/25 → 新 e2e two-rows.ts：每类页签断言 browser-area-nav-row 存在、pdf-viewer 内无 header、browser-area-file-copy/office-preview-fit-width 为 0、文件名/关闭/打开/复制路径/适合宽度各 ≤1；来源文字按子状态。
- SBH-03/04 → poo368 browser-area.ts + live-admin apps-refactor-tabs.ts：aria-label=新建网页标签页，点击开空白页；应用页签四项不变。
- SBH-05/06/24 → BrowserAreaNavRow.menu.interaction.isolated（三组顺序、分隔线数）+ file-tab-menu-items.test.ts；新 e2e menu.ts 截图。
- SBH-07 → BrowserAreaTabStrip.layout.isolated（单文件占满/多文件均分）+ 新 e2e tabs.ts（title 内容、右键菜单三项、点关闭后页签消失；项目页签 title 不含缓存路径）。
- SBH-08/19 → poo449 popout.ts、poo450 popout.ts、browser-area-entry.isolated：画中画图标、＋与放回主窗口、480 宽两行可用。
- SBH-09 → 新 ImagePreviewOverlay.isolated.tsx：菜单含适合宽度/适合整页、无复原键。
- SBH-10/11 → 新 e2e zoom.ts：各页签 ⌘+/−/0 一次只走一档；100% 与 200% 档 canvas 宽比 ≈2；聊天 PDF 块 canvas 宽 ≤ 列宽；主进程用例见 U3。
- SBH-12/13 → markdown-file-editor.isolated、新 tiptap-raw-html.isolated（块/行/注释往返相等；script 文档无 script/img 元素、全局变量未定义）；poo450 markdown-direct.ts UEE-13 改写。
- SBH-14/15 → viewer-chrome-layout.isolated + 新 e2e narrow.ts（240/300/400 截图对 d8 定案图；注入 3 条改动记录后标记 variant 与无裁切）。
- SBH-17/18 → 新 e2e theme-visual.ts、poo449 i18n-narrow.ts、poo450 i18n.ts（7 语言、Finder 插入不溢出）。
- SBH-20 → 全部更新用例绿 + live-admin apps-refactor-tabs{,-lib}.ts 不改仍绿。

另同步：poo265 BROWSER-*、poo368、poo449 pdf/pptx/markdown-code/preview-zoom、poo450 checklist/quiet-undo/idle-dom、poo304 TAB/REALDOC/IMG-01。

## 5. 风险与缓解

1. 去头部波及无页签条宿主：Provider 只在两处挂；useViewerChrome() 为 null 即原路径；隔离测试覆盖 Provider 外保留头部；poo304 LINK/TAB 回归旧槽与浮层。
2. 缩放双触发：Main 唯一属主且全部 preventDefault；图片自身监听在有注册表时关闭；e2e 断言一次按键恰一步。
3. react-pdf CSS 波及聊天面：作用域选择器 + 静态守卫测试 + e2e 量聊天 PDF 块宽度。
4. Tiptap 往返丢内容：原文整体存 attrs；稳定性+可见文字校验仍在，失败只降级源码；边角靠校验兜底并有测试。
5. 测试翻新量大（5 套 e2e + 约 30 个 isolated）：testid 尽量不动；isolated 连跑 ≥3；先全量扫失败再归因。

## 6. 不做 / 留给实现者

不做：放大工作台（POO-451）、应用页签菜单、快捷键归属（POO-289）、Office 尺寸（POO-321）、官方 tiptap markdown 引擎的 HTML 支持、非页签宿主的头部样式。实现者自定：函数拆分与内部命名、出口 div 的具体 class 组合（守 §2.2 几何与 no-nonstandard-shadows）、CSS 文件放置细节。

## 7. 按授权定的两个非阻塞点（事后告知用户）

- 标记「徽标+数字」在默认 430 宽且带目录开关时就会出现（不仅 240 最窄档）。依据：让位顺序与「不裁切」硬约束；最窄档形态与裁决 4-A 一致。
- 聊天图片浮层随 ImagePreviewOverlay 一并换合并控件（规则 9 把范围交给 Plan）。

## 8. 实现纪律（交接 build-lead / code-implementer）

先做 W1 五个互不依赖的单元，再做 W2；U10 是集成点，最后合。最易做错：① portal 目标必须是 context 作用域的注册表，不得回到模块级全局；② Main 的 zoom 分支必须按 polo-file:// 区分渲染文档与查看器页签；③ useViewerChromeZoom 不得回放挂载前的请求；④ 删 fileEditor.format.* 必须与删 FormatStrip 同一提交，否则 i18n coverage 红；⑤ 渲染器不得读 process.platform，路径分隔符走双分隔符或 lib/platform。


---

## 评审记录

- v1（b71fa3066）：plan-architect 起草。
- v2（本次）：plan-reviewer 复核（结论「修两处 P1 后可派发」）——P1-1 PreviewOverlay 头部抑制收口划入 U2（U7/U8 依赖）；P1-2 PDF 解钳后包裹层居中致左溢出不可达（U4 配套处理＋左缘断言）；P2 吸收：caps.editToggle、syncChipCompact 档位、gap 统一为 gap-1、消失 testid 增 code-preview-copy、U3 增通道 parity 测试、SBH-10 焦点前置、U9/U11 合并后跑 i18n lint。
