/**
 * POO-664 U2 — the chat processing-feedback coordinator (Plan r2 方案 A).
 *
 * ONE lifecycle for every managed platform: 「开始处理」的表现（飞书表情
 * Typing / 微信正在输入）贴在用户的入站消息上，回合终态时清理；失败按原因
 * 说人话并视类别附「回『重试』」；长任务超阈值发一句「还在办」。通道实现面
 * ({@link ProcessingFeedbackChannel}) 是可选能力（PlatformAdapter
 * `processingFeedback`）——任何方法都不得 reject（实现内部吞异常并记日志）。
 *
 * 触发点（定死，见 gateway.ts 内 POO-664 注记）：
 *   1. 入站接受（斜杠之后、前台之前）→ begin
 *   2. 斜杠之前 → 「重试」前置拦截（仅在存在 RetryRecord 时生效；回合进行
 *      中的「重试」照常路由不吞 — 裁决定案 2026-12-31）
 *   3. 落会话绑定（sendToSession 前按 messageId 查；前台路径用闭包 token;
 *      钉住路径 landedSessionId 处幂等补绑）
 *   4. 前台回执/问句 → settleFrontDeskReply（r2 dispatched 真值表）
 *   5. 落会话失败 → presentFailure（generic 人话）+ 即时结算
 *   6. 事件送达 → onEventDelivered（撤表情严格在回复发送之后）
 *   7. 连发批次 → 同会话全部 token 首个终止事件一起结算
 *
 * 失败回合的尾随 complete 是 no-op（SessionManager 事实：error 事件后紧跟
 * complete 收尾）：收到 error/typed_error 时同步把该会话标记为「失败回合已
 * 结算」，同会话首个 complete 消费该标记 — 不改变结算结果、不清 RetryRecord；
 * 无标记的 complete 才按 succeeded 结算并清记录。
 *
 * 红线：表情/typing 调用失败绝不阻塞消息主链（本层对通道调用的每一处都
 * catch）；陌生人/配对码/斜杠命令从不进入本层（触发点位置结构性保证）。
 */

import { FEATURE_FLAGS } from '@polo-ai/shared/feature-flags'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { i18n } from '@polo-ai/shared/i18n'
import type { PlatformAdapter, PlatformType } from './types'
import type { SessionEvent } from './renderer'

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type FailureCategory = 'timeout' | 'network' | 'permission' | 'quota' | 'generic'

export type FeedbackOutcome =
  | { kind: 'succeeded' }
  | { kind: 'replied' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; category: FailureCategory; offerRetry: boolean }

/** One inbound message the feedback rides on (the user's own bubble). */
export interface FeedbackTarget {
  channelId: string
  messageId: string
  threadId?: number
}

/**
 * The minimal binding surface presentFailure reads. ChannelBinding satisfies
 * it structurally (the renderer path passes the real binding; the
 * sendToSession failure path synthesizes the four fields from msg + session).
 */
export interface FeedbackBinding {
  platform: PlatformType
  channelId: string
  threadId?: number
  sessionId: string
}

/**
 * 通道实现面：任何方法都不得 reject（实现内部吞异常并记日志/diag）。
 * start = 贴「开始处理」的表现；finish = 按结果清理（failed 换「叉」，
 * 其余全撤）。
 */
export interface ProcessingFeedbackChannel {
  start(targets: FeedbackTarget[]): Promise<void>
  finish(targets: FeedbackTarget[], outcome: FeedbackOutcome): Promise<void>
}

export interface RetryRecord {
  platform: PlatformType
  channelId: string
  threadId?: number
  sessionId: string
  /** The ORIGINAL message text to re-send verbatim into the same session. */
  text: string
  originalTargets: FeedbackTarget[]
  at: number
  expiresAt: number
}

export interface FeedbackToken {
  /** Monotonic id (diagnostics only). */
  readonly id: number
  readonly adapter: PlatformAdapter
  readonly targets: FeedbackTarget[]
  /** True once the token settled (idempotency guard for callers). */
  readonly settled: boolean
}

