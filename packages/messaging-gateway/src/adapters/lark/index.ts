/**
 * LarkAdapter — Lark / Feishu in-process adapter.
 *
 * Transport: long-polling via `@larksuiteoapi/node-sdk`'s `WSClient`. No public
 * webhook URL needed (correct fit for desktop / electron). Same lifecycle
 * shape as the Telegram adapter, just a different SDK underneath.
 *
 * Phase 1 scope (text only): receive text in DMs and group @mentions, send
 * text replies, support `/pair`-style commands. Phase 2 layers on edits,
 * interactive cards, attachments, and Markdown→post rich-text formatting.
 */

import { createWriteStream } from 'node:fs'
import { open, rename, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import * as lark from '@larksuiteoapi/node-sdk'
import { getMimeType, getPlatformAttachmentLimits } from '@polo-ai/shared/utils'
import { attachmentCopy } from '../../attachment-copy'
import type {
  PlatformAdapter,
  PlatformConfig,
  AdapterCapabilities,
  IncomingAttachment,
  IncomingMessage,
  SentMessage,
  InlineButton,
  ButtonPress,
  MessagingLogger,
  SendOptions,
} from '../../types'
import {
  formatForLarkPost,
  wrapAsTrivialPost,
  type LarkPost,
} from './format'
import {
  buildLarkCard,
  buildClearedCard,
  isLarkEditExpiredError,
  LARK_MAX_BUTTONS,
} from './card'
import {
  mapLarkOutboundError,
  PlatformAttachmentError,
} from './attachment-errors'

/**
 * POO-552 (U2): inbound image/file size caps come from the shared platform
 * limits table (lark: images 10MB / files 30MB, verified against the Feishu
 * docs — see `packages/shared/src/utils/attachment-limits.ts`). The download
 * counts bytes as they stream and aborts the moment the cap is exceeded,
 * deleting the half-written tmp file — there is no whole-file buffer cap to
 * keep in sync anymore.
 */
const LARK_LIMITS = getPlatformAttachmentLimits('lark')

/** Display name used in the shared media copy (`platform` param). */
const LARK_PLATFORM_NAME = '飞书'

/** Human-rendered byte cap for the user-visible copy (`limit` param). */
function humanizeLimit(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)}MB`
}

const NOOP_LOGGER: MessagingLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
}

/**
 * Credential payload for a Lark/Feishu bot.
 *
 * Stored as a JSON string in the `messaging_bearer` credential row (one row
 * per workspace+platform). Single existing schema, no migrations.
 */
export interface LarkCredentials {
  appId: string
  appSecret: string
  /**
   * Which Open Platform domain to talk to. Lark and Feishu are separate
   * ecosystems — a Lark bot only works against open.larksuite.com,
   * a Feishu bot only against open.feishu.cn.
   */
  domain: 'lark' | 'feishu'
}

/**
 * Parse the JSON-encoded credentials from `PlatformConfig.token`.
 *
 * Throws with a clear message if the input is malformed — surfaces as
 * `state: 'error'` with a user-readable `lastError` in the registry.
 */
export function parseLarkCredentials(token: string | undefined): LarkCredentials {
  if (!token) throw new Error('Lark credentials are missing')
  let parsed: unknown
  try {
    parsed = JSON.parse(token)
  } catch {
    throw new Error('Lark credentials are not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Lark credentials must be a JSON object')
  }
  const { appId, appSecret, domain } = parsed as Record<string, unknown>
  if (typeof appId !== 'string' || appId.length === 0) {
    throw new Error('Lark credentials are missing `appId`')
  }
  if (typeof appSecret !== 'string' || appSecret.length === 0) {
    throw new Error('Lark credentials are missing `appSecret`')
  }
  if (domain !== 'lark' && domain !== 'feishu') {
    throw new Error('Lark credentials `domain` must be "lark" or "feishu"')
  }
  return { appId, appSecret, domain }
}

/**
 * Map our `'lark' | 'feishu'` selector to the SDK's `Domain` enum.
 */
function resolveLarkDomain(domain: 'lark' | 'feishu'): lark.Domain {
  return domain === 'feishu' ? lark.Domain.Feishu : lark.Domain.Lark
}

/**
 * Strip a leading `<at user_id="...">…</at> ` prefix from a Lark text message
 * content. Lark prepends the @mention as a literal in the content, but the
 * agent only cares about what comes after.
 */
function stripMentionPrefix(text: string): string {
  return text.replace(/^<at[^>]*>[^<]*<\/at>\s*/, '').trim()
}

/**
 * POO-552 (U2): normalize Lark's `chat_type` onto the gateway's closed
 * `'p2p' | 'group'` union. Unknown values stay undefined — the read side is
 * tolerant and a missing value must never change behaviour (defaults to the
 * legacy DM reading).
 */
export function normalizeLarkChatType(raw: string | undefined): 'p2p' | 'group' | undefined {
  if (raw === 'p2p' || raw === 'group') return raw
  return undefined
}

/**
 * POO-552 (U2): `image-<yyyyMMdd>-<HHmmss>-<4hex>.<ext>` — the deterministic
 * image attachment name (Plan §5 U2). `timestampMs` is the message's
 * `create_time`; `hex` is 4 hex chars.
 */
export function larkImageAttachmentName(timestampMs: number, hex: string, ext: string): string {
  const d = new Date(timestampMs)
  const pad = (n: number, width: number): string => String(n).padStart(width, '0')
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}`
  const time = `${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}`
  const cleanExt = ext.replace(/^\./, '').toLowerCase()
  return `image-${date}-${time}-${hex}.${cleanExt || 'jpg'}`
}

