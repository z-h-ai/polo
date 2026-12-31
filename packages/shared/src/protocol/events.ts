/**
 * Typed event map for server → client push channels.
 * Keys are channel string literals, values are argument tuples.
 */

import type { ThemeOverrides } from '../config/index'
import type { ConnectorInstancesChanged } from '../connectors/types'
import type { LoadedSource } from '../sources/types'
import type { LoadedSkill } from '../skills/types'
import type { CreatorSkillOperationProgress } from '../creator-skills/types'
import { RPC_CHANNELS } from './channels'
import type {
  SessionEvent,
  UnreadSummary,
  NotificationCenterSnapshot,
  NotificationNudgePayload,
  UpdateInfo,
  BrowserInstanceInfo,
  BrowserAreaInfo,
  BrowserAreaRemovedPayload,
  BrowserAreaFlashTabPayload,
  BrowserAreaControlChangedPayload,
  BrowserAreaShortcutNudgePayload,
  BrowserAreaZoomNudgePayload,
  BrowserPaneFindResultPayload,
  BrowserAreaFileFallbackPayload,
  BrowserElementPickerEvent,
  BrowserDownloadUiEvent,
  CanvasPanePopoutState,
  DeepLinkNavigation,
  NewWindowFailureReason,
  FirstInsightProgress,
} from './dto'
import type { ProjectSkillDraftProposedEvent } from './project-skills'
import type { ProjectPromptDraftProposedEvent } from './project-prompts'
import type { PcUploadProgressEvent } from './project-context'
// 能力直通 (POO-667 C0): the extAccess push payloads + projectMembers:changed
// (patch 36) — defined beside the wire error codes in protocol/types.ts.
import type {
  PairRequestedEvent,
  PairResolvedEvent,
  CapabilityConfirmRequest,
  CapabilityConfirmResolvedEvent,
  ProjectMembersChangedEvent,
} from './types'

/**
 * POO-576/579 (review 2): payload of the `workspaces:recoveryTake` PULL —
 * WHY the workspace config needed recovering. `recovered_backup` = restored
 * from the config backup, `claimed_anchors` = rebuilt from the claimed
 * workspace anchors, `claimed_unique` = rebuilt from the single unambiguous
 * claim, `created` = nothing recoverable, a fresh workspace was created.
 * The main process parks this until a renderer takes it (one-shot); a
 * renderer that finds nothing pending receives null.
 */
export interface WorkspacesRecoveryNotice {
  source: 'recovered_backup' | 'claimed_anchors' | 'claimed_unique' | 'created'
}

export interface BroadcastEventMap {
  // Session events (workspace-scoped via broadcastToWorkspace)
  [RPC_CHANNELS.sessions.EVENT]: [event: SessionEvent]
  [RPC_CHANNELS.sessions.UNREAD_SUMMARY_CHANGED]: [summary: UnreadSummary]
  // POO-467: bell panel aggregate push (badge count/red state + panel data).
  [RPC_CHANNELS.sessions.NOTIFICATION_CENTER_CHANGED]: [snapshot: NotificationCenterSnapshot]
  [RPC_CHANNELS.sessions.FILES_CHANGED]: [sessionId: string]

  // Domain change broadcasts (global via broadcastToAll)
  [RPC_CHANNELS.sources.CHANGED]: [workspaceId: string, sources: LoadedSource[]]
  [RPC_CHANNELS.labels.CHANGED]: [workspaceId: string]
  [RPC_CHANNELS.statuses.CHANGED]: [workspaceId: string]
  [RPC_CHANNELS.automations.CHANGED]: [workspaceId: string]
  [RPC_CHANNELS.skills.CHANGED]: [workspaceId: string, skills: LoadedSkill[]]
  [RPC_CHANNELS.projectSkills.DRAFT_PROPOSED]: [draft: ProjectSkillDraftProposedEvent]
  // POO-305: ephemeral prompt draft push from propose_project_prompt.
  [RPC_CHANNELS.projectPrompts.DRAFT_PROPOSED]: [draft: ProjectPromptDraftProposedEvent]
  [RPC_CHANNELS.creatorSkills.PROGRESS]: [progress: CreatorSkillOperationProgress]
  [RPC_CHANNELS.llmConnections.CHANGED]: []
  [RPC_CHANNELS.permissions.DEFAULTS_CHANGED]: [value: null]

