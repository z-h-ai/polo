import { readFile, writeFile, stat } from 'fs/promises'
import { dirname, join, resolve } from 'path'
import { RPC_CHANNELS, type FileAttachment, type SendMessageOptions, type SessionEvent } from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '@polo-ai/core/types'
import { getWorkspaceByNameOrId } from '@polo-ai/shared/config'
import { perf } from '@polo-ai/shared/utils'
import { isValidThinkingLevel, THINKING_LEVEL_IDS } from '@polo-ai/shared/agent/thinking-levels'

const VALID_THINKING_LEVELS_LIST = THINKING_LEVEL_IDS.map(id => `'${id}'`).join(', ')
import { pushTyped, type RpcServer, type RequestContext } from '@polo-ai/server-core/transport'
// POO-254: type-only — the runtime import of the services module stays
// dynamic inside the SEARCH_CONTENT handler.
import type { SessionSearchResult } from '@polo-ai/server-core/services'
import { readBillingErrorClassification } from '../../runtime/assistant-billing'
import type { HandlerDeps, SessionFileWatcher } from '../handler-deps'
import { setTransferableHandler } from './transfer'
import { bindClientActiveSession, unbindClientActiveSession } from './client-active-session'
import { resolveSessionProjectContext } from '../../project-context/service'
import {
  getRuntimeActiveProductSpace,
  getRuntimeActiveProductSpaceScope,
  getRuntimeFenceGeneration,
  isRuntimeOfflineReadOnly,
  unregisterProductSpaceExecution,
} from '../../runtime/product-space-executions'
import {
  captureCompleteTrustedSessionScope,
  captureCompleteTrustedSessionScopeToken,
  captureTrustedScopeToken,
  captureTrustedSessionScope,
  getAccountTransitionEpoch,
  getSyncTrustedProductSpaceAccountId,
  getTrustedAccountGeneration,
  isAccountTransitionInProgress,
  isTrustedSessionScopeTokenCurrent,
  trustedScopeMatchesSessionRecord,
  type TrustedSessionScopeToken,
} from './trusted-product-space-account'

/**
 * The offline read-only view keeps only the RPCs needed to read saved
 * history. Every Session write entry — create, import (direct or committed
 * through chunked transfer), permission/credential responses and mutating
 * commands — must refuse while the offline view is active so no data enters
 * the runtime without a fresh online membership validation.
 */
function assertOnlineBusinessSurface(): void {
  if (isRuntimeOfflineReadOnly()) {
    throw new Error('OFFLINE_READ_ONLY')
  }
}

interface ClientSessionWatchState {
  watcher: SessionFileWatcher
  sessionId: string
  debounceTimer: ReturnType<typeof setTimeout> | null
}

// Per-client session file watcher state (supports concurrent windows/clients safely)
const clientSessionWatches = new Map<string, ClientSessionWatchState>()

const SESSION_GET_LOG_ID_LIMIT = 25

function summarizeIds(ids: Iterable<string>, limit = SESSION_GET_LOG_ID_LIMIT) {
  const all = Array.from(ids)
  return {
    count: all.length,
    ids: all.slice(0, limit),
    truncated: all.length > limit,
  }
}

/**
 * Stable business-RPC error for an uncommitted (null) runtime fence.
 */
export const PRODUCT_SPACE_CONTEXT_REQUIRED = 'PRODUCT_SPACE_CONTEXT_REQUIRED'

/**
 * Space AND account fence (R32-2), completed with the caller's Main-owned
 * Workspace binding (R33-1) and made FAIL-CLOSED on an unresolvable caller
 * Workspace (R34-1). A session is inside the active scope only when ALL of
 * the following hold against ONE trusted immutable scope:
 * - the caller's Workspace is resolvable from Main-owned state (RPC context
 *   or window registry) — a boundary that cannot attribute its caller never
 *   operates;
 * - the committed ProductSpace matches the runtime fence,
 * - the immutable account binding matches the current trusted account
 *   (space-bound legacy records without an accountId are quarantined —
 *   fail-closed, never silently adopted by the next signed-in account),
 * - the target session belongs to that same caller Workspace.
 */
function sessionInsideActiveSpace(
  sessionManager: HandlerDeps['sessionManager'],
  sessionId: string,
  callerWorkspaceId?: string | null,
): boolean {
  // R37-3: ONE atomic complete Main-owned scope capture — the runtime fence
  // account must equal the trusted mirror, the transition epoch must be
  // stable and settled, and the record is compared only against that
  // immutable account/ProductSpace/caller-Workspace tuple. Split
  // fence/mirror states can never authorize a boundary.
  const scope = captureCompleteTrustedSessionScope(callerWorkspaceId)
  if (!scope) return false
  const session = sessionManager
    .getSessions()
    .find(candidate => candidate.id === sessionId)
  if (!session) return false
  return trustedScopeMatchesSessionRecord(session, scope)
}

/**
 * The ONE shared Main-owned authorization predicate for every session
 * boundary (list/read/write/send/watch/command/branch/import). Everything
 * ID-addressed funnels through here — there is no second path that could
 * forget a dimension. POO-332: exported for the chatTransfer control
 * channels, which must answer the SAME session-scope question.
 */
export function sessionOutsideActiveScope(
  sessionManager: HandlerDeps['sessionManager'],
  sessionId: string,
  callerWorkspaceId?: string | null,
): boolean {
  return !sessionInsideActiveSpace(sessionManager, sessionId, callerWorkspaceId)
}

function assertSessionScopeAllowed(
  sessionManager: HandlerDeps['sessionManager'],
  sessionId: string,
  callerWorkspaceId?: string | null,
): void {
  if (sessionOutsideActiveScope(sessionManager, sessionId, callerWorkspaceId)) {
    throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
  }
}

/**
 * R38-3: post-await CAS for awaited session boundaries. The token is
 * captured at RPC entry; after every await and immediately before
 * disclosing data or committing a mutation, the identical transition
 * epoch/account generation/fence generation/scope must still be current.
 * Missing token or drift throws fail-closed.
 */
function assertSessionScopeTokenCurrent(token: TrustedSessionScopeToken | null | undefined): void {
  if (!token || !isTrustedSessionScopeTokenCurrent(token)) {
    throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
  }
}

// R34-1: the scope capture is THE shared atomic helper (see
// trusted-product-space-account) — the handler layer and SessionManager no
// longer keep divergent copies.

function sessionWorkspaceDistribution(sessions: Array<{ workspaceId?: string }>): Record<string, number> {
  const distribution: Record<string, number> = {}
  for (const session of sessions) {
    const key = session.workspaceId || '(missing)'
    distribution[key] = (distribution[key] ?? 0) + 1
  }
  return distribution
}

/**
 * POO-498 S1-a (spec §4, 12-24 拍板): a PROJECT automation run session
 * (`triggeredBy.automationRunId`) never appears in the session LIST RPC —
 * the run lives in 运行记录, not 「所有会话」. By-id reads
 * (sessions:getMessages, the「去看」path) are unaffected. Legacy workspace
 * automation sessions (no automationRunId) stay listed exactly as before.
 * Pure so the list contract is unit-testable without an RPC server.
 */
export function isSessionListable(session: { triggeredBy?: { automationRunId?: string }; hidden?: boolean }): boolean {
  return !session.triggeredBy?.automationRunId
}

/**
 * Clean up session file watcher for a client.
 * Called from main process disconnect hooks to prevent watcher leaks.
 */
export function cleanupSessionFileWatchForClient(clientId: string): void {
  const state = clientSessionWatches.get(clientId)
  if (!state) return

  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer)
    state.debounceTimer = null
  }

  state.watcher.close()
  clientSessionWatches.delete(clientId)
}

