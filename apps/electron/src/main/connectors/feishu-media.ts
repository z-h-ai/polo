/**
 * POO-665 U6 — the Feishu INBOUND media port (Electron main only).
 *
 * Three one-shot CLI operations against the bundled lark-cli contract,
 * sharing the channel's own spawn discipline (instance-isolated env, TTY-less
 * stdio, hard timeouts, tmp 纪律):
 *
 *   downloadMessageResource  `im +messages-resources-download --as bot
 *            --message-id <id> --file-key <key> --type image|file --output
 *            ./lark-<token> --json` — the CLI writes into CWD, which is the
 *            OS tmpdir REALPATH (the CLI refuses absolute paths and `..`;
 *            a relative `./lark-…` inside the tmpdir keeps the cleanup
 *            invariant: direct child + `lark-` prefix). Images are renamed
 *            onto their sniffed extension (`lark-<token>.png`); a download
 *            over `limitBytes` is deleted and reported `too_large`.
 *   fetchQuotedMessage       `im +messages-mget --as bot --message-ids <id>
 *            --no-reactions --json` — deep-finds the message record and
 *            reads msg_type/content (the SAME key table as U5). An LRU
 *            (256 entries / 24h) keeps repeated quotes off the CLI.
 *   sendBotFile              `im +messages-send --as bot --user-id <openId>
 *            (--image|--file) ./<name> --json` — the bytes are staged in a
 *            per-send temp dir (mkdtemp) that is ALWAYS removed; the file
 *            name is sanitized (basename, control chars stripped, ≤200).
 *            caption rides sendBotText best-effort.
 *
 * NEVER throws (download/quote): every failure degrades to an outcome the
 * gateway enrich stage renders honestly. sendBotFile throws (the registry's
 * error mapping owns the user-visible wording).
 */