/**
 * POO-552 (U2): sniff the image extension from the leading magic bytes.
 * Lark image messages carry no filename/mime — the format is only knowable
 * from the bytes. Unrecognized payloads default to `jpg` (Lark serves most
 * images as JPEG).
 */
export function sniffImageExtension(header: Buffer): string {
  if (header.length >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) return 'png'
  if (header.length >= 4 && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38) return 'gif'
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d) return 'bmp'
  return 'jpg'
}

/** One settled inbound media download. */
export type LarkMediaDownloadResult =
  | { outcome: 'ok'; localPath: string; size: number; extension: string }
  | { outcome: 'too_large'; limitBytes: number }
  | { outcome: 'download_failed' }

/** Resolve when the stream emits `event` (or reject when it errors first). */
function awaitEvent(emitter: NodeJS.EventEmitter, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onEvent = () => {
      emitter.off('error', onError)
      resolve()
    }
    const onError = (err: unknown) => {
      emitter.off(event, onEvent)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    emitter.once(event, onEvent)
    emitter.once('error', onError)
  })
}

/**
 * Pick the final file extension: images are sniffed from the leading magic
 * bytes (Lark image messages carry no format metadata); everything else uses
 * the sender-supplied filename's extension, falling back to `bin`.
 */
async function resolveFinalExtension(
  filePath: string,
  options: { sniffImage: boolean; fallbackName: string },
): Promise<string> {
  if (options.sniffImage) {
    try {
      const handle = await open(filePath, 'r')
      try {
        const header = Buffer.alloc(16)
        const { bytesRead } = await handle.read(header, 0, header.length, 0)
        return sniffImageExtension(header.subarray(0, bytesRead))
      } finally {
        await handle.close()
      }
    } catch {
      return 'jpg'
    }
  }
  const fromName = extname(options.fallbackName).replace(/^\./, '').toLowerCase()
  return fromName || 'bin'
}

/**
 * POO-552 (U2/D3) — stream-counted Lark resource download.
 *
 * The bytes flow to a tmp file through `getReadableStream()` while a counter
 * accumulates; the moment the running total exceeds `limitBytes` BOTH streams
 * are destroyed, the half-written file is deleted and the outcome is
 * `too_large` (never `ok` with a truncated file). When the SDK build exposes
 * no stream (older shapes), the fallback writes the whole file and stats it
 * afterwards — over-limit copies are still deleted (Plan §8: 无流退化为
 * writeFile 后 stat). Any SDK/read/write failure deletes the partial file and
 * lands `download_failed`. This function never leaves a temp file behind on
 * a non-ok outcome.
 */
