# POO-666 AGENT-STEPS — 浏览器腿逐步操作卡（ZCode 内置浏览器，claimTab 接管）

给执行 Agent 的操作纪律：**只做 handoff 里列的动作、只执行 handoff 里内联的 page
function 源码、不自拟选择器**；每步把观测写进 `E/agent/<NN>-<name>.json`；失败返回
结构化 `{step, status:'selector_failed'|'login_required'|'failed', selectorVersion,
pageUrl, snapshots:[{at,label,snapshot}], extracted}` 而非抛错或静默。**飞书平台侧页面
只进 ZCode 内置浏览器，绝不进用户日常 Chrome。**

结果文件 schema（state.validateAgentResult 校验，step 必须等于当前步号）：

```json
{
  "step": "03", "status": "ok", "selectorVersion": "2026-12-29",
  "pageUrl": "…", "snapshots": [{"at": "…", "label": "…", "snapshot": "…"}],
  "timeline": {}, "extracted": {}, "at": "…"
}
```

status 四值：`ok`｜`selector_failed`（结构化失败样本已存）｜`login_required`（→ 旅程
NEED_USER 红单找人）｜`failed`。任何 eval 的回值 `ok:false` 时：把整包结果原样放进
`snapshots`（label=page function 名），`status='selector_failed'`，**不要重试超过 2 次**。

---

## 通用准备（每个 handoff 之前）

1. `next` 退 4 → 读 `E/handoff/<NN>-<name>.json`（动作序列、内联源码、写哪个文件）。
2. ZCode 内置浏览器接管对应标签页（飞书网页版 / 飞书管理后台 / 授权窗页面不走验收浏览器）。
3. 输入一律走 handoff 的输入计划：`composerRect` 取中心 → `cua.click(x,y)` 聚焦 →
   `cua.type(text)` 键入 → `composerText` **逐字相等** 才允许 Enter；禁止
   `setViewportSize`+reload；截图尝试限时 10 秒，超时以 DOM 快照为证（该页截图接口会超时）。

---

## H01 `03-H01-iab-precheck-and-admin-list` — 网页版预检 + 后台清单

- **目标**：确认飞书网页版已登录、租户域正确；枚举后台应用清单（全部分页）。
- **URL**：`https://www.feishu.cn/messenger/`（已登录标签页）→ 另开标签页到
  `https://<admin-base>/admin/appCenter/manage`。
- **动作**：`detectLoginState` → 租户域核对（host 必须等于 `--admin-base`）→
  `adminPagination` 读分页 → 逐页 `adminGotoPage`+`adminListPage`。
- **写**：`E/agent/03-H01-….json`，`extracted={loginState, tenantHost, apps:[{id,name}]}`（全页合并）。
- **失败怎么报**：未登录 → `status:'login_required'`（旅程会 NEED_USER:iab_feishu_login）；
  域不对 → `status:'failed'` + `extracted.tenantHost`，**不枚举清单**（不把工作租户数据读进证据）。

## H02 `09-H02-chat-text` — 发 T1 与回复采集（ACC-01/05 素材）

- **目标**：按带标记名点开 feed 卡 → 安装记录器 → cua 发 T1 → 采回复与表情时间线。
- **顺序**：`removeBetaTooltip` → `installRecorder{needles:['POO666-T1']}`（**进聊天窗即装**）→
  `findFeedCard{botName}` → `clickFeedCard{botName}` → 输入计划（composerRect→cua.click→
  cua.type→composerText 逐字→Enter）→ 等回复采到 → **≥3 秒** → `chatSnapshot` →
  `collectRecording`。
- **写**：`extracted={chatSnapshot, recording}`（timeline=recording，ACC-05 判据）。
- **失败**：feed 卡找不到 → `selector_failed`（快照带列表 outerHTML 截段）；输入不逐字 →
  不按 Enter，报 `failed`。

## H03 `10-H03-chat-image-text` — 先图后字（ACC-03）

