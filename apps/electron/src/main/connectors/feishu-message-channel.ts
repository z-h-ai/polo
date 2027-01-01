/**
 * POO-513 U5 — the Feishu MESSAGE channel driver (Electron main only).
 *
 * The connect flow's DATA half (identity) lives in feishu-driver.ts; this
 * module owns the MESSAGING half against the bundled lark-cli 1.0.101
 * contract (Plan §1.4, pinned by U0-adjacent recon; every parser is TOLERANT
 * — a field the real envelope names differently degrades to absent and only
 * the string tables/fixtures need a U0 backfill, never a throw):
 *
 *   preflight  `event consume im.message.receive_v1 --as bot --dry-run`
 *              ok → proceed; missing-permission shape (+ whitelisted link)
 *              → the caller opens the grant page and re-checks; anything
 *              else → the channel is messaging_unavailable.
 *   consumer   `event consume im.message.receive_v1 --as bot` — a LONG-RUN
 *              child whose STDIN STAYS OPEN for its whole life (the CLI
 *              treats stdin EOF as the stop signal — ['ignore','pipe','pipe']
 *              or an early end() would kill the consumer instantly). stdout
 *              is incremental NDJSON; events map to inbound messages;
 *              exits are classified revoked (auth-shaped) vs transient
 *              (exponential backoff re-pull, 30s cap).
 *   send       `im +messages-send --as bot --user-id <openId> --text - --json`
 *              — the body rides STDIN; the reply's message_id is deep-found
 *              tolerantly.
 *   stop       close stdin → 3s grace → SIGKILL → `event stop` (retry once
 *              with --force) so the event bus daemon never orphans.
 *   health     every 10 minutes `auth status --json`: parsed successfully
 *              AND not authorized → revoked (the user pulled the grant).
 *
 * Every CLI path comes from the driver's resolveCliPath() (the
 * POLO_TEST_LARK_CLI guard semantics live there) and every spawn inherits
 * the instance-isolated env (HOME/XDG_CONFIG_HOME → the instance home), so
 * the message channel can never touch a user-installed CLI login.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { isAllowedFeishuAuthUrl, parseAuthStatusAuthorized } from './feishu-driver'

/** Structured log meta (MessagingLogger-compatible shape). */
export type FeishuChannelLogMeta = Record<string, unknown>

/** One message-channel CLI call context (driver.channelContext()). */
export interface FeishuChannelContext {
  /** Absolute CLI path (already through resolveCliPath's guard chain). */
  cliPath: string
  /** The instance-isolated home (HOME/XDG_CONFIG_HOME inside). */
  home: string
  /** The spawn env (instanceCliEnv(home)). */
  env: NodeJS.ProcessEnv
  /**
   * POO-576 review: lazily (RE)resolved spawn env — called immediately before
   * EVERY consumer spawn (event consume, restart, event stop) so a deleted
   * temp entry is rebuilt (ensureLarkCliHome) instead of spawning against a
   * dangling HOME. Absent → `env` is used as-is (legacy contexts).
   */
  ensureEnv?: () => NodeJS.ProcessEnv
}

/** Logger surface the channel needs (structurally MessagingLogger-compatible). */
export interface FeishuChannelLogger {
  info(message: string, meta?: FeishuChannelLogMeta): void
  warn(message: string, meta?: FeishuChannelLogMeta): void
  error(message: string, meta?: FeishuChannelLogMeta): void
}

const NOOP_LOGGER: FeishuChannelLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

// ---------------------------------------------------------------------------
// Preflight classifier
// ---------------------------------------------------------------------------

export type PreflightVerdict =
  | { kind: 'ok' }
  | { kind: 'missing_permission'; url: string | null }
  | { kind: 'other'; message: string }

/**
 * Tolerant permission-shape markers for the dry-run output. The REAL
 * envelope is pinned by U0; until then anything that smells like a grant
 * problem (and carries an official-domain link) counts as
 * missing_permission so the user gets the 补开页 instead of a dead end.
 */
const MISSING_PERMISSION_RE = /permission|denied|forbidden|scope|authoriz|grant|no sufficient|appid/i

/**
 * Classify one `--dry-run` preflight result. `ok` is the process verdict;
 * POO-576 复审 (P1): NETWORK signatures win BEFORE the permission shapes —
 * MISSING_PERMISSION_RE matches whole-output text, so an offline machine's
 * dry run ("check permission failed: i/o timeout") would misclassify as
 * missing_permission, and the boot-restore path would IRREVERSIBLY delete a
 * row for what is a transient network failure. Network-flavored output →
 * 'other' (the restore path treats 'other' as "start the channel" — the
 * keep-row rules take over). The output then decides the missing-permission
 * branch (its whitelisted link is lifted tolerantly and gated by the same
 * authorization-domain whitelist as the pairing pages — a foreign URL never
 * drives the browser).
 */
export function classifyPreflight(ok: boolean, output: string): PreflightVerdict {
  if (ok && !/"ok"\s*:\s*false/.test(output)) return { kind: 'ok' }
  if (NETWORK_EXIT_TAIL_RE.test(output)) {
    return { kind: 'other', message: output.trim().slice(0, 400) || 'network-flavored dry-run failure' }
  }
  const url = extractChannelUrl(output)
  if (MISSING_PERMISSION_RE.test(output)) {
    return { kind: 'missing_permission', url }
  }
  return { kind: 'other', message: output.trim().slice(0, 400) || 'dry-run failed' }
}

/**
 * Lift the first whitelisted official-domain URL from channel output.
 * Non-official URLs are dropped here (defense in depth — the browser gate
 * in the driver would refuse them anyway).
 */
