/**
 * RPC channel names — organized by domain namespace.
 * Wire-format strings (values) are the stable API contract.
 * Key paths are internal and may be reorganized freely.
 */
export const RPC_CHANNELS = {
  remote: {
    TEST_CONNECTION: 'remote:testConnection',
  },
  server: {
    GET_WORKSPACES: 'server:getWorkspaces',
    CREATE_WORKSPACE: 'server:createWorkspace',
    GET_STATUS: 'server:getStatus',
    GET_HEALTH: 'server:getHealth',
    GET_ACTIVE_SESSIONS: 'server:getActiveSessions',
    SHUTTING_DOWN: 'server:shuttingDown',
    STATUS_CHANGED: 'server:statusChanged',
    HOME_DIR: 'server:homeDir',
  },
  sessions: {
    GET: 'sessions:get',
    GET_UNREAD_SUMMARY: 'sessions:getUnreadSummary',
    MARK_ALL_READ: 'sessions:markAllRead',
    UNREAD_SUMMARY_CHANGED: 'sessions:unreadSummaryChanged',
    // POO-467: bell panel aggregate (needs / fresh / seen / running) + its
    // push channel + the seen-ledger write. Seen state is authoritative in
    // the main process (D9) so the badge survives window close.
    GET_NOTIFICATION_CENTER: 'sessions:getNotificationCenter',
    NOTIFICATION_CENTER_CHANGED: 'sessions:notificationCenterChanged',
    MARK_NOTIFICATIONS_SEEN: 'sessions:markNotificationsSeen',
    /** POO-468: renderer → main display-name registry (sessionId →
     *  {projectName, sessionName}) so the reminder decider can title system
     *  notifications with the project name (Q9B) — the main process has no
     *  project names of its own. In-memory; survives window close. */
    REGISTER_DISPLAY_NAMES: 'sessions:registerDisplayNames',
    CREATE: 'sessions:create',
    // POO-438: the renderer's project new-conversation page asks the local
    // server to pre-spawn ONE managed-desktop assistant subprocess so the
    // first send can adopt it. No payload, no result data — best-effort by
    // contract (every failure is swallowed server-side).
    PREWARM_AGENT: 'sessions:prewarmAgent',
    CREATE_EDIT_POPOVER_SESSION: 'sessions:createEditPopoverSession',
    DELETE: 'sessions:delete',
    GET_MESSAGES: 'sessions:getMessages',
    SEND_MESSAGE: 'sessions:sendMessage',
    CANCEL: 'sessions:cancel',
    // POO-265 U3a (decision E): user take-over / stop / hand-back of the
    // assistant's browser use for the current turn. Server-side authority;
    // assertions mirror CANCEL (session scope + trusted-scope CAS).
    BROWSER_CONTROL: 'sessions:browserControl',
    KILL_SHELL: 'sessions:killShell',
    RESPOND_TO_PERMISSION: 'sessions:respondToPermission',
    RESPOND_TO_CREDENTIAL: 'sessions:respondToCredential',
    RESPOND_TO_QUESTION: 'sessions:respondToQuestion',
    GET_EDIT_POPOVER_PENDING_QUESTION: 'sessions:getEditPopoverPendingQuestion',
    COMMAND: 'sessions:command',
    GET_PENDING_PLAN_EXECUTION: 'sessions:getPendingPlanExecution',
    GET_PERMISSION_MODE_STATE: 'sessions:getPermissionModeState',
    // POO-134: read-only hydration pull for the session's Goal projection —
    // late joiners converge with the event stream via the same per-session
    // monotonic revision; never mutates anything.
    GET_GOAL_PROJECTION: 'sessions:goalProjection',
    // POO-481 U4: read-only hydration pull for the session's plan (task
    // list) projection — same shape of contract as the goal pull above.
    GET_PLAN_PROJECTION: 'sessions:planProjection',
    EVENT: 'session:event',
    GET_MODEL: 'session:getModel',
    SET_MODEL: 'session:setModel',
    GET_FILES: 'sessions:getFiles',
    GET_NOTES: 'sessions:getNotes',
    SET_NOTES: 'sessions:setNotes',
    WATCH_FILES: 'sessions:watchFiles',
    UNWATCH_FILES: 'sessions:unwatchFiles',
    FILES_CHANGED: 'sessions:filesChanged',
    SEARCH_CONTENT: 'sessions:searchContent',
    EXPORT: 'sessions:export',
    IMPORT: 'sessions:import',
    EXPORT_REMOTE_TRANSFER: 'sessions:exportRemoteTransfer',
    IMPORT_REMOTE_TRANSFER: 'sessions:importRemoteTransfer',
    // POO-240 P9: personal-history migration into the default project. Runs in
    // whichever runtime owns the session store, so it is REMOTE_ELIGIBLE (see
    // routing.ts). The constant and contract land with the enterprise-side
    // unit; the handler arrives with the personal-side unit (U4).
    MIGRATE_PERSONAL_HISTORY: 'sessions:migratePersonalHistory',
  },
  transfer: {
    START: 'transfer:start',
    CHUNK: 'transfer:chunk',
    COMMIT: 'transfer:commit',
    ABORT: 'transfer:abort',
  },
  tasks: {
    GET_OUTPUT: 'tasks:getOutput',
  },
  workspaces: {
    GET: 'workspaces:get',
    CREATE: 'workspaces:create',
    CHECK_SLUG: 'workspaces:checkSlug',
    UPDATE_REMOTE: 'workspaces:updateRemote',
    /** POO-576/579 (review 2): the renderer PULLS the parked workspace-config
     * recovery notice once per window mount — Main returns it and clears it
     * (one-shot, pull beats the old push+retimer that lost notices on slow
     * renderer boots). Payload: WorkspacesRecoveryNotice | null. */
    RECOVERY_TAKE: 'workspaces:recoveryTake',
  },
  window: {
    GET_WORKSPACE: 'window:getWorkspace',
    GET_MODE: 'window:getMode',
    GET_LAUNCH_CONTEXT: 'window:getLaunchContext',
    REPORT_WORKBENCH_READY: 'window:reportWorkbenchReady',
    OPEN_WORKSPACE: 'window:openWorkspace',
    OPEN_SESSION_IN_NEW_WINDOW: 'window:openSessionInNewWindow',
    SWITCH_WORKSPACE: 'window:switchWorkspace',
    CLOSE: 'window:close',
    CLOSE_REQUESTED: 'window:closeRequested',
    CONFIRM_CLOSE: 'window:confirmClose',
    CANCEL_CLOSE: 'window:cancelClose',
    SET_TRAFFIC_LIGHTS: 'window:setTrafficLights',
    FOCUS_STATE: 'window:focusState',
    GET_FOCUS_STATE: 'window:getFocusState',
  },
  file: {
    READ: 'file:read',
    READ_DATA_URL: 'file:readDataUrl',
    READ_PREVIEW_DATA_URL: 'file:readPreviewDataUrl',
    READ_BINARY: 'file:readBinary',
    // POO-304 (D8): the Office preview's TEXT VERSION — the client's existing
    // markitdown-js document-to-text capability behind a bounded handler
    // (validateFilePath → 100 MB cap → 20 s timeout → 2 M char cap). The only
    // NEW channel this card adds; runs LOCAL (local files, local converter).
    EXTRACT_DOCUMENT_TEXT: 'file:extract-document-text',
    // POO-450 (U2): the right-sidebar file editor's write surface. BOTH are
    // LOCAL_ONLY and funnel every write (self-save / AI edit / undo / restore
    // / merge) through one trusted-side pipeline — per-file lock, rev check,
    // local history, grant gate. Structured result unions, never throws with
    // details (the context bridge strips them).
    WRITE_TEXT: 'file:writeText',
    EDIT: 'file:edit',
    // POO-449 (U10 / UEV-12): legacy Office → modern format CONVERSION. The
    // renderer hands over a LOCAL absolute source path ONLY — the output path,
    // file name and directory are decided by the trusted server-core handler
    // (products land under the app's userData `legacy-office-converted/`),
    // so this is not a general renderer-write channel. Runs LOCAL (local
    // files, local converters).
    CONVERT_LEGACY_OFFICE: 'file:convert-legacy-office',
    OPEN_DIALOG: 'file:openDialog',
    READ_ATTACHMENT: 'file:readAttachment',
    READ_USER_ATTACHMENT: 'file:readUserAttachment',
    STORE_ATTACHMENT: 'file:storeAttachment',
    GENERATE_THUMBNAIL: 'file:generateThumbnail',
    // POO-330 (D1): the path-based attachment flow. The renderer hands over the
    // LOCAL POSITION of a file (OS drag-drop / file-picker path); the server
    // streams it into the session attachment dir. The base64 channels above are
    // untouched — positions never enter them. Both are LOCAL_ONLY: the paths
    // are the user's local-machine paths, meaningless on a remote filesystem.
    DESCRIBE_ATTACHMENT: 'file:describeAttachment',
    STORE_ATTACHMENT_BY_PATH: 'file:storeAttachmentByPath',
  },
  fs: {
    SEARCH: 'fs:search',
    LIST_DIRECTORY: 'fs:listDirectory',
  },
  debug: {
    LOG: 'debug:log',
  },
  theme: {
    GET_SYSTEM_PREFERENCE: 'theme:getSystemPreference',
    SYSTEM_CHANGED: 'theme:systemChanged',
    APP_CHANGED: 'theme:appChanged',
    GET_APP: 'theme:getApp',
    GET_PRESETS: 'theme:getPresets',
    LOAD_PRESET: 'theme:loadPreset',
    GET_COLOR_THEME: 'theme:getColorTheme',
    SET_COLOR_THEME: 'theme:setColorTheme',
    BROADCAST_PREFERENCES: 'theme:broadcastPreferences',
    PREFERENCES_CHANGED: 'theme:preferencesChanged',
    GET_WORKSPACE_COLOR_THEME: 'theme:getWorkspaceColorTheme',
    SET_WORKSPACE_COLOR_THEME: 'theme:setWorkspaceColorTheme',
    GET_ALL_WORKSPACE_THEMES: 'theme:getAllWorkspaceThemes',
    BROADCAST_WORKSPACE_THEME: 'theme:broadcastWorkspaceTheme',
    WORKSPACE_THEME_CHANGED: 'theme:workspaceThemeChanged',
  },
  system: {
    VERSIONS: 'system:versions',
    HOME_DIR: 'system:homeDir',
    IS_DEBUG_MODE: 'system:isDebugMode',
  },
  update: {
    CHECK: 'update:check',
    GET_INFO: 'update:getInfo',
    INSTALL: 'update:install',
    DISMISS: 'update:dismiss',
    GET_DISMISSED: 'update:getDismissed',
    AVAILABLE: 'update:available',
    DOWNLOAD_PROGRESS: 'update:downloadProgress',
    // POO-391 U6: the「自动更新」toggle (config key autoUpdateEnabled) and the
    // manual download for when it is off — found updates stay in the
    // 'available' state until the user clicks download on the About page.
    GET_AUTO_UPDATE_ENABLED: 'update:getAutoUpdateEnabled',
    SET_AUTO_UPDATE_ENABLED: 'update:setAutoUpdateEnabled',
    DOWNLOAD: 'update:download',
  },
  shell: {
    OPEN_URL: 'shell:openUrl',
    OPEN_FILE: 'shell:openFile',
    SHOW_IN_FOLDER: 'shell:showInFolder',
  },
  menu: {
    NEW_CHAT: 'menu:newChat',
    NEW_WINDOW: 'menu:newWindow',
    NEW_WINDOW_FAILED: 'menu:newWindowFailed',
    // POO-392 U4 / POO-289: the mac native menu's Close Tab leaf — ⌘W stays
    // renderer-owned (registerAccelerator:false), the leaf's click is relayed
    // so the menu path and the key path run the same close-tab code.
    CLOSE_TAB: 'menu:closeTab',
    OPEN_SETTINGS: 'menu:openSettings',
    KEYBOARD_SHORTCUTS: 'menu:keyboardShortcuts',
    TOGGLE_SESSION_LIST: 'menu:toggleSessionList',
    TOGGLE_SIDEBAR: 'menu:toggleSidebar',
    QUIT: 'menu:quit',
    MINIMIZE: 'menu:minimize',
    MAXIMIZE: 'menu:maximize',
    ZOOM_IN: 'menu:zoomIn',
    ZOOM_OUT: 'menu:zoomOut',
    ZOOM_RESET: 'menu:zoomReset',
    TOGGLE_DEV_TOOLS: 'menu:toggleDevTools',
    UNDO: 'menu:undo',
    REDO: 'menu:redo',
    CUT: 'menu:cut',
    COPY: 'menu:copy',
    PASTE: 'menu:paste',
    SELECT_ALL: 'menu:selectAll',
  },
  // POO-391 U4: persisted UI zoom (「界面大小」). Main-process only — the zoom
  // truth lives in the Electron main process (window-zoom clamp range, config
  // persistence, per-window application), so all three stay LOCAL_ONLY.
  uiZoom: {
    GET: 'uiZoom:get',
    SET: 'uiZoom:set',
    /** Main → renderer push after every zoom change (payload: the new level). */
    CHANGED: 'uiZoom:changed',
  },
  deeplink: {
    NAVIGATE: 'deeplink:navigate',
    ACTION_RESULT: 'deeplink:action-result',
  },
  tabBrowser: {
    GET_APPS: 'tab-browser:getApps',
    SAVE_APPS: 'tab-browser:saveApps',
  },
  // POO-612 (C5a) 子智能体一期·本地 RPC 面：设置页「子智能体」的增改停删
  // 数据通道。设备级自建档（~/.polo-ai/user-sub-agents.json）与生效官方清单
  // 都在本机、登出窗口照读（POO-583 Q21＝A），handler 不做 scope 推导，所以
  // 整组 LOCAL_ONLY（见 routing.ts）。新族不扩旧的 brain-library:*（旧通道
  // 随脑库页下线由 R1 退役）。
  subAgents: {
    LIST: 'sub-agents:list',
    SAVE: 'sub-agents:save',
    SET_ENABLED: 'sub-agents:set-enabled',
    DELETE: 'sub-agents:delete',
  },
  // POO-259: 「积分与用量」embedded as a Polo tab. Entry resolution reads the
  // payment partition's `organization_session` cookie and the theme switch
  // writes the `polo_theme` cookie the page reads — both act on the local
  // Electron session's partition cookies, so both stay LOCAL_ONLY
  // (see routing.ts).
  paymentCenter: {
    RESOLVE_ENTRY: 'payment-center:resolveEntry',
    SET_THEME: 'payment-center:setTheme',
  },
  // POO-486 U0: connector market (「连接器」tab). Instance state lives in the
  // device-local store (~/.polo-ai/connectors/{accountId}.json) and the
  // trusted scope is derived Main-side per call, so the whole family stays
  // LOCAL_ONLY (see routing.ts). U0 flips local instance state only; the
  // real connect flows arrive with U2+.
  connectors: {
    GET: 'connectors:get',
    CONNECT: 'connectors:connect',
    DISCONNECT: 'connectors:disconnect',
    /** POO-513 U6 (FCHAT-04): the connected-but-unclaimed card's one-time
     * claim code — issued for the CALLING scope, 10-minute TTL, one-shot,
     * rate-limited; null when the row is claimed/not connected/non-messaging. */
    CLAIM_CODE: 'connectors:claimCode',
    /** POO-635 card B: connect ONE 应用连接 (tool connector) seat — the
     * renderer hands the seat id + its wizard field values; Main validates,
     * materializes the transport request, probes the real endpoint and (only
     * on success) writes the credential + the connected row. */
    CONNECT_TOOL: 'connectors:connectTool',
    /** POO-635 card B: the oauth-seat sub-flow — Main opens the browser, the
     * localhost callback lands the code, and the promise resolves when the
     * token exchange finished and validation may run (评审修订 8: resolve =
     * 授权完成进入校验步, reject = user cancel or chain failure). */
    START_TOOL_OAUTH: 'connectors:startToolOAuth',
    /** POO-635 card B: cancel the in-flight oauth sub-flow of ONE seat —
     * rejects its pending callback promise and stops the flow. */
    CANCEL_TOOL_OAUTH: 'connectors:cancelToolOAuth',
    /** Main → renderer push after every instance change (payload:
     * ConnectorInstancesChanged — the full scope instance list). */
    CHANGED: 'connectors:changed',
  },
  genui: {
    // Canvas app (generate_app) pin audit. Main derives the session directory
    // path itself and validates the bundle path before appending audit.jsonl —
    // the renderer never names a writable path.
    AUDIT_APP_PIN: 'genui:auditAppPin',
    // POO-103: canvas card mount/unmount registration for the ui-event
    // two-dimensional ownership model. Main only honors a registration whose
    // guest webContents it observed attaching itself (webview-security) —
    // the renderer reports ids, Main verifies them.
    REGISTER_UI_CARD: 'genui:registerUiCard',
    UNREGISTER_UI_CARD: 'genui:unregisterUiCard',
    // POO-104 publish chain: Main packages the session-local canvas app into
    // the upload payload (zip, root layout) behind the same trust anchors as
    // the pin audit. The payload crosses this channel once, renderer → Main
    // never — Main hands the packaged bytes BACK to the caller, which submits
    // them through the existing admin.PUBLISH_CREATOR_APP chain.
    PUBLISH_APP_AS_ARTIFACT: 'genui:publishAppArtifact',
  },
  localApps: {
    GET_HOST_INFO: 'local-apps:getHostInfo',
    INSTALL: 'local-apps:install',
    INSTALL_PRODUCT_SPACE_BUNDLE: 'local-apps:installProductSpaceBundle',
    GET_PRODUCT_SPACE_INSTALL_STATES: 'local-apps:getProductSpaceInstallStates',
    GET_PRODUCT_SPACE_WITHDRAWN_INSTALL_STATES: 'local-apps:getProductSpaceWithdrawnInstallStates',
    UNINSTALL_PRODUCT_SPACE_BUNDLE: 'local-apps:uninstallProductSpaceBundle',
    CANCEL_INSTALL: 'local-apps:cancelInstall',
    START: 'local-apps:start',
    STOP: 'local-apps:stop',
    RESTART: 'local-apps:restart',
    UNINSTALL: 'local-apps:uninstall',
    SET_AVAILABLE_RELEASE: 'local-apps:setAvailableRelease',
    GET_INSTALLED_APPS: 'local-apps:getInstalledApps',
    GET_RUNTIME_STATUS: 'local-apps:getRuntimeStatus',
    GET_RUNTIME_STATUSES: 'local-apps:getRuntimeStatuses',
    RESOLVE_REMOTE_URL: 'local-apps:resolveRemoteUrl',
    GET_LOGS: 'local-apps:getLogs',
  },
  auth: {
    LOGOUT: 'auth:logout',
    SHOW_LOGOUT_CONFIRMATION: 'auth:showLogoutConfirmation',
    SHOW_DELETE_SESSION_CONFIRMATION: 'auth:showDeleteSessionConfirmation',
  },
  credentials: {
    HEALTH_CHECK: 'credentials:healthCheck',
    /** POO-225: back up the device's unreadable credential file and rebuild it. */
    BACKUP_AND_RESET: 'credentials:backupAndReset',
    /** POO-225: readability of the device's own credential file (local only). */
    INSPECT_STORE: 'credentials:inspectStore',
  },
  support: {
    /** POO-226: assemble the feedback package (log tail, failures) for the
     * preview; the renderer shows exactly what this returns (local only). */
    PREVIEW_REPORT: 'support:previewReport',
    /** POO-226: submit the previewed package to the admin's support route. */
    SUBMIT_REPORT: 'support:submitReport',
    /** POO-226: version, build, service URL and connectivity, credential file
     * and log location for the diagnostics settings page (local only). */
    DIAGNOSTICS_INFO: 'support:diagnosticsInfo',
    /** POO-226: reveal the diagnostic log in the file manager (local only). */
    OPEN_DIAG_LOG_FOLDER: 'support:openDiagLogFolder',
  },
  onboarding: {
    GET_AUTH_STATE: 'onboarding:getAuthState',
    VALIDATE_MCP: 'onboarding:validateMcp',
    START_MCP_OAUTH: 'onboarding:startMcpOAuth',
    START_CLAUDE_OAUTH: 'onboarding:startClaudeOAuth',
    EXCHANGE_CLAUDE_CODE: 'onboarding:exchangeClaudeCode',
    HAS_CLAUDE_OAUTH_STATE: 'onboarding:hasClaudeOAuthState',
    CLEAR_CLAUDE_OAUTH_STATE: 'onboarding:clearClaudeOAuthState',
    DEFER_SETUP: 'onboarding:deferSetup',
  },
  admin: {
    LOGIN: 'admin:login',
    GET_AUTH_CONFIG: 'admin:getAuthConfig',
    GET_PHONE_AUTH_CHALLENGE_CONFIG: 'admin:getPhoneAuthChallengeConfig',
    SEND_PHONE_AUTH_CODE: 'admin:sendPhoneAuthCode',
    VERIFY_PHONE_AUTH_CODE: 'admin:verifyPhoneAuthCode',
    SET_PASSWORD: 'admin:setPassword',
    VALIDATE: 'admin:validate',
    LOGOUT: 'admin:logout',
    GET_STATUS: 'admin:getStatus',
    SYNC_CONNECTIONS: 'admin:syncConnections',
    PAYMENT_HANDOFF: 'admin:paymentHandoff',
    SYNC_APP_CATALOG: 'admin:syncAppCatalog',
    LIST_ORGANIZATIONS: 'admin:listOrganizations',
    LIST_PRODUCT_SPACES: 'admin:listProductSpaces',
    CREATE_ORGANIZATION: 'admin:createOrganization',
    PREVIEW_ORGANIZATION_JOIN: 'admin:previewOrganizationJoin',
    ACCEPT_ORGANIZATION_JOIN: 'admin:acceptOrganizationJoin',
    LIST_ORGANIZATION_MEMBERS: 'admin:listOrganizationMembers',
    LIST_ORGANIZATION_INVITATIONS: 'admin:listOrganizationInvitations',
    CREATE_ORGANIZATION_INVITATION: 'admin:createOrganizationInvitation',
    CANCEL_ORGANIZATION_INVITATION: 'admin:cancelOrganizationInvitation',
    CREATE_ORGANIZATION_JOIN_LINK: 'admin:createOrganizationJoinLink',
    REVOKE_ORGANIZATION_JOIN_LINK: 'admin:revokeOrganizationJoinLink',
    UPDATE_ORGANIZATION_MEMBER: 'admin:updateOrganizationMember',
    REMOVE_ORGANIZATION_MEMBER: 'admin:removeOrganizationMember',
    GET_CREATOR_ARTIFACT_CAPABILITIES: 'admin:getCreatorArtifactCapabilities',
    LIST_CREATOR_ARTIFACTS: 'admin:listCreatorArtifacts',
    GET_CREATOR_ARTIFACT: 'admin:getCreatorArtifact',
    CREATE_CREATOR_ARTIFACT: 'admin:createCreatorArtifact',
    DELETE_CREATOR_ARTIFACT_DRAFT: 'admin:deleteCreatorArtifactDraft',
    CREATE_CREATOR_ARTIFACT_VERSION: 'admin:createCreatorArtifactVersion',
    CREATE_CREATOR_SKILL_UPLOAD_GRANT: 'admin:createCreatorSkillUploadGrant',
    COMPLETE_CREATOR_SKILL_UPLOAD: 'admin:completeCreatorSkillUpload',
    PUBLISH_CREATOR_ARTIFACT_VERSION: 'admin:publishCreatorArtifactVersion',
    DELETE_CREATOR_ARTIFACT_VERSION_DRAFT: 'admin:deleteCreatorArtifactVersionDraft',
    SET_CREATOR_ARTIFACT_ARCHIVED: 'admin:setCreatorArtifactArchived',
    REVOKE_CREATOR_ARTIFACT_VERSION: 'admin:revokeCreatorArtifactVersion',
    GET_CREATOR_SKILL_DOWNLOAD_GRANT: 'admin:getCreatorSkillDownloadGrant',
    GET_CREATOR_SKILL_SAFETY_STATUS: 'admin:getCreatorSkillSafetyStatus',
    PUBLISH_CREATOR_APP: 'admin:publishCreatorApp',
    // POO-177 QUOTA-01: manual billing refresh, preflight read on the local
    // trusted Admin session.
    REFRESH_BILLING: 'admin:refreshBilling',
    // POO-326: display gates for the three embedded console entries; a
    // preflight read bound to the local trusted Admin session.
    LIST_ADMIN_ENTRIES: 'admin:listAdminEntries',
    // POO-326: console handoff ticket (polo-admin POL-353) — minted on the
    // local trusted Admin session only; the ticket travels back as a URL
    // fragment for the embedded console partition, never through a workspace
    // server.
    CONSOLE_HANDOFF: 'admin:consoleHandoff',
    // POO-338: desktop browser-login flow (polo-admin POL-357). INIT mints
    // the two-secret flow (device identity via POL-333 headers, session
    // deliberately absent — the browser session is the consent authority);
    // POLL presents BOTH secrets and either keeps waiting or delivers the
    // exact password-login body. Credentials never cross a workspace server.
    DESKTOP_LOGIN_INIT: 'admin:desktopLoginInit',
    DESKTOP_LOGIN_POLL: 'admin:desktopLoginPoll',
    // POO-415: warm the scoped compute-selection cache for the CURRENT
    // trusted session scope (project landing page mount). Read-only over the
    // existing resolver; every failure is swallowed on the main side.
    PREFETCH_COMPUTE_SELECTION: 'admin:prefetchComputeSelection',
    // POO-487: self identity (polo-admin POL-401 §2). All six resolve on the
    // device's own trusted Admin session — the subject is the session, never
    // a renderer-supplied id; avatar bytes travel renderer→local only.
    GET_ME_PROFILE: 'admin:getMeProfile',
    /** POO-487: avatar image bytes for a path-style avatarUrl (session bearer). */
    FETCH_AVATAR_IMAGE: 'admin:fetchAvatarImage',
    UPDATE_ME_PROFILE: 'admin:updateMeProfile',
    UPLOAD_MY_AVATAR: 'admin:uploadMyAvatar',
    DELETE_MY_AVATAR: 'admin:deleteMyAvatar',
    UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME: 'admin:updateMyEnterpriseMembershipName',
  },
  memberCircles: {
    // Member-side circle reads/writes (POO-70 C1). Trusted-session only:
    // handlers derive identity from the Main-process Admin session and never
    // accept a renderer-supplied userId. No purchase/createOrder channel.
    LIST: 'memberCircles:list',
    LIST_MEMBERSHIPS: 'memberCircles:listMemberships',
    PREVIEW_RENEWAL: 'memberCircles:previewRenewal',
    LEAVE: 'memberCircles:leave',
    GET_ORDER: 'memberCircles:getOrder',
    GET_CHECKOUT_RESULT: 'memberCircles:getCheckoutResult',
    GET_UPDATES: 'memberCircles:getUpdates',
    GET_PROFILE: 'memberCircles:getProfile',
    GET_SUPPORT: 'memberCircles:getSupport',
  },
  circleReturn: {
    // F1 web→desktop return bridge (POO-70 B1). Main-process GUI handlers own
    // a single pending navigation candidate; the ids only ADDRESS a page —
    // every object/permission re-verification happens through the C1
    // memberCircles bridge (P70-RETURN-BRIDGE-02/03). No join/pay/auth here.
    GET_PENDING: 'circleReturn:getPending',
    ACK: 'circleReturn:ack',
    CANCEL: 'circleReturn:cancel',
    /** Main → renderer push of a pending CircleReturnCandidate (dedup by candidateId). */
    CANDIDATE: 'circleReturn:candidate',
  },
  llmConnections: {
    LIST: 'LLM_Connection:list',
    LIST_WITH_STATUS: 'LLM_Connection:listWithStatus',
    GET: 'LLM_Connection:get',
    GET_API_KEY: 'LLM_Connection:getApiKey',
    SAVE: 'LLM_Connection:save',
    DELETE: 'LLM_Connection:delete',
    TEST: 'LLM_Connection:test',
    SET_DEFAULT: 'LLM_Connection:setDefault',
    SET_WORKSPACE_DEFAULT: 'LLM_Connection:setWorkspaceDefault',
    REFRESH_MODELS: 'LLM_Connection:refreshModels',
    CHANGED: 'LLM_Connection:changed',
  },
  chatgpt: {
    START_OAUTH: 'chatgpt:startOAuth',
    COMPLETE_OAUTH: 'chatgpt:completeOAuth',
    CANCEL_OAUTH: 'chatgpt:cancelOAuth',
    GET_AUTH_STATUS: 'chatgpt:getAuthStatus',
    LOGOUT: 'chatgpt:logout',
  },
  copilot: {
    START_OAUTH: 'copilot:startOAuth',
    CANCEL_OAUTH: 'copilot:cancelOAuth',
    GET_AUTH_STATUS: 'copilot:getAuthStatus',
    LOGOUT: 'copilot:logout',
    DEVICE_CODE: 'copilot:deviceCode',
  },
  settings: {
    SETUP_LLM_CONNECTION: 'settings:setupLlmConnection',
    TEST_LLM_CONNECTION_SETUP: 'settings:testLlmConnectionSetup',
    GET_DEFAULT_THINKING_LEVEL: 'settings:getDefaultThinkingLevel',
    SET_DEFAULT_THINKING_LEVEL: 'settings:setDefaultThinkingLevel',
    GET_NETWORK_PROXY: 'settings:getNetworkProxy',
    SET_NETWORK_PROXY: 'settings:setNetworkProxy',
    GET_SERVER_CONFIG: 'settings:getServerConfig',
    SET_SERVER_CONFIG: 'settings:setServerConfig',
    GET_SERVER_STATUS: 'settings:getServerStatus',
    /** POO-391 U5: restore-default-settings. Deletes the fixed reset key set
     * and runs the main-process side effects (keep-awake, proxy, login item,
     * UI zoom); the renderer resets the theme/workspace-atom layers. */
    RESET_DEFAULTS: 'settings:resetDefaults',
  },
  pi: {
    GET_API_KEY_PROVIDERS: 'pi:getApiKeyProviders',
    GET_PROVIDER_BASE_URL: 'pi:getProviderBaseUrl',
    GET_PROVIDER_MODELS: 'pi:getProviderModels',
  },
  dialog: {
    OPEN_FOLDER: 'dialog:openFolder',
  },
  preferences: {
    READ: 'preferences:read',
    WRITE: 'preferences:write',
    GET_HOME_RECENT_APPS: 'preferences:getHomeRecentApps',
    SET_HOME_RECENT_APPS: 'preferences:setHomeRecentApps',
    GET_HOME_QUICK_ACCESS: 'preferences:getHomeQuickAccess',
    SET_HOME_QUICK_ACCESS: 'preferences:setHomeQuickAccess',
    GET_ORGANIZATION_CONTEXT_STORAGE: 'preferences:getOrganizationContextStorage',
    UPDATE_ORGANIZATION_CONTEXT_STORAGE: 'preferences:updateOrganizationContextStorage',
    GET_PRODUCT_SPACE_CONTEXT_STORAGE: 'preferences:getProductSpaceContextStorage',
    UPDATE_PRODUCT_SPACE_CONTEXT_STORAGE: 'preferences:updateProductSpaceContextStorage',
    // POO-516 V2 — first-run SETUP + 首次认识 (all device-local; see routing.ts)
    SHOULD_SHOW_SETUP: 'preferences:shouldShowSetup',
    DISMISS_SETUP: 'preferences:dismissSetup',
    DISMISS_INSIGHT: 'preferences:dismissInsight',
    GET_USER_NOTE_ENTRIES: 'preferences:getUserNoteEntries',
    UPSERT_USER_NOTE_ENTRY: 'preferences:upsertUserNoteEntry',
    DELETE_USER_NOTE_ENTRY: 'preferences:deleteUserNoteEntry',
    GET_FIRST_RUN_SUGGESTIONS: 'preferences:getFirstRunSuggestions',
    DISMISS_FIRST_RUN_SUGGESTION: 'preferences:dismissFirstRunSuggestion',
    GET_FRONT_DESK_EXCLUDED_PROJECTS: 'preferences:getFrontDeskExcludedProjects',
    SET_FRONT_DESK_EXCLUDED_PROJECTS: 'preferences:setFrontDeskExcludedProjects',
  },
  // POO-516 V2 — the first-insight engine (认识): V2 declares the channels and
  // the progress push; START is a placeholder until V13 lands the engine.
  insight: {
    START: 'insight:start',
    CANCEL: 'insight:cancel',
    /** Main → renderer push: { state: reading|thinking|done|capped|empty|failed, source? }. */
    PROGRESS: 'insight:progress',
  },
  // POO-260 U-C11 — the personal-memory manage page (管理面): LOCAL_ONLY
  // channels; the trusted Admin session is derived Main-side on every call
  // (never from renderer arguments) and the MemoryAdminClient rides it. Every
  // reply is a STRUCTURED outcome ({ok:true,data}|{ok:false,code,message}) —
  // pm_* codes ride the body so the renderer can map them to copy (失败三分
  // 语义保持：故障绝不折叠成空列表，见 handlers/memory.ts 头注)。
  memory: {
    /** Cheap local-only gate: {visible:boolean}（已登录＋运营开；不发网络）。 */
    VISIBILITY: 'memory:visibility',
    CAPABILITIES: 'memory:capabilities',
    GET_SETTINGS: 'memory:getSettings',
    UPDATE_SETTINGS: 'memory:updateSettings',
    LIST_ENTRIES: 'memory:listEntries',
    ENTRY_DETAIL: 'memory:entryDetail',
    UPDATE_ENTRY: 'memory:updateEntry',
    TRASH_ENTRY: 'memory:trashEntry',
    RESTORE_ENTRY: 'memory:restoreEntry',
    RESTORE_ENTRY_VERSION: 'memory:restoreEntryVersion',
    LIST_HISTORY: 'memory:listHistory',
    TRASH_HISTORY: 'memory:trashHistory',
    RESTORE_HISTORY: 'memory:restoreHistory',
    LIST_SUPPRESSIONS: 'memory:listSuppressions',
    RELEASE_SUPPRESSION: 'memory:releaseSuppression',
    LIST_ORGANIZE_RUNS: 'memory:listOrganizeRuns',
  },
  productSpace: {
    LIST: 'product-space:list',
    CATALOG: 'product-space:catalog',
    RESOLVE_LAUNCH: 'product-space:resolveLaunch',
    LIST_SKILLS: 'product-space:listSkills',
    SET_SKILL_ENABLEMENT: 'product-space:setSkillEnablement',
    INSTALL_SKILL: 'product-space:installSkill',
    UNINSTALL_SKILL: 'product-space:uninstallSkill',
    LIST_ACTIVE_EXECUTIONS: 'product-space:listActiveExecutions',
    STOP_ALL_EXECUTIONS: 'product-space:stopAllExecutions',
    STOP_EXECUTION: 'product-space:stopExecution',
    RESTRICT_ACTIVE_SPACE: 'product-space:restrictActiveSpace',
    GET_RESTRICTION_STATE: 'product-space:getRestrictionState',
    PREPARE_SWITCH: 'product-space:prepareSwitch',
    STOP_SWITCH_EXECUTIONS: 'product-space:stopSwitchExecutions',
    COMMIT_SWITCH: 'product-space:commitSwitch',
    CANCEL_SWITCH: 'product-space:cancelSwitch',
    REVOKE_ACTIVE_CONTEXT: 'product-space:revokeActiveContext',
    RESTORE_OFFLINE_VIEW: 'product-space:restoreOfflineView',
    CLEANUP_LEGACY_STATE: 'product-space:cleanupLegacyState',
  },
  drafts: {
    GET: 'drafts:get',
    SET: 'drafts:set',
    DELETE: 'drafts:delete',
    GET_ALL: 'drafts:getAll',
  },
  sources: {
    GET: 'sources:get',
    CREATE: 'sources:create',
    DELETE: 'sources:delete',
    START_OAUTH: 'sources:startOAuth',
    SAVE_CREDENTIALS: 'sources:saveCredentials',
    CHANGED: 'sources:changed',
    GET_PERMISSIONS: 'sources:getPermissions',
    GET_MCP_TOOLS: 'sources:getMcpTools',
  },
  oauth: {
    START: 'oauth:start',
    COMPLETE: 'oauth:complete',
    CANCEL: 'oauth:cancel',
    REVOKE: 'oauth:revoke',
  },
  workspace: {
    GET_PERMISSIONS: 'workspace:getPermissions',
    READ_IMAGE: 'workspace:readImage',
    WRITE_IMAGE: 'workspace:writeImage',
    SETTINGS_GET: 'workspaceSettings:get',
    SETTINGS_UPDATE: 'workspaceSettings:update',
  },
  permissions: {
    GET_DEFAULTS: 'permissions:getDefaults',
    DEFAULTS_CHANGED: 'permissions:defaultsChanged',
    // POO-425 U9: the settings-page「已记住的授权」section. Grants live on the
    // server that owns the session (`~/.polo-ai/remembered-grants.json` of the
    // runtime that wrote them), so a remote-workspace renderer must hit that
    // server — same routing class as sessions:respondToPermission.
    LIST_REMEMBERED_GRANTS: 'permissions:listRememberedGrants',
    DELETE_REMEMBERED_GRANT: 'permissions:deleteRememberedGrant',
    // POO-474: the same section's「网站」group — the account-scoped
    // website/localSite forever records and their dedicated revoke paths.
    // Same routing class as LIST/DELETE_REMEMBERED_GRANT (the store lives on
    // the session-owning server; the account is the server-side trusted
    // login, never an RPC argument).
    LIST_WEBSITE_GRANTS: 'permissions:listWebsiteGrants',
    DELETE_WEBSITE_GRANT: 'permissions:deleteWebsiteGrant',
  },
  skills: {
    GET: 'skills:get',
    GET_FILES: 'skills:getFiles',
    DELETE: 'skills:delete',
    OPEN_EDITOR: 'skills:openEditor',
    OPEN_FINDER: 'skills:openFinder',
    CHANGED: 'skills:changed',
    // Management-workbench view of the same discovery, without the enablement
    // filter — a disabled skill must stay listed or it could never be
    // re-enabled (POO-106 S1, B1). The composer keeps consuming GET (SM-09).
    GET_UNFILTERED: 'skills:getUnfiltered',
    LIST_MANAGED: 'skills:listManaged',
    SET_MANAGED_ENABLEMENT: 'skills:setManagedEnablement',
  },
  // Enterprise Project Context (POO-196): admin-owned enterprise project
  // assets consumed through the device's trusted Admin session; every channel
  // is LOCAL_ONLY (see routing.ts) and carries pc_* coded errors.
  projectContext: {
    LIST_CAPABILITIES: 'pc:listCapabilities',
    GET_SUMMARY: 'pc:getSummary',
    LIST_ASSETS: 'pc:listAssets',
    GET_ASSET: 'pc:getAsset',
    UPLOAD_FILE: 'pc:uploadFile',
    // POO-385: the unified upload engine — one streamed size+sha256 pass in
    // the MAIN process (prepare), throttled PUT progress events, and a
    // cancel that aborts the in-flight byte stream. LOCAL_ONLY like the
    // rest of the pc block.
    PREPARE_UPLOAD: 'pc:prepareUpload',
    UPLOAD_PROGRESS: 'pc:uploadProgress',
    CANCEL_UPLOAD: 'pc:cancelUpload',
    UPDATE_ASSET: 'pc:updateAsset',
    SET_CONFIRMED: 'pc:setConfirmed',
    SET_PINNED: 'pc:setPinned',
    TRASH_ASSET: 'pc:trashAsset',
    RESTORE_ASSET: 'pc:restoreAsset',
    DOWNLOAD_ASSET: 'pc:downloadAsset',
    READ_ASSET: 'pc:readAsset',
    GET_PREVIEW_URL: 'pc:getPreviewUrl',
    SEARCH_ASSETS: 'pc:searchAssets',
    REBUILD: 'pc:rebuild',
    // POO-215 U5: single-asset index retry (admin index-retry endpoint).
    INDEX_RETRY: 'pc:indexRetry',
    // POO-210 batch upload staging (LOCAL_ONLY, transport-layer only — no
    // PC wire contract change): the zip unpack/folder scan that builds the
    // entry list, and the cleanup for the staging directory it writes.
    STAGE_ZIP_BATCH: 'pc:stageZipBatch',
    SCAN_FOLDER: 'pc:scanFolder',
    STAGE_CLEANUP: 'pc:stageCleanup',
    // POO-261 C2 (poo261-contract-r1): fact sources, entry family, the
    // unified facts page and the cached digest. All LOCAL_ONLY like the rest
    // of the pc block; every channel rides the C1 protocol schemas.
    LIST_ASSET_VERSIONS: 'pc:listAssetVersions',
    LIST_FACTS: 'pc:listFacts',
    CREATE_ENTRY: 'pc:createEntry',
    GET_ENTRY: 'pc:getEntry',
    UPDATE_ENTRY: 'pc:updateEntry',
    DELETE_ENTRY: 'pc:deleteEntry',
    LIST_ENTRY_VERSIONS: 'pc:listEntryVersions',
    GET_ENTRY_VERSION: 'pc:getEntryVersion',
    RESTORE_ENTRY_VERSION: 'pc:restoreEntryVersion',
    ARCHIVE_ENTRY: 'pc:archiveEntry',
    UNARCHIVE_ENTRY: 'pc:unarchiveEntry',
    RESTORE_ENTRY: 'pc:restoreEntry',
    RELATED_ENTRIES: 'pc:relatedEntries',
    GET_DIGEST: 'pc:getDigest',
    // POO-261 C6 (D10): fetch ONE file's current version into the on-device
    // project folder (Agent `original:true` reads and the 「下载到本机」 menu
    // action share this channel). LOCAL_ONLY like the rest of the pc block.
    FETCH_PROJECT_FILE: 'pc:fetchProjectFile',
    // POO-450 U3 (POL-403): the asset edit lease ("正在编辑" marker) — acquire
    // / renew / release ride the device's trusted Admin session like every pc
    // channel. The structured outcome (held / held-by-other / unavailable /
    // forbidden / released) carries the backend's downgrade so the renderer
    // never branches on HTTP codes. LOCAL_ONLY like the rest of the pc block.
    EDIT_LEASE: 'pc:editLease',
  },
  // Enterprise Project Skills (POO-253): team-collaborative skills scoped to a
  // Project plus per-account personal enablement switches and chat draft events.
  // Every channel is LOCAL_ONLY (see routing.ts) and carries pskill_* coded errors.
  projectSkills: {
    LIST: 'pskill:list',
    // POO-306 D2: the merged "nameable in this project" read for the
    // composer ('+' menu / '$' panel) — the same list the model loads per
    // turn, so what the picker shows is exactly what a mention resolves.
    LIST_CALLABLE: 'pskill:listCallable',
    GET_SOURCE: 'pskill:getSource',
    GET_FILES: 'pskill:getFiles',
    CREATE: 'pskill:create',
    UPDATE: 'pskill:update',
    DELETE: 'pskill:delete',
    SET_ENABLEMENT: 'pskill:setEnablement',
    EXPORT: 'pskill:export',
    EXPORT_ALL: 'pskill:exportAll',
    IMPORT_FROM_LOCAL: 'pskill:importFromLocal',
    LIST_PERSONAL_SKILLS: 'pskill:listPersonalSkills',
    IMPORT_FROM_PERSONAL_SKILLS: 'pskill:importFromPersonalSkills',
    DRAFT_PROPOSED: 'pskill:draftProposed',
    // POO-253 v2 — collaborative editing: machine-local working-copy state,
    // version history/publish/rollback, change proposals, and one-shot
    // space-skill → project copy. All LOCAL_ONLY.
    GET_LOCAL_STATE: 'pskill:getLocalState',
    SUBMIT_LOCAL_COPY: 'pskill:submitLocalCopy',
    DISCARD_LOCAL_CHANGES: 'pskill:discardLocalChanges',
    LIST_VERSIONS: 'pskill:listVersions',
    ROLLBACK_VERSION: 'pskill:rollbackVersion',
    LIST_PROPOSALS: 'pskill:listProposals',
    GET_PROPOSAL_FILES: 'pskill:getProposalFiles',
    DECIDE_PROPOSAL: 'pskill:decideProposal',
    COPY_SPACE_SKILL: 'pskill:copySpaceSkillToProject',
  },
  // Enterprise Project Prompts (POO-305): project-scoped reusable prompt
  // templates (常用提示词) — the `/名称` expansion source, its management
  // page, and the chat draft events. Every channel is LOCAL_ONLY (see
  // routing.ts) and carries pprompt_* coded errors.
  projectPrompts: {
    LIST: 'pprompt:list',
    CREATE: 'pprompt:create',
    UPDATE: 'pprompt:update',
    DELETE: 'pprompt:delete',
    SUBMIT_PROPOSAL: 'pprompt:submitProposal',
    LIST_PROPOSALS: 'pprompt:listProposals',
    DECIDE_PROPOSAL: 'pprompt:decideProposal',
    // Ephemeral draft event from the propose_project_prompt tool — renderer
    // consumption only, no DB write.
    DRAFT_PROPOSED: 'pprompt:draftProposed',
  },
  // Chat-side transfers into the project file library (POO-332): the cancel
  // and retry controls for the upload_project_files tool's jobs. Both are
  // LOCAL_ONLY accept-and-return — the job table lives in the local server's
  // memory (chat-transfer-registry.ts); the renderer only ever sends opaque
  // ids. The progress itself is the chat_transfer_progress SESSION EVENT, not
  // a channel.
  chatTransfer: {
    CANCEL: 'chatTransfer:cancel',
    RETRY: 'chatTransfer:retry',
  },
  // Enterprise project members (POO-196 追加轮): the account-scoped create and
  // create-receipt commands plus the committed-space roster/invitation reads.
  // Every channel is LOCAL_ONLY (see routing.ts) and carries coded errors;
  // none of them is exposed as an agent tool — membership stays an admin
  // authority (adjudication D-A/D-C).
  // POO-205: enterprise creation and the invitation flow are RETIRED —
  // organizations come from the admin console and project members are picked
  // from the organization roster. The remaining channels are the R3 list read
  // (still the switcher's source) — see project-members.ts.
  projectMembers: {
    LIST_PRODUCT_SPACES_R3: 'pm:listProductSpacesR3',
    // POO-205: project lifecycle + roster-picked members + colleague roster
    // (contract poo205-contract-r1). All LOCAL_ONLY, committed-organization
    // scope re-proved per entry.
    LIST_PROJECTS: 'pm:listProjects',
    // POO-537 (POL-397 archive slice): archive/restore write commands and the
    // archived-list read. LOCAL_ONLY like the rest of the namespace — the pm
    // service re-proves the committed-space fence and the 项目管理员 role on
    // every entry; polo-admin remains the authority. The archived read is
    // also the renderer's capability probe: an old backend answers the frozen
    // r1/r3 shape (or 404s) and the caller keeps every archive entry hidden.
    ARCHIVE_PROJECT: 'pm:archiveProject',
    RESTORE_PROJECT: 'pm:restoreProject',
    LIST_ARCHIVED_PROJECTS: 'pm:listArchivedProjects',
    CREATE_PROJECT: 'pm:createProject',
    UPDATE_PROJECT: 'pm:updateProject',
    LIST_PROJECT_MEMBERS: 'pm:listProjectMembers',
    ADD_PROJECT_MEMBERS: 'pm:addProjectMembers',
    UPDATE_PROJECT_MEMBER: 'pm:updateProjectMember',
    REMOVE_PROJECT_MEMBER: 'pm:removeProjectMember',
    LIST_ORGANIZATION_COLLEAGUES: 'pm:listOrganizationColleagues',
    // POO-240 P2: the first-entry default-project command. LOCAL_ONLY — the
    // marker's read-modify-write must be atomic per device (main process),
    // the diag-log write is main-only, and the list gate requires the Main
    // fence already committed to the target space.
    ENSURE_DEFAULT_PROJECT: 'pm:ensureDefaultProject',
    // 能力直通 (POO-667 C0): the project directory refresh push. Payload
    // ProjectMembersChangedEvent (patch 32); C4's change executors send it
    // after every successful mutation, C3's bridge consumes it. LOCAL_ONLY
    // like the rest of the namespace (see routing.ts).
    CHANGED: 'projectMembers:changed',
  },
  // Member apps (POO-205, Q7/Q11): each space's "我的应用" area. Member-private
  // uploads (visibility `member`), publish to the current space (enterprise
  // spaces only) and withdraw back to member-private. LOCAL_ONLY; the trusted
  // side proves the committed space on every entry.
  myApps: {
    LIST: 'myapps:list',
    CREATE: 'myapps:create',
    PUBLISH: 'myapps:publish',
    WITHDRAW: 'myapps:withdraw',
    DELETE: 'myapps:delete',
  },
  creatorSkills: {
    GET_TARGET: 'creatorSkills:getTarget',
    INSTALL: 'creatorSkills:install',
    CANCEL: 'creatorSkills:cancel',
    UNINSTALL: 'creatorSkills:uninstall',
    LIST_BACKUPS: 'creatorSkills:listBackups',
    DELETE_BACKUPS: 'creatorSkills:deleteBackups',
    UPDATE_SAFETY_STATUS: 'creatorSkills:updateSafetyStatus',
    IGNORE_VERSION: 'creatorSkills:ignoreVersion',
    PROGRESS: 'creatorSkills:progress',
  },
  statuses: {
    LIST: 'statuses:list',
    REORDER: 'statuses:reorder',
    CHANGED: 'statuses:changed',
  },
  labels: {
    LIST: 'labels:list',
    CREATE: 'labels:create',
    DELETE: 'labels:delete',
    CHANGED: 'labels:changed',
  },
  views: {
    LIST: 'views:list',
    SAVE: 'views:save',
  },
  toolIcons: {
    GET_MAPPINGS: 'toolIcons:getMappings',
    /** POO-551: the real tool-icons.json path, resolved backend-side so it follows the config dir. */
    GET_CONFIG_PATH: 'toolIcons:getConfigPath',
  },
  logo: {
    GET_URL: 'logo:getUrl',
  },
  notification: {
    SHOW: 'notification:show',
    NAVIGATE: 'notification:navigate',
    /** POO-468: the in-app nudge push (main → renderer) shown while a Polo
     *  window HAS focus — the system notification's focused-window sibling
     *  (Q2C / N5-B: only 等你处理／没跑成 nudge; 做完了 just updates the
     *  badge). */
    NUDGE: 'notification:nudge',
    GET_ENABLED: 'notification:getEnabled',
    SET_ENABLED: 'notification:setEnabled',
    /** POO-391 U2: whether reminders play a sound (config `notificationSoundEnabled`). */
    GET_SOUND_ENABLED: 'notification:getSoundEnabled',
    SET_SOUND_ENABLED: 'notification:setSoundEnabled',
    /** POO-391 U2: whether this device supports system notifications at all. */
    GET_SUPPORT: 'notification:getSupport',
  },
  errorReporting: {
    /** POO-222 K4 (OBS-RPT-02): state of the "send error reports" toggle. */
    GET_ENABLED: 'errorReporting:getEnabled',
    /** POO-222 K4: user toggle — takes effect on the transport immediately. */
    SET_ENABLED: 'errorReporting:setEnabled',
  },
  input: {
    GET_AUTO_CAPITALISATION: 'input:getAutoCapitalisation',
    SET_AUTO_CAPITALISATION: 'input:setAutoCapitalisation',
    GET_SEND_MESSAGE_KEY: 'input:getSendMessageKey',
    SET_SEND_MESSAGE_KEY: 'input:setSendMessageKey',
    GET_SPELL_CHECK: 'input:getSpellCheck',
    SET_SPELL_CHECK: 'input:setSpellCheck',
    /** POO-391 U3: pushed after every input-settings write (payload: the
     * freshest { autoCapitalisation, sendMessageKey, spellCheck }) so open
     * composers react immediately. */
    CHANGED: 'input:changed',
  },
  power: {
    GET_KEEP_AWAKE: 'power:getKeepAwake',
    SET_KEEP_AWAKE: 'power:setKeepAwake',
  },
  /** POO-391 U5: launch-at-login. The OS login-item registry is the only
   * source of truth (no config key); GET reports support AND the current
   * state, SET writes and re-reads (mismatch throws). */
  launchAtLogin: {
    GET: 'launchAtLogin:get',
    SET: 'launchAtLogin:set',
  },
  appearance: {
    GET_RICH_TOOL_DESCRIPTIONS: 'appearance:getRichToolDescriptions',
    SET_RICH_TOOL_DESCRIPTIONS: 'appearance:setRichToolDescriptions',
  },
  tools: {
    GET_BROWSER_TOOL_ENABLED: 'tools:getBrowserToolEnabled',
    SET_BROWSER_TOOL_ENABLED: 'tools:setBrowserToolEnabled',
    GET_GENERATIVE_UI_INLINE_ENABLED: 'tools:getGenerativeUiInlineEnabled',
    SET_GENERATIVE_UI_INLINE_ENABLED: 'tools:setGenerativeUiInlineEnabled',
    GET_GENERATIVE_UI_CANVAS_ENABLED: 'tools:getGenerativeUiCanvasEnabled',
    SET_GENERATIVE_UI_CANVAS_ENABLED: 'tools:setGenerativeUiCanvasEnabled',
    /** POO-391 U3: which capabilities the workspace server disabled —
     * `{ inline, canvas }` are "remote-disabled" bits read from the cached
     * /api/capabilities state (settings UI must show them off + disabled). */
    GET_CAPABILITY_GATES: 'tools:getCapabilityGates',
  },
  caching: {
    GET_EXTENDED_PROMPT_CACHE: 'caching:getExtendedPromptCache',
    SET_EXTENDED_PROMPT_CACHE: 'caching:setExtendedPromptCache',
    GET_ENABLE_1M_CONTEXT: 'caching:getEnable1MContext',
    SET_ENABLE_1M_CONTEXT: 'caching:setEnable1MContext',
  },
  rtk: {
    GET_ENABLED: 'rtk:getEnabled',
    SET_ENABLED: 'rtk:setEnabled',
    GET_STATUS: 'rtk:getStatus',
    GET_GAIN: 'rtk:getGain',
  },
  badge: {
    REFRESH: 'badge:refresh',
    SET_ICON: 'badge:setIcon',
    DRAW: 'badge:draw',
    DRAW_WINDOWS: 'badge:draw-windows',
  },
  releaseNotes: {
    GET: 'releaseNotes:get',
    GET_LATEST_VERSION: 'releaseNotes:getLatestVersion',
  },
  git: {
    GET_BRANCH: 'git:getBranch',
  },
  gitbash: {
    CHECK: 'gitbash:check',
    BROWSE: 'gitbash:browse',
    SET_PATH: 'gitbash:setPath',
  },
  browserPane: {
    CREATE: 'browser-pane:create',
    DESTROY: 'browser-pane:destroy',
    // product-closure U12: explicit logout/teardown — destroy every instance
    // and clear the shared `persist:browser-pane` partition's storage data.
    // Explicit IPC only; never wired into generic quit/relaunch paths.
    DESTROY_ALL: 'browser-pane:destroy-all',
    LIST: 'browser-pane:list',
    NAVIGATE: 'browser-pane:navigate',
    GO_BACK: 'browser-pane:go-back',
    GO_FORWARD: 'browser-pane:go-forward',
    RELOAD: 'browser-pane:reload',
    STOP: 'browser-pane:stop',
    FOCUS: 'browser-pane:focus',
    SNAPSHOT: 'browser-pane:snapshot',
    CLICK: 'browser-pane:click',
    FILL: 'browser-pane:fill',
    SELECT: 'browser-pane:select',
    SCREENSHOT: 'browser-pane:screenshot',
    EVALUATE: 'browser-pane:evaluate',
    SCROLL: 'browser-pane:scroll',
    LAUNCH: 'browser-empty-state:launch',
    // POO-135: embed/restore a browser page view into the main window's right
    // sidebar, plus the in-page element picker used to add web elements to a
    // chat draft.
    EMBED: 'browser-pane:embed',
    DETACH_TO_POPUP: 'browser-pane:detach-to-popup',
    SET_EMBED_BOUNDS: 'browser-pane:set-embed-bounds',
    // POO-135 r1: detach the embedded view when the sidebar container unmounts
    // (tab switch / narrow viewport / session switch / hide) so it cannot
    // cover window content; re-attaches on the next valid bounds report.
    UNEMBED: 'browser-pane:unembed',
    // POO-198: a native view composites above the window DOM, so while an
    // overlay must paint over the sidebar (fullscreen preview, modal scrim)
    // the embedded views leave the window and come back when the DOM clears.
    SET_EMBED_OCCLUSION: 'browser-pane:set-embed-occlusion',
    SET_ELEMENT_PICKING: 'browser-pane:set-element-picking',
    STATE_CHANGED: 'browser-pane:state-changed',
    REMOVED: 'browser-pane:removed',
    INTERACTED: 'browser-pane:interacted',
    OPEN_REQUESTED: 'browser-pane:open-requested',
    ELEMENT_PICKER_EVENT: 'browser-pane:element-picker',
    // product-closure U11: terminal download outcome pushed for the
    // renderer toast (completed / failed; cancelled stays silent).
    DOWNLOAD_EVENT: 'browser-pane:download-event',
    // POO-265 U7: page search — the renderer find bar drives these two; the
    // found-in-page result rides FIND_RESULT back (matches + active index).
    FIND_IN_PAGE: 'browser-pane:find-in-page',
    STOP_FIND_IN_PAGE: 'browser-pane:stop-find-in-page',
    FIND_RESULT: 'browser-pane:find-result',
  },
  // POO-265 U2: the browser AREA — one conversation's tabs, their order, the
  // active tab, the collapsed state and the recently-closed stack. Main holds
  // the truth; the renderer mirrors it through these channels. Later units
  // APPEND here: U5 adds OPEN_CANVAS_TAB / PIN_CANVAS_TAB, U6 adds POP_OUT /
  // RETURN_TO_SIDEBAR / FOCUS_POPOUT, U8 adds OPEN_FILE (Plan decision C).
  browserArea: {
    LIST: 'browser-area:list',
    OPEN_URL: 'browser-area:open-url',
    OPEN_NEW_TAB: 'browser-area:open-new-tab',
    ACTIVATE_TAB: 'browser-area:activate-tab',
    CLOSE_TAB: 'browser-area:close-tab',
    RESTORE_CLOSED_TAB: 'browser-area:restore-closed-tab',
    MOVE_TAB: 'browser-area:move-tab',
    SET_COLLAPSED: 'browser-area:set-collapsed',
    SET_ACTIVE_SESSION: 'browser-area:set-active-session',
    SET_AREA_FOCUS: 'browser-area:set-area-focus',
    SET_CONTROL_SUPPORTED: 'browser-area:set-control-supported',
    // POO-265 U6: the independent-window carrier — pop the whole area out
    // (manual = may focus; auto = showInactive, never steals focus), return it
    // to the right pane (close / 收回 share this path), focus the carrier.
    POP_OUT: 'browser-area:pop-out',
    RETURN_TO_SIDEBAR: 'browser-area:return-to-sidebar',
    FOCUS_POPOUT: 'browser-area:focus-popout',
    // POO-265 U8: open a conversation file (Spec D9 / Plan decision F) — an
    // HTML/xhtml/svg/xml file becomes a browser-rendered file tab on the
    // `polo-file:` protocol; other files become built-in-viewer tabs;
    // out-of-scope / sensitive / missing files fall back to the sandbox
    // viewer (FILE_FALLBACK).
    OPEN_FILE: 'browser-area:open-file',
    // POO-265 U5: the app is an AREA TAB — 「助手生成界面」/「在右侧打开」
    // create-or-switch that app's `kind:'canvas'` tab (Spec D10, POO-341: one
    // tab per app); the ⋯ menu 「保存到本机」 keeps the existing audit+install
    // flow and is only forwarded.
    OPEN_CANVAS_TAB: 'browser-area:open-canvas-tab',
    PIN_CANVAS_TAB: 'browser-area:pin-canvas-tab',
    // POO-265 U7 (decision J): a shortcut fired on an AREA webContents —
    // open the find bar / focus the address bar in the renderer that hosts
    // the area (right pane or the U6 carrier). { to: 'all' }, dual-id filter.
    FIND_REQUESTED: 'browser-area:find-requested',
    FOCUS_ADDRESS: 'browser-area:focus-address',
    // POO-585 (plan §1-③/§2.4): a zoom shortcut fired on a file tab that is a
    // BUILT-IN VIEWER (not a rendered document) — Main's setTabZoom acts on a
    // hidden about:blank page view and would be a no-op, so Main instead
    // nudges the viewer host with the action; the viewer chrome registry
    // routes it to the live viewer (no new invoke face).
    ZOOM_REQUESTED: 'browser-area:zoom-requested',
    STATE_CHANGED: 'browser-area:state-changed',
    REMOVED: 'browser-area:removed',
    /** Spec D8 attention ping — flash a tab WITHOUT switching to it. */
    FLASH_TAB: 'browser-area:flash-tab',
    // POO-265 U3a: the session's agent browser-control mode changed
    // (taken_over / stopped / none) — renderer graying + badge mirror.
    CONTROL_CHANGED: 'browser-area:control-changed',
    // POO-265 U8: a file open FELL BACK to the sandbox viewer (out of scope,
    // sensitive, missing, invalid path) — pushed to all renderers so the
    // origin of the open (a chat link click via the RPC result, or an
    // in-page trusted click via this broadcast) can show the existing
    // preview overlay instead of a file tab.
    FILE_FALLBACK: 'browser-area:file-fallback',
  },
  // POO-135 验收修复 (SB-CANVAS-OUT): the canvas app can pop out to its own
  // BrowserWindow and return — same sidebar-collaboration semantics as the
  // browser pane (mutual exclusion with the in-pane card, placeholder +
  // return entry while popped out, automatic return when the window closes).
  canvasPane: {
    EMBED: 'canvas-pane:embed',
    UNEMBED: 'canvas-pane:unembed',
    // POO-198: same yield-to-window-DOM rule as the browser pane's channel.
    SET_EMBED_OCCLUSION: 'canvas-pane:set-embed-occlusion',
    HIDE: 'canvas-pane:hide',
    DESTROY: 'canvas-pane:destroy',
    RELEASE: 'canvas-pane:release',
    DETACH_TO_POPUP: 'canvas-pane:detach-to-popup',
    ATTACH_FROM_POPUP: 'canvas-pane:attach-from-popup',
    FOCUS: 'canvas-pane:focus',
    // POO-341 (behavior 3 刷新): reload ONE app's carrier page ignoring
    // cache — same EMBED-style gate Main-side. Payload: (sessionId, app).
    RELOAD: 'canvas-pane:reload',
    STATE_CHANGED: 'canvas-pane:state-changed',
  },
  automations: {
    GET: 'automations:get',
    TEST: 'automations:test',
    SET_ENABLED: 'automations:setEnabled',
    DUPLICATE: 'automations:duplicate',
    DELETE: 'automations:delete',
    GET_HISTORY: 'automations:getHistory',
    GET_LAST_EXECUTED: 'automations:getLastExecuted',
    REPLAY: 'automations:replay',
    CHANGED: 'automations:changed',
    // 项目里的自动任务（POO-496 PA-CORE）：定义存服务端（polo-admin
    // project-automations 契约），通道面保持既有形状——listProject 取本账号
    // 相关项目的全部任务，create/update 落服务端，runNow 立即执行一次，
    // claimRun 执行前防重（plan.md D3/D7）。
    CREATE: 'automations:create',
    UPDATE: 'automations:update',
    RUN_NOW: 'automations:runNow',
    LIST_PROJECT: 'automations:listProject',
    CLAIM_RUN: 'automations:claimRun',
    // POO-497 PA-UI（W5-a）：运行记录整页视图的分页读取（keyset cursor
    // beforeTs）——转发 admin GET /automations/:id/records；详情摘要走
    // listProject 的 recentRecords，不经过这条通道。
    LIST_RECORDS: 'automations:listRecords',
  },
  resources: {
    EXPORT: 'resources:export',
    IMPORT: 'resources:import',
  },
  messaging: {
    // WhatsApp subprocess → Gateway (subprocess invokes on server)
    WA_REGISTER: 'messaging:wa:register',
    WA_INCOMING: 'messaging:wa:incoming',
    WA_BUTTON_PRESS: 'messaging:wa:buttonPress',
    WA_STATUS: 'messaging:wa:status',
    WA_QR: 'messaging:wa:qr',
    // Gateway → WhatsApp subprocess (server invokes on client)
    WA_SEND: 'messaging:wa:send',
    WA_SEND_BUTTONS: 'messaging:wa:sendButtons',
    WA_SEND_TYPING: 'messaging:wa:sendTyping',
    WA_SEND_FILE: 'messaging:wa:sendFile',
    WA_CONNECT: 'messaging:wa:connect',
    WA_DISCONNECT: 'messaging:wa:disconnect',
    // Gateway → UI clients (broadcast)
    BINDING_CHANGED: 'messaging:bindingChanged',
    PLATFORM_STATUS: 'messaging:platformStatus',
    /** Broadcast when the workspace's pending-senders list mutates. */
    PENDING_CHANGED: 'messaging:pendingChanged',
    // UI ↔ Server (config/binding CRUD)
    GET_CONFIG: 'messaging:getConfig',
    UPDATE_CONFIG: 'messaging:updateConfig',
    TEST_TELEGRAM: 'messaging:testTelegram',
    SAVE_TELEGRAM: 'messaging:saveTelegram',
    TEST_LARK: 'messaging:testLark',
    SAVE_LARK: 'messaging:saveLark',
    DISCONNECT: 'messaging:disconnect',
    FORGET: 'messaging:forget',
    GET_BINDINGS: 'messaging:getBindings',
    GENERATE_CODE: 'messaging:generateCode',
    UNBIND: 'messaging:unbind',
    UNBIND_BINDING: 'messaging:unbindBinding',
    /** Workspace-supergroup pairing (Telegram forum support). UI ↔ Server. */
    GENERATE_SUPERGROUP_CODE: 'messaging:generateSupergroupCode',
    GET_SUPERGROUP: 'messaging:getSupergroup',
    UNBIND_SUPERGROUP: 'messaging:unbindSupergroup',
    // UI ↔ Server — WhatsApp pairing/connection flow (Baileys subprocess adapter)
    WA_START_CONNECT: 'messaging:wa:startConnect',
    WA_SUBMIT_PHONE: 'messaging:wa:submitPhone',
    /** Broadcast to UI clients: QR string, pairing code, status, unavailable, error. */
    WA_UI_EVENT: 'messaging:wa:uiEvent',
    // UI ↔ Server — WeChat (ClawBot/iLink) pairing/connection flow (POO-486 U4)
    WECHAT_START_CONNECT: 'messaging:wechat:startConnect',
    /** Broadcast to UI clients: QR (url + token), scan status, connected, errors. */
    WECHAT_UI_EVENT: 'messaging:wechat:uiEvent',
    // UI ↔ Server — Access control (per-platform owners + per-binding allow-list)
    GET_PLATFORM_OWNERS: 'messaging:access:getOwners',
    SET_PLATFORM_OWNERS: 'messaging:access:setOwners',
    GET_PLATFORM_ACCESS_MODE: 'messaging:access:getMode',
    SET_PLATFORM_ACCESS_MODE: 'messaging:access:setMode',
    GET_PENDING_SENDERS: 'messaging:access:getPending',
    DISMISS_PENDING_SENDER: 'messaging:access:dismissPending',
    ALLOW_PENDING_SENDER: 'messaging:access:allowPending',
    SET_BINDING_ACCESS: 'messaging:access:setBindingAccess',
    // POO-514 V2: the session-menu 钉住/解除钉住 entry and its list read.
    // The pinned binding survives and routes every platform message into the
    // pinned session; not connected → CONNECTOR_NOT_CONNECTED (renderer
    // turns it into 「去连接」). Handlers arrive with V8 (handlers/front-desk.ts).
    PIN_CONNECTOR_CHANNEL: 'messaging:pinConnectorChannel',
    UNPIN_CONNECTOR_CHANNEL: 'messaging:unpinConnectorChannel',
    LIST_CONNECTOR_PINS: 'messaging:listConnectorPins',
  },
  // 能力直通 (POO-667 C0): the external-access (extAccess) family — CLI
  // pairing, the capability catalog and the ONE audited invoke entry, plus
  // the renderer management/confirmation channels. ALL LOCAL_ONLY (see
  // routing.ts): pairing secrets, the pair store and the audit log live in
  // this device's ~/.polo-ai/external-access/ (C1); none of it can ever be
  // served by a remote workspace server. Channel names per patch 36; the
  // full payload contract lives in protocol/types.ts. C0 registers the
  // contract only — handlers arrive with C1.
  extAccess: {
    // CLI → server: open a pairing request (5-min TTL, one-shot, ≤3 pending).
    PAIR_REQUEST: 'extAccess:pairRequest',
    // CLI → server: poll one pairing request's status.
    PAIR_STATUS: 'extAccess:pairStatus',
    // CLI → server: the capability catalog (works unpaired; read-only list).
    CAPABILITIES: 'extAccess:capabilities',
    // paired CLI → server: the ONLY capability execution entry (audited,
    // caller-classified, high-risk confirms). 10-min RPC ceiling (types.ts).
    INVOKE: 'extAccess:invoke',
    // Renderer only: approve/deny a pending pairing request.
    PAIR_RESPOND: 'extAccess:pairRespond',
    // Renderer only: the pair store read (enabled flag + records, no secrets).
    LIST_PAIRS: 'extAccess:listPairs',
    // Renderer (any pair) / paired (itself only): revoke one pairing.
    REVOKE_PAIR: 'extAccess:revokePair',
    // Renderer only: the global external-access kill switch.
    SET_ENABLED: 'extAccess:setEnabled',
    // Renderer only: answer ONE pending high-risk confirmation.
    CONFIRM_RESPOND: 'extAccess:confirmRespond',
    // Renderer only: the audit tail (≤200 lines) for the settings page.
    AUDIT_TAIL: 'extAccess:auditTail',
    // Pushes (Main → renderer). pairRequested/confirmRequested/changed → all;
    // pairResolved/confirmResolved → all (裁决 5: every overlay self-closes
    // on the corresponding resolved; first answer wins, idempotent).
    PAIR_REQUESTED: 'extAccess:pairRequested',
    PAIR_RESOLVED: 'extAccess:pairResolved',
    CONFIRM_REQUESTED: 'extAccess:confirmRequested',
    CONFIRM_RESOLVED: 'extAccess:confirmResolved',
    /** No payload — any-pair-store mutation nudge (re-render the page). */
    CHANGED: 'extAccess:changed',
  },
} as const

// IPC_CHANNELS compat alias removed — all consumers now use RPC_CHANNELS

/**
 * Flatten all channel string values from the nested RPC_CHANNELS object.
 * Used by the exhaustive routing test to ensure every channel is classified.
 */
export function getAllChannelValues(): string[] {
  const values: string[] = []
  for (const namespace of Object.values(RPC_CHANNELS)) {
    for (const channel of Object.values(namespace)) {
      values.push(channel)
    }
  }
  return values
}
