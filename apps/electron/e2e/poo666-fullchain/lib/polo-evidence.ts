/**
 * POO-666 — Polo 侧证据读取与判定：diag.log / 连接记录 / session.jsonl / outbound-messages.json。
 * 判定全在代码里（Plan）：双向证据以 needle 锚定，不依赖聊天历史位置。
 *
 * - diag 成功判据：connector_connect_started 之后出现 connector_connect_finished
 *   {connector:'feishu', ok:true} **且 reason 缺失**——close-guard 超时取消也写
 *   ok:true + reason:'user_cancelled'（handlers/connectors.ts 的 onTimeout 路径），
 *   必须排除。
 * - 送达判据：outbound-messages.json 新增 platform:'lark' 条目，textPrefix（前 16 字符，
 *   与 gateway 的 OUTBOUND_TEXT_PREFIX_CHARS 同值）与 session.jsonl 中该会话 assistant
 *   回复 trim 后前 16 字符逐字相等，且该条 sessionId＝含 needle 的会话。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { OUTBOUND_TEXT_PREFIX_CHARS, expectedTextPrefix } from './naming.ts'

// ---------------------------------------------------------------------------
// diag.log
// ---------------------------------------------------------------------------

export interface DiagEvent {
  ts: string
  event: string
  [key: string]: unknown
}

/** 读 diag 日志（NDJSON，坏行跳过）。可传多个路径（diag.log 与轮转 diag.log.1 …）。 */
export function readDiagEvents(paths: readonly string[]): DiagEvent[] {
  const events: DiagEvent[] = []
  for (const path of paths) {
    if (!existsSync(path)) continue
    let raw = ''
    try { raw = readFileSync(path, 'utf8') } catch { continue }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        if (typeof parsed.event === 'string') {
          events.push({ ...(parsed as DiagEvent), ts: typeof parsed.ts === 'string' ? parsed.ts : '' })
        }
      } catch { /* 坏行跳过 */ }
    }
  }
  return events
}

export interface ConnectDiagVerdict {
  /** 成功＝started 之后有 finished{ok:true 且 reason 缺失}。 */
  ok: boolean
  detail: string
  startedTs: string | null
  finishedTs: string | null
  /** finished 事件带的 reason（guard 取消时是 user_cancelled）。 */
  reason: string | null
}

/**
 * diag 成功判定（排 user_cancelled）：**最新一次** started(connector) 之后的首个
 * finished(connector)：ok:true 且无 reason → 成功；ok:true 带 reason → 守卫取消
 * （不是连接成功）；ok:false → 失败（reason 进 detail）；没有 finished → 未结算。
 * U8 活页校准（run1b 实证）：守卫超时取消写 ok:true+user_cancelled 后驱动会重发
 * 连接（新 started）——判据必须跟最新 attempt，否则旧取消永久盖住新连接。
 */
export function connectDiagVerdict(events: readonly DiagEvent[], connector = 'feishu'): ConnectDiagVerdict {
  let started: DiagEvent | undefined
  let startIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.event === 'connector_connect_started' && events[i]!.connector === connector) {
      started = events[i]
      startIdx = i
      break
    }
  }
  if (!started) return { ok: false, detail: `diag 无 ${connector} 的 connector_connect_started`, startedTs: null, finishedTs: null, reason: null }
  const finished = events.slice(startIdx + 1).find((e) => e.event === 'connector_connect_finished' && e.connector === connector)
  if (!finished) {
    return { ok: false, detail: 'diag 有 started 但无 finished（未结算）', startedTs: started.ts, finishedTs: null, reason: null }
  }
  const reason = typeof finished.reason === 'string' ? finished.reason : null
  if (finished.ok !== true) {
    return { ok: false, detail: `connector_connect_finished ok=false${reason ? `（reason=${reason}）` : ''}`, startedTs: started.ts, finishedTs: finished.ts, reason }
  }
  if (reason !== null) {
    return { ok: false, detail: `connector_connect_finished ok=true 但带 reason=${reason}（守卫超时取消，不算连接成功）`, startedTs: started.ts, finishedTs: finished.ts, reason }
  }
  return { ok: true, detail: `connector_connect_finished ok=true（durationMs=${String(finished.durationMs ?? '?')}）`, startedTs: started.ts, finishedTs: finished.ts, reason: null }
}

/** diag 里事件名含 reaction 的记录（ACC-05 旁证，记录不作判据）。 */
export function reactionDiagNotes(events: readonly DiagEvent[]): DiagEvent[] {
  return events.filter((e) => String(e.event).toLowerCase().includes('reaction'))
}

