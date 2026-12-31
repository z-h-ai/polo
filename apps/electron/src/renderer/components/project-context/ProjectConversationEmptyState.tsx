import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { resolveEffectiveConnectionSlug } from '@config/llm-connections'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { PanelLeft } from 'lucide-react'
import { cn } from '@/lib/utils'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { PlanModeChip } from '@/components/app-shell/input/PlanModeChip'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { ProjectContextTabs, ProjectContextViewButtons, type ProjectContextTab } from '@/components/project-context/ProjectContextTabs'
import { ProjectViewBackButton } from '@/components/project-context/ProjectViewBackButton'
import { ProjectFileLibrary } from '@/components/project-context/ProjectFileLibrary'
import {
  ProjectMembersEntryLabel,
  ProjectMembersPanel,
} from '@/components/project-context/ProjectMembersPanel'
import { useProjectMembersPanelHost } from '@/components/project-context/useProjectMembersPanelHost'
import { useCollaborationRoster } from '@/components/project-context/useCollaborationRoster'
import { FreeFormInput } from '@/components/app-shell/input/FreeFormInput'
import { useProjectCallableSkills } from '@/atoms/projectCallableSkills'
import { useProjectPrompts } from '@/atoms/projectPrompts'
import { expandPromptInvocation } from '@/lib/project-prompts'
import { publishGuidedCreateInChat } from '@/components/project-skills/project-skills-utils'
import type { RichTextInputHandle } from '@/components/ui/rich-text-input'
import { useAppShellContext } from '@/context/AppShellContext'
// POO-269 UI-2b (D13): the space kind decides the personal-project face.
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useAction } from '@/actions'
import { hasOpenOverlay } from '@/lib/overlay-detection'
import { navigate, routes, TAB_REACTIVATED_EVENT } from '@/lib/navigate'
import { useOptionalTabShell } from '@/context/TabShellContext'
import { projectEntryAtom, projectEntrySendNoticesAtom, projectEmptyPrefillAtom, emptyDraftKey, EMPTY_DRAFT_KEY_PREFIX, isEntryPendingState } from '@/atoms/project-entry'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { defaultProjectEntryStateAtom, type DefaultProjectEntryState } from '@/atoms/default-project-entry'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { getActiveProjectFor } from '@/components/projects/projects-bus'
import type { ClientMemberRole } from '@polo-ai/shared/admin/client-enterprise-contract'
import { DEFAULT_PERMISSION_MODE, DEFAULT_CYCLABLE_PERMISSION_MODES, type PermissionMode } from '@polo-ai/shared/agent/modes'
import type { FileAttachment } from '../../../shared/types'
import type { WebElementReference } from '@polo-ai/core/types'
import type { ProjectAssetMentionDraft } from '@/atoms/project-context'

/**
 * POO-196 R3 (adjudication D14) — the project conversation empty state,
 * POO-205 revised.
 *
 * Entering a project with no account history lands here instead of the
 * generic "no session selected" panel: a REAL conversation layout (header,
 * 消息/文件/事实 tabs, members entry and the trusted composer) that lets the
 * user start talking. Entering stays zero-write — the session is created
 * ONLY by the user's first explicit send through the trusted
 * onCreateSession→onSendMessage path, and the created session binds THIS
 * project (Spec Q2: the POO-205 immutable `projectId` + the authoritative
 * projectContext snapshot from the active-project bus).
 *
 * POO-205: the committed enterprise space is an ORGANIZATION; the empty
 * state binds to the ENTERED project (the active-project bus, stamped with
 * this account + committed org space). Without an entered project there is
 * no project scope to read — the members entry, the file/facts tabs and the
 * upload/invite cards hide (chat stays a base capability) instead of
 * issuing doomed pm/pc calls. Drafts persist per account+scope in memory so
 * a failed create keeps everything the user typed.
 *
 * The members entry mounts the SAME panel host as ChatPage (P9: one members
 * surface, no second dialog).
 */

interface ScopeDraft {
  input: string
  attachments: FileAttachment[]
  elementReferences: WebElementReference[]
  projectAssetRefs: ProjectAssetMentionDraft[]
  permissionMode?: PermissionMode
  /** POO-565: the landing draft's plan-overlay toggle (SHIFT+TAB). */
  planMode?: boolean
  /** POO-391 缺陷② (fix-E): the workspace default permission mode this
   * draft's picked mode was last validated against — `undefined` means the
   * draft has never been synced under a loaded default (first-load window:
   * a pick made before the settings read resolves is stamped, never reset). */
  syncedDefaultPermissionMode?: PermissionMode
}

const scopeDrafts = new Map<string, ScopeDraft>()

function readScopeDraft(key: string): ScopeDraft {
  const existing = scopeDrafts.get(key)
  if (existing) return existing
  const fresh: ScopeDraft = {
    input: '',
    attachments: [],
    elementReferences: [],
    projectAssetRefs: [],
    permissionMode: undefined,
  }
  scopeDrafts.set(key, fresh)
  return fresh
}

