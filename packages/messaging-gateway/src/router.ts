/**
 * Router — routes inbound messages from platform adapters to sessions.
 *
 * Looks up the ChannelBinding for (platform, channelId).
 * If found → access-control gate, then materializes any
 * `IncomingAttachment.localPath` entries through the POO-552 U5 pipeline
 * (`attachment-pipeline.ts`: ingest into the session store with the legacy
 * inline read as fallback) and forwards to SessionManager — afterwards the
 * project-archive leg runs detached and every exit deletes the adapter tmp
 * files (`attachment-tmp.ts`).
 * If not found → delegates to Commands for /bind, /new, etc. (Commands
 * applies its own pre-binding access gate.)
 */

import type { ISessionManager } from '@polo-ai/server-core/handlers'
import { readFileAttachment } from '@polo-ai/shared/utils'
import type { FileAttachment } from '@polo-ai/shared/protocol'
import {
  evaluateBindingAccess,
  executeRejection,
  type AccessRejectReason,
} from './access-control'
import {
  materializeIncomingAttachments,
  startBackgroundArchive,
  type AttachmentSendLine,
} from './attachment-pipeline'
import { cleanupInboundTmpFiles } from './attachment-tmp'
import type { BindingStore } from './binding-store'
import type { Commands } from './commands'
import type { PendingSendersStore } from './pending-senders'
import type {
  IncomingMessage,
  MessagingConfig,
  MessagingLogger,
  PlatformAdapter,
} from './types'

const NOOP_LOGGER: MessagingLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
}

export interface RouterDeps {
  /** Reads the workspace's current MessagingConfig. Called per-message
   *  so config edits take effect without restart. */
  getWorkspaceConfig: () => MessagingConfig
  /** Optional pending-senders store; rejected attempts are recorded here so
   *  the Settings UI can surface them with one-click "Allow" buttons. */
  pendingStore?: PendingSendersStore
  /**
   * POO-552 (U5): send a one-line media notice (ingest fallback, archive
   * receipts) the way the gateway's reply path does — through the adapter
   * AND into the outbound log (易错清单 11: the receipt must be quotable /
   * routeable like any other outbound). Absent → plain adapter.sendText.
   */
  sendNotice?: (input: {
    adapter: PlatformAdapter
    msg: IncomingMessage
    sessionId: string
    text: string
  }) => Promise<void>
  /**
   * POO-552 (U6): called when a BOUND message routes to its session — the
   * gateway records the inbound recency the send_chat_file target
   * selection needs (多绑定发最近入站那条).
   */
  onRoutedInbound?: (input: { sessionId: string; msg: IncomingMessage }) => void
}

export class Router {
  private readonly deps: RouterDeps
  private readonly recentRejectReplies = new Map<string, number>()

  constructor(
    private readonly sessionManager: ISessionManager,
    private readonly bindingStore: BindingStore,
    private readonly commands: Commands,
    private readonly log: MessagingLogger = NOOP_LOGGER,
    deps: RouterDeps = { getWorkspaceConfig: () => ({ enabled: false, platforms: {} }) },
  ) {
    this.deps = deps
  }

  async route(adapter: PlatformAdapter, msg: IncomingMessage): Promise<void> {
    // POO-552 (U5): every exit below (reject, unbound, route failure,
    // success) must leave no adapter tmp file behind (易错清单 2) — the
    // whole body rides one try/finally keyed off the message's localPaths.
    try {
      await this.routeInner(adapter, msg)
    } finally {
      await cleanupInboundTmpFiles(msg, this.log)
    }
  }

