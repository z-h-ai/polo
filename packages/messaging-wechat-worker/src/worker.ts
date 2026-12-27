/**
 * WeChat worker subprocess entry — the official ClawBot/iLink channel.
 *
 * Owns all session state (bot token, getupdates cursor, per-user reply
 * contexts). Communicates with the main process over newline-delimited
 * JSON on stdin/stdout (see protocol.ts).
 *
 * Two entry paths:
 * - Fresh connect (no credentials): QR pairing flow — request a QR, emit
 *   it, long-poll the status; on `confirmed` emit the credentials and
 *   enter the getupdates long-poll.
 * - Resume (credentials from the start command): skip straight to the
 *   getupdates long-poll.
 *
 * The worker is bundled into worker.cjs by esbuild at build time and runs
 * under Node (Electron re-enters via ELECTRON_RUN_AS_NODE). Only Node
 * built-ins are used — no external runtime dependencies.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  encodeMessage,
  parseFrames,
  type WechatCredentials,
  type WechatWorkerCommand,
  type WechatWorkerEvent,
} from './protocol'
import {
  ClawBotClient,
  ClawBotError,
  isAbortError,
} from './clawbot'

/**
 * Build-time constants injected by `scripts/build-wechat-worker.ts` via
 * esbuild `--define`. At dev-time (no bundle) they fall back to the
 * `dev-*` values so typechecking and ad-hoc runs still work.
 */
declare const __WECHAT_WORKER_BUILD_ID__: string
declare const __WECHAT_WORKER_GIT_SHA__: string
const WORKER_BUILD_ID =
  typeof __WECHAT_WORKER_BUILD_ID__ !== 'undefined' ? __WECHAT_WORKER_BUILD_ID__ : 'dev-unbundled'
const WORKER_GIT_SHA =
  typeof __WECHAT_WORKER_GIT_SHA__ !== 'undefined' ? __WECHAT_WORKER_GIT_SHA__ : 'dev-unbundled'

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function emit(event: WechatWorkerEvent): void {
  process.stdout.write(encodeMessage(event))
}

