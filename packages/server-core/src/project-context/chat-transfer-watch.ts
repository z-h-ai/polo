import type { ChatTransferResultRow } from '@polo-ai/session-tools-core'

/**
 * POO-332 T6 — the processing-status follow-up (D7 #9 / P17) for TERMINAL
 * upload result rows (done/partial only; `executing`/`awaiting_user` never
 * track). After an upload lands, every row that carries an asset reference
 * (`rows[].a`) is followed the SAME way the files page follows a freshly
 * uploaded asset (`useProjectAssets.ts:27-29`): within a 60-second budget,
 * polled every 5 seconds through the SAME `pc:getAsset` service call (the
 * SessionManager binds it — this module owns only the clock). Any asset whose
 * processing phase changed re-finalizes the marker (`rows[].p` — the renderer
 * shows 正在准备/处理失败/仅存储; ready shows nothing); when the budget runs
 * out the LAST known phases stay on the row and the watch stops.
 *
 * Lifecycle: watches live in MAIN-PROCESS MEMORY ONLY, held alongside the
 * transfer job table (chat-transfer-registry.ts — its cancel/retry/session
 * invalidation paths stop them). A restart never resumes one: the orphaned
 * marker keeps its last known `p`, exactly like the plan requires. A done
 * asset whose processing already reached a TERMINAL phase (indexed / failed /
 * unsupported — the files page's poll-terminal set; `published` is
 * deliberately not one) is dropped from tracking, and an asset that vanished
 * (`pc_not_found`) stops being followed too.
 */

/** Poll cadence + total budget (D7 #9: 60s budget, every 5s). Mutable bundle for tests. */
export const CHAT_TRANSFER_WATCH_LIMITS = {
  intervalMs: 5_000,
  budgetMs: 60_000,
}

/** Reader seams — exported for tests to shrink the cadence. */
export function chatTransferWatchIntervalMs(): number {
  return CHAT_TRANSFER_WATCH_LIMITS.intervalMs
}

export function chatTransferWatchBudgetMs(): number {
  return CHAT_TRANSFER_WATCH_LIMITS.budgetMs
}

/** The files page's poll-terminal processing states (`useProjectAssets.ts:32`). */
const WATCH_TERMINAL_PHASES: ReadonlySet<string> = new Set(['indexed', 'failed', 'unsupported'])

/** One followed row: the asset id off the marker (`rows[].a`) + its LAST KNOWN `p` (absent until first observed). */
export interface ChatTransferWatchAsset {
  assetId: string
  phase?: string
}

export interface ChatTransferProcessingWatchInput {
  /** The marker's transferId (direct markers carry the jobId; decision markers the token id). */
  transferId: string
  sessionId: string
  /** The done rows that carry an asset reference — the ONLY rows followed. */
  assets: ReadonlyArray<ChatTransferWatchAsset>
  /**
   * ONE `pc:getAsset` read (the files page's same RPC, server side): resolves
   * the asset's CURRENT processing value; throws on failure (`pc_not_found`
   * means the asset vanished — that asset stops being followed; anything else
   * is a retryable tick, never a verdict).
   */
  getAsset: (assetId: string) => Promise<string>
  /**
   * The re-finalize: fires AT MOST ONCE per tick, and only when at least one
   * followed asset's phase changed since the last observation. Receives a
   * snapshot map assetId → latest known phase.
   */
  onPhaseChange: (phases: ReadonlyMap<string, string>) => void | Promise<void>
}

interface ChatTransferWatchEntry {
  transferId: string
  sessionId: string
  timer: ReturnType<typeof setTimeout> | undefined
  /** assetId → last known phase (starts from the landed row's `p`, usually absent). */
  phases: Map<string, string>
  /** Asset ids still worth polling (terminal/gone ones are dropped). */
  tracking: Set<string>
  /** Invalidated by stop(): a late poll run or re-arm never fires. */
  generation: number
  startedAt: number
}

const watchRegistry = new Map<string, ChatTransferWatchEntry>()

/** Test/inspection seam — true while a watch for this transferId is armed. */
export function hasChatTransferProcessingWatch(transferId: string): boolean {
  return watchRegistry.has(transferId)
}

/** Test/inspection seam — how many watches are armed. */
export function activeChatTransferProcessingWatchCount(): number {
  return watchRegistry.size
}

/**
 * Arms the follow-up for one landed transfer. IDEMPOTENT per transferId: a
 * transfer's terminal row lands once, but its tool_result can be re-published
 * (result-changed re-emissions) — an already-armed watch keeps its original
 * budget instead of being silently extended. A later landing for the SAME
 * transferId (retry) stops the watch first through the registry path.
 */
