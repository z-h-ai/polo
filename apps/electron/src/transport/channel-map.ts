/**
 * Channel map — maps ElectronAPI method names to IPC channels.
 *
 * Derived from preload/index.ts. This is the single source of truth for
 * the method→channel mapping used by buildClientApi().
 */

// POO-422 (rule 02): import RPC_CHANNELS from its zod-free leaf — importing
// it through `../shared/types` re-exports the whole protocol schema chain
// (zod) onto the preload startup path.
import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import type { ChannelMap } from './build-api'

function invoke(channel: string, transform?: (result: any) => any) {
  return { type: 'invoke' as const, channel, ...(transform && { transform }) }
}

/** An invoke whose coded errors survive the context bridge (POO-108 F2). */
function invokeCoded(channel: string) {
  return { type: 'invoke' as const, channel, codedErrors: true as const }
}

function listener(channel: string) {
  return { type: 'listener' as const, channel }
}

export const CHANNEL_MAP = {
  // Session management
  getSessions: invoke(RPC_CHANNELS.sessions.GET),
  getUnreadSummary: invoke(RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY),
  markAllSessionsRead: invoke(RPC_CHANNELS.sessions.MARK_ALL_READ),
  // POO-467: bell panel aggregate + seen-ledger write.
  getNotificationCenter: invoke(RPC_CHANNELS.sessions.GET_NOTIFICATION_CENTER),
  markNotificationsSeen: invoke(RPC_CHANNELS.sessions.MARK_NOTIFICATIONS_SEEN),
  // POO-468: the renderer's display-name registry for the reminder decider
  // (system-notification titles = project names, Q9B).
  registerDisplayNames: invoke(RPC_CHANNELS.sessions.REGISTER_DISPLAY_NAMES),
  getSessionMessages: invoke(RPC_CHANNELS.sessions.GET_MESSAGES),
  createSession: invoke(RPC_CHANNELS.sessions.CREATE),
  // POO-438: fire-and-forget prewarm of ONE managed-desktop assistant
  // subprocess — the renderer calls it when a project's new-conversation
  // page mounts; the server side swallows every failure (best-effort by
  // design).
  prewarmAgent: invoke(RPC_CHANNELS.sessions.PREWARM_AGENT),
  createEditPopoverSession: invoke(RPC_CHANNELS.sessions.CREATE_EDIT_POPOVER_SESSION),
  deleteSession: invoke(RPC_CHANNELS.sessions.DELETE),
  sendMessage: invoke(RPC_CHANNELS.sessions.SEND_MESSAGE),
  cancelProcessing: invoke(RPC_CHANNELS.sessions.CANCEL),
  // POO-265 U3a (M5): renderer entry for the agent browser-control authority
  // (take over / stop / hand back) — same sessions:browserControl RPC the
  // desktop main process calls, REMOTE_ELIGIBLE like CANCEL. Paired with the
  // ElectronAPI.setBrowserControl signature (parity-checked).
  setBrowserControl: invoke(RPC_CHANNELS.sessions.BROWSER_CONTROL),
  killShell: invoke(RPC_CHANNELS.sessions.KILL_SHELL),
  getTaskOutput: invoke(RPC_CHANNELS.tasks.GET_OUTPUT),
  respondToPermission: invoke(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION),
  respondToCredential: invoke(RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL),
  respondToQuestion: invoke(RPC_CHANNELS.sessions.RESPOND_TO_QUESTION),
  getEditPopoverPendingQuestion: invoke(RPC_CHANNELS.sessions.GET_EDIT_POPOVER_PENDING_QUESTION),
  sessionCommand: invoke(RPC_CHANNELS.sessions.COMMAND),
  exportSession: invoke(RPC_CHANNELS.sessions.EXPORT),
  importSession: invoke(RPC_CHANNELS.sessions.IMPORT),
  exportRemoteSessionTransfer: invoke(RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER),
  importRemoteSessionTransfer: invoke(RPC_CHANNELS.sessions.IMPORT_REMOTE_TRANSFER),
  // POO-240 P9: personal-history migration — runs in whichever runtime owns
  // the session store. Plain invoke: the result is a structured
  // { ok, reason?, … } answer that never throws to the renderer.
  migratePersonalHistory: invoke(RPC_CHANNELS.sessions.MIGRATE_PERSONAL_HISTORY),
  getPendingPlanExecution: invoke(RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION),
  getSessionPermissionModeState: invoke(RPC_CHANNELS.sessions.GET_PERMISSION_MODE_STATE),
  getGoalProjection: invoke(RPC_CHANNELS.sessions.GET_GOAL_PROJECTION),
  // POO-481 U6: the task-list (plan) projection hydration pull — mirrors the
  // goal projection entry (channel registered in U4's routing table).
  getPlanProjection: invoke(RPC_CHANNELS.sessions.GET_PLAN_PROJECTION),

  // Event listeners
  onSessionEvent: listener(RPC_CHANNELS.sessions.EVENT),
  onUnreadSummaryChanged: listener(RPC_CHANNELS.sessions.UNREAD_SUMMARY_CHANGED),
  // POO-467: bell aggregate push.
  onNotificationCenterChanged: listener(RPC_CHANNELS.sessions.NOTIFICATION_CENTER_CHANGED),

  // Transport reliability
  onReconnected: listener('__transport:reconnected'),

  // Workspace management
  getWorkspaces: invoke(RPC_CHANNELS.workspaces.GET),
  createWorkspace: invoke(RPC_CHANNELS.workspaces.CREATE),
  checkWorkspaceSlug: invoke(RPC_CHANNELS.workspaces.CHECK_SLUG),
  updateWorkspaceRemoteServer: invoke(RPC_CHANNELS.workspaces.UPDATE_REMOTE),
  testRemoteConnection: invoke(RPC_CHANNELS.remote.TEST_CONNECTION),

  // Server-level workspace operations (REMOTE_ELIGIBLE)
  getServerWorkspaces: invoke(RPC_CHANNELS.server.GET_WORKSPACES),
  createServerWorkspace: invoke(RPC_CHANNELS.server.CREATE_WORKSPACE),

  // Window management
  getWindowWorkspace: invoke(RPC_CHANNELS.window.GET_WORKSPACE),
  getWindowMode: invoke(RPC_CHANNELS.window.GET_MODE),
  getWindowLaunchContext: invoke(RPC_CHANNELS.window.GET_LAUNCH_CONTEXT),
  reportWorkbenchReady: invoke(RPC_CHANNELS.window.REPORT_WORKBENCH_READY),
  openWorkspace: invoke(RPC_CHANNELS.window.OPEN_WORKSPACE),
  openSessionInNewWindow: invoke(RPC_CHANNELS.window.OPEN_SESSION_IN_NEW_WINDOW),
  switchWorkspace: invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE),
  closeWindow: invoke(RPC_CHANNELS.window.CLOSE),
  confirmCloseWindow: invoke(RPC_CHANNELS.window.CONFIRM_CLOSE),
  cancelCloseWindow: invoke(RPC_CHANNELS.window.CANCEL_CLOSE),
  onCloseRequested: listener(RPC_CHANNELS.window.CLOSE_REQUESTED),
  setTrafficLightsVisible: invoke(RPC_CHANNELS.window.SET_TRAFFIC_LIGHTS),

  // File operations
  readFile: invoke(RPC_CHANNELS.file.READ),
  readFileDataUrl: invoke(RPC_CHANNELS.file.READ_DATA_URL),
  readFilePreviewDataUrl: invoke(RPC_CHANNELS.file.READ_PREVIEW_DATA_URL),
  readFileBinary: invoke(RPC_CHANNELS.file.READ_BINARY),
  // POO-304 (D8): the Office preview's text version (the card's only new channel).
  extractDocumentText: invoke(RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT),
  // POO-450 (U2): the file editor's write pipeline (LOCAL_ONLY — local paths).
  fileWriteText: invoke(RPC_CHANNELS.file.WRITE_TEXT),
  fileEdit: invoke(RPC_CHANNELS.file.EDIT),
  // POO-449 (U10): legacy Office (.doc/.xls/.ppt) → modern format conversion —
  // the ONE new channel this card adds. LOCAL_ONLY (see routing.ts): the
  // renderer supplies the source path only; the output path is decided
  // trusted-side.
  convertLegacyOffice: invoke(RPC_CHANNELS.file.CONVERT_LEGACY_OFFICE),
  openFileDialog: invoke(RPC_CHANNELS.file.OPEN_DIALOG),
  readFileAttachment: invoke(RPC_CHANNELS.file.READ_ATTACHMENT),
  readUserAttachment: invoke(RPC_CHANNELS.file.READ_USER_ATTACHMENT),
  storeAttachment: invoke(RPC_CHANNELS.file.STORE_ATTACHMENT),
  // POO-330 (D1): the path-based attachment flow (LOCAL_ONLY — local positions).
  describeAttachment: invoke(RPC_CHANNELS.file.DESCRIBE_ATTACHMENT),
  storeAttachmentByPath: invoke(RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH),
  generateThumbnail: invoke(RPC_CHANNELS.file.GENERATE_THUMBNAIL),

  // Theme
  getSystemTheme: invoke(RPC_CHANNELS.theme.GET_SYSTEM_PREFERENCE),
  onSystemThemeChange: listener(RPC_CHANNELS.theme.SYSTEM_CHANGED),

  // System
  getVersions: invoke(RPC_CHANNELS.system.VERSIONS),
  getHomeDir: invoke(RPC_CHANNELS.system.HOME_DIR),
  isDebugMode: invoke(RPC_CHANNELS.system.IS_DEBUG_MODE),

  // Auto-update
  checkForUpdates: invoke(RPC_CHANNELS.update.CHECK),
  getUpdateInfo: invoke(RPC_CHANNELS.update.GET_INFO),
  installUpdate: invoke(RPC_CHANNELS.update.INSTALL),
  dismissUpdate: invoke(RPC_CHANNELS.update.DISMISS),
  getDismissedUpdateVersion: invoke(RPC_CHANNELS.update.GET_DISMISSED),
  onUpdateAvailable: listener(RPC_CHANNELS.update.AVAILABLE),
  onUpdateDownloadProgress: listener(RPC_CHANNELS.update.DOWNLOAD_PROGRESS),
  // POO-391 U6:「自动更新」toggle + manual download when it is off
  getAutoUpdateEnabled: invoke(RPC_CHANNELS.update.GET_AUTO_UPDATE_ENABLED),
  setAutoUpdateEnabled: invoke(RPC_CHANNELS.update.SET_AUTO_UPDATE_ENABLED),
  downloadUpdate: invoke(RPC_CHANNELS.update.DOWNLOAD),

  // Release notes
  getReleaseNotes: invoke(RPC_CHANNELS.releaseNotes.GET),
  getLatestReleaseVersion: invoke(RPC_CHANNELS.releaseNotes.GET_LATEST_VERSION),

  // Shell operations
  openUrl: invoke(RPC_CHANNELS.shell.OPEN_URL),
  openFile: invoke(RPC_CHANNELS.shell.OPEN_FILE),
  showInFolder: invoke(RPC_CHANNELS.shell.SHOW_IN_FOLDER),

  // Menu event listeners
  onMenuNewChat: listener(RPC_CHANNELS.menu.NEW_CHAT),
  // POO-392 U4: native Close Tab leaf (mac) → renderer closes the active tab
  onMenuCloseTab: listener(RPC_CHANNELS.menu.CLOSE_TAB),
  onMenuOpenSettings: listener(RPC_CHANNELS.menu.OPEN_SETTINGS),
  onMenuKeyboardShortcuts: listener(RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS),
  onMenuToggleSessionList: listener(RPC_CHANNELS.menu.TOGGLE_SESSION_LIST),
  onMenuToggleSidebar: listener(RPC_CHANNELS.menu.TOGGLE_SIDEBAR),
  // POO-117 P117-07: main-initiated new-window request failed (native menu / webview shortcut)
  onMenuNewWindowFailed: listener(RPC_CHANNELS.menu.NEW_WINDOW_FAILED),

  // Deep link
  onDeepLinkNavigate: listener(RPC_CHANNELS.deeplink.NAVIGATE),

  // Tab browser
  getTabBrowserApps: invoke(RPC_CHANNELS.tabBrowser.GET_APPS),
  saveTabBrowserApps: invoke(RPC_CHANNELS.tabBrowser.SAVE_APPS),

  // Sub-agents settings (POO-612 C5a): the device-level user store and the
  // effective official roster — codedErrors keeps the SUB_AGENTS_* codes
  // classable on the renderer (invalid request / not found / revision
  // conflict / store unusable / write failed / offline read-only).
  subAgentsList: invokeCoded(RPC_CHANNELS.subAgents.LIST),
  subAgentsSave: invokeCoded(RPC_CHANNELS.subAgents.SAVE),
  subAgentsSetEnabled: invokeCoded(RPC_CHANNELS.subAgents.SET_ENABLED),
  subAgentsDelete: invokeCoded(RPC_CHANNELS.subAgents.DELETE),

  // Payment center embedded tab (POO-259): entry resolution and the
  // page-theme cookie write — both LOCAL_ONLY (see routing.ts).
  paymentCenterResolveEntry: invoke(RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY),
  paymentCenterSetTheme: invoke(RPC_CHANNELS.paymentCenter.SET_THEME),

  // Connector market (POO-486 U0): instance state lives in the device-local
  // store and the scope is derived Main-side per call — all LOCAL_ONLY.
  connectorsGet: invoke(RPC_CHANNELS.connectors.GET),
  connectorsConnect: invoke(RPC_CHANNELS.connectors.CONNECT),
  connectorsDisconnect: invoke(RPC_CHANNELS.connectors.DISCONNECT),
  connectorsClaimCode: invoke(RPC_CHANNELS.connectors.CLAIM_CODE),
  onConnectorsChanged: listener(RPC_CHANNELS.connectors.CHANGED),

  // 应用连接 (tool connectors, POO-635 card B): the connect wizard's RPC
  // family — connect (validate → probe → write), the oauth sub-flow and its
  // cancel. All ride the device-local store/credential/OAuth chain, LOCAL_ONLY.
  connectorsConnectTool: invoke(RPC_CHANNELS.connectors.CONNECT_TOOL),
  connectorsStartToolOAuth: invoke(RPC_CHANNELS.connectors.START_TOOL_OAUTH),
  connectorsCancelToolOAuth: invoke(RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH),

  // POO-576/579 (review 2): workspace-config recovery notice — the renderer
  // PULLS the parked notice once per window mount (one-shot; null when
  // nothing is pending; payload WorkspacesRecoveryNotice | null).
  takeWorkspacesRecoveryNotice: invoke(RPC_CHANNELS.workspaces.RECOVERY_TAKE),

  // Generative UI canvas apps
  appendGenUiAudit: invoke(RPC_CHANNELS.genui.AUDIT_APP_PIN),
  registerGenUiCard: invoke(RPC_CHANNELS.genui.REGISTER_UI_CARD),
  unregisterGenUiCard: invoke(RPC_CHANNELS.genui.UNREGISTER_UI_CARD),
  packageGenUiAppArtifact: invoke(RPC_CHANNELS.genui.PUBLISH_APP_AS_ARTIFACT),

  // Local App Bundle runtime
  'localApps.getHostInfo': invoke(RPC_CHANNELS.localApps.GET_HOST_INFO),
  'localApps.install': invoke(RPC_CHANNELS.localApps.INSTALL),
  'localApps.installProductSpaceBundle': invoke(RPC_CHANNELS.localApps.INSTALL_PRODUCT_SPACE_BUNDLE),
  'localApps.getProductSpaceInstallStates': invoke(RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_INSTALL_STATES),
  'localApps.getProductSpaceWithdrawnInstallStates': invoke(RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_WITHDRAWN_INSTALL_STATES),
  'localApps.uninstallProductSpaceBundle': invoke(RPC_CHANNELS.localApps.UNINSTALL_PRODUCT_SPACE_BUNDLE),
  'localApps.cancelInstall': invoke(RPC_CHANNELS.localApps.CANCEL_INSTALL),
  'localApps.start': invoke(RPC_CHANNELS.localApps.START),
  'localApps.stop': invoke(RPC_CHANNELS.localApps.STOP),
  'localApps.restart': invoke(RPC_CHANNELS.localApps.RESTART),
  'localApps.uninstall': invoke(RPC_CHANNELS.localApps.UNINSTALL),
  'localApps.setAvailableRelease': invoke(RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE),
  'localApps.getInstalledApps': invoke(RPC_CHANNELS.localApps.GET_INSTALLED_APPS),
  'localApps.getRuntimeStatus': invoke(RPC_CHANNELS.localApps.GET_RUNTIME_STATUS),
  'localApps.getRuntimeStatuses': invoke(RPC_CHANNELS.localApps.GET_RUNTIME_STATUSES),
  'localApps.resolveRemoteUrl': invoke(RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL),
  'localApps.getLogs': invoke(RPC_CHANNELS.localApps.GET_LOGS),

  // Auth
  showLogoutConfirmation: invoke(RPC_CHANNELS.auth.SHOW_LOGOUT_CONFIRMATION),
  showDeleteSessionConfirmation: invoke(RPC_CHANNELS.auth.SHOW_DELETE_SESSION_CONFIRMATION),
  logout: invoke(RPC_CHANNELS.auth.LOGOUT),
  getCredentialHealth: invoke(RPC_CHANNELS.credentials.HEALTH_CHECK),
  backupAndResetCredentialStore: invoke(RPC_CHANNELS.credentials.BACKUP_AND_RESET),
  inspectCredentialStore: invoke(RPC_CHANNELS.credentials.INSPECT_STORE),
  // One-click feedback and diagnostics (POO-226)
  supportPreviewReport: invoke(RPC_CHANNELS.support.PREVIEW_REPORT),
  supportSubmitReport: invoke(RPC_CHANNELS.support.SUBMIT_REPORT),
  supportDiagnosticsInfo: invoke(RPC_CHANNELS.support.DIAGNOSTICS_INFO),
  supportOpenDiagLogFolder: invoke(RPC_CHANNELS.support.OPEN_DIAG_LOG_FOLDER),

  // Admin auth
  adminLogin: invoke(RPC_CHANNELS.admin.LOGIN),
  adminGetAuthConfig: invoke(RPC_CHANNELS.admin.GET_AUTH_CONFIG),
  // POO-338: the browser-login flow's two secrets travel renderer↔local
  // server verbatim on these LOCAL_ONLY channels; the authorize URL is opened
  // by the renderer through the existing shell.OPEN_URL channel.
  adminDesktopLoginInit: invoke(RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT),
  adminDesktopLoginPoll: invoke(RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL),
  adminGetPhoneAuthChallengeConfig: invoke(RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG),
  adminSendPhoneAuthCode: invoke(RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE),
  adminVerifyPhoneAuthCode: invoke(RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE),
  adminSetPassword: invoke(RPC_CHANNELS.admin.SET_PASSWORD),
  adminValidate: invoke(RPC_CHANNELS.admin.VALIDATE),
  // POO-415: compute-selection cache warm-up (project landing page mount).
  adminPrefetchComputeSelection: invoke(RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION),
  adminLogout: invoke(RPC_CHANNELS.admin.LOGOUT),
  adminGetStatus: invoke(RPC_CHANNELS.admin.GET_STATUS),
  adminSyncConnections: invoke(RPC_CHANNELS.admin.SYNC_CONNECTIONS),
  adminPaymentHandoff: invoke(RPC_CHANNELS.admin.PAYMENT_HANDOFF),
  adminListEntries: invoke(RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES),
  adminConsoleHandoff: invoke(RPC_CHANNELS.admin.CONSOLE_HANDOFF),
  adminRefreshBilling: invoke(RPC_CHANNELS.admin.REFRESH_BILLING),
  adminSyncAppCatalog: invoke(RPC_CHANNELS.admin.SYNC_APP_CATALOG),
  // POO-487: self identity — subject derives from the trusted Admin session.
  adminGetMyProfile: invoke(RPC_CHANNELS.admin.GET_ME_PROFILE),
  adminFetchAvatarImage: invoke(RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE),
  adminUpdateMyProfile: invoke(RPC_CHANNELS.admin.UPDATE_ME_PROFILE),
  adminUploadMyAvatar: invoke(RPC_CHANNELS.admin.UPLOAD_MY_AVATAR),
  adminDeleteMyAvatar: invoke(RPC_CHANNELS.admin.DELETE_MY_AVATAR),
  adminUpdateMyEnterpriseMembershipName: invoke(RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME),
  creatorAppPublish: invoke(RPC_CHANNELS.admin.PUBLISH_CREATOR_APP),
  onAdminReauthRequired: listener('admin:reauthRequired'),
  organizationList: invoke(RPC_CHANNELS.admin.LIST_ORGANIZATIONS),
  organizationCreate: invoke(RPC_CHANNELS.admin.CREATE_ORGANIZATION),
  organizationPreviewJoin: invoke(RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN),
  organizationAcceptJoin: invoke(RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN),
  organizationListMembers: invoke(RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS),
  organizationListInvitations: invoke(RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS),
  organizationCreateInvitation: invoke(RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION),
  organizationCancelInvitation: invoke(RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION),
  organizationCreateJoinLink: invoke(RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK),
  organizationRevokeJoinLink: invoke(RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK),
  organizationUpdateMember: invoke(RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER),
  organizationRemoveMember: invoke(RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER),
  productSpaceList: invoke(RPC_CHANNELS.admin.LIST_PRODUCT_SPACES),
  productSpaceListActiveExecutions: invoke(RPC_CHANNELS.productSpace.LIST_ACTIVE_EXECUTIONS),
  productSpaceStopAllExecutions: invoke(RPC_CHANNELS.productSpace.STOP_ALL_EXECUTIONS),
  productSpaceStopExecution: invoke(RPC_CHANNELS.productSpace.STOP_EXECUTION),
  productSpaceRestrictActiveSpace: invoke(RPC_CHANNELS.productSpace.RESTRICT_ACTIVE_SPACE),
  productSpaceGetRestrictionState: invoke(RPC_CHANNELS.productSpace.GET_RESTRICTION_STATE),
  productSpaceGetCatalog: invoke(RPC_CHANNELS.productSpace.CATALOG),
  productSpaceResolveLaunch: invoke(RPC_CHANNELS.productSpace.RESOLVE_LAUNCH),
  productSpaceInstallSkill: invoke(RPC_CHANNELS.productSpace.INSTALL_SKILL),
  productSpaceUninstallSkill: invoke(RPC_CHANNELS.productSpace.UNINSTALL_SKILL),
  productSpaceListSkills: invoke(RPC_CHANNELS.productSpace.LIST_SKILLS),
  productSpaceSetSkillEnablement: invoke(RPC_CHANNELS.productSpace.SET_SKILL_ENABLEMENT),
  productSpacePrepareSwitch: invoke(RPC_CHANNELS.productSpace.PREPARE_SWITCH),
  productSpaceStopSwitchExecutions: invoke(RPC_CHANNELS.productSpace.STOP_SWITCH_EXECUTIONS),
  productSpaceCommitSwitch: invoke(RPC_CHANNELS.productSpace.COMMIT_SWITCH),
  productSpaceCancelSwitch: invoke(RPC_CHANNELS.productSpace.CANCEL_SWITCH),
  productSpaceRestoreOfflineView: invoke(RPC_CHANNELS.productSpace.RESTORE_OFFLINE_VIEW),
  productSpaceRevokeActiveContext: invoke(RPC_CHANNELS.productSpace.REVOKE_ACTIVE_CONTEXT),
  productSpaceCleanupLegacyState: invoke(RPC_CHANNELS.productSpace.CLEANUP_LEGACY_STATE),
  creatorArtifactGetCapabilities: invoke(RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT_CAPABILITIES),
  creatorArtifactList: invoke(RPC_CHANNELS.admin.LIST_CREATOR_ARTIFACTS),
  creatorArtifactGet: invoke(RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT),
  creatorArtifactCreate: invoke(RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT),
  creatorArtifactDeleteDraft: invoke(RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_DRAFT),
  creatorArtifactCreateVersion: invoke(RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT_VERSION),
  creatorArtifactCreateUploadGrant: invoke(RPC_CHANNELS.admin.CREATE_CREATOR_SKILL_UPLOAD_GRANT),
  creatorArtifactCompleteUpload: invoke(RPC_CHANNELS.admin.COMPLETE_CREATOR_SKILL_UPLOAD),
  creatorArtifactPublishVersion: invoke(RPC_CHANNELS.admin.PUBLISH_CREATOR_ARTIFACT_VERSION),
  creatorArtifactDeleteVersionDraft: invoke(RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_VERSION_DRAFT),
  creatorArtifactSetArchived: invoke(RPC_CHANNELS.admin.SET_CREATOR_ARTIFACT_ARCHIVED),
  creatorArtifactRevokeVersion: invoke(RPC_CHANNELS.admin.REVOKE_CREATOR_ARTIFACT_VERSION),
  creatorSkillGetDownloadGrant: invoke(RPC_CHANNELS.admin.GET_CREATOR_SKILL_DOWNLOAD_GRANT),
  creatorSkillGetSafetyStatus: invoke(RPC_CHANNELS.admin.GET_CREATOR_SKILL_SAFETY_STATUS),
  creatorSkillGetTarget: invoke(RPC_CHANNELS.creatorSkills.GET_TARGET),

  // Onboarding
  getAuthState: invoke(RPC_CHANNELS.onboarding.GET_AUTH_STATE),
  getSetupNeeds: invoke(RPC_CHANNELS.onboarding.GET_AUTH_STATE, r => r.setupNeeds),
  startWorkspaceMcpOAuth: invoke(RPC_CHANNELS.onboarding.START_MCP_OAUTH),
  startClaudeOAuth: invoke(RPC_CHANNELS.onboarding.START_CLAUDE_OAUTH),
  exchangeClaudeCode: invoke(RPC_CHANNELS.onboarding.EXCHANGE_CLAUDE_CODE),
  hasClaudeOAuthState: invoke(RPC_CHANNELS.onboarding.HAS_CLAUDE_OAUTH_STATE),
  clearClaudeOAuthState: invoke(RPC_CHANNELS.onboarding.CLEAR_CLAUDE_OAUTH_STATE),
  deferSetup: invoke(RPC_CHANNELS.onboarding.DEFER_SETUP),

  // ChatGPT OAuth
  startChatGptOAuth: invoke(RPC_CHANNELS.chatgpt.START_OAUTH),
  cancelChatGptOAuth: invoke(RPC_CHANNELS.chatgpt.CANCEL_OAUTH),
  getChatGptAuthStatus: invoke(RPC_CHANNELS.chatgpt.GET_AUTH_STATUS),
  chatGptLogout: invoke(RPC_CHANNELS.chatgpt.LOGOUT),

  // GitHub Copilot OAuth
  startCopilotOAuth: invoke(RPC_CHANNELS.copilot.START_OAUTH),
  cancelCopilotOAuth: invoke(RPC_CHANNELS.copilot.CANCEL_OAUTH),
  getCopilotAuthStatus: invoke(RPC_CHANNELS.copilot.GET_AUTH_STATUS),
  copilotLogout: invoke(RPC_CHANNELS.copilot.LOGOUT),
  onCopilotDeviceCode: listener(RPC_CHANNELS.copilot.DEVICE_CODE),

  // Server info (REMOTE_ELIGIBLE)
  getServerHomeDir: invoke(RPC_CHANNELS.server.HOME_DIR),

  // Server mode configuration
  getServerConfig: invoke(RPC_CHANNELS.settings.GET_SERVER_CONFIG),
  setServerConfig: invoke(RPC_CHANNELS.settings.SET_SERVER_CONFIG),
  getServerStatus: invoke(RPC_CHANNELS.settings.GET_SERVER_STATUS),

  // Settings - API Setup
  setupLlmConnection: invoke(RPC_CHANNELS.settings.SETUP_LLM_CONNECTION),
  testLlmConnectionSetup: invoke(RPC_CHANNELS.settings.TEST_LLM_CONNECTION_SETUP),
  getDefaultThinkingLevel: invoke(RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL),
  setDefaultThinkingLevel: invoke(RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL),
  getNetworkProxySettings: invoke(RPC_CHANNELS.settings.GET_NETWORK_PROXY),
  setNetworkProxySettings: invoke(RPC_CHANNELS.settings.SET_NETWORK_PROXY),

  // Pi provider discovery
  getPiApiKeyProviders: invoke(RPC_CHANNELS.pi.GET_API_KEY_PROVIDERS),
  getPiProviderBaseUrl: invoke(RPC_CHANNELS.pi.GET_PROVIDER_BASE_URL),
  getPiProviderModels: invoke(RPC_CHANNELS.pi.GET_PROVIDER_MODELS),

  // Session-specific model
  getSessionModel: invoke(RPC_CHANNELS.sessions.GET_MODEL),
  setSessionModel: invoke(RPC_CHANNELS.sessions.SET_MODEL),

  // Workspace Settings
  getWorkspaceSettings: invoke(RPC_CHANNELS.workspace.SETTINGS_GET),
  updateWorkspaceSetting: invoke(RPC_CHANNELS.workspace.SETTINGS_UPDATE),

  // Folder dialog
  openFolderDialog: invoke(RPC_CHANNELS.dialog.OPEN_FOLDER),

  // Filesystem search
  searchFiles: invoke(RPC_CHANNELS.fs.SEARCH),

  // Server filesystem browsing (remote mode)
  listServerDirectory: invoke(RPC_CHANNELS.fs.LIST_DIRECTORY),

  // Debug logging
  debugLog: invoke(RPC_CHANNELS.debug.LOG),

  // User Preferences
  readPreferences: invoke(RPC_CHANNELS.preferences.READ),
  writePreferences: invoke(RPC_CHANNELS.preferences.WRITE),
  getHomeRecentApps: invoke(RPC_CHANNELS.preferences.GET_HOME_RECENT_APPS),
  setHomeRecentApps: invoke(RPC_CHANNELS.preferences.SET_HOME_RECENT_APPS),
  getHomeQuickAccess: invoke(RPC_CHANNELS.preferences.GET_HOME_QUICK_ACCESS),
  setHomeQuickAccess: invoke(RPC_CHANNELS.preferences.SET_HOME_QUICK_ACCESS),
  getOrganizationContextStorage: invoke(
    RPC_CHANNELS.preferences.GET_ORGANIZATION_CONTEXT_STORAGE,
  ),
  updateOrganizationContextStorage: invoke(
    RPC_CHANNELS.preferences.UPDATE_ORGANIZATION_CONTEXT_STORAGE,
  ),
  getProductSpaceContextStorage: invoke(
    RPC_CHANNELS.preferences.GET_PRODUCT_SPACE_CONTEXT_STORAGE,
  ),
  updateProductSpaceContextStorage: invoke(
    RPC_CHANNELS.preferences.UPDATE_PRODUCT_SPACE_CONTEXT_STORAGE,
  ),

  // POO-516 V2 — first-run SETUP + 首次认识 (device-local main process)
  shouldShowFirstRunSetup: invoke(RPC_CHANNELS.preferences.SHOULD_SHOW_SETUP),
  dismissFirstRunSetup: invoke(RPC_CHANNELS.preferences.DISMISS_SETUP),
  getUserNoteEntries: invoke(RPC_CHANNELS.preferences.GET_USER_NOTE_ENTRIES),
  upsertUserNoteEntry: invoke(RPC_CHANNELS.preferences.UPSERT_USER_NOTE_ENTRY),
  deleteUserNoteEntry: invoke(RPC_CHANNELS.preferences.DELETE_USER_NOTE_ENTRY),
  getFirstRunSuggestions: invoke(RPC_CHANNELS.preferences.GET_FIRST_RUN_SUGGESTIONS),
  dismissFirstRunSuggestion: invoke(RPC_CHANNELS.preferences.DISMISS_FIRST_RUN_SUGGESTION),
  getFrontDeskExcludedProjects: invoke(RPC_CHANNELS.preferences.GET_FRONT_DESK_EXCLUDED_PROJECTS),
  setFrontDeskExcludedProjects: invoke(RPC_CHANNELS.preferences.SET_FRONT_DESK_EXCLUDED_PROJECTS),
  insightStart: invoke(RPC_CHANNELS.insight.START),
  insightCancel: invoke(RPC_CHANNELS.insight.CANCEL),
  onInsightProgress: listener(RPC_CHANNELS.insight.PROGRESS),

  // POO-514 V8 — 钉住/解除钉住/列表 (the session menu's messaging pins).
  dismissInsight: invoke(RPC_CHANNELS.preferences.DISMISS_INSIGHT),
  pinConnectorChannel: invoke(RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL),
  unpinConnectorChannel: invoke(RPC_CHANNELS.messaging.UNPIN_CONNECTOR_CHANNEL),
  listConnectorPins: invoke(RPC_CHANNELS.messaging.LIST_CONNECTOR_PINS),

  // Session Drafts
  getDraft: invoke(RPC_CHANNELS.drafts.GET),
  setDraft: invoke(RPC_CHANNELS.drafts.SET),
  deleteDraft: invoke(RPC_CHANNELS.drafts.DELETE),
  getAllDrafts: invoke(RPC_CHANNELS.drafts.GET_ALL),

  // Session Info Panel
  getSessionFiles: invoke(RPC_CHANNELS.sessions.GET_FILES),
  getSessionNotes: invoke(RPC_CHANNELS.sessions.GET_NOTES),
  setSessionNotes: invoke(RPC_CHANNELS.sessions.SET_NOTES),
  watchSessionFiles: invoke(RPC_CHANNELS.sessions.WATCH_FILES),
  unwatchSessionFiles: invoke(RPC_CHANNELS.sessions.UNWATCH_FILES),
  onSessionFilesChanged: listener(RPC_CHANNELS.sessions.FILES_CHANGED),

  // Sources
  getSources: invoke(RPC_CHANNELS.sources.GET),
  createSource: invoke(RPC_CHANNELS.sources.CREATE),
  deleteSource: invoke(RPC_CHANNELS.sources.DELETE),
  startSourceOAuth: invoke(RPC_CHANNELS.sources.START_OAUTH),
  saveSourceCredentials: invoke(RPC_CHANNELS.sources.SAVE_CREDENTIALS),
  getSourcePermissionsConfig: invoke(RPC_CHANNELS.sources.GET_PERMISSIONS),
  getWorkspacePermissionsConfig: invoke(RPC_CHANNELS.workspace.GET_PERMISSIONS),
  getDefaultPermissionsConfig: invoke(RPC_CHANNELS.permissions.GET_DEFAULTS),
  onDefaultPermissionsChanged: listener(RPC_CHANNELS.permissions.DEFAULTS_CHANGED),
  // POO-425 U9: settings → 权限 →「已记住的授权」
  listRememberedGrants: invoke(RPC_CHANNELS.permissions.LIST_REMEMBERED_GRANTS),
  deleteRememberedGrant: invoke(RPC_CHANNELS.permissions.DELETE_REMEMBERED_GRANT),
  // POO-474: the same section's「网站」group (website/localSite forever rows)
  listWebsiteGrants: invoke(RPC_CHANNELS.permissions.LIST_WEBSITE_GRANTS),
  deleteWebsiteGrant: invoke(RPC_CHANNELS.permissions.DELETE_WEBSITE_GRANT),
  getMcpTools: invoke(RPC_CHANNELS.sources.GET_MCP_TOOLS),

  // Session content search
  searchSessionContent: invoke(RPC_CHANNELS.sessions.SEARCH_CONTENT),

  // OAuth (server-owned credentials)
  oauthRevoke: invoke(RPC_CHANNELS.oauth.REVOKE),

  // Sources change listener
  onSourcesChanged: listener(RPC_CHANNELS.sources.CHANGED),

  // Skills
  getSkills: invoke(RPC_CHANNELS.skills.GET),
  getSkillsUnfiltered: invoke(RPC_CHANNELS.skills.GET_UNFILTERED),
  getSkillFiles: invoke(RPC_CHANNELS.skills.GET_FILES),
  deleteSkill: invoke(RPC_CHANNELS.skills.DELETE),
  openSkillInEditor: invoke(RPC_CHANNELS.skills.OPEN_EDITOR),
  openSkillInFinder: invoke(RPC_CHANNELS.skills.OPEN_FINDER),
  listManagedSkills: invoke(RPC_CHANNELS.skills.LIST_MANAGED),
  setManagedSkillEnablement: invoke(RPC_CHANNELS.skills.SET_MANAGED_ENABLEMENT),
  onSkillsChanged: listener(RPC_CHANNELS.skills.CHANGED),
  creatorSkillInstall: invoke(RPC_CHANNELS.creatorSkills.INSTALL),
  creatorSkillCancel: invoke(RPC_CHANNELS.creatorSkills.CANCEL),
  creatorSkillUninstall: invoke(RPC_CHANNELS.creatorSkills.UNINSTALL),
  creatorSkillListBackups: invoke(RPC_CHANNELS.creatorSkills.LIST_BACKUPS),
  creatorSkillDeleteBackups: invoke(RPC_CHANNELS.creatorSkills.DELETE_BACKUPS),
  creatorSkillUpdateSafetyStatus: invoke(RPC_CHANNELS.creatorSkills.UPDATE_SAFETY_STATUS),
  creatorSkillIgnoreVersion: invoke(RPC_CHANNELS.creatorSkills.IGNORE_VERSION),
  onCreatorSkillProgress: listener(RPC_CHANNELS.creatorSkills.PROGRESS),

  // Enterprise Project Context (POO-196). codedErrors: the renderer's error
  // mapping branches on the stable pc_*
  // codes, which the context bridge would otherwise erase. The upload is a
  // single RPC (pc:uploadFile) — the renderer hands over a local file path
  // and never sees a transfer URL.
  pcListCapabilities: invokeCoded(RPC_CHANNELS.projectContext.LIST_CAPABILITIES),
  pcGetSummary: invokeCoded(RPC_CHANNELS.projectContext.GET_SUMMARY),
  pcListAssets: invokeCoded(RPC_CHANNELS.projectContext.LIST_ASSETS),
  pcGetAsset: invokeCoded(RPC_CHANNELS.projectContext.GET_ASSET),
  pcUploadFile: invokeCoded(RPC_CHANNELS.projectContext.UPLOAD_FILE),
  // POO-385: the upload engine — main-process streamed size+sha256 (prep),
  // the abort handle, and the throttled progress event stream.
  pcPrepareUpload: invokeCoded(RPC_CHANNELS.projectContext.PREPARE_UPLOAD),
  pcCancelUpload: invokeCoded(RPC_CHANNELS.projectContext.CANCEL_UPLOAD),
  onPcUploadProgress: listener(RPC_CHANNELS.projectContext.UPLOAD_PROGRESS),
  pcUpdateAsset: invokeCoded(RPC_CHANNELS.projectContext.UPDATE_ASSET),
  pcSetConfirmed: invokeCoded(RPC_CHANNELS.projectContext.SET_CONFIRMED),
  pcSetPinned: invokeCoded(RPC_CHANNELS.projectContext.SET_PINNED),
  pcTrashAsset: invokeCoded(RPC_CHANNELS.projectContext.TRASH_ASSET),
  pcRestoreAsset: invokeCoded(RPC_CHANNELS.projectContext.RESTORE_ASSET),
  pcDownloadAsset: invokeCoded(RPC_CHANNELS.projectContext.DOWNLOAD_ASSET),
  pcReadAsset: invokeCoded(RPC_CHANNELS.projectContext.READ_ASSET),
  pcGetPreviewUrl: invokeCoded(RPC_CHANNELS.projectContext.GET_PREVIEW_URL),
  pcSearchAssets: invokeCoded(RPC_CHANNELS.projectContext.SEARCH_ASSETS),
  pcRebuild: invokeCoded(RPC_CHANNELS.projectContext.REBUILD),
  // POO-215 U5: single-asset index retry.
  pcIndexRetry: invokeCoded(RPC_CHANNELS.projectContext.INDEX_RETRY),

  // POO-210 batch upload staging. Transport-layer only — the batch never
  // touches the admin contract; these build the LOCAL entry list the dialog
  // shows (zip unpack / folder scan) and clean the staging directory after.
  pcStageZipBatch: invokeCoded(RPC_CHANNELS.projectContext.STAGE_ZIP_BATCH),
  pcScanFolder: invokeCoded(RPC_CHANNELS.projectContext.SCAN_FOLDER),
  pcStageCleanup: invokeCoded(RPC_CHANNELS.projectContext.STAGE_CLEANUP),

  // POO-261 C2: fact sources, entry family, facts page and digest. The
  // generic invoke passes the input object through verbatim, so C1's new
  // optional passthrough fields (factSource on listAssets, offset on
  // readAsset, scope on searchAssets) ride along without a per-field map.
  pcListAssetVersions: invokeCoded(RPC_CHANNELS.projectContext.LIST_ASSET_VERSIONS),
  pcListFacts: invokeCoded(RPC_CHANNELS.projectContext.LIST_FACTS),
  pcCreateEntry: invokeCoded(RPC_CHANNELS.projectContext.CREATE_ENTRY),
  pcGetEntry: invokeCoded(RPC_CHANNELS.projectContext.GET_ENTRY),
  pcUpdateEntry: invokeCoded(RPC_CHANNELS.projectContext.UPDATE_ENTRY),
  pcDeleteEntry: invokeCoded(RPC_CHANNELS.projectContext.DELETE_ENTRY),
  pcListEntryVersions: invokeCoded(RPC_CHANNELS.projectContext.LIST_ENTRY_VERSIONS),
  pcGetEntryVersion: invokeCoded(RPC_CHANNELS.projectContext.GET_ENTRY_VERSION),
  pcRestoreEntryVersion: invokeCoded(RPC_CHANNELS.projectContext.RESTORE_ENTRY_VERSION),
  pcArchiveEntry: invokeCoded(RPC_CHANNELS.projectContext.ARCHIVE_ENTRY),
  pcUnarchiveEntry: invokeCoded(RPC_CHANNELS.projectContext.UNARCHIVE_ENTRY),
  pcRestoreEntry: invokeCoded(RPC_CHANNELS.projectContext.RESTORE_ENTRY),
  pcRelatedEntries: invokeCoded(RPC_CHANNELS.projectContext.RELATED_ENTRIES),
  pcGetDigest: invokeCoded(RPC_CHANNELS.projectContext.GET_DIGEST),

  // POO-261 C6: fetch ONE file's current version into the on-device project
  // folder (the 「下载到本机」 action). codedErrors carries pc_local_file_failed.
  pcFetchProjectFile: invokeCoded(RPC_CHANNELS.projectContext.FETCH_PROJECT_FILE),
  // POO-260 U-C11: the personal-memory manage page family. Handlers answer
  // STRUCTURED outcomes ({ok,data}|{ok:false,code,message}) so pm_* codes ride
  // the body across the bridge (plain invoke — no coded-error bridging needed;
  // the renderer branches on the outcome shape, 失败三分语义由 handler 保).
  memoryVisibility: invoke(RPC_CHANNELS.memory.VISIBILITY),
  memoryCapabilities: invoke(RPC_CHANNELS.memory.CAPABILITIES),
  memoryGetSettings: invoke(RPC_CHANNELS.memory.GET_SETTINGS),
  memoryUpdateSettings: invoke(RPC_CHANNELS.memory.UPDATE_SETTINGS),
  memoryListEntries: invoke(RPC_CHANNELS.memory.LIST_ENTRIES),
  memoryEntryDetail: invoke(RPC_CHANNELS.memory.ENTRY_DETAIL),
  memoryUpdateEntry: invoke(RPC_CHANNELS.memory.UPDATE_ENTRY),
  memoryTrashEntry: invoke(RPC_CHANNELS.memory.TRASH_ENTRY),
  memoryRestoreEntry: invoke(RPC_CHANNELS.memory.RESTORE_ENTRY),
  memoryRestoreEntryVersion: invoke(RPC_CHANNELS.memory.RESTORE_ENTRY_VERSION),
  memoryListHistory: invoke(RPC_CHANNELS.memory.LIST_HISTORY),
  memoryTrashHistory: invoke(RPC_CHANNELS.memory.TRASH_HISTORY),
  memoryRestoreHistory: invoke(RPC_CHANNELS.memory.RESTORE_HISTORY),
  memoryListSuppressions: invoke(RPC_CHANNELS.memory.LIST_SUPPRESSIONS),
  memoryReleaseSuppression: invoke(RPC_CHANNELS.memory.RELEASE_SUPPRESSION),
  memoryListOrganizeRuns: invoke(RPC_CHANNELS.memory.LIST_ORGANIZE_RUNS),
  // POO-450 U3 (POL-403): the edit lease commands — the structured outcome
  // rides the return value; invokeCoded keeps the exceptional pc_* throws
  // (signin/validation) classable on the renderer side.
  pcEditLease: invokeCoded(RPC_CHANNELS.projectContext.EDIT_LEASE),

  // POO-332: chat-side transfer controls (upload_project_files jobs) —
  // accept-and-return (`started`/`not_found`/`not_running`); the structured
  // result needs no coded-error bridging.
  chatTransferCancel: invoke(RPC_CHANNELS.chatTransfer.CANCEL),
  chatTransferRetry: invoke(RPC_CHANNELS.chatTransfer.RETRY),

  // Enterprise Project Skills (POO-253). codedErrors preserves stable pskill_*
  // wire codes across the Electron context bridge.
  pskillList: invokeCoded(RPC_CHANNELS.projectSkills.LIST),
  // POO-306 D2: the composer's callable-skill directory.
  pskillListCallable: invokeCoded(RPC_CHANNELS.projectSkills.LIST_CALLABLE),
  pskillGetSource: invokeCoded(RPC_CHANNELS.projectSkills.GET_SOURCE),
  pskillGetFiles: invokeCoded(RPC_CHANNELS.projectSkills.GET_FILES),
  pskillCreate: invokeCoded(RPC_CHANNELS.projectSkills.CREATE),
  pskillUpdate: invokeCoded(RPC_CHANNELS.projectSkills.UPDATE),
  pskillDelete: invokeCoded(RPC_CHANNELS.projectSkills.DELETE),
  pskillSetEnablement: invokeCoded(RPC_CHANNELS.projectSkills.SET_ENABLEMENT),
  pskillExport: invokeCoded(RPC_CHANNELS.projectSkills.EXPORT),
  pskillExportAll: invokeCoded(RPC_CHANNELS.projectSkills.EXPORT_ALL),
  pskillImportFromLocal: invokeCoded(RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL),
  pskillListPersonalSkills: invokeCoded(RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS),
  pskillImportFromPersonalSkills: invokeCoded(RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS),
  // POO-253 v2 collaborative editing.
  pskillGetLocalState: invokeCoded(RPC_CHANNELS.projectSkills.GET_LOCAL_STATE),
  pskillSubmitLocalCopy: invokeCoded(RPC_CHANNELS.projectSkills.SUBMIT_LOCAL_COPY),
  pskillDiscardLocalChanges: invokeCoded(RPC_CHANNELS.projectSkills.DISCARD_LOCAL_CHANGES),
  pskillListVersions: invokeCoded(RPC_CHANNELS.projectSkills.LIST_VERSIONS),
  pskillRollbackVersion: invokeCoded(RPC_CHANNELS.projectSkills.ROLLBACK_VERSION),
  pskillListProposals: invokeCoded(RPC_CHANNELS.projectSkills.LIST_PROPOSALS),
  pskillGetProposalFiles: invokeCoded(RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES),
  pskillDecideProposal: invokeCoded(RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL),
  pskillCopySpaceSkillToProject: invokeCoded(RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL),
  onProjectSkillDraftProposed: listener(RPC_CHANNELS.projectSkills.DRAFT_PROPOSED),

  // Enterprise Project Prompts (POO-305). codedErrors preserves stable
  // pprompt_* wire codes across the Electron context bridge (same reason as
  // the pskill block above).
  ppromptList: invokeCoded(RPC_CHANNELS.projectPrompts.LIST),
  ppromptCreate: invokeCoded(RPC_CHANNELS.projectPrompts.CREATE),
  ppromptUpdate: invokeCoded(RPC_CHANNELS.projectPrompts.UPDATE),
  ppromptDelete: invokeCoded(RPC_CHANNELS.projectPrompts.DELETE),
  ppromptSubmitProposal: invokeCoded(RPC_CHANNELS.projectPrompts.SUBMIT_PROPOSAL),
  ppromptListProposals: invokeCoded(RPC_CHANNELS.projectPrompts.LIST_PROPOSALS),
  ppromptDecideProposal: invokeCoded(RPC_CHANNELS.projectPrompts.DECIDE_PROPOSAL),
  onProjectPromptDraftProposed: listener(RPC_CHANNELS.projectPrompts.DRAFT_PROPOSED),

  // Projects & project members (POO-205). codedErrors for the same reason as
  // the pc block: the renderer's recovery copy branches on the stable
  // contract codes (prj_forbidden, prj_not_found,
  // prj_member_not_in_organization, prj_last_owner …) which the context
  // bridge would otherwise erase. Enterprise creation and every invitation
  // flow are RETIRED — projects are lightweight inside the committed
  // organization and members are picked from the organization roster; the
  // committed-organization scope is re-proved in the service on every call.
  pmListProjects: invokeCoded(RPC_CHANNELS.projectMembers.LIST_PROJECTS),
  // POO-537 (POL-397 archive slice): the archive/restore writes and the
  // archived-list read (the renderer's C-02 capability probe rides the list).
  pmArchiveProject: invokeCoded(RPC_CHANNELS.projectMembers.ARCHIVE_PROJECT),
  pmRestoreProject: invokeCoded(RPC_CHANNELS.projectMembers.RESTORE_PROJECT),
  pmListArchivedProjects: invokeCoded(RPC_CHANNELS.projectMembers.LIST_ARCHIVED_PROJECTS),
  pmCreateProject: invokeCoded(RPC_CHANNELS.projectMembers.CREATE_PROJECT),
  pmUpdateProject: invokeCoded(RPC_CHANNELS.projectMembers.UPDATE_PROJECT),
  pmListProjectMembers: invokeCoded(RPC_CHANNELS.projectMembers.LIST_PROJECT_MEMBERS),
  pmAddProjectMembers: invokeCoded(RPC_CHANNELS.projectMembers.ADD_PROJECT_MEMBERS),
  pmUpdateProjectMember: invokeCoded(RPC_CHANNELS.projectMembers.UPDATE_PROJECT_MEMBER),
  pmRemoveProjectMember: invokeCoded(RPC_CHANNELS.projectMembers.REMOVE_PROJECT_MEMBER),
  pmListOrganizationColleagues: invokeCoded(RPC_CHANNELS.projectMembers.LIST_ORGANIZATION_COLLEAGUES),
  // POO-240: the first-entry default-project command. codedErrors for the
  // same reason as the pm block — the scope-gate codes (pm_scope_changed,
  // pm_signin_required, forbidden …) must survive the context bridge; the
  // entry-flow outcomes themselves are structured results.
  pmEnsureDefaultProject: invokeCoded(RPC_CHANNELS.projectMembers.ENSURE_DEFAULT_PROJECT),

  // POO-196 R3 (D6, retained). Same codedErrors discipline: the negotiated
  // list read's recovery copy branches on the stable contract codes
  // (contract_version_unsupported, forbidden …) which the context bridge
  // would otherwise erase.
  pmListProductSpacesR3: invokeCoded(RPC_CHANNELS.projectMembers.LIST_PRODUCT_SPACES_R3),

  // 能力直通 (POO-667 C0): the external-access (extAccess) renderer surface
  // — the pair store management, the global kill switch, the high-risk
  // confirmation answers and the audit tail. Six methods, ALL invokeCoded:
  // the renderer's per-code recovery copy branches on the EXT_ACCESS_* codes
  // (PAIR_EXPIRED / DISABLED / RENDERER_REQUIRED …) which the context bridge
  // would otherwise erase. The CLI-only channels (pairRequest / pairStatus /
  // capabilities / invoke) deliberately have NO renderer entry — they are
  // addressed by the paired CLI, never by the app UI. Handlers arrive with
  // C1; the six listeners below are the push half of the same contract.
  extAccessPairRespond: invokeCoded(RPC_CHANNELS.extAccess.PAIR_RESPOND),
  extAccessListPairs: invokeCoded(RPC_CHANNELS.extAccess.LIST_PAIRS),
  extAccessRevokePair: invokeCoded(RPC_CHANNELS.extAccess.REVOKE_PAIR),
  extAccessSetEnabled: invokeCoded(RPC_CHANNELS.extAccess.SET_ENABLED),
  extAccessConfirmRespond: invokeCoded(RPC_CHANNELS.extAccess.CONFIRM_RESPOND),
  extAccessAuditTail: invokeCoded(RPC_CHANNELS.extAccess.AUDIT_TAIL),
  onExtAccessPairRequested: listener(RPC_CHANNELS.extAccess.PAIR_REQUESTED),
  onExtAccessPairResolved: listener(RPC_CHANNELS.extAccess.PAIR_RESOLVED),
  onExtAccessConfirmRequested: listener(RPC_CHANNELS.extAccess.CONFIRM_REQUESTED),
  onExtAccessConfirmResolved: listener(RPC_CHANNELS.extAccess.CONFIRM_RESOLVED),
  onExtAccessChanged: listener(RPC_CHANNELS.extAccess.CHANGED),
  // 能力直通 (POO-667 C0): the project-directory refresh push — C4's change
  // executors send one after every successful project/member mutation; C3's
  // bridge filters on the payload scope (same push discipline as
  // onConnectorsChanged).
  onProjectMembersChanged: listener(RPC_CHANNELS.projectMembers.CHANGED),

  // Member apps (POO-205, Q7/Q11): each space's "我的应用". The bundle bytes
  // never transit the renderer — create hands over a Main-packaged zip path
  // and the trusted side reads/uploads it. Publish/withdraw act on the
  // committed space only.
  myAppsList: invokeCoded(RPC_CHANNELS.myApps.LIST),
  myAppsCreate: invokeCoded(RPC_CHANNELS.myApps.CREATE),
  myAppsPublish: invokeCoded(RPC_CHANNELS.myApps.PUBLISH),
  myAppsWithdraw: invokeCoded(RPC_CHANNELS.myApps.WITHDRAW),
  myAppsDelete: invokeCoded(RPC_CHANNELS.myApps.DELETE),

  // Statuses
  listStatuses: invoke(RPC_CHANNELS.statuses.LIST),
  reorderStatuses: invoke(RPC_CHANNELS.statuses.REORDER),
  onStatusesChanged: listener(RPC_CHANNELS.statuses.CHANGED),

  // Labels
  listLabels: invoke(RPC_CHANNELS.labels.LIST),
  createLabel: invoke(RPC_CHANNELS.labels.CREATE),
  deleteLabel: invoke(RPC_CHANNELS.labels.DELETE),
  onLabelsChanged: listener(RPC_CHANNELS.labels.CHANGED),

  // LLM connections change listener
  onLlmConnectionsChanged: listener(RPC_CHANNELS.llmConnections.CHANGED),

  // Views
  listViews: invoke(RPC_CHANNELS.views.LIST),
  saveViews: invoke(RPC_CHANNELS.views.SAVE),

  // Tool icon mappings
  getToolIconMappings: invoke(RPC_CHANNELS.toolIcons.GET_MAPPINGS),
  // Real tool-icons.json path (resolved backend-side; follows the config dir, POO-551)
  getToolIconConfigPath: invoke(RPC_CHANNELS.toolIcons.GET_CONFIG_PATH),

  // Workspace images
  readWorkspaceImage: invoke(RPC_CHANNELS.workspace.READ_IMAGE),
  writeWorkspaceImage: invoke(RPC_CHANNELS.workspace.WRITE_IMAGE),

  // Theme
  getAppTheme: invoke(RPC_CHANNELS.theme.GET_APP),
  loadPresetThemes: invoke(RPC_CHANNELS.theme.GET_PRESETS),
  loadPresetTheme: invoke(RPC_CHANNELS.theme.LOAD_PRESET),
  getColorTheme: invoke(RPC_CHANNELS.theme.GET_COLOR_THEME),
  setColorTheme: invoke(RPC_CHANNELS.theme.SET_COLOR_THEME),
  getWorkspaceColorTheme: invoke(RPC_CHANNELS.theme.GET_WORKSPACE_COLOR_THEME),
  setWorkspaceColorTheme: invoke(RPC_CHANNELS.theme.SET_WORKSPACE_COLOR_THEME),
  getAllWorkspaceThemes: invoke(RPC_CHANNELS.theme.GET_ALL_WORKSPACE_THEMES),
  getLogoUrl: invoke(RPC_CHANNELS.logo.GET_URL),
  onAppThemeChange: listener(RPC_CHANNELS.theme.APP_CHANGED),
  broadcastThemePreferences: invoke(RPC_CHANNELS.theme.BROADCAST_PREFERENCES),
  onThemePreferencesChange: listener(RPC_CHANNELS.theme.PREFERENCES_CHANGED),
  broadcastWorkspaceThemeChange: invoke(RPC_CHANNELS.theme.BROADCAST_WORKSPACE_THEME),
  onWorkspaceThemeChange: listener(RPC_CHANNELS.theme.WORKSPACE_THEME_CHANGED),

  // Notifications
  showNotification: invoke(RPC_CHANNELS.notification.SHOW),
  getNotificationsEnabled: invoke(RPC_CHANNELS.notification.GET_ENABLED),
  setNotificationsEnabled: invoke(RPC_CHANNELS.notification.SET_ENABLED),
  getNotificationSoundEnabled: invoke(RPC_CHANNELS.notification.GET_SOUND_ENABLED),
  setNotificationSoundEnabled: invoke(RPC_CHANNELS.notification.SET_SOUND_ENABLED),
  getNotificationSupport: invoke(RPC_CHANNELS.notification.GET_SUPPORT),

  // Error reporting (POO-222 K4)
  getErrorReportingEnabled: invoke(RPC_CHANNELS.errorReporting.GET_ENABLED),
  setErrorReportingEnabled: invoke(RPC_CHANNELS.errorReporting.SET_ENABLED),

  // Input settings
  getAutoCapitalisation: invoke(RPC_CHANNELS.input.GET_AUTO_CAPITALISATION),
  setAutoCapitalisation: invoke(RPC_CHANNELS.input.SET_AUTO_CAPITALISATION),
  getSendMessageKey: invoke(RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY),
  setSendMessageKey: invoke(RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY),
  getSpellCheck: invoke(RPC_CHANNELS.input.GET_SPELL_CHECK),
  setSpellCheck: invoke(RPC_CHANNELS.input.SET_SPELL_CHECK),
  // POO-391 U3: main → renderer push so open composers pick up writes from
  // settings pages (any window) and main-process resets immediately.
  onInputSettingsChange: listener(RPC_CHANNELS.input.CHANGED),

  // Power settings
  getKeepAwakeWhileRunning: invoke(RPC_CHANNELS.power.GET_KEEP_AWAKE),
  setKeepAwakeWhileRunning: invoke(RPC_CHANNELS.power.SET_KEEP_AWAKE),

  // POO-391 U5: launch-at-login (OS login-item registry; main process only)
  getLaunchAtLogin: invoke(RPC_CHANNELS.launchAtLogin.GET),
  setLaunchAtLogin: invoke(RPC_CHANNELS.launchAtLogin.SET),

  // POO-391 U5: restore-default-settings (main-process key deletion + side effects)
  resetSettingsDefaults: invoke(RPC_CHANNELS.settings.RESET_DEFAULTS),

  // Appearance settings
  getRichToolDescriptions: invoke(RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS),
  setRichToolDescriptions: invoke(RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS),

  // Tools settings
  getBrowserToolEnabled: invoke(RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED),
  setBrowserToolEnabled: invoke(RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED),
  getGenerativeUiInlineEnabled: invoke(RPC_CHANNELS.tools.GET_GENERATIVE_UI_INLINE_ENABLED),
  setGenerativeUiInlineEnabled: invoke(RPC_CHANNELS.tools.SET_GENERATIVE_UI_INLINE_ENABLED),
  getGenerativeUiCanvasEnabled: invoke(RPC_CHANNELS.tools.GET_GENERATIVE_UI_CANVAS_ENABLED),
  setGenerativeUiCanvasEnabled: invoke(RPC_CHANNELS.tools.SET_GENERATIVE_UI_CANVAS_ENABLED),
  // POO-391 U3: cached /api/capabilities remote-disable bits for the
  // conversation page's capability toggles.
  getCapabilityGates: invoke(RPC_CHANNELS.tools.GET_CAPABILITY_GATES),

  // Prompt caching & context
  getExtendedPromptCache: invoke(RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE),
  setExtendedPromptCache: invoke(RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE),
  getEnable1MContext: invoke(RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT),
  setEnable1MContext: invoke(RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT),

  // RTK token optimization
  getRtkEnabled: invoke(RPC_CHANNELS.rtk.GET_ENABLED),
  setRtkEnabled: invoke(RPC_CHANNELS.rtk.SET_ENABLED),
  getRtkStatus: invoke(RPC_CHANNELS.rtk.GET_STATUS),
  getRtkGain: invoke(RPC_CHANNELS.rtk.GET_GAIN),

  // Badge
  refreshBadge: invoke(RPC_CHANNELS.badge.REFRESH),
  setDockIconWithBadge: invoke(RPC_CHANNELS.badge.SET_ICON),
  onBadgeDraw: listener(RPC_CHANNELS.badge.DRAW),
  onBadgeDrawWindows: listener(RPC_CHANNELS.badge.DRAW_WINDOWS),

  // Window focus
  getWindowFocusState: invoke(RPC_CHANNELS.window.GET_FOCUS_STATE),
  onWindowFocusChange: listener(RPC_CHANNELS.window.FOCUS_STATE),
  onNotificationNavigate: listener(RPC_CHANNELS.notification.NAVIGATE),
  // POO-468: the in-app 轻提示 push (main → renderer, focused Polo).
  onNotificationNudge: listener(RPC_CHANNELS.notification.NUDGE),

  // Git
  getGitBranch: invoke(RPC_CHANNELS.git.GET_BRANCH),
  checkGitBash: invoke(RPC_CHANNELS.gitbash.CHECK),
  browseForGitBash: invoke(RPC_CHANNELS.gitbash.BROWSE),
  setGitBashPath: invoke(RPC_CHANNELS.gitbash.SET_PATH),

  // Menu actions
  menuQuit: invoke(RPC_CHANNELS.menu.QUIT),
  menuNewWindow: invoke(RPC_CHANNELS.menu.NEW_WINDOW),
  menuMinimize: invoke(RPC_CHANNELS.menu.MINIMIZE),
  menuMaximize: invoke(RPC_CHANNELS.menu.MAXIMIZE),
  menuZoomIn: invoke(RPC_CHANNELS.menu.ZOOM_IN),
  menuZoomOut: invoke(RPC_CHANNELS.menu.ZOOM_OUT),
  menuZoomReset: invoke(RPC_CHANNELS.menu.ZOOM_RESET),
  menuToggleDevTools: invoke(RPC_CHANNELS.menu.TOGGLE_DEV_TOOLS),
  menuUndo: invoke(RPC_CHANNELS.menu.UNDO),
  menuRedo: invoke(RPC_CHANNELS.menu.REDO),
  menuCut: invoke(RPC_CHANNELS.menu.CUT),
  menuCopy: invoke(RPC_CHANNELS.menu.COPY),
  menuPaste: invoke(RPC_CHANNELS.menu.PASTE),
  menuSelectAll: invoke(RPC_CHANNELS.menu.SELECT_ALL),

  // UI zoom (POO-391 U4) — persisted zoom truth in the main process
  getUiZoomLevel: invoke(RPC_CHANNELS.uiZoom.GET),
  setUiZoomLevel: invoke(RPC_CHANNELS.uiZoom.SET),
  onUiZoomChange: listener(RPC_CHANNELS.uiZoom.CHANGED),

  // Browser pane management
  'browserPane.create': invoke(RPC_CHANNELS.browserPane.CREATE),
  'browserPane.destroy': invoke(RPC_CHANNELS.browserPane.DESTROY),
  'browserPane.list': invoke(RPC_CHANNELS.browserPane.LIST),
  'browserPane.navigate': invoke(RPC_CHANNELS.browserPane.NAVIGATE),
  'browserPane.goBack': invoke(RPC_CHANNELS.browserPane.GO_BACK),
  'browserPane.goForward': invoke(RPC_CHANNELS.browserPane.GO_FORWARD),
  'browserPane.reload': invoke(RPC_CHANNELS.browserPane.RELOAD),
  'browserPane.stop': invoke(RPC_CHANNELS.browserPane.STOP),
  'browserPane.focus': invoke(RPC_CHANNELS.browserPane.FOCUS),
  'browserPane.embed': invoke(RPC_CHANNELS.browserPane.EMBED),
  'browserPane.detachToPopup': invoke(RPC_CHANNELS.browserPane.DETACH_TO_POPUP),
  'browserPane.setEmbedBounds': invoke(RPC_CHANNELS.browserPane.SET_EMBED_BOUNDS),
  'browserPane.unembed': invoke(RPC_CHANNELS.browserPane.UNEMBED),
  // POO-198: sidebar native views yield while window DOM covers the pane.
  'browserPane.setEmbedOcclusion': invoke(RPC_CHANNELS.browserPane.SET_EMBED_OCCLUSION),
  'browserPane.setElementPicking': invoke(RPC_CHANNELS.browserPane.SET_ELEMENT_PICKING),
  'browserPane.emptyStateLaunch': invoke(RPC_CHANNELS.browserPane.LAUNCH),
  // POO-265 U7: page search on the embedded page view.
  'browserPane.findInPage': invoke(RPC_CHANNELS.browserPane.FIND_IN_PAGE),
  'browserPane.stopFindInPage': invoke(RPC_CHANNELS.browserPane.STOP_FIND_IN_PAGE),
  'browserPane.onFindResult': listener(RPC_CHANNELS.browserPane.FIND_RESULT),
  'browserPane.onStateChanged': listener(RPC_CHANNELS.browserPane.STATE_CHANGED),
  'browserPane.onRemoved': listener(RPC_CHANNELS.browserPane.REMOVED),
  'browserPane.onInteracted': listener(RPC_CHANNELS.browserPane.INTERACTED),
  'browserPane.onOpenRequested': listener(RPC_CHANNELS.browserPane.OPEN_REQUESTED),
  'browserPane.onElementPickerEvent': listener(RPC_CHANNELS.browserPane.ELEMENT_PICKER_EVENT),
  // product-closure U11: terminal download outcome for the renderer toast.
  'browserPane.onDownloadEvent': listener(RPC_CHANNELS.browserPane.DOWNLOAD_EVENT),
  // product-closure U12: explicit logout/teardown — destroy every browser
  // pane instance AND clear the shared partition's storage data. Top-level
  // key (no dot) so electronAPI exposes `browserPaneDestroyAll()` directly.
  browserPaneDestroyAll: invoke(RPC_CHANNELS.browserPane.DESTROY_ALL),

  // Browser area (POO-265 U2) — main holds the area truth; the renderer
  // mirrors it. Every entry uses coded errors: ownership violations surface
  // as BROWSER_INSTANCE_NOT_OWNED instead of a generic HANDLER_ERROR.
  // Later units append here: U5 canvas tabs, U6 popout, U8 files.
  'browserArea.list': invoke(RPC_CHANNELS.browserArea.LIST),
  'browserArea.openUrl': invokeCoded(RPC_CHANNELS.browserArea.OPEN_URL),
  'browserArea.openNewTab': invokeCoded(RPC_CHANNELS.browserArea.OPEN_NEW_TAB),
  // POO-265 U5: canvas tab open + pin forward.
  'browserArea.openCanvasTab': invokeCoded(RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB),
  'browserArea.pinCanvasTab': invokeCoded(RPC_CHANNELS.browserArea.PIN_CANVAS_TAB),
  'browserArea.activateTab': invokeCoded(RPC_CHANNELS.browserArea.ACTIVATE_TAB),
  'browserArea.closeTab': invokeCoded(RPC_CHANNELS.browserArea.CLOSE_TAB),
  'browserArea.restoreClosedTab': invokeCoded(RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB),
  'browserArea.moveTab': invokeCoded(RPC_CHANNELS.browserArea.MOVE_TAB),
  'browserArea.setCollapsed': invokeCoded(RPC_CHANNELS.browserArea.SET_COLLAPSED),
  'browserArea.setActiveSession': invokeCoded(RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION),
  'browserArea.setAreaFocus': invokeCoded(RPC_CHANNELS.browserArea.SET_AREA_FOCUS),
  'browserArea.setControlSupported': invokeCoded(RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED),
  // POO-265 U6: the independent-window carrier requests.
  'browserArea.popOut': invokeCoded(RPC_CHANNELS.browserArea.POP_OUT),
  'browserArea.returnToSidebar': invokeCoded(RPC_CHANNELS.browserArea.RETURN_TO_SIDEBAR),
  'browserArea.focusPopout': invokeCoded(RPC_CHANNELS.browserArea.FOCUS_POPOUT),
  // POO-265 U7: area shortcut nudges (find bar / address bar).
  'browserArea.onFindRequested': listener(RPC_CHANNELS.browserArea.FIND_REQUESTED),
  'browserArea.onFocusAddressRequested': listener(RPC_CHANNELS.browserArea.FOCUS_ADDRESS),
  // POO-585 (plan §2.4): the viewer zoom nudge (built-in-viewer file tabs).
  'browserArea.onZoomRequested': listener(RPC_CHANNELS.browserArea.ZOOM_REQUESTED),
  'browserArea.onStateChanged': listener(RPC_CHANNELS.browserArea.STATE_CHANGED),
  'browserArea.onRemoved': listener(RPC_CHANNELS.browserArea.REMOVED),
  'browserArea.onFlashTab': listener(RPC_CHANNELS.browserArea.FLASH_TAB),
  // POO-265 U3a: agent browser-control mode mirror (server-pushed broadcast).
  'browserArea.onControlChanged': listener(RPC_CHANNELS.browserArea.CONTROL_CHANGED),
  // POO-265 U8: file tabs (Spec D9) — open with scope/sensitive validation;
  // the fallback broadcast serves chat clicks and in-page trusted clicks.
  'browserArea.openFile': invokeCoded(RPC_CHANNELS.browserArea.OPEN_FILE),
  'browserArea.onFileFallback': listener(RPC_CHANNELS.browserArea.FILE_FALLBACK),

  // Canvas pane popout (POO-135 验收修复 SB-CANVAS-OUT)
  'canvasPane.embed': invoke(RPC_CHANNELS.canvasPane.EMBED),
  'canvasPane.unembed': invoke(RPC_CHANNELS.canvasPane.UNEMBED),
  // POO-198: sidebar native views yield while window DOM covers the pane.
  'canvasPane.setEmbedOcclusion': invoke(RPC_CHANNELS.canvasPane.SET_EMBED_OCCLUSION),
  'canvasPane.hide': invoke(RPC_CHANNELS.canvasPane.HIDE),
  'canvasPane.destroy': invoke(RPC_CHANNELS.canvasPane.DESTROY),
  'canvasPane.release': invoke(RPC_CHANNELS.canvasPane.RELEASE),
  'canvasPane.detachToPopup': invoke(RPC_CHANNELS.canvasPane.DETACH_TO_POPUP),
  'canvasPane.attachFromPopup': invoke(RPC_CHANNELS.canvasPane.ATTACH_FROM_POPUP),
  'canvasPane.focus': invoke(RPC_CHANNELS.canvasPane.FOCUS),
  // POO-341: reload one app's carrier page (canvas tab ⋯ menu 刷新).
  'canvasPane.reload': invoke(RPC_CHANNELS.canvasPane.RELOAD),
  'canvasPane.onStateChanged': listener(RPC_CHANNELS.canvasPane.STATE_CHANGED),

  // LLM Connections
  listLlmConnections: invoke(RPC_CHANNELS.llmConnections.LIST),
  listLlmConnectionsWithStatus: invoke(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS),
  getLlmConnection: invoke(RPC_CHANNELS.llmConnections.GET),
  getLlmConnectionApiKey: invoke(RPC_CHANNELS.llmConnections.GET_API_KEY),
  saveLlmConnection: invoke(RPC_CHANNELS.llmConnections.SAVE),
  deleteLlmConnection: invoke(RPC_CHANNELS.llmConnections.DELETE),
  testLlmConnection: invoke(RPC_CHANNELS.llmConnections.TEST),
  setDefaultLlmConnection: invoke(RPC_CHANNELS.llmConnections.SET_DEFAULT),
  setWorkspaceDefaultLlmConnection: invoke(RPC_CHANNELS.llmConnections.SET_WORKSPACE_DEFAULT),

  // Automations
  getAutomations: invoke(RPC_CHANNELS.automations.GET),
  testAutomation: invoke(RPC_CHANNELS.automations.TEST),
  setAutomationEnabled: invoke(RPC_CHANNELS.automations.SET_ENABLED),
  duplicateAutomation: invoke(RPC_CHANNELS.automations.DUPLICATE),
  deleteAutomation: invoke(RPC_CHANNELS.automations.DELETE),
  getAutomationHistory: invoke(RPC_CHANNELS.automations.GET_HISTORY),
  getAutomationLastExecuted: invoke(RPC_CHANNELS.automations.GET_LAST_EXECUTED),
  replayAutomation: invoke(RPC_CHANNELS.automations.REPLAY),
  onAutomationsChanged: listener(RPC_CHANNELS.automations.CHANGED),

  // POO-496: 项目里的自动任务（定义存服务端，LOCAL_ONLY 通道转发给
  // server-core 的 project-automations handler，admin 访问在那侧完成）
  createProjectAutomation: invoke(RPC_CHANNELS.automations.CREATE),
  updateProjectAutomation: invoke(RPC_CHANNELS.automations.UPDATE),
  runProjectAutomationNow: invoke(RPC_CHANNELS.automations.RUN_NOW),
  listProjectAutomations: invoke(RPC_CHANNELS.automations.LIST_PROJECT),
  claimProjectAutomationRun: invoke(RPC_CHANNELS.automations.CLAIM_RUN),
  // POO-497 PA-UI (W5-a): paged run-record read for the full record view.
  listProjectAutomationRecords: invoke(RPC_CHANNELS.automations.LIST_RECORDS),

  // Resources (cross-workspace export/import)
  exportResources: invoke(RPC_CHANNELS.resources.EXPORT),
  importResources: invoke(RPC_CHANNELS.resources.IMPORT),

  // Messaging gateway
  getMessagingConfig: invoke(RPC_CHANNELS.messaging.GET_CONFIG),
  updateMessagingConfig: invoke(RPC_CHANNELS.messaging.UPDATE_CONFIG),
  testTelegramToken: invoke(RPC_CHANNELS.messaging.TEST_TELEGRAM),
  saveTelegramToken: invoke(RPC_CHANNELS.messaging.SAVE_TELEGRAM),
  testLarkCredentials: invoke(RPC_CHANNELS.messaging.TEST_LARK),
  saveLarkCredentials: invoke(RPC_CHANNELS.messaging.SAVE_LARK),
  disconnectMessagingPlatform: invoke(RPC_CHANNELS.messaging.DISCONNECT),
  forgetMessagingPlatform: invoke(RPC_CHANNELS.messaging.FORGET),
  getMessagingBindings: invoke(RPC_CHANNELS.messaging.GET_BINDINGS),
  generateMessagingPairingCode: invoke(RPC_CHANNELS.messaging.GENERATE_CODE),
  generateMessagingSupergroupCode: invoke(RPC_CHANNELS.messaging.GENERATE_SUPERGROUP_CODE),
  getMessagingSupergroup: invoke(RPC_CHANNELS.messaging.GET_SUPERGROUP),
  unbindMessagingSupergroup: invoke(RPC_CHANNELS.messaging.UNBIND_SUPERGROUP),
  unbindMessagingSession: invoke(RPC_CHANNELS.messaging.UNBIND),
  unbindMessagingBinding: invoke(RPC_CHANNELS.messaging.UNBIND_BINDING),
  onMessagingBindingChanged: listener(RPC_CHANNELS.messaging.BINDING_CHANGED),
  onMessagingPlatformStatus: listener(RPC_CHANNELS.messaging.PLATFORM_STATUS),
  startWhatsAppConnect: invoke(RPC_CHANNELS.messaging.WA_START_CONNECT),
  submitWhatsAppPhone: invoke(RPC_CHANNELS.messaging.WA_SUBMIT_PHONE),
  onWhatsAppEvent: listener(RPC_CHANNELS.messaging.WA_UI_EVENT),
  // WeChat (ClawBot/iLink, POO-486 U4)
  startWechatConnect: invoke(RPC_CHANNELS.messaging.WECHAT_START_CONNECT),
  onWechatEvent: listener(RPC_CHANNELS.messaging.WECHAT_UI_EVENT),

  // Messaging access control (Phase 3)
  getMessagingPlatformOwners: invoke(RPC_CHANNELS.messaging.GET_PLATFORM_OWNERS),
  setMessagingPlatformOwners: invoke(RPC_CHANNELS.messaging.SET_PLATFORM_OWNERS),
  getMessagingPlatformAccessMode: invoke(RPC_CHANNELS.messaging.GET_PLATFORM_ACCESS_MODE),
  setMessagingPlatformAccessMode: invoke(RPC_CHANNELS.messaging.SET_PLATFORM_ACCESS_MODE),
  getMessagingPendingSenders: invoke(RPC_CHANNELS.messaging.GET_PENDING_SENDERS),
  dismissMessagingPendingSender: invoke(RPC_CHANNELS.messaging.DISMISS_PENDING_SENDER),
  allowMessagingPendingSender: invoke(RPC_CHANNELS.messaging.ALLOW_PENDING_SENDER),
  setMessagingBindingAccess: invoke(RPC_CHANNELS.messaging.SET_BINDING_ACCESS),
  onMessagingPendingChanged: listener(RPC_CHANNELS.messaging.PENDING_CHANGED),
} satisfies ChannelMap