export async function downloadLarkResourceCounted(args: {
  fetchResource: () => Promise<LarkResourceDownload | null>
  limitBytes: number | null
  /** True for image messages — the extension is sniffed from the bytes. */
  sniffImage: boolean
  /** Sender-supplied filename (or image default); extension source for non-sniffed files. */
  fallbackName: string
  /** Directory for the temp file (defaults to the OS tmpdir). */
  tmpDir?: string
}): Promise<LarkMediaDownloadResult> {
  const dir = args.tmpDir ?? tmpdir()
  const token = randomBytes(8).toString('hex')
  const tempPath = join(dir, `lark-${token}.part`)
  let resource: LarkResourceDownload | null
  try {
    resource = await args.fetchResource()
  } catch {
    return { outcome: 'download_failed' }
  }
  if (!resource) return { outcome: 'download_failed' }

  try {
    const streamFactory = resource.getReadableStream
    if (typeof streamFactory === 'function') {
      // Counted streaming path — abort the moment the cap is exceeded.
      const source = streamFactory.call(resource)
      const writeStream = createWriteStream(tempPath)
      let size = 0
      let overLimit = false
      await new Promise<void>((resolve, reject) => {
        source.on('data', (chunk: Buffer) => {
          if (overLimit) return
          size += chunk.length
          if (args.limitBytes !== null && size > args.limitBytes) {
            overLimit = true
            source.destroy()
            writeStream.destroy()
            resolve()
            return
          }
          writeStream.write(chunk)
        })
        source.on('error', err => {
          writeStream.destroy()
          reject(err instanceof Error ? err : new Error(String(err)))
        })
        source.on('end', () => {
          writeStream.end(() => resolve())
        })
        writeStream.on('error', err => {
          source.destroy()
          reject(err instanceof Error ? err : new Error(String(err)))
        })
      })
      if (overLimit) {
        await awaitEvent(writeStream, 'close').catch(() => {})
        await unlink(tempPath).catch(() => {})
        return { outcome: 'too_large', limitBytes: args.limitBytes ?? 0 }
      }
      // Normal end: the write side finished (end-callback resolved above).
      return await finalizeDownloadedResource(tempPath, size, dir, token, args)
    }

    // Fallback: whole-file write, then stat — the cap is enforced on the
    // settled file (易错清单 7: no uncounted whole-file branch).
    await resource.writeFile(tempPath)
    const info = await stat(tempPath)
    if (args.limitBytes !== null && info.size > args.limitBytes) {
      await unlink(tempPath).catch(() => {})
      return { outcome: 'too_large', limitBytes: args.limitBytes }
    }
    return await finalizeDownloadedResource(tempPath, info.size, dir, token, args)
  } catch {
    await unlink(tempPath).catch(() => {})
    return { outcome: 'download_failed' }
  }
}

/** Rename the settled `.part` file onto its final extensioned `lark-` name. */
async function finalizeDownloadedResource(
  tempPath: string,
  size: number,
  dir: string,
  token: string,
  args: { sniffImage: boolean; fallbackName: string },
): Promise<LarkMediaDownloadResult> {
  const extension = await resolveFinalExtension(tempPath, {
    sniffImage: args.sniffImage,
    fallbackName: args.fallbackName,
  })
  const localPath = join(dir, `lark-${token}.${extension}`)
  try {
    await rename(tempPath, localPath)
  } catch {
    // Rename failure keeps the .part path — the download itself is intact.
    return { outcome: 'ok', localPath: tempPath, size, extension }
  }
  return { outcome: 'ok', localPath, size, extension }
}

/**
 * Narrow projection over the SDK's `Client` for the methods we actually call.
 * The SDK's full type union is enormous (~250k lines) and changes shape between
 * minor versions; pinning a hand-rolled interface keeps our adapter loosely
 * coupled and the ts-checker happy.
 */
interface LarkClient {
  im: {
    message: {
      create: (args: {
        params: { receive_id_type: 'chat_id' | 'open_id' | 'union_id' }
        data: { receive_id: string; msg_type: string; content: string; uuid?: string }
      }) => Promise<{ data?: { message_id?: string } } | null>
      update: (args: {
        path: { message_id: string }
        data: { msg_type: string; content: string }
      }) => Promise<unknown>
      patch: (args: {
        path: { message_id: string }
        data: { content: string }
      }) => Promise<unknown>
      /**
       * POO-552 (U2): the resource download call. The SDK returns a stream
       * wrapper — `{ writeFile(path), getReadableStream(), headers }` — where
       * the stream is a Node Readable (axios `responseType: 'stream'`). We
       * consume `getReadableStream()` to COUNT bytes while writing; when a
       * given SDK build only exposes `writeFile`, the fallback writes whole
       * and stats afterwards (Plan §8).
       */
      resource: {
        get: (args: {
          path: { message_id: string; file_key: string }
          params: { type: 'image' | 'file' }
        }) => Promise<LarkResourceDownload | null>
      }
    }
    file: {
      create: (args: {
        data: { file_type: string; file_name: string; file: Buffer }
      }) => Promise<{ file_key?: string } | null>
    }
    image: {
      create: (args: {
        data: { image_type: 'message' | 'avatar'; image: Buffer }
      }) => Promise<{ image_key?: string } | null>
    }
  }
}

/**
 * The stream wrapper shape `im.message.resource.get` resolves to (verified
 * against node_modules/@larksuiteoapi/node-sdk/lib: each endpoint's `get`
 * returns `{ writeFile, getReadableStream, headers }` over an axios stream
 * response). `writeFile` throws "The stream has already been consumed" if
 * the stream was taken first — the two accessors are mutually exclusive.
 */
export interface LarkResourceDownload {
  writeFile: (path: string) => Promise<string>
  getReadableStream?: () => import('node:stream').Readable
  headers?: Record<string, unknown>
}

/**
 * Flat shape after the SDK's `EventDispatcher.parse()` unwraps the v2 envelope.
 * The dispatcher merges `{schema, header, event}` into a single object before
 * invoking handlers, so payload fields land at the top level — there is no
 * outer `.event` accessor. Exported so the media tests can drive the inbound
 * path with exact SDK payloads.
 */