  private async routeInner(adapter: PlatformAdapter, msg: IncomingMessage): Promise<void> {
    // Threads (Telegram supergroup forum topics) participate in the binding
    // lookup key, so two topics in the same supergroup route to different
    // sessions even though they share `chat.id`.
    const binding = this.bindingStore.findByChannel(msg.platform, msg.channelId, msg.threadId)

    if (binding) {
      const verdict = evaluateBindingAccess({
        msg,
        workspaceConfig: this.deps.getWorkspaceConfig(),
        binding,
      })
      if (!verdict.allow) {
        await this.handleReject(adapter, msg, verdict.reason, {
          bindingId: binding.id,
          sessionId: binding.sessionId,
        })
        return
      }

      try {
        // POO-552 (U6): the gateway keeps the per-session inbound recency
        // send_chat_file's target selection reads.
        this.deps.onRoutedInbound?.({ sessionId: binding.sessionId, msg })
        const sendLine: AttachmentSendLine = async (text) => {
          if (this.deps.sendNotice) {
            await this.deps.sendNotice({ adapter, msg, sessionId: binding.sessionId, text })
            return
          }
          await adapter.sendText(
            msg.channelId,
            text,
            msg.threadId !== undefined ? { threadId: msg.threadId } : {},
          )
        }
        // POO-552 (U5): ingest into the session store first (path-based
        // flow); ingest failure falls back to the legacy inline read inside
        // the pipeline.
        const materialized = await materializeIncomingAttachments({
          sessionManager: this.sessionManager,
          sessionId: binding.sessionId,
          msg,
          log: this.log,
          sendLine,
        })
        this.log.info('routing inbound chat message to session', {
          event: 'message_routed',
          platform: msg.platform,
          channelId: msg.channelId,
          threadId: msg.threadId,
          sessionId: binding.sessionId,
          bindingId: binding.id,
          attachmentCount: materialized.fileAttachments?.length ?? 0,
          storedAttachmentCount: materialized.storedAttachments?.length ?? 0,
        })
        await this.sessionManager.sendMessage(
          binding.sessionId,
          msg.text,
          materialized.fileAttachments,
          materialized.storedAttachments, // storedAttachments (ingest successes)
          {
            invocationSource: 'messaging', // messaging turns never ask structured questions
            // POO-565 review P1-1: the legacy binding route MUST carry the same
            // planReviewCapable marker as the gateway's managed-platform path —
            // without it every routed turn binds review-capable=false and a
            // Telegram/Lark plan submission degrades to unattended (D17/Q19
            // regression: the turn keeps running while the approval card hangs).
            planReviewCapable: msg.platform === 'telegram' || msg.platform === 'lark',
          },
        )
        // POO-552 (U5/D1): the archive leg starts AFTER the reply path
        // resolved (易错清单 8) and runs detached — never awaited here.
        if (materialized.storedAttachments?.length) {
          startBackgroundArchive({
            sessionManager: this.sessionManager,
            sessionId: binding.sessionId,
            platform: msg.platform,
            storedAttachments: materialized.storedAttachments,
            log: this.log,
            sendLine,
          })
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : 'Unknown error'
        this.log.error('failed to route inbound chat message', {
          event: 'message_route_failed',
          platform: msg.platform,
          channelId: msg.channelId,
          threadId: msg.threadId,
          sessionId: binding.sessionId,
          bindingId: binding.id,
          error: err,
        })
        await adapter.sendText(
          msg.channelId,
          `Failed to send message to session: ${errorMsg}`,
          { threadId: msg.threadId },
        )
      }
      return
    }

    this.log.info('routing inbound chat message to command handler', {
      event: 'message_unbound',
      platform: msg.platform,
      channelId: msg.channelId,
      threadId: msg.threadId,
      messageId: msg.messageId,
    })
    await this.commands.handle(adapter, msg)
  }

  /**
   * Common reject path for both bound (this file) and pre-binding (Commands)
   * gating. Delegates to the shared `executeRejection` so text and button
   * paths behave identically.
   */
  async handleReject(
    adapter: PlatformAdapter,
    msg: IncomingMessage,
    reason: AccessRejectReason,
    extra?: { bindingId?: string; sessionId?: string },
  ): Promise<void> {
    await executeRejection(
      adapter,
      msg,
      reason,
      {
        recentRejectReplies: this.recentRejectReplies,
        ...(this.deps.pendingStore ? { pendingStore: this.deps.pendingStore } : {}),
      },
      this.log,
      extra,
    )
  }

  /**
   * POO-552 (U5): attachment materialization moved to
   * `attachment-pipeline.ts` (shared with the managed-platform path); the
   * legacy inline shape below stays exported for callers that only need
   * the pure FileAttachment projection (no ingest, no receipts).
   */
}

/**
 * The LEGACY inline projection shared with the gateway's managed-platform
 * routing path (POO-513 U4): adapter-emitted `IncomingAttachment[]` → the
 * session's `FileAttachment[]` via `readFileAttachment()` (image→base64 /
 * pdf→base64 / text→utf-8). Attachments without a `localPath`, or whose
 * file can't be read, are silently skipped — the upstream adapter already
 * logged/notified on download failure, so re-surfacing here would double up.
 *
 * The pipeline (`materializeIncomingAttachments`) uses this as its fallback
 * and as the whole story when the host has no ingest seam.
 */
export function resolveIncomingAttachments(msg: IncomingMessage): FileAttachment[] | undefined {
  if (!msg.attachments?.length) return undefined
  const built: FileAttachment[] = []
  for (const a of msg.attachments) {
    if (!a.localPath) continue
    const att = readFileAttachment(a.localPath) as FileAttachment | null
    if (!att) continue
    if (a.fileName) att.name = a.fileName
    built.push(att)
  }
  return built.length > 0 ? built : undefined
}
