/**
 * POO-664 U3 — the Feishu reaction feedback (处理中表情).
 *
 * The gateway's `ProcessingFeedbackChannel` for the feishu channel: 开始处理
 * → a `Typing` emoji reaction on the user's message (`im reactions create
 * --as bot`), 终态 → everything of ours removed (non-failed) or Typing
 * swapped for a `CrossMark` (failed). Hermes 原则: 删不掉就不叠第二个 — a
 * CrossMark that is already present (or whose add just failed) is never
 * attempted again; add/remove failures NEVER reject (log.warn +
 * `chat_reaction_failed` diag only).
 *
 * Every call spawns the bundled lark-cli (one process per op — the same
 * discipline as sendBotText), under the channel's own ctx (`ensureEnv` first
 * — a temp entry the cleaner ate is rebuilt). Per-channel FIFO serial
 * executor: 连发三条 = three ordered creates, never a spawn storm.
 *
 * The reaction_id cache is keyed by message id, bounded (LRU 1024, entries
 * swept at insert with a 24h TTL — Hermes' leak bound). A cache miss on
 * removal falls back to `im reactions list` (operator_type==='app' records).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import type {
  FeedbackOutcome,
  FeedbackTarget,
  ProcessingFeedbackChannel,
} from '@polo-ai/messaging-gateway'
import type { FeishuChannelContext } from './feishu-message-channel'

const DEFAULT_TIMEOUT_MS = 15_000
/** Hermes' bound — the cache can never grow without limit (防泄漏). */
const DEFAULT_MAX_ENTRIES = 1024
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000

type ReactionKind = 'Typing' | 'CrossMark'
type ReactionErrorCode = 'spawn_error' | 'nonzero_exit' | 'timeout' | 'parse'
type ReactionOp = 'create' | 'delete' | 'list'

export interface FeishuReactionLogger {
  warn(message: string, meta?: Record<string, unknown>): void
}

const NOOP_LOGGER: FeishuReactionLogger = { warn: () => {} }

interface CacheEntry {
  reactionIds: Partial<Record<ReactionKind, string>>
  /** 'adding' doubles as the re-entry guard (start during create → skip). */
  state: 'adding' | 'added' | 'removing' | 'failed'
  at: number
}

interface CliOk {
  ok: true
  json: unknown
}
interface CliFail {
  ok: false
  errorCode: ReactionErrorCode
}

/** One lark-cli spawn, 15s SIGKILL, tolerant JSON parse. Never throws. */
function runCli(ctx: FeishuChannelContext, args: string[], timeoutMs: number): Promise<CliOk | CliFail> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(ctx.cliPath, args, {
        env: ctx.ensureEnv?.() ?? ctx.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      resolve({ ok: false, errorCode: 'spawn_error' })
      return
    }
    let stdout = ''
    let settled = false
    const done = (result: CliOk | CliFail): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      done({ ok: false, errorCode: 'timeout' })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout += chunk })
    child.on('error', () => done({ ok: false, errorCode: 'spawn_error' }))
    child.on('close', (code) => {
      if (code !== 0) {
        done({ ok: false, errorCode: 'nonzero_exit' })
        return
      }
      try {
        done({ ok: true, json: JSON.parse(stdout) as unknown })
      } catch {
        done({ ok: false, errorCode: 'parse' })
      }
    })
  })
}

/** Depth-first: every string value under a `reaction_id` key. */
function deepFindReactionIds(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 6 || !value || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) deepFindReactionIds(item, depth + 1, out)
    return out
  }
  const record = value as Record<string, unknown>
  const direct = record['reaction_id']
  if (typeof direct === 'string' && direct.trim()) out.push(direct.trim())
  for (const nested of Object.values(record)) deepFindReactionIds(nested, depth + 1, out)
  return out
}