export interface LarkMessageEvent {
  sender: {
    sender_id?: { user_id?: string; open_id?: string; union_id?: string }
  }
  message: {
    message_id: string
    chat_id: string
    chat_type: string
    message_type: string
    content: string
    create_time: string
    mentions?: Array<{ key: string; id: { user_id?: string }; name: string }>
  }
}

/**
 * Card-action press event after the SDK's `EventDispatcher.parse()` flattens
 * the v2 envelope. Schema 2.0 nests the chat id under `context` instead of
 * at the top level — handle both shapes so the same code path works for v1
 * and v2 cards.
 */
interface LarkCardActionEvent {
  operator?: { user_id?: string; open_id?: string; union_id?: string }
  /** Schema 1.0 location for the chat id. */
  open_chat_id?: string
  /** Schema 2.0 location — `context.open_chat_id` and friends. */
  context?: {
    open_chat_id?: string
    open_message_id?: string
  }
  action?: {
    value?: unknown
    tag?: string
  }
}

export class LarkAdapter implements PlatformAdapter {
  readonly platform = 'lark' as const
  readonly capabilities: AdapterCapabilities = {
    messageEditing: true,
    inlineButtons: true,
    maxButtons: LARK_MAX_BUTTONS,
    maxMessageLength: 30000,
    markdown: 'lark-post',
    webhookSupport: false,
    media: {
      inbound: ['photo', 'document'],
      outboundImage: true,
      outboundFile: true,
    },
  }

  private client: LarkClient | null = null
  private wsClient: lark.WSClient | null = null
  private messageHandler: ((msg: IncomingMessage) => Promise<void>) | null = null
  private buttonHandler: ((press: ButtonPress) => Promise<void>) | null = null
  private connected = false
  private log: MessagingLogger = NOOP_LOGGER
  /**
   * Track each outbound message's wire `msg_type` so `editMessage` can dispatch
   * to `update` (text/post) vs `patch` (interactive card) correctly. Lark
   * requires the new `msg_type` to match the original.
   */
  private sentMsgTypes = new Map<string, 'text' | 'post' | 'interactive'>()

  /** Fetch bot profile for UI hints. */
  async getBotInfo(): Promise<{ name?: string } | null> {
    if (!this.client) return null
    try {
      // The SDK's `bot.v3.info.get` (no args) returns `{ data: { bot: { app_name } } }`.
      // Unsafe-cast through unknown — the bot namespace isn't in our narrow projection.
      const c = this.client as unknown as {
        bot: { v3: { info: { get: () => Promise<{ data?: { bot?: { app_name?: string } } }> } } }
      }
      const result = await c.bot.v3.info.get()
      const name = result.data?.bot?.app_name
      return name ? { name } : null
    } catch {
      return null
    }
  }

