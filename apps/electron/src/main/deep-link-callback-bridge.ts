import { ipcMain, webContents } from 'electron'
import { mainLog } from './logger'
import { RPC_CHANNELS } from '../shared/types'
import type { EventSink } from '@polo-ai/server-core/transport'
import type {
  DeepLinkActionResult,
  PoloaiProtocolError,
  PoloaiProtocolEvent,
  PoloaiProtocolMessage,
  PoloaiProtocolErrorCode,
  SessionEvent,
} from '../shared/types'
import { isValidPoloaiCallbackId } from '../shared/types'

const DEFAULT_TTL_MS = 30 * 60 * 1000
const DEFAULT_MAX_CALLBACKS_PER_WEB_CONTENTS = 8
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000

/**
 * POO-433 (review L1): action-result error codes that END the action. At least
 * `action_unavailable` — the action was accepted but no session can ever be
 * produced for this callback in this space. A terminal error with no session
 * bound is final: the callback slot is released right away instead of holding
 * it for the TTL. Retriable codes (rate_limited, …) keep the current behavior.
 */
const TERMINAL_ACTION_ERROR_CODES = new Set<PoloaiProtocolErrorCode>(['action_unavailable'])

interface CallbackEntry {
  callbackId: string
  webContentsId: number
  sessionId?: string
  createdAt: number
  lastActiveAt: number
  pageOrigin: string
}

interface WebContentsTarget {
  isDestroyed(): boolean
  getURL(): string
  executeJavaScript(code: string): Promise<unknown>
}

interface BridgeOptions {
  now?: () => number
  ttlMs?: number
  maxCallbacksPerWebContents?: number
  cleanupIntervalMs?: number
  registerIpc?: boolean
  getWebContentsById?: (webContentsId: number) => WebContentsTarget | undefined
}

type BridgeResult = { ok: true } | { ok: false; error: PoloaiProtocolError }

function makeError(code: PoloaiProtocolErrorCode, message: string): PoloaiProtocolError {
  return { code, message }
}