export function extractChannelUrl(output: string): string | null {
  // N7-①（修复轮 2）: the real CLI (Go encoding/json) HTML-escapes `&` in
  // JSON string values — the hint carries `...a=1\u0026b=2` LITERALLY when
  // the tail is read as text. Decode it before URL extraction, or the
  // browser opens a broken one-parameter URL.
  const decoded = output.replace(/\\u0026/gi, '&')
  const matches = decoded.match(/https?:\/\/[^\s"'<>]+/g) ?? []
  for (const candidate of matches) {
    if (isAllowedFeishuAuthUrl(candidate)) return candidate
  }
  return null
}

// ---------------------------------------------------------------------------
// Inbound event mapping
// ---------------------------------------------------------------------------

/** One inbound owner message, adapter-shaped (gateway IncomingMessage parity). */
export interface FeishuInboundEvent {
  /** The p2p peer id (sender_id) — the reply channelId. */
  channelId: string
  /** Platform message id (dedupe + quote-reply key). */
  messageId: string
  senderId: string
  senderName?: string
  text: string
  /** Unix ms (create_time sec tolerated). */
  timestamp: number
  /** The quoted message id (reply_to, else root_id) when the user quoted. */
  replyToMessageId?: string
  /** Raw chat_type when the envelope carried one ('p2p' expected). */
  chatType?: string
  /**
   * POO-665 U5: the media the event carries (RESOURCE KEYS ONLY — the
   * download happens in the gateway's enrichment stage, never here: the
   * consumer stays synchronous so 664's 表情 can fire on arrival).
   */
  attachments?: Array<{ type: 'photo' | 'document'; fileId: string; fileName?: string }>
  /**
   * POO-665 U5: kinds Polo cannot process (voice/video/sticker/other) — the
   * gateway answers one honest sentence instead of silently swallowing.
   */
  unsupported?: Array<'voice' | 'video' | 'sticker' | 'other'>
}

/** One extracted media resource key (photo = image_key, document = file_key). */
export interface FeishuResourceKey {
  type: 'photo' | 'document'
  fileId: string
  fileName?: string
}

/**
 * POO-665 U5 — the ONE resource-key extraction table (U6's quote fetch
 * reuses it, 一处事实一个识别器). Three content shapes, all tolerated:
 *   1. JSON: `{"image_key":"img_…"}` / `{"file_key":"file_…","file_name":"…"}`
 *   2. rendered markers: `<image key="img_…"/>` / `<file key="file_…" name="…"/>`
 *   3. bare keys: `img_[A-Za-z0-9_]+` / `file_[A-Za-z0-9_]+`
 */
export function extractResourceKeys(content: string): FeishuResourceKey[] {
  const out: FeishuResourceKey[] = []
  const seen = new Set<string>()
  const push = (type: 'photo' | 'document', fileId: string, fileName?: string): void => {
    if (!fileId || seen.has(fileId)) return
    seen.add(fileId)
    out.push({ type, fileId, ...(fileName !== undefined ? { fileName } : {}) })
  }
  const trimmed = content.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const imageKey = str(parsed['image_key'])
      if (imageKey) push('photo', imageKey)
      const fileKey = str(parsed['file_key'])
      if (fileKey) push('document', fileKey, str(parsed['file_name']) ?? undefined)
    } catch {
      // Not JSON — the marker/bare scans below still apply.
    }
  }
  for (const match of content.matchAll(/<image\s+key="([^"]+)"/g)) push('photo', match[1]!)
  for (const match of content.matchAll(/<file\s+key="([^"]+)"(?:\s+name="([^"]*)")?/g)) {
    push('document', match[1]!, match[2] || undefined)
  }
  if (out.length === 0) {
    // POO-666 U8 立证修复（run1b H03 四次真机失败）：Feishu v3 图片键含连字符
    // （img_v3_0218u_<uuid 带连字符>），裸键扫描的字符类不带 `-` 时在第一个
    // 连字符处截断——产品拿半截键调 resources-download，CLI 恒 exit 4
    // （234003 File not in msg），四次 download_failed 全是这一刀。
    // 事件内容为格式化串（[Image: …]）时 JSON 分支不命中，走的就是这里。
    const img = content.match(/img_[A-Za-z0-9_-]+/)
    if (img) push('photo', img[0].replace(/-+$/, ''))
    const file = content.match(/file_[A-Za-z0-9_-]+/)
    if (file) push('document', file[0].replace(/-+$/, ''))
  }
  return out
}

/** The declared Feishu message_type → the Polo-side unsupported kind. */
const DECLARED_UNSUPPORTED: Record<string, 'voice' | 'video' | 'sticker' | 'other'> = {
  audio: 'voice',
  media: 'video',
  sticker: 'sticker',
}

/** The content string the event carried (JSON text or object serialization). */
function rawEventContent(event: Record<string, unknown>): string | null {
  const content = event['content']
  if (typeof content === 'string') return content
  if (content && typeof content === 'object') return JSON.stringify(content)
  return null
}

/**
 * POO-665 U5: parse one event's content into (text | media keys | unsupported
 * kinds). `message_type` drives when present (missing → infer from the
 * content's keys; no keys → today's text behavior, byte-identical). Text/
 * post/interactive keep the legacy text extraction.
 */
function parseEventContent(event: Record<string, unknown>): {
  text: string
  attachments: FeishuResourceKey[]
  unsupported: Array<'voice' | 'video' | 'sticker' | 'other'>
} {
  const declared = str(event['message_type']) ?? undefined
  const raw = rawEventContent(event)
  if (declared === 'image' || declared === 'file' || (declared === undefined && raw !== null)) {
    const keys = raw !== null ? extractResourceKeys(raw) : []
    const wantPhotos = declared === 'image'
      || (declared === undefined && keys.some(key => key.type === 'photo'))
    const wantFiles = declared === 'file'
      || (declared === undefined && keys.length > 0 && keys.every(key => key.type === 'document'))
    if (wantPhotos) {
      return { text: '', attachments: keys.filter(key => key.type === 'photo'), unsupported: [] }
    }
    if (wantFiles) {
      return { text: '', attachments: keys.filter(key => key.type === 'document'), unsupported: [] }
    }
    // A declared image/file whose content yields no key: empty text (never
    // route the raw JSON/markers as user words).
    if (declared === 'image' || declared === 'file') {
      return { text: '', attachments: [], unsupported: [] }
    }
  }
  if (declared !== undefined && DECLARED_UNSUPPORTED[declared] !== undefined) {
    return { text: '', attachments: [], unsupported: [DECLARED_UNSUPPORTED[declared]!] }
  }
  // 其余非 text/post/interactive 的已知类型 → other (如实回「还没法看」).
  if (declared !== undefined && !['text', 'post', 'interactive'].includes(declared)) {
    return { text: '', attachments: [], unsupported: ['other'] }
  }
  return { text: extractEventText(event), attachments: [], unsupported: [] }
}