/** POO-240 U4b (P11 裁决 5) — whether the ONE-SHOT "your personal history
 * was placed in this project" line belongs on this empty state. Pure — every
 * input is data the surface already has; no new persistence. ALL of:
 * - a PERSONAL committed project (an enterprise space never shows it);
 * - the entered project IS this scope's first-entry target, and the settle
 *   origin is `observed` (a `created` default project never claims "your
 *   earlier conversations were placed here");
 * - the project's session list is NON-EMPTY — an empty list means nothing
 *   was migrated (failed, or on a remote workspace runtime) and the line
 *   must not claim otherwise — and EVERY session carries `historyMigration`
 *   (all migrated). The first session WITHOUT the stamp (a conversation the
 *   user created in this project) makes the line disappear: that is the
 *   "one-shot". */
export function shouldShowObservedTargetNotice(input: {
  isPersonalProject: boolean
  entry: DefaultProjectEntryState | undefined
  projectId: string | null
  projectSessions: ReadonlyArray<{ historyMigration?: unknown }>
}): boolean {
  if (!input.isPersonalProject) return false
  if (!input.projectId) return false
  if (!input.entry || input.entry.status !== 'settled') return false
  if (input.entry.targetProjectId !== input.projectId) return false
  if (input.entry.origin !== 'observed') return false
  if (input.projectSessions.length === 0) return false
  return input.projectSessions.every(session => session.historyMigration != null)
}

export interface ProjectConversationEmptyStateProps {
  accountId: string
  workspaceId: string
  /** The committed ORGANIZATION space id (POO-205 revision). */
  productSpaceId: string
  /** Display fallback; the ENTERED project's name wins when one is active. */
  projectName: string
  /** Space-summary role — only a fallback until the project roster speaks.
   * POO-269 UI-2b (D13): optional — a personal project carries no role. */
  viewerRole?: ClientMemberRole
  /** The committed organization's enterprise id (pm scope consistency).
   * POO-269 UI-2b (D13): optional — absent for a personal project. */
  enterpriseId?: string
}

