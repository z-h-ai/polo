/**
 * ChatPage
 *
 * Displays a single session's chat with a consistent PanelHeader.
 * Extracted from MainContentPanel for consistency with other pages.
 */

import * as React from 'react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { i18n } from '@polo-ai/shared/i18n'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { AlertCircle, Globe, Copy, RefreshCw, Link2Off, Info, PanelLeft } from 'lucide-react'
import { ChatDisplay, type ChatDisplayHandle } from '@/components/app-shell/ChatDisplay'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { SessionMenu } from '@/components/app-shell/SessionMenu'
import { CompactSessionMenu } from '@/components/app-shell/CompactSessionMenu'
import { SessionInfoPopover } from '@/components/app-shell/SessionInfoPopover'
import { RenameDialog } from '@/components/ui/rename-dialog'
import { toast } from 'sonner'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StyledDropdownMenuContent, StyledDropdownMenuItem, StyledDropdownMenuSeparator } from '@/components/ui/styled-dropdown'
import { useAppShellContext, usePendingPermission, usePendingCredential, usePendingQuestion, usePendingPlanModeRequest, useSessionOptionsFor, useSession as useSessionData } from '@/context/AppShellContext'
import { rendererPerf } from '@/lib/perf'
import { navigate, routes } from '@/lib/navigate'
import { openMemoryTabAtom } from '@/atoms/tab-browser'
import { sessionAtomFamily } from '@/atoms/sessions'
import type { MemoryReferenceItem } from '@polo-ai/ui'
import { cn } from '@/lib/utils'
import { coerceInputText } from '@/lib/input-text'
import { deriveSessionMessagesLoadState, formatSessionLoadFailure, isSessionSendBlockedByLoadState } from '@/lib/session-load'
import { decideChatAccessBanner } from '@/lib/chat-access-banner'
import { createCitationSourceOpener, type CitationSourceScope } from '@/lib/open-citation-source'
import { createChatOpenFileHandler } from '@/lib/chat-open-file-path'
import { formatQuotaResetTime } from '@/lib/quota-reset-time'
import { useAdminPaymentHandoff } from '@/hooks/useAdminPaymentHandoff'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { getActiveProjectRaw, subscribeActiveProject } from '@/components/projects/projects-bus'
import { useAction } from '@/actions'
import { hasOpenOverlay } from '@/lib/overlay-detection'
import { TAB_REACTIVATED_EVENT } from '@/lib/navigate'
import { useOptionalTabShell } from '@/context/TabShellContext'
import { ensureSessionMessagesLoadedAtom, forceSessionMessagesReloadAtom, loadedSessionsAtom, sendFailureAtomFamily, sessionMetaMapAtom } from '@/atoms/sessions'
import { elementDraftRefsAtomFamily } from '@/atoms/sidebar-browser'
import { projectAssetDraftRefsAtomFamily, type ProjectAssetMentionDraft } from '@/atoms/project-context'
import { fileSelectionDraftRefsAtomFamily, fileSelectionDraftTargetAtomFamily } from '@/atoms/file-selection-draft'
import type { FileSelectionReference } from '@polo-ai/shared/protocol'
import { ProjectContextTabs, ProjectContextViewButtons, type ProjectContextTab } from '@/components/project-context/ProjectContextTabs'
import { ProjectFileLibrary } from '@/components/project-context/ProjectFileLibrary'
import { ProjectViewBackButton } from '@/components/project-context/ProjectViewBackButton'
import { SaveToProjectDialogs } from '@/components/project-context/SaveToProjectDialogs'
import { useProjectFileUpload, setSaveToProjectBridge, subscribeUploadStatus, getUploadStatusVersion } from '@/components/project-context/useProjectFileUpload'
import { createSaveToProjectEntryActions, resolveSaveToProjectUploadPath } from '@/components/project-context/save-to-project-entry-actions'
import { useProjectShareCapability } from '@/components/project-context/useProjectShareCapability'
import { SaveToProjectProvider } from '@polo-ai/ui'
import { useDistillEntries } from '@/components/project-context/useDistillEntries'
import { convergeProjectCapabilities, isPcError, refetchProjectCapabilities, useProjectCapabilities } from '@/components/project-context/useProjectAssets'
import { ProjectMembersEntryLabel, ProjectMembersPanel } from '@/components/project-context/ProjectMembersPanel'
import { useProjectMembersPanelHost } from '@/components/project-context/useProjectMembersPanelHost'
import { useCollaborationRoster } from '@/components/project-context/useCollaborationRoster'
import { ProjectSkillDraftCardItem, useProjectSkillDrafts } from '@/components/project-skills/ProjectSkillDraftCard'
import { ProjectPromptDraftCardItem, useProjectPromptDrafts } from '@/components/project-prompts/ProjectPromptDraftCard'
import { resolveAnchoredAtMs } from '@/components/app-shell/chat-anchored-cards'
import { refreshProjectPrompts } from '@/atoms/projectPrompts'
import { publishOpenProjectPromptsView } from '@/components/project-prompts/project-prompts-utils'
import { publishOpenProjectSkillDetail, publishProjectSkillSaved } from '@/components/project-skills/project-skills-utils'
import { browserAreaMirrorsAtom, resolveSessionArea } from '@/atoms/browser-area'
import { useProjectEntryPending } from '@/hooks/useProjectEntry'
import { useProjectReferenceReveal } from '@/hooks/use-project-reference-reveal'
import { projectEntryAtom, projectEntrySendNoticesAtom, isEntryPendingState } from '@/atoms/project-entry'
import { peekProjectPanelIntent, projectPanelIntentAtom } from '@/atoms/project-panel-intents'
// POO-467 (B4): the bell deep link's transient focus target.
import { pendingFocusMessageAtom } from '@/atoms/notification-focus'
import { dispatchFocusInputEvent } from '@/components/app-shell/input/focus-input-events'
import { getSessionTitle } from '@/utils/session'
import { useShareSessionConfirm } from '@/hooks/useSessionConfirmDialogs'
// Model resolution: connection.defaultModel (no hardcoded defaults)
import { resolveEffectiveConnectionSlug, isSessionConnectionUnavailable } from '@config/llm-connections'

export interface ChatPageProps {
  sessionId: string
}

/**
 * POO-179: the self-produced "no messages" failure is stored verbatim in
 * state and only resolved to display copy at render time, so an error visible
 * across a language switch re-renders in the active language. Raw server
 * error strings (formatSessionLoadFailure) pass through untouched.
 */
const MESSAGES_UNAVAILABLE_SENTINEL = 'Session messages are not available'