/**
 * Map one consume NDJSON line to an inbound event, or null when the line is
 * not a routable message (non-p2p chat, the bot's own traffic, duplicates,
 * unparsable shapes). Tolerant by contract: an absent chat_type is treated
 * as p2p (pass) — the U0 fixture work pins the real field names.
 */
export function mapConsumeLine(line: string, seen: Set<string>): FeishuInboundEvent | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
  // The CLI may wrap the event in an ok/data envelope — unwrap one level.
  const envelope = parsed['data']
  const event = (envelope && typeof envelope === 'object' && !Array.isArray(envelope)
    ? envelope
    : parsed) as Record<string, unknown>

  const messageId = str(event['message_id'])
  if (!messageId) return null
  // Dedupe: the event bus can redeliver; a small LRU keeps the hot window.
  if (seen.has(messageId)) return null
  seen.add(messageId)
  if (seen.size > 512) {
    // Evict the OLDEST entries (Set iterates insertion order).
    const excess = seen.size - 512
    let dropped = 0
    for (const key of seen) {
      seen.delete(key)
      dropped += 1
      if (dropped >= excess) break
    }
  }

  const chatType = str(event['chat_type']) ?? undefined
  if (chatType !== undefined && chatType !== 'p2p') return null
  const senderType = str(event['sender_type'])
  if (senderType === 'bot') return null

  const senderId = str(event['sender_id'])
  if (!senderId) return null

  const replyTo = str(event['reply_to'])
    ?? str(event['root_id'])
    // POO-665 U5: 零成本兜底 — some envelopes carry the direct parent instead.
    ?? str(event['parent_id'])
    ?? str(event['upper_message_id'])
    ?? undefined
  const senderName = str(event['sender_name']) ?? undefined

  const media = parseEventContent(event)
  return {
    channelId: senderId,
    messageId,
    senderId,
    ...(senderName ? { senderName } : {}),
    text: media.text,
    timestamp: extractEventTimestamp(event),
    ...(replyTo ? { replyToMessageId: replyTo } : {}),
    ...(chatType ? { chatType } : {}),
    ...(media.attachments.length > 0 ? { attachments: media.attachments } : {}),
    ...(media.unsupported.length > 0 ? { unsupported: media.unsupported } : {}),
  }
}

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Text: `text` field, else a JSON-string `content` ({text}), else raw content. */
function extractEventText(event: Record<string, unknown>): string {
  const direct = str(event['text'])
  if (direct !== null) return direct
  const content = event['content']
  if (typeof content === 'string') {
    try {
      const inner = JSON.parse(content) as Record<string, unknown>
      const innerText = str(inner['text'])
      if (innerText !== null) return innerText
    } catch {
      // Plain string content.
    }
    return content
  }
  if (content && typeof content === 'object') {
    const innerText = str((content as Record<string, unknown>)['text'])
    if (innerText !== null) return innerText
  }
  return ''
}

function extractEventTimestamp(event: Record<string, unknown>): number {
  const sec = event['create_time']
  if (typeof sec === 'number' && sec > 0) return Math.floor(sec * 1000)
  const ms = event['timestamp']
  if (typeof ms === 'number' && ms > 0) return Math.floor(ms)
  return Date.now()
}

// ---------------------------------------------------------------------------
// Consumer lifecycle
// ---------------------------------------------------------------------------

/**
 * How the consumer's child exited (classified from its final output).
 * POO-576 U3 adds 'permanent': the official tool itself is broken on this
 * machine (the event bus daemon could not start — the too-long HOME socket
 * family) — retrying with backoff can never succeed, so a permanent exit
 * does NOT schedule a restart.
 */
export type ConsumerExitKind = 'revoked' | 'transient' | 'permanent'

export interface FeishuMessageConsumerOptions {
  ctx: FeishuChannelContext
  /** Every routable inbound message. Exceptions inside are isolated. */
  onEvent: (event: FeishuInboundEvent) => void
  /** Channel health transitions (transient-exit backoff windows). */
  onState?: (state: 'ready' | 'unavailable') => void
  /** Terminal exit (revoked = auth-shaped; permanent = the tool cannot start). */
  onExit?: (kind: ConsumerExitKind) => void
  /**
   * N2（修复轮 2）: the CLI's documented readiness line on stderr
   * (`[event] ready event_key=…`). Fired at most once per process — the
   * caller may treat the consumer as serving events the moment this fires,
   * WITHOUT an `event status` roundtrip.
   */
  onReady?: () => void
  logger?: FeishuChannelLogger
  /** Restart backoff base (tests shrink this). Default 1s. */
  backoffBaseMs?: number
  /** Restart backoff cap (Plan §1.4: 30s). */
  backoffCapMs?: number
  now?: () => number
}

