import type { LocalAppAdmissionFailure } from '@polo-ai/shared/protocol'
import type { BrowserEmbedBounds, BrowserElementPickerEvent, BrowserDownloadUiEvent, CanvasPaneApp, CanvasPanePopoutState, SessionDisplayNameRegistry } from '@polo-ai/shared/protocol'
// POO-391 U-last: the push-listener signatures below derive their payload
// types from BroadcastEventMap (single source of truth) instead of restating
// them. Type-only import of the channel constant — `typeof` in type positions
// keeps this off every runtime path (POO-422 rule 02).
import type { BroadcastEventMap } from '@polo-ai/shared/protocol'
import type { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import type { WebElementReference } from '@polo-ai/core/types'
// =============================================================================
// Protocol re-exports (channels, DTOs, events, wire types)
// =============================================================================
export * from '@polo-ai/shared/protocol'
// POO-135: explicit re-exports for the sidebar/picker types this file's API
// surface references (WebElementReference is declared in core, not protocol).
export type { BrowserEmbedBounds, BrowserElementPickerEvent, WebElementReference }

// =============================================================================
// POO-135 验收修复 (SB-CANVAS-OUT): canvas popout wire types live in protocol
// dto.ts (CanvasPaneApp / CanvasPanePopoutState) and are re-exported above via
// `export * from '@polo-ai/shared/protocol'`.
// =============================================================================

// =============================================================================
// Package re-exports (convenience for renderer imports)
// =============================================================================

// Core types
import type {
  Message as CoreMessage,
  MessageRole as CoreMessageRole,
  TypedError,
  TokenUsage as CoreTokenUsage,
  WorkspaceInfo as CoreWorkspaceInfo,
  Workspace as CoreWorkspace,
  SessionMetadata as CoreSessionMetadata,
  StoredAttachment as CoreStoredAttachment,
  ContentBadge,
  ToolDisplayMeta,
  AnnotationV1,
} from '@polo-ai/core/types';

// Mode types from dedicated subpath export (avoids pulling in SDK)
import type { PermissionMode } from '@polo-ai/shared/agent/modes';
export type { PermissionMode };
export { PERMISSION_MODE_CONFIG } from '@polo-ai/shared/agent/modes';

// Thinking level types
import type { ThinkingLevel } from '@polo-ai/shared/agent/thinking-levels';
export type { ThinkingLevel };
export { THINKING_LEVELS, DEFAULT_THINKING_LEVEL } from '@polo-ai/shared/agent/thinking-levels';

export type {
  CoreMessage as Message,
  CoreMessageRole as MessageRole,
  TypedError,
  CoreTokenUsage as TokenUsage,
  CoreWorkspaceInfo as WorkspaceInfo,
  CoreWorkspace as Workspace,
  CoreSessionMetadata as SessionMetadata,
  CoreStoredAttachment as StoredAttachment,
  ContentBadge,
  ToolDisplayMeta,
  AnnotationV1,
};

// Auth types for onboarding
import type { AuthState, SetupNeeds } from '@polo-ai/shared/auth/types';
import type { AuthType } from '@polo-ai/shared/config/types';
export type { AuthState, SetupNeeds, AuthType };

// Credential health types
import type { CredentialHealthStatus, CredentialHealthIssue, CredentialHealthIssueType } from '@polo-ai/shared/credentials/types';
export type { CredentialHealthStatus, CredentialHealthIssue, CredentialHealthIssueType };
/** POO-225: readability of the device's own credential file (credentials.INSPECT_STORE). */
import type { CredentialStoreStatus } from '@polo-ai/shared/credentials';
export type { CredentialStoreStatus };
/** POO-226: one-click feedback package and diagnostics page (support.* channels). */
import type {
  SupportDiagnosticsInfo,
  SupportReportOutcome,
  SupportReportPayload,
  SupportReportPreview,
  SupportReportPreviewInput,
} from '@polo-ai/shared/support';
export type {
  SupportDiagnosticsInfo,
  SupportReportOutcome,
  SupportReportPayload,
  SupportReportPreview,
  SupportReportPreviewInput,
};

/** POO-225: envelope of credentials.BACKUP_AND_RESET as the GUI handler returns it. */
export interface CredentialStoreResetResult {
  success: boolean
  /** Set when `success` is false: the LOCAL_CREDENTIAL_* code of the failure. */
  errorCode?: string
  /** Backups that exist after the call; empty when nothing was backed up. */
  backups: string[]
}

// Source types for session source selection
import type { LoadedSource, FolderSourceConfig, SourceConnectionStatus } from '@polo-ai/shared/sources/types';
export type { LoadedSource, FolderSourceConfig, SourceConnectionStatus };

// Skill types
import type { LoadedSkill, SkillMetadata } from '@polo-ai/shared/skills/types';
export type { LoadedSkill, SkillMetadata };

// Resource bundle types (cross-workspace export/import)
import type { ExportResourcesOptions, ExportResult, ResourceImportMode, ResourceBundle, ResourceImportResult } from '@polo-ai/shared/resources';
export type { ExportResourcesOptions, ExportResult, ResourceImportMode, ResourceBundle, ResourceImportResult };

// LLM connection types
import type { LlmConnection, LlmConnectionWithStatus, LlmAuthType, LlmProviderType, NetworkProxySettings } from '@polo-ai/shared/config';
export type { LlmConnection, LlmConnectionWithStatus, LlmAuthType, LlmProviderType, NetworkProxySettings };

// =============================================================================
// GUI-only types (not used by server/handler code)
// =============================================================================

/**
 * Browser toolbar window IPC channels (preload <-> BrowserPaneManager).
 * Kept separate from RPC_CHANNELS because these are scoped to toolbar windows.
 */
export const BROWSER_TOOLBAR_CHANNELS = {
  NAVIGATE: 'browser-toolbar:navigate',
  GO_BACK: 'browser-toolbar:go-back',
  GO_FORWARD: 'browser-toolbar:go-forward',
  RELOAD: 'browser-toolbar:reload',
  STOP: 'browser-toolbar:stop',
  OPEN_MENU: 'browser-toolbar:open-menu',
  HIDE: 'browser-toolbar:hide',
  DESTROY: 'browser-toolbar:destroy',
  STATE_UPDATE: 'browser-toolbar:state-update',
  THEME_COLOR: 'browser-toolbar:theme-color',
} as const

/** Tool icon mapping entry from tool-icons.json (with icon resolved to data URL) */
export interface ToolIconMapping {
  id: string
  displayName: string
  /** Data URL of the icon (e.g., data:image/png;base64,...) */
  iconDataUrl: string
  commands: string[]
}

/**
 * Browser pane creation options
 */
export interface BrowserPaneCreateOptions {
  id?: string
  show?: boolean
  bindToSessionId?: string
}

/**
 * Empty-state launch request from the browser empty-state renderer.
 */
export interface BrowserEmptyStateLaunchPayload {
  route: string
  token?: string
}

/**
 * Result of browser empty-state launch handling.
 */
export interface BrowserEmptyStateLaunchResult {
  ok: boolean
  handled: boolean
  reason?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// POO-117 P117-05/P117-07 — new-main-window outcome
//
// The request must never silently no-op: every terminal state carries a reason
// plus stage diagnostics (request source, workspace resolution, creation,
// visibility). Diagnostics never include credentials or chat content.
// NewWindowRequestSource/NewWindowFailureReason live in the shared protocol DTOs
// (re-exported above) so the broadcast channel can type its payload.
// ─────────────────────────────────────────────────────────────────────────────

/** Observable outcome of a new-main-window request (renderer ↔ main contract). */
export interface NewWindowResult {
  ok: boolean
  /** BrowserWindow id — present once construction succeeded. */
  windowId?: number
  webContentsId?: number
  reason?: NewWindowFailureReason
  diagnostics: {
    source: NewWindowRequestSource
    /** Requested or caller-resolved workspace; null when none could be resolved. */
    workspaceId: string | null
    workspaceResolved: boolean
    created: boolean
    visible: boolean
  }
}

export type TransportMode = 'local' | 'remote'

export type TransportConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed'

export type TransportConnectionErrorKind =
  | 'auth'
  | 'protocol'
  | 'timeout'
  | 'network'
  | 'server'
  | 'unknown'

export interface TransportConnectionError {
  kind: TransportConnectionErrorKind
  message: string
  code?: string
}

export interface TransportCloseInfo {
  code?: number
  reason?: string
  wasClean?: boolean
}

export interface TransportConnectionState {
  mode: TransportMode
  status: TransportConnectionStatus
  url: string
  attempt: number
  nextRetryInMs?: number
  lastError?: TransportConnectionError
  lastClose?: TransportCloseInfo
  updatedAt: number
}

// =============================================================================
// ElectronAPI — type-safe IPC API exposed to renderer
// =============================================================================

// Re-import types for ElectronAPI
import type { WorkspaceInfo, Workspace, SessionMetadata, StoredAttachment as StoredAttachmentType } from '@polo-ai/core/types';

// Import protocol types used by ElectronAPI (they come through the `export *` above,
// but we need them in scope for the interface definition)
import type {
  Session,
  UnreadSummary,
  NotificationCenterSnapshot,
  MarkNotificationsSeenResult,
  CreateSessionOptions,
  FileAttachment,
  SendMessageOptions,
  SessionEvent,
  PermissionResponseOptions,
  CredentialResponse,
  SessionCommand,
  ShareResult,
  RefreshTitleResult,
  FileSearchResult,
  SessionSearchResult,
  LlmConnectionSetup,
  TestLlmConnectionParams,
  TestLlmConnectionResult,
  SkillFile,
  SessionFile,
  OAuthResult,
  McpToolsResult,
  GitBashStatus,
  ClaudeOAuthResult,
  UpdateInfo,
  WorkspaceSettings,
  PermissionModeState,
  BrowserInstanceInfo,
  BrowserAreaInfo,
  BrowserAreaOpenCanvasTabRequest,
  BrowserAreaOpenUrlRequest,
  BrowserAreaPinCanvasTabRequest,
  BrowserAreaCloseTabRequest,
  BrowserAreaMoveTabRequest,
  BrowserAreaSetCollapsedRequest,
  BrowserAreaSetAreaFocusRequest,
  BrowserAreaSetControlSupportedRequest,
  BrowserAreaShortcutNudgePayload,
  BrowserAreaZoomNudgePayload,
  BrowserPaneFindResultPayload,
  BrowserAreaPopOutRequest,
  BrowserAreaReturnToSidebarRequest,
  BrowserAreaFocusPopoutRequest,
  BrowserAreaRemovedPayload,
  BrowserAreaFlashTabPayload,
  BrowserAreaControlChangedPayload,
  BrowserAreaOpenFileRequest,
  BrowserAreaOpenFileResult,
  BrowserAreaFileFallbackPayload,
  DeepLinkNavigation,
  DeepLinkActionResult,
  TestAutomationPayload,
  TestAutomationResult,
  GoalProjection,
  PlanProjection,
  WindowCloseRequest,
  DirectoryListingResult,
  RemoteSessionTransferPayload,
  ImportRemoteSessionTransferResult,
  CatalogLocalAppScope,
  LocalAppAvailableRelease,
  LocalAppBatchStatusRequest,
  LocalAppCatalogInstallRequest,
  LocalAppInstalledApp,
  LocalAppRestrictedInstalledApp,
  LocalAppRemoteUrlResult,
  LocalAppRuntimeStatus,
  LocalAppStartResult,
  LocalAppLogsOptions,
  LocalAppUninstallOptions,
  ProductSpaceAppIdentity,
  ProductSpaceAppInstallState,
  ProductSpaceBundleInstallRequest,
  LocalAppLifecycleRequest,
  ProductSpaceAppRuntimeStartResult,
  CircleReturnAckResult,
  CircleReturnCancelResult,
  CircleReturnCandidate,
  CircleReturnPendingState,
  NewWindowRequestSource,
  NewWindowFailureReason,
} from '@polo-ai/shared/protocol'
import type {
  AdminRefreshBillingRpcInput,
  SelfBillingAvailabilityResponse,
} from '@polo-ai/shared/admin/schemas'
import type {
  AcceptOrganizationJoinResponse,
  AdminUser,
  AdminDesktopLoginInitInput,
  CreateOrganizationInput,
  CreateOrganizationInvitationInput,
  CreateOrganizationInvitationResponse,
  CreateOrganizationJoinLinkInput,
  CreateOrganizationJoinLinkResponse,
  CreateOrganizationResponse,
  OrganizationInvitation,
  OrganizationJoinLink,
  OrganizationJoinPreview,
  OrganizationMember,
  OrganizationMembership,
  OrganizationSummary,
  AppCatalogSyncResult,
  UpdateOrganizationMemberInput,
  AdminEntries,
  ConsoleHandoffTarget,
} from '@polo-ai/shared/admin/types'

/** POO-326: input of the console handoff ticket RPC (contract C1). */
export interface AdminConsoleHandoffRpcInput {
  target: ConsoleHandoffTarget
  /** Landing path served by the upgraded backend; server-core re-validates it. */
  landing: string
}

// Member circle DTOs (POO-70 C1) — member-side contract from the F1 snapshot.
import type {
  MemberCircleCheckoutResult,
  MemberCircleLeaveMembership,
  MemberCircleRenewalPreview,
  MemberCircleSnapshot,
  MemberCircleSupportState,
  MemberCircleUpstreamPendingState,
  MemberMembership,
  OriginalCircleOrder,
} from '@polo-ai/shared/admin/member-circles'
// POO-487: self-identity projection (/api/me/profile).
import type { MeProfile } from '@polo-ai/shared/admin/me-profile'
export type {
  MemberCircleCheckoutResult,
  MemberCircleLeaveMembership,
  MemberCircleRenewalPreview,
  MemberCircleSnapshot,
  MemberCircleSupportState,
  MemberCircleUpstreamPendingState,
  MemberMembership,
  OriginalCircleOrder,
}
import type {
  CreatorArtifact,
  CreatorArtifactCapability,
  CreatorArtifactCatalogPage,
  CreatorArtifactDetail,
  CreatorSkillUploadGrant,
  CreatorArtifactVersion,
  CreatorSkillBackup,
  CreatorSkillConflictDetails,
  CreatorSkillDownloadGrant,
  CreatorSkillInstallConflict,
  CreatorSkillInstallIdentity,
  CreatorSkillInstallRpcInput,
  CreatorSkillOperationProgress,
  CreatorSkillOperationResult,
  CreatorSkillSafetyStatus,
  SkillValidationIssue,
} from '@polo-ai/shared/creator-skills'
export type {
  CreatorArtifact,
  CreatorArtifactCapability,
  CreatorArtifactCatalogPage,
  CreatorArtifactDetail,
  CreatorSkillUploadGrant,
  CreatorArtifactVersion,
  CreatorSkillBackup,
  CreatorSkillConflictDetails,
  CreatorSkillDownloadGrant,
  CreatorSkillInstallConflict,
  CreatorSkillInstallIdentity,
  CreatorSkillInstallRpcInput,
  CreatorSkillOperationProgress,
  CreatorSkillOperationResult,
  CreatorSkillSafetyStatus,
  SkillValidationIssue,
} from '@polo-ai/shared/creator-skills'
export type {
  CreateOrganizationInput,
  CreateOrganizationInvitationInput,
  CreateOrganizationJoinLinkInput,
  OrganizationInvitation,
  OrganizationJoinLink,
  OrganizationJoinPreview,
  OrganizationMember,
  OrganizationMembership,
  OrganizationRole,
  OrganizationSummary,
  OrganizationType,
} from '@polo-ai/shared/admin/types'
import type { AppDefinition } from './tab-browser-types'
export type { AdminConsoleTabKind } from './tab-browser-types'
// POO-612 (C5a): sub-agents settings RPC wire types (type-only leaf — no zod
// chain reaches the preload through this file).
import type {
  SubAgentDeleteRequest,
  SubAgentDeleteResult,
  SubAgentListResult,
  SubAgentSaveRequest,
  SubAgentSaveResult,
  SubAgentSetEnabledRequest,
  SubAgentSummary,
} from './sub-agent-types'
export type {
  SubAgentDeleteRequest,
  SubAgentDeleteResult,
  SubAgentIssue,
  SubAgentListResult,
  SubAgentSaveRequest,
  SubAgentSaveResult,
  SubAgentSetEnabledRequest,
  SubAgentStoreState,
  SubAgentSummary,
} from './sub-agent-types'

/**
 * Audit record for pinning a generate_app canvas app into the tab browser
 * (POO-102). The renderer supplies ids/metadata only; Main derives the session
 * directory from the workspace mapping and validates that `indexPath` points
 * inside `genui-apps/<appId>/` before anything is written.
 */
/**
 * Tab-browser app id namespace for pinned canvas apps: `gen-ui-app-<appId>`.
 * Both the pin bridge (renderer) and the audit gate (Main) derive the id with
 * this prefix, and Main rejects a request whose pinnedAppId is not exactly
 * this derivation of its appId.
 */
export const GENUI_PINNED_APP_ID_PREFIX = 'gen-ui-app-'

export interface GenUiAppPinAuditRequest {
  sessionId: string
  appId: string
  title: string
  indexPath: string
  version?: number
  /** Tab-browser app id the canvas app was pinned under. */
  pinnedAppId: string
}

export interface GenUiAppPinAuditResult {
  ok: boolean
  error?: string
}

/**
 * POO-103 ui-card registration. The renderer reports the ids of a mounted
 * canvas webview; Main only honors it against its own attach observations
 * (webview-security) and derives the host window id from the RPC context —
 * the renderer never names the host.
 */
export interface GenUiCardRegisterRequest {
  sessionId: string
  cardId: string
  guestWebContentsId: number
}

export interface GenUiCardRegisterResult {
  ok: boolean
  error?: string
}

export interface GenUiCardUnregisterRequest {
  sessionId: string
  cardId: string
}

export interface GenUiCardUnregisterResult {
  ok: boolean
  /** Set when a card exists but belongs to a different window. */
  error?: string
}

/**
 * POO-104 publish chain, packaging leg. The renderer names ONLY ids — Main
 * derives the app directory from the calling window's workspace mapping
 * (never from the request), packages the bundle into the upload ZIP, and
 * returns the payload once. The renderer then submits it through the existing
 * admin.PUBLISH_CREATOR_APP chain; the payload crosses this channel in the
 * Main→renderer direction only.
 */
export interface GenUiAppPublishPackageRequest {
  sessionId: string
  appId: string
  /** Display name for the artifact (audit + suggested artifact name). */
  title: string
}

export interface GenUiAppPublishPackageResult {
  ok: boolean
  error?: string
  /** POO-205: the packaged ZIP landed in a Main-owned temp file — the bundle
   * bytes never transit the renderer. Hand this path to myapps:create. */
  bundleTempPath?: string
  /** The analyzed static entry for the admin publish chain. */
  entry?: { runtime: 'static'; path: string }
  /** sha256 over the ZIP bytes (hex) — mirrors the upload-chain checksum. */
  checksum?: string
  sizeBytes?: number
  fileCount?: number
  /** Publish policy copy (SDK bridge requirement, catalog read-only note). */
  policyNotice?: string
}

export interface AdminRpcErrorPayload {
  errorCode?: string
  message?: string
  status?: number
  retryAfter?: number
  /** POO-223: server correlation id of the failed request (same id as the diagnostic log line). */
  requestId?: string
  validationIssues?: SkillValidationIssue[]
}

export type SessionLogoutResult =
  | { success: true }
  | ({ success: false } & AdminRpcErrorPayload)

export type AdminLoginResult =
  | { success: true; user: AdminUser }
  | ({ success: false } & AdminRpcErrorPayload)

export interface AdminAuthConfigResult extends AdminRpcErrorPayload {
  phoneAuthEnabled: boolean
  /** POO-338: whether the deployment offers the desktop browser-login flow. */
  browserLoginEnabled: boolean
}

/**
 * POO-338: the desktop browser-login flow. The renderer holds BOTH secrets for
 * the flow's TTL; the authorize URL goes to the OS browser via the existing
 * shell.openExternal channel, and only POLL consumes the flow — presenting
 * both secrets mints the session exactly once.
 */
export interface AdminDesktopLoginFlow {
  flowId: string
  pollToken: string
  authorizeUrl: string
  pollIntervalMs: number
  expiresAt: string
}

export type AdminDesktopLoginInitResult =
  | ({ success: true } & AdminDesktopLoginFlow)
  | ({ success: false } & AdminRpcErrorPayload)

export type AdminDesktopLoginPollResult =
  | { success: true; status: 'pending' | 'denied' | 'expired' }
  | { success: true; status: 'ready'; user: AdminUser }
  | ({ success: false } & AdminRpcErrorPayload)

export type AdminPhoneAuthChallengeConfigResult =
  | {
      success: true
      type: 'browser_redirect'
      issuerUrl: string
    }
  | ({ success: false } & AdminRpcErrorPayload)

/**
 * POO-300: main↔preload channels for the Finder reveal / open-with-default
 * shell capabilities. Shared so the main handler and the preload controller
 * cannot drift. Why they exist: see src/main/shell-bridge.ts
 * (electron/electron#38540).
 *
 * POO-422 (rule 03): the constants live in the zod-free leaf
 * `./shell-channels.ts` (the preload imports them there — importing them
 * through THIS module would re-export the protocol schema chain too);
 * re-exported here so every existing import path keeps working with the same
 * values and the same module instance.
 */
export { SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, SHELL_OPEN_PATH_CHANNEL } from './shell-channels'

export type AdminSendPhoneAuthCodeResult =
  | {
      success: true
      accepted: boolean
      expiresIn: number
      resendAfter: number
    }
  | ({ success: false } & AdminRpcErrorPayload)

export type AdminVerifyPhoneAuthCodeResult =
  | { success: true; user: AdminUser; isNewUser: boolean }
  | ({ success: false } & AdminRpcErrorPayload)

export type AdminSetPasswordResult =
  | { success: true }
  | ({ success: false } & AdminRpcErrorPayload)

export type AdminValidateResult =
  | { loggedIn: true; user: AdminUser; configVersion: string | null; offline?: boolean }
  | ({ loggedIn: false } & AdminRpcErrorPayload)

export interface AdminStatusResult {
  adminUrl?: string
  loggedIn: boolean
  userId: string | null
  username: string | null
  displayName: string | null
  /** POO-487: account avatar URL (null = initials block). */
  avatarUrl: string | null
}

/** POO-487: shared failure envelope of the self-identity RPC wrappers. */
export type MeProfileRpcResult<T extends object> =
  | ({ success: true } & T)
  | { success: false; errorCode: string; message: string }

export type AdminSyncConnectionsResult =
  | { success: true; configVersion: string; connectionCount: number; defaultConnection: string | null }
  | ({ success: false } & AdminRpcErrorPayload)

/**
 * POO-415: result of the renderer-triggered compute-selection prefetch (the
 * project landing page warming the scoped cache). The main side never throws
 * and never ends a session for it — `reason` carries the outcome instead.
 * Mirrored by the handler-internal type in server-core rpc/admin.ts.
 */
export type AdminPrefetchComputeSelectionResult = { prefetched: boolean; reason?: 'no-scope' | 'unavailable' | 'token-expired' | 'failed' }

export type OrganizationRpcResult<T extends object> =
  | ({ success: true } & T)
  | ({ success: false } & AdminRpcErrorPayload)

/**
 * Manual billing refresh (POO-177 QUOTA-01). The comparison input is
 * validated server-side against the trusted scope; the snapshot payload is
 * the wire DTO parsed by AdminClient, echoed here for the renderer latch.
 */
export type AdminRefreshBillingRpcResult = OrganizationRpcResult<{
  accountId: string
  productSpaceId: string
  sessionId: string
  connectionSlug: string
  snapshot: SelfBillingAvailabilityResponse
}>

/**
 * Member circle RPC result (POO-70 C1). errorCode uses the member-circle
 * contract vocabulary: validation_error / unauthorized / forbidden /
 * not_found / conflict / rate_limited / service_unavailable / timeout /
 * network_error / invalid_response / unknown, plus the trusted-gate codes
 * session_changed (stale identity/space — refetch) and session_unavailable
 * (trusted session not settled yet).
 */
export type MemberCircleRpcResult<T extends object> =
  | ({ success: true } & T)
  | ({ success: false } & AdminRpcErrorPayload)

export interface TerminalIntegrationStatus {
  supported: boolean
  installed: boolean
  pathReady: boolean
  needsRepair: boolean
  statusCode:
    | 'managed_by_installer'
    | 'profile_conflict'
    | 'launcher_conflict'
    | 'command_conflict'
    | 'ready'
    | 'repair_required'
    | 'not_installed'
  statusParams?: { path?: string }
  conflict?: {
    code: 'profile_conflict' | 'launcher_conflict' | 'command_conflict'
    path: string
  }
  launcherPath: string
  launcherTarget?: string
  profilePath?: string
  managedProfiles?: string[]
  shellCheck?: {
    status: 'ok' | 'timeout' | 'failed'
    timeoutMs: number
    outputTruncated?: boolean
  }
}

export type TerminalIntegrationOperation = 'status' | 'install' | 'uninstall'

export type TerminalIntegrationErrorCode =
  | 'unsupported_platform'
  | 'profile_malformed'
  | 'status_failed'
  | 'install_failed'
  | 'uninstall_failed'
  | 'ipc_failed'

export interface TerminalIntegrationErrorPayload {
  errorCode: TerminalIntegrationErrorCode
  errorParams?: {
    path?: string
    operation?: TerminalIntegrationOperation
  }
}

export type TerminalIntegrationResult =
  | { success: true; status: TerminalIntegrationStatus }
  | ({ success: false } & TerminalIntegrationErrorPayload)

/**
 * POO-259: resolution of the payment center tab's entry point. `direct` means
 * the payment partition still holds a live `organization_session` cookie and
 * the renderer may load `url` (the admin origin's /pay page) immediately;
 * `handoff` means the session is gone/expired and the renderer must run the
 * existing `adminPaymentHandoff()` flow. Main derives the scope itself from
 * its trusted state — the renderer never names a partition or cookie.
 */
export type PaymentCenterEntryResolution =
  | { mode: 'direct'; url: string }
  | { mode: 'handoff' }

export interface ElectronAPI {
  // Session management
  getSessions(): Promise<Session[]>
  getUnreadSummary(): Promise<UnreadSummary>
  /** POO-205 C9 (R12): `options.projectId` narrows the sweep to one
   * project's sessions (the mark-all-read inside a project tab); omitted
   * keeps the workspace-wide behavior. */
  markAllSessionsRead(workspaceId: string, options?: { projectId?: string }): Promise<void>
  /** POO-467: the bell panel aggregate (needs / fresh / seen / running). */
  getNotificationCenter(): Promise<NotificationCenterSnapshot>
  /** POO-467: mark sessions seen — panel eye rule / row click / 全部已读. */
  markNotificationsSeen(sessionIds: string[]): Promise<MarkNotificationsSeenResult>
  getSessionMessages(sessionId: string): Promise<Session | null>
  createSession(workspaceId: string, options?: CreateSessionOptions): Promise<Session>
  /**
   * POO-438: ask the server to pre-spawn ONE managed-desktop assistant
   * subprocess so the first send of a new conversation can adopt it.
   * Fire-and-forget: no payload, no result data, every failure swallowed
   * server-side (the caller still `.catch`es for robustness).
   */
  prewarmAgent(): Promise<void>
  /**
   * Dedicated, trusted creation path for the Edit Popover session. The server
   * stamps the 'edit-popover' origin + owner identity here — the generic
   * createSession can never grant that origin.
   */
  createEditPopoverSession(
    workspaceId: string,
    options: import('@polo-ai/shared/protocol').CreateEditPopoverSessionOptions,
  ): Promise<Session>
  deleteSession(sessionId: string): Promise<void>
  sendMessage(sessionId: string, message: string, attachments?: FileAttachment[], storedAttachments?: StoredAttachmentType[], options?: SendMessageOptions): Promise<void>
  cancelProcessing(sessionId: string, silent?: boolean): Promise<void>
  /**
   * POO-265 U3a (M5): renderer entry for the agent browser-control authority —
   * take over / stop / hand back (`'none'`). Same `sessions:browserControl`
   * RPC the desktop main process calls (REMOTE_ELIGIBLE like CANCEL — runs on
   * the server that owns the session); returns the effective mode.
   */
  setBrowserControl(sessionId: string, mode: import('@polo-ai/shared/agent/browser-tools').AgentBrowserControlMode): Promise<{ mode: import('@polo-ai/shared/agent/browser-tools').AgentBrowserControlMode }>
  killShell(sessionId: string, shellId: string): Promise<{ success: boolean; error?: string }>
  getTaskOutput(taskId: string): Promise<string | null>
  respondToPermission(sessionId: string, requestId: string, allowed: boolean, alwaysAllow: boolean, options?: PermissionResponseOptions): Promise<boolean>
  respondToCredential(sessionId: string, requestId: string, response: CredentialResponse): Promise<boolean>
  respondToQuestion(sessionId: string, resolution: import('@polo-ai/shared/protocol').QuestionResolution): Promise<import('@polo-ai/shared/protocol').QuestionResolutionResult>
  /**
   * Locate the Edit Popover session that still owns an active pending
   * question for the given workspace + popover owner (hidden session, not
   * reachable via the session list). Exact match only; returns null when no
   * scoped popover session is waiting for an answer.
   */
  getEditPopoverPendingQuestion(workspaceId: string, popoverOwner: string): Promise<{ sessionId: string; request: import('@polo-ai/shared/protocol').QuestionRequest } | null>

  // Consolidated session command handler
  sessionCommand(sessionId: string, command: SessionCommand): Promise<void | ShareResult | RefreshTitleResult | { count: number } | { ok: boolean; flushed?: boolean; error?: string }>

  // Server info (REMOTE_ELIGIBLE — returns data from whichever server owns the workspace)
  getServerHomeDir(): Promise<string>

  // Server mode configuration
  getServerConfig(): Promise<import('@polo-ai/shared/config/server-config').ServerConfig>
  setServerConfig(config: import('@polo-ai/shared/config/server-config').ServerConfig): Promise<void>
  getServerStatus(): Promise<import('@polo-ai/shared/config/server-config').ServerStatus>

  // App lifecycle
  relaunchApp(): Promise<void>
  /**
   * U1 (product-closure 2026-10-27): structured removal outcome — `removed`
   * is false when the entry was already gone (another window); a config
   * removal whose data-directory cleanup failed reports `dataCleanupFailure`
   * instead of reading as a full success.
   */
  removeWorkspace(workspaceId: string): Promise<import('@polo-ai/shared/config').RemoveWorkspaceOutcome>
  getTerminalIntegrationStatus(): Promise<TerminalIntegrationResult>
  installTerminalIntegration(): Promise<TerminalIntegrationResult>
  uninstallTerminalIntegration(): Promise<TerminalIntegrationResult>
  invokeOnServer(url: string, token: string, channel: string, ...args: any[]): Promise<any>

  // Remote session transfer (main-process orchestrated, supports chunked upload)
  transferSessionToWorkspace(sessionId: string, targetWorkspaceId: string, sessionIndex?: number, sessionCount?: number): Promise<{ sessionId: string }>
  onTransferProgress(callback: (progress: { sessionIndex: number; sessionCount: number; chunkSent: number; chunkTotal: number }) => void): () => void

  // Session export/import (cross-workspace transfer)
  exportSession(sessionId: string): Promise<unknown>
  /** Export a session bundle to a user-chosen JSON file (OS save dialog, main-process orchestrated).
   *  Resolves to the written file path, or null when the user cancelled the save dialog. */
  exportSessionToFile(sessionId: string): Promise<string | null>
  importSession(targetWorkspaceId: string, bundle: unknown, mode: 'move' | 'fork'): Promise<{ sessionId: string; warnings?: string[] }>
  exportRemoteSessionTransfer(sessionId: string): Promise<RemoteSessionTransferPayload>
  importRemoteSessionTransfer(targetWorkspaceId: string, payload: RemoteSessionTransferPayload): Promise<ImportRemoteSessionTransferResult>

  // Pending plan execution (for reload recovery)
  getPendingPlanExecution(sessionId: string): Promise<{ planPath: string; draftInputSnapshot?: string; awaitingCompaction: boolean; executionDispatched: boolean } | null>
  // Permission mode reconciliation
  getSessionPermissionModeState(sessionId: string): Promise<PermissionModeState | null>
  // POO-134: read-only Goal projection hydration (null when no Goal state)
  getGoalProjection(sessionId: string): Promise<GoalProjection | null>
  // POO-481 U6: read-only task-list (plan) projection hydration (null when no
  // list state) — mirrors the goal projection pull.
  getPlanProjection(sessionId: string): Promise<PlanProjection | null>

  // Workspace management
  getWorkspaces(): Promise<Workspace[]>
  createWorkspace(folderPath: string, name: string, remoteServer?: { url: string; token: string; remoteWorkspaceId: string }): Promise<Workspace>
  checkWorkspaceSlug(slug: string): Promise<{ exists: boolean; path: string }>
  updateWorkspaceRemoteServer(workspaceId: string, remoteServer: { url: string; token: string; remoteWorkspaceId: string }): Promise<{ success: boolean }>

  // Server-level workspace operations (for thin client / remote workspace discovery)
  getServerWorkspaces(): Promise<WorkspaceInfo[]>
  createServerWorkspace(name: string): Promise<WorkspaceInfo>

  testRemoteConnection(url: string, token: string): Promise<{
    ok: boolean
    error?: string
    needsWorkspace?: boolean
    remoteWorkspaces?: Array<{ id: string; name: string }>
    remoteWorkspaceId?: string   // auto-set when exactly one workspace
    remoteWorkspaceName?: string // auto-set when exactly one workspace
    serverVersion?: string       // server app version from handshake
  }>

  // Window management
  getWindowWorkspace(): Promise<string | null>
  getWindowLaunchContext(): Promise<import('@polo-ai/shared/protocol').WorkbenchWindowContext | null>
  reportWorkbenchReady(context: import('@polo-ai/shared/protocol').WorkbenchWindowContext | null): Promise<boolean>
  getWindowMode(): Promise<string | null>
  openWorkspace(workspaceId: string): Promise<void>
  openSessionInNewWindow(workspaceId: string, sessionId: string): Promise<void>
  switchWorkspace(workspaceId: string): Promise<void>
  closeWindow(): Promise<void>
  confirmCloseWindow(): Promise<void>
  /** Cancel a pending close request (renderer handled it by closing a modal/panel). */
  cancelCloseWindow(): Promise<void>
  /** Listen for close requests and receive source metadata. Returns cleanup function. */
  onCloseRequested(callback: (request: WindowCloseRequest) => void): () => void
  /** Show/hide macOS traffic light buttons (for fullscreen overlays) */
  setTrafficLightsVisible(visible: boolean): Promise<void>

  // Event listeners
  onSessionEvent(callback: (event: SessionEvent) => void): () => void
  onUnreadSummaryChanged(callback: (summary: UnreadSummary) => void): () => void
  /** POO-467: bell aggregate push (badge + panel data, main-process authoritative). */
  onNotificationCenterChanged(callback: (snapshot: NotificationCenterSnapshot) => void): () => void

  // File operations
  readFile(path: string): Promise<string>
  /** Read a file as binary data (Uint8Array) */
  readFileBinary(path: string): Promise<Uint8Array>
  /** Read a file as a data URL (data:{mime};base64,...) for binary preview (images, PDFs) */
  readFileDataUrl(path: string): Promise<string>
  /** Read an image file as a size-bounded preview data URL for lightweight thumbnail rendering. */
  readFilePreviewDataUrl(path: string, maxSize?: number): Promise<string>
  /** POO-304 (D8): the Office preview's TEXT VERSION — extract the document's
   * text through the client's bounded markitdown-js converter. Statuses map
   * onto the fallback chain; a raw converter error never crosses the wire. */
  extractDocumentText(path: string): Promise<import('@polo-ai/shared/utils').ExtractDocumentTextResult>
  /** POO-450 (U2): the file editor's write pipeline — the renderer's single
   * write entry. Structured result unions; expected refusals never throw. */
  fileWriteText(input: import('@polo-ai/shared/protocol').FileWriteTextInput): Promise<import('@polo-ai/shared/protocol').FileWriteTextResult>
  /** POO-450 (U2): describe / read / applyEdits / history / writeGrant / changeSets / syncPending. */
  fileEdit(request: import('@polo-ai/shared/protocol').FileEditRequest): Promise<import('@polo-ai/shared/protocol').FileEditResponse>
  /** POO-449 (U10): convert a legacy Office document (.doc/.xls/.ppt) to its
   * modern format so the viewers can open it. The renderer supplies the
   * LOCAL source path ONLY — the output file's name and directory are
   * decided trusted-side (the app's data dir), and the source file is never
   * modified. Closed status set; a raw converter error never crosses. */
  convertLegacyOffice(path: string): Promise<import('@polo-ai/shared/utils').ConvertLegacyOfficeResult>
  openFileDialog(options?: { scope?: 'avatar-image' }): Promise<string[]>
  readFileAttachment(path: string): Promise<FileAttachment | null>
  /** Re-read a user-attached file by absolute path (bypasses workspace-dir validation).
   *  Used only by draft hydration for paths the user explicitly picked via OS dialog / drag. */
  readUserAttachment(path: string): Promise<FileAttachment | null>
  storeAttachment(sessionId: string, attachment: FileAttachment): Promise<import('../../../../packages/core/src/types/index.ts').StoredAttachment>
  /** POO-330 (D1): describe a local file/folder POSITION for the path-flow gate —
   *  metadata only, thumbnails for images only; content never crosses. */
  describeAttachment(input: import('@polo-ai/shared/protocol').DescribeAttachmentRequest): Promise<import('@polo-ai/shared/protocol').DescribeAttachmentResult>
  /** POO-330 (D1): stream-copy a LOCAL regular file into the session attachment dir
   *  on the server side (renderer never reads the bytes). Returns the stored
   *  metadata plus `originalPath` (pre-resize image copy) and `contentSha256`. */
  storeAttachmentByPath(sessionId: string, input: import('@polo-ai/shared/protocol').StoreAttachmentByPathInput): Promise<import('../../../../packages/core/src/types/index.ts').StoredAttachment>
  generateThumbnail(base64: string, mimeType: string): Promise<string | null>
  /** Returns the absolute filesystem path for a File (only works for file-picker / OS-drag Files). */
  getFilePath(file: File): string | null

  // POO-332: chat-side transfer controls (upload_project_files jobs) —
  // accept-and-return (`started`/`not_found`/`not_running`); the job table
  // lives in the local server process.
  chatTransferCancel(input: import('@polo-ai/shared/protocol').ChatTransferControlInput): Promise<import('@polo-ai/shared/protocol').ChatTransferControlResult>
  chatTransferRetry(input: import('@polo-ai/shared/protocol').ChatTransferControlInput): Promise<import('@polo-ai/shared/protocol').ChatTransferControlResult>

  // Filesystem search (for @ mention file selection)
  searchFiles(basePath: string, query: string): Promise<FileSearchResult[]>

  // Server filesystem browsing (remote mode)
  listServerDirectory(dirPath: string): Promise<DirectoryListingResult>
  // Debug: send renderer logs to main process log file
  debugLog(...args: unknown[]): void

  // Theme
  getSystemTheme(): Promise<boolean>
  onSystemThemeChange(callback: (isDark: boolean) => void): () => void

  // System
  getVersions(): { node: string; chrome: string; electron: string }
  /** Returns the renderer host environment without going through RPC. */
  getRuntimeEnvironment(): 'electron' | 'web'
  getHomeDir(): Promise<string>
  isDebugMode(): Promise<boolean>

  // Transport connection status (preload-local, not RPC channels)
  getTransportConnectionState(): Promise<TransportConnectionState>
  onTransportConnectionStateChanged(callback: (state: TransportConnectionState) => void): () => void
  reconnectTransport(): Promise<void>

  /** Fired after a WebSocket reconnect. isStale=true means buffer was evicted — full refresh needed. */
  onReconnected(callback: (isStale: boolean) => void): () => void

  /** Check whether the server registered a handler for a given RPC channel. */
  isChannelAvailable(channel: string): boolean

  // Auto-update
  checkForUpdates(): Promise<UpdateInfo>
  getUpdateInfo(): Promise<UpdateInfo>
  installUpdate(): Promise<void>
  dismissUpdate(version: string): Promise<void>
  getDismissedUpdateVersion(): Promise<string | null>
  onUpdateAvailable(callback: (info: UpdateInfo) => void): () => void
  onUpdateDownloadProgress(callback: (progress: number) => void): () => void
  // POO-391 U6:「自动更新」toggle + manual download when it is off
  getAutoUpdateEnabled(): Promise<boolean>
  setAutoUpdateEnabled(enabled: boolean): Promise<void>
  downloadUpdate(): Promise<UpdateInfo>

  // Release notes
  getReleaseNotes(): Promise<string>
  getLatestReleaseVersion(): Promise<string | undefined>

  // System warnings (startup checks)
  getSystemWarnings(): Promise<{ vcredistMissing: boolean; downloadUrl?: string }>

  // Shell operations
  /**
   * POO-433 (BUG-002): `options.origin` declares WHO assembled the URL.
   * `'internal'` is only for URLs the app itself built (the EditPopover
   * `mode=allow-all` new-session, the sidebar new-window new-session, the
   * playground sample prompt) — it tells `handleDeepLink` to skip the
   * protocol-source permission clamp. Every other call — externally given
   * URLs passed through (markdown links, webview fallbacks, OAuth, share
   * links) — omits the option and is treated as external: `mode=allow-all`
   * / `execute` on new-session/set-mode is downgraded to `ask`.
   */
  openUrl(url: string, options?: { origin?: 'internal' }): Promise<void>
  openFile(path: string): Promise<void>
  showInFolder(path: string): Promise<void>

  /**
   * product-closure U12: logout teardown — destroy every browser pane
   * instance and clear the shared `persist:browser-pane` partition's storage
   * data (cookies, localStorage). Resolves once both steps finished; only
   * ever invoked from the explicit logout flow.
   */
  browserPaneDestroyAll(): Promise<void>

  // Menu event listeners
  onMenuNewChat(callback: () => void): () => void
  /** POO-392 U4: the native menu's Close Tab leaf (mac; ⌘W stays renderer-owned). */
  onMenuCloseTab(callback: () => void): () => void
  onMenuOpenSettings(callback: () => void): () => void
  onMenuKeyboardShortcuts(callback: () => void): () => void
  /** POO-117 P117-07: a main-process-initiated new-window request (native menu / webview shortcut) failed. */
  onMenuNewWindowFailed(callback: (reason: NewWindowFailureReason) => void): () => void
  onMenuToggleSessionList(callback: () => void): () => void
  onMenuToggleSidebar(callback: () => void): () => void

  // Deep link navigation listener (for external poloai:// URLs)
  onDeepLinkNavigate(callback: (nav: DeepLinkNavigation) => void): () => void
  sendDeepLinkActionResult(result: DeepLinkActionResult): void

  // Tab browser app launcher configuration
  getTabBrowserApps(): Promise<AppDefinition[]>
  saveTabBrowserApps(apps: AppDefinition[]): Promise<void>

  // Sub-agents settings (POO-612 C5a): the device-level user store
  // (~/.polo-ai/user-sub-agents.json) and the effective official roster —
  // readable in logged-out windows, no scope derivation Main-side. Draft
  // failures ride the ok:false issues[] result; coded errors: see the
  // module comment at the top of sub-agent-types (member docs in
  // @polo-ai/shared/protocol/sub-agent-codes).
  subAgentsList(): Promise<SubAgentListResult>
  subAgentsSave(request: SubAgentSaveRequest): Promise<SubAgentSaveResult>
  subAgentsSetEnabled(request: SubAgentSetEnabledRequest): Promise<SubAgentSaveResult>
  subAgentsDelete(request: SubAgentDeleteRequest): Promise<SubAgentDeleteResult>

  // Payment center embedded tab (POO-259): Main resolves the entry from the
  // account+space-scoped payment partition's session cookie (see
  // PaymentCenterEntryResolution), and mirrors the renderer theme into the
  // `polo_theme` cookie the page reads.
  paymentCenterResolveEntry(): Promise<PaymentCenterEntryResolution>
  paymentCenterSetTheme(theme: 'dark' | 'light'): Promise<void>

  // Connector market (POO-486 U0): the scope is derived Main-side from
  // trusted state on every call (the renderer never names it). GET returns
  // the CURRENT account+space's non-idle instances; CONNECT/DISCONNECT flip
  // local instance state; every transition re-pushes `connectors:changed`
  // with the full scope list (a failed connect additionally carries
  // `lastConnectFailure` for the one explanatory toast).
  connectorsGet(): Promise<import('@polo-ai/shared/connectors').ConnectionInstance[]>
  /** POO-578 U6: connects are credential-free — wecom ALWAYS rides the QR pairing flow. */
  connectorsConnect(connectorId: import('@polo-ai/shared/connectors').ConnectorId): Promise<import('@polo-ai/shared/connectors').ConnectionInstance | null>
  /** POO-635/636: the row id widened to AnyConnectorId — tool seats ride the same disconnect. */
  connectorsDisconnect(connectorId: import('@polo-ai/shared/connectors').AnyConnectorId): Promise<void>
  /**
   * POO-512/513 U6 (the real channel lands here): the ONE-TIME claim code
   * of a connected-but-unclaimed messaging connector in the current scope —
   * { code, expiresAt } or null when unavailable/claimed/rate-limited.
   * 10-minute TTL, one-shot; the card re-requests on expiry.
   */
  connectorsClaimCode(connectorId: import('@polo-ai/shared/connectors').ConnectorId): Promise<{ code: string; expiresAt: string } | null>
  onConnectorsChanged(callback: (update: import('@polo-ai/shared/connectors').ConnectorInstancesChanged) => void): () => void

  // 应用连接 (tool connectors, POO-635 card B) — the credential wizard's RPC
  // family. CONNECT_TOOL carries the seat id + its wizard field values and
  // resolves to the settled ConnectionInstance (or a failure push on the
  // CHANGED channel). START_TOOL_OAUTH resolves when the authorization
  // completed and validation may run (评审修订 8); a user cancel / chain
  // failure rejects. All are LOCAL_ONLY like the rest of the connectors.
  // POO-637 评审修复 (P3-6): the three signatures narrow string →
  // ToolConnectorId — the wizard can only address DECLARED tool seats, and
  // the renderer typecheck now proves it.
  connectorsConnectTool(request: { connectorId: import('@polo-ai/shared/connectors').ToolConnectorId; fields?: Record<string, string> }): Promise<import('@polo-ai/shared/connectors').ConnectionInstance | null>
  connectorsStartToolOAuth(connectorId: import('@polo-ai/shared/connectors').ToolConnectorId): Promise<void>
  connectorsCancelToolOAuth(connectorId: import('@polo-ai/shared/connectors').ToolConnectorId): Promise<void>

  // POO-576/579 (review 2): a broken workspace config was recovered — the
  // renderer PULLS the parked notice once per window mount. One-shot: the
  // first taker gets it, later ones get null.
  takeWorkspacesRecoveryNotice(): Promise<import('@polo-ai/shared/protocol').WorkspacesRecoveryNotice | null>

  // Generative UI canvas apps — append a pin record to the session's audit log.
  // Main derives the session directory itself and validates the bundle path.
  appendGenUiAudit(request: GenUiAppPinAuditRequest): Promise<GenUiAppPinAuditResult>

  // Generative UI canvas cards (POO-103) — register/unregister a mounted
  // canvas webview with the Main-owned UiCardRegistry. Main verifies the
  // claimed guest against its own attach observations.
  registerGenUiCard(request: GenUiCardRegisterRequest): Promise<GenUiCardRegisterResult>
  unregisterGenUiCard(request: GenUiCardUnregisterRequest): Promise<GenUiCardUnregisterResult>

  // Generative UI canvas app publish chain (POO-104) — package the
  // session-local bundle into the upload payload behind Main's trust anchors.
  packageGenUiAppArtifact(request: GenUiAppPublishPackageRequest): Promise<GenUiAppPublishPackageResult>

  // Local App Bundle installation and runtime
  localApps: {
    getHostInfo(): Promise<{
      platform: 'darwin' | 'win32' | 'linux'
      arch: 'arm64' | 'x64'
    }>
    install(request: LocalAppCatalogInstallRequest): Promise<LocalAppInstalledApp>
    installProductSpaceBundle(request: ProductSpaceBundleInstallRequest): Promise<LocalAppInstalledApp | LocalAppAdmissionFailure>
    getProductSpaceInstallStates(apps: ProductSpaceAppIdentity[]): Promise<ProductSpaceAppInstallState[]>
    getProductSpaceWithdrawnInstallStates(apps: ProductSpaceAppIdentity[]): Promise<ProductSpaceAppInstallState[]>
    uninstallProductSpaceBundle(
      app: ProductSpaceAppIdentity,
      options?: LocalAppUninstallOptions,
    ): Promise<void>
    cancelInstall(app: CatalogLocalAppScope): Promise<boolean>
    start(request: CatalogLocalAppScope): Promise<LocalAppStartResult | LocalAppAdmissionFailure>
    start(request: LocalAppLifecycleRequest): Promise<LocalAppStartResult | ProductSpaceAppRuntimeStartResult | LocalAppAdmissionFailure>
    stop(app: CatalogLocalAppScope): Promise<LocalAppRuntimeStatus>
    stop(request: LocalAppLifecycleRequest): Promise<LocalAppRuntimeStatus>
    restart(app: CatalogLocalAppScope): Promise<LocalAppStartResult>
    restart(request: LocalAppLifecycleRequest): Promise<LocalAppStartResult | ProductSpaceAppRuntimeStartResult | LocalAppAdmissionFailure>
    uninstall(app: CatalogLocalAppScope, options?: LocalAppUninstallOptions): Promise<void>
    setAvailableRelease(
      app: CatalogLocalAppScope,
      release: LocalAppAvailableRelease | null,
    ): Promise<LocalAppRuntimeStatus>
    getInstalledApps(
      scope: CatalogLocalAppScope,
    ): Promise<Array<LocalAppInstalledApp | LocalAppRestrictedInstalledApp>>
    getRuntimeStatus(app: CatalogLocalAppScope): Promise<LocalAppRuntimeStatus>
    getRuntimeStatuses(request: LocalAppBatchStatusRequest): Promise<LocalAppRuntimeStatus[]>
    resolveRemoteUrl(scope: CatalogLocalAppScope): Promise<LocalAppRemoteUrlResult>
    getLogs(app: CatalogLocalAppScope, options?: LocalAppLogsOptions): Promise<string>
  }

  // Auth
  showLogoutConfirmation(): Promise<boolean>
  showDeleteSessionConfirmation(name: string): Promise<boolean>
  logout(): Promise<SessionLogoutResult>

  // Admin auth
  adminLogin(identifier: string, password: string): Promise<AdminLoginResult>
  adminGetAuthConfig(): Promise<AdminAuthConfigResult>
  /** POO-338: mint one browser-login flow (no session involved). POO-401 adds the optional UI language. */
  adminDesktopLoginInit(input?: AdminDesktopLoginInitInput): Promise<AdminDesktopLoginInitResult>
  /** POO-338: present both secrets; `ready` completes the login exactly once. */
  adminDesktopLoginPoll(flowId: string, pollToken: string): Promise<AdminDesktopLoginPollResult>
  adminGetPhoneAuthChallengeConfig(): Promise<AdminPhoneAuthChallengeConfigResult>
  adminSendPhoneAuthCode(phone: string, challengeToken: string): Promise<AdminSendPhoneAuthCodeResult>
  adminVerifyPhoneAuthCode(phone: string, code: string): Promise<AdminVerifyPhoneAuthCodeResult>
  adminSetPassword(password: string): Promise<AdminSetPasswordResult>
  adminValidate(): Promise<AdminValidateResult>
  /** POO-415: warm the scoped compute-selection cache; every failure is swallowed main-side. */
  adminPrefetchComputeSelection(): Promise<AdminPrefetchComputeSelectionResult>
  adminLogout(): Promise<SessionLogoutResult>
  adminGetStatus(): Promise<AdminStatusResult>
  adminPaymentHandoff(): Promise<{ success: true; url: string; accountId: string; productSpaceId: string } | { success: false; errorCode: string; message: string }>
  /** POO-326: admin-entries display gates for the three embedded consoles. */
  adminListEntries(): Promise<
    | ({ success: true } & AdminEntries)
    | { success: false; errorCode: string; message: string }
  >
  /** POO-326: single-use console handoff ticket bound to the trusted session. */
  adminConsoleHandoff(input: AdminConsoleHandoffRpcInput): Promise<
    | { success: true; url: string; accountId: string; target: ConsoleHandoffTarget }
    | { success: false; errorCode: string; message: string }
  >
  adminRefreshBilling(input: AdminRefreshBillingRpcInput): Promise<AdminRefreshBillingRpcResult>
  adminSyncConnections(): Promise<AdminSyncConnectionsResult>
  adminSyncAppCatalog(
    organizationId: string,
    options?: { force?: boolean },
  ): Promise<AppCatalogSyncResult>
  // POO-487: self identity — the subject is always the trusted Admin session;
  // every edit returns the fresh profile projection.
  adminGetMyProfile(): Promise<MeProfileRpcResult<{ profile: MeProfile }>>
  adminUpdateMyProfile(displayName: string): Promise<MeProfileRpcResult<{ profile: MeProfile }>>
  adminUploadMyAvatar(bytes: Uint8Array, mime: 'image/jpeg' | 'image/png' | 'image/webp'): Promise<MeProfileRpcResult<{ avatarUrl: string | null }>>
  /** POO-487: fetch avatar BYTES for a path-style avatarUrl (session bearer);
   * the renderer turns them into a local object URL — never a direct <img src>. */
  adminFetchAvatarImage(path: string): Promise<MeProfileRpcResult<{ bytes: Uint8Array; mime: string | null }>>
  adminDeleteMyAvatar(): Promise<MeProfileRpcResult<{ avatarUrl: string | null }>>
  adminUpdateMyEnterpriseMembershipName(enterpriseId: string, name: string): Promise<MeProfileRpcResult<{ profile: MeProfile }>>
  creatorAppPublish(input: {
    organizationId: string
    name: string
    visibility: 'all_members'
    mode: 'website' | 'upload'
    websiteUrl?: string
    /** Authenticated local RPC payload, never sent in a URL. */
    payloadBase64?: string
    selectedEntry?: { runtime: 'static' | 'python' | 'js'; path: string }
  }): Promise<OrganizationRpcResult<
    | { publication: { appId: string; releaseId: string; version: string; status: 'published'; checksum?: string; sizeBytes?: number } }
    | { status: 'needs_entry_selection'; candidates: Array<{ runtime: 'static' | 'python' | 'js'; path: string }> }
  >>
  onAdminReauthRequired(callback: (result: AdminValidateResult) => void): () => void
  organizationList(): Promise<OrganizationRpcResult<{ organizations: OrganizationSummary[] }>>
  organizationCreate(input: CreateOrganizationInput): Promise<OrganizationRpcResult<CreateOrganizationResponse>>
  organizationPreviewJoin(token: string): Promise<OrganizationRpcResult<OrganizationJoinPreview>>
  organizationAcceptJoin(token: string): Promise<OrganizationRpcResult<AcceptOrganizationJoinResponse>>
  organizationListMembers(organizationId: string): Promise<OrganizationRpcResult<{ members: OrganizationMember[] }>>
  organizationListInvitations(organizationId: string): Promise<OrganizationRpcResult<{ invitations: OrganizationInvitation[] }>>
  organizationCreateInvitation(
    organizationId: string,
    input: CreateOrganizationInvitationInput,
  ): Promise<OrganizationRpcResult<CreateOrganizationInvitationResponse>>
  organizationCancelInvitation(
    organizationId: string,
    invitationId: string,
  ): Promise<OrganizationRpcResult<{ invitation: Pick<OrganizationInvitation, 'id' | 'status' | 'cancelledAt'> }>>
  organizationCreateJoinLink(
    organizationId: string,
    input: CreateOrganizationJoinLinkInput,
  ): Promise<OrganizationRpcResult<CreateOrganizationJoinLinkResponse>>
  organizationRevokeJoinLink(
    organizationId: string,
    joinLinkId: string,
  ): Promise<OrganizationRpcResult<{ joinLink: Pick<OrganizationJoinLink, 'id' | 'status' | 'revokedAt'> }>>
  organizationUpdateMember(
    organizationId: string,
    memberId: string,
    input: UpdateOrganizationMemberInput,
  ): Promise<OrganizationRpcResult<{ membership: OrganizationMembership }>>
  organizationRemoveMember(
    organizationId: string,
    memberId: string,
    reason?: string,
  ): Promise<OrganizationRpcResult<{ membership: OrganizationMembership }>>
  creatorArtifactGetCapabilities(): Promise<OrganizationRpcResult<CreatorArtifactCapability>>
  creatorArtifactList(input: {
    organizationId: string
    type?: 'web_app' | 'skill'
    includeDrafts?: boolean
    cursor?: string
  }): Promise<OrganizationRpcResult<CreatorArtifactCatalogPage>>
  creatorArtifactGet(input: {
    organizationId: string
    artifactId: string
    version?: string
    referencePath?: string
  }): Promise<OrganizationRpcResult<CreatorArtifactDetail>>
  creatorArtifactCreate(input: {
    organizationId: string
    type: 'skill'
    slug: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{ artifact: CreatorArtifact; replayed?: boolean }>>
  creatorArtifactDeleteDraft(input: {
    organizationId: string
    artifactId: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{ artifact: CreatorArtifact; replayed?: boolean }>>
  creatorArtifactCreateVersion(input: {
    organizationId: string
    artifactId: string
    version: string
    changelog?: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{
    version: CreatorArtifactVersion
    replayed?: boolean
  }>>
  creatorArtifactCreateUploadGrant(input: {
    organizationId: string
    artifactId: string
    version: string
    sizeBytes: number
    archiveChecksum: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{
    grant: CreatorSkillUploadGrant
  }>>
  creatorArtifactCompleteUpload(input: {
    organizationId: string
    artifactId: string
    version: string
    uploadGeneration: number
    sizeBytes: number
    archiveChecksum: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{
    version: CreatorArtifactVersion
    replayed?: boolean
  }>>
  creatorArtifactPublishVersion(input: {
    organizationId: string
    artifactId: string
    version: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{ version: CreatorArtifactVersion; replayed?: boolean }>>
  creatorArtifactDeleteVersionDraft(input: {
    organizationId: string
    artifactId: string
    version: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{ version: CreatorArtifactVersion; replayed?: boolean }>>
  creatorArtifactSetArchived(input: {
    organizationId: string
    artifactId: string
    archived: boolean
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{ artifact: CreatorArtifact; replayed?: boolean }>>
  creatorArtifactRevokeVersion(input: {
    organizationId: string
    artifactId: string
    version: string
    reason: string
    idempotencyKey: string
  }): Promise<OrganizationRpcResult<{ version: CreatorArtifactVersion; replayed?: boolean }>>
  creatorSkillGetDownloadGrant(input: {
    organizationId: string
    artifactId: string
    version: string
  }): Promise<OrganizationRpcResult<CreatorSkillDownloadGrant>>
  creatorSkillGetSafetyStatus(input: {
    artifactId: string
    version: string
    archiveChecksum: string
  }): Promise<OrganizationRpcResult<CreatorSkillSafetyStatus>>
  creatorSkillGetTarget(input: { workspaceId: string }): Promise<
    | {
        success: true
        workspaceId: string
        name: string
        path: string
        writable: boolean
      }
    | { success: false; errorCode: string }
  >
  creatorSkillInstall(input: CreatorSkillInstallRpcInput): Promise<CreatorSkillOperationResult>
  creatorSkillCancel(operationId: string): Promise<{ success: boolean }>
  creatorSkillUninstall(input: {
    workspaceId: string
    operationId: string
    slug: string
    forceDeleteModified?: boolean
    forceDeleteCredential?: string
  }): Promise<CreatorSkillOperationResult>
  creatorSkillListBackups(input: { workspaceId: string }): Promise<
    { success: true; backups: CreatorSkillBackup[] }
    | { success: false; errorCode: string }
  >
  creatorSkillDeleteBackups(input: {
    workspaceId: string
    backup?: {
      slug: string
      backupId: string
    }
  }): Promise<
    { success: true; deleted: number }
    | { success: false; errorCode: string }
  >
  creatorSkillUpdateSafetyStatus(input: {
    workspaceId: string
    status: CreatorSkillSafetyStatus
    checkedAt: string
  }): Promise<{ success: boolean; errorCode?: string }>
  creatorSkillIgnoreVersion(input: {
    workspaceId: string
    artifactId: string
    version: string
    archiveChecksum: string
    ignoredVersion: string
  }): Promise<{ success: boolean; errorCode?: string }>
  onCreatorSkillProgress(
    callback: (progress: CreatorSkillOperationProgress) => void,
  ): () => void

  // Member circles (POO-70 C1): trusted-session member reads/writes. The
  // Main process derives the permission subject from the Admin session —
  // resource ids only address a request. Deliberately NO purchase /
  // createOrder / grant method: the client never creates circle orders.
  memberCircles: {
    /** GET /api/me/circles — "My circles" snapshots (empty is a valid result). */
    list(): Promise<MemberCircleRpcResult<{ circles: MemberCircleSnapshot[] }>>
    /** GET /api/me/circle-memberships — memberships with payment projections. */
    listMemberships(): Promise<MemberCircleRpcResult<{ memberships: MemberMembership[] }>>
    /**
     * Authoritative renewal preview. preview.priceMinor may be null (price
     * unavailable upstream) — never substitute an amount. resolvedPurchaseUrl
     * is the raw purchaseUrl resolved against the confirmed Admin origin, or
     * null when that fails closed.
     */
    previewRenewal(membershipId: string): Promise<MemberCircleRpcResult<{
      purchaseUrl: string
      resolvedPurchaseUrl: string | null
      purchaseUrlResolutionError: 'invalid_purchase_url' | 'untrusted_purchase_url_origin' | null
      preview: MemberCircleRenewalPreview
    }>>
    /** leave_now on the caller's own membership (the only member write). */
    leave(membershipId: string): Promise<MemberCircleRpcResult<{ membership: MemberCircleLeaveMembership }>>
    /** Original order receipt; storedStatus is display history, never an entitlement. */
    getOrder(orderId: string): Promise<MemberCircleRpcResult<{ order: OriginalCircleOrder }>>
    /** Authoritative checkout/cycle read — the entitlement judgment source (G5). */
    getCheckoutResult(orderId: string): Promise<MemberCircleRpcResult<{ checkout: MemberCircleCheckoutResult }>>
    /** Circle updates list: upstream_pending (G2) until the provider lands it. */
    getUpdates(circleId: string): Promise<MemberCircleRpcResult<{ updates: MemberCircleUpstreamPendingState }>>
    /** Public profile by circleId: upstream_pending (G3) — no circleId→shareId bridge. */
    getProfile(circleId: string): Promise<MemberCircleRpcResult<{ profile: MemberCircleUpstreamPendingState }>>
    /** Support config: upstream_pending (G4) until the member-side endpoint exists. */
    getSupport(): Promise<MemberCircleRpcResult<{ support: MemberCircleSupportState }>>
  }

  // Circle web→desktop return bridge (POO-70 B1). The Main candidate store
  // holds ONE pending navigation candidate (ids only, never an authorization);
  // consumption is event-or-read exactly once via candidateId dedup. B1 does
  // not navigate routes itself — C8/C9 consume the candidate.
  circleReturn: {
    /**
     * Read the pending candidate. Delivery is gated on the trusted account
     * mirror: `unavailable` (startup not settled / account transition in
     * flight) delivers nothing and mutates nothing; a signed-out caller gets
     * `none` (an account-bound candidate is cleared — logout cleanup — while
     * a pre-login candidate is retained for delivery after login).
     */
    getPending(): Promise<CircleReturnPendingState>
    /** Consumption confirmation; clears the candidate. Idempotent. */
    ack(candidateId: string): Promise<CircleReturnAckResult>
    /** Renderer-declined navigation; clears the candidate. Idempotent. */
    cancel(candidateId: string): Promise<CircleReturnCancelResult>
  }
  /**
   * Main→renderer push of a pending circle-return candidate (P70-RETURN-BRIDGE-03).
   * Register BEFORE reading getPending (event-first), dedup by candidateId;
   * any event/read interleaving must consume exactly once.
   */
  onCircleReturnCandidate(callback: (candidate: CircleReturnCandidate) => void): () => void

  // Credential health check (startup validation)
  getCredentialHealth(): Promise<CredentialHealthStatus>
  /**
   * POO-225: back up the device's unreadable credential file (timestamped
   * sibling, original bytes) and rebuild an empty store in its place, under
   * the cross-process write lock. Local server only. `success: false` carries
   * the LOCAL_CREDENTIAL_* code and the backups kept (if any); nothing was
   * reset when `backups` is empty.
   */
  backupAndResetCredentialStore(): Promise<CredentialStoreResetResult>
  /**
   * POO-225: readability of the device's own credential file (local server
   * only, unlike getCredentialHealth which may be answered by a workspace
   * server). `unreadable` is the only state the login page offers to reset.
   */
  inspectCredentialStore(): Promise<CredentialStoreStatus>

  // One-click feedback and diagnostics (POO-226)
  /**
   * Assemble the feedback package in the main process — log tail and recent
   * admin failures, redacted — and return it with a per-attachment summary.
   * The renderer shows exactly this object; nothing here leaves the machine
   * until supportSubmitReport is called with it. Local server only.
   */
  supportPreviewReport(input: SupportReportPreviewInput): Promise<SupportReportPreview>
  /**
   * Send the previewed package (plus the description, minus unchecked
   * attachments). Validated again in the main process; resolves — never
   * rejects — with the receipt or a classified failure, in which case the
   * caller keeps the draft. Anonymous when no usable token is stored.
   */
  supportSubmitReport(payload: SupportReportPayload): Promise<SupportReportOutcome>
  /** Version, build, service URL + connectivity, credential file and log
   * location for the diagnostics page. Runs the connectivity probe. */
  supportDiagnosticsInfo(): Promise<SupportDiagnosticsInfo>
  /** Reveal the diagnostic log in Finder / Explorer. */
  supportOpenDiagLogFolder(): Promise<void>

  // Onboarding
  getAuthState(): Promise<AuthState>
  getSetupNeeds(): Promise<SetupNeeds>
  startWorkspaceMcpOAuth(mcpUrl: string): Promise<OAuthResult & { clientId?: string }>
  // Claude OAuth (two-step flow)
  startClaudeOAuth(): Promise<{ success: boolean; authUrl?: string; error?: string }>
  exchangeClaudeCode(code: string, connectionSlug: string): Promise<ClaudeOAuthResult>
  hasClaudeOAuthState(): Promise<boolean>
  clearClaudeOAuthState(): Promise<{ success: boolean }>
  /** Defer onboarding setup — user chose "Setup later" */
  deferSetup(): Promise<{ success: boolean }>

  // ChatGPT OAuth (for Codex chatgptAuthTokens mode)
  startChatGptOAuth(connectionSlug: string): Promise<{ success: boolean; error?: string }>
  cancelChatGptOAuth(): Promise<{ success: boolean }>
  getChatGptAuthStatus(connectionSlug: string): Promise<{ authenticated: boolean; expiresAt?: number; hasRefreshToken?: boolean }>
  chatGptLogout(connectionSlug: string): Promise<{ success: boolean }>

  // GitHub Copilot OAuth
  startCopilotOAuth(connectionSlug: string): Promise<{ success: boolean; error?: string }>
  cancelCopilotOAuth(): Promise<{ success: boolean }>
  getCopilotAuthStatus(connectionSlug: string): Promise<{ authenticated: boolean }>
  copilotLogout(connectionSlug: string): Promise<{ success: boolean }>
  onCopilotDeviceCode(callback: (data: { userCode: string; verificationUri: string }) => void): () => void

  /** Unified LLM connection setup */
  setupLlmConnection(setup: LlmConnectionSetup): Promise<{ success: boolean; error?: string }>
  /** Unified connection test — spawns a lightweight agent subprocess to validate credentials */
  testLlmConnectionSetup(params: TestLlmConnectionParams): Promise<TestLlmConnectionResult>
  // Pi provider discovery (main process only — Pi SDK can't run in renderer)
  getPiApiKeyProviders(): Promise<Array<{ key: string; label: string; placeholder: string }>>
  getPiProviderBaseUrl(provider: string): Promise<string | undefined>
  getPiProviderModels(provider: string): Promise<{ models: Array<{ id: string; name: string; costInput: number; costOutput: number; contextWindow: number; reasoning: boolean }>; totalCount: number }>

  // Session-specific model (overrides global)
  getSessionModel(sessionId: string, workspaceId: string): Promise<string | null>
  setSessionModel(sessionId: string, workspaceId: string, model: string | null, connection?: string): Promise<void>

  // Workspace Settings (per-workspace configuration)
  getWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettings | null>
  updateWorkspaceSetting<K extends keyof WorkspaceSettings>(workspaceId: string, key: K, value: WorkspaceSettings[K]): Promise<void>

  // Folder dialog
  openFolderDialog(): Promise<string | null>

  // User Preferences
  readPreferences(): Promise<{ content: string; exists: boolean; path: string }>
  writePreferences(content: string): Promise<{ success: boolean; error?: string }>
  getHomeRecentApps(
    contextKey: string,
  ): Promise<import('@polo-ai/shared/config/home-recent').HomeRecentAppPreference[]>
  setHomeRecentApps(
    contextKey: string,
    apps: import('@polo-ai/shared/config/home-recent').HomeRecentAppPreference[],
  ): Promise<import('@polo-ai/shared/config/home-recent').HomeRecentAppPreference[]>
  getHomeQuickAccess(
    contextKey: string,
  ): Promise<import('@polo-ai/shared/config/home-quick-access').HomeQuickAccessApp[]>
  setHomeQuickAccess(
    contextKey: string,
    apps: import('@polo-ai/shared/config/home-quick-access').HomeQuickAccessApp[],
  ): Promise<import('@polo-ai/shared/config/home-quick-access').HomeQuickAccessApp[]>
  getOrganizationContextStorage(
    accountId: string,
  ): Promise<
    import('@polo-ai/shared/config/organization-context').OrganizationContextStorage
    | null
  >
  updateOrganizationContextStorage(
    accountId: string,
    patch: import(
      '@polo-ai/shared/config/organization-context'
    ).OrganizationContextStoragePatch,
  ): Promise<
    import('@polo-ai/shared/config/organization-context').OrganizationContextStorage
    | null
  >
  getProductSpaceContextStorage(
    accountId: string,
  ): Promise<
    import('@polo-ai/shared/config/product-space-context').ProductSpaceContextStorage
    | null
  >
  updateProductSpaceContextStorage(
    accountId: string,
    patch: import(
      '@polo-ai/shared/config/product-space-context'
    ).ProductSpaceContextStoragePatch,
  ): Promise<
    import('@polo-ai/shared/config/product-space-context').ProductSpaceContextStorage
    | null
  >

  // POO-516 V2 — first-run SETUP + 首次认识 (all device-local; the trusted
  // account×space scope is derived MAIN-side per call, exactly like the
  // connectors family — the renderer never names the scope).
  shouldShowFirstRunSetup(): Promise<boolean>
  dismissFirstRunSetup(): Promise<void>
  getUserNoteEntries(): Promise<import('@polo-ai/shared/config/first-run').UserNoteEntry[]>
  upsertUserNoteEntry(entry: import('@polo-ai/shared/config/first-run').UserNoteEntry): Promise<import('@polo-ai/shared/config/first-run').UserNoteEntry[]>
  deleteUserNoteEntry(id: string): Promise<import('@polo-ai/shared/config/first-run').UserNoteEntry[]>
  getFirstRunSuggestions(): Promise<import('@polo-ai/shared/config/first-run').FirstRunSuggestion[]>
  dismissFirstRunSuggestion(id: string): Promise<import('@polo-ai/shared/config/first-run').FirstRunSuggestion[]>
  getFrontDeskExcludedProjects(): Promise<string[]>
  setFrontDeskExcludedProjects(projectIds: string[]): Promise<string[]>
  /** POO-516 V2: insight:start placeholder until V13 — { started: false, unsupported: true }. */
  insightStart(): Promise<import('@polo-ai/shared/protocol').FirstInsightStartResult>
  insightCancel(): Promise<import('@polo-ai/shared/protocol').FirstInsightCancelResult>
  /** POO-516 V2: 认识 progress push ({ state, source? }) from the local main process. */
  onInsightProgress(callback: (progress: import('@polo-ai/shared/protocol').FirstInsightProgress) => void): () => void

  // POO-514 V8 — 钉住/解除钉住/列表 (the session menu's messaging pins).
  /** POO-516 V14: dismiss the insight card (删除 ledger for the insight-sourced notes). */
  dismissInsight(deletedIds: string[]): Promise<void>
  dismissInsight(deletedIds: string[]): Promise<void>
  dismissFirstRunSuggestion(id: string): Promise<import('@polo-ai/shared/config/first-run').FirstRunSuggestion[]>
  pinConnectorChannel(sessionId: string, platform: string): Promise<{ ok: boolean; channelId: string }>
  unpinConnectorChannel(platform: string): Promise<{ ok: boolean }>
  listConnectorPins(): Promise<{ pins: Array<{ sessionId: string; platform: string; channelName?: string; pinnedAt: number }> }>

  // ProductSpace consumption (member spaces and the local runtime gate)
  productSpaceList(): Promise<
    | { success: true; contractVersion: number; personalProductSpaceId: string; productSpaces: import('@polo-ai/shared/product-spaces').ProductSpaceSummary[] }
    | { success: false; errorCode: string; message: string; contractUnsupported?: boolean }
  >
  productSpaceListActiveExecutions(
    accountId: string,
    productSpaceId: string,
  ): Promise<
    | { success: true; executions: import('@polo-ai/shared/product-spaces').ExecutionSummary[] }
    | { success: false; errorCode: string; message: string }
  >
  productSpaceStopAllExecutions(
    accountId: string,
    productSpaceId: string,
  ): Promise<
    | { success: true; result: import('@polo-ai/shared/product-spaces').StopAllExecutionsResult }
    | { success: false; errorCode: string; message: string }
  >
  productSpaceListSkills(productSpaceId:string):Promise<
    | {success:true;productSpaceId:string;accessMode:string;entries:ReadonlyArray<Record<string,unknown>>;withdrawnEntries:ReadonlyArray<Record<string,unknown>>}
    | {success:false;errorCode:string;message:string}
  >
  productSpaceGetCatalog(
    productSpaceId: string,
    knownRevision?: string,
  ): Promise<
    | {
      success: true
      notModified: boolean
      contractVersion?: number
      productSpaceId?: string
      catalogRevision?: string
      accessMode?: 'online' | 'offline'
      warningCode?: string | null
      entries: ReadonlyArray<Record<string, unknown>>
      /** Credential-stripped tombstones emitted from the Main catalog authority. */
      withdrawnEntries?: ReadonlyArray<Record<string, unknown>>
    }
    | {
      success: false
      errorCode: string
      message: string
      status?: number
      accessMode?: 'denied'
      catalog?: import('@polo-ai/shared/admin').AppCatalogCacheEntry
    }
  >
  productSpaceResolveLaunch(
    productSpaceId: string,
    catalogEntryId: string,
  ): Promise<
    | {
      success: true
      launch: import('@polo-ai/shared/product-spaces').ResolveLaunchResponse
    }
    | {
      success: false
      errorCode: string
      message: string
      status?: number
    }
  >
  productSpaceInstallSkill(input: { workspaceId: string; catalogEntryId: string; operationId: string; replaceExisting?: boolean; backupLocalChanges?: boolean }): Promise<import('@polo-ai/shared/creator-skills').CreatorSkillOperationResult>
  productSpaceUninstallSkill(input: { workspaceId: string; subjectKind: 'personal_artifact' | 'enterprise_instance'; subjectId: string; versionId: string; operationId: string }): Promise<import('@polo-ai/shared/creator-skills').CreatorSkillOperationResult>
  productSpaceSetSkillEnablement(
    productSpaceId: string,
    artifactInstanceId: string,
    enabled: boolean,
  ): Promise<
    | { success: true; mutation: import('@polo-ai/shared/product-spaces').UpdateSkillEnablementResponse; catalog: import('@polo-ai/shared/product-spaces').ProductSpaceCatalogResponse }
    | { success: false; errorCode: string; message: string; status?: number }
  >
  productSpacePrepareSwitch(
    targetProductSpaceId: string,
  ): Promise<
    | {
      success: true
      token: string
      from: string | null
      to: string
      executions: Array<{ executionId: string; name: string; status: 'running' | 'stopped' | 'failed'; errorCode?: string }>
    }
    | {
      success: false
      errorCode: string
      message?: string
      executions?: Array<{ executionId: string; name: string; status: 'running' | 'stopped' | 'failed'; errorCode?: string }>
    }
  >
  productSpaceStopSwitchExecutions(
    token: string,
  ): Promise<
    | { success: true; executions: Array<{ executionId: string; status: 'stopped' | 'failed'; errorCode?: string }> }
    | {
      success: false
      errorCode: string
      message?: string
      executions?: Array<{ executionId: string; status: 'stopped' | 'failed'; errorCode?: string }>
    }
  >
  productSpaceCommitSwitch(
    token: string,
    targetProductSpaceId: string,
  ): Promise<
    | { success: true; from: string | null; to: string }
    | { success: false; errorCode: string; message?: string }
  >
  productSpaceStopExecution(
    token: string,
    executionId: string,
  ): Promise<
    | { success: true; executionId: string; status: 'stopped' }
    | { success: false; errorCode: string; message?: string; status?: 'stopping' | 'failed' }
  >
  productSpaceRestrictActiveSpace(
    accountId: string,
    productSpaceId: string,
    restricted: boolean,
  ): Promise<
    | { success: true; restricted?: boolean }
    | { success: false; errorCode: string; message?: string; failedExecutionIds?: string[]; restricted?: boolean }
  >
  /** R34-2: Main's authoritative restriction state for one space. */
  productSpaceGetRestrictionState(
    accountId: string,
    productSpaceId: string,
  ): Promise<
    | { success: true; restricted: boolean }
    | { success: false; errorCode: string; message?: string }
  >
  productSpaceCancelSwitch(token: string): Promise<
    | { success: false; errorCode: string; message?: string }
    | {
      success: true
      /** Authoritative linearization verdict for the cancelled switch. */
      outcome: 'cancelled' | 'already_committed' | 'no_transaction'
      /** Present only for `already_committed`: the committed target space. */
      committedTargetProductSpaceId?: string
      /** Present only for `already_committed`: the CURRENT authoritative fence. */
      activeProductSpaceId?: string | null
    }
  >
  productSpaceRestoreOfflineView(): Promise<
    | {
      success: true
      snapshot: {
        contractVersion: number
        personalProductSpaceId: string
        productSpaces: import('@polo-ai/shared/product-spaces').ProductSpaceSummary[]
        activeProductSpaceId: string
      }
    }
    | { success: false; errorCode: string; message?: string }
  >
  productSpaceRevokeActiveContext(): Promise<{ success: boolean }>
  productSpaceCleanupLegacyState(): Promise<{
    success: boolean
    results: Record<string, boolean>
  }>

  // Session Drafts (persisted composer state — text + attachment refs)
  getDraft(sessionId: string): Promise<import('@polo-ai/shared/config').SessionDraft | null>
  setDraft(sessionId: string, draft: import('@polo-ai/shared/config').SessionDraft): Promise<void>
  deleteDraft(sessionId: string): Promise<void>
  getAllDrafts(): Promise<Record<string, import('@polo-ai/shared/config').SessionDraft>>

  // Session Info Panel
  getSessionFiles(sessionId: string): Promise<SessionFile[]>
  getSessionNotes(sessionId: string): Promise<string>
  setSessionNotes(sessionId: string, content: string): Promise<void>
  watchSessionFiles(sessionId: string): Promise<void>
  unwatchSessionFiles(): Promise<void>
  onSessionFilesChanged(callback: (sessionId: string) => void): () => void

  // Sources
  getSources(workspaceId: string): Promise<LoadedSource[]>
  createSource(workspaceId: string, config: Partial<FolderSourceConfig>): Promise<FolderSourceConfig>
  deleteSource(workspaceId: string, sourceSlug: string): Promise<void>
  startSourceOAuth(workspaceId: string, sourceSlug: string): Promise<{ success: boolean; error?: string }>
  saveSourceCredentials(workspaceId: string, sourceSlug: string, credential: string): Promise<void>
  getSourcePermissionsConfig(workspaceId: string, sourceSlug: string): Promise<import('@polo-ai/shared/agent').PermissionsConfigFile | null>
  getWorkspacePermissionsConfig(workspaceId: string): Promise<import('@polo-ai/shared/agent').PermissionsConfigFile | null>
  getDefaultPermissionsConfig(): Promise<{ config: import('@polo-ai/shared/agent').PermissionsConfigFile | null; path: string }>
  // POO-425 U9: settings → 权限 →「已记住的授权」. Lists every persisted
  // grant group (all projects/workspaces); delete removes one entry.
  listRememberedGrants(): Promise<import('@polo-ai/shared/agent/core/remembered-grants').RememberedGrantGroup[]>
  deleteRememberedGrant(scopeKey: string, kind: import('@polo-ai/shared/agent/core/remembered-grants').RememberedGrantKind, pattern: string): Promise<{ removed: boolean }>
  // POO-474: the same section's「网站」group. Lists the CURRENT account's
  // website/localSite forever records; delete routes to the store's dedicated
  // revoke paths — `website` rows carry a category, `localSite` rows don't.
  listWebsiteGrants(): Promise<import('@polo-ai/shared/agent/core/remembered-grants-store').WebsiteGrantRecord[]>
  deleteWebsiteGrant(kind: 'website' | 'localSite', origin: string, category?: import('@polo-ai/shared/agent/core/remembered-grants').WebsiteGrantCategory): Promise<{ removed: boolean }>
  getMcpTools(workspaceId: string, sourceSlug: string): Promise<McpToolsResult>

  // OAuth (server-owned credentials, client-orchestrated flow)
  performOAuth(args: { sourceSlug: string; sessionId?: string; authRequestId?: string }): Promise<{ success: boolean; error?: string; email?: string }>
  oauthRevoke(sourceSlug: string): Promise<{ success: boolean }>

  // Session content search (full-text search via ripgrep)
  searchSessionContent(workspaceId: string, query: string, searchId?: string): Promise<SessionSearchResult[]>

  // Sources change listener (live updates when sources are added/removed)
  onSourcesChanged(callback: (workspaceId: string, sources: LoadedSource[]) => void): () => void

  // Default permissions change listener (live updates when default.json changes)
  onDefaultPermissionsChanged(callback: () => void): () => void

  // Skills
  getSkills(workspaceId: string, workingDirectory?: string): Promise<LoadedSkill[]>
  // Same discovery without the enablement filter; only the management list
  // consumes it — the composer keeps getSkills (POO-106 S1, SM-09).
  getSkillsUnfiltered(workspaceId: string, workingDirectory?: string): Promise<LoadedSkill[]>
  getSkillFiles?(workspaceId: string, skillSlug: string): Promise<SkillFile[]>
  deleteSkill(input: {
    workspaceId: string
    skillSlug: string
  }): Promise<{
    managed: boolean
    detached: boolean
    forceDeleteCredential?: string
  } | false>
  openSkillInEditor(workspaceId: string, skillSlug: string): Promise<void>
  openSkillInFinder(workspaceId: string, skillSlug: string): Promise<void>
  // Managed local-skill enablement (POO-106 S1)
  listManagedSkills(input: { workspaceId: string }): Promise<import('@polo-ai/shared/skills').ListManagedSkillsResponse | { ok: false; errorCode: string }>
  setManagedSkillEnablement(input: import('@polo-ai/shared/skills').SetManagedSkillEnablementRequest): Promise<import('@polo-ai/shared/skills').SetManagedSkillEnablementResponse | { ok: false; errorCode: string; revision?: number }>

  // Skills change listener (live updates when skills are added/removed/modified)
  onSkillsChanged(callback: (workspaceId: string, skills: LoadedSkill[]) => void): () => void

  // Enterprise Project Context (POO-196). pc:uploadFile is the single upload
  // RPC (renderer passes a local file path, never a transfer URL);
  // pc:downloadAsset streams to targetPath and answers with the saved path.
  // pcListCapabilities (moved to the U5/U6 block below) answers through the
  // POO-215 compat projection.
  pcGetSummary(input: import('@polo-ai/shared/protocol').PcGetSummaryInput): Promise<import('@polo-ai/shared/protocol').PcSummaryResponse>
  pcListAssets(input: import('@polo-ai/shared/protocol').PcListAssetsInput): Promise<import('@polo-ai/shared/protocol').PcAssetListResponse>
  pcGetAsset(input: import('@polo-ai/shared/protocol').PcGetAssetInput): Promise<import('@polo-ai/shared/protocol').PcMutationResponse>
  // POO-450 U3 (POL-403): the edit lease commands answer the STRUCTURED
  // outcome (held / held-by-other / unavailable / forbidden / released) —
  // downgrades ride the return value, never a throw with details.
  pcEditLease(input: import('@polo-ai/shared/protocol').PcEditLeaseInput): Promise<import('@polo-ai/shared/protocol').PcEditLeaseResult>

  // POO-260 U-C11: the personal-memory manage page family. Handlers answer
  // STRUCTURED outcomes — {ok:true,data} | {ok:false,code,message} — so the
  // renderer branches on the shape (pm_* codes ride the body; 失败三分由
  // main handler 保：故障绝不折叠成空列表).
  memoryVisibility(): Promise<{ visible: boolean }>
  memoryCapabilities(): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryCapabilities } | { ok: false; code: string; message: string }>
  memoryGetSettings(): Promise<{ ok: true; data: { enabled: boolean } } | { ok: false; code: string; message: string }>
  memoryUpdateSettings(input: { enabled: boolean }): Promise<{ ok: true; data: { enabled: boolean } } | { ok: false; code: string; message: string }>
  memoryListEntries(input: {
    q?: string
    category?: 'preference' | 'ongoing' | 'lesson' | 'background'
    layer?: 'global' | 'project'
    status?: 'active' | 'archived' | 'trashed'
    cursor?: string
    limit?: number
  }): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryEntryListResponse } | { ok: false; code: string; message: string }>
  memoryEntryDetail(input: { entryId: string }): Promise<{
    ok: true
    data: {
      entry: import('@polo-ai/shared/admin/memory-admin-client').MemoryEntryDto
      versions: { contentVersion?: number; items: Array<Record<string, unknown>> }
      related: import('@polo-ai/shared/admin/memory-admin-client').MemoryEntryDto[]
    }
  } | { ok: false; code: string; message: string }>
  memoryUpdateEntry(input: { entryId: string; title?: string; body?: string; expectedRevision: number }): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryEntryDto } | { ok: false; code: string; message: string }>
  memoryTrashEntry(input: { entryId: string; expectedRevision: number }): Promise<{ ok: true; data: null } | { ok: false; code: string; message: string }>
  memoryRestoreEntry(input: { entryId: string; expectedRevision: number }): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryEntryDto } | { ok: false; code: string; message: string }>
  memoryRestoreEntryVersion(input: { entryId: string; version: number; expectedRevision: number }): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryEntryDto } | { ok: false; code: string; message: string }>
  memoryListHistory(input: { q?: string; sinceDays?: number; cursor?: string; limit?: number }): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryHistoryListResponse } | { ok: false; code: string; message: string }>
  memoryTrashHistory(input: { digestId: string }): Promise<{ ok: true; data: null } | { ok: false; code: string; message: string }>
  memoryRestoreHistory(input: { digestId: string }): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryHistoryDigestDto } | { ok: false; code: string; message: string }>
  memoryListSuppressions(): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemorySuppressionDto[] } | { ok: false; code: string; message: string }>
  memoryReleaseSuppression(input: { suppressionId: string }): Promise<{ ok: true; data: null } | { ok: false; code: string; message: string }>
  memoryListOrganizeRuns(): Promise<{ ok: true; data: import('@polo-ai/shared/admin/memory-admin-client').MemoryOrganizeRunDto[] } | { ok: false; code: string; message: string }>
  pcUploadFile(input: import('@polo-ai/shared/protocol').PcUploadFileInput): Promise<import('@polo-ai/shared/protocol').PcCompleteUploadResponse>
  // POO-385: the upload engine — ONE streamed size+sha256 pass in the MAIN
  // process (the renderer never whole-reads a file to hash it), a cancel for
  // the in-flight byte stream, and the throttled progress event stream keyed
  // by the renderer-chosen upload token.
  pcPrepareUpload(input: import('@polo-ai/shared/protocol').PcPrepareUploadInput): Promise<import('@polo-ai/shared/protocol').PcPrepareUploadResponse>
  pcCancelUpload(input: import('@polo-ai/shared/protocol').PcCancelUploadInput): Promise<import('@polo-ai/shared/protocol').PcCancelUploadResponse>
  onPcUploadProgress(callback: (event: import('@polo-ai/shared/protocol').PcUploadProgressEvent) => void): () => void
  pcUpdateAsset(input: import('@polo-ai/shared/protocol').PcUpdateAssetIpcInput): Promise<import('@polo-ai/shared/protocol').PcMutationResponse>
  pcSetConfirmed(input: import('@polo-ai/shared/protocol').PcSetConfirmedIpcInput): Promise<import('@polo-ai/shared/protocol').PcMutationResponse>
  pcSetPinned(input: import('@polo-ai/shared/protocol').PcSetPinnedIpcInput): Promise<import('@polo-ai/shared/protocol').PcMutationResponse>
  pcTrashAsset(input: import('@polo-ai/shared/protocol').PcTrashAssetIpcInput): Promise<import('@polo-ai/shared/protocol').PcMutationResponse>
  pcRestoreAsset(input: import('@polo-ai/shared/protocol').PcRestoreIpcInput): Promise<import('@polo-ai/shared/protocol').PcMutationResponse>
  pcDownloadAsset(input: import('@polo-ai/shared/protocol').PcDownloadAssetInput): Promise<import('@polo-ai/shared/protocol').PcDownloadFileOutput>
  // POO-261 review fix (F11): the transport parses these through the r1 COMPAT
  // unions (legacy frozen shape ⇄ paged/scoped shape) — the declared return
  // types say so too.
  pcReadAsset(input: import('@polo-ai/shared/protocol').PcReadAssetIpcInput): Promise<import('@polo-ai/shared/protocol').PcReadResponseCompat>
  pcGetPreviewUrl(input: import('@polo-ai/shared/protocol').PcGetPreviewUrlIpcInput): Promise<import('@polo-ai/shared/protocol').PcPreviewResponse>
  pcSearchAssets(input: import('@polo-ai/shared/protocol').PcSearchAssetsInput): Promise<import('@polo-ai/shared/protocol').PcSearchResponseCompat>
  pcRebuild(input: import('@polo-ai/shared/protocol').PcRebuildInput): Promise<import('@polo-ai/shared/protocol').PcRebuildResponse>
  // POO-215 U5: single-asset index retry (admin index-retry endpoint; the
  // response is the rebuild `{ jobId }` shape). POO-215 U6: capabilities
  // answers through the COMPAT projection — `parsing` is absent on an older
  // admin and the upload UI degrades to static copy.
  pcIndexRetry(input: import('@polo-ai/shared/protocol').PcIndexRetryInput): Promise<import('@polo-ai/shared/protocol').PcRebuildResponse>
  pcListCapabilities(input: import('@polo-ai/shared/protocol').PcListCapabilitiesInput): Promise<import('@polo-ai/shared/protocol').PcCapabilitiesCompat>

  // POO-210 batch upload staging (LOCAL_ONLY): builds the batch entry list
  // from a zip (unpacking included entries into a private staging dir) or a
  // folder scan, and cleans a staged batch up. The entries feed the SAME
  // pcUploadFile RPC — one call per included entry.
  pcStageZipBatch(input: import('@polo-ai/shared/protocol').PcStageZipBatchInput): Promise<import('@polo-ai/shared/protocol').PcStagedZipBatchResponse>
  pcScanFolder(input: import('@polo-ai/shared/protocol').PcScanFolderInput): Promise<import('@polo-ai/shared/protocol').PcScanFolderResponse>
  pcStageCleanup(input: import('@polo-ai/shared/protocol').PcStageCleanupInput): Promise<import('@polo-ai/shared/protocol').PcStageCleanupResponse>

  // POO-261 C2: fact sources, entry family, facts page and digest. The
  // legacy pc method signatures above are unchanged — C1's new optional
  // passthrough fields (factSource / offset / scope) already ride inside
  // their C1 input types, and the renderer consumes the compat response
  // projections at its own call sites.
  pcListAssetVersions(input: import('@polo-ai/shared/protocol').PcListAssetVersionsInput): Promise<import('@polo-ai/shared/protocol').PcAssetVersionsResponse>
  pcListFacts(input: import('@polo-ai/shared/protocol').PcListFactsInput): Promise<import('@polo-ai/shared/protocol').PcFactsResponse>
  pcCreateEntry(input: import('@polo-ai/shared/protocol').PcCreateEntryIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcGetEntry(input: import('@polo-ai/shared/protocol').PcGetEntryInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcUpdateEntry(input: import('@polo-ai/shared/protocol').PcUpdateEntryIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcDeleteEntry(input: import('@polo-ai/shared/protocol').PcDeleteEntryIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcListEntryVersions(input: import('@polo-ai/shared/protocol').PcListEntryVersionsInput): Promise<import('@polo-ai/shared/protocol').PcEntryVersionsResponse>
  pcGetEntryVersion(input: import('@polo-ai/shared/protocol').PcGetEntryVersionInput): Promise<import('@polo-ai/shared/protocol').PcEntryVersionResponse>
  pcRestoreEntryVersion(input: import('@polo-ai/shared/protocol').PcRestoreEntryVersionIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcArchiveEntry(input: import('@polo-ai/shared/protocol').PcArchiveEntryIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcUnarchiveEntry(input: import('@polo-ai/shared/protocol').PcUnarchiveEntryIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcRestoreEntry(input: import('@polo-ai/shared/protocol').PcRestoreEntryIpcInput): Promise<import('@polo-ai/shared/protocol').PcEntryMutationResponse>
  pcRelatedEntries(input: import('@polo-ai/shared/protocol').PcRelatedEntriesIpcInput): Promise<import('@polo-ai/shared/protocol').PcRelatedEntriesResponse>
  pcGetDigest(input: import('@polo-ai/shared/protocol').PcGetDigestInput): Promise<import('@polo-ai/shared/protocol').PcDigestResponse>

  // POO-261 C6: fetch ONE file's current version into the on-device project
  // folder (~/Polo/项目文件/<空间>/<项目>/). The renderer passes ids only —
  // the path components are derived on the trusted side from the session.
  pcFetchProjectFile(input: import('@polo-ai/shared/protocol').PcFetchProjectFileInput): Promise<import('@polo-ai/shared/protocol').PcFetchProjectFileOutput>

  // Enterprise Project Skills (POO-253): LOCAL_ONLY channels forwarded via
  // AdminClient inside main/server-core. Renderer never holds credentials.
  pskillList(input: import('@polo-ai/shared/protocol').ProjectSkillListIpcInput): Promise<import('@polo-ai/shared/protocol').ListProjectSkillsResponse>
  // POO-306 D2: the merged nameable-in-this-project directory ('+' menu / '$' panel).
  pskillListCallable(input: import('@polo-ai/shared/protocol').ProjectSkillListCallableIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillListCallableResult>
  pskillGetSource(input: import('@polo-ai/shared/protocol').ProjectSkillGetSourceIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillGetSourceResult>
  pskillGetFiles(input: import('@polo-ai/shared/protocol').ProjectSkillGetFilesIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillGetFilesResult>
  // POO-331 S6: a UNION — the page's inline/archive create or the chat draft branch (draftId + display fields).
  pskillCreate(input: import('@polo-ai/shared/protocol').ProjectSkillCreateIpcInputUnion): Promise<import('@polo-ai/shared/protocol').ProjectSkillMutationResponse>
  pskillUpdate(input: import('@polo-ai/shared/protocol').ProjectSkillUpdateIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillMutationResponse>
  pskillDelete(input: import('@polo-ai/shared/protocol').ProjectSkillDeleteIpcInput): Promise<import('@polo-ai/shared/protocol').DeleteProjectSkillResponse>
  pskillSetEnablement(input: import('@polo-ai/shared/protocol').ProjectSkillSetEnablementIpcInput): Promise<import('@polo-ai/shared/protocol').SetProjectSkillEnablementResponse>
  pskillExport(input: import('@polo-ai/shared/protocol').ProjectSkillExportIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillExportResult>
  pskillExportAll(input: import('@polo-ai/shared/protocol').ProjectSkillExportAllIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillExportResult>
  pskillImportFromLocal(input: import('@polo-ai/shared/protocol').ProjectSkillImportFromLocalIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillMutationResponse>
  pskillListPersonalSkills(input: import('@polo-ai/shared/protocol').ProjectSkillListPersonalSkillsIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillListPersonalSkillsResult>
  pskillImportFromPersonalSkills(input: import('@polo-ai/shared/protocol').ProjectSkillImportFromPersonalIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillMutationResponse>
  // POO-253 v2 collaborative editing — machine-local working-copy state,
  // version history/publish/rollback, change proposals, space-skill copy.
  pskillGetLocalState(input: import('@polo-ai/shared/protocol').ProjectSkillListIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillGetLocalStateResult>
  pskillSubmitLocalCopy(input: import('@polo-ai/shared/protocol').ProjectSkillSubmitLocalCopyIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillSubmitLocalCopyResult>
  pskillDiscardLocalChanges(input: import('@polo-ai/shared/protocol').ProjectSkillTargetIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillLocalState>
  pskillListVersions(input: import('@polo-ai/shared/protocol').ProjectSkillTargetIpcInput): Promise<import('@polo-ai/shared/protocol').ListProjectSkillVersionsResponse>
  pskillRollbackVersion(input: import('@polo-ai/shared/protocol').ProjectSkillRollbackIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillMutationResponse>
  pskillListProposals(input: import('@polo-ai/shared/protocol').ProjectSkillListIpcInput): Promise<import('@polo-ai/shared/protocol').ListProjectSkillProposalsResponse>
  pskillGetProposalFiles(input: import('@polo-ai/shared/protocol').ProjectSkillProposalTargetIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillProposalFilesResponse>
  pskillDecideProposal(input: import('@polo-ai/shared/protocol').ProjectSkillDecideProposalIpcInput): Promise<import('@polo-ai/shared/protocol').DecideProjectSkillProposalResponse>
  pskillCopySpaceSkillToProject(input: import('@polo-ai/shared/protocol').ProjectSkillCopySpaceSkillIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectSkillMutationResponse>
  onProjectSkillDraftProposed(callback: (draft: import('@polo-ai/shared/protocol').ProjectSkillDraftProposedEvent) => void): () => void

  // Enterprise Project Prompts (POO-305): LOCAL_ONLY channels forwarded via
  // AdminClient inside main/server-core. Renderer never holds credentials.
  ppromptList(input: import('@polo-ai/shared/protocol').ProjectPromptListIpcInput): Promise<import('@polo-ai/shared/protocol').ListProjectPromptsResponse>
  ppromptCreate(input: import('@polo-ai/shared/protocol').ProjectPromptCreateIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectPromptMutationResponse>
  ppromptUpdate(input: import('@polo-ai/shared/protocol').ProjectPromptUpdateIpcInput): Promise<import('@polo-ai/shared/protocol').ProjectPromptMutationResponse>
  ppromptDelete(input: import('@polo-ai/shared/protocol').ProjectPromptDeleteIpcInput): Promise<import('@polo-ai/shared/protocol').DeleteProjectPromptResponse>
  ppromptSubmitProposal(input: import('@polo-ai/shared/protocol').ProjectPromptSubmitProposalIpcInput): Promise<import('@polo-ai/shared/protocol').SubmitProjectPromptProposalResponse>
  ppromptListProposals(input: import('@polo-ai/shared/protocol').ProjectPromptListIpcInput): Promise<import('@polo-ai/shared/protocol').ListProjectPromptProposalsResponse>
  ppromptDecideProposal(input: import('@polo-ai/shared/protocol').ProjectPromptDecideProposalIpcInput): Promise<import('@polo-ai/shared/protocol').DecideProjectPromptProposalResponse>
  onProjectPromptDraftProposed(callback: (draft: import('@polo-ai/shared/protocol').ProjectPromptDraftProposedEvent) => void): () => void

  // Projects & project members (POO-205, supersedes the POO-196 追加轮
  // surface). Creating a project is lightweight inside the committed
  // organization (no payer, no payment responsibility); members are picked
  // from the organization colleague roster — enterprise creation and every
  // invitation flow are RETIRED. All commands are committed-organization
  // scoped and polo-admin decides owner/manager authority.
  // POO-269 U7a: the three lifecycle channels take the R2 union — an
  // organization scope (r1) or a committed personal scope (r2, POL-309) —
  // and answer the matching response shape.
  // POO-624 (POL-422 members-summary slice): the enterprise branch may now
  // answer the r5 shape — the r4 rows plus the per-project `members` preview.
  // An older backend — including an r4-aware one — answers the unknown r5
  // literal with the FROZEN r1 body (absent key; 缺 fileEditPolicy/
  // archivedAt/members), and the trusted service re-reads with 'r4' so an
  // r4-aware backend still serves its rows (客户端不依赖后台发布顺序).
  pmListProjects(input: import('@polo-ai/shared/protocol').PmListProjectsInputR2): Promise<import('@polo-ai/shared/protocol').ListProjectsResponse | import('@polo-ai/shared/protocol').ListPersonalProjectsResponse | import('@polo-ai/shared/protocol').ListProjectsResponseR4 | import('@polo-ai/shared/protocol').ListProjectsResponseR5 | import('@polo-ai/shared/protocol').ListPersonalProjectsResponseR4>
  // POO-537 (POL-397 archive slice): archive/restore write commands and the
  // archived-list read. The archived answer's `contractVersion` literal is
  // the C-02 capability verdict (`poo205-contract-r4` = served; a frozen
  // r1/r2 body or a failure keeps every archive entry hidden).
  pmArchiveProject(input: import('@polo-ai/shared/protocol').PmArchiveProjectInputR2): Promise<import('@polo-ai/shared/protocol').ProjectMutationResponseR4Negotiated | import('@polo-ai/shared/protocol').PersonalProjectMutationResponseR4Negotiated>
  pmRestoreProject(input: import('@polo-ai/shared/protocol').PmRestoreProjectInputR2): Promise<import('@polo-ai/shared/protocol').ProjectMutationResponseR4Negotiated | import('@polo-ai/shared/protocol').PersonalProjectMutationResponseR4Negotiated>
  pmListArchivedProjects(input: import('@polo-ai/shared/protocol').PmListArchivedProjectsInputR2): Promise<import('@polo-ai/shared/protocol').ListProjectsResponseR4Negotiated | import('@polo-ai/shared/protocol').ListPersonalProjectsResponseR4Negotiated>
  pmCreateProject(input: import('@polo-ai/shared/protocol').PmCreateProjectInputR2): Promise<import('@polo-ai/shared/protocol').ProjectMutationResponse | import('@polo-ai/shared/protocol').PersonalProjectMutationResponse>
  pmUpdateProject(input: import('@polo-ai/shared/protocol').PmUpdateProjectInputR2): Promise<import('@polo-ai/shared/protocol').ProjectMutationResponse | import('@polo-ai/shared/protocol').PersonalProjectMutationResponse>
  // POO-487: both roster reads negotiate the poo205 r4 identity projection
  // (`?clientEnterpriseContract=`) — the answer is the r4 envelope (space
  // display names + real avatarUrl) or the frozen r1 shape (old admin),
  // value-branched in the shared AdminClient; an unknown version fails
  // closed there.
  pmListProjectMembers(input: import('@polo-ai/shared/protocol').PmListProjectMembersInput): Promise<import('@polo-ai/shared/protocol').ListProjectMembersResponse | import('@polo-ai/shared/protocol').ListProjectMembersResponseR4>
  pmAddProjectMembers(input: import('@polo-ai/shared/protocol').PmAddProjectMembersInput): Promise<import('@polo-ai/shared/protocol').ListProjectMembersResponse>
  pmUpdateProjectMember(input: import('@polo-ai/shared/protocol').PmUpdateProjectMemberInput): Promise<import('@polo-ai/shared/protocol').UpdateProjectMemberResponse>
  pmRemoveProjectMember(input: import('@polo-ai/shared/protocol').PmRemoveProjectMemberInput): Promise<import('@polo-ai/shared/protocol').RemoveProjectMemberResponse>
  pmListOrganizationColleagues(input: import('@polo-ai/shared/protocol').PmListOrganizationColleaguesInput): Promise<import('@polo-ai/shared/protocol').ListOrganizationColleaguesResponse | import('@polo-ai/shared/protocol').ListOrganizationColleaguesResponseR4>

  // POO-240: the first-entry default-project command. One structured result —
  // `created` / `none` / `aborted`; the name is the renderer-supplied
  // localized defaultProject.name, identity is re-proved in the service.
  pmEnsureDefaultProject(input: import('@polo-ai/shared/protocol').PmEnsureDefaultProjectInput): Promise<import('@polo-ai/shared/protocol').PmEnsureDefaultProjectResult>

  // POO-240 P9: personal-history migration into the default project — never
  // rejects; a whole-call failure answers { ok: false, reason }.
  migratePersonalHistory(input: import('@polo-ai/shared/protocol').SessionsMigratePersonalHistoryInput): Promise<import('@polo-ai/shared/protocol').SessionsMigratePersonalHistoryResult>

  // Negotiated R3 space list (POO-196 D6, retained) — account-scoped.
  pmListProductSpacesR3(input: import('@polo-ai/shared/protocol').PmListProductSpacesR3Input): Promise<import('@polo-ai/shared/protocol').PmProductSpacesListR3Response>

  // 能力直通 (POO-667 C0): the external-access (extAccess) renderer surface.
  // Six methods + six listeners, all LOCAL_ONLY; the CLI-only channels
  // (pairRequest/pairStatus/capabilities/invoke) deliberately have no
  // renderer entry — they are addressed by the paired CLI. Payload types are
  // the patch-36 contract in @polo-ai/shared/protocol; handlers arrive with
  // C1 (the C0 card lands the contract rows only).
  /** Approve/deny ONE pending pairing request (renderer authority). */
  extAccessPairRespond(pairId: string, allow: boolean): Promise<{ ok: true }>
  /** The pair store read: global enabled flag + records — never secrets. */
  extAccessListPairs(): Promise<{ enabled: boolean; pairs: import('@polo-ai/shared/protocol').PairRecord[] }>
  /** Revoke one pairing. Renderers may revoke ANY pair; a paired CLI only itself (handler-checked). */
  extAccessRevokePair(pairId: string): Promise<{ ok: true }>
  /** The global external-access kill switch (off = refuse new pairs, pause all pairs). */
  extAccessSetEnabled(enabled: boolean): Promise<{ ok: true; enabled: boolean }>
  /** Answer ONE pending high-risk confirmation. `accepted:false` = already settled or unknown id. */
  extAccessConfirmRespond(requestId: string, allow: boolean): Promise<{ ok: true; accepted: boolean }>
  /** The audit tail (≤200 lines) for the settings page; `filePath` is the server-resolved real audit path (review P2-4 — never guessed renderer-side). */
  extAccessAuditTail(limit?: number): Promise<import('@polo-ai/shared/protocol').AuditTailResponse>
  /** Push (all): a CLI asked to pair — everything but pairId/timestamps is caller self-reported. */
  onExtAccessPairRequested(callback: (event: import('@polo-ai/shared/protocol').PairRequestedEvent) => void): () => void
  /** Push (all; 裁决 5): one pairing request settled — every overlay self-closes on its id, first answer wins. */
  onExtAccessPairResolved(callback: (event: import('@polo-ai/shared/protocol').PairResolvedEvent) => void): () => void
  /** Push (all): ONE pending high-risk confirmation (titleKey + ≤200-char summary, no raw args). */
  onExtAccessConfirmRequested(callback: (event: import('@polo-ai/shared/protocol').CapabilityConfirmRequest) => void): () => void
  /** Push (all; 裁决 5): one confirmation settled — overlays self-close on the requestId. */
  onExtAccessConfirmResolved(callback: (event: import('@polo-ai/shared/protocol').CapabilityConfirmResolvedEvent) => void): () => void
  /** Push (all, no payload): any pair-store mutation — the page re-reads extAccessListPairs. */
  onExtAccessChanged(callback: () => void): () => void
  /** Push (all): the project directory changed (C4 change executors); the bridge filters on the payload scope. */
  onProjectMembersChanged(callback: (event: import('@polo-ai/shared/protocol').ProjectMembersChangedEvent) => void): () => void

  // Member apps (POO-205, Q7/Q11): each space's "我的应用". The bundle bytes
  // never transit the renderer — create hands over a Main-packaged zip path;
  // publish/withdraw act on the committed space only.
  myAppsList(input: import('@polo-ai/shared/protocol').MyAppsListInput): Promise<import('@polo-ai/shared/protocol').MyAppsListResponse>
  myAppsCreate(input: import('@polo-ai/shared/protocol').MyAppsCreateFromFileInput & { sourceKey?: string }): Promise<import('@polo-ai/shared/protocol').MyAppsCreateFromFileResponse>
  myAppsPublish(input: import('@polo-ai/shared/protocol').MyAppsPublishInput): Promise<import('@polo-ai/shared/protocol').MyAppsPublishResponse>
  myAppsWithdraw(input: import('@polo-ai/shared/protocol').MyAppsWithdrawInput): Promise<import('@polo-ai/shared/protocol').MyAppsWithdrawResponse>
  myAppsDelete(input: import('@polo-ai/shared/protocol').MyAppsDeleteInput): Promise<import('@polo-ai/shared/protocol').MyAppsDeleteResponse>

  // Statuses (workspace-scoped)
  listStatuses(workspaceId: string): Promise<import('@polo-ai/shared/statuses').StatusConfig[]>
  reorderStatuses(workspaceId: string, orderedIds: string[]): Promise<void>
  onStatusesChanged(callback: (workspaceId: string) => void): () => void

  // Labels (workspace-scoped)
  listLabels(workspaceId: string): Promise<import('@polo-ai/shared/labels').LabelConfig[]>
  createLabel(workspaceId: string, input: import('@polo-ai/shared/labels').CreateLabelInput): Promise<import('@polo-ai/shared/labels').LabelConfig>
  deleteLabel(workspaceId: string, labelId: string): Promise<{ stripped: number }>
  onLabelsChanged(callback: (workspaceId: string) => void): () => void

  // LLM connections change listener
  onLlmConnectionsChanged(callback: () => void): () => void

  // Views (workspace-scoped, stored in views.json)
  listViews(workspaceId: string): Promise<import('@polo-ai/shared/views').ViewConfig[]>
  saveViews(workspaceId: string, views: import('@polo-ai/shared/views').ViewConfig[]): Promise<void>

  // Generic workspace image loading/saving
  readWorkspaceImage(workspaceId: string, relativePath: string): Promise<string>
  writeWorkspaceImage(workspaceId: string, relativePath: string, base64: string, mimeType: string): Promise<void>

  // Tool icon mappings
  getToolIconMappings(): Promise<ToolIconMapping[]>
  /** POO-551: real tool-icons.json path (follows the config dir; resolved backend-side). */
  getToolIconConfigPath(): Promise<string>

  // Theme (app-level default)
  getAppTheme(): Promise<import('@config/theme').ThemeOverrides | null>
  loadPresetThemes(): Promise<import('@config/theme').PresetTheme[]>
  loadPresetTheme(themeId: string): Promise<import('@config/theme').PresetTheme | null>
  getColorTheme(): Promise<string>
  setColorTheme(themeId: string): Promise<void>
  getWorkspaceColorTheme(workspaceId: string): Promise<string | null>
  setWorkspaceColorTheme(workspaceId: string, themeId: string | null): Promise<void>
  getAllWorkspaceThemes(): Promise<Record<string, string | undefined>>

  // Theme change listeners
  onAppThemeChange(callback: (theme: import('@config/theme').ThemeOverrides | null) => void): () => void

  // Logo URL resolution
  getLogoUrl(serviceUrl: string, provider?: string): Promise<string | null>

  // Notifications
  showNotification(title: string, body: string, workspaceId: string, sessionId: string): Promise<void>
  getNotificationsEnabled(): Promise<boolean>
  setNotificationsEnabled(enabled: boolean): Promise<void>
  // POO-391 U2: notification sound toggle and device support
  getNotificationSoundEnabled(): Promise<boolean>
  setNotificationSoundEnabled(enabled: boolean): Promise<void>
  getNotificationSupport(): Promise<boolean>

  // Error reporting (POO-222 K4)
  getErrorReportingEnabled(): Promise<boolean>
  setErrorReportingEnabled(enabled: boolean): Promise<void>

  // Input settings
  getAutoCapitalisation(): Promise<boolean>
  setAutoCapitalisation(enabled: boolean): Promise<void>
  getSendMessageKey(): Promise<'enter' | 'cmd-enter'>
  setSendMessageKey(key: 'enter' | 'cmd-enter'): Promise<void>
  getSpellCheck(): Promise<boolean>
  setSpellCheck(enabled: boolean): Promise<void>
  /** POO-391 U3: main → renderer push after every input-settings write
   * (payload: the freshest triple, same shape as the renderer's
   * `inputSettingsAtom`; derived from BroadcastEventMap, POO-391 U-last). */
  onInputSettingsChange(callback: (...args: BroadcastEventMap[typeof RPC_CHANNELS.input.CHANGED]) => void): () => void

  // Power settings
  getKeepAwakeWhileRunning(): Promise<boolean>
  setKeepAwakeWhileRunning(enabled: boolean): Promise<void>

  // POO-391 U5: launch-at-login. `supported` gates the whole settings row
  // (packaged darwin/win32 only); `enabled` is the OS login-item state.
  getLaunchAtLogin(): Promise<{ supported: boolean; enabled: boolean }>
  /** Writes the login item and re-reads it; a mismatch or a thrown write rejects. */
  setLaunchAtLogin(enabled: boolean): Promise<void>
  /** POO-391 U5: restore-default-settings (config key deletion + main-process side effects). */
  resetSettingsDefaults(): Promise<void>

  // Tools settings
  getBrowserToolEnabled(): Promise<boolean>
  setBrowserToolEnabled(enabled: boolean): Promise<void>
  getGenerativeUiInlineEnabled(): Promise<boolean>
  setGenerativeUiInlineEnabled(enabled: boolean): Promise<void>
  getGenerativeUiCanvasEnabled(): Promise<boolean>
  setGenerativeUiCanvasEnabled(enabled: boolean): Promise<void>
  /** POO-391 U3: remote-disable bits from the cached /api/capabilities state —
   * `true` = the admin turned that capability off server-side. */
  getCapabilityGates(): Promise<{ inline: boolean; canvas: boolean }>

  // Appearance settings
  getRichToolDescriptions(): Promise<boolean>
  setRichToolDescriptions(enabled: boolean): Promise<void>

  // Prompt caching & context
  getExtendedPromptCache(): Promise<boolean>
  setExtendedPromptCache(enabled: boolean): Promise<void>
  getEnable1MContext(): Promise<boolean>
  setEnable1MContext(enabled: boolean): Promise<void>

  // RTK token optimization
  getRtkEnabled(): Promise<boolean>
  setRtkEnabled(enabled: boolean): Promise<void>
  getRtkStatus(opts?: { forceRecheck?: boolean }): Promise<{ installed: boolean; path: string | null; version: string | null }>
  getRtkGain(): Promise<{ totalCommands: number; totalInput: number; totalOutput: number; totalSaved: number; avgSavingsPct: number; totalTimeMs: number; avgTimeMs: number } | null>

  // Network proxy settings
  getNetworkProxySettings(): Promise<NetworkProxySettings | undefined>
  setNetworkProxySettings(settings: NetworkProxySettings): Promise<void>

  refreshBadge(): Promise<void>
  setDockIconWithBadge(dataUrl: string): Promise<void>
  onBadgeDraw(callback: (data: { count: number; iconDataUrl: string; accent?: 'needs' | 'neutral' }) => void): () => void
  onBadgeDrawWindows(callback: (data: { count: number }) => void): () => void
  getWindowFocusState(): Promise<boolean>
  onWindowFocusChange(callback: (isFocused: boolean) => void): () => void
  /** POO-468: the system notification click — `messageId` deep links straight
   *  to the fresh event (same focusMessage contract as the bell row click). */
  onNotificationNavigate(callback: (data: { workspaceId: string; sessionId: string; messageId?: string }) => void): () => void
  /** POO-468: the in-app 轻提示 push (N6-A) — 等你处理／没跑成 while a Polo
   *  window has focus (payload derived from BroadcastEventMap). */
  onNotificationNudge(callback: (...args: BroadcastEventMap[typeof RPC_CHANNELS.notification.NUDGE]) => void): () => void
  /** POO-468: push the sessionId → {projectName, sessionName} registry the
   *  main process titles reminders with (Q9B). Full snapshot replace. */
  registerDisplayNames(registry: SessionDisplayNameRegistry): Promise<void>

  // Theme preferences sync across windows
  broadcastThemePreferences(preferences: { mode: string; colorTheme: string; font: string }): Promise<void>
  onThemePreferencesChange(callback: (preferences: { mode: string; colorTheme: string; font: string }) => void): () => void

  // Workspace theme sync across windows
  broadcastWorkspaceThemeChange(workspaceId: string, themeId: string | null): Promise<void>
  onWorkspaceThemeChange(callback: (data: { workspaceId: string; themeId: string | null }) => void): () => void

  // Git operations
  getGitBranch(dirPath: string): Promise<string | null>

  // Git Bash (Windows)
  checkGitBash(): Promise<GitBashStatus>
  browseForGitBash(): Promise<string | null>
  setGitBashPath(path: string): Promise<{ success: boolean; error?: string }>

  // Menu actions (from renderer to main)
  menuQuit(): Promise<void>
  /** POO-117 P117-05/07: creates a managed main window and reports the observable outcome. */
  menuNewWindow(): Promise<NewWindowResult>
  menuMinimize(): Promise<void>
  menuMaximize(): Promise<void>
  menuZoomIn(): Promise<void>
  menuZoomOut(): Promise<void>
  menuZoomReset(): Promise<void>
  menuToggleDevTools(): Promise<void>
  // UI zoom (POO-391 U4) — persisted zoom truth in the main process.
  /** `null` = the key was never written (system default 100%). */
  getUiZoomLevel(): Promise<number | null>
  /** Validates + clamps, applies to every main window, persists and broadcasts. Resolves with the applied level. */
  setUiZoomLevel(level: number): Promise<number>
  /** Main → renderer push after every zoom change (payload: the new level;
   * derived from BroadcastEventMap, POO-391 U-last). */
  onUiZoomChange(callback: (...args: BroadcastEventMap[typeof RPC_CHANNELS.uiZoom.CHANGED]) => void): () => void
  menuUndo(): Promise<void>
  menuRedo(): Promise<void>
  menuCut(): Promise<void>
  menuCopy(): Promise<void>
  menuPaste(): Promise<void>
  menuSelectAll(): Promise<void>

  // Browser pane management
  browserPane: {
    create(input?: string | BrowserPaneCreateOptions): Promise<string>
    destroy(id: string): Promise<boolean>
    list(): Promise<BrowserInstanceInfo[]>
    navigate(id: string, url: string): Promise<{ url: string; title: string }>
    goBack(id: string): Promise<void>
    goForward(id: string): Promise<void>
    reload(id: string): Promise<void>
    stop(id: string): Promise<void>
    focus(id: string): Promise<void>
    /** POO-135: attach the instance's page view to this window's right sidebar. */
    embed(id: string, bounds?: BrowserEmbedBounds): Promise<void>
    /** POO-135: move the embedded page view back into its own popup window. */
    detachToPopup(id: string): Promise<void>
    /** POO-135: reposition an embedded page view (main-window coordinates). */
    setEmbedBounds(id: string, bounds: BrowserEmbedBounds): Promise<void>
    /**
     * POO-135 r1: remove the embedded page view from this window without
     * leaving embedded mode — the sidebar container unmounted and the native
     * view must not keep covering window content. Re-attaches on the next
     * valid setEmbedBounds.
     */
    unembed(id: string): Promise<void>
    /**
     * POO-198: window DOM is covering (or has cleared from) this window's
     * sidebar — every view embedded there leaves the window in Main and comes
     * back at its last reported bounds. A native view always composites above
     * the renderer DOM, so this is the only way overlays can paint over it.
     */
    setEmbedOcclusion(occluded: boolean): Promise<void>
    /** POO-135: toggle the in-page element picker for an instance. */
    setElementPicking(id: string, active: boolean, options?: { targetSessionId?: string | null }): Promise<void>
    /** POO-265 U7 (Spec D12): page search on the tab's page view. */
    findInPage(id: string, text: string, options?: { forward?: boolean; findNext?: boolean }): Promise<void>
    /** POO-265 U7: stop the search (Esc / × closes the find bar). */
    stopFindInPage(id: string, action?: 'clearSelection' | 'keepSelection' | 'activateSelection'): Promise<void>
    emptyStateLaunch(payload: BrowserEmptyStateLaunchPayload): Promise<BrowserEmptyStateLaunchResult>
    onStateChanged(callback: (info: BrowserInstanceInfo) => void): () => void
    onRemoved(callback: (id: string) => void): () => void
    onInteracted(callback: (id: string) => void): () => void
    onOpenRequested(callback: (info: BrowserInstanceInfo, reason: 'focus' | 'return' | 'automatic') => void): () => void
    /** POO-135: element picker outcome (picked / cancelled / unavailable). */
    onElementPickerEvent(callback: (event: BrowserElementPickerEvent) => void): () => void
    /** product-closure U11: terminal download outcome for the renderer toast. */
    onDownloadEvent(callback: (event: BrowserDownloadUiEvent) => void): () => void
    /** POO-265 U7: findInPage result (matches + active index) for the find bar mirror. */
    onFindResult(callback: (payload: BrowserPaneFindResultPayload) => void): () => void
  }

  /**
   * POO-265 U2: the browser AREA surface — one conversation's tabs, their
   * order, the active tab, the collapsed state and the recently-closed stack.
   * Main holds the truth; these calls mutate it and return the fresh mirror.
   * Later units append: U5 canvas tabs, U6 popout, U8 file tabs.
   */
  browserArea: {
    list(): Promise<BrowserAreaInfo[]>
    openUrl(input: BrowserAreaOpenUrlRequest): Promise<BrowserAreaInfo>
    /** The 「＋」: a fresh empty web tab. */
    openNewTab(input: { sessionId: string }): Promise<BrowserAreaInfo>
    /**
     * POO-265 U5 / POO-341 (Q3-A): create-or-switch THAT APP's
     * `kind:'canvas'` tab (Spec D10). ONE TAB PER APP — a conversation can
     * host several apps side by side; opening a second app adds a second
     * tab, and opening an app that already has a tab only switches to it. A
     * version / bundle-path / title change on the SAME app refreshes the tab
     * in place.
     */
    openCanvasTab(input: BrowserAreaOpenCanvasTabRequest): Promise<BrowserAreaInfo>
    /**
     * POO-265 U5: the app tab's ⋯ menu 「保存到本机」 — forwards into the
     * existing save AUDIT (same gate as `appendGenUiAudit`); install + open
     * stay with GenUiAppPinBridge. Resolves `{ ok: false, error }` on a
     * failed audit.
     */
    pinCanvasTab(input: BrowserAreaPinCanvasTabRequest): Promise<GenUiAppPinAuditResult>
    activateTab(input: { sessionId: string; tabId: string }): Promise<BrowserAreaInfo>
    /** Returns `null` when the area no longer exists (its last tab closed). */
    closeTab(input: BrowserAreaCloseTabRequest): Promise<BrowserAreaInfo | null>
    /** ⌘⇧T: reopen the most recently closed tab (a REOPEN — new WebContents). */
    restoreClosedTab(input: { sessionId: string }): Promise<BrowserAreaInfo | null>
    moveTab(input: BrowserAreaMoveTabRequest): Promise<BrowserAreaInfo>
    setCollapsed(input: BrowserAreaSetCollapsedRequest): Promise<BrowserAreaInfo>
    /** Record this workspace's current conversation (D3/D8 switch target). */
    setActiveSession(input: { sessionId: string }): Promise<void>
    /** Report focus entering / leaving the area root (U7 shortcuts read this). */
    setAreaFocus(input: BrowserAreaSetAreaFocusRequest): Promise<void>
    /** Report whether this renderer can host take-over / stop UI (U3a/U3b). */
    setControlSupported(input: BrowserAreaSetControlSupportedRequest): Promise<void>
    /**
     * POO-265 U6: move the conversation's whole area into its standalone
     * window. `manual: true` = a user action (the carrier may take focus);
     * `false` = the narrow-layout AUTO pop-out (the carrier must never steal
     * focus, Spec D7).
     */
    popOut(input: BrowserAreaPopOutRequest): Promise<BrowserAreaInfo | null>
    /** POO-265 U6: return the area from its standalone window (close / 收回 share this path). */
    returnToSidebar(input: BrowserAreaReturnToSidebarRequest): Promise<BrowserAreaInfo | null>
    /** POO-265 U6: focus the area's standalone window (Spec D5 narrow 「显示」 chip). */
    focusPopout(input: BrowserAreaFocusPopoutRequest): Promise<BrowserAreaInfo | null>
    /**
     * POO-265 U8 (Spec D9): open a conversation file. HTML/xhtml/svg/xml
     * become a browser-rendered file tab on `polo-file:`; other files a
     * built-in-viewer tab; `status:'fallback'` means the sandbox viewer
     * (existing preview overlay) must show the file instead.
     */
    openFile(input: BrowserAreaOpenFileRequest): Promise<BrowserAreaOpenFileResult>
    /** POO-265 U7: an area shortcut asked for the find bar (⌘F / Esc handled in the host). */
    onFindRequested(callback: (payload: BrowserAreaShortcutNudgePayload) => void): () => void
    /** POO-265 U7: an area shortcut asked to focus the address bar (⌘L). */
    onFocusAddressRequested(callback: (payload: BrowserAreaShortcutNudgePayload) => void): () => void
    /** POO-585 (plan §2.4): a zoom shortcut on a built-in-viewer file tab — the viewer host routes it to the registry. */
    onZoomRequested(callback: (payload: BrowserAreaZoomNudgePayload) => void): () => void
    onStateChanged(callback: (area: BrowserAreaInfo) => void): () => void
    onRemoved(callback: (payload: BrowserAreaRemovedPayload) => void): () => void
    /** Spec D8: flash a tab WITHOUT switching (non-current session / already used). */
    onFlashTab(callback: (payload: BrowserAreaFlashTabPayload) => void): () => void
    /** POO-265 U3a: the session's agent browser-control mode changed (U4a graying + badge). */
    onControlChanged(callback: (payload: BrowserAreaControlChangedPayload) => void): () => void
    /** POO-265 U8: a file open fell back to the sandbox viewer (also fired for in-page trusted clicks). */
    onFileFallback(callback: (payload: BrowserAreaFileFallbackPayload) => void): () => void
  }

  /**
   * POO-135 验收修复 (SB-CANVAS-OUT): the canvas app's dedicated popup window.
   * Detaching moves the session's canvas out of the right sidebar (which shows
   * a placeholder + return entry); closing that window by any route emits a
   * popped-out=false broadcast so the canvas returns to the sidebar.
   * POO-341: carriers are PER APP — the controls take an optional trailing
   * `appId`; without it the legacy session-wide spelling applies (Main acts on
   * the session's currently mounted carrier or on all of them).
   */
  canvasPane: {
    embed(sessionId: string, app: CanvasPaneApp, bounds: BrowserEmbedBounds): Promise<void>
    unembed(sessionId: string, appId?: string): Promise<void>
    /** POO-198: window DOM covers (or has cleared from) this window's sidebar. */
    setEmbedOcclusion(occluded: boolean): Promise<void>
    hide(sessionId: string, appId?: string): Promise<void>
    destroy(sessionId: string, appId?: string): Promise<void>
    release(): Promise<void>
    detachToPopup(sessionId: string, app: CanvasPaneApp, appId?: string): Promise<void>
    attachFromPopup(sessionId: string, appId?: string): Promise<void>
    focus(sessionId: string, appId?: string): Promise<void>
    /** POO-341: reload one app's carrier page (guest back to its initial state). */
    reload(sessionId: string, app: CanvasPaneApp): Promise<void>
    onStateChanged(callback: (state: CanvasPanePopoutState) => void): () => void
  }

  // LLM Connections (provider configurations)
  listLlmConnections(): Promise<LlmConnection[]>
  listLlmConnectionsWithStatus(): Promise<LlmConnectionWithStatus[]>
  getLlmConnection(slug: string): Promise<LlmConnection | null>
  getLlmConnectionApiKey(slug: string): Promise<string | null>
  saveLlmConnection(connection: LlmConnection): Promise<{ success: boolean; error?: string }>
  deleteLlmConnection(slug: string): Promise<{ success: boolean; error?: string }>
  testLlmConnection(slug: string): Promise<{ success: boolean; error?: string }>
  setDefaultLlmConnection(slug: string): Promise<{ success: boolean; error?: string }>
  getDefaultThinkingLevel(): Promise<ThinkingLevel>
  setDefaultThinkingLevel(level: ThinkingLevel): Promise<{ success: boolean; error?: string }>
  setWorkspaceDefaultLlmConnection(workspaceId: string, slug: string | null): Promise<{ success: boolean; error?: string }>

  // Automations
  getAutomations(workspaceId: string): Promise<unknown>

  // POO-496: 项目里的自动任务（载荷类型见 @polo-ai/shared/protocol/project-automations）
  createProjectAutomation(input: unknown): Promise<unknown>
  updateProjectAutomation(input: unknown): Promise<unknown>
  runProjectAutomationNow(input: unknown): Promise<{ accepted: boolean; sessionId?: string; reason?: string }>
  listProjectAutomations(input: unknown): Promise<unknown>
  claimProjectAutomationRun(input: unknown): Promise<unknown>
  // POO-497 PA-UI (W5-a): paged run records (ListAutomationRunRecordsResponse).
  listProjectAutomationRecords(input: {
    projectId: string
    automationId: string
    query?: { limit?: number; beforeTs?: string }
  }): Promise<unknown>

  // Automation testing (manual trigger)
  testAutomation(payload: TestAutomationPayload): Promise<TestAutomationResult>

  // Automation state management
  setAutomationEnabled(workspaceId: string, eventName: string, matcherIndex: number, enabled: boolean): Promise<void>
  duplicateAutomation(workspaceId: string, eventName: string, matcherIndex: number): Promise<void>
  deleteAutomation(workspaceId: string, eventName: string, matcherIndex: number): Promise<void>
  getAutomationHistory(workspaceId: string, automationId: string, limit?: number): Promise<Array<{ id: string; ts: number; ok: boolean; sessionId?: string; prompt?: string; error?: string; webhook?: { method: string; url: string; statusCode: number; durationMs: number; attempts?: number; error?: string; responseBody?: string } }>>
  getAutomationLastExecuted(workspaceId: string): Promise<Record<string, number>>
  replayAutomation(workspaceId: string, automationId: string, eventName: string): Promise<{ results: Array<{ type: string; url: string; statusCode: number; success: boolean; error?: string; duration: number }> }>

  // Automations change listener
  onAutomationsChanged(callback: (workspaceId: string) => void): () => void

  // Language
  changeLanguage(lang: string): Promise<void>

  // Resources (cross-workspace export/import)
  exportResources(workspaceId: string, options: ExportResourcesOptions): Promise<ExportResult>
  importResources(workspaceId: string, bundle: ResourceBundle, mode: ResourceImportMode): Promise<ResourceImportResult>

  // Messaging gateway — workspaceId is taken from the client handshake (ctx.workspaceId)
  getMessagingConfig(): Promise<{
    enabled: boolean
    platforms: Record<string, { enabled: boolean; accessMode?: MessagingPlatformAccessMode; owners?: MessagingPlatformOwnerInfo[] } | undefined>
    runtime: Record<string, MessagingPlatformRuntimeInfo | undefined>
  } | null>
  updateMessagingConfig(config: Record<string, unknown>): Promise<void>
  testTelegramToken(token: string): Promise<{ success: boolean; botName?: string; botUsername?: string; error?: string }>
  saveTelegramToken(token: string): Promise<void>
  testLarkCredentials(creds: { appId: string; appSecret: string; domain: 'lark' | 'feishu' }): Promise<{ success: boolean; botName?: string; error?: string }>
  saveLarkCredentials(creds: { appId: string; appSecret: string; domain: 'lark' | 'feishu' }): Promise<void>
  disconnectMessagingPlatform(platform: string): Promise<void>
  forgetMessagingPlatform(platform: string): Promise<void>
  getMessagingBindings(): Promise<Array<{ id: string; workspaceId: string; sessionId: string; platform: string; channelId: string; threadId?: number; channelName?: string; enabled: boolean; createdAt: number; accessMode?: MessagingBindingAccessMode; allowedSenderIds?: string[] }>>
  generateMessagingPairingCode(sessionId: string, platform: string): Promise<{ code: string; expiresAt: number; botUsername?: string }>
  /** Telegram supergroup pairing — returns a code typed in the supergroup to capture its chatId. */
  generateMessagingSupergroupCode(platform: string): Promise<{ code: string; expiresAt: number; botUsername?: string }>
  /** Read the workspace's currently paired Telegram supergroup, if any. */
  getMessagingSupergroup(): Promise<{ chatId: string; title: string; capturedAt: number } | null>
  /** Forget the paired Telegram supergroup (existing topic bindings stay on disk but stop matching). */
  unbindMessagingSupergroup(): Promise<{ success: boolean }>
  unbindMessagingSession(sessionId: string, platform?: string): Promise<void>
  unbindMessagingBinding(bindingId: string): Promise<{ success: boolean }>
  onMessagingBindingChanged(callback: (workspaceId: string) => void): () => void
  onMessagingPlatformStatus(callback: (workspaceId: string, platform: string, status: MessagingPlatformRuntimeInfo) => void): () => void
  // WhatsApp (subprocess-based Baileys adapter)
  startWhatsAppConnect(): Promise<{ success: boolean }>
  submitWhatsAppPhone(phoneNumber: string): Promise<{ success: boolean }>
  onWhatsAppEvent(callback: (payload: { workspaceId: string; event: WhatsAppUiEvent }) => void): () => void
  // WeChat (ClawBot/iLink subprocess adapter, POO-486 U4)
  startWechatConnect(): Promise<{ success: boolean }>
  onWechatEvent(callback: (payload: { workspaceId: string; event: WechatUiEvent }) => void): () => void
  // Messaging access control (Phase 3)
  getMessagingPlatformOwners(platform: string): Promise<MessagingPlatformOwnerInfo[]>
  setMessagingPlatformOwners(platform: string, owners: MessagingPlatformOwnerInfo[]): Promise<MessagingPlatformOwnerInfo[]>
  getMessagingPlatformAccessMode(platform: string): Promise<MessagingPlatformAccessMode>
  setMessagingPlatformAccessMode(platform: string, mode: MessagingPlatformAccessMode): Promise<{ success: boolean }>
  getMessagingPendingSenders(platform?: string): Promise<MessagingPendingSenderInfo[]>
  dismissMessagingPendingSender(platform: string, userId: string, opts?: { reason?: MessagingPendingRejectReason; bindingId?: string }): Promise<{ success: boolean }>
  allowMessagingPendingSender(
    platform: string,
    userId: string,
    entryKey?: { reason?: MessagingPendingRejectReason; bindingId?: string },
  ): Promise<{ owners: MessagingPlatformOwnerInfo[]; bindingId?: string }>
  setMessagingBindingAccess(bindingId: string, access: { mode: MessagingBindingAccessMode; allowedSenderIds?: string[] }): Promise<{ success: boolean }>
  onMessagingPendingChanged(callback: (workspaceId: string) => void): () => void
}

export interface MessagingPlatformRuntimeInfo {
  platform: string
  configured: boolean
  connected: boolean
  state: 'disconnected' | 'connecting' | 'connected' | 'reconnect_required' | 'error'
  identity?: string
  lastError?: string
  updatedAt: number
}

/**
 * Workspace-level access policy for a messaging platform.
 * Mirrors the canonical type in `@polo-ai/messaging-gateway`.
 */
export type MessagingPlatformAccessMode = 'open' | 'owner-only'

/** Per-binding access policy. */
export type MessagingBindingAccessMode = 'inherit' | 'allow-list' | 'open'

export interface MessagingPlatformOwnerInfo {
  userId: string
  displayName?: string
  username?: string
  addedAt: number
}

export type MessagingPendingRejectReason = 'not-owner' | 'not-on-binding-allowlist'

export interface MessagingPendingSenderInfo {
  platform: string
  userId: string
  displayName?: string
  username?: string
  lastAttemptAt: number
  attemptCount: number
  reason?: MessagingPendingRejectReason
  bindingId?: string
  sessionId?: string
  channelId?: string
  threadId?: number
}

/** Event payloads broadcast from the WhatsApp subprocess to the UI. */
export type WhatsAppUiEvent =
  | { type: 'qr'; qr: string }
  | { type: 'pairing_code'; code: string }
  | { type: 'connected'; jid?: string; name?: string }
  | { type: 'disconnected'; loggedOut: boolean; reason?: string }
  | { type: 'unavailable'; reason: string; message: string }
  | { type: 'error'; message: string }

/**
 * Event payloads broadcast from the WeChat (ClawBot/iLink) subprocess to
 * the UI (POO-486 U4). `qr` carries BOTH the image URL the official API
 * returns (render directly) and the raw token (encode into a QR when the
 * image can't be shown). The channel carries ONLY the user↔Polo bot
 * conversation — no other-chat access exists by design.
 */
export type WechatUiEvent =
  | { type: 'qr'; qrcodeUrl: string; qrcode: string }
  | { type: 'qr_status'; status: 'wait' | 'scaned' | 'confirmed' | 'expired' }
  | { type: 'connected'; botId?: string; userId?: string }
  | { type: 'disconnected'; retriable: boolean; reason?: string }
  | { type: 'unavailable'; reason: string; message: string }
  | { type: 'error'; message: string }

// =============================================================================
// Navigation types (renderer-only)
// =============================================================================

/**
 * Right sidebar panel types
 */
export type RightSidebarPanel =
  | { type: 'files'; path?: string }
  | { type: 'history' }
  | { type: 'none' }

/**
 * Session filter options
 */
export type SessionFilter =
  | { kind: 'allSessions' }
  | { kind: 'flagged' }
  | { kind: 'state'; stateId: string }
  | { kind: 'label'; labelId: string }
  | { kind: 'view'; viewId: string }
  | { kind: 'archived' }

/**
 * Settings subpage options - re-exported from settings-registry (single source of truth)
 */
export type { SettingsSubpage } from './settings-registry'
import { isValidSettingsSubpage, DEFAULT_SETTINGS_SUBPAGE, type SettingsSubpage } from './settings-registry'

/**
 * Sessions navigation state
 */
export interface SessionsNavigationState {
  navigator: 'sessions'
  filter: SessionFilter
  details: { type: 'session'; sessionId: string } | null
  rightSidebar?: RightSidebarPanel
}

/**
 * Source type filter for sources navigation
 */
export interface SourceFilter {
  kind: 'type'
  sourceType: 'api' | 'mcp' | 'local'
}

/**
 * Automation type filter for automations navigation
 */
export interface AutomationFilter {
  kind: 'type'
  automationType: 'scheduled' | 'event' | 'agentic'
}

/**
 * Sources navigation state
 */
export interface SourcesNavigationState {
  navigator: 'sources'
  filter?: SourceFilter
  details: { type: 'source'; sourceSlug: string } | null
  rightSidebar?: RightSidebarPanel
}

/**
 * Settings navigation state
 *
 * `subpage: null` means the bare `settings` route — navigator-only view in compact
 * mode. On desktop, the content panel falls back to the App page so it isn't empty.
 * Sources/Skills/Automations use `details: null` for the same purpose.
 */
export interface SettingsNavigationState {
  navigator: 'settings'
  subpage: SettingsSubpage | null
  rightSidebar?: RightSidebarPanel
}

/**
 * Skills navigation state
 */
export interface SkillsNavigationState {
  navigator: 'skills'
  details: { type: 'skill'; skillSlug: string } | null
  rightSidebar?: RightSidebarPanel
}

/**
 * Automations navigation state
 */
export interface AutomationsNavigationState {
  navigator: 'automations'
  filter?: AutomationFilter
  details: { type: 'automation'; automationId: string } | null
  rightSidebar?: RightSidebarPanel
}

/**
 * Unified navigation state
 */
export type NavigationState =
  | SessionsNavigationState
  | SourcesNavigationState
  | SettingsNavigationState
  | SkillsNavigationState
  | AutomationsNavigationState

export const isSessionsNavigation = (
  state: NavigationState
): state is SessionsNavigationState => state.navigator === 'sessions'

export const isSourcesNavigation = (
  state: NavigationState
): state is SourcesNavigationState => state.navigator === 'sources'

export const isSettingsNavigation = (
  state: NavigationState
): state is SettingsNavigationState => state.navigator === 'settings'

export const isSkillsNavigation = (
  state: NavigationState
): state is SkillsNavigationState => state.navigator === 'skills'

export const isAutomationsNavigation = (
  state: NavigationState
): state is AutomationsNavigationState => state.navigator === 'automations'

export const DEFAULT_NAVIGATION_STATE: NavigationState = {
  navigator: 'sessions',
  filter: { kind: 'allSessions' },
  details: null,
}

export const getNavigationStateKey = (state: NavigationState): string => {
  if (state.navigator === 'sources') {
    if (state.details) {
      return `sources/source/${state.details.sourceSlug}`
    }
    return 'sources'
  }
  if (state.navigator === 'skills') {
    if (state.details?.type === 'skill') {
      return `skills/skill/${state.details.skillSlug}`
    }
    return 'skills'
  }
  if (state.navigator === 'automations') {
    if (state.details?.type === 'automation') {
      return `automations/automation/${state.details.automationId}`
    }
    return 'automations'
  }
  if (state.navigator === 'settings') {
    if (state.subpage === null) return 'settings'
    return `settings:${state.subpage}`
  }
  // Chats
  const f = state.filter
  let base: string
  if (f.kind === 'state') base = `state:${f.stateId}`
  else if (f.kind === 'label') base = `label:${f.labelId}`
  else if (f.kind === 'view') base = `view:${f.viewId}`
  else base = f.kind
  if (state.details) {
    return `${base}/chat/${state.details.sessionId}`
  }
  return base
}

export const parseNavigationStateKey = (key: string): NavigationState | null => {
  // Handle sources
  if (key === 'sources') return { navigator: 'sources', details: null }
  if (key.startsWith('sources/source/')) {
    const sourceSlug = key.slice(15)
    if (sourceSlug) {
      return { navigator: 'sources', details: { type: 'source', sourceSlug } }
    }
    return { navigator: 'sources', details: null }
  }

  // Handle skills
  if (key === 'skills') return { navigator: 'skills', details: null }
  if (key.startsWith('skills/skill/')) {
    const skillSlug = key.slice(13)
    if (skillSlug) {
      return { navigator: 'skills', details: { type: 'skill', skillSlug } }
    }
    return { navigator: 'skills', details: null }
  }

  // Handle automations
  if (key === 'automations') return { navigator: 'automations', details: null }
  if (key.startsWith('automations/automation/')) {
    const automationId = key.slice(22)
    if (automationId) {
      return { navigator: 'automations', details: { type: 'automation', automationId } }
    }
    return { navigator: 'automations', details: null }
  }

  // Handle settings
  if (key === 'settings') return { navigator: 'settings', subpage: null }
  if (key.startsWith('settings:')) {
    const subpage = key.slice(9)
    if (isValidSettingsSubpage(subpage)) {
      return { navigator: 'settings', subpage }
    }
    return { navigator: 'settings', subpage: DEFAULT_SETTINGS_SUBPAGE }
  }

  // Handle sessions
  const parseSessionsKey = (filterKey: string, sessionId?: string): NavigationState | null => {
    let filter: SessionFilter
    if (filterKey === 'allSessions') filter = { kind: 'allSessions' }
    else if (filterKey === 'flagged') filter = { kind: 'flagged' }
    else if (filterKey === 'archived') filter = { kind: 'archived' }
    else if (filterKey.startsWith('state:')) {
      const stateId = filterKey.slice(6)
      if (!stateId) return null
      filter = { kind: 'state', stateId }
    } else if (filterKey.startsWith('label:')) {
      const labelId = filterKey.slice(6)
      if (!labelId) return null
      filter = { kind: 'label', labelId }
    } else if (filterKey.startsWith('view:')) {
      const viewId = filterKey.slice(5)
      if (!viewId) return null
      filter = { kind: 'view', viewId }
    } else {
      return null
    }
    return {
      navigator: 'sessions',
      filter,
      details: sessionId ? { type: 'session', sessionId } : null,
    }
  }

  // Check for session details
  if (key.includes('/session/')) {
    const [filterPart, , sessionId] = key.split('/')
    return parseSessionsKey(filterPart, sessionId)
  }

  // Simple filter key
  return parseSessionsKey(key)
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