- **目标**：同一聊天窗先发样本图（`fixtures/media/poo666-sample.png`），**10 秒内**输入 T2 发送。
- **发图**：先 `fileInputInfo` 探注入面（工具原生上传到 `<input type=file>` 优先，
  其次 `Input.dispatchDragEvent` 带真实路径）。
- **写**：`extracted={chatSnapshot, injection:'file-input'|'drag'|'unsupported'}`。
- **红线**：注入不可行时 `status:'failed'` + `injection:'unsupported'`——**不自行降级**
  （ACC-03 是否人在场发图一次由用户裁决）。

## H04 `11-H04-chat-quote` — 引用 T1 回复（ACC-04）

- **顺序**：`removeBetaTooltip` → `openReplyFor{needle:'POO666-T1'}` →
  `composerQuoteText`（**必须**把引用预览文本放进 `extracted.quotePreview`）→ 输入计划发 T3。
- **U8 操作校准（run1b 实证）**：窗内多条同 needle 消息时，开引用前先核对目标——
  **T1 的 bot 回复是多行数字列表（1 到 20 逐行）**，不是短数字回复（T2 的回复只有
  「7341」）。引用错目标会让模型对错原文作答（预期「20」变「1」）；引用头预览以
  「验收项目 › POO666-T1」开头才对。`openReplyFor` 默认命中第一条同 needle 消息，
  多条并存时以 `extracted.openedFor` 如实记录实际命中。
- **写**：`extracted={chatSnapshot, quotePreview}`。

## H05-resolve `14-H05-admin-cleanup-resolve` — 后台清单读回（只读，两段式第一段）

- **URL**：`https://<admin-base>/admin/appCenter/manage`。
- **动作**：逐页 `adminListPage`/`adminGotoPage`（同 H01 手法）。
- **写**：`extracted={apps:[{id,name}]}`（全页合并）。
- **红线**：本步**只读**，不做任何停用/删除动作；销毁 handoff 由脚本三源核对通过后才发。

## H05-destroy `16-H05-admin-cleanup-destroy` — 停用并删除（两段式第二段）

- **前置**：只在本 handoff 出现时才动页面（脚本已过 allow-list + 三源核对）。
- **顺序**：进 `…/admin/appCenter/manage/<appId>` → `adminDisableSwitch` → `adminConfirm{words:['停用']}`
  → 进 `https://open.feishu.cn/app/<appId>/baseinfo` → `adminDeleteClick` →
  `adminConfirm{words:['删除','确认删除']}` → 逐页枚举清单。
- **写**：`extracted={disableOk, deleteOk, afterList}`（afterList=删除后清单全页合并）。
- **失败**：每个后台动作失败重导航重试 ≤2 次；仍失败 `status:'failed'` 如实记录
  （脚本判残留退 5 并打印人工兜底 URL）。

## H06 `19-H06-chat-fixed-roundtrip` — 固定验收机器人 T4 一轮（ACC-02）

- 同 H02 手法：`removeBetaTooltip` → `findFeedCard/clickFeedCard{botName: --fixed-bot 名}` →
  输入计划发 T4 → `chatSnapshot` → `collectRecording`。
- **写**：`extracted={chatSnapshot, recording}`。

---

## 登录态过期的报法

- 飞书网页版：`detectLoginState` 返回 `login_required` → 结果文件 `status:'login_required'`
  （旅程退 3，NEED_USER:iab_feishu_login，请用户在 ZCode 浏览器登录一次后重跑 next）。
- 授权窗：页面出现二维码/登录表单 → 由旅程脚本判（附着后 classify），Agent 无需处理。
- 管理后台：页面要求登录 → `status:'login_required'` + `extracted.tenantHost`。

## 禁止事项（全程）

- 不自拟选择器、不改 handoff 源码；选择器改版属维护流程（更新 SELECTOR_VERSION+样本，先红后绿）。
- 不在飞书网页版标签页 `setViewportSize`+reload；不把截图当判据（DOM 快照为证）。
- 不枚举非验收租户的后台数据；域不对就停。
- 超出模型回合预算（缺省 6）即停并报 `budget_exhausted`。