function getPostMessageOrigin(url: string): string {
  try {
    const origin = new URL(url).origin
    return origin && origin !== 'null' ? origin : '*'
  } catch {
    return '*'
  }
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toProtocolEvent(event: SessionEvent): PoloaiProtocolEvent | null {
  switch (event.type) {
    case 'text_delta':
      return { type: 'text_delta', sessionId: event.sessionId, delta: event.delta }
    case 'text_complete':
      return { type: 'text_complete', sessionId: event.sessionId, text: event.text }
    case 'tool_start':
      return { type: 'tool_start', sessionId: event.sessionId, toolName: event.toolName }
    case 'tool_result':
      return { type: 'tool_result', sessionId: event.sessionId, toolName: event.toolName }
    case 'complete':
      return { type: 'complete', sessionId: event.sessionId }
    case 'error':
      return { type: 'error', sessionId: event.sessionId, error: event.error }
    case 'interrupted':
      return { type: 'interrupted', sessionId: event.sessionId }
    default:
      return null
  }
}

export class DeepLinkCallbackBridge {
  private readonly callbacks = new Map<string, CallbackEntry>()
  private readonly sessionOwners = new Map<string, number>()
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly maxCallbacksPerWebContents: number
  private readonly getWebContentsById: (webContentsId: number) => WebContentsTarget | undefined
  private readonly cleanupTimer: ReturnType<typeof setInterval> | null
  private readonly actionResultHandler: (event: Electron.IpcMainEvent, result: DeepLinkActionResult) => void
  private trustedSenderCheck: ((webContentsId: number) => boolean) | null = null

  constructor(options: BridgeOptions = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.maxCallbacksPerWebContents = options.maxCallbacksPerWebContents ?? DEFAULT_MAX_CALLBACKS_PER_WEB_CONTENTS
    this.getWebContentsById = options.getWebContentsById ?? ((webContentsId) => webContents.fromId(webContentsId) ?? undefined)

    this.actionResultHandler = (event, result) => {
      this.handleActionResultFromSender(event.sender.id, result)
    }

    if (options.registerIpc !== false) {
      ipcMain.on(RPC_CHANNELS.deeplink.ACTION_RESULT, this.actionResultHandler)
    }

    const intervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => this.cleanupExpired(), intervalMs)
      ;(this.cleanupTimer as { unref?: () => void }).unref?.()
    } else {
      this.cleanupTimer = null
    }
  }

  destroy(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
    ipcMain.off?.(RPC_CHANNELS.deeplink.ACTION_RESULT, this.actionResultHandler)
  }

  /**
   * Restrict which webContents may report action results over IPC. Action
   * results must come from the app's own renderer windows — never from
   * embedded browser-pane pages. Until a check is installed the channel is
   * open (matches pre-hardening behavior for early startup).
   */
  setTrustedSenderCheck(check: (webContentsId: number) => boolean): void {
    this.trustedSenderCheck = check
  }

  handleActionResultFromSender(senderWebContentsId: number, result: DeepLinkActionResult): void {
    if (this.trustedSenderCheck && !this.trustedSenderCheck(senderWebContentsId)) {
      mainLog.warn(`[DeepLinkCallbackBridge] dropped action result from untrusted sender wcId=${senderWebContentsId}`)
      return
    }
    this.handleActionResult(result)
  }

  registerCallback(callbackId: string, webContentsId: number): BridgeResult {
    if (!isValidPoloaiCallbackId(callbackId)) {
      return { ok: false, error: makeError('invalid_action', 'Invalid callbackId') }
    }

    this.cleanupExpired()

    const existing = this.callbacks.get(callbackId)
    if (existing) {
      if (existing.webContentsId !== webContentsId) {
        return { ok: false, error: makeError('not_authorized', 'callbackId is already active in another page') }
      }
      existing.lastActiveAt = this.now()
      return { ok: true }
    }

    const activeCount = Array.from(this.callbacks.values()).filter(entry => entry.webContentsId === webContentsId).length
    if (activeCount >= this.maxCallbacksPerWebContents) {
      return {
        ok: false,
        error: makeError(
          'invalid_action',
          `Too many active poloai:// callbacks for this page (max ${this.maxCallbacksPerWebContents})`,
        ),
      }
    }

    const wc = this.getWebContentsById(webContentsId)
    const now = this.now()
    this.callbacks.set(callbackId, {
      callbackId,
      webContentsId,
      createdAt: now,
      lastActiveAt: now,
      pageOrigin: wc && !wc.isDestroyed() ? getPostMessageOrigin(wc.getURL()) : '*',
    })

    return { ok: true }
  }

  prepareSendMessage(callbackId: string, webContentsId: number, sessionId: string | undefined): BridgeResult {
    if (!sessionId) {
      return { ok: false, error: makeError('invalid_action', 'send-message requires a sessionId') }
    }

    const ownerWebContentsId = this.sessionOwners.get(sessionId)
    if (ownerWebContentsId == null) {
      return { ok: false, error: makeError('session_not_found', 'Session is not owned by this protocol page') }
    }
    if (ownerWebContentsId !== webContentsId) {
      return { ok: false, error: makeError('not_authorized', 'Session belongs to another protocol page') }
    }

    const registered = this.registerCallback(callbackId, webContentsId)
    if (!registered.ok) return registered

    const entry = this.callbacks.get(callbackId)
    if (entry) {
      entry.sessionId = sessionId
      entry.lastActiveAt = this.now()
    }

    return { ok: true }
  }

  sendError(callbackId: string, webContentsId: number, error: PoloaiProtocolError): void {
    if (!isValidPoloaiCallbackId(callbackId)) return
    const wc = this.getWebContentsById(webContentsId)
    const entry: CallbackEntry = {
      callbackId,
      webContentsId,
      createdAt: this.now(),
      lastActiveAt: this.now(),
      pageOrigin: wc && !wc.isDestroyed() ? getPostMessageOrigin(wc.getURL()) : '*',
    }
    this.postToEntry(entry, { type: 'poloai:error', callbackId, error })
  }

  /**
   * POO-103: bind a ui-event callback to its session so the card receives the
   * session's whitelisted protocol events through the existing fan-out. Only
   * the owning webContents may bind, and the send-message sessionOwners map is
   * deliberately untouched — tab protocol pages keep their exclusive
   * ownership model.
   */
  bindCallbackToSession(callbackId: string, webContentsId: number, sessionId: string): BridgeResult {
    const entry = this.callbacks.get(callbackId)
    if (!entry || entry.webContentsId !== webContentsId) {
      return { ok: false, error: makeError('not_authorized', 'callbackId is not owned by this webContents') }
    }
    entry.sessionId = sessionId
    entry.lastActiveAt = this.now()
    return { ok: true }
  }

  /**
   * POO-103: push private widget state back to exactly the card that sent the
   * ui-event, as a ui_state protocol event. Never broadcast: the entry lookup
   * is ownership-checked, so only the sender's own callback receives it.
   */
  postUiStateToCard(
    callbackId: string,
    webContentsId: number,
    event: { sessionId: string; cardId: string; state: unknown; modelContextTruncated: boolean },
  ): void {
    const entry = this.ownedEntry(callbackId, webContentsId)
    if (!entry) return
    this.postToEntry(entry, {
      type: 'poloai:event',
      callbackId,
      event: {
        type: 'ui_state',
        sessionId: event.sessionId,
        cardId: event.cardId,
        state: event.state,
        modelContextTruncated: event.modelContextTruncated,
      },
    })
  }

  /** POO-103: acknowledge one ui-event, pairing the app's eventId. */
  sendUiEventAck(callbackId: string, webContentsId: number, eventId: string, sessionId: string): void {
    const entry = this.ownedEntry(callbackId, webContentsId)
    if (!entry) return
    this.postToEntry(entry, {
      type: 'poloai:ack',
      callbackId,
      result: { sessionId, eventId },
    })
  }

  private ownedEntry(callbackId: string, webContentsId: number): CallbackEntry | undefined {
    const entry = this.callbacks.get(callbackId)
    if (!entry || entry.webContentsId !== webContentsId) return undefined
    entry.lastActiveAt = this.now()
    return entry
  }

  handleActionResult(result: DeepLinkActionResult): void {
    if (!isValidPoloaiCallbackId(result?.callbackId)) return

    const entry = this.callbacks.get(result.callbackId)
    if (!entry) return

    entry.lastActiveAt = this.now()

    if (result.error) {
      this.postToEntry(entry, {
        type: 'poloai:error',
        callbackId: result.callbackId,
        error: result.error,
      })
      // POO-433 (review L1): a terminal error (at least action_unavailable)
      // is FINAL — the page has its answer and no event stream can ever bind
      // (no session exists). Release the slot right away, mirroring the
      // awaiting_user ack below, so the page's per-webContents quota is freed
      // instead of waiting out the TTL. Retriable errors keep the entry.
      if (TERMINAL_ACTION_ERROR_CODES.has(result.error.code)) {
        const boundSessionId = entry.sessionId
        this.callbacks.delete(result.callbackId)
        if (boundSessionId && !this.hasCallbackForSession(boundSessionId)) {
          this.sessionOwners.delete(boundSessionId)
        }
      }
      return
    }

    if (result.sessionId) {
      entry.sessionId = result.sessionId
      this.sessionOwners.set(result.sessionId, entry.webContentsId)
    }

    // POO-433: pass an explicit await status through to the page. When absent
    // the ack shape stays exactly what pre-POO-433 pages expect.
    this.postToEntry(entry, {
      type: 'poloai:ack',
      callbackId: result.callbackId,
      result: result.status !== undefined
        ? { sessionId: result.sessionId, status: result.status }
        : { sessionId: result.sessionId },
    })

    if (result.status === 'awaiting_user') {
      // POO-433 (BUG-002): the awaiting_user ack is TERMINAL — the action was
      // accepted but no session exists to bind events to (none will ever be
      // created for this callback). Release the slot right away instead of
      // holding it for the TTL, so the page's per-webContents quota is freed.
      const boundSessionId = entry.sessionId
      this.callbacks.delete(result.callbackId)
      if (boundSessionId && !this.hasCallbackForSession(boundSessionId)) {
        this.sessionOwners.delete(boundSessionId)
      }
    }
  }

  handleSessionEvent(event: SessionEvent): void {
    const protocolEvent = toProtocolEvent(event)
    if (!protocolEvent) return

    for (const entry of this.callbacks.values()) {
      if (entry.sessionId !== event.sessionId) continue
      entry.lastActiveAt = this.now()
      this.postToEntry(entry, {
        type: 'poloai:event',
        callbackId: entry.callbackId,
        event: protocolEvent,
      })
    }
  }

  wrapEventSink(sink: EventSink): EventSink {
    return (channel, target, ...args) => {
      if (channel === RPC_CHANNELS.sessions.EVENT) {
        const [event] = args
        if (event && typeof event === 'object' && 'type' in event && 'sessionId' in event) {
          this.handleSessionEvent(event as SessionEvent)
        }
      }
      sink(channel, target, ...args)
    }
  }

  cleanupWebContents(webContentsId: number): void {
    const removedSessionIds = new Set<string>()

    for (const [callbackId, entry] of this.callbacks) {
      if (entry.webContentsId !== webContentsId) continue
      if (entry.sessionId) removedSessionIds.add(entry.sessionId)
      this.callbacks.delete(callbackId)
    }

    for (const sessionId of removedSessionIds) {
      if (!this.hasCallbackForSession(sessionId)) {
        this.sessionOwners.delete(sessionId)
      }
    }
  }

  cleanupExpired(now = this.now()): void {
    const removedSessionIds = new Set<string>()

    for (const [callbackId, entry] of this.callbacks) {
      if (now - entry.lastActiveAt <= this.ttlMs) continue
      if (entry.sessionId) removedSessionIds.add(entry.sessionId)
      this.callbacks.delete(callbackId)
    }

    for (const sessionId of removedSessionIds) {
      if (!this.hasCallbackForSession(sessionId)) {
        this.sessionOwners.delete(sessionId)
      }
    }
  }

  getActiveCallbackCount(webContentsId: number): number {
    return Array.from(this.callbacks.values()).filter(entry => entry.webContentsId === webContentsId).length
  }

  private hasCallbackForSession(sessionId: string): boolean {
    return Array.from(this.callbacks.values()).some(entry => entry.sessionId === sessionId)
  }

  private postToEntry(entry: CallbackEntry, payload: PoloaiProtocolMessage): void {
    const wc = this.getWebContentsById(entry.webContentsId)
    if (!wc || wc.isDestroyed()) return

    const currentOrigin = getPostMessageOrigin(wc.getURL())
    if (entry.pageOrigin !== '*' && currentOrigin !== entry.pageOrigin) {
      this.cleanupWebContents(entry.webContentsId)
      return
    }

    // executeJavaScript is the only delivery channel here: the browser-pane
    // <webview> has no preload by design (spec §1.3), so webContents.postMessage
    // (which requires an ipcRenderer listener) cannot reach the page. Splicing
    // JSON.stringify output into the script is safe in this V8-eval context —
    // it always yields a valid JS expression (U+2028/U+2029 are legal in string
    // literals since ES2019), and HTML sequences like `</script>` are inert
    // because nothing here is parsed as HTML.
    const targetOrigin = currentOrigin === '*' ? '*' : currentOrigin
    const script = `window.postMessage(${JSON.stringify(payload)}, ${JSON.stringify(targetOrigin)})`
    void wc.executeJavaScript(script).catch(error => {
      mainLog.debug('[DeepLinkCallbackBridge] postMessage failed:', toMessage(error))
    })
  }
}

let bridge: DeepLinkCallbackBridge | null = null

export function getDeepLinkCallbackBridge(): DeepLinkCallbackBridge {
  if (!bridge) bridge = new DeepLinkCallbackBridge()
  return bridge
}
