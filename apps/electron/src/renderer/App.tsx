import { ProductSpaceErrorScreen } from '@/components/product-space/ProductSpaceErrorScreen'
import { ProductSpacePreparationScreen } from '@/components/product-space/ProductSpacePreparationScreen'
import { ProductSpaceSelectScreen } from '@/components/product-space/ProductSpaceSelectScreen'
import type { MeProfile } from '@polo-ai/shared/admin/me-profile'
import { runLegacyNameMigration } from '@/lib/identity-migration'
import { clearAvatarImageCacheForAccountChange } from '@/lib/avatar-image'
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { i18n } from '@polo-ai/shared/i18n'
import { useTheme } from '@/hooks/useTheme'
import type { ThemeOverrides } from '@config/theme'
import { useSetAtom, useStore, useAtomValue, useAtom } from 'jotai'
import type { Session, Workspace, SessionEvent, Message, FileAttachment, StoredAttachment, PermissionRequest, CredentialRequest, CredentialResponse, SetupNeeds, SessionStatus, NewChatActionParams, ContentBadge, LlmConnectionWithStatus, PermissionModeState, AdminStatusResult, QuestionRequest, QuestionResolution, QuestionResolutionResult, GoalProjection, PlanProjection } from '../shared/types'
import type { WebElementReference } from '@polo-ai/core/types'
import { elementDraftRefsAtomFamily } from '@/atoms/sidebar-browser'
import { projectAssetDraftRefsAtomFamily, type ProjectAssetMentionDraft } from '@/atoms/project-context'
import { fileSelectionDraftRefsAtomFamily, fileSelectionDraftTargetAtomFamily } from '@/atoms/file-selection-draft'
import type { FileEditSendParams } from '@/components/file-editor/build-instruction'
// POO-368 FIX4 P1-1: the project-context list caches (files/trash + facts)
// are account-scoped surfaces — torn down with the rest of the account exit.
import { resetProjectContextListCaches } from '@/components/project-context/useProjectFacts'
import { openPaymentCenterTabAtom, openAdminConsoleTabAtom } from '@/atoms/tab-browser'
import { useAdminEntries } from './hooks/useAdminEntries'
import { useEnterpriseCreatedNotice } from './hooks/useEnterpriseCreatedNotice'
import { clearAdminConsoleRejectionsForAccount, markAdminConsoleClickOrigin } from './lib/admin-console-session'
import { loadErrorReporting } from './lib/error-reporting'
import { scheduleIdleWork } from './lib/schedule-idle'
import type { AdminConsoleTabKind } from '../shared/types'
import type { SessionDraft, DraftAttachmentRef } from '@polo-ai/shared/config'
import type { SessionOptions, SessionOptionUpdates } from './hooks/useSessionOptions'
import { defaultSessionOptions, mergeSessionOptions } from './hooks/useSessionOptions'
import { generateMessageId } from '../shared/types'
import { useEventProcessor } from './event-processor'
import { routeAgentEvent } from './event-processor/route-agent-event'
import { useTextDeltaCoalescer } from './event-processor/useTextDeltaCoalescer'
import type { AgentEvent, Effect, TextDeltaEvent } from './event-processor'
import { AppShell } from '@/components/app-shell/AppShell'
import { AppShellProvider, retainPermissionsAfterComplete, upsertPendingPermission, type AppShellContextType, type ChatAccessIssue, type ChatAccessStatus } from '@/context/AppShellContext'
import { isManagedBillingIssue, refreshResultApplies, resolveBillingRefreshOutcome, type BillingLatchSourceLease } from '@/lib/billing-refresh'
import { useBillingRefresh } from '@/hooks/useBillingRefresh'
import type { AdminRefreshBillingRpcInput } from '@polo-ai/shared/admin/schemas'
import type { SessionBillingErrorClassification } from '@polo-ai/shared/protocol'
import { OnboardingWizard, ReauthScreen } from '@/components/onboarding'
import { WorkspacePicker } from '@/components/workspace'
import { ResetConfirmationDialog } from '@/components/ResetConfirmationDialog'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { deleteSessionConfirmSpec } from '@/hooks/useSessionConfirmDialogs'
import { SplashScreen } from '@/components/SplashScreen'
import { TooltipProvider } from '@polo-ai/ui'
import { FocusProvider } from '@/context/FocusContext'
import { ModalProvider } from '@/context/ModalContext'
import { DismissibleLayerProvider } from '@/context/DismissibleLayerContext'
import { useWindowCloseHandler } from '@/hooks/useWindowCloseHandler'
import { useOnboarding } from '@/hooks/useOnboarding'
import { useAdminAuthCompletion, type AdminAuthCompletionIntent } from '@/hooks/useAdminAuthCompletion'
import { useNotifications } from '@/hooks/useNotifications'
import { useSession } from '@/hooks/useSession'
import { useUpdateChecker } from '@/hooks/useUpdateChecker'
import { NavigationProvider } from '@/contexts/NavigationContext'
import { navigate, openGlobalSettings, routes } from './lib/navigate'
import { DEFAULT_SETTINGS_SUBPAGE } from '../shared/settings-registry'
import { attachmentFromContentRef, attachmentFromPathRef, toDraftRef } from './lib/drafts'
import { buildModelAttachments, storeAttachmentsForSend } from './lib/attachment-send'
import { applyAttachmentStoreProgress, beginAttachmentStoreProgress, endAttachmentStoreProgress } from './atoms/attachment-store'
import { applyChatTransferProgress, clearChatTransferProgress } from './atoms/chat-transfer-progress'
import type { EditPopoverRestoreOutcome } from './components/ui/useEditPopoverSessionRestore'
import { applySnapshotUnderGuard, clearPendingQuestionForDeletedSession, PendingQuestionTerminalGuard, questionResolutionRequestId, removePendingQuestionForSession, setPendingQuestionForSession, syncPendingQuestionFromSession } from './lib/pending-questions'
import { clearPendingPlanModeRequestForDeletedSession, PendingPlanModeRequestTerminalGuard, removePendingPlanModeRequestForSession, setPendingPlanModeRequestForSession, syncPendingPlanModeRequestFromSession, type PendingPlanModeRequest } from './lib/pending-plan-mode-requests'
// POO-468: reminder consumers — in-app nudge toast + display-name registry.
// The nudge SUBSCRIPTION is this light hook; the toast itself (sonner call +
// component) loads behind a dynamic import on the first nudge (first-screen
// closure budget).
import { useNotificationNudge } from '@/hooks/useNotificationNudge'
import { useDisplayNamesRegistry } from '@/hooks/useDisplayNamesRegistry'
import { coerceInputText } from './lib/input-text'
import { stripMarkdown } from './utils/text'
import { createChatFileLinkOpener, createChatLinkOpener } from './lib/chat-link-routing'
import { getSessionsToRefreshAfterStaleReconnect } from './lib/reconnect-recovery'
import { formatSessionLoadFailure, shouldTreatSessionLoadFailureAsTransportFallback } from './lib/session-load'
import { FOCUS_REFRESH_MIN_INTERVAL_MS, shouldRefreshOnFocus, shouldSilentlyResyncConnections } from './lib/refresh-throttle'
import { extractWorkspaceSlugFromPath } from '@polo-ai/shared/utils/workspace-slug'
import { DEFAULT_THINKING_LEVEL } from '@polo-ai/shared/agent/thinking-levels'
import { DEFAULT_PERMISSION_MODE } from '@polo-ai/shared/agent/modes'
import { initRendererPerf } from './lib/perf'
import {
  initializeSessionsAtom,
  addSessionAtom,
  removeSessionAtom,
  updateSessionAtom,
  updateSessionMetaAtom,
  replaceLoadedSessionAtom,
  refreshSessionsMetadataAtom,
  sessionAtomFamily,
  sessionMetaMapAtom,
  sessionIdsAtom,
  loadedSessionsAtom,
  forceSessionMessagesReloadAtom,
  backgroundTasksAtomFamily,
  applyGoalProjectionAtom,
  applyPlanProjectionAtom,
  goalStartIntentForSession,
  sendFailureAtomFamily,
  windowWorkspaceIdAtom,
  type SessionMeta,
} from '@/atoms/sessions'
import { sourcesAtom } from '@/atoms/sources'
import { skillsAtom } from '@/atoms/skills'
import { projectCallableSkillsAtomFamily, projectCallableSkillsScopeKey } from '@/atoms/projectCallableSkills'
import { composerSkillAsLoadedSkill } from '@/components/ui/skill-mention-menu'
import { extractBadges } from '@/lib/mentions'
import { stripFailedOptimisticMessage } from '@/lib/send-failure'
import { applyEventBillingBlock, applySendBlockedByLatch, applySendFailure, clearSessionSendFailure } from '@/lib/send-failure-apply'
import { handleCodedProjectLoss } from '@/components/projects/reconcile'
import type { getDefaultStore } from 'jotai'
import {
  ShikiThemeProvider,
  PlatformProvider,
} from '@polo-ai/ui'
import { appendGenUiToolInputDelta } from '@polo-ai/ui/chat/genuiToolInputDeltas'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { useLinkInterceptor } from '@/hooks/useLinkInterceptor'
import { useFileFallback } from '@/hooks/use-file-fallback'
import { useOpenBrowserLink } from '@/hooks/use-open-browser-link'
import { useTransportConnectionState } from '@/hooks/useTransportConnectionState'
import { useStaleSessionRecovery } from '@/hooks/useStaleSessionRecovery'
import { TransportConnectionBanner, shouldShowTransportConnectionBanner } from '@/components/app-shell/TransportConnectionBanner'
import { getFileManagerName } from '@/lib/platform'
import { rendererLog } from '@/lib/logger'
import { ActionRegistryProvider } from '@/actions'
import { toast } from 'sonner'
import { newWindowFailureMessage } from '@/lib/new-window-request'
import { TabShellProvider } from '@/context/TabShellContext'
import { TabShell } from '@/components/tab-browser/TabShell'
import {
  ClientPageProvider,
  clientPageScopeKey,
} from '@/context/ClientPageContext'
import { MemberCatalogProvider } from '@/context/MemberCatalogContext'
import {
  ProductSpaceProvider,
  type ProductSpaceContextValue,
} from '@/context/ProductSpaceContext'
import { useProductSpaceContextState } from '@/hooks/useProductSpaceContext'
import { useNarrowViewport, WindowWidthGuard } from '@/components/product-space/WindowWidthGuard'
import { ProductSpaceSwitchDialog } from '@/components/product-space/ProductSpaceSwitchDialog'
import { CreateProjectDialog } from '@/components/product-space/CreateProjectDialog'
import { attachProjectToCreateOptions, resolveCreationActiveProject } from '@/lib/create-session-project'
import { ProductSpaceContractGate } from '@/components/product-space/ProductSpaceContractGate'
import {
  emitAdminAuthFailure,
  emitAdminCatalogSessionAuthFailure,
  getAdminErrorCode,
  isAdminAuthFailureResult,
  subscribeToAdminAuthFailures,
  type AdminErrorLike,
} from '@/lib/admin-auth-failure'
import { Button } from '@/components/ui/button'
import {
  isProductSpaceContractUnsupported,
  reportProductSpaceContractFailure,
  subscribeToProductSpaceContractFailures,
} from '@/lib/product-space-contract-failure'
import { onTargetProjectionFailure } from '@/lib/target-projection'
import { getErrorText, readErrorField } from './lib/quota-error'

/** App-level states for the ProductSpace-first client shell. */
type AppState =
  | 'loading'
  | 'onboarding'
  | 'auth-preparing'
  | 'reauth'
  | 'contract-blocked'
  | 'space-error'
  | 'space-select'
  | 'workspace-picker'
  | 'ready'

/** Type for the Jotai store returned by useStore() */
type JotaiStore = ReturnType<typeof getDefaultStore>

type SessionListRefreshOptions = {
  removeMissing?: boolean
  reason?: string
  selectedSessionId?: string | null
}

const SESSION_REFRESH_LOG_ID_LIMIT = 25
/** Window in which a failed post-switch load can roll back to the origin space. */
const ROLLBACK_WINDOW_MS = 120_000

function summarizeIds(ids: Iterable<string>, limit = SESSION_REFRESH_LOG_ID_LIMIT) {
  const all = Array.from(ids)
  return {
    count: all.length,
    ids: all.slice(0, limit),
    truncated: all.length > limit,
  }
}

function workspaceDistribution(sessions: Iterable<{ workspaceId?: string }>): Record<string, number> {
  const distribution: Record<string, number> = {}
  for (const session of sessions) {
    const key = session.workspaceId || '(missing)'
    distribution[key] = (distribution[key] ?? 0) + 1
  }
  return distribution
}

function isAdminKickedResult(result: { loggedIn: false; errorCode?: string; status?: number }): boolean {
  return result.errorCode === 'TOKEN_REVOKED'
}

function isAdminSessionChangedResult(
  result: { loggedIn?: boolean; errorCode?: string },
): boolean {
  return result.loggedIn === false && result.errorCode === 'SESSION_CHANGED'
}

function isAdminAccountDisabledResult(result: { loggedIn?: boolean; errorCode?: string; status?: number; message?: string }): boolean {
  return result.errorCode === 'ACCOUNT_DISABLED'
    || (result.status === 403 && /disabled|禁用/i.test(result.message ?? ''))
}



/**
 * Helper to handle background task events from the agent.
 * Updates the backgroundTasksAtomFamily based on event type.
 * Extracted to avoid code duplication between streaming and non-streaming paths.
 */
function handleBackgroundTaskEvent(
  store: JotaiStore,
  sessionId: string,
  event: { type: string },
  agentEvent: unknown
): void {
  // Type guard for accessing properties
  const evt = agentEvent as Record<string, unknown>
  const backgroundTasksAtom = backgroundTasksAtomFamily(sessionId)

  if (event.type === 'task_backgrounded' && 'taskId' in evt && 'toolUseId' in evt) {
    const currentTasks = store.get(backgroundTasksAtom)
    const exists = currentTasks.some(t => t.toolUseId === evt.toolUseId)
    if (!exists) {
      store.set(backgroundTasksAtom, [
        ...currentTasks,
        {
          id: evt.taskId as string,
          type: 'agent' as const,
          toolUseId: evt.toolUseId as string,
          startTime: Date.now(),
          elapsedSeconds: 0,
          intent: evt.intent as string | undefined,
        },
      ])
    }
  } else if (event.type === 'shell_backgrounded' && 'shellId' in evt && 'toolUseId' in evt) {
    const currentTasks = store.get(backgroundTasksAtom)
    const exists = currentTasks.some(t => t.toolUseId === evt.toolUseId)
    if (!exists) {
      store.set(backgroundTasksAtom, [
        ...currentTasks,
        {
          id: evt.shellId as string,
          type: 'shell' as const,
          toolUseId: evt.toolUseId as string,
          startTime: Date.now(),
          elapsedSeconds: 0,
          intent: evt.intent as string | undefined,
        },
      ])
    }
  } else if (event.type === 'task_progress' && 'toolUseId' in evt && 'elapsedSeconds' in evt) {
    const currentTasks = store.get(backgroundTasksAtom)
    store.set(backgroundTasksAtom, currentTasks.map(t =>
      t.toolUseId === evt.toolUseId
        ? { ...t, elapsedSeconds: evt.elapsedSeconds as number }
        : t
    ))
  } else if (event.type === 'task_completed' && 'taskId' in evt) {
    // Remove task when background task completes
    const currentTasks = store.get(backgroundTasksAtom)
    store.set(backgroundTasksAtom, currentTasks.filter(t => t.id !== evt.taskId))
  } else if (event.type === 'shell_killed' && 'shellId' in evt) {
    // Remove shell task when KillShell succeeds
    const currentTasks = store.get(backgroundTasksAtom)
    store.set(backgroundTasksAtom, currentTasks.filter(t => t.id !== evt.shellId))
  } else if (event.type === 'tool_result' && 'toolUseId' in evt) {
    // Remove task when it completes - but NOT if this is the initial backgrounding result
    // Background tasks return immediately with agentId/shell_id/backgroundTaskId,
    // we should only remove when the task actually completes
    const result = typeof evt.result === 'string' ? evt.result : JSON.stringify(evt.result)
    const isBackgroundingResult = result && (
      /agentId:\s*[a-zA-Z0-9_-]+/.test(result) ||
      /shell_id:\s*[a-zA-Z0-9_-]+/.test(result) ||
      /"backgroundTaskId":\s*"[a-zA-Z0-9_-]+"/.test(result)
    )
    if (!isBackgroundingResult) {
      const currentTasks = store.get(backgroundTasksAtom)
      store.set(backgroundTasksAtom, currentTasks.filter(t => t.toolUseId !== evt.toolUseId))
    }
  }
  // Note: We do NOT clear background tasks on complete/error/interrupted
  // Background tasks should persist and keep running after the turn ends
  // They are only removed when:
  // 1. task_completed event arrives (background task finished)
  // 2. Their tool_result comes back (foreground task finished)
  // 3. KillShell succeeds (shell_killed event)
}

function SessionLoadErrorScreen({
  message,
  onRetry,
  onRollback,
}: {
  message: string
  onRetry: () => void
  onRollback?: () => void
}) {
  const { t } = useTranslation()

  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="max-w-lg rounded-xl border border-border/50 bg-background shadow-minimal p-6 text-center">
        <h2 className="text-lg font-semibold text-foreground">{t("errors.failedToLoadSessions")}</h2>
        <p className="mt-2 text-sm text-foreground/60">
          {t("errors.failedToLoadSessionsDesc")}
        </p>
        {/* Raw technical diagnostic is opt-in: collapsed by default, expandable
            so users can copy it when reporting an issue. */}
        <details data-testid="session-load-error-details" className="mt-3 text-left">
          <summary className="cursor-pointer select-none text-xs text-foreground/50 hover:text-foreground/70">
            {t("errors.technicalDetails")}
          </summary>
          <pre className="mt-2 rounded-lg bg-foreground/5 px-3 py-2 text-left text-xs text-foreground/70 break-words whitespace-pre-wrap">
            {message}
          </pre>
        </details>
        <button
          type="button"
          onClick={onRetry}
          className="mt-4 inline-flex h-8 items-center justify-center rounded-lg bg-foreground text-background px-3 text-sm font-medium hover:opacity-90 transition-opacity"
        >
          {t("errors.retryLoadingSessions")}
        </button>
        {onRollback ? (
          <button
            type="button"
            data-testid="product-space-rollback"
            onClick={onRollback}
            className="mt-2 block w-full text-sm text-foreground/60 underline-offset-2 hover:underline"
          >
            {t("productSpace.rollback.button")}
          </button>
        ) : null}
      </div>
    </div>
  )
}