// ---------------------------------------------------------------------------
// 连接记录（<CONFIG_DIR>/connectors/<accountId>.json）
// ---------------------------------------------------------------------------

export interface ConnectorRowRef {
  accountId: string
  spaceId: string
  row: { connectorId: string; status: string; owner?: { source: string; ids: string[]; claimedAt: string }; messaging?: { state: string }; connectedAt?: string }
}

/** 读连接记录目录：逐账号文件解析 ConnectorStoreFile 并摊平成行。坏文件跳过（不抛）。 */
export function readConnectorRows(connectorsDir: string): ConnectorRowRef[] {
  const rows: ConnectorRowRef[] = []
  if (!existsSync(connectorsDir)) return rows
  for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(join(connectorsDir, entry.name), 'utf8')) } catch { continue }
    const store = parsed as { spaces?: Record<string, Array<Record<string, unknown>>> }
    if (!store || typeof store.spaces !== 'object' || store.spaces === null) continue
    for (const [spaceId, list] of Object.entries(store.spaces)) {
      if (!Array.isArray(list)) continue
      for (const row of list) {
        const r = row as Record<string, unknown>
        if (typeof r.connectorId !== 'string' || typeof r.status !== 'string') continue
        const owner = (r.owner ?? undefined) as ConnectorRowRef['row']['owner'] | undefined
        rows.push({
          accountId: entry.name.replace(/\.json$/, ''),
          spaceId,
          row: {
            connectorId: r.connectorId,
            status: r.status,
            ...(owner !== undefined && owner !== null && typeof owner === 'object'
              ? {
                  owner: {
                    source: String((owner as Record<string, unknown>).source ?? ''),
                    ids: Array.isArray((owner as Record<string, unknown>).ids)
                      ? (owner as { ids: unknown[] }).ids.map(String)
                      : [],
                    claimedAt: String((owner as Record<string, unknown>).claimedAt ?? ''),
                  },
                }
              : {}),
            ...(r.messaging !== undefined ? { messaging: r.messaging as ConnectorRowRef['row']['messaging'] } : {}),
            ...(typeof r.connectedAt === 'string' ? { connectedAt: r.connectedAt } : {}),
          },
        })
      }
    }
  }
  return rows
}

/** 找指定空间的 feishu 行（结算判定用）。 */
export function findFeishuRow(rows: readonly ConnectorRowRef[], spaceId: string): ConnectorRowRef | null {
  return rows.find((r) => r.spaceId === spaceId && r.row.connectorId === 'feishu') ?? null
}

/** 「连上即认主」的 owner 来源（663 前提检查：owner.source==='connect_identity'）。 */
export function ownerSource(row: ConnectorRowRef | null): string | null {
  return row?.row.owner?.source ?? null
}

// ---------------------------------------------------------------------------
// session.jsonl
// ---------------------------------------------------------------------------

export interface SessionRecord {
  role?: string
  content?: string
  at?: number
  [key: string]: unknown
}

/**
 * 读一个 session.jsonl（坏行跳过）。
 * U8 校准（run1b 实证）：真实 pi 会话记录的形状是 `type`（user/assistant/tool）
 * ＋ `timestamp`（epoch ms），不是合成样本的 role/at——读取时归一到 role/at，
 * 判定函数保持单一形状。
 */
export function readSessionRecords(sessionFile: string): SessionRecord[] {
  if (!existsSync(sessionFile)) return []
  let raw = ''
  try { raw = readFileSync(sessionFile, 'utf8') } catch { return [] }
  const records: SessionRecord[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as SessionRecord
      const role = typeof parsed.role === 'string' ? parsed.role : typeof parsed.type === 'string' ? parsed.type : undefined
      const at = typeof parsed.at === 'number' ? parsed.at : typeof parsed.timestamp === 'number' ? parsed.timestamp : undefined
      records.push({ ...parsed, ...(role !== undefined ? { role } : {}), ...(at !== undefined ? { at } : {}) })
    } catch { /* 坏行跳过 */ }
  }
  return records
}

export interface SessionFileRef {
  sessionId: string
  sessionFile: string
}

/** 扫 workspaces/<wsId>/project-sessions/<项目>/sessions/<id>/session.jsonl 布局。 */
export function listSessionFiles(workspacesDir: string): SessionFileRef[] {
  const out: SessionFileRef[] = []
  if (!existsSync(workspacesDir)) return out
  for (const ws of readdirSync(workspacesDir, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    const psDir = join(workspacesDir, ws.name, 'project-sessions')
    if (!existsSync(psDir)) continue
    for (const project of readdirSync(psDir, { withFileTypes: true })) {
      if (!project.isDirectory()) continue
      const sessionsDir = join(psDir, project.name, 'sessions')
      if (!existsSync(sessionsDir)) continue
      for (const id of readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!id.isDirectory()) continue
        const file = join(sessionsDir, id.name, 'session.jsonl')
        if (existsSync(file) && statSync(file).isFile()) out.push({ sessionId: id.name, sessionFile: file })
      }
    }
  }
  return out
}