export class FeishuMessageConsumer {
  private readonly opts: FeishuMessageConsumerOptions
  private readonly log: FeishuChannelLogger
  private readonly seen = new Set<string>()
  private child: ChildProcess | null = null
  private buffer = ''
  /** Final output tail for exit classification. */
  private outputTail = ''
  private stopping = false
  private exitKind: ConsumerExitKind | null = null
  /** The most recent classified exit (POO-576 U3: the driver/watch read it). */
  private lastExitInfo: { kind: ConsumerExitKind; exitCode: number | null; tail: string } | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private restartRound = 0
  /** POO-576 review: monotonic exit counter — lets a watcher tell WHICH exit it already handled. */
  private exitSeqCounter = 0
  /**
   * POO-664 U5: the per-process readiness signal — fired at most once by
   * {@link markReady} so the orchestrator can flip the row's 'reconnecting'
   * back to 'ready' (the consumer never spoke 'ready' before this; the
   * feishu-connector-driver.test.ts pins :461's 'unavailable' contract,
   * which stays untouched).
   */
  private readyReported = false
  /**
   * POO-678: a ready line that landed before `opts.onState` existed — the
   * state seam is wired late (post-await in the orchestrator's adoptChannel),
   * and the one-shot signal must be HELD, not dropped, until
   * {@link flushPendingReady} replays it.
   */
  private pendingReadyFlush = false

  constructor(options: FeishuMessageConsumerOptions) {
    this.opts = options
    this.log = options.logger ?? NOOP_LOGGER
  }

  /** Whether the exit was classified revoked (the grant was pulled). */
  get revoked(): boolean {
    return this.exitKind === 'revoked'
  }

  /**
   * POO-576 U3: the most recent classified exit (kind + code + the output
   * tail it was classified from). Null while the current process has never
   * exited. The driver's readiness loop and the orchestrator's boot-restore
   * watch use it for the permanent / consecutive-exit verdicts.
   */
  get lastExit(): { kind: ConsumerExitKind; exitCode: number | null; tail: string } | null {
    return this.lastExitInfo
  }

  /**
   * POO-576 review: the sequence number of `lastExit` — bumped on every
   * classified exit. A watcher that acted on exit N compares against this to
   * recognize a NEW exit (the restore watch's restart-once-per-permanent rule).
   */
  get lastExitSeq(): number {
    return this.exitSeqCounter
  }

  /**
   * POO-576 review (P1): whether a restart is already SCHEDULED (backoff
   * window). The boot-restore watch's deadline verdict must NOT reset a row
   * whose consumer is dead-but-about-to-restart — a backoff window at the
   * 30s mark is normal operation, not a broken channel.
   */
  get restartPending(): boolean {
    return this.restartTimer !== null
  }

  /**
   * POO-576 U3: whether a consumer process is currently alive (false during
   * restart backoff windows — the restore watch's「进程已死」verdict).
   */
  get running(): boolean {
    return this.child !== null
  }

  /**
   * POO-664 U5: report readiness AT MOST ONCE PER PROCESS — from the CLI's
   * stderr ready line AND from the first successfully dispatched inbound
   * event (a restart whose stderr line was missed still proves liveness by
   * delivering an event). The orchestrator's handleChannelState('ready')
   * uses it to flip 'reconnecting' → 'ready' and send the one-shot recovery
   * notice. A backoff RESTART spawns a fresh process — start() resets the
   * flag so the restarted consumer can report ready again (the reconnecting
   * row must come back).
   */
  private markReady(): void {
    if (this.readyReported) return
    this.readyReported = true
    // POO-678 (CNB 门禁实钉): the ready line can land BEFORE the orchestrator
    // wires `opts.onState` — the connect path's adoptChannel wires the state
    // seam only AFTER an await (registerExternalAdapter), and on Linux the
    // first spawn's immediate `[event] ready` stderr chunk is delivered inside
    // that window (gate cnb-skb-1kb8d3hri trace: `markReady fired
    // onState=undefined`). Dropping the one-shot signal left the row on
    // 'starting' forever — hold it; wireConsumerExitHandler flushes once the
    // seam exists.
    if (this.opts.onState) {
      try {
        this.opts.onState('ready')
      } catch {
        // A broken state callback must not kill the consumer.
      }
      return
    }
    this.pendingReadyFlush = true
  }

  /**
   * POO-678: flush a ready that fired before the state seam was wired
   * (see markReady). Idempotent — a second call is a no-op; when nothing
   * was held this is a no-op too. Callers: the orchestrator's
   * wireConsumerExitHandler, right after it assigns `opts.onState`.
   */
  flushPendingReady(): void {
    if (!this.pendingReadyFlush) return
    this.pendingReadyFlush = false
    try {
      this.opts.onState?.('ready')
    } catch {
      // Same tolerance as markReady.
    }
  }

  /**
   * POO-576 review: the spawn env for THIS spawn — ensureEnv (rebuild a
   * cleaned entry) wins over the construction-time snapshot.
   */
  private spawnEnv(): NodeJS.ProcessEnv {
    return this.opts.ctx.ensureEnv?.() ?? this.opts.ctx.env
  }