/**
 * reaction ids of records the APP itself added (`operator_type === 'app'`)
 * — the list fallback for a cache miss. Tolerant: any object that carries
 * both fields counts; shapes the CLI renames simply yield nothing (the
 * removal then gives up quietly — 删不掉不阻塞).
 */
function deepFindAppReactionIds(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 6 || !value || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) deepFindAppReactionIds(item, depth + 1, out)
    return out
  }
  const record = value as Record<string, unknown>
  const reactionId = record['reaction_id']
  const operatorType = record['operator_type']
  if (typeof reactionId === 'string' && reactionId.trim() && operatorType === 'app') {
    out.push(reactionId.trim())
  }
  for (const nested of Object.values(record)) deepFindAppReactionIds(nested, depth + 1, out)
  return out
}

export function createFeishuReactionFeedback(
  ctx: () => FeishuChannelContext,
  opts: {
    timeoutMs?: number
    maxEntries?: number
    logger?: FeishuReactionLogger
  } = {},
): ProcessingFeedbackChannel {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  const log = opts.logger ?? NOOP_LOGGER

  const cache = new Map<string, CacheEntry>()

  const reportFailure = (op: ReactionOp, target: FeedbackTarget, errorCode: ReactionErrorCode): void => {
    log.warn('feishu reaction op failed (non-fatal)', {
      event: 'feishu_reaction_failed',
      op,
      errorCode,
      messageId: target.messageId,
    })
    try {
      writeDiagEvent({ event: 'chat_reaction_failed', platform: 'lark', op, errorCode })
    } catch {
      // Diagnostics are best-effort.
    }
  }

  // -- LRU cache -----------------------------------------------------------

  const cacheSet = (messageId: string, entry: CacheEntry): void => {
    // Refresh recency, sweep the 24h TTL, evict the oldest beyond the bound.
    cache.delete(messageId)
    cache.set(messageId, entry)
    const now = Date.now()
    for (const [key, value] of [...cache]) {
      if (now - value.at > ENTRY_TTL_MS) cache.delete(key)
    }
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  // -- FIFO serial executor (one per channel) -------------------------------

  const queue: Array<() => Promise<void>> = []
  let draining = false
  const enqueue = (job: () => Promise<void>): void => {
    queue.push(job)
    void drain()
  }
  const drain = async (): Promise<void> => {
    if (draining) return
    draining = true
    try {
      while (queue.length > 0) {
        const job = queue.shift()
        if (!job) continue
        try {
          await job()
        } catch {
          // A broken job must never kill the queue.
        }
      }
    } finally {
      draining = false
    }
  }

  // -- CLI ops --------------------------------------------------------------

  const createReaction = async (target: FeedbackTarget, kind: ReactionKind): Promise<string | null> => {
    const result = await runCli(
      ctx(),
      [
        'im', 'reactions', 'create',
        '--message-id', target.messageId,
        '--data', JSON.stringify({ reaction_type: { emoji_type: kind } }),
        '--as', 'bot', '--json',
      ],
      timeoutMs,
    )
    if (!result.ok) {
      reportFailure('create', target, result.errorCode)
      return null
    }
    const ids = deepFindReactionIds(result.json)
    if (ids.length === 0) {
      reportFailure('create', target, 'parse')
      return null
    }
    return ids[0]!
  }

  const deleteReaction = async (target: FeedbackTarget, kind: ReactionKind, reactionId: string): Promise<boolean> => {
    const result = await runCli(
      ctx(),
      [
        'im', 'reactions', 'delete',
        '--message-id', target.messageId,
        '--reaction-id', reactionId,
        '--as', 'bot', '--json',
      ],
      timeoutMs,
    )
    if (!result.ok) {
      reportFailure('delete', target, result.errorCode)
      return false
    }
    return true
  }

  /** Cache-miss fallback: list OUR (app-added) reactions of one kind. */
  const listOurReactionIds = async (target: FeedbackTarget, kind: ReactionKind): Promise<string[]> => {
    const result = await runCli(
      ctx(),
      [
        'im', 'reactions', 'list',
        '--message-id', target.messageId,
        '--reaction-type', kind,
        '--as', 'bot', '--json',
      ],
      timeoutMs,
    )
    if (!result.ok) {
      reportFailure('list', target, result.errorCode)
      return []
    }
    return deepFindAppReactionIds(result.json)
  }

  /** Remove our mark of one kind — cached id first, list fallback, then done. */
  const removeReaction = async (target: FeedbackTarget, kind: ReactionKind, entry: CacheEntry): Promise<void> => {
    const cached = entry.reactionIds[kind]
    if (cached) {
      const removed = await deleteReaction(target, kind, cached)
      if (removed) {
        delete entry.reactionIds[kind]
        return
      }
      // Delete failed with the cached id — the id may be stale; try the list.
    }
    const ids = await listOurReactionIds(target, kind)
    for (const id of ids) {
      await deleteReaction(target, kind, id)
    }
    delete entry.reactionIds[kind]
  }

  // -- the channel surface ---------------------------------------------------

  return {
    start(targets: FeedbackTarget[]): Promise<void> {
      for (const target of targets) {
        if (!target.messageId) continue
        const existing = cache.get(target.messageId)
        // 防重入: a create already in flight for this message — skip.
        if (existing?.state === 'adding') continue
        const entry: CacheEntry = existing ?? { reactionIds: {}, state: 'adding', at: Date.now() }
        entry.state = 'adding'
        entry.at = Date.now()
        cacheSet(target.messageId, entry)
        enqueue(async () => {
          // Another mark of the same kind already known → never double-add.
          if (entry.reactionIds.Typing) {
            entry.state = 'added'
            return
          }
          const reactionId = await createReaction(target, 'Typing')
          if (reactionId) {
            entry.reactionIds.Typing = reactionId
            entry.state = 'added'
          } else {
            entry.state = 'failed'
          }
        })
      }
      return Promise.resolve()
    },

    finish(targets: FeedbackTarget[], outcome: FeedbackOutcome): Promise<void> {
      for (const target of targets) {
        if (!target.messageId) continue
        const entry: CacheEntry = cache.get(target.messageId) ?? { reactionIds: {}, state: 'removing', at: Date.now() }
        entry.at = Date.now()
        cacheSet(target.messageId, entry)
        if (outcome.kind === 'failed') {
          // 办砸: Typing 换 CrossMark。删不掉就不叠第二个 — an already-known
          // (or just-failed) CrossMark is never attempted again. The decision
          // is RE-CHECKED at job execution time (`|| entry.reactionIds.CrossMark`):
          // the FIFO may have run an earlier finish's CrossMark add to
          // completion (and cached it) while this job sat queued — trusting
          // only the finish-time snapshot would add a SECOND CrossMark
          // (在飞双 finish 竞态, POO-678 发车修复; regression-pinned with a
          // delayed fake CLI).
          const crossKnown = Boolean(entry.reactionIds.CrossMark)
          entry.state = 'removing'
          enqueue(async () => {
            await removeReaction(target, 'Typing', entry)
            if (crossKnown || entry.reactionIds.CrossMark) {
              entry.state = 'added'
              return
            }
            const reactionId = await createReaction(target, 'CrossMark')
            if (reactionId) {
              entry.reactionIds.CrossMark = reactionId
              entry.state = 'added'
            } else {
              // The add failed — no second attempt (Hermes 原则).
              entry.state = 'failed'
            }
          })
        } else {
          // Non-failed terminal: remove EVERY mark of ours (a retry turn that
          // succeeded must also clear a CrossMark left by the failed one).
          entry.state = 'removing'
          enqueue(async () => {
            await removeReaction(target, 'Typing', entry)
            await removeReaction(target, 'CrossMark', entry)
            entry.state = 'added'
          })
        }
      }
      return Promise.resolve()
    },
  }
}