  async initialize(config: PlatformConfig): Promise<void> {
    this.log = config.logger ?? NOOP_LOGGER
    const creds = parseLarkCredentials(config.token)
    const sdkDomain = resolveLarkDomain(creds.domain)

    // Construct REST client (sends + lookups go through this).
    this.client = new lark.Client({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: sdkDomain,
      loggerLevel: lark.LoggerLevel.warn,
    }) as unknown as LarkClient

    // Long-connection WS client + event dispatcher.
    //
    // Lifecycle hooks log explicitly so we can distinguish "socket never
    // opened" from "socket open but no events firing" — the second one
    // usually means the app's scopes or event subscriptions are misconfigured
    // on the Open Platform side, which is invisible from our side otherwise.
    this.wsClient = new lark.WSClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: sdkDomain,
      loggerLevel: lark.LoggerLevel.info,
      onReady: () => {
        this.log.info('[lark] ws ready', { event: 'lark_ws_ready' })
      },
      onError: (err: unknown) => {
        this.log.error('[lark] ws error', {
          event: 'lark_ws_error',
          error: err instanceof Error ? err.message : String(err),
        })
      },
      onReconnecting: () => {
        this.log.info('[lark] ws reconnecting', { event: 'lark_ws_reconnecting' })
      },
      onReconnected: () => {
        this.log.info('[lark] ws reconnected', { event: 'lark_ws_reconnected' })
      },
    } as unknown as ConstructorParameters<typeof lark.WSClient>[0])

    // The SDK's `register` typing is a wide-open union over hundreds of event
    // names. Cast the handler block once via `unknown` to keep the adapter
    // readable; the per-handler payload casts above handle the actual shape.
    const eventDispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleIncomingMessage(data as LarkMessageEvent)
      },
      'card.action.trigger': async (data: unknown) => {
        await this.handleCardAction(data as LarkCardActionEvent)
        // Lark expects a synchronous return that may patch the card; we
        // return an empty object (no patch) and let `clearButtons` do the
        // visual cleanup async via the binding's existing post-press flow.
        return {}
      },
    } as unknown as Parameters<lark.EventDispatcher['register']>[0])

    await this.wsClient.start({ eventDispatcher })
    this.connected = true
    this.log.info('[lark] connected', {
      event: 'lark_connected',
      domain: creds.domain,
    })
  }

  async destroy(): Promise<void> {
    // The SDK's WSClient doesn't currently expose a `.stop()` method in its
    // public types — it tears down on process exit. We null out our refs so
    // re-init works; the underlying socket gets garbage-collected.
    this.wsClient = null
    this.client = null
    this.connected = false
    this.sentMsgTypes.clear()
  }

  isConnected(): boolean {
    return this.connected
  }

  onMessage(handler: (msg: IncomingMessage) => Promise<void>): void {
    this.messageHandler = handler
  }

  onButtonPress(handler: (press: ButtonPress) => Promise<void>): void {
    this.buttonHandler = handler
  }

  // -------------------------------------------------------------------------
  // Outbound — sends, edits, files, cards
  // -------------------------------------------------------------------------

  async sendText(channelId: string, text: string, _opts?: SendOptions): Promise<SentMessage> {
    if (!this.client) throw new Error('Lark adapter is not connected')
    const formatted = formatForLarkPost(text)
    const { msgType, content } =
      formatted.kind === 'text'
        ? { msgType: 'text' as const, content: JSON.stringify({ text: formatted.text }) }
        : { msgType: 'post' as const, content: JSON.stringify(formatted.post) }

    const result = await this.client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: channelId, msg_type: msgType, content },
    })
    const messageId = result?.data?.message_id ?? ''
    if (messageId) this.sentMsgTypes.set(messageId, msgType)
    return { platform: 'lark', channelId, messageId }
  }

  async editMessage(
    channelId: string,
    messageId: string,
    text: string,
    _opts?: SendOptions,
  ): Promise<void> {
    if (!this.client) throw new Error('Lark adapter is not connected')
    const originalType = this.sentMsgTypes.get(messageId) ?? 'text'

    // Cards are patched, not updated — different API.
    if (originalType === 'interactive') {
      // Editing an active card replaces its text body but keeps the buttons.
      // For the text-only edit path the renderer takes, we fall back to a
      // cleared-card patch (text without buttons), matching the Telegram
      // behaviour where a final-text edit removes the button row.
      try {
        await this.client.im.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(buildClearedCard(text)) },
        })
      } catch (err: unknown) {
        if (isLarkEditExpiredError(err)) return
        throw err
      }
      return
    }

    // text or post — match the original type so Lark accepts the update.
    let content: string
    let msgType: 'text' | 'post'
    if (originalType === 'post') {
      // If the new content has formatting, format it; otherwise wrap as
      // a trivial post so the msg_type still matches the original.
      const formatted = formatForLarkPost(text)
      const post: LarkPost = formatted.kind === 'post' ? formatted.post : wrapAsTrivialPost(text)
      content = JSON.stringify(post)
      msgType = 'post'
    } else {
      content = JSON.stringify({ text })
      msgType = 'text'
    }

    try {
      await this.client.im.message.update({
        path: { message_id: messageId },
        data: { msg_type: msgType, content },
      })
    } catch (err: unknown) {
      if (isLarkEditExpiredError(err)) return
      throw err
    }
  }

  async sendButtons(
    channelId: string,
    text: string,
    buttons: InlineButton[],
    _opts?: SendOptions,
  ): Promise<SentMessage> {
    if (!this.client) throw new Error('Lark adapter is not connected')
    if (buttons.length > LARK_MAX_BUTTONS) {
      this.log.warn('[lark] too many buttons; truncating to cap', {
        event: 'lark_button_cap',
        requested: buttons.length,
        cap: LARK_MAX_BUTTONS,
      })
    }

    // Send the card without the messageId in the buttons' value — we don't
    // know the messageId until after the create. Fix this up in two stages:
    // 1) post the card with a placeholder; 2) extract the returned message_id
    //    and patch the card with the real value. Phase 2 acceptance is good
    //    enough — the press handler can look up the binding from chat_id alone
    //    if needed, but storing the id keeps gated routing simple.
    const placeholderCard = buildLarkCard(text, buttons, { messageId: 'pending' })
    const cardJson = JSON.stringify(placeholderCard)

    // Wrap the API call so any payload-shape / scope / quota issues surface
    // in our logs with a structured `lark_send_card_failed` event instead of
    // bubbling up unannotated through the renderer's outer catch. We also
    // post a plain-text fallback so the user always sees *something* in the
    // chat when the rich card path breaks, then re-throw so the renderer
    // can record the failure.
    let messageId = ''
    try {
      const result = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: channelId,
          msg_type: 'interactive',
          content: cardJson,
        },
      })
      messageId = result?.data?.message_id ?? ''
      this.log.info('[lark] sent card', {
        event: 'lark_send_card_ok',
        chatId: channelId,
        messageId,
        buttonCount: Math.min(buttons.length, LARK_MAX_BUTTONS),
      })
    } catch (err: unknown) {
      // The SDK wraps every error in axios's `AxiosError`. The actual
      // Lark-side reason (code + msg) lives at `err.response.data`, NOT at
      // the top level — extract it so the log line is actually useful.
      const errObj = (err ?? {}) as {
        code?: unknown
        msg?: unknown
        message?: unknown
        response?: { status?: unknown; data?: unknown }
      }
      const responseData = (errObj.response?.data ?? null) as
        | { code?: unknown; msg?: unknown; error?: unknown }
        | null
      this.log.error('[lark] failed to send card', {
        event: 'lark_send_card_failed',
        chatId: channelId,
        httpStatus: typeof errObj.response?.status === 'number' ? errObj.response.status : undefined,
        larkCode:
          typeof responseData?.code === 'number'
            ? responseData.code
            : typeof errObj.code === 'number'
              ? errObj.code
              : undefined,
        larkMsg:
          typeof responseData?.msg === 'string'
            ? responseData.msg
            : typeof errObj.msg === 'string'
              ? errObj.msg
              : undefined,
        larkError: responseData?.error,
        error: err instanceof Error ? err.message : String(err),
        payloadSize: cardJson.length,
        payloadPreview: cardJson.slice(0, 500),
        buttonCount: buttons.length,
      })
      // Best-effort plain-text fallback so the user knows something happened.
      // Failures here are non-fatal — we still re-throw the original card error.
      try {
        await this.sendText(
          channelId,
          `${text}\n\n(Open the desktop app to respond — the in-chat buttons couldn't be sent.)`,
          _opts,
        )
      } catch {
        // Swallowed — the renderer's outer handler will see the original throw.
      }
      throw err
    }

    if (messageId) {
      this.sentMsgTypes.set(messageId, 'interactive')
      // Patch with the real message_id baked into each button's value so card
      // press events carry the correct correlation.
      try {
        const realCard = buildLarkCard(text, buttons, { messageId })
        await this.client.im.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(realCard) },
        })
      } catch (err: unknown) {
        // Non-fatal — the card already exists with placeholder ids; press
        // routing will fall back to looking up by chat_id.
        if (!isLarkEditExpiredError(err)) {
          this.log.warn('[lark] failed to patch card with real messageId', {
            event: 'lark_card_patch_failed',
            messageId,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }
    return { platform: 'lark', channelId, messageId }
  }

  async clearButtons(channelId: string, messageId: string, _opts?: SendOptions): Promise<void> {
    if (!this.client) return
    void channelId
    try {
      await this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(buildClearedCard('')) },
      })
    } catch (err: unknown) {
      if (isLarkEditExpiredError(err)) return
      this.log.warn('[lark] clearButtons failed', {
        event: 'lark_clear_buttons_failed',
        messageId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  async sendTyping(_channelId: string, _opts?: SendOptions): Promise<void> {
    // Lark has no typing-indicator API. No-op.
  }

  async sendFile(
    channelId: string,
    file: Buffer,
    filename: string,
    caption?: string,
    _opts?: SendOptions,
  ): Promise<SentMessage> {
    if (!this.client) {
      throw new PlatformAttachmentError('not_connected', this.platform, 'Lark adapter is not connected')
    }

    const isImage = /\.(jpe?g|png|gif|webp|bmp)$/i.test(filename)

    // POO-552 (U2/D3) — outbound size pre-check BEFORE any SDK call. The
    // bytes are already in memory, so the buffer length IS the stat: an
    // over-limit payload is refused here, mapped onto the closed vocabulary,
    // and never reaches the upload endpoints.
    const outboundLimit = isImage
      ? (LARK_LIMITS?.outboundImageBytes ?? null)
      : (LARK_LIMITS?.outboundFileBytes ?? null)
    if (outboundLimit !== null && file.byteLength > outboundLimit) {
      throw new PlatformAttachmentError(
        'too_large',
        this.platform,
        `Lark outbound ${isImage ? 'image' : 'file'} exceeds ${humanizeLimit(outboundLimit)} (${file.byteLength} bytes)`,
      )
    }

    let content: string
    let msgType: 'image' | 'file'
    let messageId = ''
    try {
      if (isImage) {
        const upload = await this.client.im.image.create({
          data: { image_type: 'message', image: file },
        })
        const imageKey = upload?.image_key
        if (!imageKey) throw new Error('Lark image upload returned no image_key')
        content = JSON.stringify({ image_key: imageKey })
        msgType = 'image'
      } else {
        const upload = await this.client.im.file.create({
          data: { file_type: 'stream', file_name: filename, file: file },
        })
        const fileKey = upload?.file_key
        if (!fileKey) throw new Error('Lark file upload returned no file_key')
        content = JSON.stringify({ file_key: fileKey, file_name: filename })
        msgType = 'file'
      }

      const result = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: channelId, msg_type: msgType, content },
      })
      messageId = result?.data?.message_id ?? ''
    } catch (err: unknown) {
      throw mapLarkOutboundError(err, this.platform)
    }

    // Image/file messages never land in the edit-type map (same as before
    // the media rework) — only text/post sends are editable.

    // Lark can't combine caption + file in one message. If the caller wants a
    // caption, send it as a follow-up text message (best-effort).
    if (caption) {
      this.sendText(channelId, caption).catch((err) => {
        this.log.warn('[lark] caption follow-up failed', {
          event: 'lark_caption_failed',
          messageId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }

    return { platform: 'lark', channelId, messageId }
  }

  // -------------------------------------------------------------------------
  // Inbound — message + card events
  // -------------------------------------------------------------------------

  private async handleIncomingMessage(data: LarkMessageEvent): Promise<void> {
    if (!this.messageHandler) return
    const { sender, message } = data

    // Visibility log: if this never fires, the bot isn't getting the event
    // from Lark. Most common causes: missing `im:message` scope, missing
    // event subscription, or app not published.
    this.log.info('[lark] event received', {
      event: 'lark_event_received',
      messageType: message.message_type,
      chatType: message.chat_type,
      chatId: message.chat_id,
      messageId: message.message_id,
    })

    const senderId =
      sender.sender_id?.user_id ?? sender.sender_id?.open_id ?? sender.sender_id?.union_id ?? ''

    // Phase 2: support text + image + file. Other types (audio/video/sticker/etc.)
    // are dropped with an info log so users can see the bot received the event
    // but can't process it.
    if (message.message_type === 'text') {
      let text: string
      try {
        const parsed = JSON.parse(message.content) as { text?: string }
        text = parsed.text ?? ''
      } catch {
        text = ''
      }
      const cleaned = stripMentionPrefix(text)
      const msg: IncomingMessage = {
        platform: 'lark',
        channelId: message.chat_id,
        messageId: message.message_id,
        senderId,
        text: cleaned,
        timestamp: parseInt(message.create_time, 10) || Date.now(),
        raw: message,
        ...(normalizeLarkChatType(message.chat_type) ? { chatType: normalizeLarkChatType(message.chat_type) } : {}),
      }
      await this.messageHandler(msg)
      return
    }

    if (message.message_type === 'image' || message.message_type === 'file') {
      await this.handleAttachmentMessage(data)
      return
    }

    // Unhandled type — log and drop.
    this.log.info('[lark] dropped unsupported message type', {
      event: 'lark_unsupported_msg_type',
      messageType: message.message_type,
      messageId: message.message_id,
      chatId: message.chat_id,
    })
  }

  private async handleAttachmentMessage(data: LarkMessageEvent): Promise<void> {
    if (!this.client) return
    const { sender, message } = data
    const senderId =
      sender.sender_id?.user_id ?? sender.sender_id?.open_id ?? sender.sender_id?.union_id ?? ''
    const chatType = normalizeLarkChatType(message.chat_type)

    // POO-552 (U2): group-chat images/files are silently dropped — W1 ships
    // DM media only. No download, no reply, no handler call; a missing
    // chat_type keeps the legacy (process it) reading.
    if (chatType === 'group') {
      this.log.info('[lark] dropped group media message', {
        event: 'lark_group_media_dropped',
        messageType: message.message_type,
        chatId: message.chat_id,
        messageId: message.message_id,
      })
      return
    }

    let parsedContent: { image_key?: string; file_key?: string; file_name?: string }
    try {
      parsedContent = JSON.parse(message.content)
    } catch {
      this.log.warn('[lark] could not parse attachment content', {
        event: 'lark_attachment_parse_failed',
        messageId: message.message_id,
      })
      return
    }

    const isImage = message.message_type === 'image'
    const fileKey = isImage ? parsedContent.image_key : parsedContent.file_key
    if (!fileKey) {
      this.log.warn('[lark] attachment missing key', {
        event: 'lark_attachment_no_key',
        messageId: message.message_id,
      })
      return
    }
    const kindCopy = isImage ? '图片' : '文件'
    // One 4-hex token per attachment: names the pre-download placeholder AND
    // the final attachment name, so both spellings stay consistent.
    const imageHex = randomBytes(2).toString('hex')
    const messageTimeMs = parseInt(message.create_time, 10) || Date.now()
    const fileName = isImage
      ? larkImageAttachmentName(messageTimeMs, imageHex, 'jpg')
      : basename(parsedContent.file_name ?? '') || `file-${randomBytes(2).toString('hex')}.bin`

    // POO-552 (U2/D3): stream-counted download against the platform's own
    // inbound cap (lark: 10MB images / 30MB files). Over the cap → abort
    // mid-stream, delete the half-written file, tell the user in chat, and
    // never invoke the handler. SDK/IO failure → same "not received" reply
    // with the download-failed wording.
    const limitBytes = isImage
      ? (LARK_LIMITS?.inboundImageBytes ?? null)
      : (LARK_LIMITS?.inboundFileBytes ?? null)
    const result = await downloadLarkResourceCounted({
      fetchResource: () => this.client!.im.message.resource.get({
        path: { message_id: message.message_id, file_key: fileKey },
        params: { type: isImage ? 'image' : 'file' },
      }),
      limitBytes,
      sniffImage: isImage,
      fallbackName: fileName,
    })

    if (result.outcome === 'too_large') {
      this.log.warn('[lark] inbound attachment over platform limit', {
        event: 'lark_inbound_too_large',
        messageId: message.message_id,
        fileKey,
        limitBytes: result.limitBytes,
      })
      await this.replyMediaCopy(message.chat_id, 'messagingMedia.inboundTooLarge', {
        platform: LARK_PLATFORM_NAME,
        limit: humanizeLimit(result.limitBytes),
        kind: kindCopy,
      })
      return
    }
    if (result.outcome === 'download_failed') {
      this.log.warn('[lark] resource download failed', {
        event: 'lark_resource_download_failed',
        messageId: message.message_id,
        fileKey,
      })
      await this.replyMediaCopy(message.chat_id, 'messagingMedia.inboundDownloadFailed', {
        platform: LARK_PLATFORM_NAME,
        kind: kindCopy,
      })
      return
    }

    if (!this.messageHandler) return
    const incomingAttachment: IncomingAttachment = {
      type: isImage ? 'photo' : 'document',
      fileId: fileKey,
      fileName: isImage
        ? larkImageAttachmentName(messageTimeMs, imageHex, result.extension)
        : fileName,
      mimeType: getMimeType(`file.${result.extension}`),
      fileSize: result.size,
      localPath: result.localPath,
    }
    const msg: IncomingMessage = {
      platform: 'lark',
      channelId: message.chat_id,
      messageId: message.message_id,
      senderId,
      text: '',
      attachments: [incomingAttachment],
      timestamp: parseInt(message.create_time, 10) || Date.now(),
      raw: message,
      ...(chatType ? { chatType } : {}),
    }
    await this.messageHandler(msg)
  }

  /**
   * Best-effort user-visible media reply via the shared gateway copy
   * resolver (Plan 附录 B keys — never hard-coded strings here). A reply
   * failure must not crash the event handler; it lands in the log.
   */
  private async replyMediaCopy(
    channelId: string,
    key: string,
    params: Record<string, string | number>,
  ): Promise<void> {
    try {
      await this.sendText(channelId, attachmentCopy(key, params))
    } catch (err: unknown) {
      this.log.warn('[lark] media reply failed', {
        event: 'lark_media_reply_failed',
        copyKey: key,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async handleCardAction(data: LarkCardActionEvent): Promise<void> {
    // Visibility log: if this never fires when the user presses a button,
    // the missing piece is on the Lark Open Platform side — schema-2.0
    // cards only emit `card.action.trigger` events when the app has the
    // **Card Callback Communication** subscription enabled under
    // Events & Callbacks (separate from `im.message.receive_v1`).
    const channelId = data.context?.open_chat_id ?? data.open_chat_id ?? ''
    this.log.info('[lark] card action received', {
      event: 'lark_card_action_received',
      chatId: channelId,
      tag: data.action?.tag,
      hasValue: data.action?.value !== undefined,
    })

    if (!this.buttonHandler) return
    const value = data.action?.value as
      | { buttonId?: string; messageId?: string; data?: string }
      | undefined
    if (!value?.buttonId || !value?.messageId) {
      this.log.warn('[lark] card action missing correlation ids', {
        event: 'lark_card_action_no_ids',
        operator: data.operator,
      })
      return
    }
    const operator = data.operator
    const senderId = operator?.user_id ?? operator?.open_id ?? operator?.union_id ?? ''

    const press: ButtonPress = {
      platform: 'lark',
      channelId,
      messageId: value.messageId,
      buttonId: value.buttonId,
      senderId,
      ...(value.data !== undefined ? { data: value.data } : {}),
    }
    await this.buttonHandler(press)
  }
}
