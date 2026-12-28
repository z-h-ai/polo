/**
 * AppShellContext
 *
 * Provides session and workspace data to tab panels without prop drilling.
 * This context is used by ChatTabPanel and other components that need
 * access to the current session, workspace, and callback functions.
 */

import * as React from 'react'
import { createContext, useContext, useCallback } from 'react'
import { useAtomValue } from 'jotai'
import type { ChatDisplayHandle } from '@/components/app-shell/ChatDisplay'
import type {
  AdminStatusResult,
  Session,
  Workspace,
  FileAttachment,
  PermissionRequest,
  CredentialRequest,
  CredentialResponse,
  PermissionMode,
  SessionStatus,
  LoadedSource,
  LoadedSkill,
  NewChatActionParams,
  LlmConnectionWithStatus,
  TestAutomationResult,
  QuestionRequest,
  QuestionResolution,
  QuestionResolutionResult,
} from '../../shared/types'
import type { SessionStatus as SessionStatusConfig } from '@/config/session-status-config'
import type { SessionOptions, SessionOptionUpdates } from '../hooks/useSessionOptions'
import { defaultSessionOptions } from '../hooks/useSessionOptions'
import { sessionAtomFamily } from '../atoms/sessions'

/**
 * POO-144: `ai-config-syncing` / `ai-config-sync-failed` are renderer-side
 * projections of the space AI-config sync state machine — they only ever
 * shadow `no-ai-service` while the managed connection list is empty, and never
 * gate quota/account semantics.
 */
export type ChatAccessIssue =
  | 'no-ai-service'
  /** Journey #1: payer lacks allowance — recharge handoff (owner/personal) or
   * contact-an-admin copy (member). Never carries a reset promise. */
  | 'insufficient-credit'
  /** POO-177: canonical Admin read says the period budget is spent. Honest
   * copy only — never a promise that recharging lifts it in-place. */
  | 'billing-budget-exhausted'
  /** POO-177: a payment is still settling on the Admin side. */
  | 'billing-payment-pending'
  /** POO-177: the payer account cannot pay for this space right now. */
  | 'billing-payer-restricted'
  /** POO-239: the post-paid space credit balance is negative (canonical Admin
   * read). Same recharge semantics as insufficient credit, own copy — and
   * still amount-free, the wire never carries a number. */
  | 'overdraft'
  /** Journey #1: period quota exhausted. `quotaResetAt` carries the server's
   * reset fact; without it the banner stays promise-free. */
  | 'quota-exhausted'
  | 'ai-config-syncing'
  | 'ai-config-sync-failed'

export interface ChatAccessStatus {
  issue: ChatAccessIssue
  /** Epoch-ms reset fact for `quota-exhausted`, only when the server supplied one. */
  quotaResetAt?: number
  /** POO-177 QUOTA-01: the manual Admin refresh entry exists for this latch —
   * only a proven admin-managed source, never a BYOK 402 or a true 429. */
  refreshable?: boolean
}

