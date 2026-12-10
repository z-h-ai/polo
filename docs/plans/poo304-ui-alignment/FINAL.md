# POO-304 · Stage 3 — 最终定案图（final shots）报告

- 仓库基线：`/Users/wow/project/z-h-ai/polo-dir/main` @ `089484bb2`（main，收工时工作树干净，`git status --porcelain` 输出为空）
- 候选源：`/Users/wow/project/z-h-ai/polo-dir/main/.tmp/poo304-ui-candidate/`（git 忽略目录；本次只改 `entries/leaves/**` 与宿主夹具 `entries/poo304-data.ts`、`entries/poo304-root.tsx`，未动任何受控文件，未做任何 git 写操作）
- 单文件导出：`/tmp/ui-grilling-poo304/stage3-final/renders/poo304-final.html`（与 `dist/entries/baseline.html` 逐字节相同，`file://` 直开已验证 CLEAN；`?scene=<id>&pure=1&<参数>` 切场景）
- 截图目录：`/tmp/ui-grilling-poo304/stage3-final/shots/`（17 个定案场景 × 1440×900 全图 + @2x 特写 = 34 张）
- 控制台：17/17 场景 `data-poo304-ready=1` 且 0 error / 0 warning / 0 pageerror（`stage3-final/console-report.json`）
- 复跑脚本：`stage3-final/shoot3.py`（定案矩阵）、`stage3-final/retake_status_quo.py`（现状逐字节比对）

## 参数约定（沿用 stage 2）

`q1..q10=A|B|C`（缺省 A）、`cur=1`（现状）、`fetch=<0-100>`、`refv=<n>`、`cand=<n>`、`q5v=office|text`、`size=<mb>`；解析在 `entries/leaves/p304-params.ts`。新增约定见下文「与 stage 2 的偏离」第 1 条。

## 实际使用的场景参数（以代码为准）

与任务书表格相比只有一处出入：**final-q6-a-menu** 不能只靠参数表达（需要真实点击「⋯」），落地为专用场景 `poo304-q6-menu`（`entries/poo304-root.tsx:221`，area `entry` + drive `file-menu-any`，页内驱动对触发按钮做真实指针点击，菜单打开态由 ready 门控稳定）。其余 16 个场景的参数与任务书表格逐字一致：

| 场景 | URL 参数（在 `dist/entries/baseline.html?` 后） |
|---|---|
| final-q1-a | `scene=poo304-q1&pure=1` |
| final-q2-c | `scene=poo304-q2-tab&pure=1&fetch=42&q2=C` |
| final-q3-a | `scene=poo304-q3&pure=1&refv=2` |
| final-q4-a-candidates | `scene=poo304-q4&pure=1&cand=2` |
| final-q4-a-none | `scene=poo304-q4&pure=1` |
| final-q5-a-office | `scene=poo304-q5&pure=1` |
| final-q5-a-text | `scene=poo304-q5&pure=1&q5v=text` |
| final-q6-a | `scene=poo304-q6&pure=1` |
| final-q6-a-menu | `scene=poo304-q6-menu&pure=1`（专用场景，真实点击「⋯」） |
| final-q7-a-proj | `scene=poo304-q7-proj&pure=1` |
| final-q7-a-local | `scene=poo304-q7-local&pure=1` |
| final-q8-b | `scene=poo304-q8&pure=1&size=180&q8=B` |
| final-q9-a | `scene=poo304-q9&pure=1`（拍摄脚本对第一枚项目 chip 做真实 hover） |
| final-q10-b | `scene=poo304-q10&pure=1&q10=B` |
| final-combo-docx | `scene=poo304-combo-docx&pure=1&refv=2` |
| final-combo-entry | `scene=poo304-combo-entry&pure=1` |
| final-combo-tabs | `scene=poo304-combo-tabs&pure=1&refv=2` |

截图 1440×900、应用语言固定 `zh-Hans`（`entries/baseline.tsx:60` 显式 `i18n.changeLanguage('zh-Hans')`，与 locale 无关）；等待 `document.documentElement.dataset.poo304Ready === '1'` 后再等 1.5s 截图；特写裁剪沿用 `stage2/shoot2.py` 的参数（对话类裁对话区 testid/pane，页签类裁 `browser-area-chrome`，菜单类裁 chrome+菜单外框）。