const ChatPage = React.memo(function ChatPage({ sessionId }: ChatPageProps) {
  const { t } = useTranslation()
  // Diagnostic: mark when component runs
  React.useLayoutEffect(() => {
    rendererPerf.markSessionSwitch(sessionId, 'panel.mounted')
  }, [sessionId])

  // Journey #1: the insufficient-credit banner's recharge action reuses the
  // SAME trusted handoff as the TopBar (one-at-a-time, scope-fenced); the
  // member variant is decided by the shared role gate.
  const productSpace = useOptionalProductSpaceContext()
  const { canOpenPayment, openPayment } = useAdminPaymentHandoff()

  const {
    activeWorkspaceId,
    llmConnections,
    workspaceDefaultLlmConnection,
    chatAccessStatus,
    onRetryAiConfigSync,
    onRecheckBilling,
    billingRecheckPending,
    onSendMessage,
    onOpenFile,
    onOpenUrl,
    workspaces,
    onRespondToPermission,
    onRespondToCredential,
    onRespondToQuestion,
    onMarkSessionRead,
    onMarkSessionUnread,
    getDraft,
    hydrateDraftAttachments,
    onInputChange,
    onAttachmentsChange,
    enabledSources,
    skills,
    labels,
    onSessionLabelsChange,
    enabledModes,
    sessionStatuses,
    onSessionSourcesChange,
    onRenameSession,
    onFlagSession,
    onUnflagSession,
    onArchiveSession,
    onUnarchiveSession,
    onSessionStatusChange,
    onDeleteSession,
    rightSidebarButton,
    leadingAction,
    isCompactMode,
    isSessionListOverlayMode,
    isSessionListOverlayOpen,
    isSessionListRestoreDisabled,
    onToggleSessionListOverlay,
    onRestoreSessionList,
    onSessionListHoverEnter,
    onSessionListHoverLeave,
    sessionListSearchQuery,
    isSearchModeActive,
    chatDisplayRef,
    onChatMatchInfoChange,
    filePreview,
    filePreviewVisible,
  } = useAppShellContext()

  // Use the unified session options hook for clean access
  const {
    options: sessionOpts,
    setPermissionMode,
    setOption,
  } = useSessionOptionsFor(sessionId)

  // POO-567: the plan overlay rides the session options — the chip's gray
  // face and the Q3-B placeholder.
  const handlePlanModeChange = useCallback((value: boolean) => {
    setOption('planMode', value)
  }, [setOption])

  // POO-567 (Q7-C): the model's plan-mode confirmation capsule (restart
  // recovery rides the Session DTO fill — the capsule revives clickable).
  const pendingPlanModeRequest = usePendingPlanModeRequest(sessionId)

  // Use per-session atom for isolated updates
  const session = useSessionData(sessionId)

  // Track if messages are loaded for this session (for lazy loading)
  const loadedSessions = useAtomValue(loadedSessionsAtom)
  const messagesLoaded = loadedSessions.has(sessionId)

  // Check if session exists in metadata (for loading state detection)
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)
  const sessionMeta = sessionMetaMap.get(sessionId)

  // Fallback: ensure messages are loaded when session is viewed
  const ensureMessagesLoaded = useSetAtom(ensureSessionMessagesLoadedAtom)
  const forceMessagesReload = useSetAtom(forceSessionMessagesReloadAtom)
  const [messagesLoadError, setMessagesLoadError] = React.useState<string | null>(null)
  const [messagesRetrying, setMessagesRetrying] = React.useState(false)
  const autoForcedReloadSessionRef = React.useRef<string | null>(null)
  const shouldForceInitialMessagesReload = React.useMemo(() => {
    const expectedMessageCount = session?.messageCount ?? sessionMeta?.messageCount ?? 0
    return messagesLoaded
      && !!session
      && (session.messages?.length ?? 0) === 0
      && (expectedMessageCount > 0 || !!session.lastFinalMessageId || !!sessionMeta?.lastFinalMessageId)
  }, [messagesLoaded, session, sessionMeta])

  React.useEffect(() => {
    let cancelled = false
    setMessagesLoadError(null)
    setMessagesRetrying(false)

    if (shouldForceInitialMessagesReload && autoForcedReloadSessionRef.current === sessionId) {
      setMessagesLoadError(MESSAGES_UNAVAILABLE_SENTINEL)
      return () => {
        cancelled = true
      }
    }

    const useForceReload = shouldForceInitialMessagesReload
    if (useForceReload) {
      autoForcedReloadSessionRef.current = sessionId
    }

    const loadPromise = useForceReload
      ? forceMessagesReload(sessionId)
      : ensureMessagesLoaded(sessionId)

    loadPromise
      .then((loadedSession) => {
        if (!cancelled && !loadedSession) {
          setMessagesLoadError(MESSAGES_UNAVAILABLE_SENTINEL)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setMessagesLoadError(formatSessionLoadFailure(error))
        }
      })

    return () => {
      cancelled = true
    }
  }, [sessionId, ensureMessagesLoaded, forceMessagesReload, shouldForceInitialMessagesReload])

  const handleRetryMessagesLoad = React.useCallback(async () => {
    setMessagesLoadError(null)
    setMessagesRetrying(true)

    try {
      const loadedSession = await forceMessagesReload(sessionId)
      if (!loadedSession) {
        setMessagesLoadError(MESSAGES_UNAVAILABLE_SENTINEL)
      }
    } catch (error) {
      setMessagesLoadError(formatSessionLoadFailure(error))
    } finally {
      setMessagesRetrying(false)
    }
  }, [forceMessagesReload, sessionId])

  const messageLoadState = React.useMemo(() => deriveSessionMessagesLoadState({
    session,
    sessionMeta,
    messagesLoaded,
    loadError: messagesLoadError,
  }), [session, sessionMeta, messagesLoaded, messagesLoadError])

  // Perf: Mark when session data is available
  const sessionLoadedMarkedRef = React.useRef<string | null>(null)
  React.useLayoutEffect(() => {
    if (session && sessionLoadedMarkedRef.current !== sessionId) {
      sessionLoadedMarkedRef.current = sessionId
      rendererPerf.markSessionSwitch(sessionId, 'session.loaded')
    }
  }, [sessionId, session])

  // [leak fix] Viewing registration is SHELL-OWNED (AppShell watches
  // navState.details — the authoritative "which chat view is displayed" —
  // and is the single emitter). ChatPage used to emit setActiveViewing from a
  // focus-gated effect (a blurred window pinned the old session) and
  // clearActiveViewing from unmount (which never fires when ChatPage stays
  // mounted 0x0 after "home") — both removed, along with the window-focus
  // tracking that only fed them. ChatPage may stay mounted here; the shell
  // decides who is "viewing".
  //
  // POO-467 (A5, merged from main): the "stopped looking" half of the report
  // (BUG-032 fake unread) is carried by the SAME shell boundary — every view
  // move off a session runs the token-CAS clear (clearActiveViewing with the
  // registration's own token), and the main process hands the runtime back
  // when a session loses its last viewing token. The focus-gated emitter is
  // deliberately NOT restored: in the token ownership model viewing is
  // "which view is displayed", independent of window/panel focus (失焦≠离开).

  // POO-467 (B4): the bell deep link — `?focusMessage=` on the route lands
  // here for THIS session, then rides into the transcript as a one-shot
  // scroll+expand target (cleared once consumed).
  const pendingFocusMessage = useAtomValue(pendingFocusMessageAtom)
  const setPendingFocusMessage = useSetAtom(pendingFocusMessageAtom)
  const focusMessageId = pendingFocusMessage?.sessionId === sessionId ? pendingFocusMessage.messageId : null
  const handleFocusMessageHandled = React.useCallback(() => {
    setPendingFocusMessage(null)
  }, [setPendingFocusMessage])

  // Get pending permission and credential for this session
  const pendingPermission = usePendingPermission(sessionId)
  const pendingCredential = usePendingCredential(sessionId)
  const pendingQuestion = usePendingQuestion(sessionId)

  // Track draft value for this session
  const [inputValue, setInputValue] = React.useState(() => coerceInputText(getDraft(sessionId)))
  const inputValueRef = React.useRef(inputValue)
  inputValueRef.current = inputValue

  // Re-sync from parent when session changes
  React.useEffect(() => {
    setInputValue(coerceInputText(getDraft(sessionId)))
  }, [getDraft, sessionId])

  // Sync when draft is set externally (e.g., from notifications or shortcuts)
  // PERFORMANCE NOTE: This bounded polling (max 10 attempts × 50ms = 500ms)
  // handles external draft injection. Drafts use a ref for typing performance,
  // so they're not directly reactive. This polling only runs on session switch,
  // not continuously. Alternative: Add a Jotai atom for draft changes.
  React.useEffect(() => {
    let attempts = 0
    const maxAttempts = 10
    const interval = setInterval(() => {
      const currentDraft = coerceInputText(getDraft(sessionId))
      if (currentDraft !== inputValueRef.current && currentDraft !== '') {
        setInputValue(currentDraft)
        clearInterval(interval)
      }
      attempts++
      if (attempts >= maxAttempts) {
        clearInterval(interval)
      }
    }, 50)

    return () => clearInterval(interval)
  }, [sessionId, getDraft])

  // Listen for restore-input events (queued messages restored to input on abort)
  React.useEffect(() => {
    const handler = (e: Event) => {
      const { sessionId: targetId, text } = (e as CustomEvent).detail ?? {}
      if (targetId === sessionId) {
        const nextText = coerceInputText(text)
        setInputValue(nextText)
        inputValueRef.current = nextText
      }
    }
    window.addEventListener('craft:restore-input', handler)
    return () => window.removeEventListener('craft:restore-input', handler)
  }, [sessionId])

  const handleInputChange = React.useCallback((value: string) => {
    const nextText = coerceInputText(value)
    setInputValue(nextText)
    inputValueRef.current = nextText
    onInputChange(sessionId, nextText)
  }, [sessionId, onInputChange])

  // Attachments draft state — hydrated async from persisted refs on session switch.
  // `[]` is the safe default while hydration is in flight; FreeFormInput seeds its
  // local state from this prop and swaps in the restored list when ready.
  const [attachmentsValue, setAttachmentsValue] = React.useState<import('../../shared/types').FileAttachment[]>([])

  React.useEffect(() => {
    let cancelled = false
    setAttachmentsValue([])
    hydrateDraftAttachments(sessionId).then((atts) => {
      if (!cancelled) setAttachmentsValue(atts)
    })
    return () => { cancelled = true }
  }, [sessionId, hydrateDraftAttachments])

  const handleAttachmentsChange = React.useCallback((attachments: import('../../shared/types').FileAttachment[]) => {
    setAttachmentsValue(attachments)
    onAttachmentsChange(sessionId, attachments)
  }, [sessionId, onAttachmentsChange])

  // POO-135: picked web element references — a per-session jotai draft (no
  // persistence: an unsent reference dies with the session, matching the
  // prototype). Reads feed the composer chips; writes come from chip removal.
  // The ambient jotai store (the <JotaiProvider> context store), NOT
  // getDefaultStore() — the sync hook writes drafts into the provider store
  // (POO-135 r3); a default-store write here would land in a different store
  // and never reach the chips above.
  const store = useStore()
  const elementRefsValue = useAtomValue(
    React.useMemo(() => elementDraftRefsAtomFamily(sessionId), [sessionId]),
  )
  const handleElementRefsChange = React.useCallback((refs: import('@polo-ai/core/types').WebElementReference[]) => {
    store.set(elementDraftRefsAtomFamily(sessionId), refs)
  }, [sessionId, store])

  // POO-196: the per-session draft of @ project-asset mentions (same shape
  // and lifecycle as the element references above — a jotai draft that dies
  // with the session unless it rides a send).
  const projectAssetRefsValue = useAtomValue(
    React.useMemo(() => projectAssetDraftRefsAtomFamily(sessionId), [sessionId]),
  )
  const handleProjectAssetRefsChange = React.useCallback((refs: ProjectAssetMentionDraft[]) => {
    store.set(projectAssetDraftRefsAtomFamily(sessionId), refs)
  }, [sessionId, store])

  // POO-450 (U8): the per-session draft of captured file-selection references
  // (the mini input's 点击主输入框带入引用 handoff lands here). The send's
  // 8th parameter carries the handoff's file-edit target alongside.
  const fileSelectionRefsValue = useAtomValue(
    React.useMemo(() => fileSelectionDraftRefsAtomFamily(sessionId), [sessionId]),
  )
  const handleFileSelectionRefsChange = React.useCallback((refs: FileSelectionReference[]) => {
    store.set(fileSelectionDraftRefsAtomFamily(sessionId), refs)
  }, [sessionId, store])

  // POO-196 (POO-261): the business tab strip (消息 / 文件 / 事实) exists only for a
  // session bound to the COMMITTED enterprise product space. Both ids are
  // read structurally: the productSpaceId fields are landing with the
  // shared-layer work, and structural reads keep this page compiling (and
  // correct at runtime) either way.
  const [projectTab, setProjectTab] = React.useState<ProjectContextTab>('messages')
  // POO-196 R3 (P8/D8 degradation trigger ②): a browser/canvas/file-preview
  // pane occupying the right column forces the DRAWER form. Read from the
  // SAME atoms/hooks AppShell renders the pane from — these stay set while a
  // drawer merely suspends the native views, so occupancy can never be
  // misread as "the tool was closed" (D8).
  const contextFilePreviewVisible = Boolean(filePreview && filePreviewVisible)
  const chatRemoteWorkspaceId = React.useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId)?.remoteServer?.remoteWorkspaceId ?? null,
    [workspaces, activeWorkspaceId],
  )
  // POO-265 U4b, refined U5: occupancy derives from the browser AREA mirror —
  // the conversation's area has ≥1 tab (the canvas tab included, Spec D10)
  // AND is expanded (a collapsed pane is not an occupied tool pane for the
  // drawer decision) — plus the file preview slot until U8.
  const browserAreaMirrors = useAtomValue(browserAreaMirrorsAtom)
  const chatBrowserArea = React.useMemo(
    () => resolveSessionArea(browserAreaMirrors, sessionId, activeWorkspaceId ?? null, chatRemoteWorkspaceId),
    [browserAreaMirrors, sessionId, activeWorkspaceId, chatRemoteWorkspaceId],
  )
  const chatAreaOpen = Boolean(
    chatBrowserArea
    && chatBrowserArea.info.tabs.length > 0
    && !chatBrowserArea.info.collapsed
    && !chatBrowserArea.info.popout,
  )
  const membersToolPaneOccupied = contextFilePreviewVisible || chatAreaOpen
  const sessionProductSpaceId = (session as { productSpaceId?: string } | null)?.productSpaceId
    ?? (sessionMeta as { productSpaceId?: string } | null)?.productSpaceId
    ?? null
  // POO-205 (Spec Q2): a session's PROJECT binding is the immutable
  // `projectId` — THAT is what makes a session a project session (the old
  // "committed space == session space" project-space projection is gone;
  // enterprise spaces are organizations now).
  const sessionProjectId = (session as { projectId?: string } | null)?.projectId
    ?? (sessionMeta as { projectId?: string } | null)?.projectId
    ?? null
  const activeProductSpace = productSpace?.activeProductSpace
  const activeProject = React.useSyncExternalStore(subscribeActiveProject, getActiveProjectRaw)
  // POO-269 UI-2b (D13): a session's immutable projectId binding makes it a
  // project session in the PERSONAL committed space too, so the 个人项目 Tab
  // gets the same 消息 / 文件 / 置顶 project surface. Everything MEMBER-related
  // below stays enterprise-only (个人项目 Tab 去掉成员相关).
  const isProjectSession = !!sessionProjectId
    && (activeProductSpace?.kind === 'enterprise' || activeProductSpace?.kind === 'personal')
  const projectScope = React.useMemo(() => (
    isProjectSession && activeWorkspaceId && sessionProductSpaceId && sessionProjectId
      ? {
        workspaceId: activeWorkspaceId,
        productSpaceId: sessionProductSpaceId,
        projectId: sessionProjectId,
        // POO-358 review fix (m1): the account id partitions the shared
        // capability store — an account switch never adopts the previous
        // account's still-fresh verdict.
        accountId: productSpace?.accountId,
      }
      : null
  ), [isProjectSession, activeWorkspaceId, sessionProductSpaceId, sessionProjectId, productSpace?.accountId])
  const showProjectTabs = isProjectSession && projectScope !== null
  // POO-358 (POL-379 rule 11): `canShare` is「我现在可以写项目文件与事实」
  // and now gates the CONVERSATION's write entries too. The read rides the
  // SAME shared per-project capability store the file page uses (one wire
  // call; a completion — here or on the file page — is written through to
  // every mounted instance of the same project, so the two surfaces converge
  // without timers).
  // POO-358 review note (M1, PFC-10, round 2): the project pane activating
  // never forces a refresh; a session SEND only CONVERGES (converge
  // ProjectCapabilities at the send site below): a TTL-fresh answer costs no
  // wire call, a stale/invalidated one re-reads — that is exactly rule 20's
  // 「发送下一条消息即按新策略呈现」. Otherwise the freshness paths are the
  // 60s TTL, an explicit refetch and the invalidation triggers (a
  // pc_forbidden write anywhere on the surface, or the settings save
  // broadcast): a policy flip lands on this page through the store's
  // write-through notification instead of a per-activation wire read.
  const projectCapabilities = useProjectCapabilities({ scope: projectScope, enabled: showProjectTabs })
  const projectCanShare = projectCapabilities.capabilities?.canShare ?? false
  // POO-358 review fix (M2): the historical distill card's writeDisabled face
  // is decided ONLY by an explicit capability verdict — enterprise space +
  // loaded answer + role member + the server's own !canShare. Loading,
  // failure, a personal space and the everyone policy all keep the card
  // writable (the old share-ENTRY flag face disabled it while the
  // capabilities were still loading or had failed).
  // Round 2 (N1): a READ-ONLY enterprise space is excluded — its members
  // keep the space-wide 只读 copy; labeling them 仅管理员可编辑 would name
  // the wrong remedy.
  const projectDistillWriteDisabled = showProjectTabs
    && activeProductSpace?.kind === 'enterprise'
    && activeProductSpace?.accessMode !== 'read_only'
    && projectCapabilities.capabilityState === 'ok'
    && projectCapabilities.capabilities?.role === 'member'
    && projectCapabilities.capabilities?.canShare === false
  // POO-196 R3 (P8/D8): the members PANEL is project-level and shared by BOTH
  // ChatPage branches (with-messages and skeleton). The host hook owns the
  // open state, the push/drawer form factor (lane measurement + tool-pane
  // occupancy) and the drawer's native-pane suspension.
  const membersLaneRef = React.useRef<HTMLDivElement | null>(null)
  const membersTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  // P9 entry roster: the ALL-ROLES collaboration projection (never the
  // management roster) feeds the header「成员 N」stack and the panel alike.
  // POO-205 (Q10): the roster reads the PROJECT's members through the
  // committed-organization scope.
  // POO-269 UI-2b (D13): enterprise organizations only — a personal project
  // has no member roster.
  const membersRoster = useCollaborationRoster(showProjectTabs && productSpace && projectScope && activeProductSpace?.kind === 'enterprise'
    ? {
      accountId: productSpace.accountId,
      // POO-383 review F6: the store key rides the capabilities form
      // acct::workspace::space::project — the same project's capabilities and
      // members verdicts mark and clear under ONE key.
      workspaceId: projectScope.workspaceId,
      productSpaceId: projectScope.productSpaceId,
      organizationEnterpriseId: activeProductSpace.enterpriseId,
      projectId: projectScope.projectId,
    }
    : null)
  // U7 entry authority: the roster's viewer role (derived from the member
  // list's own row) is the live authority; a roster 403 (real lost access)
  // removes the glyph and the onboarding auto-open whatever the space
  // summary said. The space summary role only fills in until the list spoke.
  const membersEntryLostAccess = membersRoster.errorKey === 'projectMembers.error.forbidden'
  const membersEntryRole = membersEntryLostAccess
    ? null
    : (membersRoster.viewerRole ?? (activeProductSpace?.kind === 'enterprise' ? activeProductSpace.role : null))
  const membersCanInvite = membersEntryRole === 'owner' || membersEntryRole === 'manager'
  const membersPanelHost = useProjectMembersPanelHost({
    // POO-269 UI-2b (D13): the members panel host is enterprise-only.
    enabled: showProjectTabs && activeProductSpace?.kind === 'enterprise',
    laneRef: membersLaneRef,
    toolPaneOccupied: membersToolPaneOccupied,
    triggerRef: membersTriggerRef,
    // UB4 (U5): this ChatPage IS the conversation host for a recovered
    // create whose landing has history (「已有历史的恢复落点也由 ChatPage
    // 接住」) — the one-time intent is consumed HERE when the entry is ready
    // on the committed target and this viewer may add members; the panel
    // opens straight on the 添加成员 selection page.
    onboardingScope: showProjectTabs && projectScope && productSpace && activeProductSpace?.kind === 'enterprise'
      ? { accountId: productSpace.accountId, productSpaceId: projectScope.productSpaceId }
      : null,
    canInvite: membersCanInvite,
    // 「关闭后聚焦输入框」— the composer is this page's input.
    onOnboardingClosed: () => dispatchFocusInputEvent({ sessionId }),
  })
  // POO-368 M1 (rule 14): the header entry TOGGLES the members panel — while
  // it is open a second click closes it again (closePanel hands focus back to
  // this trigger through membersTriggerRef). One button serves BOTH form
  // factors: push and drawer are resolved by the host, and the drawer's
  // native right-pane suspension stays owned by the hook.
  const handleToggleProjectMembers = () => {
    if (membersPanelHost.open) membersPanelHost.closePanel()
    else membersPanelHost.openPanel()
  }
  // POO-430 U3: the home card ⋯ menu's「成员」lands here. The menu enqueues
  // { projectId, intent: 'members', nonce, enqueuedAt } and enters the
  // project; when THIS page is the entered project's conversation host (the
  // tab was already open, or the menu entry just landed it) the intent is
  // peeked here and the members panel opens. Matching runs against the
  // SESSION-bound project (projectScope.projectId — the same project this
  // page's roster and panel are scoped to): a background tab's ChatPage must
  // never act on another project's intent even though the projects-bus
  // active ref is global. The enterprise gate mirrors the panel host's own
  // `enabled` — a personal space never receives the intent (the menu item is
  // enterprise-only), and the consumer fails closed the same way regardless.
  // POO-430 Fix-C: PEEK, don't consume — this is the surface the live
  // journey's MEMBERS_PANEL_NOT_OPENED raced through: the first mount
  // consumed + opened, then the project landing's remount/re-render dropped
  // the open-panel state with the atom already cleared and nothing to
  // recover from. Leaving the atom intact lets the remount re-run this
  // effect (it depends on the intent object) and re-open the panel within
  // the TTL; the module-level clock armed at enqueue retires the intent 10s
  // after the click, so it never pops the panel on some LATER visit.
  // POO-430 Fix-A: peek itself returns false for a TTL-expired intent (no
  // panel, atom untouched) — residue never opens anything.
  const panelIntent = useAtomValue(projectPanelIntentAtom)
  React.useEffect(() => {
    if (!panelIntent) return
    if (activeProductSpace?.kind !== 'enterprise') return
    if (!showProjectTabs || projectScope === null) return
    if (projectScope.projectId !== panelIntent.projectId) return
    if (peekProjectPanelIntent(store, panelIntent.projectId, 'members')) {
      membersPanelHost.openPanel()
    }
  }, [activeProductSpace?.kind, membersPanelHost.openPanel, panelIntent, projectScope, showProjectTabs, store])
  // POO-196 R3 D13.1 + UB2 U11: the entry-in-flight fence. The PRIMARY gate
  // is the composer's synchronous admission callback (submitGate below — it
  // refuses INSIDE FreeFormInput before the draft clears/annotation markers),
  // while THIS deep pending check in the send handler stays as the backstop
  // for any path that might bypass the composer gate. A ref keeps the
  // callbacks reading the live value without being rebuilt on every atom tick.
  const entryState = useAtomValue(projectEntryAtom)
  const entryPending = useProjectEntryPending()
  const entryPendingRef = React.useRef(entryPending)
  entryPendingRef.current = entryPending
  // U11 notice markers: a USER-triggered blocked send records ONE contentless
  // marker (account/project/draft-key/generation) that drives the
  // post-landing「请点击发送」/「返回原对话」guidance. Consumed by actually
  // sending the draft; purged wholesale when the account changes (in the
  // shared entry owner).
  const setSendNotices = useSetAtom(projectEntrySendNoticesAtom)
  const sendNotices = useAtomValue(projectEntrySendNoticesAtom)
  const recordBlockedSendNotice = React.useCallback((draftKey: string, draftProject: string | null) => {
    const entry = entryState
    const account = productSpace?.accountId ?? null
    if (!account) return
    setSendNotices(notices => [
      ...notices.filter(notice => !(notice.accountId === account && notice.draftKey === draftKey)),
      {
        accountId: account,
        productSpaceId: draftProject ?? entry.productSpaceId ?? '',
        draftKey,
        generation: entry.generation,
      },
    ])
  }, [entryState, productSpace?.accountId, setSendNotices])
  const clearSendNotice = React.useCallback((draftKey: string) => {
    const account = productSpace?.accountId
    if (!account) return
    setSendNotices(notices => notices.filter(notice => !(notice.accountId === account && notice.draftKey === draftKey)))
  }, [productSpace?.accountId, setSendNotices])
  // POO-421 B2 (rule 05): the composer's send adapter keeps ONE identity —
  // ChatPage re-renders per streamed text delta (session atom), and an inline
  // arrow here flowed into ChatDisplay's inputProps memo deps and re-rendered
  // the composer per delta. Reads the page's `sessionId` (the loaded session
  // object only ever contributes its id here — this branch renders only with
  // a session) so a streaming delta does not re-create the callback.
  const handleComposerSendMessage = React.useCallback((
    message: string,
    attachments?: import('../../shared/types').FileAttachment[],
    skillSlugs?: string[],
    elementReferences?: import('@polo-ai/core/types').WebElementReference[],
    projectAssetRefs?: ProjectAssetMentionDraft[],
    fileSelectionReferences?: FileSelectionReference[],
  ) => {
    // D13.1 entry fence (BACKSTOP): the composer's submitGate is
    // the primary U11 gate and already refused before the draft
    // cleared; this deep pending check keeps any path that might
    // bypass the composer from delivering a send into the
    // PREVIOUS scope. A refused send here keeps the draft.
    if (entryPendingRef.current) {
      toast.error(t('project.entry.scopeChanged'))
      return
    }
      if (sessionId) {
        // U11: an ACCEPTED send consumes this conversation's
        // blocked-send notice marker — the guidance did its job.
        clearSendNotice(sessionId)
        // POO-358 review round 2 (M1 残留, rule 20): converge the
        // project's capability answer at the turn boundary —
        // fire-and-forget, and only a STALE/invalidated answer
        // re-reads (a TTL-fresh one costs no wire call), so
        // 「发送下一条消息即按新策略呈现」 without a forced
        // per-send refresh.
        if (projectScope) void convergeProjectCapabilities(projectScope)
        // POO-450 (U8): a composer handoff of a file selection carries the
        // file-edit target on the 8th parameter (the reference snapshots
        // ride the 6th; App clears both drafts once the send lands).
        const handoffTarget = fileSelectionReferences && fileSelectionReferences.length > 0
          ? store.get(fileSelectionDraftTargetAtomFamily(sessionId))
          : null
        const fileEditSend = handoffTarget
          ? {
              fileEdit: { target: handoffTarget },
              ...(fileSelectionReferences && fileSelectionReferences.length > 0 ? { fileSelectionReferences } : {}),
            }
          : undefined
        onSendMessage(sessionId, message, attachments, skillSlugs, undefined, elementReferences, projectAssetRefs, fileEditSend)
      }
  }, [sessionId, clearSendNotice, projectScope, onSendMessage, t, store])
  const handleComposerSourcesChange = React.useCallback((slugs: string[]) => {
    onSessionSourcesChange?.(sessionId, slugs)
  }, [onSessionSourcesChange, sessionId])
  // The composer's admission gate: refuses ONLY while an entry is in flight —
  // the draft belongs to ITS conversation and a failure/scope-mismatch is the
  // deep check's business, not the gate's.
  const submitGate = React.useCallback(() => {
    if (!entryPendingRef.current) return true
    recordBlockedSendNotice(sessionId, sessionProductSpaceId)
    toast.error(t('project.entry.sendBlocked'))
    return false
  }, [recordBlockedSendNotice, sessionProductSpaceId, sessionId, t])
  // U11 persistent notice above the input: the waiting-time prompt while an
  // entry is in flight, then the landing guidance for a recorded blocked
  // draft —「请点击发送」in the original conversation,「返回原对话」elsewhere.
  const gateNotice = React.useMemo(() => {
    if (isEntryPendingState(entryState)) return t('project.entry.sendBlocked')
    const account = productSpace?.accountId ?? null
    if (!account) return null
    // The marker for THIS conversation wins (sendReady); any other retained
    // draft of the same account shows the「返回原对话」guidance.
    const mine = sendNotices.find(notice => notice.accountId === account && notice.draftKey === sessionId)
      ?? sendNotices.find(notice => notice.accountId === account)
    if (!mine) return null
    if (mine.draftKey === sessionId) {
      const retainedDraft = (inputValueRef.current.trim().length > 0)
        || attachmentsValue.length > 0
        || elementRefsValue.length > 0
        || projectAssetRefsValue.length > 0
      return retainedDraft ? t('project.entry.sendReady') : null
    }
    return t('project.entry.sendRetainedElsewhere')
    // F1 (glm review): depend on the draft VALUE (not the ref identity) so the
    // notice recomputes — and a cleared original draft consumes its marker.
    }, [attachmentsValue, elementRefsValue, entryState, inputValue, productSpace?.accountId, projectAssetRefsValue, sendNotices, sessionId, t])
  React.useEffect(() => {
    // A session switch resets to 消息 (default tab — the current behavior) and
    // closes the members panel with it (the panel instance survives the
    // switch, so a stale `open` state would resurrect it on the way back).
    // C7: the 「参考了」 jump targets are per-turn requests — they never
    // survive a session switch either.
    setProjectTab('messages')
    setPcRefHighlightAssetId(null)
    setPcRefInitialEntryId(null)
    membersPanelHost.closePanel()
  }, [sessionId]) // eslint-disable-line react-hooks/exhaustive-deps -- closePanel identity is stable; the guard keeps the switch scoped to sessionId
  const projectPaneVisible = showProjectTabs && projectTab !== 'messages'
  // (The P9 entry roster feeds the host hook above — declared there once.)
  // POO-205: the external「前往企业管理」handoff retired from the panel —
  // project membership lives with the project entity (pm:* channels) and the
  // organization roster stays admin-console-managed; the panel no longer
  // deep-links the legacy enterprise workflow page.
  // One panel element, rendered inside BOTH return branches so the skeleton
  // (messages-still-loading) session offers the same members entry. The push
  // form sits INSIDE the lane row (a flex sibling); the drawer portals itself.
  // POO-205 / POO-249: the panel scope is the committed-organization PROJECT
  // scope; prefer the live active-project bus when it matches this session's
  // project (covers both skeleton loading and live project renames), falling
  // back to the session's snapshot and finally the committed org space name.
  const liveActiveProjectName = (
    activeProject
    && sessionProjectId
    && activeProject.projectId === sessionProjectId
    && (!productSpace?.accountId || activeProject.accountId === productSpace.accountId)
    && (!sessionProductSpaceId || activeProject.organizationProductSpaceId === sessionProductSpaceId)
  ) ? activeProject.name : undefined
  const projectDisplayName = liveActiveProjectName
    ?? (session as { projectContext?: { name?: string } } | null)?.projectContext?.name
    ?? (activeProductSpace?.kind === 'enterprise' ? activeProductSpace.name : '')
  // POO-421 B2 (rule 06): the panel element is memoized on its true inputs —
  // ChatPage re-renders per streamed text delta, and a fresh element here
  // re-rendered the (static during streaming) members panel every time. The
  // roster from useCollaborationRoster keeps a stable identity per scope key
  // and the host callbacks are stable, so only a real open/close, scope,
  // name or roster change rebuilds the element.
  const projectMembersPanel = React.useMemo(() => (
    showProjectTabs && projectScope && productSpace && activeProductSpace?.kind === 'enterprise'
      ? (
        <ProjectMembersPanel
          open={membersPanelHost.open}
          mode={membersPanelHost.mode}
          scope={{
            accountId: productSpace.accountId,
            // POO-383 review F6: same unified store key as the roster above.
            workspaceId: projectScope.workspaceId,
            productSpaceId: projectScope.productSpaceId,
            organizationEnterpriseId: activeProductSpace.enterpriseId,
            projectId: projectScope.projectId,
          }}
          projectName={projectDisplayName}
          roster={membersRoster}
          onClose={membersPanelHost.closePanel}
          initialDirectory={membersPanelHost.directoryLanding}
          onboardingOpen={membersPanelHost.onboardingAutoOpen}
          onMembersChanged={membersRoster.reload}
        />
      )
      : null
  ), [
    showProjectTabs,
    projectScope,
    productSpace,
    activeProductSpace,
    membersPanelHost.open,
    membersPanelHost.mode,
    membersPanelHost.closePanel,
    membersPanelHost.directoryLanding,
    membersPanelHost.onboardingAutoOpen,
    projectDisplayName,
    membersRoster,
  ])
  // P9 header entry (POO-208 re-adjudicated U7): 「成员 N」 with up to three
  // roster avatars, in the header's ghost system — no border, no fill, dimmed
  // at rest and full-strength on hover, same as the icon buttons beside it;
  // the add-member affordance lives in the panel, not on the entry. The
  // roster-unknown fallback is the plain icon + label — never a fabricated
  // count. D11 keeps the pc-members-button testid and the uniqueness: the tab
  // strip no longer carries any members affordance.
  // (The roster/role computation lives with the host hook above.)
  // POO-269 UI-2b (D13): the header「成员 N」entry is enterprise-only — the
  // 个人项目 Tab header has no members entry.
  const membersEntryButton = showProjectTabs && activeProductSpace?.kind === 'enterprise' ? (
    <button
      type="button"
      ref={membersTriggerRef}
      data-testid="pc-members-button"
      aria-label={t(membersCanInvite ? 'projectMembers.openMembersAndInvite' : 'projectMembers.buttonAria')}
      aria-haspopup="dialog"
      aria-expanded={membersPanelHost.open}
      onClick={handleToggleProjectMembers}
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 titlebar-no-drag text-muted-foreground transition-[background-color,box-shadow,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        membersPanelHost.open
          ? 'bg-accent/10 text-accent shadow-tinted hover:bg-accent/15 hover:text-accent hover:shadow-tinted'
          : 'bg-transparent hover:bg-foreground/[0.045] hover:text-foreground hover:shadow-minimal',
      )}
    >
      <ProjectMembersEntryLabel roster={membersRoster} />
    </button>
  ) : null
  // X6: both project panes stay MOUNTED (hidden) across tab flips, so a
  // 消息 round-trip no longer discards scroll position, in-flight previews or
  // an open upload dialog. The key folds the workspace + product space in, so
  // an account or space switch remounts them and their state can never leak
  // across scopes.
  const projectPaneKey = `${activeWorkspaceId ?? ''}::${sessionProductSpaceId ?? ''}`

  // Journey #8: a failed local send leaves a session-scoped prompt (not a
  // message). The explicit action restores the preserved draft into the
  // composer and focuses it — re-sending stays a deliberate user act, so a
  // send whose server receipt is unknown is never blindly re-issued, and a
  // double click settles on the first tap (the prompt is consumed).
  const sendFailure = useAtomValue(
    React.useMemo(() => sendFailureAtomFamily(sessionId), [sessionId]),
  )

  const handleRestoreSendFailureDraft = React.useCallback(() => {
    const failure = store.get(sendFailureAtomFamily(sessionId))
    if (!failure) return
    store.set(sendFailureAtomFamily(sessionId), null)
    window.dispatchEvent(new CustomEvent('craft:restore-input', {
      detail: { sessionId, text: failure.draft },
    }))
    dispatchFocusInputEvent({ sessionId })
  }, [sessionId, store])

  // Journey #8 (review F4): the user may prefer to abandon the preserved
  // draft and type something new — the prompt must be dismissible, and the
  // composer must stay usable while only this non-blocking prompt is up.
  const handleDiscardSendFailureDraft = React.useCallback(() => {
    store.set(sendFailureAtomFamily(sessionId), null)
  }, [store])

  // Check if session's locked connection has been removed
  const connectionUnavailable = React.useMemo(() =>
    isSessionConnectionUnavailable(session?.llmConnection, llmConnections),
    [session?.llmConnection, llmConnections]
  )

  // Journey #1: the banner decision (billing semantics + role split) is a
  // pure function; this component only translates keys and wires actions.
  // U10: the space kind feeds the no-ai-service split (a personal space has
  // no "admin" to point at); playground (no provider) counts as non-personal.
  const bannerDecision = React.useMemo(
    () => decideChatAccessBanner(chatAccessStatus, {
      canOpenPayment,
      isPersonalSpace: productSpace?.activeProductSpace?.kind === 'personal',
    }),
    [chatAccessStatus, canOpenPayment, productSpace?.activeProductSpace?.kind],
  )

  const messagesLoadBlocked = isSessionSendBlockedByLoadState(messageLoadState)

  const inputStatusBanner = React.useMemo(() => {
    // POO-205 C5 (X2): a session whose content never loaded must not accept
    // sends — the server refuses them (SESSION_CONTENT_UNAVAILABLE) and the
    // composer stays disabled until the retry below actually loads. This
    // outranks the failed-send prompt (nothing can be sent to fail).
    if (messagesLoadBlocked) {
      return {
        variant: 'destructive' as const,
        message: t('chat.messagesLoadBlocked.message'),
        actionLabel: t('chat.messagesLoadBlocked.retry'),
        onAction: handleRetryMessagesLoad,
      }
    }
    // Journey #1 billing block wins: under a hard access block a draft
    // prompt would be noise — the banner owns the messaging and the input.
    if (bannerDecision) {
      return {
        variant: bannerDecision.variant,
        message: t(
          bannerDecision.messageKey,
          bannerDecision.quotaResetAt !== undefined
            ? { reset: formatQuotaResetTime(bannerDecision.quotaResetAt, i18n.resolvedLanguage) }
            : {},
        ),
        ...(bannerDecision.action === 'recharge'
          ? { actionLabel: t('chat.statusBanner.recharge'), onAction: openPayment }
          : {}),
        ...(bannerDecision.action === 'retry-ai-config-sync'
          ? { actionLabel: t('chat.statusBanner.retrySync'), onAction: onRetryAiConfigSync }
          : {}),
        // U2, superseded by POO-177: this second action IS the manual billing
        // refresh — one real Admin read per click. While the read is in
        // flight it renders disabled + aria-busy with the short checking
        // copy (QUOTA-02); it still never auto-sends.
        ...(bannerDecision.secondaryAction === 'recheck-billing' && onRecheckBilling
          ? {
              secondaryActionLabel: t('billingRecheck.action'),
              onSecondaryAction: onRecheckBilling,
              secondaryActionDisabled: billingRecheckPending,
              secondaryActionBusy: billingRecheckPending,
            }
          : {}),
        // POO-271: the personal-space no-ai-service guidance reuses the SAME
        // scoped connection sync as the failed-sync retry — the label says
        // "refresh" because the usual trigger is a fresh recharge/redemption,
        // not a failure.
        ...(bannerDecision.secondaryAction === 'retry-ai-config-sync'
          ? { secondaryActionLabel: t('chat.statusBanner.refresh'), onSecondaryAction: onRetryAiConfigSync }
          : {}),
      }
    }
    // Journey #8: the failed-send prompt (title + collapsed detail + restore).
    // Non-blocking (review F4): it must not disable the composer — the user
    // may abandon the draft and type anew — so it carries an explicit
    // discard action instead.
    if (sendFailure) {
      return {
        variant: 'destructive' as const,
        message: sendFailure.title,
        detail: sendFailure.detail,
        actionLabel: t('chat.sendFailed.restoreDraft'),
        onAction: handleRestoreSendFailureDraft,
        dismissLabel: t('chat.sendFailed.discardDraft'),
        onDismiss: handleDiscardSendFailureDraft,
      }
    }
    return null
  }, [bannerDecision, messagesLoadBlocked, handleRetryMessagesLoad, onRetryAiConfigSync, onRecheckBilling, billingRecheckPending, openPayment, t, sendFailure, handleRestoreSendFailureDraft, handleDiscardSendFailureDraft])

  // The hard billing block disables the composer (review F4); the
  // failed-send prompt is advisory. POO-205 C5 (X2): so is an unloaded
  // session — the server refuses those sends anyway.
  const isChatInputDisabled = !!bannerDecision || messagesLoadBlocked

  // Effective model for this session (session-specific or global fallback)
  const effectiveModel = React.useMemo(() => {
    if (session?.model) return session.model

    // When connection is unavailable, don't resolve through a different connection
    if (connectionUnavailable) return session?.model ?? ''

    const connectionSlug = resolveEffectiveConnectionSlug(
      session?.llmConnection, workspaceDefaultLlmConnection, llmConnections
    )
    const connection = connectionSlug ? llmConnections.find(c => c.slug === connectionSlug) : null

    return connection?.defaultModel ?? ''
  }, [session?.id, session?.model, session?.llmConnection, workspaceDefaultLlmConnection, llmConnections, connectionUnavailable])

  // Working directory for this session
  const workingDirectory = session?.workingDirectory
  const activeWorkspace = React.useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) || null,
    [workspaces, activeWorkspaceId]
  )
  // POO-421 B2 (rule 05, review H1): keyed on the sessionId prop — the session
  // OBJECT swaps identity on every streamed text commit, so keying this
  // callback on `[session]` re-created it per commit, flowed into ChatDisplay's
  // inputProps memo deps and re-rendered the memoized composer on every delta.
  // The "session exists" guard keeps its exact semantics via a ref (the page
  // only renders with this page's sessionId; skeleton mounts with no hydrated
  // session atom still no-op).
  const sessionRef = React.useRef<import('../../shared/types').Session | null>(null)
  sessionRef.current = session
  const handleWorkingDirectoryChange = React.useCallback(async (path: string) => {
    if (!sessionRef.current) return
    await window.electronAPI.sessionCommand(sessionId, { type: 'updateWorkingDirectory', dir: path })
  }, [sessionId])

  const handleOpenFile = React.useCallback(
    // POO-366: the handler body lives in lib/chat-open-file-path (unit-owned)
    // — it resolves BOTH the clicked path and the classifier's rawPath onto
    // the SAME base (working directory → workspace root) before forwarding,
    // so Main never sees a relative rawPath it would join against the
    // session dir (review P2), and it never decodes a second time.
    createChatOpenFileHandler({
      workingDirectory,
      workspaceRoot: activeWorkspace?.rootPath,
      onOpenFile,
      searchFiles: (basePath, query) => window.electronAPI.searchFiles(basePath, query),
      onOpenClosestMatch: (relativePath) => toast.info(t('chat.openedClosestMatch', { path: relativePath })),
    }),
    [onOpenFile, workingDirectory, activeWorkspace?.rootPath, t]
  )

  const handleOpenUrl = React.useCallback(
    (url: string) => {
      onOpenUrl(url)
    },
    [onOpenUrl]
  )

  // POO-172: assistant-markdown citation sources get a dedicated channel —
  // parsable http/https opens in the built-in browserPane (scoped to THIS
  // session/workspace), file paths keep the file preview, dangerous schemes
  // are rejected without any external fallback. Business URLs (error-card
  // open_url, user messages, settings handoffs) keep using handleOpenUrl.
  // The scope is read live so a click that races a session switch never
  // steals another session's browser pane. `remoteWorkspaceId` is the same
  // authoritative alias the browser tab strip filters by — a remote agent's
  // instance carries the mirror id, not the local one.
  const citationScopeRef = React.useRef<CitationSourceScope>({ sessionId: null, workspaceId: null, remoteWorkspaceId: null })
  citationScopeRef.current = {
    sessionId: session?.id ?? null,
    workspaceId: session?.workspaceId ?? activeWorkspaceId ?? null,
    remoteWorkspaceId: activeWorkspace?.remoteServer?.remoteWorkspaceId ?? null,
  }
  const openSourceUrl = React.useMemo(
    () =>
      createCitationSourceOpener({
        getSessionScope: () => citationScopeRef.current,
        onOpenFile: handleOpenFile,
        onExternalUrl: onOpenUrl,
        // POO-304 (D1): the reason is a stable code, never shown as-is —
        // the interface copy is localized, the code is for logs only.
        onBlocked: (reason) => {
          console.warn('[citation-source] blocked target:', reason)
          toast.error(t('toast.citationSourceBlocked'), { description: t('link.blocked.generic') })
        },
      }),
    [handleOpenFile, onOpenUrl, t]
  )

  // Perf: Mark when data is ready
  const dataReadyMarkedRef = React.useRef<string | null>(null)
  React.useLayoutEffect(() => {
    if (messageLoadState.messagesReady && session && dataReadyMarkedRef.current !== sessionId) {
      dataReadyMarkedRef.current = sessionId
      rendererPerf.markSessionSwitch(sessionId, 'data.ready')
    }
  }, [sessionId, messageLoadState.messagesReady, session])

  // Perf: Mark render complete after paint
  React.useEffect(() => {
    if (session) {
      const rafId = requestAnimationFrame(() => {
        rendererPerf.endSessionSwitch(sessionId)
      })
      return () => cancelAnimationFrame(rafId)
    }
  }, [sessionId, session])

  // Get display title for header - use getSessionTitle for consistent fallback logic with SessionList
  // Priority: name > first user message > preview > "New chat"
  const displayTitle = session ? getSessionTitle(session) : (sessionMeta ? getSessionTitle(sessionMeta) : t('chat.session'))
  const isFlagged = session?.isFlagged || sessionMeta?.isFlagged || false
  const isArchived = session?.isArchived || sessionMeta?.isArchived || false
  const sharedUrl = session?.sharedUrl || sessionMeta?.sharedUrl || null
  const currentSessionStatus = session?.sessionStatus || sessionMeta?.sessionStatus || 'todo'
  const hasMessages = !!(session?.messages?.length || sessionMeta?.lastFinalMessageId)
  const hasUnreadMessages = sessionMeta
    ? !!(sessionMeta.lastFinalMessageId && sessionMeta.lastFinalMessageId !== sessionMeta.lastReadMessageId)
    : false
  // Use isAsyncOperationOngoing for shimmer effect (sharing, updating share, revoking, title regeneration)
  const isAsyncOperationOngoing = session?.isAsyncOperationOngoing || sessionMeta?.isAsyncOperationOngoing || false

  // Rename dialog state
  const [renameDialogOpen, setRenameDialogOpen] = React.useState(false)
  const [renameName, setRenameName] = React.useState('')

  // Session action handlers
  const handleRename = React.useCallback(() => {
    setRenameName(displayTitle)
    setRenameDialogOpen(true)
  }, [displayTitle])

  const handleRenameSubmit = React.useCallback(() => {
    if (renameName.trim() && renameName.trim() !== displayTitle) {
      onRenameSession(sessionId, renameName.trim())
    }
    setRenameDialogOpen(false)
  }, [sessionId, renameName, displayTitle, onRenameSession])

  // POO-215 U1/U2, POO-261 C5: the distillation checklist card is pure UI —
  // the deposit round-trip (one pcCreateEntry per confirmed suggestion) and
  // the open-time related precheck live here. Non-project sessions get
  // undefined handlers so the card renders inert instead of promising a
  // deposit it cannot make.
  const distillEntries = useDistillEntries({ scope: projectScope, sessionTitle: displayTitle })

  // POO-253: ephemeral project-skill draft confirmation cards — subscribed in
  // PROJECT sessions of either committed space kind
  // (`showProjectTabs && projectScope`; POO-269 UI-2b opened showProjectTabs
  // to the personal committed space). ChatDisplay anchors each card at the
  // chronological position where the draft was proposed: the card renders
  // right after the turn that proposed it, and the user's next message grows
  // BELOW it — the card never drifts back to the stream tail.
  const { drafts: projectSkillDrafts, dismissDraft: dismissProjectSkillDraft } = useProjectSkillDrafts(sessionId, showProjectTabs ? projectScope : null)
  const projectSkillDraftCards = React.useMemo(() => (
    showProjectTabs && projectScope
      ? projectSkillDrafts.map((draft) => ({
          id: draft.draftId,
          anchoredAt: resolveAnchoredAtMs(draft.createdAt),
          node: (
            <ProjectSkillDraftCardItem
              key={draft.draftId}
              draft={draft}
              scope={projectScope}
              onDismiss={dismissProjectSkillDraft}
              onSkillSaved={(skill) => publishProjectSkillSaved(projectScope.projectId, skill)}
              onViewSkill={(skill) => publishOpenProjectSkillDetail(projectScope.projectId, skill)}
              onContinueEditing={() => dispatchFocusInputEvent({ sessionId })}
            />
          ),
        }))
      : []
  ), [showProjectTabs, projectScope, projectSkillDrafts, dismissProjectSkillDraft, sessionId])

  // POO-305 (CMD-06): ephemeral prompt draft card, same anchoring — a saved
  // prompt refreshes the shared directory (atom registry); 查看常用提示词
  // opens the prompts view with the saved prompt selected (bus event).
  const { draft: projectPromptDraft, dismissDraft: dismissProjectPromptDraft } = useProjectPromptDrafts(sessionId, showProjectTabs ? projectScope : null)
  const projectPromptDraftCards = React.useMemo(() => (
    showProjectTabs && projectScope && projectPromptDraft
      ? [{
          id: projectPromptDraft.draftId,
          anchoredAt: resolveAnchoredAtMs(projectPromptDraft.createdAt),
          node: (
            <ProjectPromptDraftCardItem
              key={projectPromptDraft.draftId}
              draft={projectPromptDraft}
              scope={projectScope}
              onDismiss={dismissProjectPromptDraft}
              onPromptSaved={() => refreshProjectPrompts()}
              onViewPrompt={(prompt) => publishOpenProjectPromptsView({ projectId: projectScope.projectId, selectPromptId: prompt.id })}
              onContinueEditing={() => dispatchFocusInputEvent({ sessionId })}
            />
          ),
        }]
      : []
  ), [showProjectTabs, projectScope, projectPromptDraft, dismissProjectPromptDraft, sessionId])

  // POO-367 PFU-16: the old S-01 share staging (target state + staging/success
  // handlers) died with the hover entry and the S-01 dialog; the new entries
  // toast through the unit-1 upload controller.

  // POO-261 C7/D12 「参考了」host jumps: a referenced file lands on the files
  // view with its row highlighted; a referenced fact entry lands on the facts
  // view with its detail open. Each request rides a NONCE inside a fresh
  // object — clicking the SAME reference again must fire the jump again (a
  // plain string state would swallow the second click). The panes take the
  // request over through the on*Consumed callbacks (their own reset +
  // highlight/open state lives there, so ChatPage's copy can be cleared).
  const [pcRefHighlightAssetId, setPcRefHighlightAssetId] = React.useState<{ id: string; nonce: number } | null>(null)
  const [pcRefInitialEntryId, setPcRefInitialEntryId] = React.useState<{ id: string; nonce: number } | null>(null)
  const pcRefJumpNonceRef = React.useRef(0)
  const handleOpenProjectAsset = React.useCallback((assetId: string) => {
    pcRefJumpNonceRef.current += 1
    setPcRefHighlightAssetId({ id: assetId, nonce: pcRefJumpNonceRef.current })
    setProjectTab('files')
  }, [])
  // POO-618 定案 Q3: the @ popover's 「查看全部资料」 exit rides the SAME
  // files-view switch the header button uses (projectTab) — no new route.
  const handleOpenProjectFilesView = React.useCallback(() => {
    setProjectTab('files')
  }, [])
  // POO-328 D10: the entry jump lands on the FILES view — the facts page
  // merged into it; the library flips its type filter to 事实 and opens the
  // entry's detail (fetching it directly when it is not on a loaded page).
  const handleOpenProjectEntry = React.useCallback((entryId: string) => {
    pcRefJumpNonceRef.current += 1
    setPcRefInitialEntryId({ id: entryId, nonce: pcRefJumpNonceRef.current })
    setProjectTab('files')
  }, [])
  const handlePcRefHighlightConsumed = React.useCallback(() => setPcRefHighlightAssetId(null), [])
  const handlePcRefEntryConsumed = React.useCallback(() => setPcRefInitialEntryId(null), [])
  // POO-304 (D12, U3): the conversation references PREVIEW in the sidebar
  // instead of jumping to the project pages — the open-chat-reference
  // project-file / fact-entry semantics: `openFile({sessionId, ref, title})`
  // opens (or switches to) the reference tab and the tab content does the
  // rest (download, confirm, version notice). The item ride gives the
  // REFERENCED version (refVersion) and the title (D12: the host uses the
  // item for refVersion + title); `version` carries the same value as the
  // best-known-current proxy until the tab's own fetch re-resolves it.
  // A session without a project scope still opens the tab — the ref rides
  // without the scope ids and the tab explains (noProject).
  const handlePreviewProjectAsset = React.useCallback((assetId: string, item?: { version?: number | null; name?: string }) => {
    void window.electronAPI?.browserArea?.openFile?.({
      sessionId,
      ref: {
        type: 'project-file',
        id: assetId,
        ...(item?.version != null ? { version: item.version, refVersion: item.version } : { version: null }),
        ...(projectScope ? { productSpaceId: projectScope.productSpaceId, projectId: projectScope.projectId } : {}),
      },
      ...(item?.name ? { title: item.name } : {}),
    })?.catch((error) => {
      console.error('Failed to open the project file preview tab:', error)
    })
  }, [sessionId, projectScope])
  const setMemoryTabOpen = useSetAtom(openMemoryTabAtom)
  const getStore = useStore()
  // ── POO-260 U-C12 — the chat face's memory outlets ───────────────────────
  // 条目 → 单例记忆管理页 tab；历史提炼 → 本机回链（读该会话找 occurredAt
  // 之前最近的一条用户消息，走既有 focusMessage 深链＝视口顶对齐，原则 22）；
  // 本机无该会话 → 返回 false，引用行显示 notOnDevice 行内提示。
  const openMemoryManage = useCallback(() => {
    setMemoryTabOpen()
  }, [setMemoryTabOpen])
  const openMemoryEntry = useCallback((_entryId: string, _item: MemoryReferenceItem) => {
    setMemoryTabOpen()
  }, [setMemoryTabOpen])
  const openHistorySession = useCallback(async (item: MemoryReferenceItem): Promise<boolean> => {
    const sessionId = item.sourceSessionId
    if (!sessionId) return false
    // P1-4：定位锚＝occurredAt（历史提炼的发生时刻）之前最近的一条用户消息
    // （原则 22：视口顶对齐该用户消息）；无 occurredAt 退化到会话尾。
    const occurredAt = typeof item.occurredAt === 'number' && Number.isFinite(item.occurredAt)
      ? item.occurredAt
      : Number.MAX_SAFE_INTEGER
    const locateTarget = (messages: ReadonlyArray<{ id: string; role: string; timestamp: number }>): { id: string } | undefined => {
      const candidates = messages.filter(message => message.role === 'user' && message.timestamp <= occurredAt)
      return candidates.length > 0 ? candidates[candidates.length - 1]! : undefined
    }
    // P1-5：先读渲染层内存 atom（已打开的会话）——读不到再走主进程存储
    // （本机存在但未加载的会话不再被误报 notOnDevice）；都读不到＝另一台
    // 设备/已删 → false（引用行如实 notOnDevice，不静默）。
    type MessageLite = { id: string; role: string; timestamp: number }
    let messages: ReadonlyArray<MessageLite> = []
    try {
      const raw = getStore.get(sessionAtomFamily(sessionId)) as { messages?: MessageLite[] } | null
      messages = raw?.messages ?? []
    } catch {
      messages = []
    }
    if (messages.length === 0) {
      try {
        const fetched = await window.electronAPI.getSessionMessages(sessionId)
        messages = (fetched as { messages?: MessageLite[] } | null)?.messages ?? []
      } catch {
        messages = []
      }
    }
    if (messages.length === 0) return false
    const target = locateTarget(messages)
    if (!target) return false
    navigate(routes.view.allSessions(sessionId, { focusMessage: target.id }))
    return true
  }, [getStore])

  const handlePreviewProjectEntry = React.useCallback((entryId: string, item?: { version?: number | null; name?: string }) => {
    void window.electronAPI?.browserArea?.openFile?.({
      sessionId,
      ref: {
        type: 'fact-entry',
        id: entryId,
        ...(item?.version != null ? { version: item.version, refVersion: item.version } : { version: null }),
        ...(projectScope ? { productSpaceId: projectScope.productSpaceId, projectId: projectScope.projectId } : {}),
      },
      ...(item?.name ? { title: item.name } : {}),
    })?.catch((error) => {
      console.error('Failed to open the fact entry preview tab:', error)
    })
  }, [sessionId, projectScope])
  // POO-358 × POO-367 semantic integration: the conversation upload entries'
  // write-refusal classifier — the SAME judgment the files page applies to
  // its own upload/batch/replace refusals (PFC-09): a `pc_forbidden` WRITE
  // invalidates the shared capability store unconditionally and AWAITS the
  // refreshed answer; the copy names the 仅管理员可编辑 policy ONLY when the
  // NEW verdict says member+!canShare on a writable (non-personal,
  // non-read-only) space; everything else keeps the caller's fallback. The
  // awaited refetch's write-through also flips the entries themselves (the
  // gate hook above rides the same store) — one refusal re-judges the whole
  // surface.
  const saveToProjectScopeRef = React.useRef(projectScope)
  saveToProjectScopeRef.current = projectScope
  const saveToProjectIsPersonalRef = React.useRef(activeProductSpace?.kind === 'personal')
  saveToProjectIsPersonalRef.current = activeProductSpace?.kind === 'personal'
  const saveToProjectAccessModeRef = React.useRef(activeProductSpace?.accessMode ?? null)
  saveToProjectAccessModeRef.current = activeProductSpace?.accessMode ?? null
  const saveToProjectWriteRefusalCopyKey = React.useCallback(async (error: unknown, fallbackKey: string): Promise<string> => {
    if (!isPcError(error, 'pc_forbidden')) return fallbackKey
    const scopeNow = saveToProjectScopeRef.current
    // No scope → no project to re-judge against; the refusal keeps the
    // caller's fallback copy.
    if (!scopeNow) return fallbackKey
    const refreshed = await refetchProjectCapabilities(scopeNow)
    if (!saveToProjectIsPersonalRef.current
      && saveToProjectAccessModeRef.current !== 'read_only'
      && refreshed?.role === 'member'
      && refreshed?.canShare === false) {
      return 'projectContext.errors.fileEditPolicyForbidden'
    }
    return fallbackKey
  }, [])
  // POO-367 unit 1/3: the「保存到项目文件」upload controller — one instance
  // per chat page. It owns the dedupe/conflict/upload flow, the Q4-A + Q5-A
  // dialog states (rendered by SaveToProjectDialogs at the page level) and
  // the Q6-B toasts. The four entries are wired in unit 2 through
  // SaveToProjectProvider / the module bridge.
  const saveToProjectController = useProjectFileUpload({
    scope: projectScope,
    sessionId,
    // Q6-B 「去文件页查看」: reuse the POO-215 「参考了」 jump (opens the
    // files view with the row highlighted); the conversation stays put.
    onViewAsset: handleOpenProjectAsset,
    // POO-358 × POO-367: upload refusals get the files page's judged policy
    // copy + the shared-store invalidation (see the classifier below).
    onWriteForbidden: saveToProjectWriteRefusalCopyKey,
  })
  // POO-367 unit 2/3: the provider-side gate is decided ONCE here — project
  // session (`showProjectTabs`) AND write capability (`canShare`) — and the
  // leaf entries render whatever comes through the context, null = hidden.
  const saveToProjectShareAllowed = useProjectShareCapability(projectScope)
  // P2-4: only the controller's STABLE method identities go into the memo —
  // the hook object itself is a fresh literal every render, and keying on it
  // would rebuild the context value per streaming frame (leaf re-render
  // storm + bridge effect churn).
  const saveToProjectControllerUploadFile = saveToProjectController.uploadFile
  const saveToProjectControllerBeginTextSave = saveToProjectController.beginTextSave
  const saveToProjectControllerStatusOf = saveToProjectController.statusOf
  const saveToProjectEntryActions = React.useMemo(() => (
    showProjectTabs && projectScope && saveToProjectShareAllowed
      ? createSaveToProjectEntryActions({
          uploadFile: saveToProjectControllerUploadFile,
          beginTextSave: saveToProjectControllerBeginTextSave,
          statusOf: saveToProjectControllerStatusOf,
          onViewAsset: handleOpenProjectAsset,
          // PFU-05 (review P2-1): display-layer link paths may be session-
          // relative (DEC-02 ④: `data/方案.md`); resolve against the SESSION
          // FOLDER first, then workingDirectory → workspaceRoot. originKey
          // keeps the original spelling.
          resolvePath: (path: string) => resolveSaveToProjectUploadPath(path, {
            sessionFolderPath: session?.sessionFolderPath ?? null,
            workingDirectory,
            workspaceRoot: activeWorkspace?.rootPath,
          }),
        })
      : null
  ), [showProjectTabs, projectScope, saveToProjectShareAllowed, saveToProjectControllerUploadFile, saveToProjectControllerBeginTextSave, saveToProjectControllerStatusOf, handleOpenProjectAsset, workingDirectory, session?.sessionFolderPath, activeWorkspace?.rootPath])
  // The right-pane browser area mounts OUTSIDE this subtree (AppShell
  // sibling), so the tab's ⋯ menu reads the controller through the module
  // bridge instead of the context (its paths arrive decoded-absolute from
  // fileTabPathFromUrl, so no display-path resolution here). Cleared on
  // gate loss / unmount.
  React.useEffect(() => {
    if (!saveToProjectEntryActions) {
      setSaveToProjectBridge(null)
      return
    }
    setSaveToProjectBridge({
      uploadFile: (filePath: string) => saveToProjectControllerUploadFile({ filePath }),
      statusOf: saveToProjectControllerStatusOf,
      subscribe: subscribeUploadStatus,
      getVersion: getUploadStatusVersion,
    })
    return () => {
      setSaveToProjectBridge(null)
    }
  }, [saveToProjectEntryActions, saveToProjectControllerUploadFile, saveToProjectControllerStatusOf])
  // POO-304 (D11): the tab-menu jumps (「在文件页中显示」 / 「在事实页
  // 打开」) arrive as one-shot revealRequests on the area broadcast — Main
  // stamps them for BOTH hosts (sidebar + popout window), and THIS resident
  // hook is the single consumer that turns a new nonce into the jump above.
  // (U3: these jump handlers stay the REVEAL implementation; the refs row
  // and the @ chips now ride the preview callbacks above.)
  useProjectReferenceReveal({
    sessionId,
    workspaceId: activeWorkspaceId,
    remoteWorkspaceId: chatRemoteWorkspaceId,
    onReveal: (request) => {
      if (request.kind === 'asset') handleOpenProjectAsset(request.id)
      else handleOpenProjectEntry(request.id)
    },
  })

  const handleFlag = React.useCallback(() => {
    onFlagSession(sessionId)
  }, [sessionId, onFlagSession])

  const handleUnflag = React.useCallback(() => {
    onUnflagSession(sessionId)
  }, [sessionId, onUnflagSession])

  const handleArchive = React.useCallback(() => {
    onArchiveSession(sessionId)
  }, [sessionId, onArchiveSession])

  const handleUnarchive = React.useCallback(() => {
    onUnarchiveSession(sessionId)
  }, [sessionId, onUnarchiveSession])

  const handleMarkUnread = React.useCallback(() => {
    onMarkSessionUnread(sessionId)
  }, [sessionId, onMarkSessionUnread])

  const handleSessionStatusChange = React.useCallback((state: string) => {
    onSessionStatusChange(sessionId, state)
  }, [sessionId, onSessionStatusChange])

  const handleLabelsChange = React.useCallback((newLabels: string[]) => {
    onSessionLabelsChange?.(sessionId, newLabels)
  }, [sessionId, onSessionLabelsChange])

  const handleDelete = React.useCallback(async () => {
    await onDeleteSession(sessionId)
  }, [sessionId, onDeleteSession])

  const handleOpenInNewWindow = React.useCallback(async () => {
    const route = routes.view.allSessions(sessionId)
    const separator = route.includes('?') ? '&' : '?'
    const url = `poloai://${route}${separator}window=focused`
    try {
      await window.electronAPI?.openUrl(url)
    } catch (error) {
      console.error('[ChatPage] openUrl failed:', error)
    }
  }, [sessionId])

  // Share action handlers — the first create of a public link now asks for
  // confirmation (naming the session and stating that anyone with the link
  // can view it); replaces the old POO-166 one-tap publish. Stop-sharing and
  // update-share stay one reversible tap. The confirmed write itself is the
  // shared `shareSessionToViewer` routine (see `useSessionMenuActions`).
  const { requestShare, confirmElement: shareConfirmElement } = useShareSessionConfirm()
  const handleShare = React.useCallback(() => {
    requestShare({ id: sessionId, name: displayTitle })
  }, [requestShare, sessionId, displayTitle])

  const handleOpenInBrowser = React.useCallback(() => {
    if (sharedUrl) window.electronAPI.openUrl(sharedUrl)
  }, [sharedUrl])

  const handleCopyLink = React.useCallback(async () => {
    if (sharedUrl) {
      await navigator.clipboard.writeText(sharedUrl)
      toast.success(t('toast.linkCopied'))
    }
  }, [sharedUrl])

  const handleUpdateShare = React.useCallback(async () => {
    const result = await window.electronAPI.sessionCommand(sessionId, { type: 'updateShare' }) as { success: boolean; error?: string } | undefined
    if (result?.success) {
      toast.success(t('chat.shareUpdated'))
    } else {
      toast.error(t('chat.failedToUpdateShare'), { description: result?.error })
    }
  }, [sessionId])

  const handleRevokeShare = React.useCallback(async () => {
    const result = await window.electronAPI.sessionCommand(sessionId, { type: 'revokeShare' }) as { success: boolean; error?: string } | undefined
    if (result?.success) {
      toast.success(t('chat.sharingStopped'))
    } else {
      toast.error(t('chat.failedToStopSharing'), { description: result?.error })
    }
  }, [sessionId])

  // Share button with dropdown menu rendered in PanelHeader actions slot (only when already shared)
  const shareButton = React.useMemo(() => {
    if (!sharedUrl) return null
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <PanelHeaderCenterButton
            aria-label={t('chat.sharedSessionOptions')}
            icon={
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M11.2383 10.2871C11.6481 10.0391 12.1486 10.0082 12.5811 10.1943L12.7617 10.2871L13.0088 10.4414C14.2231 11.227 15.1393 12.2124 15.8701 13.502C16.1424 13.9824 15.9736 14.5929 15.4932 14.8652C15.0127 15.1375 14.4022 14.9688 14.1299 14.4883C13.8006 13.9073 13.4303 13.417 13 12.9883V21C13 21.5523 12.5523 22 12 22C11.4477 22 11 21.5523 11 21V12.9883C10.5697 13.417 10.1994 13.9073 9.87012 14.4883C9.59781 14.9688 8.98732 15.1375 8.50684 14.8652C8.02643 14.5929 7.8576 13.9824 8.12988 13.502C8.90947 12.1264 9.90002 11.0972 11.2383 10.2871ZM11.5 3C14.2848 3 16.6594 4.75164 17.585 7.21289C20.1294 7.90815 22 10.235 22 13C22 16.3137 19.3137 19 16 19H15V16.9961C15.5021 16.9966 16.0115 16.8707 16.4795 16.6055C17.9209 15.7885 18.4272 13.9571 17.6104 12.5156C16.6661 10.8495 15.4355 9.56805 13.7969 8.57617C12.692 7.90745 11.308 7.90743 10.2031 8.57617C8.56453 9.56806 7.3339 10.8495 6.38965 12.5156C5.57277 13.957 6.07915 15.7885 7.52051 16.6055C7.98851 16.8707 8.49794 16.9966 9 16.9961V19H7C4.23858 19 2 16.7614 2 14C2 11.9489 3.23498 10.1861 5.00195 9.41504C5.04745 5.86435 7.93852 3 11.5 3Z" />
              </svg>
            }
            className="bg-accent/10 text-accent shadow-tinted hover:bg-accent/15 hover:text-accent hover:shadow-tinted"
          />
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent align="end" sideOffset={8}>
          <StyledDropdownMenuItem onClick={handleOpenInBrowser}>
            <Globe className="h-3.5 w-3.5" />
            <span className="flex-1">{t('sessionMenu.openInBrowser')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem onClick={handleCopyLink}>
            <Copy className="h-3.5 w-3.5" />
            <span className="flex-1">{t('sessionMenu.copyLink')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem onClick={handleUpdateShare}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="flex-1">{t('sessionMenu.updateShare')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuSeparator />
          <StyledDropdownMenuItem onClick={handleRevokeShare} variant="destructive">
            <Link2Off className="h-3.5 w-3.5" />
            <span className="flex-1">{t('sessionMenu.stopSharing')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuSeparator />
          <StyledDropdownMenuItem onClick={() => window.electronAPI.openUrl('https://app.polo.z-h-ai.com/docs/go-further/sharing')}>
            <Info className="h-3.5 w-3.5" />
            <span className="flex-1">{t('chat.learnMore')}</span>
          </StyledDropdownMenuItem>
        </StyledDropdownMenuContent>
      </DropdownMenu>
    )
  }, [sharedUrl, handleOpenInBrowser, handleCopyLink, handleUpdateShare, handleRevokeShare, t])

  const compactInfoButton = React.useMemo(() => {
    if (!isCompactMode || !sessionMeta) return undefined

    return (
      <SessionInfoPopover
        sessionId={sessionId}
        sessionFolderPath={session?.sessionFolderPath}
        presentation="drawer"
        trigger={(
          <PanelHeaderCenterButton
            icon={<Info className="h-4 w-4" />}
            aria-label={t("chat.sessionInfo")}
          />
        )}
      />
    )
  }, [isCompactMode, sessionId, session?.sessionFolderPath, sessionMeta, t])

  // POO-249 PROJ-UI-10 + POO-398 规则 01/08: when the session list floats
  // as an overlay, the conversation-header button opens the left sidebar as a
  // column in 1 click (「打开左侧栏」). The POO-393 hover preview stays wired
  // (dev retained it alongside the space-derived overlay form). Compact
  // mode owns the list elsewhere. 复审 P3: while the overlay form already
  // hosts the open overlay the restore would be a dead click (the column
  // cannot land) — the button renders disabled with its aria label kept.
  const sessionListToggleButton = React.useMemo(() => {
    if (isCompactMode || !isSessionListOverlayMode) return undefined
    return (
      <PanelHeaderCenterButton
        icon={<PanelLeft className="h-4 w-4" />}
        tooltip={t('navigator.leftbar.open')}
        aria-label={t('navigator.leftbar.open')}
        aria-pressed={isSessionListOverlayOpen === true}
        disabled={isSessionListRestoreDisabled === true}
        data-testid="chat-session-list-toggle"
        onMouseEnter={() => onSessionListHoverEnter?.()}
        onMouseLeave={() => onSessionListHoverLeave?.()}
        onClick={() => (onRestoreSessionList ? onRestoreSessionList() : onToggleSessionListOverlay?.())}
        className={isSessionListOverlayOpen ? 'bg-accent/10 text-accent shadow-tinted hover:bg-accent/15 hover:text-accent hover:shadow-tinted' : undefined}
      />
    )
  }, [isCompactMode, isSessionListOverlayMode, isSessionListOverlayOpen, isSessionListRestoreDisabled, onRestoreSessionList, onToggleSessionListOverlay, onSessionListHoverEnter, onSessionListHoverLeave, t])
  // POO-221 D2 (POO-261): 文件 / 事实 ride the header's right cluster on
  // desktop; the tab strip stays the compact selector (see the render branches
  // below).
  const projectViewButtons = React.useMemo(() => (
    showProjectTabs && !isCompactMode
      ? <ProjectContextViewButtons value={projectTab} onValueChange={setProjectTab} />
      : undefined
  ), [showProjectTabs, isCompactMode, projectTab])
  // POO-327: while a project content view is showing (文件/事实 — desktop,
  // non-compact), the「返回对话」arrow leads the start cluster. The whole
  // cluster rides a spaced flex wrapper — same treatment as PanelHeader's
  // leadingAction — so an extra button no longer glues to its neighbor.
  // POO-393 U2: the POO-301 corner 返回首页 button that once followed it is
  // retired.
  const headerStartActions = (
    <div className="flex items-center gap-0.5">
      {projectPaneVisible && !isCompactMode && (
        <ProjectViewBackButton onClick={() => setProjectTab('messages')} />
      )}
      {sessionListToggleButton}
    </div>
  )

  // POO-221 D2 (POO-261): Esc returns from the 文件/事实 content view to
  // messages.
  // Disabled while an overlay is open (the overlay owns Esc) and while the
  // agent is processing (chat.stopProcessing owns Esc then — this action is
  // DEFINED BEFORE chat.stopProcessing in the registry, so this guard is
  // what keeps the interrupt's priority), and it only arms while a
  // non-default project view is showing.
  useAction('view.projectContextBack', () => setProjectTab('messages'), {
    enabled: () => showProjectTabs
      && projectTab !== 'messages'
      && !hasOpenOverlay()
      && !(sessionMeta?.isProcessing ?? false),
  })

  // POO-393 U3: re-clicking the ACTIVE project tab (TabShellContext's
  // reactivateTab broadcasts TAB_REACTIVATED_EVENT) returns the 文件/事实
  // page to messages — the page-level half of the workspace-wide "back to
  // the starting point" (AppShell closes the skills/prompts views on the
  // same event). The detail tabId + the optional shell's active tab gate
  // foreign reactivations; the optional reader keeps isolated mounts without
  // TabShellProvider safe (the listener then never arms). Drafts and scroll
  // survive: the composer and the file library stay mounted.
  const tabShell = useOptionalTabShell()
  React.useEffect(() => {
    const handleTabReactivated = (event: Event) => {
      const reactivatedTabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId
      if (!reactivatedTabId || !tabShell) return
      if (tabShell.activeTabId !== reactivatedTabId || tabShell.activeTab.type !== 'project') return
      setProjectTab('messages')
    }
    window.addEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)
    return () => window.removeEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)
  }, [tabShell])

  // gap-1.5 matches the PanelHeader actions-row spacing: the ghost members
  // entry lost its border, so without an explicit gap the two buttons read
  // as one glued blob.
  const headerActions = isCompactMode ? (
    <div className="flex items-center gap-1.5">
      {membersEntryButton}
      {compactInfoButton}
    </div>
  ) : (
    <div className="flex items-center gap-1.5">
      {membersEntryButton}
      {shareButton}
      {projectViewButtons}
    </div>
  )

  // Build title menu content for chat sessions using shared SessionMenu.
  // Desktop uses Radix DropdownMenu via PanelHeader; compact mode uses a
  // vaul Drawer (CompactSessionMenu) so submenus aren't clipped by the
  // panel container query on narrow viewports.
  const titleMenu = React.useMemo(() => (sessionMeta && !isCompactMode) ? (
    <SessionMenu
      item={sessionMeta}
      sessionStatuses={sessionStatuses ?? []}
      labels={labels ?? []}
      onLabelsChange={handleLabelsChange}
      onRename={handleRename}
      onFlag={handleFlag}
      onUnflag={handleUnflag}
      onArchive={handleArchive}
      onUnarchive={handleUnarchive}
      onMarkUnread={handleMarkUnread}
      onSessionStatusChange={handleSessionStatusChange}
      onOpenInNewWindow={handleOpenInNewWindow}
      onDelete={handleDelete}
      onShare={handleShare}
    />
  ) : null, [
    sessionMeta,
    isCompactMode,
    sessionStatuses,
    labels,
    handleLabelsChange,
    handleRename,
    handleFlag,
    handleUnflag,
    handleArchive,
    handleUnarchive,
    handleMarkUnread,
    handleSessionStatusChange,
    handleOpenInNewWindow,
    handleDelete,
    handleShare,
  ])

  const compactTitleMenu = React.useMemo(() => (sessionMeta && isCompactMode) ? (
    <CompactSessionMenu
      title={displayTitle}
      isRegeneratingTitle={isAsyncOperationOngoing}
      item={sessionMeta}
      sessionStatuses={sessionStatuses ?? []}
      labels={labels ?? []}
      onLabelsChange={handleLabelsChange}
      onRename={handleRename}
      onFlag={handleFlag}
      onUnflag={handleUnflag}
      onArchive={handleArchive}
      onUnarchive={handleUnarchive}
      onMarkUnread={handleMarkUnread}
      onSessionStatusChange={handleSessionStatusChange}
      onOpenInNewWindow={handleOpenInNewWindow}
      onDelete={handleDelete}
      onShare={handleShare}
    />
  ) : null, [
    sessionMeta,
    isCompactMode,
    displayTitle,
    isAsyncOperationOngoing,
    sessionStatuses,
    labels,
    handleLabelsChange,
    handleRename,
    handleFlag,
    handleUnflag,
    handleArchive,
    handleUnarchive,
    handleMarkUnread,
    handleSessionStatusChange,
    handleOpenInNewWindow,
    handleDelete,
    handleShare,
  ])

  // Handle missing session - loading or deleted
  if (!session) {
    if (sessionMeta) {
      // Session exists in metadata but not loaded yet - show loading state
      const skeletonSession = {
        id: sessionMeta.id,
        workspaceId: sessionMeta.workspaceId,
        workspaceName: '',
        name: sessionMeta.name,
        preview: sessionMeta.preview,
        lastMessageAt: sessionMeta.lastMessageAt || 0,
        messages: [],
        isProcessing: sessionMeta.isProcessing || false,
        isFlagged: sessionMeta.isFlagged,
        workingDirectory: sessionMeta.workingDirectory,
        enabledSourceSlugs: sessionMeta.enabledSourceSlugs,
      }

      return (
        <>
          {/* The chat lane (D8 measurement node): its content-box width is
              identical before and after the panel inserts itself, so one
              ResizeObserver serves the pre-insert lane width in both host
              forms. Push rides inside as a flex sibling; drawer portals out. */}
          <div ref={membersLaneRef} className="h-full flex min-h-0 min-w-0">
            <div className="h-full flex min-h-0 min-w-0 flex-1 flex-col">
              <PanelHeader title={displayTitle} titlePrefix={showProjectTabs && projectDisplayName ? projectDisplayName : undefined} titleMenu={titleMenu} compactTitleMenu={compactTitleMenu} leadingAction={leadingAction} startActions={headerStartActions} actions={headerActions} rightSidebarButton={rightSidebarButton} isRegeneratingTitle={isAsyncOperationOngoing} />
              {showProjectTabs && isCompactMode && (
                <ProjectContextTabs value={projectTab} onValueChange={setProjectTab} />
              )}
              <div className={projectPaneVisible ? 'hidden' : 'flex-1 flex flex-col min-h-0'}>
                <ChatDisplay
                  ref={chatDisplayRef}
                  session={skeletonSession}
                  onSendMessage={() => {}}
                  onOpenMemoryEntry={openMemoryEntry}
                  onOpenHistorySession={openHistorySession}
                  onOpenMemoryManage={openMemoryManage}
                  submitGate={submitGate}
                  gateNotice={gateNotice}
                  onOpenFile={handleOpenFile}
                  onOpenUrl={handleOpenUrl}
                  onOpenSourceUrl={openSourceUrl}
                  currentModel={effectiveModel}
                  pendingPermission={undefined}
                  onRespondToPermission={onRespondToPermission}
                  pendingCredential={undefined}
                  onRespondToCredential={onRespondToCredential}
                  pendingQuestion={undefined}
                  onRespondToQuestion={onRespondToQuestion}
                  permissionMode={sessionOpts.permissionMode}
                  onPermissionModeChange={setPermissionMode}
                  planMode={sessionOpts.planMode}
                  onPlanModeChange={handlePlanModeChange}
                  pendingPlanModeRequest={pendingPlanModeRequest}
                  enabledModes={enabledModes}
                  inputValue={inputValue}
                  onInputChange={handleInputChange}
                  attachmentsValue={attachmentsValue}
                  onAttachmentsChange={handleAttachmentsChange}
                  elementReferencesValue={elementRefsValue}
                  onElementReferencesChange={handleElementRefsChange}
                  onOpenProjectFilesView={handleOpenProjectFilesView}
                  sources={enabledSources}
                  skills={skills}
                  sessionStatuses={sessionStatuses}
                  onSessionStatusChange={handleSessionStatusChange}
                  workspaceId={activeWorkspaceId || undefined}
                  onSourcesChange={(slugs) => onSessionSourcesChange?.(sessionId, slugs)}
                  workingDirectory={sessionMeta.workingDirectory}
                  onWorkingDirectoryChange={handleWorkingDirectoryChange}
                  messagesLoading={messageLoadState.messagesLoading || (messagesRetrying && !messageLoadState.messagesReady)}
                  messagesLoadError={messageLoadState.error === MESSAGES_UNAVAILABLE_SENTINEL ? t('chat.messagesUnavailable') : messageLoadState.error}
                  messagesRetrying={messagesRetrying}
                  onRetryMessagesLoad={handleRetryMessagesLoad}
                  searchQuery={sessionListSearchQuery}
                  isSearchModeActive={isSearchModeActive}
                  onMatchInfoChange={onChatMatchInfoChange}
                  connectionUnavailable={connectionUnavailable}
                  disabled={isChatInputDisabled}
                  inputStatusBanner={inputStatusBanner}
                  compactMode={!!isCompactMode}
                  projectComposer={showProjectTabs}
                  distillWriteDisabled={projectDistillWriteDisabled}
                  onDistillConfirm={showProjectTabs ? distillEntries.confirm : undefined}
                  onLoadRelated={showProjectTabs ? distillEntries.loadRelated : undefined}
                  onLoadRelatedEntry={showProjectTabs ? distillEntries.loadEntry : undefined}
                  // POO-304 (U3/D12): the PREVIEW callbacks (sidebar tabs); the jump handlers stay reveal-only.
                  onOpenProjectAsset={handlePreviewProjectAsset}
                  onOpenProjectFile={handleOpenProjectAsset}
                  onOpenProjectEntry={handlePreviewProjectEntry}
                  projectSkillDraftCards={projectSkillDraftCards}
                  projectPromptDraftCards={projectPromptDraftCards}
                />
              </div>
              {showProjectTabs && projectScope && (
                <>
                  {/* POO-328 D2/D10: the MERGED library (files + fact
                      entries) is the only content pane. 「参考了」 entry
                      jumps ride initialEntryId; file jumps highlight the row. */}
                  <div className={projectPaneVisible && projectTab === 'files' ? 'flex-1 flex flex-col min-h-0' : 'hidden'}>
                    <ProjectFileLibrary
                      key={projectPaneKey}
                      scope={projectScope}
                      active={projectPaneVisible && projectTab === 'files'}
                      sessionId={sessionId}
                      highlightAssetId={pcRefHighlightAssetId}
                      onHighlightConsumed={handlePcRefHighlightConsumed}
                      initialEntryId={pcRefInitialEntryId}
                      onInitialEntryConsumed={handlePcRefEntryConsumed}
                    />
                  </div>
                </>
              )}
            </div>
            {projectMembersPanel}
          </div>
          <RenameDialog
            open={renameDialogOpen}
            onOpenChange={setRenameDialogOpen}
            title={t('chat.renameSession')}
            value={renameName}
            onValueChange={setRenameName}
            onSubmit={handleRenameSubmit}
            placeholder={t('chat.enterSessionName')}
          />
        </>
      )
    }

    // Session truly doesn't exist
    return (
      <div className="h-full flex flex-col">
        <PanelHeader title={t('chat.session')} leadingAction={leadingAction} startActions={headerStartActions} rightSidebarButton={rightSidebarButton} />
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted-foreground">
          <AlertCircle className="h-10 w-10" />
          <p className="text-sm">{t('chat.sessionNoLongerExists')}</p>
        </div>
      </div>
    )
  }

  return (
    // POO-367 unit 2/3: the entries' action channel — null while the gate
    // fails (project session × canShare), so TurnCard / MarkdownDocBlock /
    // FileLinkContextMenu hide their entries without re-deriving permissions.
    <SaveToProjectProvider value={saveToProjectEntryActions}>
      {/* The chat lane (D8 measurement node) — see the skeleton branch. */}
      <div ref={membersLaneRef} className="h-full flex min-h-0 min-w-0">
        <div className="h-full flex min-h-0 min-w-0 flex-1 flex-col">
          <PanelHeader title={displayTitle} titlePrefix={showProjectTabs && projectDisplayName ? projectDisplayName : undefined} titleMenu={titleMenu} compactTitleMenu={compactTitleMenu} leadingAction={leadingAction} startActions={headerStartActions} actions={headerActions} rightSidebarButton={rightSidebarButton} isRegeneratingTitle={isAsyncOperationOngoing} />
          {showProjectTabs && isCompactMode && (
            <ProjectContextTabs value={projectTab} onValueChange={setProjectTab} />
          )}
          <div className={projectPaneVisible ? 'hidden' : 'flex-1 flex flex-col min-h-0'}>
            <ChatDisplay
              ref={chatDisplayRef}
              session={session}
              onOpenMemoryEntry={openMemoryEntry}
              onOpenHistorySession={openHistorySession}
              onOpenMemoryManage={openMemoryManage}
              focusMessageId={focusMessageId}
              onFocusMessageHandled={handleFocusMessageHandled}
              onSendMessage={handleComposerSendMessage}
              submitGate={submitGate}
              gateNotice={gateNotice}
              onOpenFile={handleOpenFile}
              onOpenUrl={handleOpenUrl}
              onOpenSourceUrl={openSourceUrl}
              currentModel={effectiveModel}
              pendingPermission={pendingPermission}
              onRespondToPermission={onRespondToPermission}
              pendingCredential={pendingCredential}
              onRespondToCredential={onRespondToCredential}
              pendingQuestion={pendingQuestion}
              onRespondToQuestion={onRespondToQuestion}
              permissionMode={sessionOpts.permissionMode}
              onPermissionModeChange={setPermissionMode}
              planMode={sessionOpts.planMode}
              onPlanModeChange={handlePlanModeChange}
              pendingPlanModeRequest={pendingPlanModeRequest}
              enabledModes={enabledModes}
              inputValue={inputValue}
              onInputChange={handleInputChange}
              attachmentsValue={attachmentsValue}
              onAttachmentsChange={handleAttachmentsChange}
              elementReferencesValue={elementRefsValue}
              onElementReferencesChange={handleElementRefsChange}
              fileSelectionRefsValue={fileSelectionRefsValue}
              onFileSelectionRefsChange={handleFileSelectionRefsChange}
              projectAssetRefsValue={projectAssetRefsValue}
              onProjectAssetRefsChange={handleProjectAssetRefsChange}
              onOpenProjectFilesView={handleOpenProjectFilesView}
              sources={enabledSources}
              skills={skills}
              labels={labels}
              onLabelsChange={handleLabelsChange}
              sessionStatuses={sessionStatuses}
              onSessionStatusChange={handleSessionStatusChange}
              workspaceId={activeWorkspaceId || undefined}
              onSourcesChange={handleComposerSourcesChange}
              workingDirectory={workingDirectory}
              onWorkingDirectoryChange={handleWorkingDirectoryChange}
              sessionFolderPath={session?.sessionFolderPath}
              messagesLoading={messageLoadState.messagesLoading || (messagesRetrying && !messageLoadState.messagesReady)}
              messagesLoadError={messageLoadState.error === MESSAGES_UNAVAILABLE_SENTINEL ? t('chat.messagesUnavailable') : messageLoadState.error}
              messagesRetrying={messagesRetrying}
              onRetryMessagesLoad={handleRetryMessagesLoad}
              searchQuery={sessionListSearchQuery}
              isSearchModeActive={isSearchModeActive}
              onMatchInfoChange={onChatMatchInfoChange}
              connectionUnavailable={connectionUnavailable}
              disabled={isChatInputDisabled}
              inputStatusBanner={inputStatusBanner}
              compactMode={!!isCompactMode}
              projectComposer={showProjectTabs}
              distillWriteDisabled={projectDistillWriteDisabled}
              onDistillConfirm={showProjectTabs ? distillEntries.confirm : undefined}
              onLoadRelated={showProjectTabs ? distillEntries.loadRelated : undefined}
              onLoadRelatedEntry={showProjectTabs ? distillEntries.loadEntry : undefined}
              // POO-304 (U3/D12): the PREVIEW callbacks (sidebar tabs); the jump handlers stay reveal-only.
              onOpenProjectAsset={handlePreviewProjectAsset}
              onOpenProjectFile={handleOpenProjectAsset}
              onOpenProjectEntry={handlePreviewProjectEntry}
              projectSkillDraftCards={projectSkillDraftCards}
              projectPromptDraftCards={projectPromptDraftCards}
            />
          </div>
          {showProjectTabs && projectScope && (
            <>
              {/* POO-328 D2/D10: the MERGED library (files + fact entries)
                  is the only content pane. 「参考了」 entry jumps ride
                  initialEntryId; file jumps highlight the row. */}
              <div className={projectPaneVisible && projectTab === 'files' ? 'flex-1 flex flex-col min-h-0' : 'hidden'}>
                <ProjectFileLibrary
                  key={projectPaneKey}
                  scope={projectScope}
                  active={projectPaneVisible && projectTab === 'files'}
                  sessionId={sessionId}
                  highlightAssetId={pcRefHighlightAssetId}
                  onHighlightConsumed={handlePcRefHighlightConsumed}
                  initialEntryId={pcRefInitialEntryId}
                  onInitialEntryConsumed={handlePcRefEntryConsumed}
                />
              </div>
            </>
          )}
        </div>
        {projectMembersPanel}
      </div>
      <RenameDialog
        open={renameDialogOpen}
        onOpenChange={setRenameDialogOpen}
        title={t('chat.renameSession')}
        value={renameName}
        onValueChange={setRenameName}
        onSubmit={handleRenameSubmit}
        placeholder={t('chat.enterSessionName')}
      />
      {/* Share-confirm dialog (first create of a public link) — lives at page
          level so it survives the header dropdown / compact drawer closing. */}
      {shareConfirmElement}
      {/* POO-367 unit 1/3: 命名框 + 同名冲突弹窗宿主 — mounted at page level
          (the old S-01 share dialog died in PFU-16) and rendered only
          while the controller raises a dialog; the four entries wired in
          unit 2 talk to it through SaveToProjectProvider / the module bridge. */}
      {projectScope && <SaveToProjectDialogs controller={saveToProjectController} />}
    </SaveToProjectProvider>
  )
})

export default ChatPage