export interface AppShellContextType {
  // Data
  // NOTE: sessions is NOT included here - use sessionMetaMapAtom for listing
  // and useSession(id) hook for individual sessions. This prevents closures
  // from retaining the full messages array and causing memory leaks.
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  /** Workspace slug for SDK skill qualification (derived from workspace path) */
  activeWorkspaceSlug: string | null
  /** All LLM connections with authentication status */
  llmConnections: LlmConnectionWithStatus[]
  /** Default LLM connection slug for the current workspace */
  workspaceDefaultLlmConnection?: string
  /** Blocking account/config/quota state for the chat input area */
  chatAccessStatus?: ChatAccessStatus | null
  /** POO-144: user-triggered retry of a failed space AI-config sync (never automatic) */
  onRetryAiConfigSync?: () => void
  /** POO-177 QUOTA-01/02: banner manual billing refresh — one canonical
   * Admin read that applies through the revision-guarded latch. Async-safe:
   * the banner surfaces `billingRecheckPending` while the read is in flight. */
  onRecheckBilling?: () => void | Promise<void>
  /** POO-177 QUOTA-02: true while the manual billing refresh read is in
   * flight (single in-flight business operation). */
  billingRecheckPending?: boolean
  /** POO-259: open (or focus — the tab is a scope singleton) the embedded
   * payment-center tab for one verified account+space+workspace scope. The
   * /pay URL and any handoff ticket are NEVER passed here; the tab model
   * carries only the scope identity and the view resolves the entry.
   * Optional: shells without an Electron tab strip (playground, mocks)
   * keep the browser handoff flow. */
  openPaymentCenter?: (scope: { accountId: string; productSpaceId: string; workspaceId: string }) => void
  /** POO-259 PAY-TAB-11: the user left the payment center tab (switched
   * away or the tab closed while active). App re-checks billing silently —
   * no toasts. Optional for the same reason. */
  onPaymentCenterLeft?: () => void
  /** POO-326 U7 (rule 08): open (or focus — each console kind is a singleton)
   * the embedded admin console tab for one verified account. Only the
   * non-secret identity enters the tab model; the handoff URL and its ticket
   * are resolved (and kept) inside the view. Optional: WebUI and shells
   * without the tab strip keep the system-browser flow. */
  openAdminConsoleTab?: (scope: { accountId: string; kind: import('../../shared/types').AdminConsoleTabKind }) => void
  /** POO-326 U7 (rule 08): the user left an embedded admin console tab —
   * silent, throttled space-list read AND admin-entries read (both fenced
   * inside their hooks). Optional for the same reasons as onPaymentCenterLeft. */
  onAdminConsoleLeft?: () => void
  /** POO-326 U7: admin-entries gates for the three embedded consoles
   * (contract C6) — the shared single read owned by App. Null = no cache
   * (failed read or not logged in). */
  adminEntries?: import('@polo-ai/shared/admin/types').AdminEntries | null
  /** POO-326 U7: admin-entries read — throttled by default; `{ force: true }`
   * skips the 60s window (creation success, qualification refusal). */
  refreshAdminEntries?: (options?: { force?: boolean }) => void
  /** POO-326 U7 (rule 07): the create-enterprise tab reports a fresh
   * enterprise id — App force-reads the space list and the entries, resolves
   * the name and shows the「已创建企业」toast (silent when the name cannot be
   * resolved). */
  onEnterpriseCreated?: (enterpriseId: string) => void
  /** Signed-in Admin user, when Admin auth is configured */
  currentAdminUser?: Pick<AdminStatusResult, 'userId' | 'username' | 'displayName' | 'avatarUrl'> | null
  /** POO-487: the account's self identity projection (GET /api/me/profile),
   * App-owned; null until the first read lands. */
  myProfile?: import('@polo-ai/shared/admin/me-profile').MeProfile | null
  /** POO-487: publish a successful self-identity edit back to the shell. */
  onMyProfileEdited?: (profile: import('@polo-ai/shared/admin/me-profile').MeProfile) => void
  /** Log out the current Admin user and return to login */
  onAdminLogout?: () => Promise<void>
  /** Refresh LLM connections from config */
  refreshLlmConnections: () => Promise<void>
  pendingPermissions: Map<string, PermissionRequest[]>
  pendingCredentials: Map<string, CredentialRequest[]>
  /** Pending agent questions per session (request_user_input) — at most one per session */
  pendingQuestions: Map<string, QuestionRequest>
  /**
   * POO-567 (D4/Q7-C): the model's pending plan-mode confirmation capsule
   * per session — at most one per session. Rendered as the non-modal pill
   * above the composer; revives after refresh/restart via the Session DTO.
   */
  pendingPlanModeRequests: Map<string, { requestId: string; reason: string; createdAt: number }>
  /** Get draft input text for a session - reads from ref without triggering re-renders */
  getDraft: (sessionId: string) => string
  /** Get persisted attachment refs (path + name) for a session's draft - no file IO */
  getDraftAttachmentRefs: (sessionId: string) => import('@polo-ai/shared/config').DraftAttachmentRef[]
  /** Hydrate persisted attachment refs into full FileAttachment objects (async, reads files) */
  hydrateDraftAttachments: (sessionId: string) => Promise<FileAttachment[]>
  /** All enabled sources for this workspace - provided by AppShell component */
  enabledSources?: LoadedSource[]
  /** All skills for this workspace - provided by AppShell component (for @mentions) */
  skills?: LoadedSkill[]
  /** Working directory of the active session — needed for project-level skill resolution */
  activeSessionWorkingDirectory?: string
  /** Active session used to bind workspace-scoped Creator Skill mutations. */
  activeSessionId?: string
  /** All label configs (tree) for label menu and badge display */
  labels?: import('@polo-ai/shared/labels').LabelConfig[]
  /** Callback when session labels change */
  onSessionLabelsChange?: (sessionId: string, labels: string[]) => void
  /** Enabled permission modes for Shift+Tab cycling */
  enabledModes?: PermissionMode[]
  /** Workspace default permission mode (from workspace settings) */
  defaultPermissionMode?: PermissionMode
  /** Dynamic todo states from workspace config (provided by AppShell, defaults to empty) */
  sessionStatuses?: SessionStatusConfig[]