## 六条最终定案落在哪个叶子的哪一段

1. **事实条目页签（界面题 6=A）**
   - 导航行：`entries/leaves/BrowserAreaNavRow.tsx:325-331` — entry 页签（`q6!=B`）的导航行左侧为空行（`browser-area-nav-empty`），右端只渲染一个「⋯」菜单按钮；不再有「项目事实 · v3」地址文本（`addressText` 的 entry 分支已删，:266-269）和行尾「在事实页打开」按钮（原 `p304-entry-open-facts-row` 块已删）。
   - 「在事实页打开」进菜单：`BrowserAreaNavRow.tsx:449-452`（`P304_OPEN_FACTS` 菜单项定义）、`:486-487`（entry 页签菜单只有这一项）、`:576-578`（文案硬编码「在事实页打开」）、`:520-521`（点击仅关菜单的 mock，真实跳转归宿主）；图标用 `Bookmark`（:513，条目身份图标，与页签图标一致）。
   - 页签标题与图标：`entries/leaves/BrowserAreaTabStrip.tsx:210-217`（entry → Bookmark 图标），标题=条目标题——未改，沿用 stage 2。
   - 正文：`entries/leaves/FileTabContent.tsx:727-780` `P304EntryView` — 生产 `Markdown mode="minimal"`、`flex-1 overflow-auto p-4`，与文件页签同版式。
   - 版本提示条：`FileTabContent.tsx:769-783` — entry 正文外包 `P304VersionBannerGate`（:549-565，meta 收窄为只读 version），场景带 `refv` 且 ≠ 条目版本时内容顶部出「引用的是 v2，当前显示最新版本 v3」可关闭横幅。
2. **Office 头部（界面题 5=A）**
   - `FileTabContent.tsx:571-585` `P304OfficeBody` 文档注释、`:626-640` — `FullscreenOverlayBaseHeader` 不传 `typeBadge`/`title`/`filePath`（头左为空），右侧保留生产 `ZoomControls`（− 100% ＋ / 重置）+「适合宽度」按钮 + 关闭。Q5-B 工具栏分支仍在（非定案场景，不拍摄）。
3. **文字版（界面题 5=A）**
   - `FileTabContent.tsx:672-722` `P304TextBody` — 删除整个 `FullscreenOverlayBaseHeader` 头部行（无关闭钮，关闭走页签栏 ×）；导航行之下直接是可关闭说明条「文字提取结果，排版可能与原文件不同」（`P304Banner`，:698-716），条内带「用默认应用打开」按钮；再往下是提取文本正文（`Markdown mode="minimal"`，`flex-1 overflow-auto p-4`）。
4. **大文件确认对话框（界面题 8=B）**
   - `FileTabContent.tsx:481-497` — 生产 `ConfirmDialog`：标题「文件较大（180 MB）」（:487）、说明「下载到本机后查看？」（:489）、确认「下载到本机」（:490）、取消走 `common.cancel`（生产默认，「取消」）。
5. **纵向顺序**：页签栏 → 地址行 → 版本提示条 → 头部（只有 Word/Excel/PPT）→ 正文。组合场景 `final-combo-docx` 实拍验证：地址行「项目文件 · v3」→ 横幅 → 空头左/右工具头 → docx 正文；文字版无头部，条直接落在地址行之下；entry 无头部。横幅实现在 body 外层（`P304VersionBannerGate`），天然在头部之上。
6. **用词**：定案场景所有界面文案「取到本机」→「下载到本机」——`FileTabContent.tsx:454`（Q8-A 问句）、`:463`（Q8-A CTA）、`:489-490`（Q8-B 说明+按钮）、`:513`、`:525`（Q2 进度「正在下载到本机… N%」两帧）、`entries/leaves/ProjectAssetChip.tsx:99`（Q2-B chip spinner aria-label）。

## 相对生产代码的改动点（file:line，沿用 OPTIONS.md 写法）