export interface ProcessingFeedbackOptions {
  now?: () => number
  /** 还在办 interval. Default 600_000 (10 min). */
  nudgeIntervalMs?: number
  /** 还在办 cap (第 10/20/30 分钟各一句，之后静默). Default 3. */
  maxNudges?: number
  /** RetryRecord TTL. Default 30 min. */
  retryTtlMs?: number
  /**
   * Direct feedback-line send (不加来源行). The HOST records the outbound
   * (outboundLog) so quoting the line keeps routing back to the session.
   * Must never throw into the coordinator (callers wrap).
   */
  send: (
    adapter: PlatformAdapter,
    target: FeedbackTarget,
    sessionId: string,
    text: string,
  ) => Promise<void>
  /**
   * 托管判定（POO-664：人话只对托管平台说）。缺省 = 全部非托管（保守）。
   * The gateway injects a closure over its runtime-swappable
   * ConnectorChannelDeps, so a `setConnectorChannelDeps` swap is honored.
   */
  isManaged?: (platform: PlatformType) => boolean
  /** Injectable logger (diagnostics only — the coordinator never throws). */
  log?: {
    warn(message: string, meta?: Record<string, unknown>): void
  }
}

// ---------------------------------------------------------------------------
// Failure classification (Plan U2 classifyFailure 表)
// ---------------------------------------------------------------------------

const TIMEOUT_TEXT_RE = /timed? ?out|timeout|ETIMEDOUT|deadline/i
const NETWORK_TEXT_RE =
  /network|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|getaddrinfo|proxy|fetch error|connection error|connection refused|connection reset/i
const PERMISSION_TEXT_RE = /401|403|unauthori[sz]ed|forbidden|api key|token/i
const QUOTA_TEXT_RE = /402|billing|insufficient|quota|credit/i

/** typed_error codes that mean quota (billing). */
const QUOTA_CODES = new Set(['billing_error'])
/** typed_error codes that mean rate limiting → network family. */
const RATE_LIMITED_CODES = new Set(['rate_limited'])
/** typed_error codes that mean network/transport (timeout split by text). */
const NETWORK_CODES = new Set([
  'network_error',
  'proxy_error',
  'service_error',
  'service_unavailable',
  'provider_error',
])
/** typed_error codes that mean permission/credentials. */
const PERMISSION_CODES = new Set([
  'invalid_api_key',
  'invalid_credentials',
  'expired_oauth_token',
  'token_expired',
  'mcp_auth_required',
  'data_policy_error',
])

/** Whether the event is a typed_error with an error object payload. */
function readTypedError(event: SessionEvent):
  | { code: string; text: string; canRetry?: boolean }
  | null {
  const error = event.error
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null
  const record = error as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code : ''
  const message = typeof record.message === 'string' ? record.message : ''
  const title = typeof record.title === 'string' ? record.title : ''
  if (!code && !message && !title) return null
  return {
    code,
    text: `${title}\n${message}`,
    ...(typeof record.canRetry === 'boolean' ? { canRetry: record.canRetry } : {}),
  }
}

function readErrorText(event: SessionEvent): string {
  const error = event.error
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const record = error as Record<string, unknown>
    if (typeof record.message === 'string') return record.message
  }
  return ''
}

/**
 * The failure classifier (Plan U2 表, verbatim):
 *   typed code → quota | network(rate) | network(transport, timeout split by
 *   text) | permission | generic; plain string → the same regexes
 *   (timeout → network-text → permission → quota → generic).
 *   offerRetry: timeout/network 恒 true；permission/quota 恒 false；generic
 *   在 typed 且 canRetry===false 时 false，否则 true。
 */