/**
 * U8 校准（run3 实证）：出站档案按工作区分文件（workspaces/<ws>/messaging/…），
 * 通道网关与会话工作区网关可分属不同工作区——聚合全部工作区的 lark 条目
 * （按 at 去重合并，供送达判据跨网关匹配）。
 */
export function readOutboundLogAcrossWorkspaces(workspacesDir: string): Map<string, OutboundEntry[]> {
  const merged = new Map<string, OutboundEntry[]>()
  if (!existsSync(workspacesDir)) return merged
  for (const ws of readdirSync(workspacesDir, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    const messagingDir = join(workspacesDir, ws.name, 'messaging')
    for (const [platform, list] of readOutboundLog(messagingDir)) {
      const bucket = merged.get(platform) ?? []
      const seen = new Set(bucket.map(e => `${e.messageId}@${e.at}`))
      for (const entry of list) {
        const k = `${entry.messageId}@${entry.at}`
        if (seen.has(k)) continue
        seen.add(k)
        bucket.push(entry)
      }
      merged.set(platform, bucket)
    }
  }
  for (const list of merged.values()) list.sort((a, b) => a.at - b.at)
  return merged
}

export interface NeedleHit {
  sessionId: string
  sessionFile: string
  record: SessionRecord
  index: number
}

/** 到达判定：任一会话在 afterMs 后出现含 needle 的 user 记录（needle 锚定）。 */
export function findUserNeedleHit(
  sessionFiles: readonly SessionFileRef[],
  needle: string,
  opts: { afterMs?: number } = {},
): NeedleHit | null {
  let best: NeedleHit | null = null
  for (const ref of sessionFiles) {
    const records = readSessionRecords(ref.sessionFile)
    records.forEach((record, index) => {
      if (record.role !== 'user') return
      const content = typeof record.content === 'string' ? record.content : ''
      if (!content.includes(needle)) return
      if (opts.afterMs !== undefined && typeof record.at === 'number' && record.at < opts.afterMs) return
      if (best === null || ((record.at ?? 0) > ((best as { record: SessionRecord }).record.at ?? 0))) {
        best = { sessionId: ref.sessionId, sessionFile: ref.sessionFile, record, index }
      }
    })
  }
  return best
}

export interface ReplyInSession {
  sessionId: string
  replyText: string
  at: number | null
}

/**
 * 送达判据的 Polo 侧一半：needle 命中的同一会话里，其 user 记录之后的首条 assistant
 * 回复全文（前 16 字符与出站 textPrefix 逐字比对）。
 */
export function assistantReplyAfterNeedle(sessionFile: string, sessionId: string, needle: string): ReplyInSession | null {
  const records = readSessionRecords(sessionFile)
  const idx = records.findIndex((r) => r.role === 'user' && typeof r.content === 'string' && r.content.includes(needle))
  if (idx < 0) return null
  const reply = records.slice(idx + 1).find((r) => r.role === 'assistant' && typeof r.content === 'string' && r.content.trim().length > 0)
  if (!reply) return null
  return { sessionId, replyText: reply.content ?? '', at: typeof reply.at === 'number' ? reply.at : null }
}

/** ACC-03「一次办成」：needle 之后恰一条 assistant 回复（多条即失败）。 */
export function countAssistantRepliesAfterNeedle(sessionFile: string, needle: string): number {
  const records = readSessionRecords(sessionFile)
  const idx = records.findIndex((r) => r.role === 'user' && typeof r.content === 'string' && r.content.includes(needle))
  if (idx < 0) return -1
  let count = 0
  for (const r of records.slice(idx + 1)) {
    if (r.role === 'user') break // 下一轮 user 开始即止
    if (r.role === 'assistant' && typeof r.content === 'string' && r.content.trim().length > 0) count += 1
  }
  return count
}

/** ACC-04：user 记录以「引用了：」起头且含被引用文本。 */
export function userRecordQuotes(record: SessionRecord, quotedText: string): boolean {
  const content = typeof record.content === 'string' ? record.content : ''
  return content.startsWith('引用了：') && content.includes(quotedText)
}

// ---------------------------------------------------------------------------
// outbound-messages.json
// ---------------------------------------------------------------------------

export interface OutboundEntry {
  platform: string
  messageId: string
  sessionId: string
  at: number
  textPrefix?: string
}

/** 读出站记录（{platforms:{<platform>:[entries]}}；缺文件/坏形状返回空表）。 */
export function readOutboundLog(messagingDir: string): Map<string, OutboundEntry[]> {
  const map = new Map<string, OutboundEntry[]>()
  const file = join(messagingDir, 'outbound-messages.json')
  if (!existsSync(file)) return map
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return map }
  const platforms = (parsed as { platforms?: Record<string, unknown> }).platforms
  if (!platforms || typeof platforms !== 'object') return map
  for (const [platform, list] of Object.entries(platforms)) {
    if (!Array.isArray(list)) continue
    const entries: OutboundEntry[] = []
    for (const e of list) {
      const ee = e as Record<string, unknown>
      if (typeof ee.messageId !== 'string' || typeof ee.sessionId !== 'string') continue
      entries.push({
        platform: typeof ee.platform === 'string' ? ee.platform : platform,
        messageId: ee.messageId,
        sessionId: ee.sessionId,
        at: typeof ee.at === 'number' ? ee.at : 0,
        ...(typeof ee.textPrefix === 'string' ? { textPrefix: ee.textPrefix } : {}),
      })
    }
    map.set(platform, entries)
  }
  return map
}