  /** Spawn the long-poll consumer. stdin STAYS OPEN for the whole life. */
  start(): void {
    if (this.child || this.stopping) return
    let child: ChildProcess
    try {
      child = spawn(this.opts.ctx.cliPath, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], {
        env: this.spawnEnv(),
        // Plan §1.4 易错清单: ['ignore','pipe','pipe'] would EOF the CLI's
        // stdin immediately and kill the consumer — stdin is a pipe and is
        // NEVER ended until stop().
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      this.log.error('failed to spawn feishu message consumer', {
        event: 'feishu_consumer_spawn_failed',
        error: err,
      })
      this.scheduleRestart()
      return
    }
    this.child = child
    this.buffer = ''
    // P1-2（审查修复轮）: every start() begins with a CLEAN classification
    // tail — a tail carried over from a previous run would classify this
    // run's exit by the LAST run's output.
    this.outputTail = ''
    // POO-664 U5: a fresh PROCESS may report ready again (the restart after
    // a transient exit is what flips 'reconnecting' back to 'ready').
    this.readyReported = false
    // POO-678: a pre-wiring hold belongs to the DEAD process — the restarted
    // child reports its own ready (never replay a stale hold).
    this.pendingReadyFlush = false
    this.log.info('feishu message consumer started', { event: 'feishu_consumer_started' })

    const admitTail = (chunk: Buffer | string): void => {
      this.outputTail = (this.outputTail + String(chunk)).slice(-4096)
    }
    // N2（修复轮 2）: the CLI documents its readiness on stderr as
    // `[event] ready event_key=…` — surface it to the caller the moment it
    // appears (once per process; a restarted consumer re-arms).
    let readySignaled = false
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      admitTail(chunk)
      if (readySignaled) return
      if (/\[event\]\s+ready\b/.test(chunk)) {
        readySignaled = true
        // POO-664 U5: the stderr readiness line is also the row's honest
        // 'ready' signal (reconnecting → ready recovery rides it).
        this.markReady()
        try {
          this.opts.onReady?.()
        } catch {
          // A broken readiness callback must not kill the stream reader.
        }
      }
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      let newlineAt = this.buffer.indexOf('\n')
      while (newlineAt !== -1) {
        const line = this.buffer.slice(0, newlineAt)
        this.buffer = this.buffer.slice(newlineAt + 1)
        this.dispatchLine(line)
        // P1-2（审查修复轮）: a NORMAL stdout event line NEVER joins the
        // exit-classification tail — its USER TEXT may legitimately contain
        // auth words ('帮我看下这个 OAuth 报错'), and the old whole-chunk
        // admission mis-killed live connections as revoked on a transient
        // crash. Only a structured error envelope rides stdout into the tail.
        if (/^\s*\{.*"ok"\s*:\s*false/.test(line)) admitTail(`${line}\n`)
        newlineAt = this.buffer.indexOf('\n')
      }
      if (this.buffer.length > 1024 * 1024) this.buffer = this.buffer.slice(-512 * 1024)
    })

    // P1-2（审查修复轮）: STDERR is the only free-text stream the exit
    // classifier trusts (its handler above); stdout contributes ONLY the
    // structured error envelopes admitted in the data handler above.

    child.on('error', (err) => {
      this.log.error('feishu message consumer spawn error', {
        event: 'feishu_consumer_error',
        error: err,
      })
    })

    child.on('close', (code) => {
      this.child = null
      if (this.stopping) return
      // N3（修复轮 2）: the exit CODE rides the classification (3 = the
      // CLI's auth contract); POO-576 U3 adds the permanent shape (the
      // event bus daemon cannot start on this machine).
      const kind = classifyConsumerExit(this.outputTail, code)
      this.exitSeqCounter += 1
      this.lastExitInfo = { kind, exitCode: code ?? null, tail: this.outputTail }
      this.log.warn('feishu message consumer exited', {
        event: 'feishu_consumer_exited',
        code,
        kind,
      })
      if (kind === 'revoked') {
        this.exitKind = 'revoked'
        this.opts.onExit?.('revoked')
        return
      }
      if (kind === 'permanent') {
        // POO-576 U3: a broken tool never becomes ready by retrying — no
        // restart, the caller decides (fast connect failure / boot reset).
        this.opts.onExit?.('permanent')
        return
      }
      this.opts.onState?.('unavailable')
      this.scheduleRestart()
    })
  }

  /**
   * Stop the consumer AND the event bus daemon: close stdin first (the
   * CLI's documented stop signal), give it 3s, SIGKILL if it lingers, then
   * `event stop` (retry once with --force). Never throws.
   *
   * POO-577 U4-F: `fast` is the QUIT-path stop — stdin end, SIGTERM, 1s,
   * SIGKILL, and the `event stop` daemon one-shots are SKIPPED (each can
   * burn up to 15s; the official daemon self-exits ~30s after its last
   * consumer leaves, and whatever lingers is handled by the boot sweep).
   */
  async stop(options: { fast?: boolean } = {}): Promise<void> {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    if (child && child.exitCode === null) {
      // 1) stdin EOF is the CLI's stop signal — close it first.
      try {
        child.stdin?.end()
      } catch {
        // Already gone.
      }
      if (options.fast) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Already gone.
        }
      }
      // 2) grace (fast path: 1s), then SIGKILL.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // Already gone.
          }
          resolve()
        }, options.fast ? 1_000 : 3_000)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    this.child = null
    if (options.fast) return
    // 3) Stop the event bus daemon (orphan prevention). `event stop` first;
    //    a failure retries once with --force.
    const stoppedDaemon = await this.runOneShot(['event', 'stop'])
    await this.runOneShot(['event', 'stop', '--force'], {
      onlyIfPreviousFailed: true,
      previousOk: stoppedDaemon,
    })
  }

  private async runOneShot(
    args: string[],
    options: { onlyIfPreviousFailed?: boolean; previousOk?: boolean } = {},
  ): Promise<boolean> {
    if (options.onlyIfPreviousFailed && options.previousOk !== false) return true
    return new Promise<boolean>((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(this.opts.ctx.cliPath, args, {
          env: this.spawnEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch {
        resolve(false)
        return
      }
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          try { child.kill('SIGKILL') } catch { /* gone */ }
          resolve(false)
        }
      }, 15_000)
      timer.unref?.()
      child.on('error', () => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(false) }
      })
      child.on('close', (code) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(code === 0) }
      })
    })
  }

  private scheduleRestart(): void {
    if (this.stopping) return
    const base = this.opts.backoffBaseMs ?? 1_000
    const cap = this.opts.backoffCapMs ?? 30_000
    const delay = Math.min(cap, base * 2 ** this.restartRound)
    this.restartRound += 1
    this.log.info('feishu message consumer restart scheduled', {
      event: 'feishu_consumer_restart_scheduled',
      delayMs: delay,
      round: this.restartRound,
    })
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.start()
    }, delay)
    this.restartTimer.unref?.()
  }

  private dispatchLine(line: string): void {
    const event = mapConsumeLine(line, this.seen)
    if (!event) return
    this.log.info('feishu inbound message', {
      event: 'feishu_inbound',
      channelId: event.channelId,
      messageId: event.messageId,
      // POO-666 U8 引用链观测：reply_to 映射与原始消费行尾部落盘——网页版回复
      // 的 reply 字段形状两次实测不一致（第一次带、重做不带），留痕定位映射缺口。
      replyToMessageId: event.replyToMessageId ?? null,
      rawLineTail: line.slice(-400),
    })
    // POO-664 U5: a delivered event proves the channel is serving even when
    // the stderr readiness line was missed (restart edge) — same once-per-
    // process 'ready' report.
    this.markReady()
    try {
      this.opts.onEvent(event)
    } catch (err) {
      this.log.error('feishu inbound handler failed', {
        event: 'feishu_inbound_handler_failed',
        error: err,
      })
    }
  }
}