export function classifyFailure(event: SessionEvent): { category: FailureCategory; offerRetry: boolean } {
  const typed = readTypedError(event)
  if (typed) {
    let category: FailureCategory = 'generic'
    if (QUOTA_CODES.has(typed.code)) category = 'quota'
    else if (RATE_LIMITED_CODES.has(typed.code)) category = 'network'
    else if (NETWORK_CODES.has(typed.code)) category = TIMEOUT_TEXT_RE.test(typed.text) ? 'timeout' : 'network'
    else if (PERMISSION_CODES.has(typed.code)) category = 'permission'
    const offerRetry = category === 'timeout' || category === 'network'
      ? true
      : category === 'permission' || category === 'quota'
        ? false
        : typed.canRetry !== false
    return { category, offerRetry }
  }
  const text = readErrorText(event)
  let category: FailureCategory = 'generic'
  if (TIMEOUT_TEXT_RE.test(text)) category = 'timeout'
  else if (NETWORK_TEXT_RE.test(text)) category = 'network'
  else if (PERMISSION_TEXT_RE.test(text)) category = 'permission'
  else if (QUOTA_TEXT_RE.test(text)) category = 'quota'
  return { category, offerRetry: category === 'permission' || category === 'quota' ? false : true }
}

// ---------------------------------------------------------------------------
// isChatRetryText — 七语 retryWord 全收
// ---------------------------------------------------------------------------

/**
 * The seven shipped `messaging.feedback.retryWord` translations. Hardcoded
 * (the interception must keep working even if a locale string drifts) —
 * 与 locales 七语一一对应；新增语言时这里同步补。
 */
const RETRY_WORDS = ['retry', '重试', 'nochmal', 'reintentar', 'újra', '再試行', 'ponów'] as const