Alias 路由与 stage 2 完全一致（`vite.config.mjs` 本次未改）：`BrowserAreaNavRow`→`BrowserAreaChrome.tsx:13`、`BrowserAreaTabStrip`→`BrowserAreaChrome.tsx:12`、`FileTabContent`→`BrowserAreaContent.tsx:28`、`ProjectAssetChip`→`ChatDisplay.tsx:73`/`FreeFormInput.tsx:73`、`ProjectReferencesRow`→`packages/ui/src/components/chat/TurnCard.tsx:43`。生产文件零改动；以下行号都在任务候选目录的叶子/夹具副本里。

| 叶子 | delta（本次 stage 3 涉及） |
|---|---|
| `entries/leaves/BrowserAreaNavRow.tsx` | entry 导航行重构 :325-331；`addressText` 去 entry 分支 :266-269；entry 菜单项/图标/文案 :449-452、:486-487、:513、:520-521、:576-578；菜单 items 的 local 门控 :484-493；⋯ 触发按钮点击修复收窄为标记页签 :550-560；`entryMeta` 死代码删除（:135 附近）、`P304_ENTRY_TAB_META` import 删除 :46 |
| `entries/leaves/FileTabContent.tsx` | Office 头部裸化 :626-640（文档注释 :571-585）；文字版去头部行 :672-722；entry 版本条 :769-783 + gate 类型收窄 :549-551；Q8-A/B 文案 :454、:463、:487-490；Q2 进度文案 :513、:525 |
| `entries/leaves/p304-params.ts` | 新增 `isLocalTab()` :104-112 + 标记文档 :23-27 |
| `entries/leaves/ProjectAssetChip.tsx` | Q2-B spinner aria-label :99（其余 stage 2 delta 不变） |
| `entries/leaves/BrowserAreaTabStrip.tsx` | 本次未改（entry 书签图标 :210-217 沿用 stage 2） |
| `entries/leaves/ProjectReferencesRow.tsx` | 本次未改（q10 delta 沿用 stage 2） |
| `entries/poo304-data.ts`（宿主夹具） | 新增 `local-md` area seed :366（union）、:400-402（`tab-p304-local-md`，其余字段与 stage-1 `md` seed 完全一致） |
| `entries/poo304-root.tsx`（宿主夹具） | 新增 `poo304-q6-menu` 场景 :220-221；`poo304-q7-local` 换用 `local-md` seed :222-225 |

## 逐场景画面要点