// Recursive directory scanner for session files
// Filters out internal files (session.jsonl) and hidden files (. prefix)
// Returns only non-empty directories
async function scanSessionDirectory(dirPath: string): Promise<import('@polo-ai/shared/protocol').SessionFile[]> {
  const { readdir, stat } = await import('fs/promises')
  const entries = await readdir(dirPath, { withFileTypes: true })
  const files: import('@polo-ai/shared/protocol').SessionFile[] = []

  for (const entry of entries) {
    // Skip internal and hidden files
    if (entry.name === 'session.jsonl' || entry.name.startsWith('.')) continue

    const fullPath = join(dirPath, entry.name)

    if (entry.isDirectory()) {
      // Recursively scan subdirectory
      const children = await scanSessionDirectory(fullPath)
      // Only include non-empty directories
      if (children.length > 0) {
        files.push({
          name: entry.name,
          path: fullPath,
          type: 'directory',
          children,
        })
      }
    } else {
      const stats = await stat(fullPath)
      files.push({
        name: entry.name,
        path: fullPath,
        type: 'file',
        size: stats.size,
      })
    }
  }

  // Sort: directories first, then alphabetically
  return files.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.sessions.GET,
  RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY,
  RPC_CHANNELS.sessions.MARK_ALL_READ,
  // POO-467: bell panel aggregate + seen-ledger write + push channel.
  RPC_CHANNELS.sessions.GET_NOTIFICATION_CENTER,
  RPC_CHANNELS.sessions.MARK_NOTIFICATIONS_SEEN,
  RPC_CHANNELS.sessions.CREATE,
  // POO-438: best-effort prewarm of the managed-desktop assistant subprocess.
  RPC_CHANNELS.sessions.PREWARM_AGENT,
  RPC_CHANNELS.sessions.CREATE_EDIT_POPOVER_SESSION,
  RPC_CHANNELS.sessions.DELETE,
  RPC_CHANNELS.sessions.GET_MESSAGES,
  RPC_CHANNELS.sessions.SEND_MESSAGE,
  RPC_CHANNELS.sessions.CANCEL,
  RPC_CHANNELS.sessions.BROWSER_CONTROL,
  RPC_CHANNELS.sessions.KILL_SHELL,
  RPC_CHANNELS.tasks.GET_OUTPUT,
  RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION,
  RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL,
  RPC_CHANNELS.sessions.RESPOND_TO_QUESTION,
  RPC_CHANNELS.sessions.GET_EDIT_POPOVER_PENDING_QUESTION,
  RPC_CHANNELS.sessions.COMMAND,
  RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION,
  RPC_CHANNELS.sessions.GET_PERMISSION_MODE_STATE,
  RPC_CHANNELS.sessions.GET_GOAL_PROJECTION,
  // POO-481 U4: read-only plan projection hydration pull — declared here
  // alongside the goal pull per the POO-134 precedent; the handler registers
  // below next to GET_GOAL_PROJECTION.
  RPC_CHANNELS.sessions.GET_PLAN_PROJECTION,
  RPC_CHANNELS.sessions.SEARCH_CONTENT,
  RPC_CHANNELS.sessions.GET_FILES,
  RPC_CHANNELS.sessions.GET_NOTES,
  RPC_CHANNELS.sessions.SET_NOTES,
  RPC_CHANNELS.sessions.WATCH_FILES,
  RPC_CHANNELS.sessions.UNWATCH_FILES,
  RPC_CHANNELS.sessions.EXPORT,
  RPC_CHANNELS.sessions.IMPORT,
  RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER,
  RPC_CHANNELS.sessions.IMPORT_REMOTE_TRANSFER,
] as const