export default function App() {
  const { t } = useTranslation()

  // In-app destructive-confirmation host for session deletion — the dialog
  // element renders in the ready-state tree (next to ResetConfirmationDialog).
  const { requestConfirm: requestDeleteConfirm, confirmElement: deleteConfirmElement } = useConfirmDialog()

  // Initialize renderer perf tracking early (debug mode = running from source)
  // Uses useEffect with empty deps to run once on mount before any session switches
  useEffect(() => {
    window.electronAPI.isDebugMode().then((isDebug) => {
      initRendererPerf(isDebug)
    })
  }, [])

  // App state: loading -> check auth -> onboarding or ready
  const [appState, setAppState] = useState<AppState>('loading')
  const [startupRetryGeneration, setStartupRetryGeneration] = useState(0)
  const appStateRef = useRef<AppState>(appState)
  appStateRef.current = appState
  // Space scope mirror for callbacks that must read the active ProductSpace
  // without being re-created on every context change.
  const productSpaceScopeRef = useRef<{
    accountId: string | null
    activeId: string | null
    personalId: string | null
  }>({ accountId: null, activeId: null, personalId: null })
  const [setupNeeds, setSetupNeeds] = useState<SetupNeeds | null>(null)
  // POO-487: may the CURRENT onboarding mount offer the 「怎么称呼你」 step?
  // True only for the bootstrap-driven first-run entry above; every logout /
  // kick / auth-failure / reset re-entry sets it false (G3: 存量不打扰).
  const [identityStepAllowed, setIdentityStepAllowed] = useState(false)
  // Space-select gate logout: keeps the gate mounted (no error-screen flash)
  // while the trusted logout runs. Success flips to 'onboarding' inside
  // handleAdminLogout; failure stays here with the toast as the error face.
  const [isLoggingOutFromSpaceSelect, setIsLoggingOutFromSpaceSelect] = useState(false)

  // Per-session Jotai atom setters for isolated updates
  // NOTE: No sessionsAtom - we don't store a Session[] array anywhere to prevent memory leaks
  // Instead we use:
  // - sessionMetaMapAtom for lightweight listing
  // - sessionAtomFamily(id) for individual session data
  const initializeSessions = useSetAtom(initializeSessionsAtom)
  const addSession = useSetAtom(addSessionAtom)
  const removeSession = useSetAtom(removeSessionAtom)
  const updateSessionDirect = useSetAtom(updateSessionAtom)
  const replaceLoadedSession = useSetAtom(replaceLoadedSessionAtom)
  const store = useStore()

  // Helper to update a session by ID with partial fields
  // Uses per-session atom directly instead of updating an array
  const updateSessionById = useCallback((
    sessionId: string,
    updates: Partial<Session> | ((session: Session) => Partial<Session>)
  ) => {
    updateSessionDirect(sessionId, (prev) => {
      if (!prev) return prev
      const partialUpdates = typeof updates === 'function' ? updates(prev) : updates
      return { ...prev, ...partialUpdates }
    })
  }, [updateSessionDirect])

  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  // Window's workspace ID — shared atom so Root/ThemeProvider stays in sync on switch
  const [windowWorkspaceId, setWindowWorkspaceId] = useAtom(windowWorkspaceIdAtom)

  // Derive workspace slug for SDK skill qualification
  const windowWorkspaceSlug = useMemo(() => {
    if (!windowWorkspaceId) return null
    const workspace = workspaces.find(w => w.id === windowWorkspaceId)
    return workspace?.slug ?? windowWorkspaceId
  }, [windowWorkspaceId, workspaces])

  // Get initial sessionId and focused mode from URL params (for "Open in New Window" feature)
  const { initialSessionId, isFocusedMode } = useMemo(() => {
    const params = new URLSearchParams(window.location.search)
    return {
      initialSessionId: params.get('sessionId'),
      isFocusedMode: params.get('focused') === 'true',
    }
  }, [])

  // Derive remote workspace ID for session matching in NavigationContext
  const windowRemoteWorkspaceId = useMemo(() => {
    if (!windowWorkspaceId) return null
    const workspace = workspaces.find(w => w.id === windowWorkspaceId)
    return workspace?.remoteServer?.remoteWorkspaceId ?? null
  }, [windowWorkspaceId, workspaces])

  // POO-468 review M1: is THIS window showing a REMOTE (Connect remote)
  // workspace? `remoteServer` is the renderer's reliable remote marker — the
  // workspace's handler calls proxy over WebSocket and its sessions run on
  // the remote server (whose reminder hook is a no-op). Same derivation as
  // windowRemoteWorkspaceId above; feeds the notification fallback's arm.
  const windowIsRemoteWorkspace = useMemo(() => {
    if (!windowWorkspaceId) return false
    const workspace = workspaces.find(w => w.id === windowWorkspaceId)
    return workspace?.remoteServer != null
  }, [windowWorkspaceId, workspaces])

  // LLM connections with authentication status (for provider selection)
  const [llmConnections, setLlmConnections] = useState<LlmConnectionWithStatus[]>([])
  const [llmConnectionsLoaded, setLlmConnectionsLoaded] = useState(false)
  // POO-271 review r2: fire-time mirror for the silent-sync triggers —
  // adminSyncConnections is destructive on non-auth failure (the Main
  // handler wipes the managed store), so a silent re-sync may only start
  // when the list is provably empty (space already blocked). Render-level
  // mirror, same pattern as productSpaceRef below.
  const llmConnectionsRef = useRef(llmConnections)
  llmConnectionsRef.current = llmConnections
  // Workspace default LLM connection (for new sessions)
  const [workspaceDefaultLlmConnection, setWorkspaceDefaultLlmConnection] = useState<string | undefined>()
  // Global default LLM connection slug (from app config)
  const [defaultLlmConnectionSlug, setDefaultLlmConnectionSlug] = useState<string | undefined>()
  // Quota/account gates only — the empty-list projections (no-ai-service and
  // the POO-144 sync states) never route through here. Journey #1: billing
  // blocks split into insufficient-credit (recharge handoff / member copy)
  // and period-quota (reset copy only with a server-provided reset fact).
  // POO-177 adds the three canonical Admin classes (budget / payment /
  // payer), each mapped from a POL-288 blocked reason.
  const [runtimeChatAccessIssue, setRuntimeChatAccessIssue] = useState<Exclude<ChatAccessIssue, 'no-ai-service' | 'ai-config-syncing' | 'ai-config-sync-failed'> | null>(null)
  // Journey #1: the server-provided period-reset fact accompanying a
  // quota-exhausted latch. Cleared with the latch; never synthesized.
  const [runtimeQuotaResetAt, setRuntimeQuotaResetAt] = useState<number | undefined>(undefined)
  // Fire-time mirror for callbacks that must read the CURRENT latch without
  // a render closure (the same pattern as chatAccessStatusRef below).
  const runtimeChatAccessIssueRef = useRef<Exclude<ChatAccessIssue, 'no-ai-service' | 'ai-config-syncing' | 'ai-config-sync-failed'> | null>(null)
  // POO-177 QUOTA-01: every latch write — send rejections (manual and
  // deep-link), space/account resets, refresh re-blocks — goes through this
  // helper so the revision increments synchronously with the write. A
  // refresh captured against revision N can then never clear a latch that
  // moved to N+1 while its GET was in flight, even on the same issue class.
  const billingLatchRevisionRef = useRef(0)
  const commitBillingLatch = useCallback((issue: Exclude<ChatAccessIssue, 'no-ai-service' | 'ai-config-syncing' | 'ai-config-sync-failed'> | null, quotaResetAt?: number) => {
    billingLatchRevisionRef.current += 1
    runtimeChatAccessIssueRef.current = issue
    setRuntimeChatAccessIssue(issue)
    setRuntimeQuotaResetAt(quotaResetAt)
  }, [])
  // POO-177 QUOTA-01: where the CURRENT billing latch came from. Only a send
  // that provably rode the admin-managed connection of the trusted space may
  // later be cleared by the Admin refresh; anything else stays 'unknown' and
  // out of the refresh's reach.
  const [billingLatchLease, setBillingLatchLease] = useState<BillingLatchSourceLease>({ source: 'unknown' })
  const billingLatchLeaseRef = useRef<BillingLatchSourceLease>(billingLatchLease)
  const bindBillingLatchLease = useCallback((lease: BillingLatchSourceLease) => {
    billingLatchLeaseRef.current = lease
    setBillingLatchLease(lease)
  }, [])
  const resetBillingLatchLease = useCallback(() => {
    bindBillingLatchLease({ source: 'unknown' })
  }, [bindBillingLatchLease])
  // Opaque send attempts, captured before each send RPC and resolved once
  // when its failure comes back. Bounded — a send that never fails ages out.
  const sendAttemptLeasesRef = useRef(new Map<string, BillingLatchSourceLease & { productSpaceId: string | null; accountId: string | null }>())
  const sendAttemptSeqRef = useRef(0)
  // POO-144: space AI-config sync state machine. The startup adminSyncConnections
  // (below) runs before the Main runtime fence exists, so it is a personal/global
  // sync; only the committed product space scopes the managed-connection sync.
  // `syncing`/`failed` shadow the empty-list no-ai-service banner until the
  // scoped sync lands, fails, or the list turns out to be genuinely empty.
  const [aiConfigSyncPhase, setAiConfigSyncPhase] = useState<'idle' | 'syncing' | 'failed'>('idle')
  // Epoch guarding the in-flight scoped sync: every newly triggered sync and
  // every account-scoped reset bumps it, so a late receipt for a superseded
  // space or account can never publish over newer state.
  const aiConfigSyncEpochRef = useRef(0)
  // POO-271: global last-sync marker for the focus/visibility refresh
  // throttle. EVERY scoped sync start (startup, space switch, payment-tab
  // leave, focus) refreshes it, so the 60s window is shared — whichever
  // trigger fires first owns it and the later ones stay silent.
  const lastAiConfigSyncAtRef = useRef<number | null>(null)
  // POO-271: synchronous in-flight mirror of the scoped sync. The epoch
  // logic already makes true overlap harmless; the silent triggers
  // (payment-tab leave, focus refresh) check this before starting so a
  // running sync is never stacked with redundant work. A COUNTER, not a
  // boolean: overlapping syncs each inc on start and dec in their finally,
  // so the first one to finish cannot release the guard while another is
  // still in flight — and the clear is deliberately NOT epoch-matched,
  // because resetAccountScopedClientState bumps the epoch and would strand
  // the flag true forever.
  const aiConfigSyncInFlightRef = useRef(0)
  const [currentAdminUser, setCurrentAdminUser] = useState<Pick<AdminStatusResult, 'userId' | 'username' | 'displayName' | 'avatarUrl'> | null>(null)
  const currentAdminUserIdRef = useRef<string | null>(null)
  const currentAdminUserGenerationRef = useRef(0)
  const commitCurrentAdminUser = useCallback((
    user: Pick<AdminStatusResult, 'userId' | 'username' | 'displayName' | 'avatarUrl'> | null,
  ) => {
    const nextAccountId = user?.userId ?? null
    if (currentAdminUserIdRef.current !== nextAccountId) {
      currentAdminUserGenerationRef.current += 1
    }
    currentAdminUserIdRef.current = nextAccountId
    setCurrentAdminUser(user)
  }, [])
  // POO-487: the account's self identity projection. One App-owned read feeds
  // every display surface; edits publish through onMyProfileEdited.
  const [myProfile, setMyProfile] = useState<MeProfile | null>(null)
  const handleMyProfileEdited = useCallback((profile: MeProfile) => {
    setMyProfile(profile)
    // Keep the user receipt in sync so surfaces that read it directly
    // (TopBar label, space-select gate) follow the edit immediately — the
    // next validate write-back re-verifies the same values (IDNC-01/02).
    setCurrentAdminUser(prev => (prev
      ? { ...prev, displayName: profile.displayName, avatarUrl: profile.avatarUrl }
      : prev))
  }, [])
  // POO-487: the one-shot 「称呼」→姓名 migration. On the first signed-in
  // session of a launch: a non-empty legacy prefs.name on a machine whose
  // server displayName is still empty is PATCHed to the server (fill-if-null,
  // truncated to the server's 1–64 rule so a long legacy value cannot retry
  // forever); after a successful PATCH — or when the server name is already
  // set — prefs.name is cleared locally so it is never read again. A failed
  // PATCH keeps the value for the next launch; nothing is surfaced.
  const prefsNameMigrationRunRef = useRef(false)
  useEffect(() => {
    const accountId = currentAdminUser?.userId ?? null
    if (!accountId || prefsNameMigrationRunRef.current) return
    prefsNameMigrationRunRef.current = true
    // POO-487 review C1: the migration is fenced to the account session that
    // started it. An account switch while the PATCH is in flight must not let
    // account A's receipt write account B's myProfile/user receipt (same gate
    // as refreshAdminUser's A4 epoch fence).
    const capturedEpoch = accountSessionEpochRef.current
    const isCurrentAccount = () => (
      accountSessionEpochRef.current === capturedEpoch
      && currentAdminUserIdRef.current === accountId
    )
    void (async () => {
      try {
        const result = await window.electronAPI.readPreferences()
        if (!isCurrentAccount()) return
        const prefs = JSON.parse(result.content || '{}') as { name?: unknown }
        const legacyName = typeof prefs.name === 'string' ? prefs.name : ''
        // POO-487: fill-if-null PATCH + local retirement — the tested contract
        // lives in identity-migration.ts; a failed PATCH retries next launch.
        const outcome = await runLegacyNameMigration({
          legacyName,
          serverDisplayName: currentAdminUser?.displayName ?? null,
          updateProfile: async displayName => {
            const patched = await window.electronAPI.adminUpdateMyProfile(displayName)
            // Review C1: the awaited PATCH does not own the session — drop a
            // superseded account's receipt before ANY state write.
            if (!isCurrentAccount()) return patched
            if (patched.success) {
              setMyProfile(patched.profile)
              setCurrentAdminUser(prev => (prev
                ? { ...prev, displayName: patched.profile.displayName, avatarUrl: patched.profile.avatarUrl }
                : prev))
            }
            return patched
          },
          clearLegacyName: async () => {
            try {
              await window.electronAPI.writePreferences(JSON.stringify({ name: '', updatedAt: Date.now() }))
            } catch (error) {
              // Review D7: the retirement failure is no longer fully silent —
              // one diagnostic line (the migration still retries next launch).
              console.warn('[App] legacy prefs.name retirement failed:', error instanceof Error ? error.message : error)
            }
          },
        })
        if (!isCurrentAccount()) return
        if (outcome === 'patch-failed-retry-next-launch') {
          // Allow the next signed-in launch to retry: reset for THIS account's
          // next app start (the ref only guards one attempt per mount cycle).
          prefsNameMigrationRunRef.current = false
        }
      } catch {
        // Silent by contract — a failed migration retries on the next launch.
        prefsNameMigrationRunRef.current = false
      }
    })()
    // displayName is read ONCE per signed-in account on purpose: the migration
    // is a one-shot per launch (a later receipt refresh must not re-trigger it;
    // the ref + catch already own the retry discipline).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentAdminUser?.userId])

  // Load (and reload after login/account change) the profile projection.
  // Best-effort: a failed read keeps the previous state; surfaces fall back
  // to the user receipt until the next successful read.
  useEffect(() => {
    const accountId = currentAdminUser?.userId ?? null
    if (!accountId) {
      setMyProfile(null)
      return
    }
    let cancelled = false
    window.electronAPI.adminGetMyProfile()
      .then(result => {
        // Review D7: the extra self-comparison here compared the SAME render's
        // closure values (always false — never fired). `cancelled` IS the
        // fence: the effect re-runs per account change and the cleanup flips
        // it, so a superseded account's late profile never lands.
        if (cancelled || !result.success) return
        setMyProfile(result.profile)
      })
      .catch(() => {
        // Identity display degrades to the login receipt; never surfaces.
      })
    return () => { cancelled = true }
  }, [currentAdminUser?.userId])
  /**
   * A4 account-session epoch (P70-BOOT-03): bumped whenever the authenticated
   * session ends or is invalidated (auth failure, logout, reset). Async flows
   * capture it before their first await and re-check before publishing, so a
   * late receipt computed for a superseded account can never land over newer
   * state (same gate pattern as the A1 login session owner fence).
   */
  const accountSessionEpochRef = useRef(0)
  const startupReadRecoveryRef = useRef<'idle' | 'pending' | 'failed'>('idle')
  const invalidateAccountSession = useCallback(() => {
    accountSessionEpochRef.current += 1
    startupReadRecoveryRef.current = 'idle'
  }, [])

  // Narrow-viewport surface boundary (Review R31/R32): the route-scoped
  // narrow guard and the Home-only narrow rendering boundary live inside the
  // ready shell (TabShell/TabContent, provider-owned hydrated route), so the
  // lifecycle screens below are NEVER blocked by the unhydrated ambient tab
  // atom. The narrow viewport only drives retained-preview cleanup here.
  const narrowViewport = useNarrowViewport()
  const productSpaceRefreshGenerationRef = useRef(0)
  const invalidateProductSpaceDeepLinkRefresh = useCallback(() => {
    productSpaceRefreshGenerationRef.current += 1
  }, [])
  const productSpace = useProductSpaceContextState()
  // Stable access for callbacks defined before the hook value settles; the
  // object identity changes every render but the ref always tracks the latest.
  const productSpaceRef = useRef(productSpace)
  productSpaceRef.current = productSpace
  const {
    bootstrap: bootstrapProductSpace,
    // POO-313: session exits that must KEEP the per-account space memory
    // (logout, auth failure) use the memory-preserving teardown; the full
    // clear (contract-incompatible teardown, app reset) stays on
    // clearProductSpaceAccount.
    resetAccountState: resetProductSpaceAccountState,
    clearAccount: clearProductSpaceAccount,
    refreshProductSpaces,
    refreshProductSpacesIfStale,
    retryBootstrap: retryProductSpaceBootstrap,
    requestSwitch,
    confirmStopAndSwitch,
    retryFailedStops,
    retryTargetLoad,
    cancelSwitch,
    stopSwitchExecution,
    dismissTargetAccessLost,
  } = productSpace
  // Derive connection default model override from the default LLM connection
  const defaultConnection = useMemo(() => {
    return llmConnections.find(c => c.slug === defaultLlmConnectionSlug) ?? null
  }, [llmConnections, defaultLlmConnectionSlug])

  const chatAccessStatus = useMemo<ChatAccessStatus | null>(() => {
    if (runtimeChatAccessIssue) {
      return {
        issue: runtimeChatAccessIssue,
        ...(runtimeChatAccessIssue === 'quota-exhausted' && runtimeQuotaResetAt !== undefined
          ? { quotaResetAt: runtimeQuotaResetAt }
          : {}),
        // POO-177 QUOTA-01: the manual refresh entry exists only for a latch
        // whose failing send provably rode the admin-managed connection of
        // the trusted space (the source lease). BYOK 402s, unknown sources
        // and true HTTP-429 period latches keep their existing paths.
        refreshable: isManagedBillingIssue(runtimeChatAccessIssue) && billingLatchLease.source === 'admin-managed',
      }
    }
    if (llmConnectionsLoaded && llmConnections.length === 0) {
      // POO-144: an empty list is only "no AI service" once the space-scoped
      // sync is neither in flight nor failed-and-awaiting-retry.
      if (aiConfigSyncPhase === 'syncing') {
        return { issue: 'ai-config-syncing' }
      }
      if (aiConfigSyncPhase === 'failed') {
        return { issue: 'ai-config-sync-failed' }
      }
      return { issue: 'no-ai-service' }
    }
    return null
  }, [aiConfigSyncPhase, llmConnections.length, llmConnectionsLoaded, runtimeChatAccessIssue, runtimeQuotaResetAt, billingLatchLease])

  // U4: a stable mirror for callbacks that must test the CURRENT access
  // block at fire time (the deep-link auto-send fires from a setTimeout —
  // a render-closure value would be stale by then).
  const chatAccessStatusRef = useRef<ChatAccessStatus | null>(chatAccessStatus)
  chatAccessStatusRef.current = chatAccessStatus
  runtimeChatAccessIssueRef.current = runtimeChatAccessIssue

  // Journey #1: a billing block belongs to the space whose admission surface
  // produced it. A committed PRODUCT-SPACE switch discards it (the new space
  // re-adjudicates on its own first send); account exits clear the whole latch
  // in resetAccountScopedClientState. Merely opening the Browser and coming
  // back, or switching workspace tabs, never touches this state — the block
  // stands until a space/account boundary or a real server answer replaces it.
  const billingResetSpaceIdRef = useRef<string | null>(null)
  useEffect(() => {
    const prevSpaceId = billingResetSpaceIdRef.current
    const nextSpaceId = productSpace.activeProductSpaceId ?? null
    billingResetSpaceIdRef.current = nextSpaceId
    if (prevSpaceId !== null && prevSpaceId !== nextSpaceId) {
      // POO-177: a space switch discards the whole billing latch (managed
      // classes and the period quota with its reset fact alike) — the new
      // space re-adjudicates on its own first send. POO-415 review: the
      // account-disabled class that used to keep standing across a switch is
      // gone — an ACCOUNT_DISABLED verdict now ends the login session through
      // the shared auth-failure flow instead of latching a banner.
      commitBillingLatch(null)
      resetBillingLatchLease()
    }
  }, [productSpace.activeProductSpaceId, commitBillingLatch, resetBillingLatchLease])

  // POO-177 QUOTA-01: the source lease for a billing block that arrived on
  // the session event stream. Same canonical evidence rule as
  // captureSendAttempt — the session's ACTUAL admin-managed connection inside
  // the committed space proves the Admin refresh's reach — but resolved from
  // the session metadata at failure time, because an in-turn rejection has no
  // renderer-captured send attempt to consume. Declared before the event
  // subscription effect below consumes it.
  const resolveSessionBillingLease = useCallback((sessionId: string): BillingLatchSourceLease => {
    const meta = store.get(sessionMetaMapAtom).get(sessionId)
    const connectionSlug = meta?.llmConnection
    const connection = connectionSlug ? llmConnections.find(item => item.slug === connectionSlug) : undefined
    const activeSpaceId = productSpaceRef.current.activeProductSpaceId ?? null
    return {
      source: connection?.managedBy === 'admin' && activeSpaceId ? 'admin-managed' : 'unknown',
      sessionId,
      connectionSlug,
      productSpaceId: activeSpaceId,
      accountId: currentAdminUserIdRef.current,
    }
  }, [store, llmConnections])

  // POO-177 QUOTA-01: a turn the server terminated with a structured billing
  // rejection — a blocked admission on the post-persist error event, a
  // provider 402 on the in-stream typed_error — drives the SAME latch write
  // (commitBillingLatch + lease) a synchronously rejected send does. The
  // shared applier no-ops on anything that is not a billing block.
  const applyEventBillingBlockForSession = useCallback((sessionId: string, classification: SessionBillingErrorClassification | undefined) => {
    applyEventBillingBlock(sessionId, classification, {
      setBillingLatch: commitBillingLatch,
      onBindBillingLease: bindBillingLatchLease,
      resolveLease: () => resolveSessionBillingLease(sessionId),
    })
  }, [commitBillingLatch, bindBillingLatchLease, resolveSessionBillingLease])

  const [menuNewChatTrigger, setMenuNewChatTrigger] = useState(0)
  // Session selection state — declared with the other account-scoped state so
  // the per-account reset helper below can clear it.
  const [sessionSelection, setSession] = useSession()
  // Permission requests per session (queue to handle multiple concurrent requests)
  const [pendingPermissions, setPendingPermissions] = useState<Map<string, PermissionRequest[]>>(new Map())
  // Credential requests per session (queue to handle multiple concurrent requests)
  const [pendingCredentials, setPendingCredentials] = useState<Map<string, CredentialRequest[]>>(new Map())
  // Pending agent questions per session (request_user_input).
  // At most one per session — a new requestId replaces the previous entry.
  // Survives refresh/restart via Session.pendingQuestion hydration.
  // State model: realtime events are authoritative; session snapshots only
  // fill holes (an existing entry is never downgraded by an in-flight fetch);
  // resolutions are requestId-guarded so a stale resolution never deletes a
  // newer card.
  const [pendingQuestions, setPendingQuestions] = useState<Map<string, QuestionRequest>>(new Map())
  // Terminal markers (resolved requestIds / deleted sessions): an in-flight
  // session snapshot whose payload is OLDER than a local resolution or
  // deletion must never re-fill the hole that the newer realtime event made.
  const pendingQuestionGuardRef = useRef(new PendingQuestionTerminalGuard())
  // Synchronous mirror: snapshot reducers must apply against the CURRENT map
  // inside the guard scope (before endSnapshot), not during a later render.
  const pendingQuestionsRef = useRef(pendingQuestions)
  const applyPendingQuestions = useCallback((updater: (prev: Map<string, QuestionRequest>) => Map<string, QuestionRequest>) => {
    const next = updater(pendingQuestionsRef.current)
    pendingQuestionsRef.current = next
    setPendingQuestions(next)
    return next
  }, [])
  // POO-567 (D4/Q7-C): the model's plan-mode confirmation capsules per
  // session. At most one per session — a new requestId replaces the previous
  // entry. Survives refresh/restart via Session.pendingPlanModeRequest
  // hydration (same snapshot discipline as pendingQuestions above, minus the
  // answer payload — so the terminal guard is a plain requestId set).
  const [pendingPlanModeRequests, setPendingPlanModeRequests] = useState<Map<string, PendingPlanModeRequest>>(new Map())
  const pendingPlanModeRequestGuardRef = useRef(new PendingPlanModeRequestTerminalGuard())
  // Draft composer state per session (text + attachment refs), preserved across mode
  // switches, conversation changes, and app restarts. Using a ref avoids re-renders
  // during typing; attachments are stored as lightweight refs (path + name) and
  // hydrated via readFileAttachment() on session switch.
  const sessionDraftsRef = useRef<Map<string, SessionDraft>>(new Map())
  // Unified session options for all session-scoped settings
  const [sessionOptions, setSessionOptions] = useState<Map<string, SessionOptions>>(new Map())

  // Theme state (app-level only)
  const [appTheme, setAppTheme] = useState<ThemeOverrides | null>(null)
  // Reset confirmation dialog
  const [showResetDialog, setShowResetDialog] = useState(false)
  // POO-196 追加轮 D-D 1: the create-project dialog is hosted ONCE here so
  // both entries (account/space menu + select screen) open the same instance
  // and its submit/recovery state outlives menu close.
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const handleOpenCreateProject = useCallback(() => setCreateProjectOpen(true), [])

  // Auto-update state
  const updateChecker = useUpdateChecker()

  // Splash screen state - tracks when app is fully ready (all data loaded)
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null)
  const [splashExiting, setSplashExiting] = useState(false)
  const [splashHidden, setSplashHidden] = useState(false)

  // POO-468 review m7: the notificationsEnabledAtom mirror is GONE — the
  // master switch lives in the shared config and is read at send time by the
  // main process (its single notification exit); nothing in the renderer
  // gates on a mirrored value anymore.

  // Sources and skills for badge extraction
  const sources = useAtomValue(sourcesAtom)
  const skills = useAtomValue(skillsAtom)

  // Compute if app is fully ready (all data loaded)
  const isFullyReady = appState === 'ready' && sessionsLoaded

  // Trigger splash exit animation when fully ready
  useEffect(() => {
    if (isFullyReady && !splashExiting) {
      setSplashExiting(true)
    }
  }, [isFullyReady, splashExiting])

  // POO-420 A2: once the shell is fully ready (sessions included), load the
  // renderer Sentry SDK on the first idle callback — the shared scheduler
  // (lib/schedule-idle) the pinyin preload at the bottom of main.tsx uses too
  // (round 2 B4 merged the two copies). Fire-and-forget: the facade
  // idempotently memoizes the load (and C2's retry timer retries it after a
  // failed attempt, so this idle call is best-effort), everything reported
  // earlier replays once the SDK is up, and what reaches the wire is decided
  // by the main process's transport gate — the "发送错误报告" toggle never
  // gates sends from here.
  useEffect(() => {
    if (!isFullyReady) return
    scheduleIdleWork(() => {
      void loadErrorReporting()
    })
  }, [isFullyReady])

  // Handler for when splash exit animation completes
  const handleSplashExitComplete = useCallback(() => {
    setSplashHidden(true)
  }, [])

  // Apply theme via hook (injects CSS variables)
  // shikiTheme is passed to ShikiThemeProvider to ensure correct syntax highlighting
  // theme for dark-only themes in light system mode
  const { shikiTheme, isDark } = useTheme({ appTheme })

  // Ref for sessionOptions to access current value in event handlers without re-registering
  const sessionOptionsRef = useRef(sessionOptions)
  // Keep ref in sync with state
  useEffect(() => {
    sessionOptionsRef.current = sessionOptions
  }, [sessionOptions])

  // POO-421 B1: the per-session text-delta coalescer. Its applier routes into
  // the event effect's `commitAgentEvent` through a ref (the commit function
  // lives inside the event effect where handleEffects/handoffEventTypes are
  // defined), so a merged delta goes through the EXACT same commit path as a
  // non-deferred event. The instance survives re-renders; buffers land on
  // unmount (flushAll).
  // Review L2: the initial value THROWS — the event effect wires the ref
  // before it registers onSessionEvent, so a silent no-op here would eat a
  // whole buffer via landBuffer's delete-then-apply instead of exposing the
  // unreachable path. (Placed above resetAccountScopedClientState because
  // that teardown closes over dropAllTextDeltas — review L1.)
  const commitTextDeltaRef = useRef<(event: TextDeltaEvent) => void>(() => {
    throw new Error('commitTextDeltaRef applied before the event effect wired it')
  })
  const { schedule: scheduleTextDelta, flush: flushTextDeltas, drop: dropTextDeltas, dropAll: dropAllTextDeltas } = useTextDeltaCoalescer(
    (event) => commitTextDeltaRef.current(event),
  )
  // Event processor hook - handles all agent events through pure functions.
  // (Placed above resetAccountScopedClientState because that teardown closes
  // over clearLateDeltaTargets — same ordering constraint as dropAllTextDeltas.)
  const { processAgentEvent, clearStreamingState, clearLateDeltaTargets } = useEventProcessor()

  /**
   * Clears every account-scoped renderer projection (P70-BOOT-03): session
   * atoms, the pending permission/credential/question prompts, per-session
   * options and drafts, the catalog-derived sources/skills projections, and
   * the workspace/LLM connection projections read by the shell context. Old
   * directory and circle page state must never survive an account switch
   * into the next account's shell — all three account exits (auth failure,
   * logout, reset) funnel through here so their teardown stays symmetric.
   * The ProductSpace hook state keeps its own dedicated exits
   * (POO-313: resetProductSpaceAccountState for logout/auth failure — it
   * keeps the per-account space memory — and clearProductSpaceAccount for
   * the reset, which must truly forget).
   */
  const resetAccountScopedClientState = useCallback(() => {
    // POO-421 B1 (review L1): every session atom is about to be evicted with
    // the account — DISCARD the pending text-delta buffers instead of
    // flushing them: ~100 ms later a flush would land text onto deleted
    // atoms, and commitAgentEvent seeing `null` would create an empty
    // processing session and re-add its atom (a ghost session). Drop, not
    // flush: this text belongs to the account that is leaving.
    dropAllTextDeltas()
    // POO-421: the late-delta targets are renderer-only pointers into the
    // session atoms being evicted with the account — clear them all.
    clearLateDeltaTargets()
    // A4 P3-4: initializeSessionsAtom already rewrites sessionMetaMapAtom and
    // sessionIdsAtom (and evicts stale atom-family entries) — the redundant
    // store.set pair that used to follow it is gone.
    initializeSessions([])
    store.set(sourcesAtom, [])
    store.set(skillsAtom, [])
    setPendingPermissions(new Map())
    setPendingCredentials(new Map())
    applyPendingQuestions(() => new Map())
    // POO-567 review P2-5: the plan-mode capsule follows the same logout
    // discipline as pendingQuestions — the leaving account's pending ask
    // never leaks into the next one.
    setPendingPlanModeRequests(new Map())
    setSessionOptions(new Map())
    sessionDraftsRef.current.clear()
    setSession({ selected: null })
    commitBillingLatch(null)
    resetBillingLatchLease()
    // POO-144: the leaving account's in-flight scoped sync must not publish
    // into the next one — bump the epoch (its receipt is dropped) and reset
    // the banner state machine to idle.
    aiConfigSyncEpochRef.current += 1
    setAiConfigSyncPhase('idle')
    setWorkspaces([])
    setWindowWorkspaceId(null)
    setLlmConnections([])
    setLlmConnectionsLoaded(false)
    setDefaultLlmConnectionSlug(undefined)
    setWorkspaceDefaultLlmConnection(undefined)
    // A stale committed-switch record of the previous account must never
    // drive the next account's rollback window.
    lastCommittedSwitchRef.current = null
    // POO-368 FIX4 P1-1 (contract ⑪'s account dimension): the project-context
    // list caches (files/trash + facts) die with the account — entries and
    // in-flight requests are dropped and the family GENERATION bumps (FIX7
    // F-A: the mutation epochs are per-key and die with the wipe), so a
    // same-`ws::ps` account switch never flashes the previous account's rows
    // and a pre-switch in-flight list response is discarded at apply time
    // instead of publishing into the next account's cache.
    resetProjectContextListCaches()
    // U12 (product-closure 2026-10-27): embedded browser panes are account-
    // scoped surfaces — a pane kept alive across a logout/account switch would
    // carry the previous account's pages into the next one. The IPC method is
    // delivered by the B batch (preload + main); the optional call tolerates
    // bundles where it does not exist yet. The clear-storage step may rethrow
    // after instances are already destroyed — logout must not surface that
    // as an unhandled rejection.
    ;(window.electronAPI as { browserPaneDestroyAll?: () => Promise<void> } | undefined)
      ?.browserPaneDestroyAll?.()
      ?.catch(() => undefined)
    // POO-487 review D1: cached avatar bytes were read under the leaving
    // account's session bearer — they die with the session (old-account
    // images never survive into the next account's surfaces).
    clearAvatarImageCacheForAccountChange()
  }, [
    applyPendingQuestions,
    clearLateDeltaTargets,
    commitBillingLatch,
    dropAllTextDeltas,
    initializeSessions,
    resetBillingLatchLease,
    setDefaultLlmConnectionSlug,
    setLlmConnections,
    setLlmConnectionsLoaded,
    setSession,
    setWindowWorkspaceId,
    setWorkspaces,
    setWorkspaceDefaultLlmConnection,
    store,
  ])

  const applyPermissionModeState = useCallback((sessionId: string, state: PermissionModeState, source: 'event' | 'reconcile') => {
    setSessionOptions(prev => {
      const next = new Map(prev)
      const current = next.get(sessionId) ?? defaultSessionOptions
      const currentVersion = current.permissionModeVersion ?? -1

      if (state.modeVersion < currentVersion) {
        window.electronAPI.debugLog(
          '[ModeSync] Ignoring stale permission mode update',
          { sessionId, source, incoming: state.modeVersion, current: currentVersion }
        )
        return prev
      }

      if (
        state.modeVersion === currentVersion &&
        current.permissionMode !== state.permissionMode
      ) {
        window.electronAPI.debugLog(
          '[ModeSync] Equal modeVersion with differing mode detected, applying and requesting reconciliation',
          {
            sessionId,
            source,
            modeVersion: state.modeVersion,
            currentMode: current.permissionMode,
            incomingMode: state.permissionMode,
          }
        )
      }

      next.set(sessionId, {
        ...current,
        permissionMode: state.permissionMode,
        // POO-565: the authoritative state carries the plan overlay too
        // (absent on legacy payloads → keep the current value).
        ...(state.planMode !== undefined ? { planMode: state.planMode } : {}),
        permissionModeVersion: state.modeVersion,
      })
      return next
    })
  }, [])

  const reconcilePermissionModeState = useCallback(async (sessionId: string, isSessionCurrent?: () => boolean) => {
    try {
      const state = await window.electronAPI.getSessionPermissionModeState(sessionId)
      // P3-1 (P70-BOOT-03): the optional session guard closes the tail after
      // the await — a superseded account session's reconcile never writes the
      // old session's options back into the cleared projections.
      if (isSessionCurrent && !isSessionCurrent()) return
      if (!state) return
      applyPermissionModeState(sessionId, state, 'reconcile')
    } catch (error) {
      window.electronAPI.debugLog('[ModeSync] Failed to reconcile permission mode', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [applyPermissionModeState])

  // =========================================================================
  // POO-134 Goal projection state (event stream + hydration, one revision gate)
  // =========================================================================

  /**
   * Single revision gate for a session's Goal projection. BOTH the
   * goal_projection event stream and the sessions:goalProjection hydration
   * pull land in applyGoalProjectionAtom: a projection with `revision <=`
   * the highest seen is DROPPED, so a stale terminal event for Goal A can
   * never clobber Goal B and a slow hydration receipt never regresses a
   * fresher event. A new Goal (different id) resets the panel to collapsed;
   * ANY accepted projection ends an armed-but-unsent 目标模式 intent — once
   * the server authoritatively claims the session the start intent has done
   * its job, and the menu keeps its selected look via `armed || !!goal`.
   */
  const applyGoalProjection = useCallback((sessionId: string, projection: GoalProjection) => {
    store.set(applyGoalProjectionAtom, sessionId, projection)
  }, [store])

  /** Hydration pull for late joiners (open/refresh/reconnect) — mirrors reconcilePermissionModeState. */
  const reconcileGoalProjection = useCallback(async (sessionId: string, isSessionCurrent?: () => boolean) => {
    try {
      const projection = await window.electronAPI.getGoalProjection(sessionId)
      if (isSessionCurrent && !isSessionCurrent()) return
      if (!projection) return
      applyGoalProjection(sessionId, projection)
    } catch (error) {
      window.electronAPI.debugLog('[Goal] Failed to reconcile goal projection', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [applyGoalProjection])

  // =========================================================================
  // POO-481 U6 Plan projection state (event stream + hydration, one revision gate)
  // =========================================================================

  /**
   * Single revision gate for a session's task-list (plan) projection — the
   * goal gate's mirror (POO-481): BOTH the plan_projection event stream and
   * the sessions:planProjection hydration pull land in
   * applyPlanProjectionAtom; a projection with `revision <=` the highest seen
   * is DROPPED, so a stale event never regresses live progress and a slow
   * hydration receipt never clobbers a fresher turn's list.
   */
  const applyPlanProjection = useCallback((sessionId: string, projection: PlanProjection) => {
    store.set(applyPlanProjectionAtom, sessionId, projection)
  }, [store])

  /** Hydration pull for late joiners (open/refresh/reconnect) — mirrors reconcileGoalProjection. */
  const reconcilePlanProjection = useCallback(async (sessionId: string, isSessionCurrent?: () => boolean) => {
    try {
      const projection = await window.electronAPI.getPlanProjection(sessionId)
      if (isSessionCurrent && !isSessionCurrent()) return
      if (!projection) return
      applyPlanProjection(sessionId, projection)
    } catch (error) {
      window.electronAPI.debugLog('[Plan] Failed to reconcile plan projection', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [applyPlanProjection])

  const syncSessionOptionsFromSession = useCallback((session: Session) => {
    setSessionOptions(prev => {
      const next = new Map(prev)
      const current = next.get(session.id)
      const merged = {
        ...defaultSessionOptions,
        ...current,
        permissionMode: session.permissionMode ?? defaultSessionOptions.permissionMode,
        // POO-565 review P2-5: the DTO's plan overlay seeds the option too.
        planMode: session.planMode === true ? true : undefined,
        thinkingLevel: session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
      }

      const hasNonDefaultMode = merged.permissionMode !== defaultSessionOptions.permissionMode
      const hasNonDefaultPlanMode = merged.planMode === true
      const hasNonDefaultThinking = merged.thinkingLevel !== DEFAULT_THINKING_LEVEL

      if (!hasNonDefaultMode && !hasNonDefaultPlanMode && !hasNonDefaultThinking && merged.permissionModeVersion == null) {
        next.delete(session.id)
      } else {
        next.set(session.id, merged)
      }

      return next
    })
  }, [])

  const refreshSessionFromServer = useCallback(async (sessionId: string): Promise<'refreshed' | 'preserved_stale_messages' | 'failed'> => {
    // SNAPSHOT LIFECYCLE: the guard scope opens BEFORE the RPC is issued and
    // closes after the payload has been applied synchronously — terminal
    // markers are pinned for the whole in-flight window.
    // A4 P3 tail (left for N1, now closed): the reconcile below is fenced to
    // the account session that issued the refresh, so a superseded account's
    // late permission-mode receipt never writes back into the cleared
    // projections.
    const capturedEpoch = accountSessionEpochRef.current
    try {
      let outcome: 'refreshed' | 'preserved_stale_messages' | 'failed' = 'refreshed'
      await applySnapshotUnderGuard(
        pendingQuestionGuardRef.current,
        () => window.electronAPI.getSessionMessages(sessionId),
        fresh => {
          if (!fresh) {
            outcome = 'failed'
            return
          }
          const prevSession = store.get(sessionAtomFamily(sessionId))
          const preservedStaleMessages = !!prevSession && prevSession.messages.length > 0 && (!fresh.messages || fresh.messages.length === 0)
          const nextSession = preservedStaleMessages
            ? { ...fresh, messages: prevSession.messages }
            : fresh

          // POO-421 B1: land pending text deltas BEFORE the fresh snapshot
          // replaces the session — a deferred buffer landing AFTER the
          // replace would append old-stream text onto the refreshed session.
          flushTextDeltas(sessionId)
          clearStreamingState(sessionId)
          replaceLoadedSession(nextSession)
          syncSessionOptionsFromSession(nextSession)
          // Opening/refreshing a session fills a MISSING pending question from
          // the snapshot — an existing entry (fresher realtime state) is never
          // downgraded by the fetch.
          applyPendingQuestions(prev => syncPendingQuestionFromSession(prev, nextSession, pendingQuestionGuardRef.current))
          // POO-567: the plan-mode capsule hydrates the same way — fill a
          // MISSING entry only; a fresher realtime state is never downgraded.
          setPendingPlanModeRequests(prev => syncPendingPlanModeRequestFromSession(prev, nextSession, pendingPlanModeRequestGuardRef.current))
          void reconcilePermissionModeState(sessionId, () => accountSessionEpochRef.current === capturedEpoch)
          // POO-134: hydrate the Goal projection for late joiners (open/refresh).
          void reconcileGoalProjection(sessionId, () => accountSessionEpochRef.current === capturedEpoch)
          // POO-481 U6: same pull for the task-list (plan) projection.
          void reconcilePlanProjection(sessionId, () => accountSessionEpochRef.current === capturedEpoch)
          if (preservedStaleMessages) outcome = 'preserved_stale_messages'
        },
      )
      return outcome
    } catch (err) {
      console.error(`[App] Failed to refresh session ${sessionId}:`, err)
      return 'failed'
    }
  }, [clearStreamingState, flushTextDeltas, replaceLoadedSession, syncSessionOptionsFromSession, reconcilePermissionModeState, reconcileGoalProjection, reconcilePlanProjection, store])

  // POO-415: the ready effect and the space-context effect both load the
  // session list in the same commit — concurrent loads for the SAME space
  // context version share one in-flight promise so `sessions:get` fires once
  // per context. A settled load (or the internal rollback retry, which clears
  // the entry first) always starts a fresh one, and a load for a NEW context
  // version never joins an older one. POO-415 review: the account session
  // epoch rides the key too — an in-flight load of a superseded account must
  // never be joined by (or serve) the new account's shell entry.
  const sessionsLoadInFlightRef = useRef<{ contextVersion: number; accountSessionEpoch: number; promise: Promise<void> } | null>(null)
  // The rollback retries live inside runSessionListLoad but must start a
  // FRESH wrapped load; the ref breaks the wrapper↔body reference cycle.
  const loadSessionsFromServerRef = useRef<() => Promise<void>>(() => Promise.resolve())

  const runSessionListLoad = useCallback(async () => {
    // P70-BOOT-03 epoch fence: a session-list receipt computed for an account
    // session that has since ended (auth failure/logout/reset) is dropped —
    // the next account's shell entry reloads its own list.
    const capturedEpoch = accountSessionEpochRef.current
    setSessionLoadError(null)

    // SNAPSHOT LIFECYCLE: the guard scope opens BEFORE the list RPC and
    // closes after the snapshot has been applied synchronously.
    // The runtime enforces the committed ProductSpace: sessions bound to
    // other spaces never cross the sessions:list boundary.
    let loadedSessions: Session[] = []
    try {
      await applySnapshotUnderGuard(
        pendingQuestionGuardRef.current,
        () => window.electronAPI.getSessions(),
        sessions => {
          // Account session ended while the fetch was in flight: publish
          // nothing for the superseded account.
          if (accountSessionEpochRef.current !== capturedEpoch) return
          loadedSessions = sessions
          // Initialize per-session atoms and metadata map
          // NOTE: No sessionsAtom used - sessions are only in per-session atoms
          // Journey #1 (review R2 N1): space transitions clear the billing
          // block latch — the same sweep must preserve billing-blocked drafts
          // so the restore prompt is reachable once the block lifts. Account
          // resets (resetAccountScopedClientState) deliberately omit the flag.
          // POO-421 B1 (review L1): this is the whole-population rewrite of
          // the LOADING path — account/space switches, but also a same-space
          // in-window workspace switch and a plain load retry all re-enter
          // here. The other two rewrites bypass this callback: the
          // session_created fallback below and resetAccountScopedClientState.
          // The `initializeSessions` right below replaces the
          // in-memory session population WHOLESALE with the server list, and
          // the pending text-delta buffers are a subset of exactly the
          // sessions being replaced — so DISCARDING them first (drop, not
          // flush) is correct in both directions: every surviving session is
          // re-initialized from the server snapshot anyway, while flushing
          // would land text onto atoms the new list evicts (and
          // commitAgentEvent seeing `null` would re-create an empty
          // processing session — a ghost in the shell).
          dropAllTextDeltas()
          // POO-421: the population rewrite replaces the transcript every
          // target points into — clear all late-delta targets with it.
          clearLateDeltaTargets()
          initializeSessions(loadedSessions, { keepBillingDrafts: true })

          // Hydrate pending agent questions from the snapshot — fill holes
          // only: entries that already exist came from fresher realtime
          // events and are never downgraded by the list fetch.
          applyPendingQuestions(prev => {
            let next = prev
            for (const session of loadedSessions) {
              next = syncPendingQuestionFromSession(next, session, pendingQuestionGuardRef.current)
            }
            return next
          })
          // POO-567: hydrate the plan-mode capsules from the same snapshot.
          setPendingPlanModeRequests(prev => {
            let next = prev
            for (const session of loadedSessions) {
              next = syncPendingPlanModeRequestFromSession(next, session, pendingPlanModeRequestGuardRef.current)
            }
            return next
          })
        },
      )

      // Initialize unified sessionOptions from session data
      // P70-BOOT-03: the superseded receipt never reaches the ready state.
      if (accountSessionEpochRef.current !== capturedEpoch) return
      const optionsMap = new Map<string, SessionOptions>()
      for (const s of loadedSessions) {
        // POO-363 规则 01: "deviation from default" is judged against the
        // shared default constant, not a hardcoded mode.
        // POO-565 review P2-5: the DTO's plan overlay counts as a deviation
        // too — a session created with the overlay ON keeps it after reload.
        const hasNonDefaultMode = s.permissionMode && s.permissionMode !== DEFAULT_PERMISSION_MODE
        const hasNonDefaultPlanMode = s.planMode === true
        const hasNonDefaultThinking = s.thinkingLevel && s.thinkingLevel !== DEFAULT_THINKING_LEVEL
        if (hasNonDefaultMode || hasNonDefaultPlanMode || hasNonDefaultThinking) {
          optionsMap.set(s.id, {
            permissionMode: s.permissionMode ?? DEFAULT_PERMISSION_MODE,
            ...(s.planMode === true ? { planMode: true } : {}),
            thinkingLevel: s.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
          })
        }
      }
      setSessionOptions(optionsMap)

      await Promise.allSettled(
        loadedSessions.map((s) => {
          const isCurrent = () => accountSessionEpochRef.current === capturedEpoch
          return Promise.allSettled([
            reconcilePermissionModeState(s.id, isCurrent),
            // POO-134: hydrate each session's Goal projection on first list load.
            reconcileGoalProjection(s.id, isCurrent),
            // POO-481 U6: same pull for the task-list (plan) projection.
            reconcilePlanProjection(s.id, isCurrent),
          ])
        })
      )

      // P3-1: the reconcile tail is fenced too — the superseded receipt never
      // reaches the ready publication.
      if (accountSessionEpochRef.current !== capturedEpoch) return
      setSessionsLoaded(true)

      if (initialSessionId && windowWorkspaceId) {
        const session = loadedSessions.find(s => s.id === initialSessionId)
        if (session) {
          navigate(routes.view.allSessions(session.id))
        }
      }
    } catch (err) {
      console.error('[App] Failed to load sessions:', err)
      // A superseded account's failure receipt neither rolls back nor
      // replaces the shell with an error screen.
      if (accountSessionEpochRef.current !== capturedEpoch) return
      const transportState = await window.electronAPI.getTransportConnectionState().catch(() => null)

      if (shouldTreatSessionLoadFailureAsTransportFallback(transportState)) {
        console.error('[App] Treating session load failure as transport fallback:', transportState)
        setSessionsLoaded(true)
        setSessionLoadError(null)
        return
      }

      // A target projection that fails right after a committed switch is a
      // half-switched surface: the trusted reverse transaction back to the
      // frozen origin space runs automatically — the user never has to
      // discover a manual rollback. If the reverse transaction itself fails,
      // the safe error screen with the manual rollback action remains.
      const committedSwitch = lastCommittedSwitchRef.current
      if (
        committedSwitch
        && Date.now() - committedSwitch.at < ROLLBACK_WINDOW_MS
      ) {
        const rolledBack = await productSpaceRef.current.rollbackToOrigin(committedSwitch.from)
          .catch(() => false)
        if (rolledBack) {
          lastCommittedSwitchRef.current = null
          setSessionLoadError(null)
          setSessionsLoaded(false)
          // POO-415: drop this (failed) load's single-flight entry first so
          // the retry starts a fresh load instead of joining itself.
          sessionsLoadInFlightRef.current = null
          void loadSessionsFromServerRef.current()
          return
        }
      }

      setSessionLoadError(formatSessionLoadFailure(err))
      setSessionsLoaded(true)
    }
  }, [clearLateDeltaTargets, dropAllTextDeltas, initializeSessions, initialSessionId, reconcilePermissionModeState, reconcileGoalProjection, reconcilePlanProjection, windowWorkspaceId])

  // POO-415: single-flight wrapper — see sessionsLoadInFlightRef above.
  const loadSessionsFromServer = useCallback(async () => {
    const contextVersion = productSpaceRef.current.contextVersion
    const accountSessionEpoch = accountSessionEpochRef.current
    const inFlight = sessionsLoadInFlightRef.current
    if (
      inFlight
      && inFlight.contextVersion === contextVersion
      && inFlight.accountSessionEpoch === accountSessionEpoch
    ) return inFlight.promise
    const promise = runSessionListLoad()
    sessionsLoadInFlightRef.current = { contextVersion, accountSessionEpoch, promise }
    void promise.catch(() => {}).finally(() => {
      if (sessionsLoadInFlightRef.current?.promise === promise) {
        sessionsLoadInFlightRef.current = null
      }
    })
    return promise
  }, [runSessionListLoad])
  loadSessionsFromServerRef.current = loadSessionsFromServer

  // Any OTHER failing target projection (skills, sources, …) triggers the
  // same automatic reverse transaction — never a half-loaded ready shell.
  useEffect(() => {
    return onTargetProjectionFailure(() => {
      const committedSwitch = lastCommittedSwitchRef.current
      if (!committedSwitch) return
      if (Date.now() - committedSwitch.at >= ROLLBACK_WINDOW_MS) return
      const entry = committedSwitch
      lastCommittedSwitchRef.current = null
      void productSpaceRef.current.rollbackToOrigin(entry.from)
        .then(rolledBack => {
          if (!rolledBack) throw new Error('rollback failed')
          setSessionLoadError(null)
          setSessionsLoaded(false)
          // POO-415: the failed load's entry must not absorb its own retry.
          sessionsLoadInFlightRef.current = null
          void loadSessionsFromServerRef.current()
        })
        .catch(() => {
          // The automatic rollback failed: restore the window so the safe
          // error screen with the manual rollback action takes over.
          lastCommittedSwitchRef.current = entry
          toast.error(t('productSpace.rollback.failed'))
        })
    })
    // POO-415 review: the body reads only refs (loadSessionsFromServerRef
    // carries the current wrapper) — no reactive value beyond the failure
    // copy's locale is used, and re-registering on every wrapper identity
    // change would churn the listener.
  }, [t])

  const refreshSessionListMetadataFromServer = useCallback(async (options: SessionListRefreshOptions = {}): Promise<Map<string, SessionMeta> | null> => {
    const {
      removeMissing = true,
      reason = 'manual-or-authoritative',
      selectedSessionId = null,
    } = options
    // P70-BOOT-03 epoch fence: a stale reconnect/metadata receipt of an ended
    // account session never rewrites the session atoms.
    const capturedEpoch = accountSessionEpochRef.current
    const beforeMetaMap = store.get(sessionMetaMapAtom)
    const beforeIds = new Set(beforeMetaMap.keys())
    const transportState = await window.electronAPI.getTransportConnectionState().catch(() => null)

    // SNAPSHOT LIFECYCLE: the guard scope opens BEFORE the list RPC and
    // closes after the snapshot has been applied synchronously (same helper
    // as every other list path).
    let sessions: Session[] = []
    let nextMetaMap: Map<string, SessionMeta> | null = null
    try {
      await applySnapshotUnderGuard(
        pendingQuestionGuardRef.current,
        () => window.electronAPI.getSessions(),
        fetchedSessions => {
          if (accountSessionEpochRef.current !== capturedEpoch) return
          sessions = fetchedSessions
          const returnedIds = new Set(sessions.map(s => s.id))
          const missingIds = Array.from(beforeIds).filter(id => !returnedIds.has(id))
          const addedIds = sessions.map(s => s.id).filter(id => !beforeIds.has(id))
          const logPayload = {
            reason,
            removeMissing,
            windowWorkspaceId,
            windowRemoteWorkspaceId,
            selectedSessionId,
            beforeCount: beforeIds.size,
            returnedCount: sessions.length,
            beforeIds: summarizeIds(beforeIds),
            returnedIds: summarizeIds(returnedIds),
            missingIds: summarizeIds(missingIds),
            addedIds: summarizeIds(addedIds),
            beforeWorkspaceIds: workspaceDistribution(beforeMetaMap.values()),
            returnedWorkspaceIds: workspaceDistribution(sessions),
            transportState,
          }

          rendererLog.info('[App] Session list metadata refresh result', logPayload)
          if (!removeMissing && missingIds.length > 0) {
            rendererLog.warn('[App] Non-destructive refresh preserved sessions omitted by getSessions(); this indicates a partial backend response or workspace-context mismatch', logPayload)
          }

          const loadedSessionIds = store.get(loadedSessionsAtom)

          // Single transactional atom write — all cross-atom mutations happen
          // inside one Jotai write function so React subscribers see one
          // consistent update instead of intermediate states.
          nextMetaMap = store.set(refreshSessionsMetadataAtom, { sessions, loadedSessionIds, removeMissing })

          // Sync app-level state (React hooks / non-atom concerns) after the atom transaction
          for (const session of sessions) {
            syncSessionOptionsFromSession(session)
          }
          // Reconnect metadata refresh carries the pending state — fill missing
          // entries; existing event-driven entries are never touched.
          applyPendingQuestions(prev => {
            let next = prev
            for (const session of sessions) {
              next = syncPendingQuestionFromSession(next, session, pendingQuestionGuardRef.current)
            }
            return next
          })
          // POO-567: same fill-holes hydration for the plan-mode capsules.
          setPendingPlanModeRequests(prev => {
            let next = prev
            for (const session of sessions) {
              next = syncPendingPlanModeRequestFromSession(next, session, pendingPlanModeRequestGuardRef.current)
            }
            return next
          })
        },
      )
      await Promise.allSettled(sessions.map(s => {
        const isCurrent = () => accountSessionEpochRef.current === capturedEpoch
        return Promise.allSettled([
          reconcilePermissionModeState(s.id, isCurrent),
          // POO-134: reconnect metadata refresh also re-pulls Goal projections.
          reconcileGoalProjection(s.id, isCurrent),
          // POO-481 U6: same pull for the task-list (plan) projection.
          reconcilePlanProjection(s.id, isCurrent),
        ])
      }))
      // P3-1: the reconcile tail is fenced too.
      if (accountSessionEpochRef.current !== capturedEpoch) return null

      return nextMetaMap
    } catch (err) {
      rendererLog.error('[App] Failed to refresh session list metadata after reconnect:', {
        reason,
        removeMissing,
        windowWorkspaceId,
        windowRemoteWorkspaceId,
        selectedSessionId,
        beforeCount: beforeIds.size,
        beforeIds: summarizeIds(beforeIds),
        beforeWorkspaceIds: workspaceDistribution(beforeMetaMap.values()),
        transportState,
        error: err,
      })
      return null
    }
  }, [store, syncSessionOptionsFromSession, reconcilePermissionModeState, reconcileGoalProjection, reconcilePlanProjection, pendingQuestionGuardRef, windowWorkspaceId, windowRemoteWorkspaceId])

  // Stale session watchdog — catches stuck sessions that the reconnect protocol misses
  const { trackSessionActivity } = useStaleSessionRecovery({
    store,
    refreshSessionFromServer,
  })

  const DRAFT_SAVE_DEBOUNCE_MS = 500

  const resolveDefaultConnectionSlug = useCallback((connections: LlmConnectionWithStatus[]) => {
    return connections.find(c => c.isDefault)?.slug ?? connections[0]?.slug
  }, [])

  // Refresh LLM connections from config (called on workspace change and after connection updates)
  // POO-144 fix r1: a scoped sync passes the epochs captured before its
  // receipt — if the space switched (sync epoch bumped) or the account session
  // ended while the list RPC was in flight, the stale list must not land.
  // Shared callers pass no guard and keep the unconditional write.
  const refreshLlmConnections = useCallback(async (guard?: { syncEpoch: number; sessionEpoch: number }) => {
    const connections = await window.electronAPI.listLlmConnectionsWithStatus()
    const guardStale = () => guard !== undefined
      && (aiConfigSyncEpochRef.current !== guard.syncEpoch || accountSessionEpochRef.current !== guard.sessionEpoch)
    if (guardStale()) return
    setLlmConnections(connections)
    setLlmConnectionsLoaded(true)
    setDefaultLlmConnectionSlug(resolveDefaultConnectionSlug(connections))
    // Also refresh workspace default
    if (windowWorkspaceId) {
      const settings = await window.electronAPI.getWorkspaceSettings(windowWorkspaceId)
      if (guardStale()) return
      setWorkspaceDefaultLlmConnection(settings?.defaultLlmConnection)
    }
  }, [resolveDefaultConnectionSlug, windowWorkspaceId])

  const refreshAdminUser = useCallback(async (intent?: AdminAuthCompletionIntent) => {
    // P3-5 (P70-BOOT-03): the status receipt is fenced to the account session
    // that started it — when a logout/auth failure resolves first, the stale
    // refresh returns nothing instead of re-committing the old user.
    const capturedEpoch = accountSessionEpochRef.current
    try {
      const status = await window.electronAPI.adminGetStatus()
      if (accountSessionEpochRef.current !== capturedEpoch || (intent && !intent.isCurrent())) return null
      const user = status.loggedIn && status.userId
        ? {
            userId: status.userId,
            username: status.username,
            displayName: status.displayName,
            avatarUrl: status.avatarUrl,
          }
        : null
      // A different account receipt cannot inherit this authentication's completion.
      if (intent && user?.userId !== intent.accountId) return null
      if (currentAdminUserIdRef.current !== (user?.userId ?? null)) {
        invalidateProductSpaceDeepLinkRefresh()
      }
      if (accountSessionEpochRef.current !== capturedEpoch) return null
      commitCurrentAdminUser(user)
      return user
    } catch (error) {
      if (accountSessionEpochRef.current !== capturedEpoch) return null
      if (intent) {
        if (!intent.isCurrent()) return null
        throw error
      }
      if (currentAdminUserIdRef.current !== null) {
        invalidateProductSpaceDeepLinkRefresh()
      }
      commitCurrentAdminUser(null)
      return null
    }
  }, [commitCurrentAdminUser, invalidateProductSpaceDeepLinkRefresh])

  // SCENE-4 (M1): the routing decision must see the list the bootstrap just
  // committed. bootstrap resolves before its same-batch setState commits, so
  // a synchronous read here would classify with the pre-bootstrap list; the
  // effect below decides once flowState is 'ready' (list committed together
  // with it in publishCommittedSelection).
  const [spaceRoute, setSpaceRoute] = useState<{ workspaceId: string | null } | null>(null)

  const continueAfterProductSpace = useCallback((workspaceId: string | null) => {
    setSpaceRoute({ workspaceId })
  }, [])

  // POO-313 (revised D-PC-15, supersedes M1/SCENE-4): ≥2 available spaces go
  // DIRECTLY into the space bootstrap committed from this device's valid
  // last-used memory ('stored') — relaunch, update restart and logout →
  // re-login of the same account skip the confirmation. The space-select
  // gate now appears only ONCE when the memory cannot serve: unusable memory
  // ('memory-invalid' — removed/restricted space) or a first login with no
  // usable auto-selection ('fresh' without an ACTIVE enterprise). POO-203
  // (owner adjudication 2026-11-07, 方案 B1) stays: 'fresh' commits the first
  // ACTIVE enterprise in bootstrap and goes straight through; a read_only
  // enterprise is never auto-entered. A single available space keeps the
  // existing straight-through path (PC-F01).
  useEffect(() => {
    const route = spaceRoute
    if (!route) return
    if (productSpace.flowState !== 'ready') return
    setSpaceRoute(null)
    const directEnteredEnterprise = productSpace.spaceSelectionSource === 'fresh'
      && productSpace.activeProductSpace?.kind === 'enterprise'
      && productSpace.activeProductSpace.accessMode === 'active'
    const memoryNeedsConfirmation = productSpace.spaceSelectionSource === 'memory-invalid'
      || (productSpace.spaceSelectionSource === 'fresh' && !directEnteredEnterprise)
    if (productSpace.productSpaces.length >= 2 && memoryNeedsConfirmation) {
      setAppState('space-select')
      return
    }
    setAppState(route.workspaceId ? 'ready' : 'workspace-picker')
  }, [productSpace, spaceRoute])

  // SCENE-1 confirmation (M6): the bootstrap-committed selection enters
  // directly; a different one rides the existing switch transaction whose
  // progress the switch dialog renders over the gate. The freshly fetched
  // list is the only authorization basis (C-R03) and the account fence drops
  // callbacks of a superseded session (P70-BOOT-03 pattern).
  //
  // The transaction hand-off is two-phased to stay race-free: the click
  // records the intent (target) with requestSettled=false, and ONLY the
  // effect — reading committed state after render — routes on completion.
  // requestSwitch resolves either after the whole no-execution transaction
  // committed, or right after parking the dialog on a phase that needs the
  // user (confirm/failed); pendingSwitch===null && settled is the only
  // reliable "nothing in flight" signal, because pendingSwitch is set
  // asynchronously AFTER the click (listActiveExecutions IPC round-trip).
  const [spaceSelectTarget, setSpaceSelectTarget] = useState<{ accountId: string; spaceId: string } | null>(null)
  const [spaceSelectRequestSettled, setSpaceSelectRequestSettled] = useState(false)

  const handleSpaceSelectConfirm = useCallback((spaceId: string) => {
    const accountId = currentAdminUserIdRef.current
    if (accountId === null) return
    const current = productSpaceRef.current
    // Same membership check the switch transaction itself applies (S3: a
    // restricted space stays enterable with its existing restrictions; only
    // the default-selection rules refuse to auto-restore it).
    if (!current.productSpaces.some(space => space.id === spaceId)) return
    if (spaceSelectTarget) return
    if (spaceId === current.activeProductSpaceId) {
      setAppState(windowWorkspaceId ? 'ready' : 'workspace-picker')
      return
    }
    setSpaceSelectRequestSettled(false)
    setSpaceSelectTarget({ accountId, spaceId })
    void current.requestSwitch(spaceId)
      .then(() => { setSpaceSelectRequestSettled(true) })
      .catch(() => {
        setSpaceSelectRequestSettled(true)
        setSpaceSelectTarget(null)
      })
  }, [spaceSelectTarget, windowWorkspaceId])

  // Transaction completion: pendingSwitch cleared and the target committed →
  // enter the shell; cancelled or failed → stay on the select screen to
  // re-select (M7/A5) — the switch dialog already presented the failure.
  // The gate-state and account fences keep a late completion after logout,
  // reauth, or a re-login as another account from dragging the new surface
  // into the old account's space.
  useEffect(() => {
    if (appState !== 'space-select') return
    const target = spaceSelectTarget
    if (!target) return
    if (currentAdminUserIdRef.current !== target.accountId) {
      setSpaceSelectTarget(null)
      return
    }
    if (!spaceSelectRequestSettled) return
    if (productSpace.pendingSwitch) return
    setSpaceSelectTarget(null)
    if (productSpace.activeProductSpaceId === target.spaceId) {
      setAppState(windowWorkspaceId ? 'ready' : 'workspace-picker')
    }
  }, [appState, productSpace, spaceSelectRequestSettled, spaceSelectTarget, windowWorkspaceId])

  const routeThroughProductSpace = useCallback(async (
    accountId: string | null,
    workspaceId: string | null,
    isCurrent: () => boolean = () => true,
  ) => {
    if (!isCurrent()) return
    if (!accountId) {
      continueAfterProductSpace(workspaceId)
      return
    }

    try {
      const launchContext = await window.electronAPI.getWindowLaunchContext?.() ?? null
      if (!isCurrent() || currentAdminUserIdRef.current !== accountId) return
      const next = await bootstrapProductSpace(accountId, launchContext)
      if (!isCurrent() || currentAdminUserIdRef.current !== accountId || next === null) return
      if (next === 'ready') {
        continueAfterProductSpace(workspaceId)
      } else if (next === 'contract-blocked') {
        setAppState('contract-blocked')
      } else {
        setAppState('space-error')
      }
    } catch (error) {
      if (!isCurrent() || currentAdminUserIdRef.current !== accountId) return
      if (isAdminAuthFailureResult(error as AdminErrorLike)) {
        invalidateProductSpaceDeepLinkRefresh()
        commitCurrentAdminUser(null)
        setIdentityStepAllowed(false)
        setAppState('onboarding')
      } else {
        setAppState('space-error')
      }
    }
  }, [
    bootstrapProductSpace,
    commitCurrentAdminUser,
    continueAfterProductSpace,
    invalidateProductSpaceDeepLinkRefresh,
  ])

  // Handle onboarding completion
  const handleOnboardingComplete = useCallback(async () => {
    // Completing authentication starts a fresh ProductSpace bootstrap.
    invalidateProductSpaceDeepLinkRefresh()
    // P70-BOOT-03: the completion is fenced to the login intent that started
    // it — an auth failure invalidating the account mid-completion drops the
    // workspace publication and the space route instead of landing a stale
    // account on the shell.
    const completionEpoch = accountSessionEpochRef.current
    let targetWorkspaceId: string | null = windowWorkspaceId
    let signedInUser: Awaited<ReturnType<typeof refreshAdminUser>> = null
    try {
      signedInUser = await refreshAdminUser()
      if (accountSessionEpochRef.current !== completionEpoch) return
      // Reload workspaces after onboarding
      const ws = await window.electronAPI.getWorkspaces()
      if (accountSessionEpochRef.current !== completionEpoch) return
      if (ws.length > 0) {
        // Switch to workspace in-place (no window close/reopen)
        await window.electronAPI.switchWorkspace(ws[0].id)
        // P3-2: the workspace publication honors the same fence as the space
        // route — the Main window→workspace mapping is not switched either
        // once the login intent was invalidated mid-completion.
        if (accountSessionEpochRef.current !== completionEpoch) return
        setWindowWorkspaceId(ws[0].id)
        setWorkspaces(ws)
        targetWorkspaceId = ws[0].id
      } else {
        setWorkspaces(ws)
        targetWorkspaceId = null
      }
    } catch (error) {
      console.error('[App] Failed to load workspaces after onboarding:', error)
      // The space route still runs; workspace state can recover later.
    }
    if (accountSessionEpochRef.current !== completionEpoch) return
    await routeThroughProductSpace(signedInUser?.userId ?? null, targetWorkspaceId)
  }, [
    invalidateProductSpaceDeepLinkRefresh,
    refreshAdminUser,
    routeThroughProductSpace,
    setWindowWorkspaceId,
    windowWorkspaceId,
  ])

  const adminAuthCompletion = useAdminAuthCompletion({
    getSessionEpoch: () => accountSessionEpochRef.current,
    refreshUser: refreshAdminUser,
    loadWorkspaces: () => window.electronAPI.getWorkspaces(),
    switchWorkspace: id => window.electronAPI.switchWorkspace(id),
    publishWorkspaces: (ws, selectedId) => {
      setWorkspaces(ws)
      setWindowWorkspaceId(selectedId)
    },
    route: routeThroughProductSpace,
    onPreparing: () => {
      invalidateProductSpaceDeepLinkRefresh()
      setAppState('auth-preparing')
    },
    onSessionMissing: () => handleAdminAuthFailure({ errorCode: 'SESSION_EXPIRED' }),
    onFailure: error => {
      console.error('[App] Failed to initialize authenticated session:', error)
      if (isAdminAuthFailureResult(error as AdminErrorLike)) {
        handleAdminAuthFailure(error as AdminErrorLike)
      } else {
        setAppState('space-error')
      }
    },
  })

  // Onboarding hook — onConfigSaved fires immediately when billing is saved,
  // ensuring connection state updates before the wizard closes.
  const onboarding = useOnboarding({
    onComplete: handleOnboardingComplete,
    onAdminAuthenticated: adminAuthCompletion.start,
    onConfigSaved: refreshLlmConnections,
    initialSetupNeeds: setupNeeds || undefined,
    // POO-487: the 「怎么称呼你」 step is a FIRST-RUN-only affordance (G3).
    allowIdentityStep: identityStepAllowed,
    // POO-487 review D4: the ask-name step's PATCH lands BEFORE completion —
    // its returned profile publishes through the same shell bridge as edits,
    // so the bootstrap and every surface start from the submitted name.
    onMyProfileEdited: handleMyProfileEdited,
  })
  const showAdminKicked = onboarding.showAdminKicked
  const handleAdminRelogin = onboarding.handleAdminRelogin

  const enterAdminLogin = useCallback((loginMessage?: string) => {
    setSetupNeeds({
      needsBillingConfig: false,
      needsCredentials: false,
      needsAdminLogin: true,
      isFullyConfigured: false,
    })
    handleAdminRelogin(loginMessage)
    setIdentityStepAllowed(false)
    setAppState('onboarding')
  }, [handleAdminRelogin])

  const enterAdminKicked = useCallback(() => {
    setSetupNeeds({
      needsBillingConfig: false,
      needsCredentials: false,
      needsAdminLogin: true,
      isFullyConfigured: false,
    })
    showAdminKicked()
    setIdentityStepAllowed(false)
    setAppState('onboarding')
  }, [showAdminKicked])

  const handleAdminAuthFailure = useCallback((failure: AdminErrorLike) => {
    invalidateProductSpaceDeepLinkRefresh()
    // P70-BOOT-03: the account session ends here — in-flight receipts are
    // invalidated and every old-account page projection (sessions, prompts,
    // directory/circle state) is dropped before the login surface takes over.
    invalidateAccountSession()
    // POO-313: an auth failure ends the session but keeps the per-account
    // space memory — the same account's next login restores its last-used
    // space directly (revised D-PC-15).
    resetProductSpaceAccountState(currentAdminUserIdRef.current)
    resetAccountScopedClientState()
    commitCurrentAdminUser(null)
    if (getAdminErrorCode(failure) === 'TOKEN_REVOKED') {
      enterAdminKicked()
    } else if (getAdminErrorCode(failure) === 'TOKEN_EXPIRED') {
      // POO-314 review F1: an idle-expired session reaches this handler from
      // the boot/sync VALIDATE result (`{ loggedIn:false, errorCode:
      // 'TOKEN_EXPIRED' }`). It is not a breakage — the login step opens
      // carrying the session-expired copy so re-signing in is the visible
      // remedy, instead of a blank error line.
      enterAdminLogin(i18n.t('onboarding.adminLogin.sessionExpired'))
    } else if (getAdminErrorCode(failure) === 'ACCOUNT_DISABLED') {
      // POO-415: a definite ACCOUNT_DISABLED verdict (send-gate preflight or
      // boot VALIDATE) ends the login session exactly like the other auth
      // failures — the workbench must come down so strict
      // useProductSpaceContext readers never run unprovided — and the login
      // step opens carrying the disabled copy (the remedy is contacting the
      // administrator, not silent re-entry).
      enterAdminLogin(i18n.t('onboarding.adminLogin.accountDisabled'))
    } else {
      enterAdminLogin()
    }
  }, [
    resetProductSpaceAccountState,
    commitCurrentAdminUser,
    enterAdminKicked,
    enterAdminLogin,
    invalidateAccountSession,
    invalidateProductSpaceDeepLinkRefresh,
    resetAccountScopedClientState,
  ])

  // Reauth login handler. No current code path enters the `reauth` app state
  // (A4 P3-6: the screen below is retained for recovery semantics), but the
  // handler stays production-real: it revalidates the session and routes
  // through the SAME ProductSpace entry as every other login path.
  const handleReauthLogin = useCallback(async () => {
    invalidateProductSpaceDeepLinkRefresh()
    let validation = await window.electronAPI.adminValidate()
    if (isAdminSessionChangedResult(validation)) {
      validation = await window.electronAPI.adminValidate()
    }
    if (!validation.loggedIn && isAdminKickedResult(validation)) {
      enterAdminKicked()
      return
    }
    if (!validation.loggedIn) {
      enterAdminLogin()
      return
    }

    // Re-check setup needs
    const needs = await window.electronAPI.getSetupNeeds()
    if (!needs.isFullyConfigured) {
      setSetupNeeds(needs)
      // POO-487: an already-signed-in config pass is NOT a new-user flow.
      setIdentityStepAllowed(false)
      setAppState('onboarding')
      return
    }
    // P70-BOOT-01: authentication completes through the SAME ProductSpace
    // route as every other entry — contract validation, the unique personal
    // space and the home shell. A direct `ready` here would open the business
    // surface behind an unprepared space.
    const signedInUser = await refreshAdminUser()
    if (!signedInUser) {
      // The validated session could not be committed: fail closed to login.
      enterAdminLogin()
      return
    }
    await routeThroughProductSpace(signedInUser.userId, windowWorkspaceId)
  }, [
    enterAdminKicked,
    enterAdminLogin,
    invalidateProductSpaceDeepLinkRefresh,
    refreshAdminUser,
    routeThroughProductSpace,
    windowWorkspaceId,
  ])

  // Reauth reset handler - open reset confirmation dialog
  const handleReauthReset = useCallback(() => {
    setShowResetDialog(true)
  }, [])

  const startupInitializationGenerationRef = useRef(0)
  const startupInitializationHandlersRef = useRef({
    handleAdminAuthFailure,
    routeThroughProductSpace,
    setWindowWorkspaceId,
  })
  startupInitializationHandlersRef.current = {
    handleAdminAuthFailure,
    routeThroughProductSpace,
    setWindowWorkspaceId,
  }

  // Check auth state and get window's workspace ID exactly once on mount. The
  // generation prevents a StrictMode/unmount cleanup from committing stale async work.
  useEffect(() => {
    const generation = ++startupInitializationGenerationRef.current
    const sessionEpoch = accountSessionEpochRef.current
    let cancelled = false
    const isCurrentInitialization = () => (
      !cancelled
      && generation === startupInitializationGenerationRef.current
      && sessionEpoch === accountSessionEpochRef.current
    )

    const initialize = async () => {
      startupReadRecoveryRef.current = 'pending'
      try {
        // POO-415: the three local startup reads have no interdependency —
        // issue them together instead of paying three serial IPC round trips.
        // Get this window's workspace ID (passed via URL query param from main process)
        const [wsId, initialNeeds, adminStatus] = await Promise.all([
          window.electronAPI.getWindowWorkspace(),
          window.electronAPI.getSetupNeeds(),
          window.electronAPI.adminGetStatus(),
        ])
        if (!isCurrentInitialization()) return
        startupInitializationHandlersRef.current.setWindowWorkspaceId(wsId)

        let needs = initialNeeds
        let signedInAccountId: string | null = null

        if (adminStatus.adminUrl) {
          let validation = await window.electronAPI.adminValidate()
          if (!isCurrentInitialization()) return
          if (isAdminSessionChangedResult(validation)) {
            validation = await window.electronAPI.adminValidate()
          }
          if (!isCurrentInitialization()) return
          if (!validation.loggedIn) {
            // POO-487 review B2: a bare not-signed-in verdict (NO error code —
            // credentials are simply absent) is the 「本启动无会话」 fresh
            // bootstrap. This launch starts with no session at all, so this is
            // the ONLY reachable branch that may offer the 「怎么称呼你」
            // step: the old allow-site below (needsAdminLogin + logged-in) was
            // mutually exclusive and never fired. Every error-coded verdict
            // (kick / expiry / disabled / session-changed race) stays on the
            // re-entry remedy flow, whose handlers reset the allowance.
            if (!validation.errorCode) {
              setSetupNeeds(needs)
              setIdentityStepAllowed(true)
              setAppState('onboarding')
              return
            }
            startupInitializationHandlersRef.current.handleAdminAuthFailure(validation)
            return
          }

          // POO-415: the unconditional startup connection sync is gone — it
          // was the second-longest gate wait. Keep the self-heal (rule 04):
          // only a local snapshot without a usable default connection syncs
          // once here and re-reads; a configured local store enters the app
          // directly and lets the validate handler's version-triggered sync
          // and the space-commit sync keep it fresh.
          if (!needs.isFullyConfigured) {
            // POO-271: the startup sync owns the first throttle window — a
            // focus arriving right after launch must not stack a second sync.
            lastAiConfigSyncAtRef.current = Date.now()
            const syncResult = await window.electronAPI.adminSyncConnections()
            if (!isCurrentInitialization()) return
            if (!syncResult.success && isAdminAuthFailureResult(syncResult)) {
              startupInitializationHandlersRef.current.handleAdminAuthFailure(syncResult)
              return
            }
            needs = await window.electronAPI.getSetupNeeds()
            if (!isCurrentInitialization()) return
          }

          const signedInUser = {
            userId: validation.user.id,
            username: validation.user.username,
            displayName: validation.user.displayName,
            avatarUrl: validation.user.avatarUrl,
          }
          if (currentAdminUserIdRef.current !== signedInUser.userId) {
            invalidateProductSpaceDeepLinkRefresh()
          }
          commitCurrentAdminUser(signedInUser)
          signedInAccountId = signedInUser.userId
        }

        setSetupNeeds(needs)

        if (needs.needsAdminLogin) {
          // POO-487: the fresh first-run onboarding is the ONLY path that may
          // offer the 「怎么称呼你」 step; every re-entry (logout / kick /
          // auth failure) resets the allowance below before re-entering.
          setIdentityStepAllowed(true)
          setAppState('onboarding')
          return
        }

        // LLM connection setup is admin-managed. If local setup is incomplete only
        // because no user-managed LLM connection exists, enter the app and let the
        // existing runtime unavailable-connection handling surface send-time errors.
        await startupInitializationHandlersRef.current.routeThroughProductSpace(
          signedInAccountId,
          wsId,
          isCurrentInitialization,
        )
      } catch (error) {
        if (!isCurrentInitialization()) return
        console.error('Failed to check auth state:', error)
        // A failed read cannot establish that credentials are absent. Keep
        // the true startup transaction retryable without another auth write.
        startupReadRecoveryRef.current = 'failed'
        setAppState('space-error')
      } finally {
        if (isCurrentInitialization() && startupReadRecoveryRef.current === 'pending') {
          startupReadRecoveryRef.current = 'idle'
        }
      }
    }

    void initialize()
    return () => {
      cancelled = true
      if (startupInitializationGenerationRef.current === generation) {
        startupInitializationGenerationRef.current += 1
      }
    }
  }, [commitCurrentAdminUser, invalidateProductSpaceDeepLinkRefresh, startupRetryGeneration])

  useEffect(() => {
    const cleanup = window.electronAPI.onAdminReauthRequired((validation) => {
      if (validation.loggedIn) return
      handleAdminAuthFailure(validation)
    })
    return () => { cleanup() }
  }, [handleAdminAuthFailure])

  useEffect(() => {
    return subscribeToAdminAuthFailures(handleAdminAuthFailure)
  }, [handleAdminAuthFailure])

  // POO-144: one scoped admin-connection sync per committed product space.
  // The startup sync above runs while the Main runtime fence is still null
  // (personal/global only), and the space-commit event previously had zero
  // listeners — so managed space connections never arrived until the user
  // synced by hand. The hook publishes 'polo:product-space-changed' after
  // every committed selection (bootstrap recovery, switch commit, re-login),
  // which is exactly the scope this sync follows.
  const runScopedAiConfigSync = useCallback(async () => {
    // POO-271: any sync start (startup fallback, space switch, payment-tab
    // leave, focus refresh, manual retry) refreshes the global throttle
    // marker and raises the in-flight mirror for the silent triggers'
    // overlap guard.
    lastAiConfigSyncAtRef.current = Date.now()
    aiConfigSyncInFlightRef.current += 1
    const syncEpoch = ++aiConfigSyncEpochRef.current
    const sessionEpoch = accountSessionEpochRef.current
    setAiConfigSyncPhase('syncing')
    try {
      const syncResult = await window.electronAPI.adminSyncConnections()
      // A newer sync (fast space switch), an account exit, or a superseded
      // session owns the state now — this receipt is dropped, never published.
      if (aiConfigSyncEpochRef.current !== syncEpoch) return
      if (accountSessionEpochRef.current !== sessionEpoch) return
      if (!syncResult.success && isAdminAuthFailureResult(syncResult)) {
        handleAdminAuthFailure(syncResult)
        // Explicit local fallback: the phase reset normally arrives via the
        // handleAdminAuthFailure → resetAccountScopedClientState two-hop chain
        // (App.tsx resetAccountScopedClientState sets 'idle'); restate it here
        // so this branch's own return path does not depend on that indirect
        // side effect. Setting 'idle' twice for the same failure is a no-op.
        setAiConfigSyncPhase('idle')
        return
      }
      if (!syncResult.success) {
        // Transient failure (network/5xx): retryable, user-triggered only.
        setAiConfigSyncPhase('failed')
        return
      }
      // Explicit refresh — do not wait for the Main-side config watcher
      // broadcast, which may coalesce or land after this receipt. The refresh
      // itself is fenced to the same captured epochs: a space switch while its
      // list RPC is in flight must not publish the old space's connections
      // over the new space's state (AI-SYNC-05).
      await refreshLlmConnections({ syncEpoch, sessionEpoch })
      if (aiConfigSyncEpochRef.current !== syncEpoch) return
      setAiConfigSyncPhase('idle')
    } catch {
      if (aiConfigSyncEpochRef.current !== syncEpoch) return
      setAiConfigSyncPhase('failed')
    } finally {
      aiConfigSyncInFlightRef.current -= 1
    }
  }, [handleAdminAuthFailure, refreshLlmConnections])

  const scopedAiConfigSyncRef = useRef(runScopedAiConfigSync)
  scopedAiConfigSyncRef.current = runScopedAiConfigSync

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { accountId?: unknown; productSpaceId?: unknown; contextKey?: unknown }
        | undefined
      if (!detail || typeof detail.productSpaceId !== 'string' || !detail.productSpaceId) return
      // POO-144 fix r2: ignore events committed by a different account. The
      // hook's publishCommittedSelection always carries a non-empty accountId
      // (string signature), but a late event from a just-exited account must
      // not clear this account's list or start its scoped sync. An absent or
      // empty accountId is allowed through — only a non-empty mismatch ignores.
      const eventAccountId = typeof detail.accountId === 'string' && detail.accountId
        ? detail.accountId
        : null
      if (eventAccountId && eventAccountId !== currentAdminUserIdRef.current) return
      // POO-144 fix r1: the previous space's connection list must not stand in
      // for the target space's availability before its own sync receipt lands
      // — a stale non-empty list suppresses the syncing/failed banners and
      // leaves the input enabled. Mark the list stale so the target space
      // shows the syncing banner until the refresh commits. The cold-start
      // bootstrap recovery publishes here too; a brief syncing banner during
      // that re-sync is the expected shape, not a regression. The global
      // default slug is account-scoped, not space-scoped, so it stays.
      setLlmConnections([])
      setWorkspaceDefaultLlmConnection(undefined)
      void scopedAiConfigSyncRef.current()
    }
    window.addEventListener('polo:product-space-changed', handler)
    return () => window.removeEventListener('polo:product-space-changed', handler)
  }, [])

  // PC-F11 single gate: any ProductSpace DTO reporting contract
  // incompatibility tears down the fence and projections through the hook's
  // trusted transition and renders the upgrade gate.
  useEffect(() => {
    return subscribeToProductSpaceContractFailures(() => {
      productSpace.enterContractBlocked(currentAdminUserIdRef.current)
    })
  }, [productSpace.enterContractBlocked])

  const productSpaceDeepLinkHandlersRef = useRef({
    refreshProductSpaces: () => {},
  })
  productSpaceDeepLinkHandlersRef.current = {
    refreshProductSpaces: () => {
      void refreshProductSpaces()
    },
  }

  // Enterprise creation and invite completion deep links ask the client to
  // refresh its space list. The current ProductSpace never changes as a side
  // effect of a refresh; the switcher simply shows the new enterprise.
  useEffect(() => {
    const cleanup = window.electronAPI.onDeepLinkNavigate(navigation => {
      const isRefreshSignal = navigation.productSpaceRefresh === true
        || typeof navigation.joinToken === 'string'
      if (!isRefreshSignal) return
      productSpaceDeepLinkHandlersRef.current.refreshProductSpaces()
    })
    return () => {
      cleanup()
    }
  }, [])

  // Notification system - shows native OS notifications and badge count
  // POO-468: notification click → session (+ the fresh event's message) —
  // the focusMessage param rides the same deep link the bell row click uses;
  // NavigationContext strips it into the focus atom and ChatDisplay scrolls
  // to (and expands) that turn.
  const handleNavigateToSession = useCallback((sessionId: string, messageId?: string) => {
    navigate(routes.view.allSessions(sessionId, messageId ? { focusMessage: messageId } : undefined))
  }, [])

  // Notification system — POO-468: for LOCAL sessions the renderer keeps
  // only the badge drawing and the system-notification click routing;
  // reminders are decided and sent by the main process (notification-decider).
  // Review M1: the hook ALSO carries the pre-468 renderer fallback, armed
  // ONLY while this window shows a REMOTE workspace (whose server never
  // reports reminder facts) — local sessions never arm it, so the main
  // decider and this fallback cannot double-fire for the same session.
  const { showSessionNotification } = useNotifications({
    onNavigateToSession: handleNavigateToSession,
    workspaceId: windowWorkspaceId,
    remoteWorkspace: windowIsRemoteWorkspace,
  })
  // The in-app 轻提示 (N6-A): 等你处理／没跑成 pushes from the main process.
  useNotificationNudge(handleNavigateToSession)
  // The main process's only project-name source (Q9B notification titles).
  useDisplayNamesRegistry()

  // Load workspaces, sessions, model, notifications setting, and drafts when app is ready
  useEffect(() => {
    if (appState !== 'ready') return

    window.electronAPI.getWorkspaces().then(setWorkspaces)
    void refreshAdminUser()

    // Show actionable toast for missing system dependencies (Windows only)
    window.electronAPI.getSystemWarnings().then((warnings) => {
      if (warnings.vcredistMissing) {
        toast.warning(t('toast.vcRedistNotFound'), {
          description: t('toast.vcRedistNotFoundDesc'),
          duration: Infinity,
          action: {
            label: t('common.install'),
            onClick: () => window.electronAPI.openUrl(warnings.downloadUrl ?? 'https://aka.ms/vs/17/release/vc_redist.x64.exe'),
          },
        })
      }
    }).catch(() => { /* non-fatal startup check */ })
    void loadSessionsFromServer()
    // Load LLM connections with authentication status
    window.electronAPI.listLlmConnectionsWithStatus().then((connections) => {
      setLlmConnections(connections)
      setLlmConnectionsLoaded(true)
      setDefaultLlmConnectionSlug(resolveDefaultConnectionSlug(connections))
    })
    // Load persisted input drafts into ref (no re-render needed).
    // Attachment files are not read here — hydration happens lazily when the session
    // is opened so app startup isn't delayed by reading potentially large files.
    window.electronAPI.getAllDrafts().then((drafts) => {
      if (Object.keys(drafts).length > 0) {
        sessionDraftsRef.current = new Map(Object.entries(drafts))
      }
    })
    // Load app-level theme
    window.electronAPI.getAppTheme().then(setAppTheme)
  }, [appState, loadSessionsFromServer, resolveDefaultConnectionSlug, refreshAdminUser])

  // POO-391 review-A (M1 multi-window) focus-sync removed (POO-468 review
  // m7): it only fed the notificationsEnabledAtom mirror, and the atom is
  // gone — the main process reads the switch from the shared config at send
  // time, so cross-window propagation is inherent.

  // Subscribe to theme change events (live updates when theme.json changes)
  useEffect(() => {
    const cleanupApp = window.electronAPI.onAppThemeChange((theme) => {
      setAppTheme(theme)
    })
    return () => {
      cleanupApp()
    }
  }, [])

  // Subscribe to LLM connections change events (live updates when models are fetched)
  useEffect(() => {
    const cleanup = window.electronAPI.onLlmConnectionsChanged(() => {
      refreshLlmConnections()
    })
    return () => { cleanup() }
  }, [refreshLlmConnections])

  // Refresh LLM connections and workspace default when workspace changes
  useEffect(() => {
    if (windowWorkspaceId) {
      refreshLlmConnections()
    }
  }, [windowWorkspaceId, refreshLlmConnections])

  // Listen for session events - uses centralized event processor for consistent state transitions
  //
  // SOURCE OF TRUTH LOGIC:
  // - During streaming (atom.isProcessing = true): Atom is source of truth
  //   All events read from and write to atom. This preserves streaming data.
  // - When not streaming: React state is source of truth
  //   Events read/write React state, which syncs to atoms via useEffect.
  // - Handoff events (complete, error, etc.): End streaming, sync atom → React state
  //
  // This is simpler and more robust than checking event types - we just ask
  // "is this session currently streaming?" and route accordingly.
  useEffect(() => {
    // Handoff events signal end of streaming - need to sync back to React state
    // Also includes todo_state_changed so status updates immediately reflect in sidebar
    // async_operation included so shimmer effect on session titles updates in real-time
    const handoffEventTypes = new Set(['complete', 'error', 'interrupted', 'typed_error', 'session_status_changed', 'session_flagged', 'session_unflagged', 'name_changed', 'labels_changed', 'title_generated', 'async_operation'])

    // Helper to handle side effects (same logic for both paths)
    const handleEffects = (effects: Effect[], sessionId: string, eventType: string) => {
      for (const effect of effects) {
        switch (effect.type) {
          case 'permission_request': {
            setPendingPermissions(prevPerms => {
              const next = new Map(prevPerms)
              const existingQueue = next.get(sessionId) || []
              // POO-378: a settled card-bearing browser request never enters
              // the queue (upsertPendingPermission) — its reminder travels as
              // an `info` system message (rule 16).
              next.set(sessionId, upsertPendingPermission(existingQueue, effect.request))
              return next
            })

            // POO-468 review M1: for LOCAL sessions there is no renderer-side
            // system notification here — the main process decides (viewing /
            // focus) and sends the system notification or the in-app nudge
            // off the SAME permission event. REMOTE-workspace windows run the
            // pre-468 fallback instead (showSessionNotification no-ops unless
            // the hook's remoteWorkspace arm is on), because the remote
            // server never reports reminder facts.
            // POO-378: settled card-bearing browser requests are skipped too
            // — they never enter the queue (same condition as
            // upsertPendingPermission), so there is nothing awaiting the
            // user's click.
            const settledCardedBrowser = Boolean(
              effect.request.browserAction?.card
              && effect.request.browserAction.phase !== 'awaiting_authorization',
            )
            const notifySession = store.get(sessionAtomFamily(sessionId))
            if (notifySession && !notifySession.hidden && !settledCardedBrowser) {
              // POO-391 U2: copy is composed here in the UI language
              // (i18n.t — same reason as the question notification below: this
              // subscription outlives language switches).
              const isAdminPrompt = effect.request.type === 'admin_approval'
              const promptBody = isAdminPrompt
                ? i18n.t('chat.adminApprovalRequiredNotification', { name: effect.request.appName || effect.request.toolName })
                : i18n.t('chat.permissionRequiredNotification', { name: effect.request.toolName })
              showSessionNotification(notifySession, promptBody)
            }
            break
          }
          case 'permission_mode_changed': {
            if (typeof effect.modeVersion === 'number' && effect.changedAt && effect.changedBy) {
              applyPermissionModeState(effect.sessionId, {
                permissionMode: effect.permissionMode,
                modeVersion: effect.modeVersion,
                changedAt: effect.changedAt,
                changedBy: effect.changedBy,
              }, 'event')
            } else {
              // Backward compatibility: apply mode optimistically then reconcile authoritative state.
              setSessionOptions(prevOpts => {
                const next = new Map(prevOpts)
                const current = next.get(effect.sessionId) ?? defaultSessionOptions
                next.set(effect.sessionId, { ...current, permissionMode: effect.permissionMode })
                return next
              })
              // A4 P3 tail (left for N1, now closed): the reconcile fence is
              // captured per EVENT (never per effect subscription — the
              // subscription outlives account sessions), so a late receipt of
              // a superseded account session is dropped after the await.
              const reconcileEpoch = accountSessionEpochRef.current
              void reconcilePermissionModeState(effect.sessionId, () => accountSessionEpochRef.current === reconcileEpoch)
            }
            break
          }
          case 'plan_mode_changed': {
            // POO-565: the plan overlay follows the same optimistic-apply +
            // authoritative-reconcile pattern as the base mode.
            setSessionOptions(prevOpts => {
              const next = new Map(prevOpts)
              const current = next.get(effect.sessionId) ?? defaultSessionOptions
              next.set(effect.sessionId, { ...current, planMode: effect.planMode })
              return next
            })
            // POO-567 (PUI-05): the file-editor read-only notice reads the
            // session META map, not the options — mirror the flip there so
            // project file tabs go read-only live, not on the next session
            // write (updateSessionMetaAtom is value-compacted and a no-op
            // for sessions with no meta entry).
            store.set(updateSessionMetaAtom, effect.sessionId, { planMode: effect.planMode })
            const reconcileEpoch = accountSessionEpochRef.current
            void reconcilePermissionModeState(effect.sessionId, () => accountSessionEpochRef.current === reconcileEpoch)
            break
          }
          case 'plan_mode_unsupported': {
            // POO-565 U7 (Q20): the server REFUSED the overlay (this
            // connection's backend cannot host it) — revert the optimistic
            // flip and explain.
            setSessionOptions(prevOpts => {
              const next = new Map(prevOpts)
              const current = next.get(effect.sessionId) ?? defaultSessionOptions
              next.set(effect.sessionId, { ...current, planMode: false })
              return next
            })
            store.set(updateSessionMetaAtom, effect.sessionId, { planMode: false })
            toast.error(i18n.t('plan.mode.unsupportedBackend'), { duration: 5000 })
            break
          }
          case 'plan_mode_request': {
            // POO-567 (D4/Q7-C): the model requested plan mode — a NEW
            // requestId replaces any previous capsule (same discipline as
            // question_request; the replaced requestId is marked terminal).
            // The wire event carries no createdAt — the arrival moment is
            // the capsule's display timestamp until the DTO record (with
            // the server's monotonic stamp) fills it on the next snapshot.
            setPendingPlanModeRequests(prev => setPendingPlanModeRequestForSession(
              prev,
              effect.sessionId,
              { ...effect.request, createdAt: Date.now() },
              pendingPlanModeRequestGuardRef.current,
            ))
            break
          }
          case 'plan_mode_request_resolved': {
            // POO-567 (Q22): requestId-conditional — never delete a newer
            // capsule that replaced the one this resolution is about.
            // POO-567 review P1-2: a timeout resolution keeps the capsule —
            // the server record persists for restart recovery and late clicks.
            setPendingPlanModeRequests(prev => removePendingPlanModeRequestForSession(
              prev, effect.sessionId, effect.requestId, pendingPlanModeRequestGuardRef.current, effect.action,
            ))
            break
          }
          case 'credential_request': {
            setPendingCredentials(prevCreds => {
              const next = new Map(prevCreds)
              const existingQueue = next.get(sessionId) || []
              next.set(sessionId, [...existingQueue, effect.request])
              return next
            })
            break
          }
          case 'question_request': {
            // A new requestId replaces any previous pending question —
            // the old card's local answers are dropped with it.
            applyPendingQuestions(prev => setPendingQuestionForSession(prev, sessionId, effect.request, pendingQuestionGuardRef.current))
            // POO-468 review M1: LOCAL sessions — the reminder (system
            // notification / nudge) is decided in the main process. REMOTE
            // workspaces keep the pre-468 renderer fallback (see the
            // permission case above; showSessionNotification is remote-armed).
            const notifySession = store.get(sessionAtomFamily(sessionId))
            if (notifySession && !notifySession.hidden) {
              showSessionNotification(notifySession, i18n.t('chat.questionNotification'))
            }
            break
          }
          case 'question_resolved': {
            // requestId-conditional: never delete a newer question card that
            // replaced the one this resolution is about.
            applyPendingQuestions(prev => removePendingQuestionForSession(prev, sessionId, effect.requestId, pendingQuestionGuardRef.current))
            break
          }
          case 'restore_input': {
            // Queued messages were removed from chat on abort — restore their text to the input field.
            // Append to existing draft (user may have started typing) rather than overwrite.
            const existingDraft = sessionDraftsRef.current.get(sessionId)
            const existingText = coerceInputText(existingDraft?.text)
            const restoredText = coerceInputText(effect.text)
            const restored = existingText
              ? `${existingText}\n\n${restoredText}`
              : restoredText
            handleInputChange(sessionId, restored)
            // handleInputChange updates the ref but ChatPage has local state.
            // Dispatch a custom event so ChatPage re-reads the draft.
            window.dispatchEvent(new CustomEvent('craft:restore-input', {
              detail: { sessionId, text: restored },
            }))
            break
          }
          case 'toast_error': {
            toast.error(effect.message, { duration: 5000 })
            break
          }
          case 'goal_projection': {
            // POO-134: the per-session projection store applies the monotonic
            // revision gate (drop revision <= highest seen) shared with the
            // hydration pull path.
            applyGoalProjection(sessionId, effect.projection)
            break
          }
          case 'plan_projection': {
            // POO-481 U6: the plan store applies the same monotonic revision
            // gate shared with the sessions:planProjection hydration pull.
            applyPlanProjection(sessionId, effect.projection)
            break
          }
        }
      }

      // Clear pending permissions and credentials on complete
      if (eventType === 'complete') {
        setPendingPermissions(prevPerms => {
          if (prevPerms.has(sessionId)) {
            const next = new Map(prevPerms)
            // POO-378: card-bearing browser requests are all dropped here —
            // their reminder travels as an `info` system message. Card-less
            // browser requests keep the POO-286 retention (no reminder source
            // on old servers); non-browser requests are dropped as before.
            const retained = retainPermissionsAfterComplete(next.get(sessionId) || [])
            if (retained.length) next.set(sessionId, retained)
            else next.delete(sessionId)
            return next
          }
          return prevPerms
        })
        setPendingCredentials(prevCreds => {
          if (prevCreds.has(sessionId)) {
            const next = new Map(prevCreds)
            next.delete(sessionId)
            return next
          }
          return prevCreds
        })
      }
    }

    // POO-421 B1: ONE commit path for agent events — a non-deferred event and
    // a merged text delta go through exactly this function, so the streaming/
    // handoff vs idle branch decision (atom read, isProcessing) and the commit
    // order (process → effects → background tasks → atom update) are shared.
    const commitAgentEvent = (agentEvent: AgentEvent, sessionId: string, workspaceId: string) => {
      // Check if session is currently streaming (atom is source of truth)
      const atomSession = store.get(sessionAtomFamily(sessionId))
      const isStreaming = atomSession?.isProcessing === true
      const isHandoff = handoffEventTypes.has(agentEvent.type)

      // During streaming OR for handoff events: use atom as source of truth
      // This ensures all events during streaming see the complete state
      if (isStreaming || isHandoff) {
        const currentSession = atomSession ?? null

        // Process the event
        const { session: updatedSession, effects } = processAgentEvent(
          agentEvent,
          currentSession,
          workspaceId
        )

        // Update atom directly (UI sees update immediately)
        updateSessionDirect(sessionId, () => updatedSession)

        // Handle side effects
        handleEffects(effects, sessionId, agentEvent.type)

        // Handle background task events
        handleBackgroundTaskEvent(store, sessionId, agentEvent, agentEvent)

        // POO-468 review M1: completion reminders are decided in the MAIN
        // process for LOCAL sessions (a watched conversation stays silent, a
        // focused Polo gets the badge only — N5-B 做完了 never nudges — an
        // unfocused one gets the system notification). REMOTE workspaces keep
        // the PRE-468 renderer behavior (notify on complete while unfocused;
        // showSessionNotification no-ops unless the remote arm is on). The
        // metadata map needs no handoff-specific write: updateSessionDirect
        // above commits metadata value-compared on EVERY event — POO-416 C1.
        if (isHandoff) {
          if (agentEvent.type === 'complete' && !updatedSession.hidden) {
            const lastMessage = updatedSession.messages.findLast(
              m => (m.role === 'assistant' || m.role === 'plan') && !m.isIntermediate
            )
            // Strip markdown so OS notifications display clean plain text
            const rawPreview = lastMessage?.content?.substring(0, 200) || undefined
            const preview = rawPreview ? stripMarkdown(rawPreview).substring(0, 100) || undefined : undefined
            showSessionNotification(updatedSession, preview)
          }
        }

        return
      }

      // Not streaming: use per-session atoms directly (no sessionsAtom)
      const currentSession = store.get(sessionAtomFamily(sessionId))

      const { session: updatedSession, effects } = processAgentEvent(
        agentEvent,
        currentSession,
        workspaceId
      )

      // Handle side effects
      handleEffects(effects, sessionId, agentEvent.type)

      // Handle background task events
      handleBackgroundTaskEvent(store, sessionId, agentEvent, agentEvent)

      // Update per-session atom. POO-416 C1: updateSessionAtom already commits
      // the session's metadata into the map (value-compared), so the former
      // duplicate direct write of the same metadata here is gone.
      updateSessionDirect(sessionId, () => updatedSession)
    }
    // The coalescer's applier always commits through the LATEST effect
    // instance (the effect re-registers per dep change; the coalescer
    // instance survives).
    commitTextDeltaRef.current = (event: TextDeltaEvent) => {
      commitAgentEvent(event, event.sessionId, windowWorkspaceId ?? '')
    }

    // POO-421 B1 (review M1): the routing rules (delta→schedule /
    // deleted→drop / other→flush-then-commit) live in the pure
    // routeAgentEvent — unit-owned, see
    // event-processor/__tests__/route-agent-event.isolated.ts. The port
    // binds the stable coalescer methods for the effect's routing calls.
    const coalescerPort = { schedule: scheduleTextDelta, flush: flushTextDeltas, drop: dropTextDeltas }

    const cleanup = window.electronAPI.onSessionEvent((event: SessionEvent) => {
      if (!('sessionId' in event)) return

      const sessionId = event.sessionId
      const workspaceId = windowWorkspaceId ?? ''

      // Session lifecycle events are handled explicitly (not by the agent event processor).
      if (event.type === 'session_created') {
        // SNAPSHOT LIFECYCLE: the guard scope opens BEFORE the fetch RPC and
        // closes after the payload has been applied synchronously.
        pendingQuestionGuardRef.current.beginSnapshot()
        // P70-BOOT-03 epoch fence: captured before either fetch RPC — a
        // receipt computed for an account session that has since ended
        // (auth failure/logout/reset) is dropped below, same pattern as the
        // loading path. Without it a stale list would overwrite the session
        // table and dropAllTextDeltas would discard the new scope's pending
        // text-delta buffers.
        const capturedEpoch = accountSessionEpochRef.current
        window.electronAPI.getSessionMessages(sessionId)
          .then((createdSession: Session | null) => {
            if (createdSession) {
              const existingMeta = store.get(sessionMetaMapAtom).has(sessionId)
              if (existingMeta) {
                replaceLoadedSession(createdSession)
              } else {
                addSession(createdSession)
              }
              syncSessionOptionsFromSession(createdSession)
              applyPendingQuestions(prev => syncPendingQuestionFromSession(prev, createdSession, pendingQuestionGuardRef.current))
              setPendingPlanModeRequests(prev => syncPendingPlanModeRequestFromSession(prev, createdSession, pendingPlanModeRequestGuardRef.current))
              return
            }
            return window.electronAPI.getSessions().then((sessions) => {
              // Account session ended while a fetch was in flight: publish
              // nothing for the superseded account.
              if (accountSessionEpochRef.current !== capturedEpoch) return
              // POO-421 B1 (review L1 consistency): this fallback is the
              // third whole-population rewrite (alongside the snapshot apply
              // and resetAccountScopedClientState) — initializeSessions
              // replaces the in-memory population wholesale, so discard the
              // pending text-delta buffers first: flushing could land text
              // onto an evicted atom and ghost a session back into the shell.
              dropAllTextDeltas()
              // POO-421: the population rewrite replaces the transcript every
              // target points into — clear all late-delta targets with it.
              clearLateDeltaTargets()
              initializeSessions(sessions)
            })
          })
          .catch((error: unknown) => console.error('Failed to handle session_created event:', error))
          .finally(() => pendingQuestionGuardRef.current.endSnapshot())
        return
      }

      if (event.type === 'session_deleted') {
        // POO-421 B1 (review M1): the deleted session's pending text-delta
        // buffer is DISCARDED by the router (never landed into a removed
        // atom — landing it would resurrect a ghost session). session_deleted
        // is not an AgentEvent, so the commit sink is unreachable for it; the
        // guard below would explode loudly if the router ever changed that.
        routeAgentEvent(event, sessionId, coalescerPort, () => {
          throw new Error('routeAgentEvent must never commit a session_deleted event')
        })
        // POO-421: the late-delta target is renderer-only state for the
        // deleted session's transcript — it dies with the session here (the
        // branch bypasses processAgentEvent, so nothing else clears it).
        clearLateDeltaTargets(sessionId)
        // Deletion is a terminal state: the pending question (if any) expires —
        // clear unconditionally so no stale card survives in any window
        // (repeated events are idempotent).
        applyPendingQuestions(prev => clearPendingQuestionForDeletedSession(prev, sessionId, pendingQuestionGuardRef.current))
        setPendingPlanModeRequests(prev => clearPendingPlanModeRequestForDeletedSession(prev, sessionId))
        clearChatTransferProgress(store, sessionId)
        removeSession(sessionId)
        return
      }

      // P0-2 render_ui skeleton streaming: renderer-internal channel. Feed the
      // ephemeral accumulator and stop — the event must never reach the agent
      // event processor (no message state) and by dto contract never reaches
      // tab protocol pages either (whitelist excludes the type). seq rides
      // along: the accumulator drops non-increasing deliveries.
      if (event.type === 'tool_input_delta') {
        appendGenUiToolInputDelta(sessionId, event.toolUseId, event.delta, event.seq)
        return
      }

      // POO-330 (A4): transient path-flow store progress — drives the
      // composer's storing chip (percent + thin bar). Renderer-internal UI
      // state only: never persisted, never reaches the agent event processor,
      // and the entry itself is removed when the store RPC settles
      // (beginAttachmentStoreProgress / endAttachmentStoreProgress in
      // handleSendMessage), so a session switch has nothing to restore.
      if (event.type === 'attachment_store_progress') {
        applyAttachmentStoreProgress(store, sessionId, event.progressKey, event.copiedBytes, event.totalBytes)
        return
      }

      // POO-332 T5 (D7 #5): transient chat-transfer progress — overlays the
      // upload result rows' per-item progress. Renderer-internal UI state
      // only: never persisted, dropped on the job's terminal event (the
      // landed marker row re-renders from the settled tool result).
      if (event.type === 'chat_transfer_progress') {
        applyChatTransferProgress(store, sessionId, event)
        return
      }

      const agentEvent = event as unknown as AgentEvent

      // Track activity for stale session watchdog
      trackSessionActivity(sessionId)

      // POO-177 QUOTA-01: a turn the server terminated with a structured
      // billing rejection never reaches a renderer catch block — the
      // post-persist error event and the in-stream typed_error both absorb
      // it. Classify the carried classification and drive the identical
      // latch a rejected send writes, so the managed banner (and its 刷新)
      // exists wherever a managed rejection actually lands.
      if (event.type === 'error' || event.type === 'typed_error') {
        applyEventBillingBlockForSession(sessionId, event.billingClassification)
      }

      // Dispatch window event when compaction completes
      // This allows FreeFormInput to sequence the plan execution message after compaction
      // Note: markCompactionComplete is called on the backend (sessions.ts) to ensure
      // it happens even if CMD+R occurs during compaction
      if (event.type === 'info' && event.statusType === 'compaction_complete') {
        window.dispatchEvent(new CustomEvent('craft:compaction-complete', {
          detail: { sessionId }
        }))
      }

      // POO-421 B1 (rules 01–03, review M1): routeAgentEvent owns the
      // delta/flush discipline — only `text_delta` coalesces (schedule
      // applies the leading edge through commitAgentEvent and merges the
      // STREAM_TEXT_COMMIT_MIN_INTERVAL_MS window into ONE landing); any
      // OTHER event lands the session's pending deltas FIRST, so start /
      // tool / status / complete / error / stop / handoff events keep their
      // order relative to the text that preceded them. A failing flush is
      // logged and swallowed (review L3): the triggering event — a
      // complete/error a session cannot recover without — still commits.
      routeAgentEvent(agentEvent, sessionId, coalescerPort, (routed) =>
        commitAgentEvent(routed, sessionId, workspaceId))
    })

    return cleanup
  }, [
    processAgentEvent,
    clearLateDeltaTargets,
    scheduleTextDelta,
    flushTextDeltas,
    dropTextDeltas,
    trackSessionActivity,
    windowWorkspaceId,
    store,
    updateSessionDirect,
    replaceLoadedSession,
    initializeSessions,
    addSession,
    removeSession,
    syncSessionOptionsFromSession,
    applyPermissionModeState,
    reconcilePermissionModeState,
    applyGoalProjection,
    applyPlanProjection,
    applyEventBillingBlockForSession,
    dropAllTextDeltas,
    showSessionNotification,
  ])

  // Transport reconnect recovery — refresh session metadata plus active/processing
  // session content after stale reconnects.
  useEffect(() => {
    const cleanup = window.electronAPI.onReconnected(async (isStale: boolean) => {
      if (!isStale) {
        // Server replayed buffered events — we're caught up, nothing to do
        console.info('[App] Reconnected with event replay — no refresh needed')
        return
      }

      console.warn('[App] Stale reconnect — refreshing session metadata and active/processing sessions')

      const refreshedMetaMap = await refreshSessionListMetadataFromServer({
        removeMissing: false,
        reason: 'stale-reconnect',
        selectedSessionId: sessionSelection.selected,
      })
      const metaMap = refreshedMetaMap ?? store.get(sessionMetaMapAtom)
      const refreshIds = getSessionsToRefreshAfterStaleReconnect(metaMap, sessionSelection.selected)

      console.info(`[App] Stale reconnect — refreshing ${refreshIds.length} session(s):`, refreshIds)

      // Refresh full message content only for the active session plus any
      // session still marked processing after the metadata refresh.
      for (const sessionId of refreshIds) {
        let refreshResult = await refreshSessionFromServer(sessionId)
        if (refreshResult !== 'refreshed') {
          // Server may need time to restart session subprocess after reconnect,
          // or it may still be lazily loading session messages.
          for (const delay of [2000, 4000]) {
            console.warn(`[App] Retrying session refresh for ${sessionId} after ${delay}ms (${refreshResult})`)
            await new Promise(r => setTimeout(r, delay))
            refreshResult = await refreshSessionFromServer(sessionId)
            if (refreshResult === 'refreshed') break
          }
        }
      }

      // Final fallback: if the active session is still empty, force a reload
      // even when the session is already marked loaded.
      if (sessionSelection.selected) {
        const session = store.get(sessionAtomFamily(sessionSelection.selected))
        if (session && (!session.messages || session.messages.length === 0)) {
          console.warn('[App] Active session still has no messages after stale reconnect refresh — forcing message reload')
          await store.set(forceSessionMessagesReloadAtom, sessionSelection.selected)
        } else if (session) {
          console.info(`[App] Stale reconnect recovery complete — active session has ${session.messages?.length ?? 0} messages`)
        }
      }

    })

    return cleanup
  }, [store, sessionSelection.selected, refreshSessionFromServer, refreshSessionListMetadataFromServer])

  // Listen for menu bar events
  useEffect(() => {
    const unsubNewChat = window.electronAPI.onMenuNewChat(() => {
      setMenuNewChatTrigger(n => n + 1)
    })
    // POO-392 fix2 (M1): the native menu Close Tab relay moved INTO TabShell
    // (isReady-gated) so the menu-click path rides the context's managed
    // closeTab — the App-level bare closeTabAtom write used to bypass the
    // ProductSpace stop-and-close ask. onMenuCloseTab is no longer
    // subscribed here.
    // POO-392: the native menu Settings entry (⌘, semantics) TOGGLES the
    // singleton settings tab — with it already active the previous tab comes
    // back; otherwise it opens on the tab's current category.
    const unsubSettings = window.electronAPI.onMenuOpenSettings(() => {
      openGlobalSettings(null, 'toggle')
    })
    const unsubShortcuts = window.electronAPI.onMenuKeyboardShortcuts(() => {
      openGlobalSettings('shortcuts')
    })
    // POO-117 P117-07: new-window requests initiated in the main process
    // (native menu, webview shortcut) have no renderer caller to await —
    // failures are pushed here so they are never a silent no-op.
    const unsubNewWindowFailed = window.electronAPI.onMenuNewWindowFailed((reason) => {
      toast.error(newWindowFailureMessage(reason))
    })
    return () => {
      unsubNewChat()
      unsubSettings()
      unsubShortcuts()
      unsubNewWindowFailed()
    }
  }, [])

  // POO-205 C9 (R12): the server's CREATE/SEND refusals for a project the
  // user no longer belongs to arrive as the coded `prj_not_found` (C7a). The
  // renderer closing move is the SAME reconciliation copy as the list
  // reconciliation: close that project's tab (if open) + toast + the
  // project-scoped last-selected cleanup. Personal spaces never receive the
  // code — no space branch needed. Callers keep their own error faces.
  const handleProjectLostError = useCallback((error: unknown, projectId: string | null | undefined) => {
    handleCodedProjectLoss(store, { error, projectId, workspaceId: windowWorkspaceId })
  }, [store, windowWorkspaceId])

  const handleCreateSession = useCallback(async (workspaceId: string, options?: import('../shared/types').CreateSessionOptions): Promise<Session> => {
    // POO-205 (Spec Q2/G4), POO-269 D10: an entered project rides EVERY
    // creation path in EVERY committed space — the immutable projectId plus
    // the authoritative context snapshot the lightweight entry published
    // (name / purpose / instructions). Uncommitted windows (null) and
    // sessions without an entered project carry nothing: the trusted side
    // owns the default binding. The bus scope-stamps the active project to
    // this account + committed space, so a stale read after a space/account
    // switch answers null here.
    const activeProject = resolveCreationActiveProject(productSpace.activeProductSpace, currentAdminUser?.userId)
    const attachedOptions = attachProjectToCreateOptions(options, activeProject)
    let session: Session
    try {
      session = await window.electronAPI.createSession(workspaceId, attachedOptions)
    } catch (error) {
      // C7a's not-member refusal — the bound project is gone for this user.
      handleProjectLostError(error, activeProject?.projectId)
      throw error
    }
    // Add to per-session atom and metadata map (no sessionsAtom)
    addSession(session)
    syncSessionOptionsFromSession(session)

    return session
  }, [addSession, currentAdminUser?.userId, handleProjectLostError, productSpace.activeProductSpace, syncSessionOptionsFromSession])

  // Dedicated, trusted creation path for the Edit Popover session: the server
  // stamps the 'edit-popover' origin + owner identity. The generic
  // handleCreateSession above can never grant that origin.
  const handleCreateEditPopoverSession = useCallback(async (
    workspaceId: string,
    options: import('@polo-ai/shared/protocol').CreateEditPopoverSessionOptions,
  ): Promise<Session> => {
    // POO-205 C6, POO-269 D9: the popover edits the machine-local workspace's
    // config with assistant compute — never allowed in ANY committed space
    // (the session cannot exist there; the EditPopover trigger is disabled
    // in advance). This is the creation backstop: no session, the same
    // reason surfaced as a toast — the enterprise wording for an enterprise
    // space, the project-session wording (U9) elsewhere.
    // POO-253 v2 narrow exception: a session that binds a project
    // (`options.projectId` — the project-skill mini editor) is a members-
    // scoped PROJECT session and is allowed through.
    const activeSpace = productSpace.activeProductSpace
    if (activeSpace && !options.projectId) {
      const reason = t(activeSpace.kind === 'enterprise'
        ? 'editPopover.enterpriseUnsupported'
        : 'editPopover.projectSessionUnsupported')
      toast.error(reason)
      throw new Error(reason)
    }
    const session = await window.electronAPI.createEditPopoverSession(workspaceId, options)
    // Add to per-session atom and metadata map (no sessionsAtom)
    addSession(session)
    syncSessionOptionsFromSession(session)

    return session
  }, [addSession, syncSessionOptionsFromSession, productSpace.activeProductSpace, t])

  // Deep link navigation is initialized later after handleInputChange is defined

  const handleDeleteSession = useCallback(async (sessionId: string, skipConfirmation = false): Promise<boolean> => {
    // Show confirmation dialog before deleting (unless skipped or session is empty)
    if (!skipConfirmation) {
      // Check if session has any messages using session metadata from Jotai store
      // We use store.get() instead of closing over sessions to prevent memory leaks
      // (closures would retain the full sessions array with all messages)
      const metaMap = store.get(sessionMetaMapAtom)
      const meta = metaMap.get(sessionId)
      // Session is empty if it has no lastFinalMessageId (no assistant responses) and no name (set on first user message)
      const isEmpty = !meta || (!meta.lastFinalMessageId && !meta.name)

      if (!isEmpty) {
        // In-app confirm dialog (same design-system ConfirmDialog as every
        // other destructive ask) instead of the OS-native one: names the
        // session and states the deletion is irreversible. Cancel/ESC never
        // deletes. Empty sessions above skip this ask entirely.
        const confirmed = await requestDeleteConfirm(
          deleteSessionConfirmSpec(meta?.name || t('chat.session'), t),
        )
        if (!confirmed) return false
      }
    }

    try {
      await window.electronAPI.deleteSession(sessionId)
    } catch (error) {
      console.error('Failed to delete session:', error)
      // Keep the session in the list and tell the user instead of failing silently.
      toast.error(t('toast.failedToDeleteSession'))
      return false
    }
    // Remove from per-session atom and metadata map (no sessionsAtom)
    removeSession(sessionId)
    return true
  }, [store, removeSession, t, requestDeleteConfirm])

  // Auto-delete handler for empty sessions (fire-and-forget, no confirmation)
  const handleAutoDeleteEmptySession = useCallback((sessionId: string) => {
    // Background cleanup: swallow RPC failures (logged only) so an empty
    // session's removal never interrupts the user with a toast.
    window.electronAPI.deleteSession(sessionId).catch((error) => {
      console.error('Failed to auto-delete empty session:', error)
    })
    removeSession(sessionId)
  }, [removeSession])

  const handleFlagSession = useCallback((sessionId: string) => {
    updateSessionById(sessionId, { isFlagged: true })
    window.electronAPI.sessionCommand(sessionId, { type: 'flag' })
  }, [updateSessionById])

  const handleUnflagSession = useCallback((sessionId: string) => {
    updateSessionById(sessionId, { isFlagged: false })
    window.electronAPI.sessionCommand(sessionId, { type: 'unflag' })
  }, [updateSessionById])

  const handleArchiveSession = useCallback((sessionId: string) => {
    updateSessionById(sessionId, { isArchived: true, archivedAt: Date.now() })
    window.electronAPI.sessionCommand(sessionId, { type: 'archive' })
  }, [updateSessionById])

  const handleUnarchiveSession = useCallback((sessionId: string) => {
    updateSessionById(sessionId, { isArchived: false, archivedAt: undefined })
    window.electronAPI.sessionCommand(sessionId, { type: 'unarchive' })
  }, [updateSessionById])

  /**
   * Set which session user is actively viewing (for unread state machine).
   * Called when user navigates to a session. Main process uses this to determine
   * whether to mark new assistant messages as unread.
   */
  // [leak fix] shell-owned viewing registration (token model). The shell is
  // the ONLY emitter: AppShell registers the displayed chat view with a fresh
  // token per view change and clears the previous token when the view moves
  // off a session. The main process CASes each clear against the token's own
  // binding, so out-of-order events can never hurt the successor session.
  const handleSetActiveViewingSession = useCallback((sessionId: string, token: string) => {
    // Optimistic UI update: clear hasUnread immediately
    updateSessionById(sessionId, { hasUnread: false })
    // Tell main process user is viewing this session
    window.electronAPI.sessionCommand(sessionId, { type: 'setActiveViewing', token, workspaceId: windowWorkspaceId ?? '' }).catch(() => {})
  }, [updateSessionById, windowWorkspaceId])

  /**
   * POO-467 (A5): the window/panel stopped displaying the session — in the
   * token model this is the shell-owned clear when the displayed chat view
   * moves off the session (view switch, tab leave, navigation away — only
   * these in-renderer moves reach here; renderer/window teardown cannot
   * send a clear, so a closed window's token stays registered and the
   * runtime handback waits for app quit = 既有行为). Main process
   * CASes the clear against the token's own binding, so a stale clear can
   * never clobber the conversation the user just switched to. No optimistic
   * hasUnread flip: leaving a conversation does not make it unread; the bell
   * only learns about it when something actually happens.
   * 注意力/所有权分工 (整合修复): this clear is the shell's display boundary
   * only — window blur/close never come through here. Blur is handled
   * main-side by the window-focus attention layer (the bell answers
   * 「token 活 且 所属窗口有焦点」), while the token itself stays bound for
   * the ownership return chain until the next set/clear or workspace
   * switch.
   */
  const handleClearActiveViewingSession = useCallback((sessionId: string, token: string) => {
    window.electronAPI.sessionCommand(sessionId, { type: 'clearActiveViewing', sessionId, token, workspaceId: windowWorkspaceId ?? '' }).catch(() => {})
  }, [windowWorkspaceId])

  const handleMarkSessionRead = useCallback((sessionId: string) => {
    // Update hasUnread flag (primary source of truth for NEW badge)
    // Also update lastReadMessageId for backwards compatibility
    updateSessionById(sessionId, (s) => {
      const lastFinalId = s.messages.findLast(
        m => (m.role === 'assistant' || m.role === 'plan') && !m.isIntermediate
      )?.id
      return {
        hasUnread: false,
        ...(lastFinalId ? { lastReadMessageId: lastFinalId } : {}),
      }
    })
    window.electronAPI.sessionCommand(sessionId, { type: 'markRead' })
  }, [updateSessionById])

  const handleMarkSessionUnread = useCallback((sessionId: string) => {
    // Set hasUnread flag (primary source of truth for NEW badge)
    updateSessionById(sessionId, { hasUnread: true, lastReadMessageId: undefined })
    window.electronAPI.sessionCommand(sessionId, { type: 'markUnread' })
  }, [updateSessionById])

  const handleSessionStatusChange = useCallback((sessionId: string, state: SessionStatus) => {
    updateSessionById(sessionId, { sessionStatus: state })
    window.electronAPI.sessionCommand(sessionId, { type: 'setSessionStatus', state })
  }, [updateSessionById])

  const handleRenameSession = useCallback((sessionId: string, name: string) => {
    updateSessionById(sessionId, { name })
    window.electronAPI.sessionCommand(sessionId, { type: 'rename', name })
  }, [updateSessionById])

  const checkAdminAccountDisabledBeforeSend = useCallback(async (): Promise<boolean> => {
    if (!currentAdminUser) return false

    // POO-415: a definite ACCOUNT_DISABLED verdict IS the end of the login
    // session — route it through the shared auth-failure flow so the
    // workbench (and the ProductSpaceProvider the landing page's strict
    // useProductSpaceContext readers depend on) is torn down together with
    // the account state. The old ad-hoc trio here left appState 'ready' with
    // a null provider value and crashed the whole surface into the root
    // error boundary the moment the verdict landed.
    try {
      const validation = await window.electronAPI.adminValidate()
      if (!validation.loggedIn && isAdminAccountDisabledResult(validation)) {
        handleAdminAuthFailure({ errorCode: 'ACCOUNT_DISABLED' })
        return true
      }
    } catch (error) {
      if (isAdminAccountDisabledResult({
        loggedIn: false,
        errorCode: String(readErrorField(error, 'errorCode') ?? readErrorField(error, 'code') ?? ''),
        status: Number(readErrorField(error, 'status')),
        message: getErrorText(error),
      })) {
        handleAdminAuthFailure({ errorCode: 'ACCOUNT_DISABLED' })
        return true
      }
    }

    return false
  }, [
    currentAdminUser,
    handleAdminAuthFailure,
  ])

  // POO-177 QUOTA-01: the opaque send attempt. Captured BEFORE any send RPC
  // (manual composer here; deep-link/action sends through the NavigationContext
  // callback below), resolved exactly once when its failure comes back — a
  // late failure from send A can never be attributed to send B, and an
  // unresolvable attempt degrades to an 'unknown' lease the Admin refresh
  // never touches.
  const captureSendAttempt = useCallback((sessionId: string): string | undefined => {
    const attemptId = `attempt-${++sendAttemptSeqRef.current}`
    const meta = store.get(sessionMetaMapAtom).get(sessionId)
    const connectionSlug = meta?.llmConnection
    const connection = connectionSlug ? llmConnections.find(item => item.slug === connectionSlug) : undefined
    const activeSpaceId = productSpaceRef.current.activeProductSpaceId ?? null
    sendAttemptLeasesRef.current.set(attemptId, {
      // Canonical billing evidence only: the session's ACTUAL admin-managed
      // connection inside the committed space. A slug prefix or the workspace
      // default proves nothing.
      source: connection?.managedBy === 'admin' && activeSpaceId ? 'admin-managed' : 'unknown',
      sessionId,
      connectionSlug,
      productSpaceId: activeSpaceId,
      accountId: currentAdminUserIdRef.current,
    })
    while (sendAttemptLeasesRef.current.size > 32) {
      const oldest = sendAttemptLeasesRef.current.keys().next().value
      if (oldest === undefined) break
      sendAttemptLeasesRef.current.delete(oldest)
    }
    return attemptId
  }, [store, llmConnections])

  const resolveSendLease = useCallback((attemptId: string | undefined, sessionId: string): BillingLatchSourceLease | undefined => {
    if (!attemptId) return undefined
    const lease = sendAttemptLeasesRef.current.get(attemptId)
    // Exactly-once consumption: a replayed failure cannot re-bind anything.
    sendAttemptLeasesRef.current.delete(attemptId)
    if (!lease || lease.sessionId !== sessionId) return undefined
    return lease
  }, [])

  const handleSendMessage = useCallback(async (sessionId: string, message: string, attachments?: FileAttachment[], skillSlugs?: string[], externalBadges?: ContentBadge[], elementReferences?: WebElementReference[], projectAssetRefs?: ProjectAssetMentionDraft[], fileEditSend?: FileEditSendParams) => {
    // Journey #8: the optimistic bubble's id, hoisted so the catch block can
    // strip exactly that bubble (the send's server receipt is unknown — the
    // failed attempt must not linger as a half-confirmed message).
    let optimisticUserMessageId: string | null = null
    // POO-177: the opaque send attempt — captured inside the try BEFORE the
    // first await (the lease must describe the send that actually fires, not
    // the model a later catch happens to find) and read in the catch.
    let sendAttemptId: string | undefined
    // POO-415 review: the pre-send processing flag, hoisted so BOTH the
    // disabled-verdict rollback and the failure path restore it instead of
    // stamping isProcessing: false over a still-running previous turn.
    let sendingMidStream = false
    try {
      if (chatAccessStatus) {
        return
      }

      if (llmConnectionsLoaded && llmConnections.length === 0) {
        return
      }

      sendAttemptId = captureSendAttempt(sessionId)

      // POO-415 review fix (S3): the baseline order here is capture → account
      // check → attachment store. An attachment send keeps that order: the
      // disabled verdict runs BEFORE any file is persisted into the session
      // folder or any partial-failure warning bubble is appended, and the
      // early return needs no rollback because no optimistic bubble exists
      // yet.
      // POO-438: the check is ISSUED here for BOTH paths as a plain promise
      // and the verdict is awaited at the delivery boundaries below: an
      // attachment send waits immediately (order unchanged), the plain-text
      // send waits exactly where it always did — right before sendMessage.
      // Honest scope (review): the plain-text path between the issue and
      // that await runs SYNCHRONOUS preparation only — the admin round trip
      // still sits on the click→delivery critical path, and the send-order
      // semantics are UNCHANGED: the verdict gates delivery (check before
      // send), so a disabled account's message is never delivered to the
      // model. The check runs exactly once per send (one promise, two await
      // sites).
      const hasAttachmentsForSend = !!attachments?.length
      const accountDisabledVerdict = checkAdminAccountDisabledBeforeSend()
      if (hasAttachmentsForSend && await accountDisabledVerdict) {
        return
      }

      // Capture pre-send processing state so we can flag mid-stream sends
      // for the queued badge (#616 follow-up — covers Pi steer path which
      // returns status 'accepted', not 'queued').
      sendingMidStream = store.get(sessionAtomFamily(sessionId))?.isProcessing === true

      // Step 1: Store attachments and get persistent metadata
      // POO-330 (D1-2): the flow fork lives in lib/attachment-send — path-flow
      // attachments (absolute OS path, no in-band content; composer describe
      // gate or restored Track P draft) go through file:storeAttachmentByPath
      // with a progressKey (A4 storing chip) and carry NO base64; everything
      // else rides the unchanged base64 channel. One failure never kills the
      // others, and failed names surface through the same warning path.
      let storedAttachments: StoredAttachment[] | undefined
      let processedAttachments: FileAttachment[] | undefined

      if (attachments?.length) {
        const outcome = await storeAttachmentsForSend(sessionId, attachments, {
          storeAttachment: (sid, a) => window.electronAPI.storeAttachment(sid, a),
          storeAttachmentByPath: (sid, input) => window.electronAPI.storeAttachmentByPath(sid, input),
          beginStoreProgress: entry => beginAttachmentStoreProgress(store, sessionId, entry),
          endStoreProgress: progressKey => endAttachmentStoreProgress(store, sessionId, progressKey),
        })
        storedAttachments = outcome.storedAttachments

        // Notify user about failed attachments
        const failedCount = outcome.failedAttachments.length
        if (failedCount > 0) {
          console.warn(`${failedCount} attachment(s) failed to store`)
          // Add warning message to session so user knows some attachments weren't included
          const failedNames = outcome.failedAttachments
            .map(a => a.name)
            .join(', ')
          updateSessionById(sessionId, (s) => ({
            messages: [...s.messages, {
              id: generateMessageId(),
              role: 'warning' as const,
              // i18n warning card copy ({{count}}/{{names}} interpolation);
              // the Info-themed bubble in ChatDisplay already carries the
              // "Warning" header, so the text itself stays plain.
              content: t('chat.attachments.storeFailedWarning', { count: failedCount, names: failedNames }),
              timestamp: Date.now()
            }]
          }))
        }

        // Step 2: Create processed attachments for Claude
        // - Office files: Convert to text with markdown content
        // - Others: Use original FileAttachment
        // - All: Include storedPath so agent knows where files are stored
        // - Resized images: Use resizedBase64 instead of original large base64
        processedAttachments = buildModelAttachments(outcome.storedAttachments, outcome.successfulAttachments)
      }

      // Step 3: Extract badges from mentions (sources/skills) with embedded icons
      // Badges are self-contained for display in UserMessageBubble and viewer
      // Merge with any externally provided badges (e.g., from EditPopover context badges)
      // Use workspace slug (not UUID) for skill qualification - SDK expects "workspaceSlug:skillSlug"
      // POO-306 D3: project callable skills the composer can insert join the
      // badge lookup — the sent user message shows NAME + icon, not the slug.
      const sentSession = store.get(sessionAtomFamily(sessionId)) as { projectId?: string; productSpaceId?: string } | null
      const callableForBadges = (windowWorkspaceId && sentSession?.projectId && sentSession?.productSpaceId)
        ? store.get(projectCallableSkillsAtomFamily(projectCallableSkillsScopeKey({
          workspaceId: windowWorkspaceId,
          productSpaceId: sentSession.productSpaceId,
          projectId: sentSession.projectId,
        }))).skills
        : []
      const badgeSkills = callableForBadges.length > 0
        ? [...skills, ...callableForBadges.map(composerSkillAsLoadedSkill)]
        : skills
      const mentionBadges: ContentBadge[] = windowWorkspaceSlug
        ? extractBadges(message, badgeSkills, sources, windowWorkspaceSlug)
        : []
      const badges: ContentBadge[] = [...(externalBadges || []), ...mentionBadges]

      // Step 4.1: Detect SDK slash commands (e.g., /compact) and create command badges
      // This makes /compact render as an inline badge rather than raw text
      const commandMatch = message.match(/^\/([a-z]+)(\s|$)/i)
      if (commandMatch && commandMatch[1].toLowerCase() === 'compact') {
        const commandText = commandMatch[0].trimEnd() // "/compact" without trailing space
        badges.unshift({
          type: 'command',
          label: 'Compact',
          rawText: commandText,
          start: 0,
          end: commandText.length,
        })
      }

      // Step 4.2: Detect plan execution messages and create file badges
      // Pattern: "Read the plan at <path> and execute it."
      // This is sent after compaction when accepting a plan, displays as clickable file badge
      // Only the file path is replaced with a badge - surrounding text remains visible
      const planExecuteMatch = message.match(/^(Read the plan at )(.+?)( and execute it\.?)$/i)
      if (planExecuteMatch) {
        const prefix = planExecuteMatch[1]      // "Read the plan at "
        const filePath = planExecuteMatch[2]    // the actual path
        const fileName = filePath.split('/').pop() || 'plan.md'
        badges.push({
          type: 'file',
          label: fileName,
          rawText: filePath,
          filePath: filePath,
          start: prefix.length,
          end: prefix.length + filePath.length,
        })
      }

      // Step 5: Create user message with StoredAttachments (for UI display)
      // Mark as isPending for optimistic UI — will be confirmed by user_message
      // event. Flag mid-stream sends as queued so the bubble renders with the
      // dashed-draft treatment immediately. Applies to both backends:
      // Pi steers (server emits status: 'accepted' but the renderer preserves
      // isQueued through that update) and Claude queues (server emits 'queued'
      // which confirms it). Cleared by 'processing' status or when the current
      // turn ends.
      const userMessage: Message = {
        id: generateMessageId(),
        role: 'user',
        content: message,
        timestamp: Date.now(),
        attachments: storedAttachments,
        badges: badges.length > 0 ? badges : undefined,
        isPending: true,  // Optimistic - will be confirmed by backend
        isQueued: sendingMidStream,
        // D2 (staging acceptance): the 指着说 reference snapshots ride the
        // optimistic bubble too — the confirm merge below re-stamps the
        // authoritative copy, but until it lands the chips must render (the
        // message card reads this field).
        ...(fileEditSend?.fileSelectionReferences && fileEditSend.fileSelectionReferences.length > 0
          ? { fileSelectionReferences: fileEditSend.fileSelectionReferences }
          : {}),
      }
      optimisticUserMessageId = userMessage.id

      // POO-415 review: the rollback below must restore everything the
      // optimistic write touches, so capture the pre-send list timestamp and
      // the exact timestamp this write stamps.
      const preSendLastMessageAt = store.get(sessionAtomFamily(sessionId))?.lastMessageAt
      const optimisticLastMessageAt = Date.now()

      // Optimistic UI update - add user message and set processing state
      updateSessionById(sessionId, (s) => ({
        messages: [...s.messages, userMessage],
        isProcessing: true,
        lastMessageAt: optimisticLastMessageAt
      }))

      // POO-415 (rule 01): for a plain-text send the account check runs AFTER
      // the optimistic bubble is on screen — the first send no longer waits
      // one admin round trip (87-243 ms) before the user's own message
      // appears. POO-438 (honest scope, review): the check was ISSUED above,
      // before the bubble, but everything between that issue and THIS
      // delivery boundary is synchronous — the admin round trip still lies
      // on the click→delivery critical path and only this boundary waits for
      // the verdict. Send-order semantics are UNCHANGED: check before send,
      // and a slow check leaves the bubble and composer live (UI never
      // freezes). A DISABLED verdict still blocks the send, but it no longer
      // latches a banner: the verdict routes through the shared auth-failure
      // flow, which takes the workbench — and with it the session table —
      // down together with the login session. The rollback below is therefore
      // the defensive fallback for the plain-text path (a no-op once the
      // session table has been cleared); an unexpected throw from the check
      // falls through to the shared failure path below, which strips the
      // same bubble. Attachment sends already consumed the verdict at their
      // store gate above — it never runs twice.
      if (!hasAttachmentsForSend && await accountDisabledVerdict) {
        updateSessionById(sessionId, (s) => ({
          // POO-415 review: the pre-send capture is a FALLBACK, not a verdict
          // about the present. The previous turn may have settled while the
          // check was in flight — an idle session must not be left stamped
          // processing — and a second send blocked in the same window must
          // not resurrect the flag its rollback already cleared: only a send
          // that appended to a RUNNING turn keeps the current flag.
          // lastMessageAt is restored only while it still holds THIS send's
          // optimistic timestamp, so a newer send's bump is never rolled
          // back and a blocked send never floats the list.
          isProcessing: sendingMidStream ? s.isProcessing : false,
          lastMessageAt: s.lastMessageAt === optimisticLastMessageAt ? preSendLastMessageAt : s.lastMessageAt,
          messages: optimisticUserMessageId
            ? stripFailedOptimisticMessage(s.messages, optimisticUserMessageId)
            : s.messages,
        }))
        return
      }

      // Step 6: Send to Claude with processed attachments + stored attachments for persistence.
      // Desktop interactive turns explicitly declare their invocation source so
      // request_user_input is registered for this turn (P0 entry-eligibility contract).
      // The Edit Popover exception is server-side: its session carries the
      // 'edit-popover' origin recorded at creation — no per-turn marker exists.
      await window.electronAPI.sendMessage(sessionId, message, processedAttachments, storedAttachments, {
        skillSlugs,
        badges: badges.length > 0 ? badges : undefined,
        // POO-135: picked web element references ride the same chain and are
        // persisted on the stored user message.
        elementReferences,
        // POO-196: the composer's @ project-asset mentions ride the same
        // chain. What is sent are MENTION REQUESTS (assetId/version/name);
        // the server resolves each one against the admin read path and stamps
        // the authoritative snapshot (per-reference ok/missing/stale/failed)
        // on the persisted user message — client-supplied values for the
        // snapshot fields are always dropped server-side.
        projectAssetRefs: projectAssetRefs && projectAssetRefs.length > 0
          ? projectAssetRefs.map((draft) => ({
            assetId: draft.assetId,
            version: draft.version,
            name: draft.name,
            status: 'ok' as const,
            snippet: null,
          }))
          : undefined,
        // POO-450 (U7): the point-and-say file-edit target and the captured
        // selection reference snapshots ride the send chain; SessionManager
        // consumes both (reminder block / persisted snapshots) in U6.
        ...(fileEditSend?.fileEdit ? { fileEdit: fileEditSend.fileEdit } : {}),
        ...(fileEditSend?.fileSelectionReferences && fileEditSend.fileSelectionReferences.length > 0
          ? { fileSelectionReferences: fileEditSend.fileSelectionReferences }
          : {}),
        optimisticMessageId: userMessage.id,
        invocationSource: 'desktop',
        // POO-134: an armed 目标模式 send declares the Goal start intent. The
        // server validates against the session's authoritative Goal state — a
        // start while a non-terminal Goal exists fails closed; the error text
        // is surfaced verbatim below and NEVER downgraded to an ordinary chat.
        // The accepted first projection disarms the intent (applyGoalProjectionAtom),
        // so follow-up messages during the run carry NO goalIntent.
        ...(goalStartIntentForSession(store.get, sessionId) ?? {}),
      })
      // The send was handed off: drop the composer's draft queue for this
      // session (FreeFormInput already cleared its copy).
      // HOME5F-04 (POO-543): a send that reached the server makes any residual
      // failure prompt for THIS session stale — clear it (billing-blocked
      // variant included; the composer is disabled while latched, so no send
      // can succeed through a live block). The billing latch itself (the
      // bannerDecision layer) keeps its own lifecycle.
      clearSessionSendFailure(store, sessionId)
      if (elementReferences && elementReferences.length > 0) {
        store.set(elementDraftRefsAtomFamily(sessionId), [])
      }
      if (projectAssetRefs && projectAssetRefs.length > 0) {
        store.set(projectAssetDraftRefsAtomFamily(sessionId), [])
      }
      // POO-450 (U7): the file-selection draft queue clears with the send,
      // same as the element/project-asset queues above.
      if (fileEditSend?.fileSelectionReferences && fileEditSend.fileSelectionReferences.length > 0) {
        store.set(fileSelectionDraftRefsAtomFamily(sessionId), [])
        // U8: the composer handoff's file-edit target rides the same send —
        // clear it with the refs.
        store.set(fileSelectionDraftTargetAtomFamily(sessionId), null)
      }
    } catch (error) {
      console.error('Failed to send message:', error)
      // Journey #8: a failed send is classified once, then applied. The
      // optimistic user bubble is ALWAYS stripped — the server receipt is
      // unknown, so no half-confirmed message lingers and no raw
      // "Failed to send message: …" text is persisted into the conversation.
      // U4: the classify+apply pair is the SHARED pipeline — the deep-link
      // `send=true` and `send-message` action paths funnel through the same
      // applier below, so all three entry points speak identical failure.
      applySendFailure(error, {
        sessionId,
        draft: message,
        hadGoalStartIntent: !!goalStartIntentForSession(store.get, sessionId),
        sendLease: resolveSendLease(sendAttemptId, sessionId),
      }, {
        store,
        setBillingLatch: (issue, quotaResetAt) => {
          commitBillingLatch(issue, quotaResetAt)
        },
        onBindBillingLease: bindBillingLatchLease,
      })
      // POO-205 C9 (R12): the C7a turn-start membership re-proof refused this
      // send — the bound project is gone for the user; close its tab (the
      // draft already returned through applySendFailure above).
      handleProjectLostError(error, store.get(sessionMetaMapAtom).get(sessionId)?.projectId)
      updateSessionById(sessionId, (s) => ({
        // POO-415 review: the pre-send capture is a FALLBACK, not a verdict
        // about the present — the previous turn may have settled while the
        // send was failing, so only a send that appended to a RUNNING turn
        // keeps the current flag; every other failure clears it.
        isProcessing: sendingMidStream ? s.isProcessing : false,
        messages: optimisticUserMessageId
          ? stripFailedOptimisticMessage(s.messages, optimisticUserMessageId)
          : s.messages,
      }))
    }
  }, [chatAccessStatus, checkAdminAccountDisabledBeforeSend, handleProjectLostError, llmConnections.length, llmConnectionsLoaded, store, updateSessionById, skills, sources, windowWorkspaceId, windowWorkspaceSlug, captureSendAttempt, resolveSendLease, commitBillingLatch, bindBillingLatchLease])


  // POO-177 QUOTA-01/02: the banner's manual billing refresh. The old U2
  // synchronous latch-clear is replaced by a real read: the canonical Admin
  // self-availability snapshot decides — an available receipt clears ONLY the
  // managed latch it was captured against (same revision, proven source
  // lease, unchanged connection), a blocked answer re-latches with the honest
  // Admin class, and anything unconfirmed keeps the latch with one light
  // feedback. No auto-send, no second quota store.
  const billingRefreshRead = useCallback(
    (input: AdminRefreshBillingRpcInput) => window.electronAPI.adminRefreshBilling(input),
    [],
  )
  // Composite scope of one refresh: account, space, context version, switch
  // state, epochs and the latch revision. The hook captures it at trigger and
  // re-checks it at settle, so a receipt for a superseded account/space — or
  // one computed while a NEW admission rejection already rewrote the latch —
  // is dropped before it can touch anything.
  const billingRefreshScopeKey = useCallback(() => [
    currentAdminUserIdRef.current,
    productSpaceRef.current.activeProductSpaceId,
    productSpaceRef.current.productSpaceContextKey,
    productSpaceRef.current.contextVersion,
    productSpaceRef.current.pendingSwitch ? 'switching' : 'settled',
    accountSessionEpochRef.current,
    currentAdminUserGenerationRef.current,
    billingLatchRevisionRef.current,
  ].join('|'), [])
  const billingRefresh = useBillingRefresh({
    read: billingRefreshRead,
    getScopeKey: billingRefreshScopeKey,
  })

  // `options.silent` (POO-259 PAY-TAB-11): the payment-center tab's leave
  // callback reuses this exact read (same latch lease, same revision guard)
  // but suppresses the three feedback toasts — the user just navigated
  // deliberately, not from a failed-send banner. The default (no options)
  // behaviour is byte-for-byte unchanged.
  const handleRecheckBilling = useCallback(async (options?: { silent?: boolean }) => {
    const issue = runtimeChatAccessIssueRef.current
    const lease = billingLatchLeaseRef.current
    // Only a proven admin-managed source, on a managed billing latch, for the
    // session/connection it actually failed on, is refreshable — a BYOK 402,
    // an unknown source or a connection that has since changed never is.
    if (!issue || !isManagedBillingIssue(issue)) return
    if (lease.source !== 'admin-managed' || !lease.sessionId || !lease.connectionSlug) return
    const activeSpaceId = productSpaceRef.current.activeProductSpaceId
    if (!activeSpaceId || lease.productSpaceId !== activeSpaceId) return
    const meta = store.get(sessionMetaMapAtom).get(lease.sessionId)
    const connection = meta?.llmConnection
      ? llmConnections.find(item => item.slug === meta.llmConnection)
      : undefined
    if (meta?.llmConnection !== lease.connectionSlug || connection?.managedBy !== 'admin') return

    const capturedRevision = billingLatchRevisionRef.current
    const settlement = await billingRefresh.refresh({
      expectedProductSpaceId: activeSpaceId,
      sessionId: lease.sessionId,
      expectedConnectionSlug: lease.connectionSlug,
    })
    if (!settlement) return
    // Defense in depth: the scope key already embeds the revision; this
    // re-check keeps the apply decision local to the latch write.
    if (!refreshResultApplies(capturedRevision, billingLatchRevisionRef.current)) return

    const silent = options?.silent === true
    const result = settlement.result
    if (!result || !result.success) {
      // 403 / 404 / contract / transport: keep the latch and its draft, one
      // light retry feedback — never a logout, never a fake success.
      if (!silent) toast.error(i18n.t('billingRecheck.refreshFailed'), { duration: 4000 })
      return
    }
    const outcome = resolveBillingRefreshOutcome(result.snapshot)
    if (outcome.kind === 'clears-latch') {
      commitBillingLatch(null)
      resetBillingLatchLease()
      if (!silent) toast.success(i18n.t('billingRecheck.refreshed'), { duration: 4000 })
      return
    }
    if (outcome.kind === 'reblocks') {
      // The canonical answer re-latches with the honest class. No reset time
      // is ever synthesized: a provider-metered read carries none.
      commitBillingLatch(outcome.issue)
      if (!silent) toast.success(i18n.t('billingRecheck.refreshed'), { duration: 4000 })
      return
    }
    if (!silent) toast.info(i18n.t('billingRecheck.notReady'), { duration: 4000 })
  }, [billingRefresh, commitBillingLatch, resetBillingLatchLease, store, llmConnections])

  // POO-259: the payment hook's tab entry — open-or-focus the singleton
  // payment-center tab. Only the non-secret scope identity enters the tab
  // model here; the /pay URL and the handoff ticket are resolved (and kept)
  // inside the view, never in atoms or persistence.
  const openPaymentCenter = useCallback((scope: { accountId: string; productSpaceId: string; workspaceId: string }) => {
    store.set(openPaymentCenterTabAtom, { ...scope, title: i18n.t('topbar.account.payment') })
  }, [store])

  // POO-326 U7: the shared admin-entries read (one instance for the whole
  // app) and the creation toast controller. 阻塞4: the hook is bound to the
  // account — a change drops the previous account's cache and 60s clock and
  // forces one read (the login-ready read included).
  const adminUserId = currentAdminUser?.userId ?? null
  const { entries: adminEntries, refreshIfStale: refreshAdminEntriesIfStale, refreshNow: refreshAdminEntriesNow } = useAdminEntries(adminUserId)
  // POO-326 阻塞1 (App 级真链路用例揭出的缺陷): useEnterpriseCreatedNotice
  // needs the TabShell context (closeTab), but the ONLY TabShellProvider
  // mounts INSIDE this component's JSX — calling the hook here crashes the
  // whole renderer at boot. The controller is therefore published by the
  // bridge INSIDE TabShellProvider (the same inner-half delegation the e2e
  // harness mirrors) and read through this ref.
  const showEnterpriseCreatedToastRef = useRef<((enterprise: { id: string; name: string }, switchToSpace: (enterpriseId: string) => void) => void) | null>(null)
  const onCreationToastBridgeController = useCallback((fn: ((enterprise: { id: string; name: string }, switchToSpace: (enterpriseId: string) => void) => void) | null) => {
    showEnterpriseCreatedToastRef.current = fn
  }, [])

  // POO-326 裁决1: the ticket-rejection memory is app-level and keyed by
  // account — an account change clears the OUTGOING account's keys (the
  // entries hook owns the gates reset above; the two resets ride the same
  // identity change).
  const lastAdminUserIdRef = useRef<string | null>(null)
  useEffect(() => {
    const previous = lastAdminUserIdRef.current
    lastAdminUserIdRef.current = adminUserId
    if (previous && previous !== adminUserId) clearAdminConsoleRejectionsForAccount(previous)
  }, [adminUserId])

  // POO-326 U7: the three console entries' tab flow — mark the click origin
  // (the view's error face distinguishes a click-opened tab from a
  // restart-restored one) then open-or-focus the kind's singleton tab. Only
  // the identity enters the tab model; the handoff ticket stays in the view.
  const openAdminConsoleTab = useCallback((scope: { accountId: string; kind: AdminConsoleTabKind }) => {
    markAdminConsoleClickOrigin(scope.accountId, scope.kind)
    const titleKey = scope.kind === 'creator-center'
      ? 'topbar.account.creatorCenter'
      : scope.kind === 'create-enterprise'
        ? 'productSpace.switcher.createEnterprise'
        : 'topbar.account.enterpriseAdmin'
    store.set(openAdminConsoleTabAtom, { accountId: scope.accountId, kind: scope.kind, title: i18n.t(titleKey) })
  }, [store])

  // POO-326 U7 (rule 08): leaving an embedded admin console tab — the silent,
  // throttled space-list read AND admin-entries read. Skipped mid-switch
  // (the space hook fences the rest).
  const onAdminConsoleLeft = useCallback(() => {
    if (!productSpaceRef.current.activeProductSpaceId || productSpaceRef.current.pendingSwitch) return
    void refreshProductSpacesIfStale()
    refreshAdminEntriesIfStale()
  }, [refreshProductSpacesIfStale, refreshAdminEntriesIfStale])

  // POO-326 U7: the entries read — throttled by default, `{ force: true }`
  // for the creation-success and qualification-refusal re-reads.
  const refreshAdminEntries = useCallback((options?: { force?: boolean }) => {
    if (options?.force) refreshAdminEntriesNow()
    else refreshAdminEntriesIfStale()
  }, [refreshAdminEntriesIfStale, refreshAdminEntriesNow])

  // POO-326 U7 (rule 07): the create-enterprise tab reported a fresh
  // ENTERPRISE id (the backend console URL's second segment — `Enterprise.id`,
  // NOT `ProductSpace.id`; POO-326 review 阻塞1). Force-read the space list
  // (interval bypassed — rule 08) and the entries once, resolve the name by
  // `space.kind === 'enterprise' && space.enterpriseId === enterpriseId`, and
  // show the toast; the switch then rides the matched space's OWN
  // `space.id` (`requestSwitch` consumes ProductSpace ids). No name → no
  // toast (failure silent, 决定 4).
  const onEnterpriseCreated = useCallback((enterpriseId: string) => {
    void (async () => {
      const list = await refreshProductSpacesIfStale({ force: true })
      refreshAdminEntriesNow()
      const source = list ?? productSpaceRef.current.productSpaces
      const space = source.find(item => item.kind === 'enterprise' && item.enterpriseId === enterpriseId)
      if (!space) return
      showEnterpriseCreatedToastRef.current?.({ id: enterpriseId, name: space.name }, () => {
        void requestSwitch(space.id)
      })
    })()
  }, [refreshProductSpacesIfStale, refreshAdminEntriesNow, requestSwitch])

  // POO-259 PAY-TAB-11: leaving the payment tab silently re-checks billing
  // through the same canonical read as the banner. Wrapped in an arrow
  // function on purpose — handleRecheckBilling takes an options object, and
  // passing the reference directly would let a DOM/event object land in
  // that parameter slot.
  // POO-271 (review r2): it also silently re-runs the scoped AI-config sync,
  // but ONLY as recovery for an already-blocked space — adminSyncConnections
  // is destructive on non-auth failure (the Main handler wipes the managed
  // connection store), so a healthy space is never re-synced from here
  // (shouldSilentlyResyncConnections). The guard also covers the teardown
  // path: PaymentCenterView reports on unmount-while-active, so after a
  // logout/auth failure this callback would otherwise run post-logout and
  // fire a second handleAdminAuthFailure. Overlap: a sync already running
  // owns the state (counter > 0), the epoch logic makes a second one
  // harmless — the skip is only about redundant work.
  const onPaymentCenterLeft = useCallback(() => {
    void handleRecheckBilling({ silent: true })
    if (!productSpaceRef.current.activeProductSpaceId || productSpaceRef.current.pendingSwitch) return
    if (!shouldSilentlyResyncConnections({ connectionCount: llmConnectionsRef.current.length })) return
    if (aiConfigSyncInFlightRef.current > 0) return
    void scopedAiConfigSyncRef.current()
  }, [handleRecheckBilling])

  // POO-271: focus/visibility refresh — the third silent sync trigger.
  // Connections used to arrive only at startup / space switch, so a gift or
  // redemption applied while the user was in another window (or the app was
  // minimized) still needed a re-login. Review r2 narrows the sync to
  // recovery: adminSyncConnections is destructive on non-auth failure, so
  // the silent sync may only start when the active space is ALREADY blocked
  // (empty connection list — shouldSilentlyResyncConnections), never on a
  // healthy one. Review r3 splits the handler into two INDEPENDENT parts:
  // 1. Billing-latch recheck — a latch rides managed connections that are IN
  //    the list, so it must NOT wait behind the empty-list gate. It carries
  //    its own 60s marker (lastFocusBillingRecheckAtRef) — at most one
  //    silent recheck per focus window, independent of the sync.
  // 2. Connection recovery sync — throttled by the GLOBAL last-sync marker
  //    (shouldRefreshOnFocus; every sync start refreshes it) and
  //    single-flight. The in-flight flag only wraps the sync: every early
  //    return happens before it is raised, so none can strand it.
  const focusRefreshInFlightRef = useRef(false)
  const lastFocusBillingRecheckAtRef = useRef<number | null>(null)
  // POO-326 U4 (rule 08): the silent space-list read on window focus /
  // visibility. Assigned per render like productSpaceDeepLinkHandlersRef so
  // runThrottledFocusRefresh stays a stable callback.
  const productSpaceAutoRefreshRef = useRef<() => void>(() => {})
  productSpaceAutoRefreshRef.current = () => { void refreshProductSpacesIfStale() }
  const runThrottledFocusRefresh = useCallback(() => {
    if (!productSpaceRef.current.activeProductSpaceId || productSpaceRef.current.pendingSwitch) return
    const now = Date.now()
    // Part 3 — space list auto refresh (POO-326 U4 rule 08): silent, 60s
    // throttled and switch-fenced inside the hook itself.
    productSpaceAutoRefreshRef.current()
    // Part 1 — billing latch recheck (read-only canonical read).
    if (
      runtimeChatAccessIssueRef.current != null
      && shouldRefreshOnFocus(lastFocusBillingRecheckAtRef.current, now, FOCUS_REFRESH_MIN_INTERVAL_MS)
    ) {
      lastFocusBillingRecheckAtRef.current = now
      void handleRecheckBilling({ silent: true })
    }
    // Part 2 — connection recovery sync (empty-list gate, review r2).
    if (focusRefreshInFlightRef.current) return
    if (!shouldSilentlyResyncConnections({ connectionCount: llmConnectionsRef.current.length })) return
    if (!shouldRefreshOnFocus(lastAiConfigSyncAtRef.current, now, FOCUS_REFRESH_MIN_INTERVAL_MS)) return
    if (aiConfigSyncInFlightRef.current > 0) return
    focusRefreshInFlightRef.current = true
    void scopedAiConfigSyncRef.current()
      .catch(() => {})
      // Single-flight spans the whole sync, not just the dispatch.
      .finally(() => { focusRefreshInFlightRef.current = false })
  }, [handleRecheckBilling])
  const throttledFocusRefreshRef = useRef(runThrottledFocusRefresh)
  throttledFocusRefreshRef.current = runThrottledFocusRefresh

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') throttledFocusRefreshRef.current()
    }
    const handleWindowFocus = () => throttledFocusRefreshRef.current()
    window.addEventListener('focus', handleWindowFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('focus', handleWindowFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  // U4 (product-closure 2026-10-27): the deep-link send paths (send=true and
  // send-message) funnel their failures through the SAME applier as the
  // manual send above, so billing answers latch the banner and the draft is
  // recoverable no matter which entry point tripped. POO-177: the optional
  // 4th argument is the opaque attempt captured before the RPC fired; an
  // unresolvable attempt degrades to an 'unknown' lease.
  const applyDeepLinkSendFailure = useCallback((sessionId: string, error: unknown, draft: string, sendAttempt?: string) => {
    applySendFailure(error, {
      sessionId,
      draft,
      hadGoalStartIntent: !!goalStartIntentForSession(store.get, sessionId),
      sendLease: resolveSendLease(sendAttempt, sessionId),
    }, {
      store,
      setBillingLatch: (issue, quotaResetAt) => {
        commitBillingLatch(issue, quotaResetAt)
      },
      onBindBillingLease: bindBillingLatchLease,
    })
    // Deep-link sends carry no renderer-side optimistic bubble (the manual
    // path's strip above is manual-only); just clear the processing flag.
    updateSessionById(sessionId, (s) => ({ isProcessing: false }))
    // POO-205 C9 (R12): same lost-project close as the manual send path —
    // the U4 contract keeps all three send entries speaking identical failure.
    handleProjectLostError(error, store.get(sessionMetaMapAtom).get(sessionId)?.projectId)
  }, [handleProjectLostError, store, updateSessionById, resolveSendLease, commitBillingLatch, bindBillingLatchLease])

  // U4: asked at fire time (the deep-link auto-send runs from a setTimeout —
  // a render closure would be stale) so a latched block stops the send before
  // any network call, mirroring the manual-send guard.
  const isChatSendBlocked = useCallback(() => chatAccessStatusRef.current != null, [])

  const handleApplySendBlocked = useCallback((sessionId: string, draft: string) => {
    applySendBlockedByLatch(sessionId, draft, { store })
    updateSessionById(sessionId, (s) => ({ isProcessing: false }))
  }, [store, updateSessionById])

  // HOME5F-04 (POO-543): the deep-link send paths own no store of their own —
  // the SAME clear-on-success rides in as a callback, mirroring the failure
  // pipeline injection above. A settled send makes any residual failure prompt
  // for that session stale (billing-blocked included; see the composer path).
  const clearDeepLinkSendFailure = useCallback((sessionId: string) => {
    clearSessionSendFailure(store, sessionId)
  }, [store])

  /**
   * Unified handler for all session option changes.
   * Handles persistence and backend sync for each option type.
   */
  const handleSessionOptionsChange = useCallback((sessionId: string, updates: SessionOptionUpdates) => {
    setSessionOptions(prev => {
      const next = new Map(prev)
      const current = next.get(sessionId) ?? defaultSessionOptions
      next.set(sessionId, mergeSessionOptions(current, updates))
      return next
    })

    // Handle persistence/backend for specific options
    if (updates.permissionMode !== undefined) {
      // Sync permission mode change with backend
      window.electronAPI.sessionCommand(sessionId, { type: 'setPermissionMode', mode: updates.permissionMode })
    }
    if (updates.planMode !== undefined) {
      // POO-565: sync the plan overlay toggle with the backend
      window.electronAPI.sessionCommand(sessionId, { type: 'setPlanMode', value: updates.planMode })
    }
    if (updates.thinkingLevel !== undefined) {
      // Sync thinking level change with backend (session-level, persisted)
      window.electronAPI.sessionCommand(sessionId, { type: 'setThinkingLevel', level: updates.thinkingLevel })
    }
  }, [sessionOptions])

  /**
   * POO-134: Goal lifecycle commands (暂停/继续/结束) via the existing
   * sessionCommand channel. Server-authoritative — a {ok:false,error} result
   * or a thrown RPC surfaces the server's error text verbatim as a toast.
   */
  const handleGoalCommand = useCallback((sessionId: string, command: 'goalPause' | 'goalResume' | 'goalEnd') => {
    void (async () => {
      try {
        const result = await window.electronAPI.sessionCommand(sessionId, { type: command })
        if (
          result
          && typeof result === 'object'
          && 'ok' in result
          && (result as { ok?: unknown }).ok === false
        ) {
          const errorText = (result as { error?: string }).error ?? ''
          toast.error(i18n.t('goal.commandFailed', { error: errorText }), { duration: 5000 })
        }
      } catch (error) {
        toast.error(i18n.t('goal.commandFailed', {
          error: error instanceof Error ? error.message : String(error),
        }), { duration: 5000 })
      }
    })()
  }, [])

  /**
   * POO-481 U6: resume the session's paused task list. Fire-and-forget by
   * contract — the planResume command settles only when the resumed turn ends
   * (U4 review), so NOTHING in the UI awaits this promise for state; the
   * strip's paused→running flip rides the plan_projection event stream. The
   * awaited result here exists solely to surface a server-side rejection as
   * a toast (same shape as the goal commands).
   */
  const handlePlanResume = useCallback((sessionId: string) => {
    void (async () => {
      try {
        const result = await window.electronAPI.sessionCommand(sessionId, { type: 'planResume' })
        if (
          result
          && typeof result === 'object'
          && 'ok' in result
          && (result as { ok?: unknown }).ok === false
        ) {
          const errorText = (result as { error?: string }).error ?? ''
          toast.error(i18n.t('chat.plan.commandFailed', { error: errorText }), { duration: 5000 })
        }
      } catch (error) {
        toast.error(i18n.t('chat.plan.commandFailed', {
          error: error instanceof Error ? error.message : String(error),
        }), { duration: 5000 })
      }
    })()
  }, [])

  // Handle input draft changes per session with debounced persistence
  const draftSaveTimeoutRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  // Cleanup draft save timers on unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      draftSaveTimeoutRef.current.forEach(clearTimeout)
      draftSaveTimeoutRef.current.clear()
    }
  }, [])

  // Getter for draft text - reads from ref without triggering re-renders
  const getDraft = useCallback((sessionId: string): string => {
    const draft = sessionDraftsRef.current.get(sessionId) as unknown
    const text = draft && typeof draft === 'object'
      ? (draft as { text?: unknown }).text
      : draft
    return coerceInputText(text)
  }, [])

  // Getter for persisted attachment refs (path + name only — not hydrated files).
  // Consumers that need FileAttachment objects should call hydrateDraftAttachments.
  const getDraftAttachmentRefs = useCallback((sessionId: string): DraftAttachmentRef[] => {
    const attachments = sessionDraftsRef.current.get(sessionId)?.attachments
    return Array.isArray(attachments) ? attachments : []
  }, [])

  // Hydrate persisted attachment refs into full FileAttachment objects.
  //  - Track C (ref.content set): reconstruct directly from the inlined bytes.
  //    Its 20MB inline cap is unchanged (lib/drafts.ts CONTENT_PERSIST_CAP).
  //  - Track P (path-only): POO-330 (A3) restores through file:describeAttachment —
  //    metadata only, no content read (the old 50MB readUserAttachment whole-file
  //    read is gone for path-backed drafts). Missing/moved/out-of-scope files are
  //    silently dropped with a console warn — same UX as any other editor draft
  //    restore when the backing file is gone.
  const hydrateDraftAttachments = useCallback(async (sessionId: string): Promise<FileAttachment[]> => {
    const attachments = sessionDraftsRef.current.get(sessionId)?.attachments
    const refs = Array.isArray(attachments) ? attachments : []
    if (refs.length === 0) return []
    const results = await Promise.all(
      refs.map(async (ref) => {
        if (ref.content) {
          return attachmentFromContentRef(ref)
        }
        try {
          const attachment = await attachmentFromPathRef(
            ref,
            input => window.electronAPI.describeAttachment(input),
          )
          if (!attachment) {
            console.warn('[drafts] Attachment missing on restore, dropping:', ref.path)
            return null
          }
          return attachment
        } catch (err) {
          console.warn('[drafts] Failed to restore attachment, dropping:', ref.path, err)
          return null
        }
      })
    )
    return results.filter((a): a is FileAttachment => a !== null)
  }, [])

  // Write a debounced snapshot of the current ref entry to disk.
  const schedulePersistDraft = useCallback((sessionId: string) => {
    const existingTimeout = draftSaveTimeoutRef.current.get(sessionId)
    if (existingTimeout) {
      clearTimeout(existingTimeout)
    }
    const timeout = setTimeout(() => {
      const draft = sessionDraftsRef.current.get(sessionId) ?? { text: '' }
      window.electronAPI.setDraft(sessionId, draft)
      draftSaveTimeoutRef.current.delete(sessionId)
    }, DRAFT_SAVE_DEBOUNCE_MS)
    draftSaveTimeoutRef.current.set(sessionId, timeout)
  }, [])

  const handleInputChange = useCallback((sessionId: string, value: string) => {
    const text = coerceInputText(value)
    const existing = sessionDraftsRef.current.get(sessionId)
    const existingAttachments = Array.isArray(existing?.attachments) ? existing.attachments : []
    const nextDraft: SessionDraft = {
      text,
      ...(existingAttachments.length > 0
        ? { attachments: existingAttachments }
        : {}),
    }
    const isEmpty = !nextDraft.text && (!nextDraft.attachments || nextDraft.attachments.length === 0)
    if (isEmpty) {
      sessionDraftsRef.current.delete(sessionId)
    } else {
      sessionDraftsRef.current.set(sessionId, nextDraft)
    }
    schedulePersistDraft(sessionId)
  }, [schedulePersistDraft])

  const handleAttachmentsChange = useCallback((sessionId: string, attachments: FileAttachment[]) => {
    const existing = sessionDraftsRef.current.get(sessionId)
    const refs: DraftAttachmentRef[] = []
    for (const a of attachments) {
      const ref = toDraftRef(a)
      if (ref) {
        refs.push(ref)
      } else {
        console.warn('[drafts] attachment exceeds per-draft size cap, not persisted:', a.name, a.size)
      }
    }
    const nextDraft: SessionDraft = {
      text: coerceInputText(existing?.text),
      ...(refs.length > 0 ? { attachments: refs } : {}),
    }
    const isEmpty = !nextDraft.text && (!nextDraft.attachments || nextDraft.attachments.length === 0)
    if (isEmpty) {
      sessionDraftsRef.current.delete(sessionId)
    } else {
      sessionDraftsRef.current.set(sessionId, nextDraft)
    }
    schedulePersistDraft(sessionId)
  }, [schedulePersistDraft])

  // Open new chat - creates session and selects it
  // Used by components via AppShellContext and for programmatic navigation
  const openNewChat = useCallback(async (params: NewChatActionParams = {}) => {
    if (!windowWorkspaceId) {
      console.warn('[App] Cannot open new chat: no workspace ID')
      return
    }

    const session = await handleCreateSession(windowWorkspaceId)

    if (params.name) {
      await window.electronAPI.sessionCommand(session.id, { type: 'rename', name: params.name })
    }

    // Navigate to the chat view - this sets both selectedSession and activeView
    navigate(routes.view.allSessions(session.id))

    // Pre-fill input if provided (after a small delay to ensure component is mounted)
    if (params.input) {
      setTimeout(() => handleInputChange(session.id, params.input!), 100)
    }
  }, [windowWorkspaceId, handleCreateSession, handleInputChange])

  const handleRespondToPermission = useCallback(async (
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: import('../shared/types').PermissionResponseOptions,
  ) => {
    const success = await window.electronAPI.respondToPermission(sessionId, requestId, allowed, alwaysAllow, options)

    if (success) {
      // Remove only the first permission from the queue (the one we just responded to)
      setPendingPermissions(prev => {
        const next = new Map(prev)
        const queue = next.get(sessionId) || []
        const remainingQueue = queue.filter(p => p.requestId !== requestId || (!!options?.browserActionPhase && p.browserAction?.phase !== options.browserActionPhase))
        if (remainingQueue.length === 0) {
          next.delete(sessionId)
        } else {
          next.set(sessionId, remainingQueue)
        }
        return next
      })
      // Note: No need to force session refresh - per-session atoms update automatically
    } else {
      // Response failed (agent/session gone) - clear the permission anyway
      // to avoid UI being stuck with stale permission
      setPendingPermissions(prev => {
        const next = new Map(prev)
        const queue = next.get(sessionId) || []
        const remainingQueue = queue.filter(p => p.requestId !== requestId || (!!options?.browserActionPhase && p.browserAction?.phase !== options.browserActionPhase))
        if (remainingQueue.length === 0) {
          next.delete(sessionId)
        } else {
          next.set(sessionId, remainingQueue)
        }
        return next
      })
    }
  }, [])

  const handleRespondToCredential = useCallback(async (sessionId: string, requestId: string, response: CredentialResponse) => {
    const success = await window.electronAPI.respondToCredential(sessionId, requestId, response)

    if (success) {
      // Remove only the first credential from the queue (the one we just responded to)
      setPendingCredentials(prev => {
        const next = new Map(prev)
        const queue = next.get(sessionId) || []
        const remainingQueue = queue.slice(1) // Remove first item
        if (remainingQueue.length === 0) {
          next.delete(sessionId)
        } else {
          next.set(sessionId, remainingQueue)
        }
        return next
      })
      // Note: No need to force session refresh - per-session atoms update automatically
    } else {
      // Response failed (agent/session gone) - clear the credential anyway
      // to avoid UI being stuck with stale credential request
      setPendingCredentials(prev => {
        const next = new Map(prev)
        const queue = next.get(sessionId) || []
        const remainingQueue = queue.slice(1)
        if (remainingQueue.length === 0) {
          next.delete(sessionId)
        } else {
          next.set(sessionId, remainingQueue)
        }
        return next
      })
    }
  }, [])

  // Resolve a pending agent question (answer or "skip for now").
  // Terminal results clear the card; transient_failure rejects so the
  // QuestionRequest component keeps its state and allows retry.
  const handleRespondToQuestion = useCallback(async (
    sessionId: string,
    resolution: QuestionResolution,
  ): Promise<QuestionResolutionResult> => {
    const result = await window.electronAPI.respondToQuestion(sessionId, resolution)
    // requestId-conditional cleanup: if the agent already fired a follow-up
    // question (q2) while this resolution (q1) was in flight, the stale
    // resolution must not delete the newer card.
    const resolvedRequestId = questionResolutionRequestId(resolution)

    switch (result.status) {
      case 'accepted':
      case 'cancelled':
      case 'already_answered':
        applyPendingQuestions(prev => removePendingQuestionForSession(prev, sessionId, resolvedRequestId, pendingQuestionGuardRef.current))
        break
      case 'stale':
      case 'session_missing':
        // One-time readable notice, then drop the stale card
        toast.error(i18n.t('toast.questionNoLongerActive'), { duration: 5000 })
        applyPendingQuestions(prev => removePendingQuestionForSession(prev, sessionId, resolvedRequestId, pendingQuestionGuardRef.current))
        break
      case 'transient_failure':
        throw new Error(result.message)
    }

    return result
  }, [])

  // Locate the Edit Popover session that still owns an active pending
  // question for the given workspace + popover owner and seed it into the
  // shared pendingQuestions map. The popover's hidden session is not reachable
  // through the session list, so a reopen / renderer reload / app restart
  // would otherwise orphan the persisted request. The server derives the
  // association from the session's 'edit-popover' origin + the authoritative
  // pendingQuestion + an exact workspace/owner match, so it clears exactly
  // when the lifecycle ends (answered, skipped, replaced, stopped, archived,
  // deleted) and can never cross workspaces or popover owners.
  const handleGetEditPopoverPendingQuestion = useCallback(async (workspaceId: string, popoverOwner: string): Promise<EditPopoverRestoreOutcome> => {
    // SNAPSHOT LIFECYCLE: the guard scope opens BEFORE the lookup RPC and
    // closes after the seed has been applied synchronously — terminal markers
    // are pinned for the whole in-flight window (an RPC rejection absorbs as
    // transient; retry ownership (bounded loop) lives in
    // useEditPopoverSessionRestore).
    let outcome: EditPopoverRestoreOutcome = { outcome: 'transient' }
    await applySnapshotUnderGuard(
      pendingQuestionGuardRef.current,
      () => window.electronAPI.getEditPopoverPendingQuestion(workspaceId, popoverOwner),
      result => {
        if (!result) {
          outcome = { outcome: 'empty' }
          return
        }
        // Seed the authoritative request through the SNAPSHOT path (fill-only
        // + terminal guard) — the same ordering rules as a session fetch: a
        // realtime card that arrived while the RPC was in flight is never
        // overwritten, and a terminal (resolved/superseded) requestId is
        // never re-seeded. usePendingQuestion(inlineSessionId) resolves and
        // every existing event-driven cleanup keeps working.
        applyPendingQuestions(prev => syncPendingQuestionFromSession(prev, { id: result.sessionId, pendingQuestion: result.request }, pendingQuestionGuardRef.current))
        outcome = { outcome: 'found', sessionId: result.sessionId }
      },
    )
    return outcome
  }, [])

  const openSessionBrowserLink = useOpenBrowserLink(window.electronAPI.browserPane, {
    scopeKey: productSpace.productSpaceContextKey,
    sessionId: sessionSelection.selected ?? undefined,
  })

  // POO-265 U4b r1 M5: the conversation-link opener (Spec D3 desktop split +
  // the failure toast) — one implementation shared with the E2E harness host.
  // Not memoized: useLinkInterceptor keeps the callback referentially stable
  // through its options ref, and the closures must read the CURRENT selection.
  const openChatLink = createChatLinkOpener({
    getSessionId: () => sessionSelection.selected ?? null,
    t,
    // Webui fallback (r1 m3: with the area surface present but no selected
    // conversation the route is 'external' now — the legacy presenter this
    // used to fall back to was deleted with the old sidebar chain).
    openLegacy: openSessionBrowserLink,
  })

  // Centralized link interceptor: classifies file types and decides whether to
  // show an in-app preview overlay or open externally. Replaces the old
  // handleOpenFile/handleOpenUrl that always opened in external apps.
  const linkInterceptor = useLinkInterceptor({
    sessionId: () => sessionSelection.selected ?? null,
    // Scope seal (Review R33/R34): every opened preview is stamped with the
    // immutable ProductSpace context key that opened it.
    scopeKey: () => productSpace.productSpaceContextKey ?? null,
    openFileExternal: async (path) => {
      try {
        await window.electronAPI.openFile(path)
      } catch (error) {
        // POO-304 修复批 P1-4 (复查): error.message is main-process English
        // prose — never shown in the interface. One localized line; the raw
        // error stays in the console for diagnosis.
        console.error('File open rejected:', error)
        toast.error(t('toast.failedToOpenFile'), {
          description: t('chat.unknownError'),
        })
      }
    },
    openUrl: async (url) => {
      try {
        // U4b r1 M5: the desktop/webui conversation-link split is shared
        // production code (lib/chat-link-routing) — the E2E harness host page
        // mounts the same opener, and lib/__tests__/chat-link-routing owns
        // the route matrix (three routes + the area-failure toast). Area
        // failures are handled inside the opener (the
        // `browserArea.openUrl.failed` toast); external/legacy failures
        // propagate to this outer handler, which keeps the generic toast and
        // the URL-blocked guidance.
        await openChatLink(url)
      } catch (error) {
        // POO-304 (D1): the interface never surfaces error.message (main-process
        // English prose). The failure is one localized line; details stay in
        // the console for diagnosis.
        console.error('URL open rejected:', error)
        toast.error(t('toast.failedToOpenLink'), {
          description: t('link.blocked.generic'),
        })
      }
    },
    showInFolder: async (path) => {
      try {
        await window.electronAPI.showInFolder(path)
      } catch (error) {
        // POO-304 修复批 P1-4 (复查): localized copy only — error.message
        // (main-process English prose) goes to the console, not the toast.
        console.error('Failed to show in folder:', error)
        toast.error(t("toast.failedToReveal", { fileManager: getFileManagerName() }), {
          description: t('chat.unknownError'),
        })
      }
    },
    readFile: (path) => window.electronAPI.readFile(path),
    readFileDataUrl: (path) => window.electronAPI.readFileDataUrl(path),
    readFileBinary: (path) => window.electronAPI.readFileBinary(path),
  })
  // Entering the narrow viewport closes any retained file preview: the
  // narrow-Home surface never mounts the preview renderer, and a retained
  // preview must not resurface when the window is widened again.
  // Review R33/R34: a preview SEALED to a previous scope (stale epoch/key)
  // is closed as well — the render-time rejection below covers the first
  // committed layout; this passive close releases the retained state.
  useEffect(() => {
    if (!linkInterceptor.previewState) return
    const stale = narrowViewport
      || linkInterceptor.previewState.scopeKey !== (productSpace.productSpaceContextKey ?? null)
    if (stale) linkInterceptor.closePreview()
  }, [narrowViewport, linkInterceptor.previewState, linkInterceptor.closePreview, productSpace.productSpaceContextKey])

  // Render-time scope seal (Review R33/R34): a preview opened under a
  // PREVIOUS account/ProductSpace epoch is rejected SYNCHRONOUSLY — the
  // target scope's first committed layout never mounts or displays the
  // stale preview overlay/content/path. (The passive close above then
  // releases the retained state.)
  const previewScopeKey = linkInterceptor.previewState?.scopeKey ?? null
  const previewStale =
    linkInterceptor.previewState !== null
    && previewScopeKey !== (productSpace.productSpaceContextKey ?? null)

  useEffect(() => {
    return () => { void window.electronAPI.canvasPane.release().catch(() => {}) }
  }, [productSpace.productSpaceContextKey])

  const connectionState = useTransportConnectionState()
  const showTransportConnectionBanner = shouldShowTransportConnectionBanner(connectionState)

  const handleReconnectTransport = useCallback(() => {
    void window.electronAPI.reconnectTransport().catch((error) => {
      const message = error instanceof Error ? error.message : t('chat.unknownError')
      toast.error(t('toast.reconnectFailed'), { description: message })
    })
  }, [])

  const handleOpenFile = linkInterceptor.handleOpenFile
  const handleOpenUrl = linkInterceptor.handleOpenUrl

  // POO-265 U8b (Spec D9): desktop file links route to the conversation's
  // browser area first — `browserArea.openFile` (a file tab; the same path
  // already open switches, U8a dedup). A 'preview' outcome — webui, no
  // selected conversation, or a Main-side fallback (out-of-scope / sensitive
  // / missing / remote workspace) — keeps the legacy path below: classify →
  // in-app overlay / external app. webui has no browserArea, so the old
  // overlay stays its ONLY preview surface (Spec D14); the decision lives in
  // the shared lib/chat-link-routing (routeChatFileLink).
  const handleOpenFileRouted = useCallback((path: string, click?: { relativeToSession?: boolean; rawPath?: string }) => {
    // U8 r2: the opened-ends / preview-keeps-the-sandbox-viewer combination
    // now lives in the shared opener (lib/chat-link-routing onPreview).
    // POO-366: the classifier's raw href spelling (`rawPath`) and the
    // step-④ session-relative flag ride through to Main.
    const openInArea = createChatFileLinkOpener({
      getSessionId: () => sessionSelection.selected ?? null,
      onPreview: handleOpenFile,
    })
    void openInArea(path, click)
  }, [sessionSelection.selected, handleOpenFile])

  // POO-265 U8 r2 (review B-M3): the FILE_FALLBACK broadcast finally has its
  // production consumer — in-page trusted clicks and ⌘⇧T restore rejections
  // have no RPC return value, so the broadcast is the only feedback channel.
  // Sensitive → toast only; outside-scope → the NON-routed sandbox viewer +
  // toast; missing / invalid-path → the sandbox viewer's error face. The
  // shared handler (lib/file-fallback) filters to the current conversation;
  // the harness host page mounts the same one.
  useFileFallback({
    sessionId: sessionSelection.selected,
    activeWorkspaceId: windowWorkspaceId,
    remoteWorkspaceId: windowRemoteWorkspaceId,
    openInSandboxViewer: handleOpenFile,
    t,
  })

  // Account-menu entry → Polo-scope settings (client shell), landing on the
  // app category. POO-125 / POO-392: a GLOBAL entry — it opens the singleton
  // settings tab ('open' intent: always lands on the tab, never toggles back).
  // The ⌘, / native-menu toggle rides onOpenSettingsToggle below. The
  // assistant sidebar entry is the assistant-scope path.
  const handleOpenSettings = useCallback(() => {
    openGlobalSettings(DEFAULT_SETTINGS_SUBPAGE)
  }, [])

  // ⌘, / app.settings action / native menu → toggle semantics (POO-392): with
  // the settings tab already active the remembered non-settings tab comes
  // back; otherwise the settings tab opens on its current category.
  const handleOpenSettingsToggle = useCallback(() => {
    openGlobalSettings(null, 'toggle')
  }, [])

  const handleOpenKeyboardShortcuts = useCallback(() => {
    openGlobalSettings('shortcuts')
  }, [])

  // Show reset confirmation dialog
  const handleReset = useCallback(() => {
    setShowResetDialog(true)
  }, [])

  // Execute reset after user confirms in dialog
  const executeReset = useCallback(async () => {
    const logoutSnapshot = {
      accountId: currentAdminUserIdRef.current,
      generation: currentAdminUserGenerationRef.current,
    }
    const isCurrentLogout = () => (
      currentAdminUserIdRef.current === logoutSnapshot.accountId
      && currentAdminUserGenerationRef.current === logoutSnapshot.generation
    )
    invalidateProductSpaceDeepLinkRefresh()
    // P70-BOOT-03: the reset ends the account session — in-flight receipts of
    // the old account are invalidated up front (fail-closed; a failed logout
    // simply reloads on the next entry).
    invalidateAccountSession()
    try {
      const result = await window.electronAPI.logout()
      if (!result.success || !isCurrentLogout()) {
        // Non-thrown outcome (RPC resolved with success=false) or a concurrent
        // logout superseded this one: preserved legacy behavior — close the
        // dialog silently without a toast.
        setShowResetDialog(false)
        return
      }
      invalidateProductSpaceDeepLinkRefresh()
      // Reset all state. POO-313: the FULL clear stays here (memory included)
      // — a reset must truly forget. Main's auth:logout deletes credentials
      // and config.json but NOT preferences.json, where the per-account
      // verified space context persists, so the reset has to clear the
      // device ledger and the verified context explicitly (unlike logout and
      // auth failure, which keep the memory).
      clearProductSpaceAccount(logoutSnapshot.accountId)
      resetAccountScopedClientState()
      commitCurrentAdminUser(null)
      // Reset setupNeeds to force fresh onboarding start
      setSetupNeeds({
        needsBillingConfig: true,
        needsCredentials: true,
        needsAdminLogin: false,
        isFullyConfigured: false,
      })
      // Reset onboarding hook state
      onboarding.reset()
      setIdentityStepAllowed(false)
      setAppState('onboarding')
      setShowResetDialog(false)
    } catch (error) {
      console.error('Reset failed:', error)
      // Surface the failure and keep the confirmation dialog open so the
      // user can retry (previously the dialog closed with no feedback).
      toast.error(t('toast.resetFailed'))
    }
  }, [
    commitCurrentAdminUser,
    onboarding,
    clearProductSpaceAccount,
    invalidateAccountSession,
    invalidateProductSpaceDeepLinkRefresh,
    resetAccountScopedClientState,
    t,
  ])

  const handleAdminLogout = useCallback(async () => {
    const logoutSnapshot = {
      accountId: currentAdminUserIdRef.current,
      generation: currentAdminUserGenerationRef.current,
    }
    const isCurrentLogout = () => (
      currentAdminUserIdRef.current === logoutSnapshot.accountId
      && currentAdminUserGenerationRef.current === logoutSnapshot.generation
    )
    invalidateProductSpaceDeepLinkRefresh()
    // P70-BOOT-03: the logout ends the account session — old-account
    // receipts are invalidated up front (fail-closed, same as reset).
    invalidateAccountSession()
    // The Main fence and any prepared switch transaction must be revoked
    // BEFORE credentials are invalidated — otherwise a stale fence survives
    // the logout. A failed revoke aborts the logout (fail-closed): credential
    // cleanup never completes against a live runtime scope.
    // N1 note: on THIS early-return path the epoch bump above has no paired
    // commitCurrentAdminUser setState, so the ClientPageProvider keyed remount
    // is deferred to the next re-render — the direction stays fail-closed (the
    // shell is left as-is, nothing of a NEXT scope can be observed), and the
    // render-phase scope seal re-seals it anyway on any later scope change.
    try {
      const revoke = await window.electronAPI.productSpaceRevokeActiveContext()
      if (!revoke?.success) {
        toast.error(t('productSpace.logout.revokeFailed'))
        return
      }
    } catch {
      toast.error(t('productSpace.logout.revokeFailed'))
      return
    }
    try {
      const result = await window.electronAPI.adminLogout()
      if (!isCurrentLogout()) return
      if (!result.success) {
        toast.error(t('onboarding.adminLogin.localLogoutFailed'))
        return
      }
      invalidateProductSpaceDeepLinkRefresh()
      // POO-313: logout keeps the per-account space memory — the same
      // account's next login restores its last-used space directly
      // (revised D-PC-15). Only the session scope is torn down.
      resetProductSpaceAccountState(logoutSnapshot.accountId)
      resetAccountScopedClientState()
      commitCurrentAdminUser(null)
      setSetupNeeds({
        needsBillingConfig: false,
        needsCredentials: false,
        needsAdminLogin: true,
        isFullyConfigured: false,
      })
      handleAdminRelogin()
      setIdentityStepAllowed(false)
      setAppState('onboarding')
    } catch (error) {
      console.error('Admin logout failed:', error)
      // The logout RPC itself threw: leave the shell as-is (fail-closed) and
      // tell the user instead of failing silently.
      toast.error(t('productSpace.logout.failed'))
    }
  }, [
    commitCurrentAdminUser,
    handleAdminRelogin,
    resetProductSpaceAccountState,
    invalidateAccountSession,
    invalidateProductSpaceDeepLinkRefresh,
    resetAccountScopedClientState,
    t,
  ])

  // Handle workspace selection
  // - Default: switch workspace in same window (in-window switching)
  // - With openInNewWindow=true: open in new window (or focus existing)
  const handleSelectWorkspace = useCallback(async (workspaceId: string, openInNewWindow = false) => {
    // If selecting current workspace, do nothing
    if (workspaceId === windowWorkspaceId) return

    if (openInNewWindow) {
      // Open (or focus) the window for the selected workspace
      window.electronAPI.openWorkspace(workspaceId)
    } else {
      // Switch workspace in current window
      // 1. Update the main process's window-workspace mapping
      await window.electronAPI.switchWorkspace(workspaceId)

      // 2. Update React state to trigger re-renders
      setWindowWorkspaceId(workspaceId)

      // 3. Clear selected session - the old session belongs to the previous workspace
      // and should not remain selected when switching to a new workspace.
      // This prevents showing stale session data from the wrong workspace.
      setSession({ selected: null })

      // 4. Clear pending permissions/credentials (not relevant to new workspace)
      setPendingPermissions(new Map())
      setPendingCredentials(new Map())

      // 5. Clear session options from previous workspace
      // (session IDs are unique UUIDs, but clearing prevents unbounded memory growth
      // and ensures no stale state from old workspace persists)
      setSessionOptions(new Map())

      // 6. Clear message drafts from previous workspace
      // (prevents memory growth on repeated workspace switches)
      sessionDraftsRef.current.clear()

      // 7. Reset sources and skills atoms to empty
      // (prevents stale data flash during workspace switch - AppShell will reload)
      store.set(sourcesAtom, [])
      store.set(skillsAtom, [])

      // 8. Clear session atoms BEFORE workspace switch
      // This prevents stale session data from the previous workspace being visible.
      store.set(sessionMetaMapAtom, new Map())
      store.set(sessionIdsAtom, [])

      // Note: NavigationContext detects the workspaceId change and handles
      // panel restoration from the stored workspace URL (or defaults to allSessions).
      // Sessions and theme will reload automatically due to windowWorkspaceId dependency
      // in useEffect hooks.
    }
  }, [windowWorkspaceId, setSession, store])

  // Handle workspace switch by slug (called by NavigationContext on popstate when ?ws= changes)
  const handleSwitchWorkspaceBySlug = useCallback((slug: string) => {
    const target = workspaces.find(w => w.slug === slug)
    if (target) {
      handleSelectWorkspace(target.id)
    }
  }, [workspaces, handleSelectWorkspace])

  // Handle workspace refresh (e.g., after icon upload)
  const handleRefreshWorkspaces = useCallback(() => {
    window.electronAPI.getWorkspaces().then(setWorkspaces)
  }, [])

  // Handle cancel during onboarding
  const handleOnboardingCancel = useCallback(() => {
    onboarding.handleCancel()
  }, [onboarding])

  // Build context value for AppShell component
  // This is memoized to prevent unnecessary re-renders
  // IMPORTANT: Must be before early returns to maintain consistent hook order
  const appShellContextValue = useMemo<AppShellContextType>(() => ({
    // Data
    // NOTE: sessions is NOT included - use sessionMetaMapAtom for listing
    // and useSession(id) hook for individual sessions. This prevents memory leaks.
    workspaces,
    activeWorkspaceId: windowWorkspaceId,
    activeWorkspaceSlug: windowWorkspaceSlug,
    llmConnections,
    workspaceDefaultLlmConnection,
    chatAccessStatus,
    onRetryAiConfigSync: runScopedAiConfigSync,
    onRecheckBilling: handleRecheckBilling,
    billingRecheckPending: billingRefresh.busy,
    // POO-259: the embedded payment center entry + its leave hook.
    openPaymentCenter,
    onPaymentCenterLeft,
    // POO-326 U7: the three embedded console entries.
    openAdminConsoleTab,
    onAdminConsoleLeft,
    adminEntries,
    refreshAdminEntries,
    onEnterpriseCreated,
    currentAdminUser,
    myProfile,
    onMyProfileEdited: handleMyProfileEdited,
    onAdminLogout: handleAdminLogout,
    refreshLlmConnections,
    pendingPermissions,
    pendingCredentials,
    pendingQuestions,
    pendingPlanModeRequests,
    getDraft,
    getDraftAttachmentRefs,
    hydrateDraftAttachments,
    sessionOptions,
    // Session callbacks
    onCreateSession: handleCreateSession,
    onCreateEditPopoverSession: handleCreateEditPopoverSession,
    onSendMessage: handleSendMessage,
    onRenameSession: handleRenameSession,
    onFlagSession: handleFlagSession,
    onUnflagSession: handleUnflagSession,
    onArchiveSession: handleArchiveSession,
    onUnarchiveSession: handleUnarchiveSession,
    onMarkSessionRead: handleMarkSessionRead,
    onMarkSessionUnread: handleMarkSessionUnread,
    onSetActiveViewingSession: handleSetActiveViewingSession,
    onClearActiveViewingSession: handleClearActiveViewingSession,
    onSessionStatusChange: handleSessionStatusChange,
    onDeleteSession: handleDeleteSession,
    onRespondToPermission: handleRespondToPermission,
    onRespondToCredential: handleRespondToCredential,
    onRespondToQuestion: handleRespondToQuestion,
    onGetEditPopoverPendingQuestion: handleGetEditPopoverPendingQuestion,
    filePreview: linkInterceptor.previewState && !previewStale && !narrowViewport ? <FilePreviewPane key={linkInterceptor.previewState.filePath} state={linkInterceptor.previewState} onClose={linkInterceptor.hidePreview} onRetry={() => handleOpenFileRouted(linkInterceptor.previewState!.filePath)} loadDataUrl={linkInterceptor.readFileDataUrl} loadPdfData={linkInterceptor.readFileBinary} isDark={isDark} /> : null,
    filePreviewVisible: linkInterceptor.previewVisible,
    filePreviewTitle: !previewStale ? linkInterceptor.previewState?.filePath.split('/').pop() : undefined,
    onHideFilePreview: linkInterceptor.hidePreview,
    onShowFilePreview: linkInterceptor.showPreview,
    onCloseFilePreview: linkInterceptor.closePreview,
    // File/URL handlers (U8b: desktop file links route to the area first)
    onOpenFile: handleOpenFileRouted,
    onOpenUrl: handleOpenUrl,
    // Workspace
    onSelectWorkspace: handleSelectWorkspace,
    onRefreshWorkspaces: handleRefreshWorkspaces,
    // App actions
    onOpenSettings: handleOpenSettings,
    onOpenSettingsToggle: handleOpenSettingsToggle,
    onOpenKeyboardShortcuts: handleOpenKeyboardShortcuts,
    onReset: handleReset,
    // Session options
    onSessionOptionsChange: handleSessionOptionsChange,
    // POO-134: Goal lifecycle (goalPause/goalResume/goalEnd)
    onGoalCommand: handleGoalCommand,
    // POO-481 U6: resume the paused task list (fire-and-forget; projection events drive the strip)
    onPlanResume: handlePlanResume,
    onInputChange: handleInputChange,
    onAttachmentsChange: handleAttachmentsChange,
    // New chat (via deep link navigation)
    openNewChat,
  }), [
    // NOTE: sessions removed to prevent memory leaks - components use atoms instead
    linkInterceptor.previewState, linkInterceptor.previewVisible, linkInterceptor.hidePreview, linkInterceptor.showPreview, linkInterceptor.closePreview, linkInterceptor.readFileDataUrl, linkInterceptor.readFileBinary, previewStale, narrowViewport, isDark,
    workspaces,
    windowWorkspaceId,
    windowWorkspaceSlug,
    llmConnections,
    workspaceDefaultLlmConnection,
    chatAccessStatus,
    runScopedAiConfigSync,
    handleRecheckBilling,
    billingRefresh.busy,
    openPaymentCenter,
    onPaymentCenterLeft,
    openAdminConsoleTab,
    onAdminConsoleLeft,
    adminEntries,
    refreshAdminEntries,
    onEnterpriseCreated,
    currentAdminUser,
    handleAdminLogout,
    refreshLlmConnections,
    pendingPermissions,
    pendingCredentials,
    pendingQuestions,
    pendingPlanModeRequests,
    getDraft,
    getDraftAttachmentRefs,
    hydrateDraftAttachments,
    sessionOptions,
    handleCreateSession,
    handleCreateEditPopoverSession,
    handleSendMessage,
    handleRenameSession,
    handleFlagSession,
    handleUnflagSession,
    handleArchiveSession,
    handleUnarchiveSession,
    handleMarkSessionRead,
    handleMarkSessionUnread,
    handleSetActiveViewingSession,
    handleClearActiveViewingSession,
    handleSessionStatusChange,
    handleDeleteSession,
    handleRespondToPermission,
    handleRespondToCredential,
    handleRespondToQuestion,
    handleGetEditPopoverPendingQuestion,
    handleOpenFileRouted,
    handleOpenUrl,
    handleSelectWorkspace,
    handleRefreshWorkspaces,
    handleOpenSettings,
    // POO-392 复查 C2: the value object forwards onOpenSettingsToggle — the
    // missing dep made a (currently stable) handler swap invisible to memo
    // consumers.
    handleOpenSettingsToggle,
    handleOpenKeyboardShortcuts,
    handleReset,
    handleSessionOptionsChange,
    handleGoalCommand,
    handlePlanResume,
    handleInputChange,
    handleAttachmentsChange,
    openNewChat,
  ])

  const handleSelectProductSpace = useCallback((productSpaceId: string) => {
    void requestSwitch(productSpaceId)
  }, [requestSwitch])

  // POO-326 U4: the silent automatic read for focus / account-menu-open
  // triggers (throttled + switch-fenced + fail-silent inside the hook).
  // POO-326 U3: the manual「刷新项目」channel is gone — the deep-link
  // refresh below is the only remaining direct refreshProductSpaces caller.
  const handleRefreshProductSpacesIfStale = useCallback(
    () => refreshProductSpacesIfStale(),
    [refreshProductSpacesIfStale],
  )

  const productSpaceContextValue = useMemo<ProductSpaceContextValue | null>(() => {
    if (
      !currentAdminUser?.userId
      || !productSpace.activeProductSpaceId
      || !productSpace.activeProductSpace
      || !productSpace.personalProductSpaceId
      || !productSpace.productSpaceContextKey
    ) {
      return null
    }
    return {
      accountId: currentAdminUser.userId,
      activeProductSpaceId: productSpace.activeProductSpaceId,
      activeProductSpace: productSpace.activeProductSpace,
      productSpaces: productSpace.productSpaces,
      allProductSpaces: productSpace.allProductSpaces,
      membershipListVerified: productSpace.membershipListVerified,
      personalProductSpaceId: productSpace.personalProductSpaceId,
      productSpaceContextKey: productSpace.productSpaceContextKey,
      contextVersion: productSpace.contextVersion,
      pendingSwitch: productSpace.pendingSwitch,
      onSelectProductSpace: handleSelectProductSpace,
      onRequestSwitch: requestSwitch,
      onRefreshProductSpacesIfStale: handleRefreshProductSpacesIfStale,
      onOpenCreateProject: handleOpenCreateProject,
      onRecoverActiveProductSpace: productSpace.recoverActiveProductSpace,
      onConfirmStopAndSwitch: () => {
        void confirmStopAndSwitch()
      },
      onRetryFailedStops: () => {
        void retryFailedStops()
      },
      onRetryTargetLoad: () => {
        void retryTargetLoad()
      },
      onCancelSwitch: cancelSwitch,
      onDismissTargetAccessLost: dismissTargetAccessLost,
      onStopSwitchExecution: (executionId: string) => {
        void stopSwitchExecution(executionId)
      },
    }
  }, [
    cancelSwitch,
    stopSwitchExecution,
    confirmStopAndSwitch,
    currentAdminUser?.userId,
    dismissTargetAccessLost,
    handleOpenCreateProject,
    handleRefreshProductSpacesIfStale,
    handleSelectProductSpace,
    requestSwitch,
    productSpace.activeProductSpace,
    productSpace.activeProductSpaceId,
    productSpace.allProductSpaces,
    productSpace.membershipListVerified,
    productSpace.contextVersion,
    productSpace.personalProductSpaceId,
    productSpace.productSpaceContextKey,
    productSpace.productSpaces,
    productSpace.pendingSwitch,
    productSpace.recoverActiveProductSpace,
    retryFailedStops,
    retryTargetLoad,
  ])
  const startupCatalogSpaceId = productSpaceContextValue?.activeProductSpaceId
  const startupCatalogContextKey = productSpaceContextValue?.productSpaceContextKey

  productSpaceScopeRef.current = {
    accountId: productSpaceContextValue?.accountId ?? null,
    activeId: productSpaceContextValue?.activeProductSpaceId ?? null,
    personalId: productSpaceContextValue?.personalProductSpaceId ?? null,
  }

  // A committed space switch remounts the whole shell through the context key
  // and reloads the session list so only target-space history is visible.
  const loadedSpaceContextVersionRef = useRef<number | null>(null)
  const previousActiveSpaceRef = useRef<string | null>(null)
  const lastCommittedSwitchRef = useRef<{ from: string; to: string; at: number } | null>(null)
  useEffect(() => {
    if (appState !== 'ready') return
    if (!productSpaceContextValue) return
    if (
      loadedSpaceContextVersionRef.current !== null
      && loadedSpaceContextVersionRef.current === productSpaceContextValue.contextVersion
    ) return
    const fromSpace = previousActiveSpaceRef.current
    previousActiveSpaceRef.current = productSpaceContextValue.activeProductSpaceId
    if (
      fromSpace
      && fromSpace !== productSpaceContextValue.activeProductSpaceId
      && productSpace.flowState === 'ready'
    ) {
      lastCommittedSwitchRef.current = {
        from: fromSpace,
        to: productSpaceContextValue.activeProductSpaceId,
        at: Date.now(),
      }
    }
    loadedSpaceContextVersionRef.current = productSpaceContextValue.contextVersion
    // A committed switch must not leave any origin-space projection behind:
    // previews, watchers, pending permission/credential prompts and session
    // atoms are dropped together with the keyed shell remount.
    linkInterceptor.closePreview()
    setPendingPermissions(new Map())
    setPendingCredentials(new Map())
    void window.electronAPI.unwatchSessionFiles().catch(() => {})
    setSessionsLoaded(false)
    void loadSessionsFromServer()
  }, [appState, productSpaceContextValue, loadSessionsFromServer, linkInterceptor.closePreview])

  useEffect(() => {
    if (!startupCatalogSpaceId) return
    let cancelled = false
    void window.electronAPI.productSpaceGetCatalog(
      startupCatalogSpaceId,
    ).then((result) => {
      if (cancelled) return
      if (!result.success) {
        // PC-F11 is a single global gate: a contract-incompatible Catalog
        // reported by this warmup — even when no useAppCatalog consumer is
        // mounted (e.g. a restored assistant tab) — must revoke the fence
        // and enter the upgrade screen. Network failures stay local.
        if (isProductSpaceContractUnsupported(result)) {
          reportProductSpaceContractFailure({
            errorCode: 'product_space_contract_unsupported',
            source: 'catalog-warmup',
          })
          return
        }
        emitAdminCatalogSessionAuthFailure(result)
      }
    }).catch(() => {
      // Home surfaces refresh failures; the unified Catalog has no legacy fallback.
    })
    return () => {
      cancelled = true
    }
  }, [startupCatalogContextKey, startupCatalogSpaceId])

  // Platform actions for @polo-ai/ui components (overlays, etc.)
  // Memoized to prevent re-renders when these callbacks don't change
  // NOTE: Must be defined before early returns to maintain consistent hook order
  const platformActions = useMemo(() => ({
    onOpenFile: handleOpenFileRouted,
    onOpenUrl: handleOpenUrl,
    // Bypass link interceptor — opens file directly in system editor.
    // Used by overlay header badges (when already viewing a file, "Open" should launch editor).
    onOpenFileExternal: linkInterceptor.openFileExternal,
    // Read file contents as UTF-8 string (used by datatable/spreadsheet/html-preview src fields)
    onReadFile: (path: string) => window.electronAPI.readFile(path),
    // Read file as data URL (used by image-preview blocks)
    onReadFileDataUrl: (path: string) => window.electronAPI.readFileDataUrl(path),
    // Read file as binary Uint8Array (used by PDF preview blocks)
    onReadFileBinary: (path: string) => window.electronAPI.readFileBinary(path),
    // Reveal a file in the system file manager (Finder on macOS, Explorer on Windows, etc.)
    onRevealInFinder: (path: string) => {
      window.electronAPI.showInFolder(path).catch(() => {})
    },
    // Platform-specific file manager name for UI labels
    fileManagerName: getFileManagerName(),
    // Hide/show macOS traffic lights when fullscreen overlays are open
    onSetTrafficLightsVisible: (visible: boolean) => {
      window.electronAPI.setTrafficLightsVisible(visible)
    },
  }), [handleOpenFileRouted, handleOpenUrl, linkInterceptor.openFileExternal])

  // Loading state - show splash screen
  if (appState === 'loading') {
    return <SplashScreen isExiting={false} />
  }

  if (appState === 'auth-preparing') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <ProductSpacePreparationScreen onCancel={() => {
            adminAuthCompletion.cancel()
            onboarding.handleAdminRelogin()
            // If trusted logout/revocation fails, keep recovery available.
            setAppState('space-error')
            void handleAdminLogout()
          }} />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // SCENE-1 (M1): login-time space confirmation gate. ModalProvider +
  // WindowCloseHandler keeps the Windows close affordance consistent with the
  // other lifecycle gates. The gate must sit inside the ProductSpace provider
  // (like the ready shell): the switch dialog reads the context to render the
  // transaction phases OVER the gate — without the provider it would render
  // null and a different-space confirm could never surface its phases.
  if (appState === 'space-select') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <MaybeProductSpaceProvider value={productSpaceContextValue}>
            <ProductSpaceSelectScreen
              spaces={productSpace.productSpaces}
              activeProductSpaceId={productSpace.activeProductSpaceId}
              selectionSource={productSpace.spaceSelectionSource ?? 'fresh'}
              account={currentAdminUser
                ? {
                    displayName: currentAdminUser.displayName ?? '',
                    username: currentAdminUser.username ?? '',
                    avatarUrl: currentAdminUser.avatarUrl,
                    maskedPhone: myProfile?.phoneMasked ?? null,
                  }
                : null}
              submitting={productSpace.pendingSwitch !== null || isLoggingOutFromSpaceSelect}
              onConfirm={handleSpaceSelectConfirm}
              onLogout={() => {
                productSpaceRef.current.cancelSwitch()
                setSpaceSelectTarget(null)
                adminAuthCompletion.cancel()
                onboarding.handleAdminRelogin()
                // UX: enter the logout flow immediately and STAY on this gate —
                // the previous `setAppState('space-error')` here flashed the
                // "workspace unavailable" error screen before every logout.
                // Success switches to 'onboarding' inside handleAdminLogout;
                // a failed logout keeps this gate plus its toast error face.
                setIsLoggingOutFromSpaceSelect(true)
                void handleAdminLogout().finally(() => setIsLoggingOutFromSpaceSelect(false))
              }}
            />
            <ProductSpaceSwitchDialog />
            {/* POO-205: NO CreateProjectDialog on the space-select gate —
            creation is committed-organization scoped (a project is a
            lightweight entity inside the committed organization), so a gate
            that runs BEFORE any space is committed has no project scope. The
            home「项目」区域 remains the only entry, reached after entering. */}
          </MaybeProductSpaceProvider>
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Reauth state - session expired, need to re-login
  // ModalProvider + WindowCloseHandler ensures X button works on Windows
  if (appState === 'reauth') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <ReauthScreen
            onLogin={handleReauthLogin}
            onReset={handleReauthReset}
          />
          <ResetConfirmationDialog
            open={showResetDialog}
            onConfirm={executeReset}
            onCancel={() => setShowResetDialog(false)}
          />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Onboarding state
  // ModalProvider + WindowCloseHandler ensures X button works on Windows
  // (without this, the close IPC message has no listener and window stays open)
  if (appState === 'onboarding') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <OnboardingWizard
            state={onboarding.state}
            onContinue={onboarding.handleContinue}
            onBack={onboarding.handleBack}
            onSelectProvider={onboarding.handleSelectProvider}
            onSkipSetup={onboarding.handleSkipSetup}
            onSelectApiSetupMethod={onboarding.handleSelectApiSetupMethod}
            onSubmitCredential={onboarding.handleSubmitCredential}
            onAdminCancelLogin={onboarding.handleAdminCancelLogin}
            onStartBrowserLogin={() => { void onboarding.handleAdminBrowserLogin() }}
            onAdminRelogin={onboarding.handleAdminRelogin}
            onResetCredentialStore={onboarding.handleResetCredentialStore}
            onProfileNameSubmit={onboarding.handleProfileNameSubmit}
            onSubmitLocalModel={onboarding.handleSubmitLocalModel}
            onStartOAuth={onboarding.handleStartOAuth}
            onFinish={onboarding.handleFinish}
            isWaitingForCode={onboarding.isWaitingForCode}
            onSubmitAuthCode={onboarding.handleSubmitAuthCode}
            onCancelOAuth={onboarding.handleCancelOAuth}
            copilotDeviceCode={onboarding.copilotDeviceCode}
            onBrowseGitBash={onboarding.handleBrowseGitBash}
            onUseGitBashPath={onboarding.handleUseGitBashPath}
            onRecheckGitBash={onboarding.handleRecheckGitBash}
            onClearError={onboarding.handleClearError}
          />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // PC-F11 contract gate — the client cannot safely understand the server
  // ProductSpace contract, so business surfaces stay blocked.
  if (appState === 'contract-blocked') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <ProductSpaceContractGate />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Space list failed to load and no verified device-local context exists.
  // POO-41 safe-degraded state: reload the space or sign out.
  if (appState === 'space-error') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <ProductSpaceErrorScreen
            onLogout={() => { void handleAdminLogout() }}
            onRetry={() => {
              if (startupReadRecoveryRef.current === 'pending') return
              if (startupReadRecoveryRef.current === 'failed') {
                startupReadRecoveryRef.current = 'pending'
                setAppState('loading')
                setStartupRetryGeneration(value => value + 1)
                return
              }
              if (adminAuthCompletion.retry()) return
              void retryProductSpaceBootstrap().then(next => {
                if (next === 'ready') {
                  continueAfterProductSpace(windowWorkspaceId)
                } else if (next === 'contract-blocked') {
                  setAppState('contract-blocked')
                }
              }).catch(() => {})
            }}
          />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Workspace picker — thin client with no workspace selected
  if (appState === 'workspace-picker') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <WorkspacePicker
            onSelectWorkspace={async (id) => {
              await window.electronAPI.switchWorkspace(id)
              setWindowWorkspaceId(id)
              setAppState('ready')
            }}
          />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Show splash until exit animation completes
  const showSplash = !splashHidden

  // PC-F11 at runtime: if the ProductSpace contract became unsupported while
  // the shell was open, the hook has already revoked the Main fence and torn
  // down its context; the contract gate is the only allowed surface.
  if (appState === 'ready' && productSpace.flowState === 'contract-blocked') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <ProductSpaceContractGate />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Membership loss whose personal-space fallback failed: the last complete
  // verified projection is kept, but the safe error page replaces the shell
  // so Apps, assistant, files and writes stay blocked (never a providerless
  // ready shell).
  if (appState === 'ready' && productSpace.flowState === 'error') {
    return (
      <DismissibleLayerProvider>
        <ModalProvider>
          <WindowCloseHandler />
          <ProductSpaceErrorScreen
            onLogout={() => { void handleAdminLogout() }}
            onRetry={() => {
              void retryProductSpaceBootstrap().then(next => {
                if (next === 'ready') {
                  continueAfterProductSpace(windowWorkspaceId)
                } else if (next === 'contract-blocked') {
                  setAppState('contract-blocked')
                }
              }).catch(() => {})
            }}
          />
        </ModalProvider>
      </DismissibleLayerProvider>
    )
  }

  // Ready state - main app with splash overlay during data loading
  return (
    <PlatformProvider actions={platformActions}>
    <ShikiThemeProvider shikiTheme={shikiTheme}>
      <ActionRegistryProvider>
      <FocusProvider>
        <DismissibleLayerProvider>
        <ModalProvider>
        <TooltipProvider delayDuration={0}>
          {/* Handle window close requests (X button, ⇧⌘W close-window) - close modal first if open.
              POO-104: this is the only surface that mounts TabShellProvider, so it is
              also the only one allowed to guard the permanent assistant tab against
              a stray keyboard close (⌘W closes TABS in TabShell now; the guard
              answers the remaining keyboard sources — screens below pass no guard,
              so a stale tab atom can never swallow a legitimate close there). */}
          <WindowCloseHandler assistantTabGuard />

          {/* Splash screen overlay - fades out when fully ready */}
          {showSplash && (
            <SplashScreen
              isExiting={splashExiting}
              onExitComplete={handleSplashExitComplete}
            />
          )}

          {/* The workbench bar renders from TabShell (above the AppShell
              subtree), so the SAME AppShell context value AppShell consumes
              is provided here for the bar's account/workspace entries.
              AppShell re-provides the identical object to its panels —
              both layers read one memoized value. */}
          <AppShellProvider value={appShellContextValue}>
          <MaybeProductSpaceProvider value={productSpaceContextValue}>
            {/* N1 (P70-NAV-01/02): the client-page routing + header-hairline
                provider sits INSIDE the ProductSpace consumption boundary and
                OUTSIDE TabShell. Its key carries the full
                epoch::accountId::productSpaceId scope, so an account switch, a
                committed space switch or an A4 epoch bump destroys the whole
                instance — no back stack or circle detail of a previous scope
                survives into the next one (the provider also re-seals itself
                when it observes a scope change without a remount). The
                epoch ref is read at commit time: every epoch bump is paired
                with a commitCurrentAdminUser state change, so the remount
                render observes the fresh value. Home/Circles tab content
                assembly stays with POO-100; this provider only publishes the
                typed route and the main-scroll registration.
                Card step 4 deviation (adjudicated, review P2-1), RESOLVED by
                H3/POO-91: H1's MemberCatalogProvider used to stay mounted
                INSIDE HomePage; H3 lifted it to THIS level (same layer as
                ClientPageProvider, still OUTSIDE TabShell and inside the
                ProductSpace consumption boundary) and switched HomePage onto
                useMemberCatalog(), so the App-level provider now owns the
                SINGLE useAppCatalog instance for member pages. */}
            <MemberCatalogProvider>
            <ClientPageProvider
              key={clientPageScopeKey({
                accountId: productSpaceContextValue?.accountId ?? null,
                productSpaceId: productSpaceContextValue?.activeProductSpaceId ?? null,
                epoch: accountSessionEpochRef.current,
              })}
              scope={{
                accountId: productSpaceContextValue?.accountId ?? null,
                productSpaceId: productSpaceContextValue?.activeProductSpaceId ?? null,
                epoch: accountSessionEpochRef.current,
              }}
            >
            <TabShellProvider
              key={productSpaceContextValue?.productSpaceContextKey ?? 'local-account'}
              workspaceId={windowWorkspaceId}
              productSpaceScope={
                productSpaceContextValue?.accountId && productSpaceContextValue?.activeProductSpaceId
                  ? {
                      accountId: productSpaceContextValue.accountId,
                      productSpaceId: productSpaceContextValue.activeProductSpaceId,
                    }
                  : null
              }
            >
              <TabShell
                onReauthenticateRequest={() => { enterAdminLogin() }}
                renderPolo={() => (
                <NavigationProvider
                  workspaceId={windowWorkspaceId}
                  workspaceSlug={windowWorkspaceSlug}
                  onSwitchWorkspaceBySlug={handleSwitchWorkspaceBySlug}
                  onCreateSession={handleCreateSession}
                  onInputChange={handleInputChange}
                  getDraft={getDraft}
                  onAutoDeleteEmptySession={handleAutoDeleteEmptySession}
                  isReady={appState === 'ready'}
                  isSessionsReady={sessionsLoaded}
                  remoteWorkspaceId={windowRemoteWorkspaceId}
                  onApplySendFailure={applyDeepLinkSendFailure}
                  onCaptureSendAttempt={captureSendAttempt}
                  isSendBlocked={isChatSendBlocked}
                  onApplySendBlocked={handleApplySendBlocked}
                  onClearSendFailure={clearDeepLinkSendFailure}
                >
                  <div data-testid="polo-app-root" className="flex h-full min-h-0 flex-col text-foreground">
                    {showTransportConnectionBanner && connectionState && (
                      <TransportConnectionBanner
                        state={connectionState}
                        onRetry={handleReconnectTransport}
                      />
                    )}
                    <div className="flex-1 min-h-0">
                      {sessionLoadError ? (
                        <SessionLoadErrorScreen
                          message={sessionLoadError}
                          onRetry={() => { void loadSessionsFromServer() }}
                          onRollback={
                            lastCommittedSwitchRef.current
                              && Date.now() - lastCommittedSwitchRef.current.at < ROLLBACK_WINDOW_MS
                              ? () => {
                                // Trusted reverse transaction through the
                                // ProductSpace context: Main restores the
                                // origin fence, then the full origin
                                // projection (selection, context key, shell)
                                // is republished before sessions reload.
                                // The rollback target is the real frozen
                                // origin of the failing transaction — never
                                // a personal-space default.
                                const entry = lastCommittedSwitchRef.current
                                if (!entry) return
                                void productSpace.rollbackToOrigin(entry.from)
                                  .then(rolledBack => {
                                    if (!rolledBack) throw new Error('rollback failed')
                                    lastCommittedSwitchRef.current = null
                                    setSessionLoadError(null)
                                    setSessionsLoaded(false)
                                    void loadSessionsFromServer()
                                  })
                                  .catch(() => {
                                    toast.error(t('productSpace.rollback.failed'))
                                  })
                              }
                              : undefined
                          }
                        />
                      ) : (
                        <AppShell
                          contextValue={appShellContextValue}
                          defaultLayout={[20, 32, 48]}
                          menuNewChatTrigger={menuNewChatTrigger}
                          isFocusedMode={isFocusedMode}
                        />
                      )}
                    </div>
                    <ResetConfirmationDialog
                      open={showResetDialog}
                      onConfirm={executeReset}
                      onCancel={() => setShowResetDialog(false)}
                    />
                    {/* Delete-session confirmation (in-app ConfirmDialog) */}
                    {deleteConfirmElement}
                  </div>
                </NavigationProvider>
              )}
              />
              {/* File preview overlay — lives INSIDE the ProductSpace-keyed
                  boundary so a committed switch unmounts any origin-space file
                  preview together with the rest of the origin projection.
                  Review R31/R32: a narrow viewport never mounts the preview
                  renderer — retained previews are closed on entry (effect at
                  the useNarrowViewport declaration) so the POO-43 Home
                  surface can never be overlaid by a preview. */}
              <CreationToastBridge onController={onCreationToastBridgeController} />
            </TabShellProvider>
            </ClientPageProvider>
            </MemberCatalogProvider>
            <ProductSpaceSwitchDialog />
            {/* POO-205: the lightweight create dialog + the ONE project-page
            host (nav / detail / settings) — both live outside the TabShell
            so a project navigation never remounts the shell. The panel owns
            the active-project hygiene (cleared when the committed scope
            stops matching its stamp). */}
            <CreateProjectDialog
              open={createProjectOpen}
              onOpenChange={setCreateProjectOpen}
            />
            {/* POO-205 §10: the project-page drawer retired — entering a
            project opens its TAB (see ProjectTabActiveProjectBridge), which
            lands directly in the conversation layout. */}

          </MaybeProductSpaceProvider>
          </AppShellProvider>
        </TooltipProvider>
        </ModalProvider>
        </DismissibleLayerProvider>
      </FocusProvider>
      </ActionRegistryProvider>
    </ShikiThemeProvider>
    </PlatformProvider>
  )
}

function MaybeProductSpaceProvider({
  value,
  children,
}: {
  value: ProductSpaceContextValue | null
  children: React.ReactNode
}) {
  return value
    ? <ProductSpaceProvider value={value}>{children}</ProductSpaceProvider>
    : <>{children}</>
}

/**
 * POO-326 阻塞1: publishes the creation-toast controller from INSIDE the
 * TabShellProvider scope up to App's App-level callback (the hook needs
 * closeTab, which only exists under the provider — see the ref wiring at the
 * useAdminEntries call). Renders nothing.
 */
function CreationToastBridge({ onController }: {
  onController: (fn: ((enterprise: { id: string; name: string }, switchToSpace: (enterpriseId: string) => void) => void) | null) => void
}) {
  const { showEnterpriseCreatedToast } = useEnterpriseCreatedNotice()
  useEffect(() => {
    onController(showEnterpriseCreatedToast)
    return () => onController(null)
  }, [onController, showEnterpriseCreatedToast])
  return null
}

/**
 * Component that handles window close requests.
 * Must be inside ModalProvider to access the modal registry.
 */
function WindowCloseHandler({ assistantTabGuard = false }: { assistantTabGuard?: boolean }) {
  useWindowCloseHandler({ assistantTabGuard })
  return null
}