/**
 * POO-576 U3: the official tool's own broken-on-this-machine signature — the
 * event bus daemon cannot create its socket (the too-long-HOME family).
 * Retrying with backoff cannot fix it, so it is PERMANENT.
 */
const PERMANENT_EXIT_TAIL_RE = /failed to start event bus daemon|bus did not become ready/i

/**
 * POO-576 review (P1): exit signatures that mean the NETWORK, not the tool —
 * the ONE constant shared by this classifier AND the driver's readiness loop
 * (a network-shaped exit must never feed a permanent/revoked verdict on
 * either side).
 */
export const NETWORK_EXIT_TAIL_RE = /ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|timeout/i

/**
 * Exit classification (N3 修复轮 2 + POO-576 U3 + POO-576 review). The REAL
 * CLI contract:
 *   - POO-576 review: NETWORK SIGNATURES WIN — checked FIRST, before the
 *     auth and permanent shapes. A tail that names a network failure is a
 *     transient drop even when other markers coexist in the output; one
 *     mis-kill used to be unrecoverable (a permanent verdict deletes rows).
 *   - EXIT CODE 3 IS THE AUTH SIGNAL — revoked outright (the envelope may
 *     even be unparseable);
 *   - otherwise a structured error envelope (ok:false) revokes ONLY when
 *     its error.type is authentication-shaped. The REAL CLI prints envelopes
 *     PRETTY-PRINTED (multi-line) on stderr, so the tail is parsed as ONE
 *     JSON document (whole tail, then the outermost {...} span) — the old
 *     per-line scan never saw a pretty envelope. NO message/hint TEXT
 *     matching: a network error whose message names `app_access_token`, or
 *     whose hint mentions `auth status`, is TRANSIENT.
 *   - POO-576 U3: an output that names the event-bus daemon startup failure
 *     (`failed to start event bus daemon` / `bus did not become ready`) is
 *     PERMANENT — no restart.
 * Everything else is transient (network, crash, restart) → backoff re-pull.
 */
export function classifyConsumerExit(outputTail: string, exitCode: number | null = null): ConsumerExitKind {
  if (NETWORK_EXIT_TAIL_RE.test(outputTail)) return 'transient'
  if (exitCode === 3) return 'revoked'
  const envelope = parseEnvelopeLoose(outputTail)
  if (envelope?.ok === false) {
    const type = typeof envelope.error?.type === 'string' ? envelope.error.type : ''
    if (/auth|token|revok|unauthor|permission/i.test(type)) return 'revoked'
  }
  if (PERMANENT_EXIT_TAIL_RE.test(outputTail)) return 'permanent'
  return 'transient'
}

/**
 * N3: parse the tail as ONE (possibly pretty-printed) JSON document — the
 * whole trimmed tail first, then the outermost {...} span when stderr noise
 * surrounds the envelope. Per-line parsing never sees a pretty envelope
 * (only its first line, `{`, which is not valid JSON on its own).
 * POO-577 复审 10: exported — the driver's step-error receipt recognizer
 * reuses it (一处事实一个识别器).
 */
export function parseEnvelopeLoose(outputTail: string): { ok?: unknown; error?: { type?: unknown } } | null {
  const attempt = (text: string): { ok?: unknown; error?: { type?: unknown } } | null => {
    try {
      const parsed = JSON.parse(text) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { ok?: unknown; error?: { type?: unknown } })
        : null
    } catch {
      return null
    }
  }
  const trimmed = outputTail.trim()
  const whole = attempt(trimmed)
  if (whole) return whole
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first === -1 || last <= first) return null
  return attempt(trimmed.slice(first, last + 1))
}

// ---------------------------------------------------------------------------
// Outbound send
// ---------------------------------------------------------------------------

export interface SendBotTextResult {
  messageId?: string
}

/**
 * `im +messages-send --as bot --user-id <openId> --text - --json` — the
 * body rides STDIN. Resolves with the reply's message_id deep-found
 * tolerantly (absent → undefined, never a throw); a non-zero process exit
 * throws (the caller — welcome send — logs and continues).
 */