/**
 * 送达判定：lark 条目 ①sessionId＝needle 会话 ②at 在发送之后 ③textPrefix 与该会话
 * assistant 回复 trim 后前 16 字符逐字相等。三条全中才算送达。
 */
export function matchOutboundForReply(
  entries: readonly OutboundEntry[],
  opts: { sessionId: string; replyText: string; afterMs?: number },
): { matched: boolean; entry: OutboundEntry | null; detail: string } {
  const expectPrefix = expectedTextPrefix(opts.replyText)
  const candidates = entries.filter((e) =>
    e.platform === 'lark'
    && e.sessionId === opts.sessionId
    && (opts.afterMs === undefined || e.at >= opts.afterMs))
  const hit = candidates.find((e) => e.textPrefix === expectPrefix)
  if (hit) return { matched: true, entry: hit, detail: `sessionId 与 textPrefix（前 ${OUTBOUND_TEXT_PREFIX_CHARS} 字符）均匹配` }
  const sessionEntries = candidates.length
  return {
    matched: false,
    entry: null,
    detail: sessionEntries === 0
      ? `无 sessionId=${opts.sessionId} 的 lark 出站条目`
      : `有 ${sessionEntries} 条该会话 lark 条目但 textPrefix 与期望前缀「${expectPrefix}」不等`,
  }
}

// ---------------------------------------------------------------------------
// 图片落盘定位（665 附件；U8 钉死形状后补用例——先给可用的通用定位器）
// ---------------------------------------------------------------------------

const IMAGE_MAGIC: Array<{ ext: string; magic: number[] }> = [
  { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
  { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
  { ext: 'jpeg', magic: [0xff, 0xd8, 0xff] },
  { ext: 'gif', magic: [0x47, 0x49, 0x46] },
  { ext: 'webp', magic: [0x52, 0x49, 0x46, 0x46] },
]

/**
 * 在会话目录里定位图片落盘：按扩展名找文件并核对魔数（扩展名可伪造，魔数是证据）。
 * 布局细节（文件名/子目录约定）以 665 合入后的真实落盘为准——U8 钉死并补用例。
 */
export function locateSessionImage(
  sessionDir: string,
  opts: { minBytes?: number } = {},
): { found: boolean; file: string | null; magicExt: string | null; candidates: string[] } {
  const minBytes = opts.minBytes ?? 64
  const candidates: string[] = []
  let foundFile: string | null = null
  let foundExt: string | null = null
  const walk = (dir: string, depth: number): void => {
    if (foundFile || depth > 6) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile()) {
        const ext = entry.name.split('.').pop()?.toLowerCase() ?? ''
        if (!IMAGE_MAGIC.some((m) => m.ext === ext)) continue
        candidates.push(full)
        try {
          const stat = statSync(full)
          if (stat.size < minBytes) continue
          const fd = readFileSync(full)
          const def = IMAGE_MAGIC.find((m) => m.ext === ext)!
          if (def.magic.every((b, i) => fd[i] === b)) {
            foundFile = full
            foundExt = ext
            return
          }
        } catch { /* 读不到的候选跳过 */ }
      }
    }
  }
  walk(sessionDir, 0)
  return { found: foundFile !== null, file: foundFile, magicExt: foundExt, candidates }
}