  // Unified session options map
  /** All session-scoped options in one map. Use useSessionOptionsFor() hook for easy access. */
  sessionOptions: Map<string, SessionOptions>

  // Session callbacks
  onCreateSession: (workspaceId: string, options?: import('../../shared/types').CreateSessionOptions) => Promise<Session>
  /**
   * Dedicated, trusted creation path for the Edit Popover session: the server
   * stamps the 'edit-popover' origin + owner identity. The generic
   * onCreateSession can never grant that origin.
   */
  onCreateEditPopoverSession: (
    workspaceId: string,
    options: import('@polo-ai/shared/protocol').CreateEditPopoverSessionOptions,
  ) => Promise<Session>
  onSendMessage: (sessionId: string, message: string, attachments?: FileAttachment[], skillSlugs?: string[], badges?: import('@polo-ai/core').ContentBadge[], elementReferences?: import('@polo-ai/core/types').WebElementReference[], projectAssetRefs?: import('@/atoms/project-context').ProjectAssetMentionDraft[], fileEditSend?: import('@/components/file-editor/build-instruction').FileEditSendParams) => void
  /**
   * Locate the Edit Popover session that still owns an active pending
   * question for the given workspace + popover owner (hidden session, not
   * reachable via the session list). Exact match only; seeded into the
   * pendingQuestions map so the popover can re-adopt the same hidden session
   * after a reopen, renderer reload, or app restart.
   */
  onGetEditPopoverPendingQuestion: (workspaceId: string, popoverOwner: string) => Promise<import('../components/ui/useEditPopoverSessionRestore').EditPopoverRestoreOutcome>
  onRenameSession: (sessionId: string, name: string) => void
  onFlagSession: (sessionId: string) => void
  onUnflagSession: (sessionId: string) => void
  onArchiveSession: (sessionId: string) => void
  onUnarchiveSession: (sessionId: string) => void
  onMarkSessionRead: (sessionId: string) => void
  onMarkSessionUnread: (sessionId: string) => void
  /**
   * Shell-owned viewing registration (token model): the shell registers the
   * chat view it displays with a fresh token per view change. Focus is not a
   * gate — viewing is "which view is displayed", independent of focus.
   */
  onSetActiveViewingSession: (sessionId: string, token: string) => void
  /**
   * Viewing left: scoped token CAS clear + hands the runtime back.
   * POO-467 (A5): the shell STOPPED DISPLAYING this session — view switch,
   * tab leave, navigation away (the effect above reacts to `viewedSessionId`;
   * only these in-renderer moves clear through here). Renderer/window
   * teardown is NOT a clear boundary: when a window closes the renderer is
   * already gone and sends nothing — the token stays registered (ownership),
   * the window-manager's closed event only drops the attention, and the
   * runtime handback waits for app quit (既有行为). Window blur is also
   * deliberately NOT a clear (blur ≠ leave; the token stays bound) — the
   * bell's 失焦＝不看了 answer is the main process's window-focus attention
   * layer instead (整合修复: token 活 且 所属窗口有焦点).
   */
  onClearActiveViewingSession: (sessionId: string, token: string) => void
  onSessionStatusChange: (sessionId: string, state: SessionStatus) => void
  onDeleteSession: (sessionId: string, skipConfirmation?: boolean) => Promise<boolean>

  // Permission handling
  onRespondToPermission?: (
    sessionId: string,
    requestId: string,
    allowed: boolean,
    alwaysAllow: boolean,
    options?: import('../../shared/types').PermissionResponseOptions
  ) => void

  // Credential handling
  onRespondToCredential?: (
    sessionId: string,
    requestId: string,
    response: CredentialResponse
  ) => void