export async function sendBotText(
  ctx: FeishuChannelContext,
  openId: string,
  text: string,
  opts?: { rich?: boolean },
): Promise<SendBotTextResult> {
  return new Promise<SendBotTextResult>((resolve, reject) => {
    let child: ChildProcess
    try {
      // R2 B3: the rich branch — a text carrying the renderer's markdown link
      // form (来源行 + poloai:// deep link, gated on the adapter's
      // outboundLinks) rides `--markdown` (the CLI wraps it into a post
      // message the Feishu client renders as a CLICKABLE link); plain text
      // stays on `--text` (ROUTE-17: nothing clickable ever leaves the app
      // unless the platform renders it).
      const bodyFlag = opts?.rich === true ? '--markdown' : '--text'
      child = spawn(
        ctx.cliPath,
        ['im', '+messages-send', '--as', 'bot', '--user-id', openId, bodyFlag, '-', '--json'],
        { env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'] },
      )
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }, 30_000)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += String(chunk) })
    child.stdin?.on('error', () => {})
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`sendBotText failed (${code ?? 'signal'}): ${stderr.trim().slice(0, 300) || stdout.trim().slice(0, 300)}`))
        return
      }
      resolve({ messageId: deepFindString(safeJson(stdout), 'message_id') })
    })
    // The body rides stdin exactly as `--text -` promises.
    child.stdin?.end(text)
  })
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim()) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Depth-first tolerant field finder (message_id may nest under data/...). */
function deepFindString(value: unknown, field: string, depth = 0): string | undefined {
  if (depth > 6 || !value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = deepFindString(item, field, depth + 1)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  const direct = record[field]
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  for (const nested of Object.values(record)) {
    const hit = deepFindString(nested, field, depth + 1)
    if (hit !== undefined) return hit
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Readiness + health probes
// ---------------------------------------------------------------------------

/**
 * `event status --current --json` → the ACTIVE consumer count, tolerantly
 * deep-found (`consumers` / `active_consumers` / `activeConsumers` /
 * `consumer_count` — the real field name is pinned by U0). Returns null
 * when the envelope is unparsable (the caller keeps polling).
 */
export function parseEventStatusConsumers(stdout: string): number | null {
  const parsed = safeJson(stdout)
  if (!parsed) return null
  const count = deepFindNumber(parsed, ['consumers', 'active_consumers', 'activeConsumers', 'consumer_count'], 0)
  return typeof count === 'number' ? count : null
}

function deepFindNumber(value: unknown, fields: string[], depth: number): number | null {
  if (depth > 6 || !value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = deepFindNumber(item, fields, depth + 1)
      if (hit !== null) return hit
    }
    return null
  }
  const record = value as Record<string, unknown>
  for (const field of fields) {
    const direct = record[field]
    // P2-2（审查修复轮）: tolerate the CLI's shape drift — a numeric string
    // ('"consumers":"1"') and an array-valued count (the consumers LIST
    // itself) both count; unreadable values stay null (never a fake ready).
    if (typeof direct === 'number') return direct
    if (typeof direct === 'string' && direct.trim() !== '' && Number.isFinite(Number(direct))) return Number(direct)
    // N7-②（修复轮 2）: an EMPTY array answers nothing — keep scanning the
    // other count fields (a shape like `{consumers:[], active_consumers:1}`
    // must find the second one).
    if (Array.isArray(direct) && direct.length > 0) return direct.length
  }
  for (const nested of Object.values(record)) {
    const hit = deepFindNumber(nested, fields, depth + 1)
    if (hit !== null) return hit
  }
  return null
}

/**
 * One-shot `auth status --json` against the channel context. Resolves
 * `'authorized' | 'unauthorized' | 'unknown'`:
 *  - parsed AND not authorized → 'unauthorized' (the health probe's
 *    revoked verdict — Plan §1.4: 解析成功且未授权 → 判撤销);
 *  - parsed AND authorized → 'authorized';
 *  - unparsable / process failure → 'unknown' (never a false revoke).
 */
export async function probeChannelAuthorization(
  ctx: FeishuChannelContext,
  timeoutMs = 30_000,
): Promise<'authorized' | 'unauthorized' | 'unknown'> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(ctx.cliPath, ['auth', 'status', '--json'], {
        env: ctx.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      resolve('unknown')
      return
    }
    let stdout = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => { stdout += String(chunk) })
    child.on('error', () => {
      clearTimeout(timer)
      resolve('unknown')
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        resolve('unknown')
        return
      }
      resolve(parseAuthStatusAuthorized(stdout) ? 'authorized' : 'unauthorized')
    })
  })
}

/**
 * POO-513 U7: stop the event bus daemon WITHOUT a live consumer (orphan
 * cleanup on boot-restore, disconnect with a dead channel). `event stop`
 * first; a failure retries once with `--force`. Never throws.
 */
export async function stopFeishuEventDaemon(ctx: FeishuChannelContext): Promise<void> {
  const runOneShot = (args: string[]): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(ctx.cliPath, args, { env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        resolve(false)
        return
      }
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          try { child.kill('SIGKILL') } catch { /* gone */ }
          resolve(false)
        }
      }, 15_000)
      timer.unref?.()
      child.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(false) } })
      child.on('close', (code) => { if (!settled) { settled = true; clearTimeout(timer); resolve(code === 0) } })
    })
  const stopped = await runOneShot(['event', 'stop'])
  await runOneShot(['event', 'stop', '--force']) // harmless double-stop; the second only matters when the first failed
}

export interface HealthProbeHandle {
  stop(): void
}

/**
 * Periodic authorization health probe (Plan §1.4: every 10 minutes; the
 * interval is injectable for tests). `auth status --json` parsed
 * successfully AND not authorized → onRevoked() fires once and the probe
 * stops itself. Unknown shapes never fire (no false revokes).
 * POO-576 U3: `onTick` fires on EVERY tick — the orchestrator refreshes the
 * lark-cli home alias entry's access times with it (3-day temp cleaner).
 * POO-576 review: `ensureCtx` runs before THIS round's probe and returns the
 * (possibly rebuilt) ctx; `null` (or a throw) means the lark-cli home entry
 * could not be provided — the probe SKIPS the round (never runs against a
 * stale env) and the cadence continues.
 */