export function ProjectConversationEmptyState({
  accountId,
  workspaceId,
  productSpaceId,
  projectName: fallbackProjectName,
  viewerRole,
  enterpriseId,
}: ProjectConversationEmptyStateProps) {
  const { t } = useTranslation()
  const { onCreateSession, onSendMessage, filePreview, filePreviewVisible, isCompactMode,
    isSessionListOverlayMode, isSessionListOverlayOpen, isSessionListRestoreDisabled, onToggleSessionListOverlay,
    onRestoreSessionList, onSessionListHoverEnter, onSessionListHoverLeave, rightSidebarButton,
    enabledModes, defaultPermissionMode, llmConnections, workspaceDefaultLlmConnection } = useAppShellContext()
  const [projectTab, setProjectTab] = useState<ProjectContextTab>('messages')
  const submittingRef = useRef(false)

  // POO-205: the project this surface binds to is the ENTERED project — the
  // active-project bus, scope-stamped to THIS account + committed org space.
  // Everything project-scoped (roster, members panel, pc library, the
  // first-send binding) hangs off it; without it the surface degrades to the
  // chat-only face.
  const activeProject = getActiveProjectFor(accountId, productSpaceId)
  const projectName = activeProject?.name ?? fallbackProjectName
  // POO-205 C3: the composer draft (and its blocked-send notice marker) is
  // keyed PER PROJECT — project A's half-typed draft must never resurface on
  // project B's tab (one organization space hosts many projects).
  const draftKey = emptyDraftKey(accountId, productSpaceId, activeProject?.projectId ?? null)
  const draft = readScopeDraft(draftKey)
  const [modeState, setModeState] = useState<{ key: string; mode: PermissionMode | undefined }>({
    key: draftKey,
    mode: draft.permissionMode,
  })
  const activePermissionMode: PermissionMode = (
    modeState.key === draftKey ? modeState.mode : draft.permissionMode
  ) ?? defaultPermissionMode ?? DEFAULT_PERMISSION_MODE
  // POO-567: the plan-overlay half of the draft mirrors into state the same
  // way — the mutable draft object alone never re-renders, so the chip face
  // (and the Q3-B placeholder) must read this mirror.
  const [planState, setPlanState] = useState<{ key: string; value: boolean }>({
    key: draftKey,
    value: draft.planMode === true,
  })
  const activePlanMode = planState.key === draftKey ? planState.value : draft.planMode === true

  const handlePermissionModeChange = useCallback((mode: PermissionMode) => {
    draft.permissionMode = mode
    // POO-391 缺陷②收尾 (fix-F E-1): stamp the sync marker WITH the pick. A
    // choice made while the workspace defaults are in flux (a reload window,
    // defaultPermissionMode = undefined) must re-sync the marker to THAT
    // in-flux default — otherwise the stale stamp from the previous load
    // makes the sweep read the re-landed default as "moved since sync" and
    // wipe a pick the user just made.
    draft.syncedDefaultPermissionMode = defaultPermissionMode
    setModeState({ key: draftKey, mode })
  }, [draft, draftKey, defaultPermissionMode])

  // POO-567: the landing draft's plan-overlay toggle — the PlanModeChip's
  // plan row and the FreeFormInput placeholder/compact chip face.
  const handlePlanModeChange = useCallback((value: boolean) => {
    draft.planMode = value
    setPlanState({ key: draftKey, value })
  }, [draft, draftKey])

  // POO-391 缺陷② (fix-E): a NEVER-MESSAGED empty draft follows the workspace
  // permission defaults. 「新建会话」 in a committed space re-lands THIS surface
  // (zero-write routing — no session row is created), and the scope draft
  // keeps whatever mode the user Shift+Tab'd into it earlier — so after the
  // workspace default moved (settings save AND 恢复默认设置 both land here
  // through loadWorkspacePermissionDefaults → defaultPermissionMode), the
  // "new" conversation used to start on a mode the user may have just
  // disabled. The draft goes back to following the default (permissionMode →
  // undefined) when EITHER the workspace default moved since the pick was
  // last synced, OR the picked mode dropped out of the cyclable list.
  // Guard rails (防误伤): sessions that already have messages are OUT of this
  // surface's reach — their modes live in the App-level sessionOptions map
  // and this effect never touches them; a draft never synced before (first
  // load) is stamped, not reset, so the undefined→value load sequence and a
  // workspace switch (which also passes through undefined) can never wipe a
  // pick; and a default of `undefined` means the settings are in flux —
  // nothing is swept until a real default is loaded. The sweep covers ALL
  // drafts of THIS account+space (the per-project registry), not just the
  // mounted surface's key.
  useEffect(() => {
    if (!defaultPermissionMode) return
    const cyclable = enabledModes && enabledModes.length >= 2
      ? enabledModes
      : DEFAULT_CYCLABLE_PERMISSION_MODES
    const scopePrefix = `${EMPTY_DRAFT_KEY_PREFIX}${accountId}:${productSpaceId}`
    let currentDraftFollowsDefault = false
    for (const [key, draft] of scopeDrafts) {
      if (key !== scopePrefix && !key.startsWith(`${scopePrefix}:`)) continue
      if (draft.permissionMode !== undefined) {
        const defaultMoved = draft.syncedDefaultPermissionMode !== undefined
          && draft.syncedDefaultPermissionMode !== defaultPermissionMode
        const noLongerCyclable = !cyclable.includes(draft.permissionMode)
        if (defaultMoved || noLongerCyclable) {
          draft.permissionMode = undefined
          if (key === draftKey) currentDraftFollowsDefault = true
        }
      }
      draft.syncedDefaultPermissionMode = defaultPermissionMode
    }
    if (currentDraftFollowsDefault) {
      setModeState(prev => (prev.key === draftKey && prev.mode === undefined
        ? prev
        : { key: draftKey, mode: undefined }))
    }
  }, [accountId, defaultPermissionMode, draftKey, enabledModes, productSpaceId])
  // POO-269 UI-2b (D13): a PERSONAL committed space hosting an entered
  // project is a personal project — same project scope, but with NO member
  // surface at all (no roster, no「成员 N」header entry, no inline
  // 「邀请同事」link, no members panel). What stays: the title header, the
  // 文件/置顶 view buttons, the hint line and the trusted composer.
  const productSpace = useOptionalProductSpaceContext()
  const isPersonalProject = !enterpriseId && productSpace?.activeProductSpace?.kind === 'personal'
  // POO-240 U4b (P11 裁决 5): the one-shot「你以前的个人对话已经归到这个项目里」
  // line — this scope's first-entry result (`origin === 'observed'`, the
  // entered project is its target) plus the project's session list being
  // ALL migrated (see shouldShowObservedTargetNotice). Reads the same atoms
  // the entry hook writes and the session list renders; no new persistence.
  const entryStates = useAtomValue(defaultProjectEntryStateAtom)
  const allSessionMetas = useAtomValue(sessionMetaMapAtom)
  const entryContextKey = createProductSpaceContextKey(accountId, productSpaceId)
  const projectSessions = useMemo(() => {
    if (!activeProject) return []
    return Array.from(allSessionMetas.values()).filter(meta =>
      meta.projectId === activeProject.projectId && !meta.hidden)
  }, [allSessionMetas, activeProject])
  const showMigrationNotice = shouldShowObservedTargetNotice({
    isPersonalProject,
    entry: entryStates[entryContextKey],
    projectId: activeProject?.projectId ?? null,
    projectSessions,
  })
  const projectScope = activeProject && (enterpriseId || isPersonalProject)
    ? {
      accountId,
      productSpaceId,
      // UI-2b review note: on a PERSONAL project this key EXISTS but is
      // `undefined` — never spread projectScope straight into a pm input
      // (the strict personal wire must not even see an explicit-undefined
      // enterprise id key). The member surface consumes membersScope below,
      // which is only non-null when the id is a REAL string.
      organizationEnterpriseId: enterpriseId ?? activeProject.organizationEnterpriseId,
      projectId: activeProject.projectId,
    }
    : null

  // POO-305 D2: the landing page's first send expands `/名称` against THIS
  // project's prompt directory (shared atom — same cache as the composer).
  const { prompts: promptTemplates } = useProjectPrompts(
    projectScope && workspaceId && productSpaceId
      ? { workspaceId, productSpaceId, projectId: projectScope.projectId }
      : null,
  )

  // POO-221 D2 (POO-261): Esc returns from the 文件/事实 content view to
  // messages. No
  // processing guard here — the empty state has no running agent — but an
  // open overlay still owns Esc.
  useAction('view.projectContextBack', () => setProjectTab('messages'), {
    enabled: () => projectScope !== null && projectTab !== 'messages' && !hasOpenOverlay(),
  })

  // POO-393 fix2 (U3): re-clicking the ACTIVE project tab (TabShellContext's
  // reactivateTab broadcasts TAB_REACTIVATED_EVENT) returns the landing
  // page's 文件 view to messages — the landing half of the workspace-wide
  // "back to the starting point", the twin of ChatPage's listener (the
  // with-session path). The landing surface owns its OWN projectTab state,
  // so without this the real-device walkthrough's re-click left the files
  // page stuck open. The detail tabId + the optional shell's active tab gate
  // foreign reactivations; the optional reader keeps isolated mounts without
  // TabShellProvider safe (the listener then never arms). The landing draft
  // lives in the module scopeDrafts map and the composer never unmounts, so
  // it survives the return untouched — same contract as ChatPage.
  const tabShell = useOptionalTabShell()
  useEffect(() => {
    const handleTabReactivated = (event: Event) => {
      const reactivatedTabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId
      if (!reactivatedTabId || !tabShell) return
      if (tabShell.activeTabId !== reactivatedTabId || tabShell.activeTab.type !== 'project') return
      setProjectTab('messages')
    }
    window.addEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)
    return () => window.removeEventListener(TAB_REACTIVATED_EVENT, handleTabReactivated)
  }, [tabShell])

  // POO-415: landing warm-up of the scoped compute-selection cache, so the
  // first send's sessions:create no longer waits on a cold admin round-trip
  // (a warm cache makes the main side answer with zero network work). Fired
  // on mount and re-armed on composer focus/input — the cache only lives 60s,
  // so a user who reads or types longer than that would still hit the cold
  // path on Enter. Throttled to one call per 10s via a ref: no state, no
  // re-render, the submit path NEVER waits on it. Optional call — e2e
  // harness preloads don't enumerate this method.
  const lastPrefetchAtRef = useRef(0)
  const maybePrefetch = useCallback(() => {
    const now = Date.now()
    if (now - lastPrefetchAtRef.current < 10_000) return
    lastPrefetchAtRef.current = now
    void window.electronAPI.adminPrefetchComputeSelection?.().catch(() => {})
  }, [])
  useEffect(() => {
    maybePrefetch()
  }, [maybePrefetch, accountId, productSpaceId])

  // POO-438: while the user is still reading/typing here, pre-spawn ONE
  // managed-desktop assistant subprocess on the server so the first send can
  // adopt it instead of paying the cold process start. Fired only for the
  // managed-desktop shape — the effective connection is admin-managed (which
  // already excludes a USER custom endpoint: the production managed gateway
  // connection itself carries a customEndpoint api shape, so `customEndpoint`
  // is NOT the user signal — `managedBy` is; POO-438 final arbitration) and
  // not a Bedrock provider (Bedrock sessions carry AWS env; such a warm child
  // could never be adopted, POO-438 review low). A new conversation has no
  // session yet, so the only session-specific env entry (POLO_AI_SESSION_DIR)
  // is absent by construction, and this surface is never an app-SDK session
  // or an automation. Every other shape (and any server-side mismatch) fails
  // the fingerprint gate server-side and spawns cold. Fire-and-forget like
  // the prefetch above; the server keeps a healthy warm child when one
  // already matches, so re-fires are cheap no-ops.
  const prewarmEligible = useMemo(() => {
    const connections = llmConnections ?? []
    const effectiveSlug = resolveEffectiveConnectionSlug(undefined, workspaceDefaultLlmConnection, connections)
    const connection = connections.find(c => c.slug === effectiveSlug)
    return !!connection
      && connection.managedBy === 'admin'
      && connection.piAuthProvider !== 'amazon-bedrock'
  }, [llmConnections, workspaceDefaultLlmConnection])
  useEffect(() => {
    if (!prewarmEligible) return
    void window.electronAPI.prewarmAgent?.().catch(() => {})
  }, [prewarmEligible])

  // The panel host (push/drawer + suspension) and the P9 entry roster — the
  // empty state has no session, so no tool pane can occupy the right column.
  const laneRef = useRef<HTMLDivElement | null>(null)
  const membersTriggerRef = useRef<HTMLButtonElement | null>(null)
  // UB4 (U5): the composer ref — closing the one-time onboarding panel hands
  // focus back to the input (「关闭后聚焦输入框」), never a dead surface.
  const composerRef = useRef<RichTextInputHandle | null>(null)
  // POO-269 UI-2b (D13): the member surface (roster read + panel mount) is
  // enterprise-only. It is reachable exactly when the scope carries a REAL
  // enterprise id — a personal scope (isPersonalProject) never produces one,
  // so membersScope is null there and no pm member call may fire.
  const membersScope = projectScope && projectScope.organizationEnterpriseId
    ? {
      accountId: projectScope.accountId,
      // POO-383 review F6: the unified store key form acct::workspace::space::project.
      workspaceId,
      productSpaceId: projectScope.productSpaceId,
      organizationEnterpriseId: projectScope.organizationEnterpriseId,
      projectId: projectScope.projectId,
    }
    : null
  const membersRoster = useCollaborationRoster(membersScope)
  // U7: the members entry is a real ≥32px bordered button in BOTH hosts. The
  // roster viewerRole is the live add-members authority (the prop role only
  // fills in until the roster speaks; a roster 403 removes the glyph).
  const membersEntryLostAccess = membersRoster.errorKey === 'projectMembers.error.forbidden'
  const membersEntryRole = membersEntryLostAccess
    ? null
    : (membersRoster.viewerRole ?? viewerRole)
  const membersCanInvite = membersEntryRole === 'owner' || membersEntryRole === 'manager'
  const membersPanelHost = useProjectMembersPanelHost({
    // POO-269 UI-2b (D13): the members panel host is enterprise-only.
    enabled: projectScope !== null && !isPersonalProject,
    laneRef,
    toolPaneOccupied: Boolean(filePreview && filePreviewVisible),
    triggerRef: membersTriggerRef,
    // UB4 (U5): this empty state IS the conversation host for the scope —
    // the recorded one-time intent is consumed HERE when the entry is ready,
    // the project is committed and this viewer may add members; the panel
    // opens straight on the 添加成员 selection page and closing it refocuses
    // the composer below.
    onboardingScope: { accountId, productSpaceId },
    canInvite: membersCanInvite,
    onOnboardingClosed: () => { composerRef.current?.focus() },
  })

  // UB2 (U11): the SHARED entry transaction state — the composer gate reads
  // the same owner the HomePage cards and the history-error face consume, so
  // a blocked first send can never create a session into a scope that is
  // still switching, and the draft stays exactly as typed.
  const entryState = useAtomValue(projectEntryAtom)
  const entryStateRef = useRef(entryState)
  entryStateRef.current = entryState
  const setSendNotices = useSetAtom(projectEntrySendNoticesAtom)
  const sendNotices = useAtomValue(projectEntrySendNoticesAtom)
  // ONE draft scope identity for the whole surface: the scope draft map and
  // the entry-transaction notice markers address the SAME per-project key.
  const composerDraftKey = draftKey

  // POO-253 F1: consume one-shot prefill from enterprise action/new-session?input=...
  // (e.g. Project Skills "在对话中创建"). Works whether this empty state mounts
  // fresh or is already mounted when the prefill arrives.
  const pendingPrefill = useAtomValue(projectEmptyPrefillAtom)
  const setPendingPrefill = useSetAtom(projectEmptyPrefillAtom)
  const matchedPrefill = pendingPrefill && pendingPrefill.draftKey === draftKey ? pendingPrefill : null
  useEffect(() => {
    if (!matchedPrefill) return
    draft.input = matchedPrefill.input
    setProjectTab('messages')
    setPendingPrefill(null)
  }, [matchedPrefill, draft, setPendingPrefill])
  const composerInputValue = matchedPrefill ? matchedPrefill.input : draft.input

  const handleInputChange = useCallback((value: string) => {
    draft.input = value
    // POO-415: typing past the cache TTL means Enter lands cold — re-arm the
    // warm-up (throttled; a warm cache costs zero network main-side).
    maybePrefetch()
  }, [draft, maybePrefetch])

  // POO-415: focusing the composer is the strongest "about to send" signal —
  // re-arm the warm-up here too (throttled; no-op when the cache is warm).
  const handleComposerFocusChange = useCallback((focused: boolean) => {
    if (!focused) return
    maybePrefetch()
  }, [maybePrefetch])

  const handleAttachmentsChange = useCallback((attachments: FileAttachment[]) => {
    draft.attachments = attachments
  }, [draft])

  const handleElementReferencesChange = useCallback((references: WebElementReference[]) => {
    draft.elementReferences = references
  }, [draft])

  const handleProjectAssetRefsChange = useCallback((references: ProjectAssetMentionDraft[]) => {
    draft.projectAssetRefs = references
  }, [draft])

  // U11: the synchronous admission gate — a send while the entry is in
  // flight records ONE contentless notice marker and refuses INSIDE the
  // composer, before any session creation or draft clear.
  const submitGate = useCallback(() => {
    if (!isEntryPendingState(entryStateRef.current)) return true
    setSendNotices(notices => [
      ...notices.filter(notice => !(notice.accountId === accountId && notice.draftKey === composerDraftKey)),
      {
        accountId,
        productSpaceId,
        draftKey: composerDraftKey,
        generation: entryStateRef.current.generation,
      },
    ])
    toast.error(t('project.entry.sendBlocked'))
    return false
  }, [accountId, composerDraftKey, productSpaceId, setSendNotices, t])

  // U11 persistent notice above the composer: the waiting-time prompt while
  // an entry is in flight, then「项目已打开，刚才的内容还在，请点击发送。」
  // once THIS scope landed and the retained draft still exists. (The
  // empty-state composer IS its own draft scope —「返回原对话」cannot happen
  // here; leaving the surface unmounts this composer entirely.)
  const gateNotice = useMemo(() => {
    if (isEntryPendingState(entryState)) return t('project.entry.sendBlocked')
    const mine = sendNotices.find(notice => notice.accountId === accountId && notice.draftKey === composerDraftKey)
    if (!mine) return null
    const retainedDraft = draft.input.trim().length > 0
      || draft.attachments.length > 0
      || draft.elementReferences.length > 0
      || draft.projectAssetRefs.length > 0
    return retainedDraft ? t('project.entry.sendReady') : null
  }, [accountId, composerDraftKey, draft, entryState, sendNotices, t])

  const handleFirstSend = useCallback((
    message: string,
    attachments?: FileAttachment[],
    skillSlugs?: string[],
    elementReferences?: WebElementReference[],
    projectAssetRefs?: ProjectAssetMentionDraft[],
  ) => {
    // Single-submit lock: a double click or Enter repeat must never mint two
    // sessions for one message (D14 first-send discipline).
    if (submittingRef.current) return
    submittingRef.current = true
    void (async () => {
      try {
        // POO-205: the created session binds THIS project — the immutable
        // projectId plus the authoritative context snapshot (name / purpose /
        // instructions) the entry published. Without an entered project the
        // creation stays unbound (the trusted side owns the default binding).
        const entered = getActiveProjectFor(accountId, productSpaceId)
        const permissionModeOption = {
          ...(draft.permissionMode ? { permissionMode: draft.permissionMode } : {}),
          // POO-565: the overlay toggle rides into the created session.
          ...(draft.planMode !== undefined ? { planMode: draft.planMode } : {}),
        }
        const session = await onCreateSession(workspaceId, entered
          ? {
            ...permissionModeOption,
            projectId: entered.projectId,
            projectContext: {
              name: entered.name,
              ...(entered.purpose ? { purpose: entered.purpose } : {}),
              ...(entered.instructions ? { instructions: entered.instructions } : {}),
            },
          }
          : {
            ...permissionModeOption,
            projectContext: {
              name: projectName,
            },
          })
        // Scope fence (D14): the created session's immutable bindings must
        // match THIS scope before anything is sent into it.
        if (session.productSpaceId !== productSpaceId || (session.accountId && session.accountId !== accountId)) {
          toast.error(t('project.entry.scopeChanged'))
          return
        }
        if (entered && session.projectId !== entered.projectId) {
          toast.error(t('project.entry.scopeChanged'))
          return
        }
        // POO-305 D2 (CMD-03): send-time expansion — entry 2 of 2 (the
        // project "new conversation" landing page's first message). The
        // stored message is the expanded body; a non-matching `/名称` goes
        // out verbatim.
        const expandedMessage = expandPromptInvocation(message, promptTemplates)
        // Hand the conversation to the real ChatPage, then deliver the first
        // message through the trusted send path. POO-415: no fixed delay —
        // the session was registered and marked loaded BEFORE this navigation
        // (App.addSession → atoms/sessions), and ChatPage's
        // ensureMessagesLoaded returns immediately for a new session, so the
        // send can fire as soon as navigate() switched the route.
        navigate(routes.view.allSessions(session.id))
        onSendMessage(
          session.id,
          expandedMessage,
          attachments,
          skillSlugs,
          undefined,
          elementReferences,
          projectAssetRefs,
        )
        // U11: the accepted first send consumes this scope's blocked-send
        // notice marker (the guidance did its job) along with the served
        // draft — the project conversation starts clean.
        setSendNotices(notices => notices.filter(notice => !(notice.accountId === accountId && notice.draftKey === composerDraftKey)))
        // The draft's purpose is served; start the project conversation clean.
        scopeDrafts.delete(draftKey)
        setModeState({ key: draftKey, mode: undefined })
      } catch {
        // Create failed: keep every draft byte and let the user retry —
        // no session row was created on this path's failures.
        toast.error(t('project.entry.historyFailed'))
      } finally {
        submittingRef.current = false
      }
    })()
  }, [accountId, composerDraftKey, draft, draftKey, onCreateSession, onSendMessage, productSpaceId, projectName, promptTemplates, setSendNotices, t, workspaceId])

  const projectId = activeProject?.projectId ?? null

  const projectAssetMention = useMemo(() => ({
    search: (q: string) => projectId
      ? window.electronAPI.pcSearchAssets({
        workspaceId,
        productSpaceId,
        projectId,
        q,
        limit: 20,
      })
      : Promise.resolve({ degraded: true, hits: [] }),
    // P1-2: the landing composer's bare-`@` shelf — the same scope triple
    // ChatDisplay wires for project sessions (active view, shelf budget 20).
    listDefault: () => projectId
      ? window.electronAPI.pcListAssets({
        workspaceId,
        productSpaceId,
        projectId,
        view: 'active',
        limit: 20,
      })
      : Promise.resolve({ assets: [], canManage: false }),
  }), [productSpaceId, projectId, workspaceId])

  // P1-2 (FIX4): the library scope is memoized BY VALUE — the previous
  // inline object handed the hooks a fresh identity on every parent render.
  // The hook guards now compare the `ws::ps::pj` string, but the stable prop
  // also keeps the memoized pane subtree from churning on unrelated renders.
  // Keyed by VALUE pieces — `projectScope` itself is an inline per-render
  // object, so keying on it would defeat the memo entirely.
  const hasProjectScope = projectScope !== null
  const libraryScope = useMemo(
    () => (hasProjectScope
      // POO-358 review fix (m1): the account id rides the scope so
      // the shared capability store partitions per account.
      ? { accountId, workspaceId, productSpaceId, projectId: projectScope!.projectId }
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [accountId, hasProjectScope, projectId, productSpaceId, workspaceId],
  )

  // POO-306 D4: the project's callable-skill directory for the landing-page
  // composer ('+' menu / '$' panel / badge merge).
  const projectCallableSkills = useProjectCallableSkills(
    projectScope && workspaceId && productSpaceId && projectId
      ? { workspaceId, productSpaceId, projectId }
      : null,
  )
  // POO-403 U4: the landing composer's 「创建技能…」 tail row asks the shell
  // (guided-create bus) for a new session prefilled with the system
  // skill-creator mention; 「新建常用提示词…」 rides the same flow with kind
  // 'prompt' — neither opens a view of its own any more.
  const handleCreateSkillInChat = useCallback(() => {
    if (!projectId) return
    publishGuidedCreateInChat({ projectId, kind: 'skill' })
  }, [projectId])

  const handleCreatePromptInChat = useCallback(() => {
    if (!projectId) return
    publishGuidedCreateInChat({ projectId, kind: 'prompt' })
  }, [projectId])

  const projectPaneVisible = projectScope !== null && projectTab !== 'messages'
  const projectPaneKey = `${accountId}:${productSpaceId}:${projectId ?? ''}`

  // POO-249 (POO-565): Shift+Tab toggles the landing draft's plan overlay when
  // no project sub-pane (文件/事实) or modal overlay is open — the base
  // permission mode is untouched.
  useAction('chat.cyclePermissionMode', () => {
    draft.planMode = !(draft.planMode === true)
    // POO-567: mirror into state so the chip face re-renders (the mutable
    // draft alone never triggers a render).
    setPlanState({ key: draftKey, value: draft.planMode === true })
  }, {
    enabled: () => !projectPaneVisible && !hasOpenOverlay(),
  })

  // POO-249 PROJ-UI-07: inline 「邀请同事」 link (invite-capable viewers only)
  // opens the members panel's existing 添加成员 selection page through the
  // host's open channel — pure presentation action (0 createSession / 0 send /
  // 0 invitation write before AND after the click).
  const handleInviteAction = useCallback(() => {
    if (!membersCanInvite) return
    membersPanelHost.openInvitePanel()
  }, [membersCanInvite, membersPanelHost])

  // FX3 (P2-6): the members entry was duplicated verbatim across the two
  // header branches — one node, wrapped differently per mode.
  const membersButton = (
    <button
      type="button"
      ref={membersTriggerRef}
      data-testid="pc-members-button"
      aria-label={t(membersCanInvite ? 'projectMembers.openMembersAndInvite' : 'projectMembers.buttonAria')}
      aria-haspopup="dialog"
      aria-expanded={membersPanelHost.open}
      onClick={membersPanelHost.openPanel}
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 titlebar-no-drag text-muted-foreground transition-[background-color,box-shadow,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        membersPanelHost.open
          ? 'bg-accent/10 text-accent shadow-tinted hover:bg-accent/15 hover:text-accent hover:shadow-tinted'
          : 'bg-transparent hover:bg-foreground/[0.045] hover:text-foreground hover:shadow-minimal',
      )}
    >
      <ProjectMembersEntryLabel roster={membersRoster} />
    </button>
  )
  // POO-249 PROJ-UI-10 + POO-398 规则 01/03/08: when the session list floats
  // as an overlay, the header button opens the left sidebar as a column in 1
  // click (「打开左侧栏」) — same contract as ChatPage; NO hover preview.
  // Compact owns the list elsewhere. 终审 P3①: the restore-disabled flag
  // (dead click while the overlay form already hosts the open overlay) rides
  // here too — same disabled+aria-kept treatment as ChatPage.
  const sessionListToggleButton = isSessionListOverlayMode && !isCompactMode ? (
    <PanelHeaderCenterButton
      icon={<PanelLeft className="h-4 w-4" />}
      tooltip={t('navigator.leftbar.open')}
      aria-label={t('navigator.leftbar.open')}
      aria-pressed={isSessionListOverlayOpen === true}
      disabled={isSessionListRestoreDisabled === true}
      data-testid="chat-session-list-toggle"
      onClick={() => (onRestoreSessionList ? onRestoreSessionList() : onToggleSessionListOverlay?.())}
      className={isSessionListOverlayOpen ? 'bg-accent/10 text-accent shadow-tinted hover:bg-accent/15 hover:text-accent hover:shadow-tinted' : undefined}
    />
  ) : undefined

  return (
    // The chat lane (D8 measurement node) — same contract as ChatPage.
    <div ref={laneRef} className="h-full flex min-h-0 min-w-0">
      <div className="h-full flex min-h-0 min-w-0 flex-1 flex-col" data-testid="project-entry-empty">
        <PanelHeader
          title={projectName}
          // POO-327: while the 文件/事实 content view is showing (desktop,
          // non-compact), the「返回对话」arrow leads the cluster and clicking
          // lands back on the landing view. The cluster rides a spaced flex
          // wrapper, same as ChatPage's.
          // POO-393 U2: the POO-301 corner 返回首页 button that once followed
          // it is retired.
          // NO titlePrefix: the landing shows the project name alone.
          rightSidebarButton={rightSidebarButton}
          startActions={(
            <div className="flex items-center gap-0.5">
              {projectPaneVisible && !isCompactMode && (
                <ProjectViewBackButton onClick={() => setProjectTab('messages')} />
              )}
              {sessionListToggleButton}
            </div>
          )}
          actions={projectScope ? (
            // POO-221 D2 (POO-261): on desktop the 文件/事实 icon buttons ride
            // the header's right cluster; compact keeps the tab strip below
            // and the members button alone.
            // POO-269 UI-2b (D13): a personal project has no members button
            // in the cluster — only 文件/事实 (desktop) or the tab strip
            // (compact).
            isPersonalProject ? (
              isCompactMode ? undefined : (
                <ProjectContextViewButtons value={projectTab} onValueChange={setProjectTab} />
              )
            ) : isCompactMode ? membersButton : (
              <div className="flex items-center gap-1.5">
                {membersButton}
                <ProjectContextViewButtons value={projectTab} onValueChange={setProjectTab} />
              </div>
            )
          ) : undefined}
        />
        {projectScope && isCompactMode ? (
          <ProjectContextTabs
            value={projectTab}
            onValueChange={setProjectTab}
          />
        ) : null}
        <div className={projectPaneVisible ? 'hidden' : 'flex flex-1 flex-col items-center justify-center gap-2 px-6'}>
          {/* POO-240 U4b (P11 裁决 5): the one-shot「以前的个人对话已归到这里」
          line — same text tokens as the hint line (no new styles), shown only
          by shouldShowObservedTargetNotice's discipline. */}
          {showMigrationNotice ? (
            <p className="m-0 max-w-[520px] text-center text-[13px] leading-[1.6] text-muted-foreground" data-testid="project-history-migration-notice">
              {t('project.historyMigration.observedTargetNotice')}
            </p>
          ) : null}
          <p className="m-0 max-w-[520px] text-center text-[13px] leading-[1.6] text-muted-foreground" data-testid="project-entry-empty-hint">
            {/* POO-269 UI-2b (D14, Q2 定案 B): the 零会话落地页 hint speaks in
            the personal tone for a personal project; the「邀请同事」link
            after it is enterprise-only. */}
            {isPersonalProject ? t('project.entry.compactHintPersonal') : t('project.entry.compactHint')}
            {membersCanInvite && projectScope && !isPersonalProject ? (
              <>
                {' · '}
                <button
                  type="button"
                  data-testid="project-entry-action-invite"
                  onClick={handleInviteAction}
                  className="inline cursor-pointer border-0 bg-transparent p-0 font-medium text-accent underline underline-offset-2 hover:text-accent/80 focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
                >
                  {t('project.entry.inviteColleagues')}
                </button>
              </>
            ) : null}
          </p>
          <div className="mt-4 w-full max-w-[720px]">
            {/* P2-3: the landing composer gets the SAME prompt surfaces as
                the conversation composer — the slash panel's 常用提示词 group
                and the 「+」 fourth row. POO-403 U4: 「创建技能…」 and
                「新建常用提示词…」 both ride the shell's guided-create bus
                (new session + prefill), no view of their own. The directory's
                failure faces stay unwired here (修正单: 落地页不传，保持现状). */}
            <FreeFormInput
              inputRef={composerRef}
              projectComposer={projectScope !== null}
              placeholder={t('project.entry.emptyHint')}
              onSubmit={handleFirstSend}
              submitGate={submitGate}
              gateNotice={gateNotice}
              currentModel=""
              permissionMode={activePermissionMode}
              onPermissionModeChange={handlePermissionModeChange}
              planMode={activePlanMode}
              onPlanModeChange={handlePlanModeChange}
              enabledModes={enabledModes}
              toolbarLeadingSlot={!isCompactMode ? (
                <PlanModeChip
                  variant="toolbar"
                  permissionMode={activePermissionMode}
                  planMode={activePlanMode}
                  onPermissionModeChange={handlePermissionModeChange}
                  onPlanModeChange={handlePlanModeChange}
                />
              ) : undefined}
              inputValue={composerInputValue}
              onInputChange={handleInputChange}
              onFocusChange={handleComposerFocusChange}
              attachmentsValue={draft.attachments}
              onAttachmentsChange={handleAttachmentsChange}
              elementReferencesValue={draft.elementReferences}
              onElementReferencesChange={handleElementReferencesChange}
              projectAssetMention={projectAssetMention}
              // P1-2: the faces' 查看全部资料 exit lands on this surface's
              // own files view (the same tab switch the header buttons use).
              onOpenProjectFilesView={() => setProjectTab('files')}
              projectAssetRefsValue={draft.projectAssetRefs}
              onProjectAssetRefsChange={handleProjectAssetRefsChange}
              composerSkills={projectScope ? projectCallableSkills.skills : undefined}
              onCreateSkill={projectScope ? handleCreateSkillInChat : undefined}
              composerSkillsStatus={projectScope && projectCallableSkills.loadFailed
                ? { loadFailed: true, retry: projectCallableSkills.reload }
                : undefined}
              promptTemplates={projectScope ? promptTemplates : undefined}
              // POO-403 U4: 「新建常用提示词…」 joins the guided-create flow
              // (kind 'prompt') instead of the prompts view's create dialog.
              onCreatePrompt={projectScope ? handleCreatePromptInChat : undefined}
              disabled={submittingRef.current}
            />
          </div>
        </div>
        {/* POO-328 D2: the merged library (files + fact entries) is the only
            content pane on the landing page too. */}
        {projectPaneVisible && (
          <div className={projectTab === 'files' ? 'flex-1 flex flex-col min-h-0' : 'hidden'}>
            <ProjectFileLibrary
              key={projectPaneKey}
              scope={libraryScope!}
              active={projectTab === 'files'}
            />
          </div>
        )}
      </div>
      {/* POO-269 UI-2b (D13): no members panel for a personal project. */}
      {membersScope ? (
        <ProjectMembersPanel
          open={membersPanelHost.open}
          mode={membersPanelHost.mode}
          scope={membersScope}
          projectName={projectName}
          roster={membersRoster}
          onClose={membersPanelHost.closePanel}
          initialDirectory={membersPanelHost.directoryLanding}
          onboardingOpen={membersPanelHost.onboardingAutoOpen}
          onMembersChanged={membersRoster.reload}
        />
      ) : null}
    </div>
  )
}