export function startChatTransferProcessingWatch(input: ChatTransferProcessingWatchInput): void {
  if (watchRegistry.has(input.transferId)) return
  const followed = input.assets.filter(asset => asset.assetId && !WATCH_TERMINAL_PHASES.has(asset.phase ?? ''))
  if (followed.length === 0) return
  const entry: ChatTransferWatchEntry = {
    transferId: input.transferId,
    sessionId: input.sessionId,
    timer: undefined,
    phases: new Map(followed.map(asset => [asset.assetId, asset.phase ?? ''] as const)),
    tracking: new Set(followed.map(asset => asset.assetId)),
    generation: 0,
    startedAt: Date.now(),
  }
  watchRegistry.set(input.transferId, entry)
  // First observation fires immediately: the row landed WITHOUT a `p` (the
  // renderer shows no badge), so the still-processing face must arrive at the
  // first tick, not a full interval later.
  void runWatchTick(input, entry)
}

/** Stops ONE watch (cancel/retry of its transfer). */
export function stopChatTransferProcessingWatch(transferId: string): void {
  const entry = watchRegistry.get(transferId)
  if (!entry) return
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  entry.generation += 1
  watchRegistry.delete(transferId)
}

/** Stops every watch of one session (stop/archive/delete lifecycle). */
export function stopChatTransferProcessingWatchesForSession(sessionId: string): number {
  let stopped = 0
  for (const [transferId, entry] of watchRegistry) {
    if (entry.sessionId !== sessionId) continue
    stopChatTransferProcessingWatch(transferId)
    stopped += 1
  }
  return stopped
}

/** Test seam — clears every armed watch. */
export function stopAllChatTransferProcessingWatches(): void {
  for (const transferId of [...watchRegistry.keys()]) stopChatTransferProcessingWatch(transferId)
}

/**
 * ONE poll tick: every still-tracked asset is read through the injected
 * `pc:getAsset`; changed phases re-finalize once; terminal/gone assets drop
 * out; the budget (measured from start, not from the last tick) ends the
 * watch with the LAST known phases kept on the row.
 */
async function runWatchTick(input: ChatTransferProcessingWatchInput, entry: ChatTransferWatchEntry): Promise<void> {
  const generation = entry.generation
  let changed = false
  for (const assetId of [...entry.tracking]) {
    if (entry.generation !== generation) return
    let phase: string
    try {
      phase = await input.getAsset(assetId)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'pc_not_found') {
        // The asset vanished mid-follow: terminal, nothing left to wait for —
        // the row keeps its last known phase (the files page's same exit).
        entry.tracking.delete(assetId)
        continue
      }
      // A transport blip / transient outage is a retryable tick, not a
      // verdict — the budget below still bounds it.
      continue
    }
    if (entry.generation !== generation) return
    if (entry.phases.get(assetId) !== phase) {
      entry.phases.set(assetId, phase)
      changed = true
    }
    if (WATCH_TERMINAL_PHASES.has(phase)) entry.tracking.delete(assetId)
  }
  if (entry.generation !== generation) return
  if (changed) {
    try {
      await input.onPhaseChange(new Map(entry.phases))
    } catch {
      // A failed re-finalize never kills the watch — the next change retries.
    }
  }
  if (entry.generation !== generation) return
  if (entry.tracking.size === 0) {
    stopChatTransferProcessingWatch(entry.transferId)
    return
  }
  if (Date.now() - entry.startedAt >= CHAT_TRANSFER_WATCH_LIMITS.budgetMs) {
    // Budget spent without a verdict: stop, keep the LAST known phases on
    // the row (P17 / D7 #9 — 保留最后一次状态).
    stopChatTransferProcessingWatch(entry.transferId)
    return
  }
  entry.timer = setTimeout(() => {
    entry.timer = undefined
    void runWatchTick(input, entry)
  }, CHAT_TRANSFER_WATCH_LIMITS.intervalMs)
}

/** Extracts the follow-able assets off a landed payload's rows (`a` = asset ref). */
export function watchAssetsOfRows(rows: ReadonlyArray<ChatTransferResultRow> | undefined): ChatTransferWatchAsset[] {
  return (rows ?? [])
    .filter(row => row.a !== undefined)
    .map(row => ({ assetId: row.a as string, ...(row.p !== undefined ? { phase: row.p } : {}) }))
}