import { mkdtemp, lstat, readFile, rm, unlink, rename, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { sniffImageExtension } from '@polo-ai/messaging-gateway'
import { writeDiagEvent } from '@polo-ai/shared/diagnostics'
import type { QuotedOriginal } from '@polo-ai/messaging-gateway'
import { sendBotText, type FeishuChannelContext } from './feishu-message-channel'
import { extractResourceKeys, type FeishuResourceKey } from './feishu-message-channel'

/** One resource download outcome (never throws). */
export type FeishuResourceDownload =
  | { outcome: 'ok'; localPath: string; size: number }
  | { outcome: 'too_large'; limitBytes: number | null }
  | { outcome: 'download_failed'; cliDetail?: string }

/** Per-call spawn env — ensureEnv wins (a rebuilt temp entry never dangles). */
function spawnEnv(ctx: FeishuChannelContext): NodeJS.ProcessEnv {
  return ctx.ensureEnv?.() ?? ctx.env
}

/** The CLI refuses absolute paths — every download CWDs into the tmpdir. */
function tmpRealPath(): string {
  try {
    return realpathSync(tmpdir())
  } catch {
    return tmpdir()
  }
}

interface RunCliResult {
  code: number | null
  stdout: string
  stderr: string
}

/** One CLI run with a hard SIGKILL timeout (60s for media round-trips). */
function runCli(ctx: FeishuChannelContext, args: string[], timeoutMs = 60_000, cwd?: string): Promise<RunCliResult> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(ctx.cliPath, args, {
        cwd: cwd ?? tmpRealPath(),
        env: spawnEnv(ctx),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      resolve({ code: null, stdout: '', stderr: 'spawn failed' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += String(chunk) })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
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

/** Depth-first tolerant string finder (message_id / saved_path may nest). */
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

function deepFindNumber(value: unknown, field: string, depth = 0): number | undefined {
  if (depth > 6 || !value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = deepFindNumber(item, field, depth + 1)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  const direct = record[field]
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct
  if (typeof direct === 'string' && direct.trim() !== '' && Number.isFinite(Number(direct))) return Number(direct)
  for (const nested of Object.values(record)) {
    const hit = deepFindNumber(nested, field, depth + 1)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Depth-first object finder (the mget envelope's message record). */
function deepFindObjectById(value: unknown, messageId: string, depth = 0): Record<string, unknown> | undefined {
  if (depth > 6 || !value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = deepFindObjectById(item, messageId, depth + 1)
      if (hit) return hit
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  if (record['message_id'] === messageId) return record
  for (const nested of Object.values(record)) {
    const hit = deepFindObjectById(nested, messageId, depth + 1)
    if (hit) return hit
  }
  return undefined
}

/**
 * Download ONE message resource. The CLI writes `./lark-<token>` INTO the
 * tmpdir; the reply's saved_path/size_bytes decide the file (a missing
 * receipt falls back to lstat on the expected path). Images are renamed
 * onto the sniffed extension; over-limit files are DELETED (too_large) and
 * every non-ok outcome leaves no bytes behind (tmp 纪律).
 */
export async function downloadMessageResource(
  ctx: FeishuChannelContext,
  input: {
    messageId: string
    fileKey: string
    type: 'image' | 'file'
    fileName?: string
    limitBytes: number | null
  },
): Promise<FeishuResourceDownload> {
  const token = randomBytes(8).toString('hex')
  const outputName = `lark-${token}`
  const downloadArgs = [
    'im', '+messages-resources-download',
    '--as', 'bot',
    '--message-id', input.messageId,
    '--file-key', input.fileKey,
    '--type', input.type,
    '--output', `./${outputName}`,
    '--json',
  ]
  const run = await runCli(ctx, downloadArgs)
  const dir = tmpRealPath()
  const expectedPath = join(dir, outputName)

  if (run.code !== 0) {
    // The CLI may still have written something before failing — clean it.
    await unlink(expectedPath).catch(() => {})
    // POO-666 U8 诊断留痕：两次真机 download_failed 均无法归因（CLI stderr 被
    // 丢弃）——失败时把 CLI stderr/stdout 尾部与参数带回，由 orchestrator 写进
    // diag 事件（run1b：同参数手动成功、产品内失败，判别信息只能靠这条留痕）。
    const cliDetail = [
      `exit=${run.code}`,
      ...downloadArgs,
      `stderr=${run.stderr.slice(-300)}`,
      `stdout=${run.stdout.slice(-300)}`,
    ].join(' | ')
    return { outcome: 'download_failed', cliDetail }
  }

  const savedPath = deepFindString(safeJson(run.stdout), 'saved_path')
  const targetPath = savedPath && !savedPath.includes('..') ? savedPath : expectedPath
  let info
  try {
    info = await lstat(targetPath)
  } catch {
    return { outcome: 'download_failed' }
  }
  if (!info.isFile()) {
    await rm(targetPath, { force: true }).catch(() => {})
    return { outcome: 'download_failed' }
  }
  if (input.limitBytes !== null && info.size > input.limitBytes) {
    await unlink(targetPath).catch(() => {})
    return { outcome: 'too_large', limitBytes: input.limitBytes }
  }

  // Images carry no usable name — the extension is sniffed from the bytes
  // (same rule as the lark adapter's own downloads).
  let finalPath = targetPath
  if (input.type === 'image') {
    try {
      const bytes = await readFile(targetPath)
      const extension = sniffImageExtension(bytes.subarray(0, 16))
      const renamed = join(dir, `lark-${token}.${extension}`)
      await rename(targetPath, renamed).catch(() => {})
      finalPath = renamed
    } catch {
      // Keep the un-renamed path — the download itself is intact.
    }
  }
  const settled = await lstat(finalPath).then((s) => s.size).catch(() => info!.size)
  return { outcome: 'ok', localPath: finalPath, size: settled }
}

// ---------------------------------------------------------------------------
// Quote fetch (LRU 256 / 24h)
// ---------------------------------------------------------------------------

interface QuoteCacheEntry {
  value: QuotedOriginal | null
  at: number
}

const quoteCache = new Map<string, QuoteCacheEntry>()
const QUOTE_CACHE_MAX = 256
const QUOTE_CACHE_TTL_MS = 24 * 60 * 60 * 1000

/** Test/diagnostic seam — clear the quote cache (module state isolation). */
export function clearQuoteCache(): void {
  quoteCache.clear()
}

/**
 * Fetch the quoted message's ORIGINAL content (text + media keys). Tolerant:
 * a miss, a non-zero exit, or an unparsable envelope answers null and the
 * gateway degrades to the unavailable forward line.
 */
export async function fetchQuotedMessage(ctx: FeishuChannelContext, messageId: string): Promise<QuotedOriginal | null> {
  const cached = quoteCache.get(messageId)
  if (cached && Date.now() - cached.at < QUOTE_CACHE_TTL_MS) return cached.value
  let value: QuotedOriginal | null = null
  const run = await runCli(ctx, [
    'im', '+messages-mget',
    '--as', 'bot',
    '--message-ids', messageId,
    '--no-reactions',
    '--json',
  ])
  if (run.code === 0) {
    const record = deepFindObjectById(safeJson(run.stdout), messageId)
    if (record) {
      const msgType = typeof record['msg_type'] === 'string' ? record['msg_type'] : ''
      const content = typeof record['content'] === 'string' ? record['content'] : ''
      const keys: FeishuResourceKey[] = msgType === 'image' || msgType === 'file'
        ? extractResourceKeys(content)
        : []
      const quoted: QuotedOriginal = {
        ...(msgType === 'text' && content ? { text: textOfContent(content) } : {}),
        ...(keys.length > 0
          ? {
              attachments: keys.map(key => ({
                type: key.type,
                fileId: key.fileId,
                ...(key.fileName !== undefined ? { fileName: key.fileName } : {}),
              })),
            }
          : {}),
      }
      value = quoted.text || quoted.attachments?.length ? quoted : null
    }
  }
  if (value === null) {
    try {
      // POO-666 U8：带取回目标与 mget 退出码（id 映射断链时可观测）。
      writeDiagEvent({ event: 'connector_quote_unavailable', connector: 'feishu', ok: false, reason: 'not_found', quotedMessageId: messageId, mgetExit: run.code })
    } catch {
      // Diagnostics are best-effort.
    }
  }
  // LRU insert (Set iterates insertion order — evict the oldest).
  quoteCache.delete(messageId)
  quoteCache.set(messageId, { value, at: Date.now() })
  while (quoteCache.size > QUOTE_CACHE_MAX) {
    const oldest = quoteCache.keys().next().value
    if (oldest === undefined) break
    quoteCache.delete(oldest)
  }
  return value
}

/** The quoted TEXT message's words: content is a JSON `{"text": "…"}`. */
function textOfContent(content: string): string {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>
    const text = parsed['text']
    return typeof text === 'string' && text ? text : ''
  } catch {
    // POO-666 U8 立证修复（run1b H04 真机实证）：+messages-mget 捷径返回**人类
    // 可读格式化 content**（文本消息＝原文纯文本，非 API 的 {"text":…} JSON）——
    // 旧实现 JSON.parse 失败恒返空 → quoted.text 恒空 → connector_quote_unavailable
    // → 用户看到「引用了：一条没能取回的消息」占位。格式化文本本身就是被引用原文。
    return content.trim()
  }
}

// ---------------------------------------------------------------------------
// Outbound file send
// ---------------------------------------------------------------------------

/** Sanitize the platform-side filename (basename, control chars, ≤200). */
export function sanitizeOutboundFileName(filename: string): string {
  const base = basename(filename)
  const stripped = base.replace(/[\u0000-\u001f\u007f]/g, '')
  const trimmed = stripped.trim() || 'file'
  return trimmed.length > 200 ? trimmed.slice(0, 200) : trimmed
}

/** The image extensions the CLI accepts on `--image` (same rule as lark). */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])

/**
 * Send ONE file to a peer (the send_chat_file delivery leg). The bytes are
 * staged in a fresh temp dir (the CLI reads CWD-relative paths only); the
 * staging dir is ALWAYS removed. A non-zero exit THROWS with the stderr
 * tail (the registry maps it onto the closed chat_file_* vocabulary).
 */
export async function sendBotFile(
  ctx: FeishuChannelContext,
  openId: string,
  file: Buffer,
  filename: string,
  caption?: string,
): Promise<{ messageId?: string }> {
  const safeName = sanitizeOutboundFileName(filename)
  const extension = safeName.includes('.') ? safeName.split('.').pop()!.toLowerCase() : ''
  const isImage = IMAGE_EXTENSIONS.has(extension)
  const staging = await mkdtemp(join(tmpdir(), 'polo-ai-outbound-'))
  try {
    const stagedPath = join(staging, safeName)
    await writeFile(stagedPath, file)
    // The CLI reads CWD-relative paths only — the cwd IS the staging dir
    // (Plan U6: mkdtemp 写入净化后的 filename, cwd 设为该目录).
    const run = await runCli(ctx, [
      'im', '+messages-send',
      '--as', 'bot',
      '--user-id', openId,
      isImage ? '--image' : '--file',
      `./${safeName}`,
      '--json',
    ], 60_000, staging)
    if (run.code !== 0) {
      throw new Error(`sendBotFile failed (${run.code ?? 'signal'}): ${run.stderr.trim().slice(0, 300) || run.stdout.trim().slice(0, 300)}`)
    }
    const messageId = deepFindString(safeJson(run.stdout), 'message_id')
    // caption 尽力而为 — a failed caption never fails the file delivery.
    if (caption) {
      await sendBotText(ctx, openId, caption).catch(() => {})
    }
    return { ...(messageId !== undefined ? { messageId } : {}) }
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}