- **final-q1-a**：项目 docx 页签；地址行「项目文件 · v3」+ 行右复制钮与「⋯」；无类型徽标。特写=`browser-area-chrome`。
- **final-q2-c**：下载中页签居中只有细 spinner（无百分比、无文案）；页签标题=文件名。特写=`p304-fetch-spinner`。
- **final-q3-a**：项目 docx 页签内容顶部可关闭横幅「引用的是 v2，当前显示最新版本 v3」（浅色、左侧 ⓘ、右侧 ×），正文在横幅之下。特写=`p304-version-banner`。
- **final-q4-a-candidates**：居中「找不到文件」+ 灰色截断路径 + 小节「会话文件夹中的同名文件」两行候选（旧版说明.md · 归档/2025-12、归档/2026-06，可点）+「打开会话文件夹」按钮。特写=`p304-file-notfound`。
- **final-q4-a-none**：同上无候选小节。特写=`p304-file-notfound`。
- **final-q5-a-office**：头部左空；右侧 − 100% ＋（重置）、「适合宽度」、关闭；正文为技术验证的真实 docx-preview 渲染图（`entries/assets/p304-office-docx.png` 内联，页宽自适应、纵向可滚动）。特写=`p304-office-preview`。
- **final-q5-a-text**：无头部行；说明条「文字提取结果，排版可能与原文件不同」+ 条内「用默认应用打开」+ 右侧 ×；之下为提取文本。特写=`p304-text-preview`。
- **final-q6-a**：页签=书签图标+「导航信息架构结论」；页签下导航行左空、右端只有「⋯」；正文为条目 markdown（与文件页签同版式）。特写=`browser-area-chrome`。
- **final-q6-a-menu**：同上，且「⋯」菜单打开，唯一菜单项「在事实页打开」（Bookmark 图标）。特写=chrome+菜单外框。
- **final-q7-a-proj**：项目 docx 页签 ⋯ 菜单四项：在文件页中显示 / 用默认应用打开 / 在 Finder 中显示 / 复制路径；地址行「项目文件 · v3」。特写=菜单外框。
- **final-q7-a-local**：本机 md 页签 ⋯ 菜单三项：用默认应用打开 / 在 Finder 中显示 / 复制路径；地址行=本机路径。特写=菜单外框。
- **final-q8-b**：居中确认弹窗「文件较大（180 MB）」/「下载到本机后查看？」/ 按钮「取消」「下载到本机」（弹窗后页签内保持 spinner）。特写=`p304-oversize-dialog`。
- **final-q9-a**：用户消息下的项目 chip（需求文档 v2.3.docx · v3）**悬停态**：hover 背景 `hover:bg-foreground/[0.04]` + pointer 光标（已对拍验证：hover 裁剪与静止裁剪差异 12328 px，shoot3 成品与受控 hover 裁剪逐字节相同）。特写=`project-asset-reference-chips`。
- **final-q10-b**：「参考了 3 项」展开，条目名称为 accent 链接样式（text-accent underline），前缀［事实｜文件 v3］/［事实］/［资料｜文件 v1］不变。特写=`pc-refs-row`。
- **final-combo-docx**：组合 — 地址行「项目文件 · v3」→ 版本横幅（引用的是 v2…v3）→ 空头左 Office 头（− 100% ＋ / 适合宽度 / 关闭）→ docx 正文。特写=`browser-area-chrome`。
- **final-combo-entry**：组合 — 事实条目页签（书签图标），空导航行 + 「⋯」，markdown 正文。特写=右栏 pane。
- **final-combo-tabs**：组合 — 三页签并排：本地 改版说明.md（文件图标）/ 项目 需求文档 v2.3.docx（激活，文件图标）/ 导航信息架构结论（书签图标）；激活页签内容=版本横幅+Office 头。特写=`browser-area-tab-strip`。

## 现状一致性比对（带叶子构建 vs `/tmp/ui-grilling-poo304/shots/` 基线图）

四个现状场景重截（`&pure=1`，页钟固定为基线图落盘时刻）后与同名基线图 **逐字节** 比对，终跑结果：

| 文件 | 结果 |
|---|---|
| poo304-s0-chat-links-1440x900.png | **BYTE-IDENTICAL**（126,822 B） |
| poo304-s1-refs-open-1440x900.png | **BYTE-IDENTICAL**（107,017 B） |
| poo304-s2-file-tab-1440x900.png | **BYTE-IDENTICAL**（193,954 B） |
| poo304-s4-tab-menu-1440x900.png | **BYTE-IDENTICAL**（199,409 B） |

- 第一次比对（改叶子前）s4 DIFFERS：唯一差异是叶子给未标记本地页签菜单加了第三项「复制路径」。修复方式不是场景特判，而是把「本地页签」也纳入标记体系：q7-local 场景换用带 `tab-p304-local-` 标记的 seed（`local-md`），未标记的 stage-1 seed（含 s4）永远走生产行为——由此 s4 菜单回到生产两项，q7-local 仍出三项。
- 光栅噪声重试：偶发（约 1/4 概率，机器负载相关）会在输入框卡片圆角的 ~4 个抗锯齿像素上出现 ±2/255 灰度抖动（版式整数稳定：连续 5 次探针 `bottom=894.000`；同实例连拍逐字节相同）。`retake_status_quo.py` 对差异场景重拍至多 6 次，只把持续差异算作真实回归；终跑四个场景全部一次通过（attempts=1）。

## 类型检查

`node_modules/.bin/tsc --project tsconfig.json`（POLO_TOOLCHAIN_ROOT=/Users/wow/project/z-h-ai/polo-dir/main）：`poo304*`、`p304*`、`entries/leaves/**` **0 错误**；全项目 10 条错误全部是 stage-1 已记录的漂移（`entries/rh-api.ts` 2、`entries/rh-root.tsx` 4、`entries/poo261-fixture-data.ts` 4），与 stage 2 报告一致，无新增。