export function registerSessionsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const { sessionManager, platform } = deps
  const log = platform.logger

  /**
   * R33-1: the caller's Workspace comes from Main-owned state only — the
   * RPC context or the window registry — never from renderer assertions.
   * `null`/`undefined` means "cannot bind" (no window, no context): the
   * account/space dimensions still apply, the Workspace dimension simply
   * cannot narrow them.
   */
  const resolveCallerWorkspaceId = (
    ctx: { workspaceId?: string | null; webContentsId?: number | null },
  ): string | null | undefined => {
    if (ctx.workspaceId) return ctx.workspaceId
    if (ctx.webContentsId == null) return undefined
    return deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
  }

  // Get all sessions for the calling window's workspace
  // Waits for initialization to complete so sessions are never returned empty during startup
  server.handle(RPC_CHANNELS.sessions.GET, async (ctx) => {
    const end = perf.start('rpc.getSessions')
    const windowWorkspaceId = ctx.webContentsId != null
      ? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId)
      : undefined
    const workspaceId = ctx.workspaceId ?? windowWorkspaceId
    // R34-1: the list is Workspace-scoped — a caller whose Workspace cannot
    // be resolved from Main-owned state is attributed to nothing and fails
    // closed with an empty list.
    if (!workspaceId) {
      end()
      return []
    }
    // R39-3: the scope token is captured BEFORE the first relevant await
    // (waitForInit) so an in-flight account transition can never be
    // papered over by a freshly captured replacement-scope token.
    const scopeToken = captureCompleteTrustedSessionScopeToken(workspaceId)
    try {
      await sessionManager.waitForInit()
    } catch (error) {
      log.error('GET_SESSIONS continuing after initialization failure:', error)
    }
    // R39-3: post-await CAS — the entry token, revalidated before disclosure.
    if (!scopeToken || !isTrustedSessionScopeTokenCurrent(scopeToken)) {
      end()
      return []
    }
    const allSessions = sessionManager.getSessions(workspaceId ?? undefined)
    // Fail closed: R37-3 — the list filter is bound to ONE atomic complete
    // Main-owned scope capture (fence account == trusted mirror, stable
    // settled epoch, caller Workspace). Split fence/mirror states surface
    // nothing. POO-498 S1-a: automation run sessions never ride the list.
    const listScope = captureCompleteTrustedSessionScope(workspaceId)
    let sessions = listScope
      ? allSessions
        .filter(session => trustedScopeMatchesSessionRecord(session, listScope))
        .filter(isSessionListable)
      : []
    // R38-3: post-await CAS before disclosure.
    if (!scopeToken || !isTrustedSessionScopeTokenCurrent(scopeToken)) {
      sessions = []
    }
    end()

    log.info('[sessions:get] result', {
      ctxWorkspaceId: ctx.workspaceId,
      webContentsId: ctx.webContentsId,
      windowWorkspaceId,
      resolvedWorkspaceId: workspaceId,
      returnedCount: sessions.length,
      returnedWorkspaceIds: sessionWorkspaceDistribution(sessions),
      returnedIds: summarizeIds(sessions.map(s => s.id)),
    })

    return sessions
  })

  // Get unread summary across all workspaces. R33-1: the aggregate is
  // account-aware — only sessions inside the complete trusted scope are
  // counted, and a replaced account never sees its predecessor's unread
  // state.
  server.handle(RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY, async () => {
    // R39-3: the scope token is captured BEFORE the waitForInit await.
    const summaryScopeToken = captureTrustedScopeToken()
    try {
      await sessionManager.waitForInit()
    } catch (error) {
      log.error('GET_UNREAD_SUMMARY continuing after initialization failure:', error)
    }
    // R39-3: post-await CAS — a transition begun during the init await
    // discloses nothing instead of adopting a replacement scope.
    if (
      !summaryScopeToken
      || isAccountTransitionInProgress()
      || getAccountTransitionEpoch() !== summaryScopeToken.transitionEpoch
      || getTrustedAccountGeneration() !== summaryScopeToken.accountGeneration
      || getRuntimeFenceGeneration() !== summaryScopeToken.fenceGeneration
      || !getRuntimeActiveProductSpaceScope()
    ) {
      return { totalUnreadSessions: 0, byWorkspace: {}, hasUnreadByWorkspace: {} }
    }
    return sessionManager.getUnreadSummary({
      accountId: summaryScopeToken.accountId,
      productSpaceId: summaryScopeToken.productSpaceId,
    })
  })

  // POO-467: the bell panel aggregate — needs / fresh / seen / running for
  // the complete trusted scope. Same scope CAS discipline as the unread
  // summary: an in-flight account transition discloses nothing.
  server.handle(RPC_CHANNELS.sessions.GET_NOTIFICATION_CENTER, async () => {
    const ncScopeToken = captureTrustedScopeToken()
    try {
      await sessionManager.waitForInit()
    } catch (error) {
      log.error('GET_NOTIFICATION_CENTER continuing after initialization failure:', error)
    }
    if (
      !ncScopeToken
      || isAccountTransitionInProgress()
      || getAccountTransitionEpoch() !== ncScopeToken.transitionEpoch
      || getTrustedAccountGeneration() !== ncScopeToken.accountGeneration
      || getRuntimeFenceGeneration() !== ncScopeToken.fenceGeneration
      || !getRuntimeActiveProductSpaceScope()
    ) {
      return { needs: [], fresh: [], seen: [], runningCount: 0 }
    }
    return sessionManager.getNotificationCenter({
      accountId: ncScopeToken.accountId,
      productSpaceId: ncScopeToken.productSpaceId,
    })
  })

  // POO-467: mark sessions seen (panel eye rule / row click / 全部已读).
  // POO-467 (m6 review): bound to the ACCOUNT+SPACE aggregate scope — the
  // SAME fence the bell aggregate reads. The panel is all-workspace (one bell
  // counts every project), so a workspace-narrowed write left rows from
  // another window's workspace visible but unmarkable (可见但标不掉).
  server.handle(RPC_CHANNELS.sessions.MARK_NOTIFICATIONS_SEEN, async (
    ctx,
    sessionIds: string[],
  ) => {
    if (!Array.isArray(sessionIds)) return { marked: [] }
    const seenScopeToken = captureTrustedScopeToken()
    if (
      !seenScopeToken
      || isAccountTransitionInProgress()
      || getAccountTransitionEpoch() !== seenScopeToken.transitionEpoch
      || getTrustedAccountGeneration() !== seenScopeToken.accountGeneration
      || getRuntimeFenceGeneration() !== seenScopeToken.fenceGeneration
      || !getRuntimeActiveProductSpaceScope()
    ) {
      return { marked: [] }
    }
    return sessionManager.markNotificationsSeen(sessionIds, seenScopeToken)
  })

  server.handle(RPC_CHANNELS.sessions.MARK_ALL_READ, async (ctx, workspaceId: string, options?: { projectId?: string }) => {
    // R33-1/R35-1: the aggregate mutation is bound to the COMPLETE trusted
    // scope — account AND committed space AND the caller's Main-owned
    // Workspace. A renderer-supplied workspaceId alone can never widen the
    // mutation: without a resolvable caller Workspace, or when the selected
    // id disagrees with it, nothing is marked (fail closed).
    const scopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!scopeToken || scopeToken.workspaceId !== workspaceId) {
      return
    }
    // R38-3: post-await CAS before the aggregate mutation.
    assertSessionScopeTokenCurrent(scopeToken)
    // POO-205 C9 (R12): the optional `{ projectId }` narrows the sweep to one
    // project (the mark-all-read inside a project tab); omitted = workspace-wide.
    return sessionManager.markAllSessionsRead(workspaceId, scopeToken, options)
  })

  // Get a single session with messages (for lazy loading)
  server.handle(RPC_CHANNELS.sessions.GET_MESSAGES, async (ctx, sessionId: string) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return null
    // R38-3: capture the scope token BEFORE the awaited read and CAS it
    // before disclosure — an account transition beginning mid-read returns
    // null instead of account A data.
    const scopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!scopeToken) return null
    const end = perf.start('rpc.getSessionMessages')
    const session = await sessionManager.getSession(sessionId)
    end()
    if (!isTrustedSessionScopeTokenCurrent(scopeToken)) return null
    return session
  })

  // Create a new session
  server.handle(RPC_CHANNELS.sessions.CREATE, async (ctx, workspaceId: string, options?: import('@polo-ai/shared/protocol').CreateSessionOptions) => {
    // R34-1: the destination Workspace is the CALLER's Main-owned Workspace,
    // never a renderer-selected id. A caller whose Workspace cannot be
    // resolved — or that asks for a different destination than its own —
    // fails closed before any record is created.
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    if (!callerWorkspaceId || callerWorkspaceId !== workspaceId) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    // A session may only be created inside the committed active ProductSpace;
    // a null fence means the business surface is not ready, and the offline
    // read-only view starts no new sessions.
    if (!getRuntimeActiveProductSpace()) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    assertOnlineBusinessSurface()
    const end = perf.start('rpc.createSession', { workspaceId })
    const session = await sessionManager.createSession(workspaceId, options)
    end()
    // R30: no unchecked best-effort pre-registration here — the first
    // sendMessage registers the session's execution through the checked
    // reservation protocol (gate capture + switch-lock critical section +
    // atomic transition to processing), so no inactive stale record can be
    // left behind by a path that bypasses that protocol.
    return session
  })

  // POO-438: prewarm ONE managed-desktop assistant subprocess for this
  // server's own sessions. Deliberately NO scope fences — the warm child is
  // not business data (no payload in, no data out), it binds no session, and
  // adoption is fingerprint-gated per send; a stale caller must not be able
  // to break it, and it must not break the caller either. The workspace is
  // the CALLER's Main-owned binding (resolveCallerWorkspaceId — Main-side
  // trusted state, never a renderer-supplied value): the warm child's cwd /
  // POLO_AI_WORKSPACE_PATH must be the project directory this page belongs
  // to, or its sessions could never adopt the child. Best-effort: any
  // failure is swallowed (logged) and the next send spawns cold.
  server.handle(RPC_CHANNELS.sessions.PREWARM_AGENT, async (ctx) => {
    try {
      sessionManager.prewarmManagedDesktopAssistant(resolveCallerWorkspaceId(ctx))
    } catch (error) {
      log.warn(`assistant subprocess prewarm failed (continuing): ${error instanceof Error ? error.message : error}`)
    }
  })

  // Dedicated, trusted creation path for the renderer Edit Popover session.
  // The server stamps the 'edit-popover' origin + owner identity here — the
  // generic CREATE above strips any caller-provided value.
  //
  // R40-2: IDENTICAL authorization to the generic CREATE boundary — the
  // destination is the CALLER's Main-owned Workspace (never a
  // renderer-selected id), the committed ProductSpace fence must be live
  // and the offline read-only view starts no privileged hidden sessions.
  // Only after every gate passes may the server-stamped edit-popover origin
  // be granted; SessionManager additionally binds the durable origin stamp
  // to a publication-token CAS so a scope drift mid-creation tears the
  // hidden session down instead of leaving it behind.
  server.handle(RPC_CHANNELS.sessions.CREATE_EDIT_POPOVER_SESSION, async (ctx, workspaceId: string, options: import('@polo-ai/shared/protocol').CreateEditPopoverSessionOptions) => {
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    if (!callerWorkspaceId || callerWorkspaceId !== workspaceId) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    if (!getRuntimeActiveProductSpace()) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    assertOnlineBusinessSurface()
    // R41-2: the trusted scope token is captured ONCE here — BEFORE the
    // awaited creation — and threaded through the whole privileged
    // operation (generic creation + origin stamp), so a scope replaced
    // inside any continuation gap can never re-brand the stamp.
    const scopeToken = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
    assertSessionScopeTokenCurrent(scopeToken)
    const end = perf.start('rpc.createEditPopoverSession', { workspaceId })
    try {
      const session = await sessionManager.createEditPopoverSession(workspaceId, options, scopeToken)
      end()
      return session
    } catch (error) {
      end()
      throw error
    }
  })

  // Delete a session
  server.handle(RPC_CHANNELS.sessions.DELETE, async (ctx, sessionId: string) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // R38-3: post-authorization CAS before destructive cleanup.
    const scopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(scopeToken)
    unregisterProductSpaceExecution(sessionId)
    const result = await sessionManager.deleteSession(sessionId)
    // A stale client binding would make every session-scoped read (skills
    // workbench, canonical skill files) fail with workspace_context_mismatch
    // until restart, so drop the binding once its session is gone.
    unbindClientActiveSession(ctx.clientId, sessionId)
    return result
  })

  // Send a message to a session (with optional file attachments).
  //
  // Behavior:
  //   - Awaits until the user message is persisted to disk, then returns
  //     `{ accepted: true, messageId }`. This guarantees the message survives
  //     a mid-stream crash (#616).
  //   - The actual model-streaming work continues in the background; results
  //     flow back via SESSION_EVENT as before.
  //   - Pre-persist errors (session not found, etc.) reject the RPC so the
  //     caller can show a synchronous error.
  //   - Post-persist errors (model API failures, etc.) are routed via the
  //     event stream as today.
  // attachments: FileAttachment[] for Claude (has content), storedAttachments: StoredAttachment[] for persistence (has thumbnailBase64)
  server.handle(RPC_CHANNELS.sessions.SEND_MESSAGE, async (ctx, sessionId: string, message: string, attachments?: FileAttachment[], storedAttachments?: StoredAttachment[], options?: SendMessageOptions) => {
    // Capture the caller's clientId for error routing
    const callerClientId = ctx.clientId

    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // The offline read-only view shows saved history but starts no executions.
    if (isRuntimeOfflineReadOnly()) {
      throw new Error('OFFLINE_READ_ONLY')
    }
    // R38-3: post-authorization CAS before dispatching the send — the send
    // itself registers through the checked reservation protocol (whose own
    // start gate revalidates inside the switch lock), so this boundary never
    // dispatches work for a stale scope.
    const sendScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(sendScopeToken)

    // R30: the redundant SEND pre-registration was removed — sendMessage
    // itself registers through the checked reservation protocol before any
    // bootstrap work, so this path can no longer leave an unchecked record.

    // POO-196: resolve the session's project context the bounded way —
    // the bounded project header for project sessions and the authoritative
    // resolution of the composer's @ references. Client-supplied
    // `projectAssetRefs`/`projectModelContext` are ALWAYS dropped: only the
    // server-resolved snapshot (each reference carrying its outcome) may be
    // persisted, and the injected block is server-computed.
    const resolvedProject = await resolveSessionProjectContext(
      deps,
      sessionId,
      options?.projectAssetRefs,
      resolveCallerWorkspaceId(ctx),
      sendScopeToken,
    )
    const projectAssetRefs = resolvedProject?.references
    // Post-authorization CAS after the awaited project resolution.
    assertSessionScopeTokenCurrent(sendScopeToken)
    // Client-supplied `projectAssetRefs`/`projectModelContext` are ALWAYS
    // dropped: only the server-computed snapshot may reach the persisted
    // message, and the injected block is server-computed. (Legacy KB fields a
    // stale renderer may still send — kbCollectionIds/kbReferences/
    // kbModelContext — are simply no longer read anywhere downstream; the
    // plain spread carries them as inert extra keys.)
    //
    // POO-668 C1 (patch 13): the client-supplied `pairedCaller` is dropped
    // the same way — the pairing fact is HOST-STAMPED from the transport
    // identity (ctx.caller), never accepted from the wire. CLI-class callers
    // (legacy-cli / paired) are additionally clamped: their turn source is
    // ALWAYS 'headless' regardless of what the client self-reported (r2
    // patch 02(a) widened the r1 desktop-clamp to any reported value), and
    // pairedCaller distinguishes the two. renderer/browser/remote/missing
    // callers are not stamped (今日行为不钳制; WebUI forms unaffected —
    // AC-C1-7). 二轮审查 P1-2：配对身份 pairedPairId 同一纪律——线上自带
    // 的一律剥离，`paired` 调用方由服务端从 ctx.caller.pairId 盖章（总闸
    // 逐次复核配对状态与总开关的事实来源）。
    const { projectAssetRefs: _clientProjectAssetRefs, projectModelContext: _clientProjectModelContext, pairedCaller: _clientPairedCaller, pairedPairId: _clientPairedPairId, ...trustedOptions } = options ?? {}
    const callerStamp: Pick<SendMessageOptions, 'invocationSource' | 'pairedCaller' | 'pairedPairId'> | {} =
      ctx.caller?.kind === 'paired'
        ? { invocationSource: 'headless' as const, pairedCaller: true, pairedPairId: ctx.caller.pairId }
        : ctx.caller?.kind === 'legacy-cli'
          ? { invocationSource: 'headless' as const, pairedCaller: false }
          : {}
    const sendOptions: SendMessageOptions = {
      ...trustedOptions,
      ...callerStamp,
      ...(projectAssetRefs && projectAssetRefs.length > 0 ? { projectAssetRefs } : {}),
      ...(resolvedProject?.modelContext ? { projectModelContext: resolvedProject.modelContext } : {}),
    }

    return await new Promise<{ accepted: true; messageId: string }>((resolve, reject) => {
      let acked = false
      const onAck = (messageId: string) => {
        if (!acked) {
          acked = true
          resolve({ accepted: true, messageId })
        }
      }

      sessionManager
        .sendMessage(sessionId, message, attachments, storedAttachments, sendOptions, undefined, undefined, onAck, { callerClientId })
        .then(async () => {
          if (acked) return
          // SILENT DELETE CONVERGENCE: sendMessage returns without an ack
          // when the send raced a deletion and converged before persisting
          // anything. That is an expected cancellation, not an invariant
          // violation — settle the RPC normally (the session_deleted event
          // informs the UI); only a genuine ack-contract violation errors.
          const sessionGone = !(await sessionManager.getSession(sessionId).catch(() => null))
          if (sessionGone) {
            acked = true
            resolve({ accepted: true, messageId: '' })
            return
          }
          // sendMessage finished without firing onAck — should not happen in
          // practice (every code path that creates a user message acks).
          // Treat as a defensive failure rather than silently dropping.
          acked = true
          reject(new Error('sendMessage completed without persisting a user message'))
        })
        .catch(err => {
          log.error('Error in sendMessage:', err)
          if (!acked) {
            // Pre-persist error — surface synchronously to the caller.
            acked = true
            reject(err)
            return
          }
          // Post-persist error — route via the event stream as today.
          // POO-177: the message text alone loses the failure's structured
          // billing class (an Admin admission rejection carries errorCode +
          // HTTP status on the error object, which the string drops). The
          // optional classification rides the SAME event so the renderer can
          // drive the identical chat-access latch a pre-persist rejection
          // already does. Absent for every non-billing failure.
          const billingClassification = readBillingErrorClassification(err)
          pushTyped(server, RPC_CHANNELS.sessions.EVENT, { to: 'client', clientId: callerClientId }, {
            type: 'error',
            sessionId,
            error: err instanceof Error ? err.message : 'Unknown error',
            ...(billingClassification ? { billingClassification } : {})
          } as SessionEvent)
          pushTyped(server, RPC_CHANNELS.sessions.EVENT, { to: 'client', clientId: callerClientId }, {
            type: 'complete',
            sessionId
          } as SessionEvent)
        })
    })
  })

  // Cancel processing
  server.handle(RPC_CHANNELS.sessions.CANCEL, async (ctx, sessionId: string, silent?: boolean) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // R38-3: post-authorization CAS before the mutation.
    const cancelScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(cancelScopeToken)
    return sessionManager.cancelProcessing(sessionId, silent)
  })

  // POO-265 U3a (decision E): user take-over / stop / hand-back of the
  // assistant's browser use for the session's current turn. SAME boundary as
  // CANCEL — session scope (ownership AND existence: an unknown or
  // out-of-workspace session id is refused with the identical error) plus the
  // post-authorization trusted-scope CAS. The desktop sets the mode; the
  // renderer (U4a) and the desktop main (U3b) call this.
  server.handle(RPC_CHANNELS.sessions.BROWSER_CONTROL, async (
    ctx,
    sessionId: string,
    mode: import('@polo-ai/shared/agent/browser-tools').AgentBrowserControlMode,
  ) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    const controlScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(controlScopeToken)
    return sessionManager.setBrowserControl(sessionId, mode)
  })

  // Kill background shell
  server.handle(RPC_CHANNELS.sessions.KILL_SHELL, async (ctx, sessionId: string, shellId: string) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // R38-3: post-authorization CAS before the mutation.
    const killScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(killScopeToken)
    return sessionManager.killShell(sessionId, shellId)
  })

  // Get background task output
  server.handle(RPC_CHANNELS.tasks.GET_OUTPUT, async (ctx, taskId: string) => {
    // R35-1: the output belongs to its OWNER session — the complete trusted
    // caller scope (account AND committed space AND caller Workspace) must
    // resolve before the owner session is even looked up, and the owner is
    // re-checked against that scope inside SessionManager. Missing caller
    // binding discloses nothing.
    const scopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    const scope = scopeToken
      ? { accountId: scopeToken.accountId, productSpaceId: scopeToken.productSpaceId, workspaceId: scopeToken.workspaceId }
      : null
    if (!scope || !scopeToken) {
      return null
    }
    try {
      const output = await sessionManager.getTaskOutput(taskId, scope)
      // R38-3: post-await CAS before disclosure — a transition begun during
      // the awaited read discloses nothing.
      if (!isTrustedSessionScopeTokenCurrent(scopeToken)) {
        return null
      }
      return output
    } catch (err) {
      log.error('Failed to get task output:', err)
      throw err
    }
  })

  // Respond to a permission request (bash command approval)
  // Returns true if the response was delivered, false if agent/session is gone
  server.handle(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION, async (ctx, sessionId: string, requestId: string, allowed: boolean, alwaysAllow: boolean, options?: import("@polo-ai/shared/protocol").PermissionResponseOptions) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // Responding can resume agent processing: never allowed in the offline
    // read-only view.
    assertOnlineBusinessSurface()
    // R38-3: post-authorization CAS before resuming agent work.
    const respondScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(respondScopeToken)
    return sessionManager.respondToPermission(sessionId, requestId, allowed, alwaysAllow, options)
  })

  // Respond to a credential request (secure auth input)
  // Returns true if the response was delivered, false if agent/session is gone
  server.handle(RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL, async (ctx, sessionId: string, requestId: string, response: import('@polo-ai/shared/protocol').CredentialResponse) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    assertOnlineBusinessSurface()
    // R38-3: post-authorization CAS before delivering the credential.
    const credentialScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(credentialScopeToken)
    return sessionManager.respondToCredential(sessionId, requestId, response)
  })

  // Respond to a pending question (answer or "skip for now").
  // Returns the QuestionResolutionResult contract that drives the UI cleanup.
  //
  // R40-1: the SAME trusted-boundary authorization as every other session
  // write — the caller's Main-owned Workspace must resolve and the target
  // session must live inside the caller's complete trusted scope. The scope
  // token captured at this entry is carried into SessionManager, which
  // revalidates it inside the question-state lock (before the durable
  // answer/cancel commit) and again before the agent resume — a stale
  // renderer holding a pre-switch sessionId can neither persist into nor
  // resume the old ProductSpace.
  server.handle(RPC_CHANNELS.sessions.RESPOND_TO_QUESTION, async (ctx, sessionId: string, resolution: import('@polo-ai/shared/protocol').QuestionResolution) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // Answering resumes agent processing: never allowed in the offline
    // read-only view.
    assertOnlineBusinessSurface()
    const scopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(scopeToken)
    return sessionManager.respondToQuestion(sessionId, resolution, scopeToken)
  })

  // Locate the Edit Popover session that still owns an active pending
  // question for the given workspace + popover owner (hidden session — not
  // reachable through the session list). Exact workspace + owner match only,
  // so concurrent popovers can never adopt each other's session. Lets the
  // popover re-adopt the same hidden session after a
  // reopen, renderer reload, or app restart instead of orphaning the request.
  //
  // R40-3: the lookup Workspace is the CALLER's Main-owned Workspace and the
  // complete trusted scope (account AND committed ProductSpace AND caller
  // Workspace) is captured ONCE here. SessionManager filters BOTH its live
  // sessions and the cold on-disk headers against that scope and revalidates
  // the token after every await — before adopting a hydrated session and
  // before disclosure — so a window bound to ProductSpace A can never
  // disclose or hydrate A's hidden pending question after the switch to B.
  server.handle(RPC_CHANNELS.sessions.GET_EDIT_POPOVER_PENDING_QUESTION, async (ctx, workspaceId: string, popoverOwner: string) => {
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    if (!callerWorkspaceId || callerWorkspaceId !== workspaceId) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    const scopeToken = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
    assertSessionScopeTokenCurrent(scopeToken)
    return sessionManager.getEditPopoverPendingSession(workspaceId, popoverOwner, scopeToken)
  })

  // ==========================================================================
  // Consolidated Command Handlers
  // ==========================================================================

  // POO-668 C1 (r2.1 修正 1): the two plan-continuation commands start agent
  // work whose continuation turn is hardcoded 'desktop' (plan-controller
  // requires a desktop source to emit the plan directive — :17194/:16684/
  // :19750). Only renderer-class callers may trigger them: legacy-cli and
  // paired callers are refused with EXT_ACCESS_CHANNEL_NOT_ALLOWED (an
  // intentional narrowing — CLI never issued these two commands today, 不变
  // 项 3 edge (c)); renderer/browser/remote/missing-caller keeps today's
  // behavior (AC-C1-11/12).
  const assertPlanContinuationCallerAllowed = (ctx: RequestContext): void => {
    const kind = ctx.caller?.kind
    if (kind === 'legacy-cli' || kind === 'paired') {
      throw Object.assign(
        new Error('计划续跑与计划模式裁决仅渲染方可触发（CLI 请在 Polo 界面操作）'),
        { code: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED' },
      )
    }
  }

  // Commands that mutate session data or can trigger agent work are refused
  // in the offline read-only view; only the local history-reading and
  // navigation commands below stay available.
  const OFFLINE_MUTATING_COMMANDS = new Set<import('@polo-ai/shared/protocol').SessionCommand['type']>([
    'flag',
    'unflag',
    'archive',
    'unarchive',
    'rename',
    'setSessionStatus',
    'setPermissionMode',
    'setPlanMode',
    'resolvePlanReview',
    'resolvePlanModeRequest',
    'setThinkingLevel',
    'updateWorkingDirectory',
    'setSources',
    'setLabels',
    'setConnection',
    'shareToViewer',
    'updateShare',
    'revokeShare',
    'refreshTitle',
    'setPendingPlanExecution',
    'markCompactionComplete',
    'markPendingPlanExecutionDispatched',
    'clearPendingPlanExecution',
    'setApprovedPlan',
    'clearApprovedPlan',
    'addAnnotation',
    'removeAnnotation',
    // POO-134: Goal lifecycle commands mutate the session's authoritative Goal
    // record (and resume can start agent work) — never available offline.
    'goalPause',
    'goalResume',
    'goalEnd',
    // POO-481 U4: resuming the plan (task list) can start agent work — the
    // offline read-only view refuses, same as goalResume.
    'planResume',
  ])

    // Session commands - consolidated handler for session operations
    server.handle(RPC_CHANNELS.sessions.COMMAND, async (
      ctx,
      sessionId: string,
      command: import('@polo-ai/shared/protocol').SessionCommand
    ) => {
      // [leak fix] P1-3: clearActiveViewing is allowed through BEFORE the
      // session-scope assertion — the token CAS is safe by construction
      // (scoped to the token's own binding, no session lookup needed) and the
      // session may legitimately have been deleted while its view stayed
      // registered. The workspace-context guard below still applies.
      if (command.type === 'clearActiveViewing') {
        const activeWorkspaceId = ctx.workspaceId
          ?? (
            ctx.webContentsId === null
              ? null
              : deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
          )
        if (!activeWorkspaceId || command.workspaceId !== activeWorkspaceId) {
          throw Object.assign(
            new Error('Active session does not belong to the RPC client workspace'),
            { code: 'workspace_context_mismatch' },
          )
        }
        return sessionManager.clearActiveViewingSession(command.token, command.sessionId, command.workspaceId)
      }
      assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
      // R38-3: post-authorization CAS before any command executes.
      const commandScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
      assertSessionScopeTokenCurrent(commandScopeToken)
      if (OFFLINE_MUTATING_COMMANDS.has(command.type)) {
        assertOnlineBusinessSurface()
      }
      switch (command.type) {
      case 'flag':
        return sessionManager.flagSession(sessionId)
      case 'unflag':
        return sessionManager.unflagSession(sessionId)
      case 'archive':
        return sessionManager.archiveSession(sessionId)
      case 'unarchive':
        return sessionManager.unarchiveSession(sessionId)
      case 'rename':
        return sessionManager.renameSession(sessionId, command.name)
      case 'setSessionStatus':
        return sessionManager.setSessionStatus(sessionId, command.state)
      case 'markRead':
        return sessionManager.markSessionRead(sessionId)
      case 'markUnread':
        return sessionManager.markSessionUnread(sessionId)
      case 'setActiveViewing':
        {
          const activeWorkspaceId = ctx.workspaceId
            ?? (
              ctx.webContentsId === null
                ? null
                : deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
            )
          const session = await sessionManager.getSession(sessionId)
          // R39-3: post-await CAS — revalidate the entry token after the
          // awaited session read and BEFORE any binding or mutation.
          assertSessionScopeTokenCurrent(commandScopeToken)
          if (
            !activeWorkspaceId
            || command.workspaceId !== activeWorkspaceId
            || session?.workspaceId !== activeWorkspaceId
          ) {
            throw Object.assign(
              new Error('Active session does not belong to the RPC client workspace'),
              { code: 'workspace_context_mismatch' },
            )
          }
          // 整合修复二轮 (A: attention requires a focus source): hand the
          // window claim to the registration ONLY when this host actually
          // wires focus — its windowManager recognizes the webContentsId and
          // its focus/blur/closed transitions push sessionManager
          // .setWindowFocused (the Electron main bootstrap). A claim from a
          // host with no focus source (the remote server: windowManager
          // undefined; an unrecognized window id) would never receive a
          // focus push, so the attention layer would read that token as
          // never-watched and every completion would ring as fake unread —
          // such registrations keep the legacy "registered = viewed"
          // semantics instead.
          const attentionWindowId = ctx.webContentsId != null
            && deps.windowManager?.getWindowByWebContentsId(ctx.webContentsId) != null
            ? ctx.webContentsId
            : null
          // Track which session user is actively viewing (shell-owned token
          // registration, for unread state machine + viewing-leave ownership).
          // POO-467 merge note: main's generation/epoch fences were the CAS of
          // its per-workspace single binding; the token model supersedes them —
          // each view's registration carries its own fresh token and the CAS
          // clear resolves per-token, so a stale set cannot resurrect a
          // cleared binding (same-view events are ordered per client).
          // POO-467 整合修复: the caller's webContentsId rides along as the
          // token's OWNING WINDOW — the bell's attention layer (失焦＝不看了)
          // requires it to hold focus; the ownership return chain never reads
          // it.
          const registered = sessionManager.setActiveViewingSession(
            sessionId,
            command.workspaceId,
            command.token,
            attentionWindowId,
          )
          // 整合修复二轮 (C: 墓碑门控 client 绑定): this server-owned client
          // binding is the authority used by session-scoped mutations such as
          // Creator Skill installation. It follows the registration ONLY when
          // the registration took effect — a tombstoned set (a late replay of
          // an already-cleared token arriving through the await window above)
          // bound nothing in the session layer and must not drag the client
          // binding off the successor session either (the exact defect main
          // fixed in 7b9996272 for main's single-binding model).
          if (registered) bindClientActiveSession(ctx.clientId, activeWorkspaceId, sessionId)
          return registered
        }
      case 'setPermissionMode':
        return sessionManager.setSessionPermissionMode(sessionId, command.mode)
      case 'setPlanMode':
        // POO-565: the SHIFT+TAB plan-overlay toggle.
        return sessionManager.setSessionPlanMode(sessionId, command.value)
      case 'resolvePlanReview':
        // POO-565 U4: accept / revise / discard — the single transition owner
        // (plan-review.ts via SessionManager.resolvePlanReview). An empty or
        // missing revise feedback is rejected BEFORE any state changes: the
        // revise exit already marks the old plan superseded and starts a turn,
        // and an empty instruction turn after that would be a half-completed
        // transition with no user-visible content.
        if (command.action === 'revise' && !(typeof command.feedback === 'string' && command.feedback.trim())) {
          throw new Error('Revise feedback must be a non-empty string')
        }
        return sessionManager.resolvePlanReview(
          sessionId,
          command.action === 'revise'
            ? { action: 'revise', planPath: command.planPath, feedback: typeof command.feedback === 'string' ? command.feedback : '' }
            : { action: command.action, planPath: command.planPath },
        )
      case 'resolvePlanModeRequest':
        // POO-668 C1 (r2.1 修正 1): the action-level caller check — the
        // transport's authorizeRequest passes sessions:command (frozen
        // channel), so THIS is where the CLI-class refusal lives.
        assertPlanContinuationCallerAllowed(ctx)
        // POO-565 U8 (Q22): the capsule click — window-open settles in place,
        // window-closed (restart recovery) starts the continuation turn.
        // Review P2-6: the action is validated, not defaulted — an unknown
        // action must be REJECTED, never silently treated as 'execute'
        // (which would start a bare-execution turn from garbage input).
        if (command.action !== 'enter' && command.action !== 'execute') {
          throw new Error(`Invalid plan mode request action: ${String(command.action)}. Valid values: enter, execute`)
        }
        return sessionManager.resolvePlanModeRequest(sessionId, command.requestId, command.action)
      case 'setThinkingLevel':
        // Validate thinking level before passing to session manager
        if (!isValidThinkingLevel(command.level)) {
          throw new Error(`Invalid thinking level: ${command.level}. Valid values: ${VALID_THINKING_LEVELS_LIST}`)
        }
        return sessionManager.setSessionThinkingLevel(sessionId, command.level)
      case 'updateWorkingDirectory':
        return sessionManager.updateWorkingDirectory(sessionId, command.dir)
      case 'setSources':
        return sessionManager.setSessionSources(sessionId, command.sourceSlugs)
      case 'setLabels':
        return sessionManager.setSessionLabels(sessionId, command.labels)
      case 'showInFinder': {
        const sessionPath = sessionManager.getSessionPath(sessionId)
        if (sessionPath) {
          deps.platform.showItemInFolder?.(sessionPath)
        }
        return
      }
      case 'copyPath': {
        // Return the session folder path for copying to clipboard
        const sessionPath = sessionManager.getSessionPath(sessionId)
        return sessionPath ? { success: true, path: sessionPath } : { success: false }
      }
      case 'shareToViewer':
        return sessionManager.shareToViewer(sessionId)
      case 'updateShare':
        return sessionManager.updateShare(sessionId)
      case 'revokeShare':
        return sessionManager.revokeShare(sessionId)
      case 'refreshTitle':
        log.info(`IPC: refreshTitle received for session ${sessionId}`)
        return sessionManager.refreshTitle(sessionId)
      // Connection selection (locked after first message)
      case 'setConnection':
        log.info(`IPC: setConnection received for session ${sessionId}, connection: ${command.connectionSlug}`)
        return sessionManager.setSessionConnection(sessionId, command.connectionSlug)
      // Pending plan execution (Accept & Compact flow)
      case 'setPendingPlanExecution':
        return sessionManager.setPendingPlanExecution(sessionId, command.planPath, command.draftInputSnapshot)
      case 'markCompactionComplete':
        return sessionManager.markCompactionComplete(sessionId)
      case 'markPendingPlanExecutionDispatched':
        return sessionManager.markPendingPlanExecutionDispatched(sessionId)
      case 'clearPendingPlanExecution':
        return sessionManager.clearPendingPlanExecution(sessionId)
      // POO-569 B2: the approved-plan marker (compaction reinjection, D6).
      case 'setApprovedPlan':
        return sessionManager.setApprovedPlan(sessionId, command.planPath)
      case 'clearApprovedPlan':
        return sessionManager.clearApprovedPlan(sessionId)
      case 'addAnnotation':
        return sessionManager.addMessageAnnotation(sessionId, command.messageId, command.annotation)
      case 'removeAnnotation':
        return sessionManager.removeMessageAnnotation(sessionId, command.messageId, command.annotationId)
      case 'updateAnnotation':
        return sessionManager.updateMessageAnnotation(sessionId, command.messageId, command.annotationId, command.patch)
      // POO-134: Goal lifecycle — server-authoritative transitions against the
      // session's persisted Goal record. Every one fails closed on unknown,
      // stale or terminal Goal state instead of resurrecting a Goal.
      case 'goalPause':
        return sessionManager.goalPause(sessionId)
      case 'goalResume':
        // Resuming can start agent work: the offline read-only view refuses.
        assertOnlineBusinessSurface()
        return sessionManager.goalResume(sessionId)
      case 'goalEnd':
        return sessionManager.goalEnd(sessionId)
      // POO-481 U4: explicit plan (task list) resume — server-authoritative
      // like the goal lifecycle; fails closed on missing/terminal plans.
      // POO-668 C1 (r2.1 修正 1): action-level caller check (see the helper).
      case 'planResume':
        assertPlanContinuationCallerAllowed(ctx)
        return sessionManager.planResume(sessionId)
      // POO-467 (A5): `clearActiveViewing` never reaches this switch — the
      // token-CAS early intercept above handles it BEFORE the session-scope
      // assertion (P1-3: the session may legitimately have been deleted while
      // its view stayed registered), which also narrows the command union here.
      // The A5 clear semantics live in that intercept (per-token CAS — a newer
      // binding is never clobbered, read-state only, safe offline) and in the
      // server-side clearActiveViewingSessionFor.
      default: {
        const _exhaustive: never = command
        throw new Error(`Unknown session command: ${JSON.stringify(command)}`)
      }
    }
  })

  // Get pending plan execution state (for reload recovery)
  server.handle(RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION, async (
    ctx,
    sessionId: string
  ) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return null
    // R38-3: post-authorization CAS before disclosure.
    const planScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!planScopeToken || !isTrustedSessionScopeTokenCurrent(planScopeToken)) return null
    return sessionManager.getPendingPlanExecution(sessionId)
  })

  // Get authoritative permission mode diagnostics for renderer reconciliation
  server.handle(RPC_CHANNELS.sessions.GET_PERMISSION_MODE_STATE, async (
    ctx,
    sessionId: string
  ) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return null
    // R38-3: post-authorization CAS before disclosure.
    const modeScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!modeScopeToken || !isTrustedSessionScopeTokenCurrent(modeScopeToken)) return null
    return sessionManager.getSessionPermissionModeState(sessionId)
  })

  // POO-134: read-only hydration pull for the session's Goal projection.
  // Late joiners merge this with the goal_projection event stream through the
  // renderer's revision gate; this handler never mutates Goal state.
  server.handle(RPC_CHANNELS.sessions.GET_GOAL_PROJECTION, async (
    ctx,
    sessionId: string
  ) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return null
    // R38-3: post-authorization CAS before disclosure.
    const goalScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!goalScopeToken || !isTrustedSessionScopeTokenCurrent(goalScopeToken)) return null
    return sessionManager.goalProjection(sessionId) ?? null
  })

  // POO-481 U4: read-only hydration pull for the session's plan (task list)
  // projection — mirrors the goal pull above (revision gate + CAS + scope).
  server.handle(RPC_CHANNELS.sessions.GET_PLAN_PROJECTION, async (
    ctx,
    sessionId: string
  ) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return null
    // R38-3: post-authorization CAS before disclosure.
    const planScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!planScopeToken || !isTrustedSessionScopeTokenCurrent(planScopeToken)) return null
    return sessionManager.planProjection(sessionId) ?? null
  })

  // ============================================================
  // Session Content Search
  // ============================================================

  // Search session content using ripgrep
  server.handle(RPC_CHANNELS.sessions.SEARCH_CONTENT, async (ctx, workspaceId: string, query: string, searchId?: string) => {
    const id = searchId || Date.now().toString(36)
    log.info('[search]','ipc:request', { searchId: id, query })

    // R33-1/R34-1: the searched workspace must be the CALLER's Main-owned
    // Workspace, and a caller whose Workspace cannot be resolved never
    // searches at all — a renderer-provided id alone can never widen the
    // search.
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    if (!callerWorkspaceId || callerWorkspaceId !== workspaceId) {
      log.warn('SEARCH_CONTENT refused: no resolvable caller workspace or requested workspace does not match it', { searchId: id })
      return []
    }
    // R38-3: the search results are disclosed only while the entry-captured
    // trusted scope is still current after the awaited ripgrep scan.
    const searchScopeToken = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
    if (!searchScopeToken) {
      return []
    }

    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      log.warn('SEARCH_SESSIONS: Workspace not found:', workspaceId)
      return []
    }

    // POO-254: the ALLOWLIST is built BEFORE ripgrep runs — the authoritative
    // session directory of every in-scope, non-hidden session of the caller's
    // Workspace, including per-project stores
    // (`{workspaceRoot}/project-sessions/{projectId}/sessions/{id}`) that the
    // legacy-root-only scan never reached; rg is pointed at the deduplicated
    // store roots of those dirs (see below). Filter out hidden sessions and
    // every session outside the COMPLETE trusted scope (other ProductSpace,
    // replaced account, or never-bound legacy records). R37-3: one atomic
    // complete scope capture — split fence/mirror states surface nothing.
    const allSessions = await sessionManager.getSessions(workspace.id)
    const searchScope = captureCompleteTrustedSessionScope(callerWorkspaceId)
    if (!searchScope) {
      return []
    }
    const allowed = allSessions.filter(s =>
      !s.hidden && trustedScopeMatchesSessionRecord(s, searchScope))
    const allowedById = new Set(allowed.map(s => s.id))
    const allowedSessionDirs = new Set<string>()
    for (const s of allowed) {
      // getSessionPath resolves the session's DIRECTORY in its actual store
      // (legacy root for workspace sessions, project store for project ones).
      const sessionDir = sessionManager.getSessionPath(s.id)
      if (!sessionDir) continue
      allowedSessionDirs.add(resolve(sessionDir))
    }
    // rg gets the DEDUPLICATED parent of each allowed session dir — the
    // `…/sessions` store roots (`{workspaceRoot}/sessions` for workspace
    // sessions, `{workspaceRoot}/project-sessions/{projectId}/sessions` for
    // project ones) — instead of one CLI arg per session: a long per-session
    // list would overflow the Windows CreateProcess 32,767-char command-line
    // limit (~260 sessions) and rg would fail silently to []. Precision is
    // preserved by the acceptSessionDir allowlist below; in searchSessions it
    // filters BEFORE the maxSessions cap, so out-of-allowlist hits in the
    // scanned roots never consume the budget.
    const scanRoots = [...new Set([...allowedSessionDirs].map(dir => dirname(dir)))]
    log.debug('SEARCH_SESSIONS: scanning session store roots', { searchId: id, storeRoots: scanRoots.length, sessions: allowedSessionDirs.size })

    let results: SessionSearchResult[] = []
    if (scanRoots.length > 0) {
      const { searchSessions } = await import('@polo-ai/server-core/services')
      results = await searchSessions(query, scanRoots, {
        timeout: 5000,
        maxMatchesPerSession: 3,
        maxSessions: 50,
        searchId: id,
        acceptSessionDir: dir => allowedSessionDirs.has(dir),
      })
    }

    // Whitelist post-filter: a ripgrep hit outside the authoritative set
    // (e.g. a stale legacy-root copy surfaced inside a scanned root) is
    // dropped even though rg reported it.
    const filteredResults = results.filter(r => allowedById.has(r.sessionId))
    // R38-3: post-await CAS before disclosure.
    if (!isTrustedSessionScopeTokenCurrent(searchScopeToken)) {
      return []
    }

    log.info('[search]','ipc:response', { searchId: id, resultCount: filteredResults.length, totalFound: results.length })
    return filteredResults
  })

  // ============================================================
  // Session Info Panel (files, notes, file watching)
  // ============================================================

  // Get files in session directory (recursive tree structure)
  server.handle(RPC_CHANNELS.sessions.GET_FILES, async (ctx, sessionId: string) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return []
    // R38-3: entry token + post-await CAS before disclosure.
    const filesScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!filesScopeToken) return []
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) return []

    try {
      const files = await scanSessionDirectory(sessionPath)
      if (!isTrustedSessionScopeTokenCurrent(filesScopeToken)) return []
      return files
    } catch (error) {
      log.error('Failed to get session files:', error)
      return []
    }
  })

  // Start watching a session directory for file changes (per client)
  server.handle(RPC_CHANNELS.sessions.WATCH_FILES, async (ctx, sessionId: string) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    const clientId = ctx.clientId
    // R33-1: the caller's Workspace is captured at watch time and
    // revalidated before EVERY publish, so an installed watcher whose
    // account/space authorization changed (replacement, revoke) can never
    // keep publishing into a renderer that must no longer see the session.
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    // R38-3: post-authorization CAS before the watcher is installed.
    const watchScopeToken = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
    assertSessionScopeTokenCurrent(watchScopeToken)
    cleanupSessionFileWatchForClient(clientId)

    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) return

    try {
      const state: ClientSessionWatchState = {
        watcher: null as unknown as SessionFileWatcher,
        sessionId,
        debounceTimer: null,
      }

      const onChange = (_eventType: string, filename: string | Buffer | null) => {
        // Ignore internal files and hidden files
        const normalizedFilename = filename?.toString()
        if (
          normalizedFilename
          && (
            normalizedFilename.includes('session.jsonl')
            || normalizedFilename.startsWith('.')
          )
        ) {
          return
        }

        // Debounce: wait 100ms before notifying to batch rapid changes
        if (state.debounceTimer) {
          clearTimeout(state.debounceTimer)
        }

        state.debounceTimer = setTimeout(() => {
          // Authorization revalidation BEFORE the publish: the watcher is
          // torn down the moment its session leaves the trusted scope.
          if (sessionOutsideActiveScope(sessionManager, sessionId, callerWorkspaceId)) {
            cleanupSessionFileWatchForClient(clientId)
            return
          }
          pushTyped(server, RPC_CHANNELS.sessions.FILES_CHANGED, { to: 'client', clientId }, state.sessionId)
        }, 100)
      }
      if (deps.sessionFileWatchFactory) {
        state.watcher = deps.sessionFileWatchFactory(
          sessionPath,
          { recursive: true },
          onChange,
        )
      } else {
        const { watch } = await import('fs')
        // R39-3: post-await CAS — the dynamic fs import is an awaited step;
        // revalidate the entry token BEFORE installing the watcher.
        assertSessionScopeTokenCurrent(watchScopeToken)
        state.watcher = watch(sessionPath, { recursive: true }, onChange)
      }

      clientSessionWatches.set(clientId, state)
    } catch (error) {
      log.error('Failed to start session file watcher:', error)
    }
  })

  // Stop watching session files for the calling client
  server.handle(RPC_CHANNELS.sessions.UNWATCH_FILES, async (ctx) => {
    cleanupSessionFileWatchForClient(ctx.clientId)
  })

  // Get session notes (reads notes.md from session directory)
  server.handle(RPC_CHANNELS.sessions.GET_NOTES, async (ctx, sessionId: string) => {
    if (sessionOutsideActiveScope(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))) return ''
    // R38-3: entry token + post-await CAS before disclosure.
    const notesScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    if (!notesScopeToken) return ''
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) return ''

    try {
      const notesPath = join(sessionPath, 'notes.md')
      const content = await readFile(notesPath, 'utf-8')
      if (!isTrustedSessionScopeTokenCurrent(notesScopeToken)) return ''
      return content
    } catch {
      // File doesn't exist yet - return empty string
      return ''
    }
  })

  // Set session notes (writes to notes.md in session directory)
  server.handle(RPC_CHANNELS.sessions.SET_NOTES, async (ctx, sessionId: string, content: string) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    assertOnlineBusinessSurface()
    // R38-3: post-authorization CAS before the write.
    const setNotesScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(setNotesScopeToken)
    const sessionPath = sessionManager.getSessionPath(sessionId)
    if (!sessionPath) {
      throw new Error(`Session not found: ${sessionId}`)
    }

    try {
      const notesPath = join(sessionPath, 'notes.md')
      await writeFile(notesPath, content, 'utf-8')
    } catch (error) {
      log.error('Failed to save session notes:', error)
      throw error
    }
  })

  // ============================================
  // Export / Import / Dispatch
  // ============================================

  // Export a session as a portable bundle
  server.handle(RPC_CHANNELS.sessions.EXPORT, async (ctx, sessionId: string) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // R39-3: the token is captured BEFORE the waitForInit await.
    const exportScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(exportScopeToken)
    await sessionManager.waitForInit()
    assertSessionScopeTokenCurrent(exportScopeToken)
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    if (!workspaceId) throw new Error('No workspace context')

    const bundle = await sessionManager.exportSession(sessionId, workspaceId)
    if (!bundle) throw new Error(`Failed to export session ${sessionId}`)
    assertSessionScopeTokenCurrent(exportScopeToken)
    return bundle
  })

  // Import a session bundle into the CALLER's Main-owned Workspace (R34-1).
  // The destination is bound to the caller's Workspace binding — direct RPC
  // and chunked-transfer commits (transfer:COMMIT re-enters this handler
  // with the committing client's context) can never import into a workspace
  // the caller is not in, and a caller without a resolvable Workspace fails
  // closed before any read or write.
  const importHandler = async (ctx: RequestContext, targetWorkspaceId: string, bundle: unknown, mode: string, projectId?: string) => {
    if (!getRuntimeActiveProductSpace()) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    if (!callerWorkspaceId || callerWorkspaceId !== targetWorkspaceId) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    assertOnlineBusinessSurface()
    // R39-3: the token is captured BEFORE the waitForInit await.
    const importScopeToken = captureCompleteTrustedSessionScopeToken(callerWorkspaceId)
    assertSessionScopeTokenCurrent(importScopeToken)
    await sessionManager.waitForInit()
    assertSessionScopeTokenCurrent(importScopeToken)
    if (!targetWorkspaceId || typeof targetWorkspaceId !== 'string') throw new Error('targetWorkspaceId is required')
    if (mode !== 'move' && mode !== 'fork') throw new Error(`Invalid dispatch mode: ${mode}`)
    // POO-205 C6 + POO-269 D1: optional project binding for the destination —
    // an import in ANY committed space (enterprise or personal) must name its
    // project (the session layer's shared gate enforces it and lands the
    // import in the project store).
    if (projectId !== undefined && (typeof projectId !== 'string' || !projectId.trim())) {
      throw new Error('projectId must be a non-empty string when provided')
    }

    return sessionManager.importSession(targetWorkspaceId, bundle as import('@polo-ai/shared/sessions').SessionBundle, mode, projectId ? { projectId } : undefined)
  }
  server.handle(RPC_CHANNELS.sessions.IMPORT, async (ctx, ...rest: unknown[]) => {
    return importHandler(ctx, ...(rest as [string, unknown, string, string?]))
  })
  // Also register as transferable so chunked transfer can invoke it on commit
  setTransferableHandler(RPC_CHANNELS.sessions.IMPORT, importHandler)

  // Export a session as a summarized remote-transfer payload.
  server.handle(RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER, async (ctx, sessionId: string) => {
    assertSessionScopeAllowed(sessionManager, sessionId, resolveCallerWorkspaceId(ctx))
    // R39-3: the token is captured BEFORE the waitForInit await.
    const remoteExportScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(remoteExportScopeToken)
    await sessionManager.waitForInit()
    assertSessionScopeTokenCurrent(remoteExportScopeToken)
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    if (!workspaceId) throw new Error('No workspace context')

    const payload = await sessionManager.exportRemoteSessionTransfer(sessionId, workspaceId)
    if (!payload) throw new Error(`Failed to export remote transfer for session ${sessionId}`)
    assertSessionScopeTokenCurrent(remoteExportScopeToken)
    return payload
  })

  // Import a summarized remote-transfer payload into the CALLER's
  // Main-owned Workspace (R34-1) — never a renderer-selected destination.
  server.handle(RPC_CHANNELS.sessions.IMPORT_REMOTE_TRANSFER, async (ctx, targetWorkspaceId: string, payload: import('@polo-ai/shared/protocol').RemoteSessionTransferPayload) => {
    if (!getRuntimeActiveProductSpace()) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    const callerWorkspaceId = resolveCallerWorkspaceId(ctx)
    if (!callerWorkspaceId || callerWorkspaceId !== targetWorkspaceId) {
      throw new Error(PRODUCT_SPACE_CONTEXT_REQUIRED)
    }
    assertOnlineBusinessSurface()
    // R39-3: the token is captured BEFORE the waitForInit await.
    const remoteImportScopeToken = captureCompleteTrustedSessionScopeToken(resolveCallerWorkspaceId(ctx))
    assertSessionScopeTokenCurrent(remoteImportScopeToken)
    await sessionManager.waitForInit()
    assertSessionScopeTokenCurrent(remoteImportScopeToken)
    if (!targetWorkspaceId || typeof targetWorkspaceId !== 'string') throw new Error('targetWorkspaceId is required')
    return sessionManager.importRemoteSessionTransfer(targetWorkspaceId, payload)
  })
}