  // Theme broadcasts (global)
  [RPC_CHANNELS.theme.APP_CHANGED]: [theme: ThemeOverrides | null]
  [RPC_CHANNELS.theme.SYSTEM_CHANGED]: [isDark: boolean]
  [RPC_CHANNELS.theme.PREFERENCES_CHANGED]: [preferences: { mode: string; colorTheme: string; font: string }]
  [RPC_CHANNELS.theme.WORKSPACE_THEME_CHANGED]: [data: { workspaceId: string; themeId: string | null }]

  // Update broadcasts (global)
  [RPC_CHANNELS.update.AVAILABLE]: [info: UpdateInfo]
  [RPC_CHANNELS.update.DOWNLOAD_PROGRESS]: [progress: number]

  // UI zoom broadcast (global, POO-391 U4: every zoom path — menu, shortcut,
  // settings — rebroadcasts the applied level so windows stay in sync)
  [RPC_CHANNELS.uiZoom.CHANGED]: [level: number]

  // Input settings broadcast (global, POO-391 U3: pushed after every
  // input-settings write; payload = the renderer's inputSettingsAtom shape)
  [RPC_CHANNELS.input.CHANGED]: [settings: { autoCapitalisation: boolean; sendMessageKey: 'enter' | 'cmd-enter'; spellCheck: boolean }]

  // Connector instances changed (global, POO-486 U0: pushed by the local
  // main process after every connectors:connect/disconnect transition;
  // payload carries the scope so renderer windows of OTHER account+space
  // combinations can ignore it).
  [RPC_CHANNELS.connectors.CHANGED]: [update: ConnectorInstancesChanged]

  // 能力直通 (POO-667 C0): the extAccess pushes (Main → renderer). Same
  // shape as connectors:changed — the payload carries what the consuming
  // overlay/page needs and nothing about the transport. pairRequested /
  // confirmRequested / changed go to 'all'; pairResolved / confirmResolved
  // also go to 'all' (裁决 5: every overlay self-closes on the corresponding
  // resolved event, first answer wins).
  [RPC_CHANNELS.extAccess.PAIR_REQUESTED]: [event: PairRequestedEvent]
  [RPC_CHANNELS.extAccess.PAIR_RESOLVED]: [event: PairResolvedEvent]
  [RPC_CHANNELS.extAccess.CONFIRM_REQUESTED]: [event: CapabilityConfirmRequest]
  [RPC_CHANNELS.extAccess.CONFIRM_RESOLVED]: [event: CapabilityConfirmResolvedEvent]
  /** No payload — any pair-store mutation nudge; the page re-reads listPairs. */
  [RPC_CHANNELS.extAccess.CHANGED]: []

  // 能力直通 (POO-667 C0): the project-directory refresh push (patch 32) —
  // C4's change executors send one after every successful mutation; C3's
  // bridge filters on the payload scope.
  [RPC_CHANNELS.projectMembers.CHANGED]: [event: ProjectMembersChangedEvent]

  // POO-516 V2: first-insight progress (per-window push from the local main
  // process while the 认识 engine of V13 reads sources and synthesizes).
  [RPC_CHANNELS.insight.PROGRESS]: [progress: FirstInsightProgress]

  // Badge broadcasts (global). POO-467: `accent` marks WHY the badge shows —
  // 'needs' (waiting on the user, red) vs 'neutral' (new activity, quiet).
  // Absent = legacy red-only renderer behavior (Windows/Linux keep count-only).
  [RPC_CHANNELS.badge.DRAW]: [data: { count: number; iconDataUrl: string; accent?: 'needs' | 'neutral' }]
  [RPC_CHANNELS.badge.DRAW_WINDOWS]: [data: { count: number }]

  // Window events (per-window)
  [RPC_CHANNELS.window.FOCUS_STATE]: [isFocused: boolean]
  [RPC_CHANNELS.window.CLOSE_REQUESTED]: []

  // Browser pane events (global)
  [RPC_CHANNELS.browserPane.STATE_CHANGED]: [info: BrowserInstanceInfo]
  [RPC_CHANNELS.browserPane.REMOVED]: [id: string]
  [RPC_CHANNELS.browserPane.INTERACTED]: [id: string]
  [RPC_CHANNELS.browserPane.OPEN_REQUESTED]: [info: BrowserInstanceInfo, reason: 'focus' | 'return' | 'automatic']
  // POO-135: element picker outcomes (picked / cancelled / unavailable)
  [RPC_CHANNELS.browserPane.ELEMENT_PICKER_EVENT]: [event: BrowserElementPickerEvent]
  // product-closure U11: terminal download outcome for the renderer toast
  [RPC_CHANNELS.browserPane.DOWNLOAD_EVENT]: [event: BrowserDownloadUiEvent]