  // Question handling (request_user_input)
  // Resolves the question; terminal results clear the card, transient failures
  // reject the promise so the component can keep its state and allow retry.
  onRespondToQuestion?: (
    sessionId: string,
    resolution: QuestionResolution,
  ) => Promise<QuestionResolutionResult>

  filePreviewVisible?: boolean
  filePreview?: React.ReactNode
  filePreviewTitle?: string
  onHideFilePreview?: () => void
  onShowFilePreview?: () => void
  onCloseFilePreview?: () => void
  // File/URL handlers - these can open in tabs or external apps
  onOpenFile: (path: string) => void
  onOpenUrl: (url: string) => void

  // Workspace
  onSelectWorkspace: (id: string, openInNewWindow?: boolean) => void | Promise<void>
  onRefreshWorkspaces?: () => void

  // App actions
  onOpenSettings: () => void
  /**
   * POO-392: the ⌘, / app.settings / native-menu entry with TOGGLE semantics
   * — with the singleton settings tab already active it hands focus back to
   * the remembered non-settings tab. Optional so existing context mocks
   * compile untouched; AppShell falls back to `onOpenSettings` (open
   * semantics) when a minimal host does not provide it.
   */
  onOpenSettingsToggle?: () => void
  onOpenKeyboardShortcuts: () => void
  onReset: () => void

  // Unified session options callback
  onSessionOptionsChange: (sessionId: string, updates: SessionOptionUpdates) => void

  // POO-134: Goal lifecycle commands (暂停/继续/结束) — server-authoritative,
  // errors surface as toasts in the App layer.
  onGoalCommand?: (sessionId: string, command: 'goalPause' | 'goalResume' | 'goalEnd') => void

  // POO-481 U6: resume the session's paused task list (plan) — the RPC is
  // fire-and-forget (the command settles at turn end); UI state updates ride
  // the plan_projection event stream, never the promise.
  onPlanResume?: (sessionId: string) => void

  // Input draft callback
  onInputChange: (sessionId: string, value: string) => void

  // Attachment draft callback — persists attachment refs per session
  onAttachmentsChange: (sessionId: string, attachments: FileAttachment[]) => void

  // Source selection callback (per-session) - provided by AppShell component
  onSessionSourcesChange?: (sessionId: string, sourceSlugs: string[]) => void

  // Open a new chat with optional agent, name, and pre-filled input
  openNewChat?: (params?: NewChatActionParams) => Promise<void>

  // Right sidebar button (for page headers)
  rightSidebarButton?: React.ReactNode

  // Leading action button for panel header (e.g., back button in compact mode)
  leadingAction?: React.ReactNode

  /** Whether this panel is the focused panel (for multi-panel visual differentiation) */
  isFocusedPanel?: boolean

  /** Whether the shell is currently in compact/narrow mode */
  isCompactMode?: boolean

  /** POO-249 PROJ-UI-09/10 + POO-398 规则 04: the session list renders as a floating overlay (collapsed or space-derived). */
  isSessionListOverlayMode?: boolean
  /** Whether that overlay is currently open. */
  isSessionListOverlayOpen?: boolean
  onToggleSessionListOverlay?: () => void
  /** POO-398 规则 01: open the left sidebar as a column (overlay → 1-click header restore). */
  onRestoreSessionList?: () => void
  /** 复审 P3: true when the restore action would be a dead click — the space
   * derivation says overlay AND the overlay is already open (the column cannot
   * land). The header button renders disabled with its aria label kept. */
  isSessionListRestoreDisabled?: boolean
  /** Debounced hover preview enter/leave handlers for the header ghost button and overlay. */
  onSessionListHoverEnter?: () => void
  onSessionListHoverLeave?: () => void
  /** Whether the session list is currently pinned as a permanent column. */
  isSessionListPinned?: boolean
  onSetSessionListPinned?: (pinned: boolean) => void
  /** True when the ACTIVE tab is a project tab. POO-393 review: named for
   * what it is (the frameless-era alias is gone); its one consumer is
   * PanelSlot's POO-301 single-panel criterion (a project tab's single panel
   * renders no ×). */
  isProjectTab?: boolean