## 控制台检查

17/17 定案场景（`console-report.json`）：`ready=true`、`problem_messages=[]`。另有：`renders/poo304-final.html` 以 `file://` 直开（combo-docx+refv=2）经 `check_console.py` 判定 CLEAN；现状重拍 4 场景 0 error / 0 pageerror；`POLO_P304_LEAVES=0` 生产对照构建下 s4 菜单为生产两项、q1 项目页签走生产「无法预览」面（0 pageerror），证明不带叶子的构建仍原样渲染生产组件（构建后已还原叶子构建并重拍全部证据）。

## 验证命令（可复跑）

```bash
# 构建（cwd=任务候选目录）
cd /Users/wow/project/z-h-ai/polo-dir/main/.tmp/poo304-ui-candidate
POLO_TOOLCHAIN_ROOT=/Users/wow/project/z-h-ai/polo-dir/main \
  /Users/wow/project/z-h-ai/polo-dir/main/node_modules/.bin/vite build --config vite.config.mjs

# 类型检查
POLO_TOOLCHAIN_ROOT=/Users/wow/project/z-h-ai/polo-dir/main \
  /Users/wow/project/z-h-ai/polo-dir/main/node_modules/.bin/tsc --project tsconfig.json

# 定案矩阵 + 控制台报告
python3 /tmp/ui-grilling-poo304/stage3-final/shoot3.py
# 现状一致性（逐字节，含光栅噪声重试）
python3 /tmp/ui-grilling-poo304/stage3-final/retake_status_quo.py
```

## 与 stage 2 / 任务书的偏离

1. **q7-local 场景 seed 换为标记页签**（`entries/poo304-root.tsx:225` + `entries/poo304-data.ts:402`）：stage 2 的 Q7-A 本地菜单 delta 曾作用于一切非项目页签（含未标记 stage-1 seed），导致 s4 现状菜单多出「复制路径」。stage 3 把本地页签纳入标记体系（`isLocalTab`，`tab-p304-local-` 前缀），未标记页签永远生产——s4 逐字节一致是硬性要求，q7-local 的三项菜单不受影响。同时把 stage 2 的「⋯ 触发点击修复」从「除 cur=1 外全部 leaf 模式」收窄为「仅标记页签」（`BrowserAreaNavRow.tsx:550-560`），未标记页签连行为也恢复生产（s4 经外层包裹控件开菜单，像素不受影响）。
2. **Q5-C（文字版+「文字版」头部徽标）退化**：定案 3 删除了文字版头部行，原 C 选项的徽标载体不存在，C 现在等价于「无说明条」。C 非定案场景，未拍摄。
3. **构建命令**：任务目录没有本地 `node_modules`，`node_modules/.bin/vite` 相对路径不可用；实际用 `POLO_TOOLCHAIN_ROOT` 指向仓库的 vite/tsc 二进制（cwd 与环境变量仍按任务书，基座 vite 配置本身就从 toolchain root 解析依赖）。
4. **entry 菜单项图标**：任务书只定了菜单文案；叶子用 `Bookmark`（条目身份图标，与页签/FactListItem 一致）。
5. **「在事实页打开」「在文件页中显示」「打开会话文件夹」仍为样式 mock**（点击仅关菜单/无动作，宿主接线不在本阶段范围）；「复制路径」「用默认应用打开」「在 Finder 中显示」走真实桥。

## 未验证 / 边界（需独立验收覆盖）

- Electron 真机行为（BrowserView/原生 embed、真实 IPC、多窗口）不在网页候选范围；网页构建渲染不了 BrowserView，网页页签/HTML 文件页签的真实画面未出。
- Q5 Office 正文是技术验证产出的静态渲染图（`entries/assets/p304-office-docx.png`，3 页连排）；真机实时 docx-preview（字体、分页、交互）需独立验收。
- q9 悬停态的 pointer 光标在截图里不可见（截图不含光标），以 hover 背景与计算样式（`cursor: pointer`、4% 叠色）验证。
