/**
 * POO-666 — 每轮命名、验收标记、四条聊天文案与期望值（Plan「命名与文案」节，全部常量）。
 *
 * 标记是清理红线的安全键：只删名字带本 run 完整标记的应用。标记前缀 `POO666-`，
 * 完整标记 `POO666-<YYMMDD-HHMM>`（分钟级，同分钟重复跑由 runId 另行区分；清理核对
 * 以「名字含完整标记」为准，见 feishu-admin-cleanup.assertDeletable）。
 *
 * 文案逐字固定（验收条件 1）：修改任何一条都会改变双向证据的 needle 与期望值，
 * 必须连带改 naming.test.ts 与 AGENT-STEPS.md。
 */

/** 验收标记前缀：任何名字含它即被视为「本轮自建的测试应用」候选。 */
export const MARKER_PREFIX = 'POO666-'

/**
 * 完整标记：`POO666-<YYMMDD>-<HHMM>`（本地时区）。例：2026-12-31 14:30 →
 * `POO666-261231-1430`。（Plan 示例「POO666-3112-1430」是旧写法；以本函数的
 * YYMMDD-HHMM 格式为准——Plan 正文格式说明优先于示例。）
 */
export function fullMarker(now: Date = new Date()): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  const yy = p(now.getFullYear() % 100)
  const mm = p(now.getMonth() + 1)
  const dd = p(now.getDate())
  const hh = p(now.getHours())
  const mi = p(now.getMinutes())
  return `${MARKER_PREFIX}${yy}${mm}${dd}-${hh}${mi}`
}

/** 名字是否带 POO666- 标记（孤儿/残留识别口径：含前缀即算，不要求本 run 完整标记）。 */
export function isMarkedName(name: string): boolean {
  return name.includes(MARKER_PREFIX)
}

/** 名字是否带「本 run 的」完整标记（销毁 allow-list 的一环）。 */
export function nameHasFullMarker(name: string, marker: string): boolean {
  return name.includes(marker)
}

/** 机器人名＝`<创建页预填值> <完整标记>`（Plan：如「悟知的Polo AI POO666-261231-1430」）。 */
export function botName(prefill: string, marker: string): string {
  return `${prefill} ${marker}`
}

/**
 * 上游前提（663）：创建页名称框预填「<用户名>的Polo AI」。prefill 不以
 * 「的Polo AI」结尾 → `prefill_is_polo_ai` 检查记 false，旅程继续（标记写入
 * 仍按读回门禁走），报告里如实记前提不成立。
 */
export function prefillLooksLikePoloAi(prefill: string): boolean {
  return prefill.endsWith('的Polo AI')
}

// ---------------------------------------------------------------------------
// 四条聊天文案与期望值（T1=ACC-01/05，T2=ACC-03，T3=ACC-04，T4=ACC-02）
// ---------------------------------------------------------------------------

/**
 * T1：任务足够长（输出 1..20 每行一个）以保证表情可观测窗口；期望：回复首行含
 * 来源行分隔符 ` › `，正文含 `20`。
 */
export const T1_TEXT = 'POO666-T1：请输出 1 到 20 的整数，每行一个，不要其他文字。'
export const T1_NEEDLE = 'POO666-T1'
/** 期望值：正文含 `20`（最后一行）。 */
export const T1_EXPECTED_CONTAINS = '20'
/** 来源行分隔符（出站回复首行带「会话 › 来源」样式行）。 */
export const SOURCE_LINE_SEPARATOR = ' › '

/** T2：先图后字一次办成（ACC-03）。样本图里的四位数字是 7341。 */
export const T2_TEXT = 'POO666-T2：图里的四位数字是什么？只回复数字。'
export const T2_NEEDLE = 'POO666-T2'
export const T2_EXPECTED_CONTAINS = '7341'

/** T3：引用 T1 回复再说话（ACC-04）。期望含 `20`。 */
export const T3_TEXT = 'POO666-T3：我引用的这段内容最后一个数字是多少？只回复数字。'
export const T3_NEEDLE = 'POO666-T3'
export const T3_EXPECTED_CONTAINS = '20'

/** T4：固定验收机器人一轮往返（ACC-02）。 */
export const T4_TEXT = 'POO666-T4：请原样回复 POO666-FIXED-OK'
export const T4_NEEDLE = 'POO666-T4'
export const T4_EXPECTED_CONTAINS = 'POO666-FIXED-OK'

/** 文案 → needle（`POO666-T<n>` 前缀即锚点，不依赖聊天历史位置）。 */
export function needleOf(text: string): string {
  const m = /^POO666-T\d/.exec(text)
  if (!m) throw new Error(`文案缺 POO666-T 锚点前缀：${text.slice(0, 24)}`)
  return m[0]
}

// ---------------------------------------------------------------------------
// 出站前缀与样本图
// ---------------------------------------------------------------------------

/**
 * 出站记录 textPrefix 的字符数（products/messaging-gateway gateway.ts 的
 * OUTBOUND_TEXT_PREFIX_CHARS=16；这里是只读镜像——送达判据＝session.jsonl 中该
 * 会话 assistant 回复 trim 后前 16 字符与出站条目 textPrefix 逐字相等）。
 */
export const OUTBOUND_TEXT_PREFIX_CHARS = 16

/** 期望回复 → 出站前缀（trim 后前 16 字符）。 */
export function expectedTextPrefix(replyText: string): string {
  return replyText.trim().slice(0, OUTBOUND_TEXT_PREFIX_CHARS)
}

/** 样本图规格（make-sample.mjs 与其消费者共守）：白底黑字大号 7341 + 蓝三角 + 小字 POO666。 */
export const SAMPLE_IMAGE = {
  width: 320,
  height: 160,
  digitsText: '7341',
  watermarkText: 'POO666',
  fileName: 'poo666-sample.png',
} as const

// ---------------------------------------------------------------------------
// 等待常量（全部带机制出处，禁裸 sleep 等待——这些是等待上限不是延时）
// ---------------------------------------------------------------------------

/**
 * 连接结算等待上限＝消息就绪 60s（feishu-driver.ts 的 messageReadinessTimeoutMs
 * 缺省 60_000）＋ auth status 轮询 2.5s×10（feishu-driver.ts 的 2500ms 轮询）＋
 * 余量 20s（diag 写入与行推送的落盘间隔）。
 */
export const CONNECT_SETTLE_TIMEOUT_MS = 60_000 + 2_500 * 10 + 20_000

/** auth status 轮询间隔（feishu-driver.ts 同款，仅用于等待上限的算式出处）。 */
export const AUTH_STATUS_POLL_INTERVAL_MS = 2_500

/**
 * 模型回合预算（Plan 缺省 6：4 个计划回合＋2 次重试）——超出即停并记
 * `budget_exhausted`。
 */
export const MAX_TURNS_DEFAULT = 6

/** ACC-05 表情观测：bot 回复出现后至少再等 3 秒采两帧消失证据（Plan）。 */
export const REACTION_AFTER_REPLY_MS = 3_000

/** ACC-03：图与文字须在 10 秒窗口内先后到达（Plan）。 */
export const IMAGE_TEXT_WINDOW_MS = 10_000