export function startChannelHealthProbe(options: {
  ctx: FeishuChannelContext
  onRevoked: () => void
  onTick?: () => void
  ensureCtx?: () => FeishuChannelContext | null
  intervalMs?: number
  logger?: FeishuChannelLogger
}): HealthProbeHandle {
  const intervalMs = options.intervalMs ?? 10 * 60 * 1_000
  const log = options.logger ?? NOOP_LOGGER
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let inFlight = false

  const tick = async (): Promise<void> => {
    if (stopped) return
    // POO-576 U3: fired even when the previous probe is still in flight —
    // the refresh is idempotent and must ride every cadence beat.
    try {
      options.onTick?.()
    } catch {
      // A broken tick callback must not kill the probe.
    }
    // POO-576 review: resolve THIS round's ctx — an unprovidable home entry
    // (ensureCtx → null / threw) skips the probe; the old env never runs.
    let probeCtx: FeishuChannelContext | null = options.ctx
    if (options.ensureCtx) {
      try {
        probeCtx = options.ensureCtx()
      } catch {
        probeCtx = null
      }
    }
    if (probeCtx === null) {
      if (!stopped) {
        timer = setTimeout(() => { void tick() }, intervalMs)
        timer.unref?.()
      }
      return
    }
    if (inFlight) return
    inFlight = true
    try {
      const verdict = await probeChannelAuthorization(probeCtx)
      if (verdict === 'unauthorized') {
        log.warn('feishu channel health probe: authorization gone', {
          event: 'feishu_channel_revoked_detected',
        })
        stopped = true
        options.onRevoked()
        return
      }
    } finally {
      inFlight = false
    }
    if (!stopped) {
      timer = setTimeout(() => { void tick() }, intervalMs)
      timer.unref?.()
    }
  }

  timer = setTimeout(() => { void tick() }, intervalMs)
  timer.unref?.()

  return {
    stop() {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

/**
 * POO-578 真机缺口① (2026-12-29 实证) — the bus websocket reconnect watch.
 *
 * The CLI event bus daemon's websocket can drop and reconnect (proxy resets,
 * network blips — the acceptance instance saw a `connection reset by peer`
 * bounce). AFTER such a reconnect the daemon kept receiving Feishu events
 * (its bus.log logged every `Event received`) but DELIVERED NONE of them to
 * the already-connected consumer — Polo saw nothing, with zero errors on
 * either side, for the rest of the session. Upstream lark-cli 1.0.102 has no
 * fix (its changelog carries no event-bus entries), so the channel watches
 * the daemon's own bus.log for the disconnect→connected SEQUENCE past its
 * baseline and fires `onReconnect` once per bounce — the orchestrator then
 * tears down and respawns the whole chain (consumer + daemon: a fresh
 * consumer alone would re-subscribe to the same broken daemon).
 *
 * A brand-new daemon's own startup never fires: its log begins with
 * `Bus started` (no disconnect past the baseline), so only the
 * disconnected-then-connected sequence counts. Missing logs (daemon not
 * started yet), truncated logs (daemon restart wiped it), and every read
 * error are absorbed — the watch can never be the thing that breaks a
 * channel. `readLogs` is injectable for tests.
 */
export function startBusReconnectWatch(options: {
  /** The channel's home entry — bus.log lives at <home>/.lark-cli/events/<appId>/bus.log. */
  home: string
  /** Fired once per detected reconnect (never re-fired until the next disconnect sequence). */
  onReconnect: () => void | Promise<void>
  /** Poll cadence; injectable for tests (default 60s). */
  intervalMs?: number
  /**
   * Keep the cadence timer REF'D (default true = unref'd, the app must never
   * be held open by the watch). bun test does not pump unref'd timers, so the
   * tests pass false.
   */
  unrefTimer?: boolean
  logger?: FeishuChannelLogger
  /** Injectable log snapshotter (test seam): returns every bus.log's path and FULL current content. */
  readLogs?: () => Array<{ path: string; content: string }>
}): HealthProbeHandle {
  const intervalMs = options.intervalMs ?? 60_000
  const log = options.logger ?? NOOP_LOGGER
  const readLogs = options.readLogs ?? defaultReadBusLogs(options.home)
  let stopped = false
  let inFlight = false
  /** Byte offset already consumed per log path. */
  const baselines = new Map<string, number>()
  /** Paths that showed a disconnect past the baseline — armed for the reconnect line. */
  const armed = new Set<string>()

  // Baseline AT START: bus.log persists across daemon restarts (appends), so
  // an old session's disconnect line is already in the file when the watch
  // begins. Baseline to the current EOF so only genuinely-new lines scan —
  // otherwise the first tick would re-arm on history and bounce a healthy
  // channel. (A log that APPEARS later needs no baseline: a new daemon's log
  // starts at "Bus started" with no disconnect, which never arms.)
  try {
    for (const entry of readLogs()) baselines.set(entry.path, entry.content.length)
  } catch {
    // Baseline-less start is safe: a fresh daemon's log never arms (see above).
  }

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const logs = readLogs()
      const live = new Set(logs.map(entry => entry.path))
      // A log that vanished (daemon restart recreates the tree) resets its state.
      for (const path of baselines.keys()) if (!live.has(path)) { baselines.delete(path); armed.delete(path) }
      for (const entry of logs) {
        const previous = baselines.get(entry.path) ?? 0
        baselines.set(entry.path, entry.content.length)
        if (entry.content.length < previous) {
          // Truncated (recreated) — treat as a fresh log.
          armed.delete(entry.path)
          continue
        }
        const fresh = entry.content.slice(previous)
        // Substring matches, NOT line-anchored: real bus.log lines carry a
        // `YYYY/MM/DD HH:MM:SS ` timestamp prefix.
        if (fresh.includes('[SDK] disconnected')) armed.add(entry.path)
        if (armed.has(entry.path) && fresh.includes('[SDK] connected to wss://')) {
          armed.delete(entry.path)
          log.warn('feishu bus websocket reconnect detected; bouncing the channel', {
            event: 'feishu_bus_reconnect_detected',
            busLog: entry.path,
          })
          await options.onReconnect()
          return
        }
      }
    } catch {
      // The watch must never be the thing that breaks a channel.
    } finally {
      inFlight = false
    }
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(() => { void tick().finally(schedule) }, intervalMs)
    if (options.unrefTimer !== false) timer.unref?.()
  }
  schedule()

  return {
    stop() {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

/** The real bus.log snapshotter: every `<home>/.lark-cli/events/<appId>/bus.log`. */
function defaultReadBusLogs(home: string): () => Array<{ path: string; content: string }> {
  return () => {
    const eventsDir = join(home, '.lark-cli', 'events')
    const out: Array<{ path: string; content: string }> = []
    let appDirs: string[] = []
    try {
      appDirs = readdirSync(eventsDir)
    } catch {
      return out
    }
    for (const appId of appDirs) {
      try {
        const busLog = join(eventsDir, appId, 'bus.log')
        out.push({ path: busLog, content: readFileSync(busLog, 'utf8') })
      } catch {
        // This app's log is absent right now — skip it.
      }
    }
    return out
  }
}