const RETRY_TRIM_QUOTES_RE = /^["'“”‘’「」『』„«»]+|["'“”‘’「」『』„«»]+$/g
const RETRY_TRAILING_PUNCT_RE = /[.。!！?？,，;；:：~～…]+$/

/**
 * Whether the text IS a bare chat retry word (七语全收；去首尾空白/引号/句末
 * 标点，可带前导 "/"）。Exact-match only —「再试一次」等句子不是重试指令，
 * 走正常路由。The interception is armed ONLY while a RetryRecord exists, so
 * the wide everyday-word surface (nochmal/újra/ponów) stays controlled.
 */
export function isChatRetryText(text: string): boolean {
  let candidate = text.trim()
  if (candidate.startsWith('/')) candidate = candidate.slice(1)
  candidate = candidate.trim().replace(RETRY_TRIM_QUOTES_RE, '')
  candidate = candidate.replace(RETRY_TRAILING_PUNCT_RE, '').trim()
  if (!candidate) return false
  const lower = candidate.toLowerCase()
  return RETRY_WORDS.some(word => lower === word.toLowerCase())
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

const DEFAULT_NUDGE_INTERVAL_MS = 600_000
const DEFAULT_MAX_NUDGES = 3
const DEFAULT_RETRY_TTL_MS = 30 * 60 * 1000

interface TokenState {
  id: number
  adapter: PlatformAdapter
  targets: FeedbackTarget[]
  meta?: { text?: string; hasAttachments?: boolean }
  sessionId?: string
  isSettled: boolean
  at: number
}

/** r2: the front-desk settle input (see settleFrontDeskReply). */
export interface FrontDeskSettleInput {
  landedSessionId?: string
  /** true ⇔ the decision REALLY dispatched the user text into the session. */
  dispatched?: boolean
  /** true ⇔ the decision also sent a visible reply (问句/回执). */
  replySent?: boolean
}

export class ProcessingFeedbackCoordinator {
  private readonly now: () => number
  private readonly nudgeIntervalMs: number
  private readonly maxNudges: number
  private readonly retryTtlMs: number
  private readonly sendLine: ProcessingFeedbackOptions['send']
  private readonly isManaged: (platform: PlatformType) => boolean
  private readonly log: ProcessingFeedbackOptions['log']

  private seq = 0
  private retrySeq = 0
  /** All live tokens (settled ones are removed). */
  private readonly tokens = new Map<number, TokenState>()
  /** messageId → token (re-entry dedupe + trigger-3 lookup). */
  private readonly tokensByMessageId = new Map<string, TokenState>()
  /** sessionId → live tokens (batch settle + nudge targeting). */
  private readonly sessionTokens = new Map<string, Set<TokenState>>()
  /** Per-session 还在办 state. */
  private readonly nudges = new Map<string, {
    timer: ReturnType<typeof setTimeout>
    startedAt: number
    count: number
  }>()
  /** Sessions whose CURRENT failure turn is settled (trailing-complete guard). */
  private readonly failureSettled = new Set<string>()
  /** RetryRecords keyed by `platform|channelId|threadId`. */
  private readonly retries = new Map<string, RetryRecord>()

  constructor(opts: ProcessingFeedbackOptions) {
    this.now = opts.now ?? Date.now
    this.nudgeIntervalMs = opts.nudgeIntervalMs ?? DEFAULT_NUDGE_INTERVAL_MS
    this.maxNudges = opts.maxNudges ?? DEFAULT_MAX_NUDGES
    this.retryTtlMs = opts.retryTtlMs ?? DEFAULT_RETRY_TTL_MS
    this.sendLine = opts.send
    this.isManaged = opts.isManaged ?? (() => false)
    this.log = opts.log
  }

  // -- begin / bind ---------------------------------------------------------

  /**
   * 触发点 1. Same messageId with an unsettled token → reuse (防重入, no
   * second start). Any new non-retry inbound on the channel clears its
   * RetryRecord. Flag off → a dead token (nothing starts; an existing
   * token's finish still runs — 只撤不加叉 handled at settle time).
   */
  begin(
    adapter: PlatformAdapter,
    targets: FeedbackTarget[],
    meta?: { text?: string; hasAttachments?: boolean },
  ): FeedbackToken {
    const first = targets[0]
    if (first) {
      const existing = this.tokensByMessageId.get(first.messageId)
      if (existing && !existing.isSettled) return this.wrapToken(existing)
    }
    // A new non-retry inbound on this channel voids any pending retry offer.
    if (first) this.retries.delete(retryKey(adapter.platform, first.channelId, first.threadId))
    const state: TokenState = {
      id: ++this.seq,
      adapter,
      targets: [...targets],
      ...(meta ? { meta } : {}),
      isSettled: false,
      at: this.now(),
    }
    this.tokens.set(state.id, state)
    for (const target of targets) this.tokensByMessageId.set(target.messageId, state)
    if (FEATURE_FLAGS.chatFeedback && adapter.processingFeedback) {
      try {
        void adapter.processingFeedback.start(state.targets).catch(() => {})
      } catch {
        // The reaction surface must never break the inbound chain.
      }
    }
    try {
      writeDiagEvent({ event: 'chat_feedback_started', platform: adapter.platform, batchSize: targets.length })
    } catch {
      // Diagnostics are best-effort.
    }
    return this.wrapToken(state)
  }

  /** 触发点 3 (messageId lookup variant — the sendToSession paths). */
  bindByMessageId(messageId: string, sessionId: string): void {
    const state = this.tokensByMessageId.get(messageId)
    if (!state || state.isSettled) return
    this.bindToSession(this.wrapToken(state), sessionId)
  }

  /**
   * 触发点 3. First bind starts the session's 还在办 timer; re-binds are
   * idempotent (钉住路径 landedSessionId 处的补绑). A bind also voids any
   * STALE failure-settled marker: the marker exists only for the trailing
   * complete of the turn that just failed — a NEW turn binding to the same
   * session (the retry interception, the next inbound) must never have its
   * own complete swallowed by the previous turn's marker.
   */
  bindToSession(token: FeedbackToken, sessionId: string): void {
    const state = this.unwrap(token)
    if (!state || state.isSettled) return
    if (state.sessionId === sessionId) return
    this.failureSettled.delete(sessionId)
    if (state.sessionId && state.sessionId !== sessionId) {
      // Re-bound elsewhere (rare race): leave the old session's set alone.
      const old = this.sessionTokens.get(state.sessionId)
      old?.delete(state)
    }
    state.sessionId = sessionId
    let set = this.sessionTokens.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionTokens.set(sessionId, set)
    }
    const wasEmpty = set.size === 0
    set.add(state)
    if (wasEmpty) this.armNudge(sessionId)
  }

  // -- front desk (r2 P1-1) -------------------------------------------------

  /**
   * r2 真值表：dispatched=true∧replySent=false → 绑会话（表情保留等会话事件）；
   * dispatched=true∧replySent=true → 绑会话＋立即撤表情（token 保留「仅文字
   * 反馈」态：还在办继续、失败发人话，终态 finish 幂等）；dispatched=false →
   * 全量结算 replied；缺省（老形状）→ 一律全量结算（向不残留失败）。
   */
  settleFrontDeskReply(token: FeedbackToken, input: FrontDeskSettleInput): void {
    const state = this.unwrap(token)
    if (!state || state.isSettled) return
    if (input.dispatched === true && input.landedSessionId) {
      this.bindToSession(token, input.landedSessionId)
      if (input.replySent === true) {
        // The question IS the response — clear the 「开始处理」 marks now;
        // the token stays alive for failure lines / 还在办 / the final settle.
        this.finishMarks(state, { kind: 'replied' })
      }
      return
    }
    this.settle(state, { kind: 'replied' })
  }

  // -- failures -------------------------------------------------------------

  /**
   * 触发点 5 / renderer errorPresenter. 托管＋开关开 → 发按原因的人话（视
   * 类别附「回『重试』」）、记 RetryRecord、结算该会话全部 token 为 failed
   * （贴 CrossMark）；返回 true = 已处理（renderer 只 resetRun）。返回 false
   * 时调用方走原有 `❌ 原文` 链路。开关关/非托管 → false（不结算不记重试，
   * token 由 onEventDelivered 兜底结算）。
   */
  async presentFailure(adapter: PlatformAdapter, binding: FeedbackBinding, event: SessionEvent): Promise<boolean> {
    // The failure-settled marker must land SYNCHRONOUSLY (before any await)
    // so a trailing complete racing this presentFailure consumes the marker
    // instead of flipping the outcome to succeeded.
    this.failureSettled.add(binding.sessionId)
    if (!FEATURE_FLAGS.chatFeedback) return false
    if (!this.isManaged(binding.platform)) return false
    const cls = classifyFailure(event)
    // 带附件的失败不提示重试（临时文件已清，无法忠实重发）。
    const hasAttachments = this.sessionHasAttachments(binding.sessionId)
    const offerRetry = cls.offerRetry && !hasAttachments
    const line = this.failureLine(cls.category, offerRetry)
    try {
      await this.sendLine(
        adapter,
        { channelId: binding.channelId, ...(binding.threadId !== undefined ? { threadId: binding.threadId } : {}), messageId: '' },
        binding.sessionId,
        line,
      )
    } catch (err) {
      this.log?.warn('chat feedback failure line send failed', {
        event: 'chat_feedback_failure_line_failed',
        platform: binding.platform,
        error: err,
      })
    }
    if (offerRetry) {
      this.recordRetry(adapter.platform, binding, cls.category)
      try {
        writeDiagEvent({ event: 'chat_feedback_retry_offered', platform: binding.platform, category: cls.category })
      } catch {
        // Diagnostics are best-effort.
      }
    }
    this.settleSession(binding.sessionId, {
      kind: 'failed',
      category: cls.category,
      offerRetry,
    })
    return true
  }

  /** 触发点 6. Terminal-event settlement (idempotent with presentFailure). */
  onEventDelivered(adapter: PlatformAdapter, binding: FeedbackBinding, event: SessionEvent): void {
    const sessionId = event.sessionId || binding.sessionId
    if (event.type === 'complete') {
      if (this.failureSettled.has(sessionId)) {
        // 失败回合的尾随 complete — 不改变结算结果、不清 RetryRecord。
        this.failureSettled.delete(sessionId)
        return
      }
      this.settleSession(sessionId, { kind: 'succeeded' })
      // The turn succeeded — any pending retry offer for its channels is
      // stale (the record keyed by session dies with the turn).
      this.dropRetriesForSession(sessionId)
      return
    }
    if (event.type === 'error' || event.type === 'typed_error') {
      // presentFailure normally got here first (flag on). Without it
      // (flag off / presenter absent) settle honestly — 只撤不加叉 when the
      // flag is off (settle downgrades the outcome).
      this.failureSettled.add(sessionId)
      if (this.tokensBySession(sessionId).length > 0) {
        const cls = classifyFailure(event)
        this.settleSession(sessionId, { kind: 'failed', category: cls.category, offerRetry: false })
      }
      return
    }
    if (event.type === 'interrupted') {
      this.settleSession(sessionId, { kind: 'cancelled' })
      return
    }
    // Pause-class questions (permission/credential/auth/attended plan ask) —
    // the question IS a response (FEED-10): clear the 「开始处理」 marks and
    // settle replied. The turn may resume later; the resumed turn's feedback
    // was already consumed (nothing left to settle — 幂等).
    if (
      event.type === 'permission_request'
      || event.type === 'credential_request'
      || event.type === 'auth_request'
      || (event.type === 'plan_submitted' && event.review !== 'unattended')
    ) {
      this.settleSession(sessionId, { kind: 'replied' })
      return
    }
    // 其余 no-op.
  }

  // -- retry ----------------------------------------------------------------

  /** 触发点 2. Consume the channel's live record (expired → gone). */
  consumeRetry(platform: PlatformType, channelId: string, threadId?: number): RetryRecord | undefined {
    const key = retryKey(platform, channelId, threadId)
    const record = this.retries.get(key)
    if (!record) return undefined
    this.retries.delete(key)
    if (record.expiresAt <= this.now()) return undefined
    try {
      writeDiagEvent({
        event: 'chat_feedback_retry_accepted',
        platform,
        category: this.retryCategories.get(key) ?? 'generic',
      })
    } catch {
      // Diagnostics are best-effort.
    }
    this.retryCategories.delete(key)
    return record
  }

  /** 触发点 2 的在途判定：该通道存在未结算 token → 「重试」照常路由不吞。 */
  hasInFlight(platform: PlatformType, channelId: string, threadId?: number): boolean {
    for (const state of this.tokens.values()) {
      if (state.isSettled || state.adapter.platform !== platform) continue
      if (state.targets.some(target => target.channelId === channelId && sameThread(target.threadId, threadId))) {
        return true
      }
    }
    return false
  }

  /** Next synthetic retry message id suffix (`${orig}#retry:${n}`). */
  nextRetrySeq(): number {
    return ++this.retrySeq
  }

  // -- lifecycle ------------------------------------------------------------

  /** 触发点 8: the adapter slot went away — settle its tokens (cancelled),
   *  forget its retry records. Marks are best-effort (the adapter may be
   *  gone — the channel contract swallows). */
  dropPlatform(platform: PlatformType): void {
    for (const state of [...this.tokens.values()]) {
      if (state.adapter.platform !== platform) continue
      this.settle(state, { kind: 'cancelled' })
    }
    for (const [key, record] of [...this.retries]) {
      if (record.platform === platform) {
        this.retries.delete(key)
        this.retryCategories.delete(key)
      }
    }
  }

  /** App shutdown: clear every timer + in-memory state. */
  stop(): void {
    for (const nudge of this.nudges.values()) {
      clearTimeout(nudge.timer)
    }
    this.nudges.clear()
    this.tokens.clear()
    this.tokensByMessageId.clear()
    this.sessionTokens.clear()
    this.failureSettled.clear()
    this.retries.clear()
    this.retryCategories.clear()
  }

  // -- internals ------------------------------------------------------------

  private wrapToken(state: TokenState): FeedbackToken {
    return {
      get id() { return state.id },
      get adapter() { return state.adapter },
      get targets() { return state.targets },
      get settled() { return state.isSettled },
    }
  }

  /** Live state lookup — settled tokens are removed, so post-settle calls no-op. */
  private unwrap(token: FeedbackToken): TokenState | undefined {
    return this.tokens.get(token.id)
  }

  private tokensBySession(sessionId: string): TokenState[] {
    const set = this.sessionTokens.get(sessionId)
    if (!set) return []
    return [...set].filter(state => !state.isSettled)
  }

  private sessionHasAttachments(sessionId: string): boolean {
    return this.tokensBySession(sessionId).some(state => state.meta?.hasAttachments === true)
  }

  /** Retry category per live record key (diag only — not part of the record shape). */
  private readonly retryCategories = new Map<string, FailureCategory>()

  private recordRetry(platform: PlatformType, binding: FeedbackBinding, category: FailureCategory): void {
    const state = this.tokensBySession(binding.sessionId)
      .find(candidate => candidate.adapter.platform === platform)
    const originalTargets = state?.targets
      ?? [{ channelId: binding.channelId, ...(binding.threadId !== undefined ? { threadId: binding.threadId } : {}), messageId: '' }]
    const now = this.now()
    const key = retryKey(platform, binding.channelId, binding.threadId)
    const record: RetryRecord = {
      platform,
      channelId: binding.channelId,
      sessionId: binding.sessionId,
      text: state?.meta?.text ?? '',
      originalTargets,
      at: now,
      expiresAt: now + this.retryTtlMs,
    }
    if (binding.threadId !== undefined) record.threadId = binding.threadId
    this.retries.set(key, record)
    this.retryCategories.set(key, category)
  }

  private dropRetriesForSession(sessionId: string): void {
    for (const [key, record] of [...this.retries]) {
      if (record.sessionId === sessionId) {
        this.retries.delete(key)
        this.retryCategories.delete(key)
      }
    }
  }

  private failureLine(category: FailureCategory, offerRetry: boolean): string {
    const base = i18n.t(`messaging.feedback.fail.${category}`)
    // POO-664 计划③: a guard that the dynamic key RESOLVED (not the key
    // itself) — a missing translation must never surface as a raw key.
    const body = base.startsWith('messaging.feedback.fail.')
      ? i18n.t('messaging.feedback.fail.generic')
      : base
    if (!offerRetry) return body
    const word = i18n.t('messaging.feedback.retryWord')
    const hint = i18n.t('messaging.feedback.retryHint', { word })
    return `${body}\n${hint}`
  }

  private armNudge(sessionId: string): void {
    // POO-664 开关语义: the 还在办 line is FEEDBACK — the operator switch
    // off means silent (the token itself still tracks for failure lines).
    if (!FEATURE_FLAGS.chatFeedback) return
    if (this.nudges.has(sessionId)) return
    const state = {
      timer: null as unknown as ReturnType<typeof setTimeout>,
      startedAt: this.now(),
      count: 0,
    }
    const schedule = (): void => {
      state.timer = setTimeout(() => {
        this.fireNudge(sessionId, state, schedule)
      }, this.nudgeIntervalMs)
      state.timer.unref?.()
    }
    schedule()
    this.nudges.set(sessionId, state)
  }

  private fireNudge(
    sessionId: string,
    state: { timer: ReturnType<typeof setTimeout>; startedAt: number; count: number },
    schedule: () => void,
  ): void {
    const live = this.tokensBySession(sessionId)
    if (live.length === 0) {
      this.nudges.delete(sessionId)
      return
    }
    state.count += 1
    if (state.count > this.maxNudges) {
      // 一次任务最多提醒 N 次 — 之后静默（token 继续等终态）。
      this.nudges.delete(sessionId)
      return
    }
    const minutes = Math.max(1, Math.round((this.now() - state.startedAt) / 60_000))
    const text = i18n.t('messaging.feedback.nudge', { minutes })
    // One line per distinct channel (连发三条同一通道 = 一句，防轰炸)。
    const seen = new Set<string>()
    for (const token of live) {
      const channelKey = `${token.adapter.platform}|${token.targets[0]?.channelId ?? ''}|${token.targets[0]?.threadId ?? ''}`
      if (seen.has(channelKey)) continue
      seen.add(channelKey)
      const target = token.targets[0]
      if (!target) continue
      void this.sendLine(token.adapter, { channelId: target.channelId, ...(target.threadId !== undefined ? { threadId: target.threadId } : {}), messageId: '' }, sessionId, text)
        .catch(() => {})
    }
    try {
      writeDiagEvent({
        event: 'chat_feedback_nudge',
        platform: live[0]!.adapter.platform,
        nudge: state.count,
        durationMs: this.now() - state.startedAt,
      })
    } catch {
      // Diagnostics are best-effort.
    }
    schedule()
  }

  private clearNudgeIfIdle(sessionId: string): void {
    const live = this.sessionTokens.get(sessionId)
    if (live && live.size > 0) return
    const nudge = this.nudges.get(sessionId)
    if (nudge) {
      clearTimeout(nudge.timer)
      this.nudges.delete(sessionId)
    }
    this.sessionTokens.delete(sessionId)
  }

  /** Settle every live token of a session with one outcome (触发点 7). */
  private settleSession(sessionId: string, outcome: FeedbackOutcome): void {
    for (const state of this.tokensBySession(sessionId)) {
      this.settle(state, outcome)
    }
  }

  private settle(state: TokenState, outcome: FeedbackOutcome): void {
    if (state.isSettled) return
    state.isSettled = true
    this.tokens.delete(state.id)
    for (const target of state.targets) {
      const mapped = this.tokensByMessageId.get(target.messageId)
      if (mapped === state) this.tokensByMessageId.delete(target.messageId)
    }
    if (state.sessionId) {
      this.sessionTokens.get(state.sessionId)?.delete(state)
      this.clearNudgeIfIdle(state.sessionId)
    }
    // 开关关闭：finish 仍执行（只撤不加叉）。
    const channelOutcome: FeedbackOutcome =
      outcome.kind === 'failed' && !FEATURE_FLAGS.chatFeedback ? { kind: 'succeeded' } : outcome
    this.finishMarks(state, channelOutcome)
    try {
      writeDiagEvent({
        event: 'chat_feedback_settled',
        platform: state.adapter.platform,
        outcome: outcome.kind,
        ...(outcome.kind === 'failed' ? { category: outcome.category } : {}),
        batchSize: state.targets.length,
        durationMs: this.now() - state.at,
      })
    } catch {
      // Diagnostics are best-effort.
    }
  }

  /** The channel finish — the ONLY place marks are touched. Never throws. */
  private finishMarks(state: TokenState, outcome: FeedbackOutcome): void {
    const channel = state.adapter.processingFeedback
    if (!channel) return
    try {
      void channel.finish(state.targets, outcome).catch((err) => {
        this.log?.warn('chat feedback channel finish failed', {
          event: 'chat_feedback_finish_failed',
          platform: state.adapter.platform,
          error: err,
        })
      })
    } catch (err) {
      this.log?.warn('chat feedback channel finish threw', {
        event: 'chat_feedback_finish_failed',
        platform: state.adapter.platform,
        error: err,
      })
    }
  }
}

function retryKey(platform: PlatformType, channelId: string, threadId?: number): string {
  return `${platform}|${channelId}|${threadId ?? ''}`
}

function sameThread(a: number | undefined, b: number | undefined): boolean {
  return (a ?? undefined) === (b ?? undefined)
}