  // Canvas pane popout events (POO-135 验收修复 SB-CANVAS-OUT, global)
  [RPC_CHANNELS.canvasPane.STATE_CHANGED]: [state: CanvasPanePopoutState]

  // Browser area events (POO-265 U2, global — the payload carries BOTH
  // workspace ids and the renderer filters on the pair, same dual-id
  // contract as the browserPane stream)
  [RPC_CHANNELS.browserArea.STATE_CHANGED]: [area: BrowserAreaInfo]
  [RPC_CHANNELS.browserArea.REMOVED]: [payload: BrowserAreaRemovedPayload]
  [RPC_CHANNELS.browserArea.FLASH_TAB]: [payload: BrowserAreaFlashTabPayload]
  // POO-265 U3a: the session's agent browser-control mode changed
  // (taken_over / stopped / none). The payload carries the hosting server's
  // workspace id for the session (see BrowserAreaControlChangedPayload).
  [RPC_CHANNELS.browserArea.CONTROL_CHANGED]: [payload: BrowserAreaControlChangedPayload]
  // POO-265 U7: area shortcut nudges (find bar / address bar).
  [RPC_CHANNELS.browserArea.FIND_REQUESTED]: [payload: BrowserAreaShortcutNudgePayload]
  [RPC_CHANNELS.browserArea.FOCUS_ADDRESS]: [payload: BrowserAreaShortcutNudgePayload]
  // POO-585 (plan §2.4): a zoom shortcut on a built-in-viewer file tab — the
  // viewer host routes it through the viewer chrome registry (registry.requestZoom).
  [RPC_CHANNELS.browserArea.ZOOM_REQUESTED]: [payload: BrowserAreaZoomNudgePayload]
  // POO-265 U7: findInPage results.
  [RPC_CHANNELS.browserPane.FIND_RESULT]: [payload: BrowserPaneFindResultPayload]
  // POO-265 U8: a file open fell back to the sandbox viewer (no file tab).
  [RPC_CHANNELS.browserArea.FILE_FALLBACK]: [payload: BrowserAreaFileFallbackPayload]

  // Navigation events (per-window). POO-468: `messageId` rides the click of
  // a fresh-event notification — the renderer deep links straight to the
  // event (same focusMessage contract as the bell row click).
  [RPC_CHANNELS.notification.NAVIGATE]: [data: { workspaceId: string; sessionId: string; messageId?: string }]
  // POO-468: the in-app 轻提示 (N6-A) shown while a Polo window has focus —
  // 等你处理／没跑成 only (N5-B; 做完了 updates the badge and nothing else).
  [RPC_CHANNELS.notification.NUDGE]: [payload: NotificationNudgePayload]
  [RPC_CHANNELS.deeplink.NAVIGATE]: [navigation: DeepLinkNavigation]

  // Copilot device code event
  [RPC_CHANNELS.copilot.DEVICE_CODE]: [data: { userCode: string; verificationUri: string }]

  // Menu events (per-window, no payload)
  [RPC_CHANNELS.menu.NEW_CHAT]: []
  // POO-392 U4: the native Close Tab menu leaf — no payload; the renderer
  // closes whichever tab is active (home/permanent tabs are idempotent
  // no-ops via closeTabAtom).
  [RPC_CHANNELS.menu.CLOSE_TAB]: []
  [RPC_CHANNELS.menu.OPEN_SETTINGS]: []
  [RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS]: []
  [RPC_CHANNELS.menu.TOGGLE_SESSION_LIST]: []
  [RPC_CHANNELS.menu.TOGGLE_SIDEBAR]: []
  // POO-117 P117-07: a main-process-initiated new-window request failed —
  // the focused renderer surfaces the failure so it is never a silent no-op.
  [RPC_CHANNELS.menu.NEW_WINDOW_FAILED]: [reason: NewWindowFailureReason]

  // POO-385: throttled project-context upload progress (per-client push,
  // keyed by the renderer-chosen upload token).
  [RPC_CHANNELS.projectContext.UPLOAD_PROGRESS]: [event: PcUploadProgressEvent]

  // Messaging gateway broadcasts
  [RPC_CHANNELS.messaging.BINDING_CHANGED]: [workspaceId: string]
  [RPC_CHANNELS.messaging.PLATFORM_STATUS]: [workspaceId: string, platform: string, connected: boolean]
}