  // Session list search state (for ChatDisplay highlighting)
  /** Current search query from session list - used to highlight matches in ChatDisplay */
  sessionListSearchQuery?: string
  /** Whether search mode is active (prevents focus stealing to chat input even with empty query) */
  isSearchModeActive?: boolean
  /** Callback to update session list search query */
  setSessionListSearchQuery?: (query: string) => void
  /** Ref to ChatDisplay for navigation between matches */
  chatDisplayRef?: React.RefObject<ChatDisplayHandle>
  /** Callback when ChatDisplay match info changes (for immediate UI updates) */
  onChatMatchInfoChange?: (info: { sessionId: string | null; count: number; index: number; isHighlighting: boolean }) => void

  // Automation management
  /** Test an automation by ID — executes its actions and returns results */
  onTestAutomation?: (automationId: string) => void
  /** Toggle an automation's enabled state by ID */
  onToggleAutomation?: (automationId: string) => void
  /** Duplicate an automation by ID — clones config with " Copy" suffix */
  onDuplicateAutomation?: (automationId: string) => void
  /** Delete an automation by ID — removes from automations config */
  onDeleteAutomation?: (automationId: string) => void
  /** Map of automationId → last test result */
  automationTestResults?: Record<string, import('../components/automations/types').TestResult>
  /** Fetch execution history for an automation by ID */
  getAutomationHistory?: (automationId: string) => Promise<import('../components/automations/types').ExecutionEntry[]>
  /** Replay (re-execute) webhook actions for a failed automation */
  onReplayAutomation?: (automationId: string, event: string) => void
}

// POO-265 U4b: FOR FIXTURES ONLY (r1 m9) — the raw context object is exported
// solely so fixture surfaces that mount the production header entry / toolbar
// slot over a partial context (the E2E harness host page) can wrap them with
// a minimal value; production always goes through AppShellProvider, and
// `useAppShellContext` still throws without one. Do not import the raw
// context in product code.
export const AppShellContext = createContext<AppShellContextType | null>(null)

export function AppShellProvider({
  children,
  value,
}: {
  children: React.ReactNode
  value: AppShellContextType
}) {
  return <AppShellContext.Provider value={value}>{children}</AppShellContext.Provider>
}

/** Returns context or null if outside provider (safe for optional consumers like playground) */
export function useOptionalAppShellContext(): AppShellContextType | null {
  return useContext(AppShellContext)
}

export function useAppShellContext(): AppShellContextType {
  const context = useContext(AppShellContext)
  if (!context) {
    throw new Error('useAppShellContext must be used within an AppShellProvider')
  }
  return context
}

/**
 * Get a specific session by ID using per-session atoms
 * This hook only re-renders when the specific session changes,
 * not when other sessions change (solves streaming isolation)
 */
export function useSession(sessionId: string): Session | null {
  // Use per-session atom for isolated updates
  return useAtomValue(sessionAtomFamily(sessionId))
}

/**
 * Get the active workspace
 */
export function useActiveWorkspace(): Workspace | null {
  const { workspaces, activeWorkspaceId } = useAppShellContext()
  if (!activeWorkspaceId) return null
  return workspaces.find((w) => w.id === activeWorkspaceId) || null
}

/**
 * Which queued permission request should the session display?
 *
 * A settled browser card (invalidated, or outcome-unknown) that the user has
 * not closed stays in the queue forever — a settled() re-emit re-appends the
 * same requestId — so a strict queue-head read hides the next LIVE
 * confirmation behind it (POO-286 real device: one invalidated card blocked
 * every later confirmation of the turn until the 120 s timeout). Prefer the
 * first entry that is still awaiting an answer: any non-browser request
 * (queue members are removed once answered, so a member without browserAction
 * is live), or a browser card in 'awaiting_authorization'. Informational
 * settled cards stay in the queue untouched and reappear once nothing is
 * awaiting; an outcome-unknown card is never dropped.
 */
export function selectPendingPermission(queue: PermissionRequest[] | undefined): PermissionRequest | undefined {
  if (!queue?.length) return undefined
  return queue.find(p => !p.browserAction || p.browserAction.phase === 'awaiting_authorization') ?? queue[0]
}

/**
 * POO-378 rule 16/17: a settled browser request that still carries the
 * structured `card` is not a confirmation the user can act on — the post-hoc
 * reminder ("timed out", "page changed", "outcome unverified") travels as a
 * transient `info` system message instead, so the card must not occupy the
 * input area at all. Enqueueing such a request removes any stale queue entry
 * for the same requestId and never appends it.
 *
 * Requests WITHOUT a `card` come from old servers that send no `info`
 * reminder, so dropping them would drop the reminder itself (POO-286) — they
 * keep the legacy upsert: replace by requestId, append otherwise.
 *
 * Pure: returns the next queue, never mutates `queue`.
 */