function log(...args: unknown[]): void {
  // stderr is reserved for logs so the main process parser doesn't confuse them.
  process.stderr.write('[wechat-worker] ' + args.map(String).join(' ') + '\n')
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

interface SessionState {
  client: ClawBotClient
  credentials: WechatCredentials | null
  /** getupdates long-poll cursor (`get_updates_buf`). */
  cursor: string
  /** Latest reply context per peer user — sendmessage REQUIRES it. */
  contextTokens: Map<string, string>
  /** Set once the first successful pairing/resume completed. */
  everConnected: boolean
  shuttingDown: boolean
  /** Aborts the in-flight getupdates request on shutdown. */
  updatesAbort: AbortController | null
  authStateDir: string | null
}

let session: SessionState | null = null

/** Bounded QR refetches after `expired` — the user never scanned. */
const MAX_QR_REFETCHES = 5
/** Bounded consecutive network failures in the updates loop. */
const MAX_UPDATES_RETRIES = 10

/** Exponential backoff with a 30s ceiling: 1s, 2s, 4s, … 30s. */
function backoffDelayMs(attempt: number): number {
  const exp = Math.min(Math.max(attempt - 1, 0), 5)
  return Math.min(1_000 * 2 ** exp, 30_000)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Cursor persistence (best-effort — losing it just re-delivers old messages)
// ---------------------------------------------------------------------------

function persistCursor(state: SessionState, cursor: string): void {
  if (!state.authStateDir || !cursor) return
  try {
    writeFileSync(join(state.authStateDir, 'sync-buf.json'), JSON.stringify({ get_updates_buf: cursor }), 'utf-8')
  } catch (err) {
    log('persistCursor failed:', err instanceof Error ? err.message : String(err))
  }
}

function loadCursor(authStateDir: string | null): string {
  if (!authStateDir) return ''
  try {
    const raw = readFileSync(join(authStateDir, 'sync-buf.json'), 'utf-8')
    const parsed = JSON.parse(raw) as { get_updates_buf?: unknown }
    return typeof parsed.get_updates_buf === 'string' ? parsed.get_updates_buf : ''
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// getupdates loop
// ---------------------------------------------------------------------------

/**
 * Drive the long-poll until shutdown or a terminal failure. Transient
 * network failures retry with backoff (the caller sees an honest
 * `disconnected` while the loop fights to recover); auth rejections are
 * terminal (a fresh QR scan is required to re-bind).
 */
function startUpdatesLoop(state: SessionState): void {
  if (state.updatesAbort) return // one loop at a time
  const abort = new AbortController()
  state.updatesAbort = abort
  let retries = 0

  void (async () => {
    try {
      while (!state.shuttingDown && state.credentials) {
        try {
          const res = await state.client.getUpdates(state.credentials, state.cursor, abort.signal)
          if (retries > 0) {
            // Recovered after transient failures — flip the state back honestly.
            retries = 0
            if (state.credentials) {
              emit({ type: 'connected', credentials: state.credentials })
            }
          }
          if (res.cursor) {
            state.cursor = res.cursor
            persistCursor(state, res.cursor)
          }
          for (const msg of res.msgs) {
            handleBotMessage(state, msg)
          }
        } catch (err) {
          if (state.shuttingDown || isAbortError(err)) return
          if (err instanceof ClawBotError && err.kind === 'auth') {
            emit({
              type: 'disconnected',
              retriable: false,
              reason: 'auth',
            })
            emit({
              type: 'unavailable',
              reason: 'auth',
              message: 'The WeChat binding was rejected — reconnect by scanning the QR code again.',
            })
            process.exit(0)
          }
          retries += 1
          if (retries > MAX_UPDATES_RETRIES) {
            emit({
              type: 'unavailable',
              reason: 'network',
              message: `WeChat long-poll failed ${MAX_UPDATES_RETRIES} times in a row (last: ${err instanceof Error ? err.message : String(err)})`,
            })
            process.exit(0)
          }
          const wasConnected = state.everConnected
          if (wasConnected) {
            emit({
              type: 'disconnected',
              retriable: true,
              reason: err instanceof Error ? err.message : String(err),
            })
          }
          await sleep(backoffDelayMs(retries))
        }
      }
    } finally {
      state.updatesAbort = null
    }
  })()
}

/** Route one parsed bot-conversation message onto the wire. */
function handleBotMessage(
  state: SessionState,
  msg: {
    messageId: string
    senderId: string
    text: string
    contextToken?: string
    refMessageId?: string
    refMessageText?: string
    timestamp: number
    raw: unknown
  },
): void {
  const senderId = msg.senderId
  if (!senderId) return
  // Drop the bot's own traffic (sent-from-self echoes).
  const botId = state.credentials?.ilinkBotId
  if (senderId.endsWith('@im.bot') || (botId && senderId === botId)) return

  if (msg.contextToken) {
    state.contextTokens.set(senderId, msg.contextToken)
  }
  emit({
    type: 'incoming',
    channelId: senderId,
    messageId: msg.messageId,
    senderId,
    text: msg.text,
    timestamp: msg.timestamp,
    ...(msg.refMessageId ? { refMessageId: msg.refMessageId } : {}),
    ...(msg.refMessageText ? { refMessageText: msg.refMessageText } : {}),
  })
}

// ---------------------------------------------------------------------------
// Pairing flow
// ---------------------------------------------------------------------------

/** Request + emit a fresh pairing QR. Bounded — never loops forever. */
async function fetchAndEmitQr(state: SessionState): Promise<{ qrcodeUrl: string; qrcode: string } | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const qr = await state.client.fetchQr()
      emit({ type: 'qr', qrcodeUrl: qr.qrcodeUrl, qrcode: qr.qrcode })
      return qr
    } catch (err) {
      if (state.shuttingDown) return null
      log(`fetchQr attempt ${attempt} failed:`, err instanceof Error ? err.message : String(err))
      if (attempt < 3) await sleep(1_000)
    }
  }
  emit({
    type: 'unavailable',
    reason: 'network',
    message: 'Could not fetch a WeChat pairing QR code after 3 attempts.',
  })
  return null
}

/**
 * QR pairing: fetch a QR, emit it, long-poll the status; on `scaned` /
 * `expired` surface the transition, on `confirmed` hand the credentials
 * up and start the message loop.
 */
async function runPairingFlow(state: SessionState): Promise<void> {
  let qr = await fetchAndEmitQr(state)
  if (!qr) return

  let refetches = 0
  let lastStatus = ''
  while (!state.shuttingDown) {
    let poll: { status: string; raw: Record<string, unknown> }
    try {
      poll = await state.client.pollQrStatus(qr.qrcode)
    } catch (err) {
      if (state.shuttingDown || isAbortError(err)) return
      log('pollQrStatus failed:', err instanceof Error ? err.message : String(err))
      await sleep(2_000)
      continue
    }
    if (poll.status === lastStatus) continue
    lastStatus = poll.status

    if (poll.status === 'wait') {
      // Long-poll returned empty — loop immediately (server holds ~35s).
      lastStatus = ''
      continue
    }
    if (poll.status === 'scaned') {
      emit({ type: 'qr_status', status: 'scaned' })
      lastStatus = ''
      continue
    }
    if (poll.status === 'expired') {
      emit({ type: 'qr_status', status: 'expired' })
      refetches += 1
      if (refetches > MAX_QR_REFETCHES) {
        emit({
          type: 'unavailable',
          reason: 'qr_exhausted',
          message: 'The WeChat QR code kept expiring without a scan.',
        })
        return
      }
      qr = await fetchAndEmitQr(state)
      if (!qr) return
      lastStatus = ''
      continue
    }
    if (poll.status === 'confirmed') {
      let credentials: WechatCredentials
      try {
        credentials = state.client.parseConfirmedCredentials(poll.raw)
      } catch (err) {
        emit({
          type: 'unavailable',
          reason: 'unknown',
          message: `Confirmed pairing payload unusable: ${err instanceof Error ? err.message : String(err)}`,
        })
        return
      }
      onCredentialsConfirmed(state, credentials)
      return
    }
    // Unknown status spelling — treat as wait.
    lastStatus = ''
  }
}

/** Shared hand-off once a pairing is confirmed (QR path). */
function onCredentialsConfirmed(state: SessionState, credentials: WechatCredentials): void {
  state.credentials = credentials
  if (credentials.baseUrl) {
    state.client = new ClawBotClient({ baseUrl: credentials.baseUrl })
  }
  emit({ type: 'connected', credentials })
  state.everConnected = true
  startUpdatesLoop(state)
}

// ---------------------------------------------------------------------------
// Session start
// ---------------------------------------------------------------------------

async function startSession(cmd: Extract<WechatWorkerCommand, { type: 'start' }>): Promise<void> {
  if (session) {
    emit({ type: 'error', message: 'Session already started' })
    return
  }
  log(`starting — build=${WORKER_BUILD_ID} sha=${WORKER_GIT_SHA} resume=${Boolean(cmd.credentials)}`)

  if (cmd.authStateDir) {
    try {
      mkdirSync(cmd.authStateDir, { recursive: true })
    } catch (err) {
      log('authStateDir mkdir failed (continuing without cursor persistence):', err instanceof Error ? err.message : String(err))
    }
  }

  const client = new ClawBotClient({ baseUrl: cmd.credentials?.baseUrl ?? cmd.baseUrl })
  const state: SessionState = {
    client,
    credentials: cmd.credentials ?? null,
    cursor: loadCursor(cmd.authStateDir ?? null),
    contextTokens: new Map(),
    everConnected: false,
    shuttingDown: false,
    updatesAbort: null,
    authStateDir: cmd.authStateDir ?? null,
  }
  session = state

  emit({ type: 'ready', buildId: WORKER_BUILD_ID, gitSha: WORKER_GIT_SHA })

  if (state.credentials) {
    // Resume path — echo the credentials back (registry persists idempotently).
    emit({ type: 'connected', credentials: state.credentials })
    state.everConnected = true
    startUpdatesLoop(state)
    return
  }
  await runPairingFlow(state)
}

// ---------------------------------------------------------------------------
// Command handling
// ---------------------------------------------------------------------------

function generateClientId(): string {
  return `polo-${randomBytes(8).toString('hex')}`
}

async function handleCommand(cmd: WechatWorkerCommand): Promise<void> {
  switch (cmd.type) {
    case 'start': {
      await startSession(cmd).catch((err) => {
        emit({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      })
      return
    }
    case 'send_text': {
      const state = session
      if (!state?.credentials) {
        emit({ type: 'send_result', id: cmd.id, ok: false, error: 'Not connected' })
        return
      }
      const contextToken = state.contextTokens.get(cmd.channelId)
      if (!contextToken) {
        emit({
          type: 'send_result',
          id: cmd.id,
          ok: false,
          error: 'NO_REPLY_CONTEXT — the user has not messaged the bot in this session yet',
        })
        return
      }
      try {
        const res = await state.client.sendMessage(state.credentials, {
          toUserId: cmd.channelId,
          text: cmd.text,
          contextToken,
          clientId: generateClientId(),
        })
        emit({ type: 'send_result', id: cmd.id, ok: true, messageId: res.messageId })
      } catch (err) {
        emit({
          type: 'send_result',
          id: cmd.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }
    case 'send_typing': {
      const state = session
      if (!state?.credentials) return
      const contextToken = state.contextTokens.get(cmd.channelId)
      if (!contextToken) return
      try {
        await state.client.sendTyping(state.credentials, {
          toUserId: cmd.channelId,
          contextToken,
        })
      } catch (err) {
        // Typing is best-effort — never fatal.
        emit({ type: 'error', message: `sendtyping failed: ${err instanceof Error ? err.message : String(err)}` })
      }
      return
    }
    case 'shutdown': {
      shutdown()
      return
    }
  }
}

function shutdown(): void {
  if (session) {
    session.shuttingDown = true
    try {
      session.updatesAbort?.abort()
    } catch {
      // ignore
    }
    session = null
  }
  process.exit(0)
}

// ---------------------------------------------------------------------------
// stdin reader
// ---------------------------------------------------------------------------

let stdinBuffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk
  const { messages, rest } = parseFrames<WechatWorkerCommand>(stdinBuffer)
  stdinBuffer = rest
  for (const msg of messages) {
    void handleCommand(msg)
  }
})

process.stdin.on('end', () => shutdown())
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