export function upsertPendingPermission(queue: PermissionRequest[], request: PermissionRequest): PermissionRequest[] {
  const browserAction = request.browserAction
  if (browserAction?.card && browserAction.phase !== 'awaiting_authorization') {
    return queue.filter(p => p.requestId !== request.requestId)
  }
  return [...queue.filter(p => p.requestId !== request.requestId), request]
}

/**
 * POO-378 rule 16/17: what survives the queue when the session turn
 * completes. Every card-bearing browser request is dropped — a settled re-emit
 * of one is filtered at enqueue time (upsertPendingPermission) and the
 * reminder arrived as an `info` system message, so keeping it would only park
 * a dead card in front of the input. Card-less browser requests keep the
 * POO-286 behaviour: a settled (non-awaiting) card stays queued until the user
 * closes it, because the old server behind it sends no reminder. Non-browser
 * requests are dropped, exactly as before this function existed.
 *
 * Pure: returns a new array, never mutates `queue`.
 */
export function retainPermissionsAfterComplete(queue: PermissionRequest[]): PermissionRequest[] {
  return queue.filter(p => p.browserAction && !p.browserAction.card && p.browserAction.phase !== 'awaiting_authorization')
}

/**
 * Get the pending permission for a session
 */
export function usePendingPermission(sessionId: string): PermissionRequest | undefined {
  const { pendingPermissions } = useAppShellContext()
  return selectPendingPermission(pendingPermissions.get(sessionId))
}

/**
 * Get pending credential request for a session (first in queue)
 */
export function usePendingCredential(sessionId: string): CredentialRequest | undefined {
  const { pendingCredentials } = useAppShellContext()
  return pendingCredentials.get(sessionId)?.[0]
}

/**
 * Get the pending agent question for a session (at most one per session)
 */
export function usePendingQuestion(sessionId: string): QuestionRequest | undefined {
  const { pendingQuestions } = useAppShellContext()
  return pendingQuestions.get(sessionId)
}

/**
 * POO-567 (D4/Q7-C): the pending plan-mode confirmation capsule for a
 * session (at most one per session).
 */
export function usePendingPlanModeRequest(sessionId: string): { requestId: string; reason: string; createdAt: number } | undefined {
  const { pendingPlanModeRequests } = useAppShellContext()
  return pendingPlanModeRequests.get(sessionId)
}

/**
 * Hook to get and update session options for a specific session.
 * This is the primary way components should access session options.
 *
 * Usage:
 *   const { options, setPermissionMode } = useSessionOptionsFor(sessionId)
 *   setPermissionMode('safe')
 */
export function useSessionOptionsFor(sessionId: string): {
  options: SessionOptions
  setOption: <K extends keyof SessionOptions>(key: K, value: SessionOptions[K]) => void
  setOptions: (updates: SessionOptionUpdates) => void
  setPermissionMode: (mode: PermissionMode) => void
  /** POO-565: whether the session's plan-mode overlay is on (read-only enforced). */
  isPlanModeActive: () => boolean
} {
  const { sessionOptions, onSessionOptionsChange } = useAppShellContext()

  const options = sessionOptions.get(sessionId) ?? defaultSessionOptions

  const setOption = useCallback(<K extends keyof SessionOptions>(
    key: K,
    value: SessionOptions[K]
  ) => {
    onSessionOptionsChange(sessionId, { [key]: value })
  }, [sessionId, onSessionOptionsChange])

  const setOptions = useCallback((updates: SessionOptionUpdates) => {
    onSessionOptionsChange(sessionId, updates)
  }, [sessionId, onSessionOptionsChange])

  const setPermissionMode = useCallback((mode: PermissionMode) => {
    setOption('permissionMode', mode)
  }, [setOption])

  // POO-565: the plan overlay replaces the read-only 'safe' permission mode.
  const isPlanModeActive = useCallback(() => {
    return options.planMode === true
  }, [options.planMode])

  return {
    options,
    setOption,
    setOptions,
    setPermissionMode,
    isPlanModeActive,
  }
}
